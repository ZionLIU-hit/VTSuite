#include "RpcServer.h"
#ifdef Q_OS_WIN
#include "WindowsContainerPipe.h"
#endif
#include "RuntimeError.h"
#include "RequestGuard.h"
#include "SourceRegistry.h"
#include "ResourceScope.h"
#include "testing/TestRecords.h"
#include <QCoreApplication>
#include <QJsonDocument>
#include <QLocalSocket>
#include <QPointer>
#include <QTimer>
#include <QMutexLocker>
#include <QDateTime>
#include <atomic>
namespace vtsuite {
constexpr qint64 FrameLimit = 1024 * 1024;
// A full viewport or export page can exceed one IPC frame. Prepare/compress on
// the history worker so live telemetry and the socket event loop stay responsive.
static QList<QByteArray> historyReplyFrames(const QJsonObject& response) {
  const QByteArray json = QJsonDocument(response).toJson(QJsonDocument::Compact);
  if (json.size() < FrameLimit) return {json + '\n'};
  // qCompress prefixes the original size; the Host uses the standard zlib stream.
  const QByteArray compressed = qCompress(json, 1).sliced(4);
  constexpr qsizetype partBytes = 384 * 1024;
  QList<QByteArray> frames;
  for (qsizetype pos = 0; pos < compressed.size(); pos += partBytes) {
    const auto length = qMin(partBytes, compressed.size() - pos);
    const auto part = QByteArrayView(compressed).sliced(pos, length);
    const QJsonObject chunk{{"jsonrpc", "2.0"}, {"id", response.value("id")},
      {"historyChunk", QString::fromLatin1(part.toByteArray().toBase64())},
      {"last", pos + length == compressed.size()}};
    frames.append(QJsonDocument(chunk).toJson(QJsonDocument::Compact) + '\n');
  }
  return frames;
}
static QJsonObject runtimeInformation(const QJsonObject& bootstrap, const QString& method, const QJsonObject& capabilities, bool busy, bool stopping) {
  if (method == "runtime.hello" || method == "runtime.version") return {{"status", "OK"}, {"version", VTSUITE_RUNTIME_VERSION}, {"protocolVersion", 1}, {"pid", double(QCoreApplication::applicationPid())}, {"profileId", bootstrap.value("profileId")}, {"sourceRegistry", 1}, {"available", capabilities}};
  return {{"status", "OK"}, {"state", stopping ? "STOPPING" : busy ? "BUSY" : "READY"}, {"capabilities", capabilities}, {"pid", double(QCoreApplication::applicationPid())}};
}
RpcServer::RpcServer(QJsonObject bootstrap) : bootstrap_(std::move(bootstrap)), executor_(new QObject), tmExecutor_(new QObject),tmReadExecutor_(new QObject),historyExecutor_(new QObject), testRecordExecutor_(new QObject) {
  executor_->moveToThread(&worker_); connect(&worker_, &QThread::finished, executor_, &QObject::deleteLater); worker_.start();
  tmExecutor_->moveToThread(&tmRpcWorker_);connect(&tmRpcWorker_,&QThread::finished,tmExecutor_,&QObject::deleteLater);tmRpcWorker_.start();
  tmReadExecutor_->moveToThread(&tmReadRpcWorker_);connect(&tmReadRpcWorker_,&QThread::finished,tmReadExecutor_,&QObject::deleteLater);tmReadRpcWorker_.start();
  historyExecutor_->moveToThread(&historyRpcWorker_);
  connect(&historyRpcWorker_, &QThread::finished, historyExecutor_, &QObject::deleteLater);
  historyRpcWorker_.start();
  exportExecutor_ = new QObject;
  exportExecutor_->moveToThread(&exportWorker_);
  connect(&exportWorker_, &QThread::finished, exportExecutor_, &QObject::deleteLater);
  exportWorker_.start();
  testRecordExecutor_->moveToThread(&testRecordWorker_);
  connect(&testRecordWorker_, &QThread::finished, testRecordExecutor_, &QObject::deleteLater);
  testRecordWorker_.start();
  std::exception_ptr error;
  QMetaObject::invokeMethod(executor_, [&] { try { events_ = std::make_unique<EventStore>(bootstrap_.value("stateDirectory").toString()); } catch (...) { error = std::current_exception(); } }, Qt::BlockingQueuedConnection);
  if (error) { exportWorker_.quit(); exportWorker_.wait(); worker_.quit(); worker_.wait();tmRpcWorker_.quit();tmRpcWorker_.wait();tmReadRpcWorker_.quit();tmReadRpcWorker_.wait();historyRpcWorker_.quit();historyRpcWorker_.wait();testRecordWorker_.quit();testRecordWorker_.wait(); std::rethrow_exception(error); }
}
RpcServer::~RpcServer() {
  stop_->shutdown();
  for (const auto& token : activeTokens_) token->store(true);
  server_.close(); for (auto* socket : server_.findChildren<QLocalSocket*>()) socket->abort();
  // Keep the writer alive until the last exported destination has been recorded.
  exportWorker_.quit();
  exportWorker_.wait();
  QMetaObject::invokeMethod(testRecordExecutor_, []{}, Qt::BlockingQueuedConnection);
  testRecordWorker_.quit();
  testRecordWorker_.wait();
  QMetaObject::invokeMethod(historyExecutor_, []{}, Qt::BlockingQueuedConnection);
  historyRpcWorker_.quit();
  historyRpcWorker_.wait();
  QMetaObject::invokeMethod(tmReadExecutor_,[]{},Qt::BlockingQueuedConnection);tmReadRpcWorker_.quit();tmReadRpcWorker_.wait();
  QMetaObject::invokeMethod(tmExecutor_,[&]{QMutexLocker lock(&tmHandlerMutex_);tmHandler_={};},Qt::BlockingQueuedConnection);
  tmRpcWorker_.quit();tmRpcWorker_.wait();
  QMetaObject::invokeMethod(executor_, [&] { handlers_.clear(); providers_.clear(); }, Qt::BlockingQueuedConnection);
  QMetaObject::invokeMethod(executor_, [&] { events_.reset(); }, Qt::BlockingQueuedConnection);
  worker_.quit(); worker_.wait();
}
void RpcServer::appendEvent(QJsonObject event) {
  QMetaObject::invokeMethod(executor_, [this,event]{try{if(events_)events_->append(event);}catch(const std::exception& e){qCritical() << "Monitoring event publication failed:" << e.what();}}, Qt::QueuedConnection);
}
void RpcServer::requestShutdown(const char* reason) {
  if (stopping_) return;
  stopping_ = true;
  stop_->shutdown();
  qInfo().noquote() << "Runtime shutdown requested:" << reason << "pid=" << QCoreApplication::applicationPid() << "active=" << busy_.load();
  for (const auto& token : activeTokens_) token->store(true);
  QTimer::singleShot(20, qApp, &QCoreApplication::quit);
}
void RpcServer::registerCapabilityProvider(const QString& name, const QString& version, CapabilityFactory factory) {
  require(!listening_ && !providers_.contains(name), "DUPLICATE_CAPABILITY", "能力必须在启动监听前注册一次。");
  capabilities_[name] = QJsonObject{{"version", version}, {"available", true}, {"loaded", false}}; providers_[name] = std::move(factory);
  mainCapabilities_ = capabilities_;
}
void RpcServer::listen() {
  require(!listening_, "IPC_LISTEN_FAILED", "Runtime already listening");
#ifdef Q_OS_WIN
  const auto host = bootstrap_.value("parentPid").toInteger(QCoreApplication::applicationPid());
  if (WindowsContainerPipe::listenIfNeeded(&server_, bootstrap_.value("socketName").toString(),
      DWORD(host), [this](QLocalSocket* socket) { attachConnection(socket); })) {
    listening_ = true;
    return;
  }
#endif
  server_.setSocketOptions(QLocalServer::UserAccessOption);
  const bool listening = server_.listen(bootstrap_.value("socketName").toString());
  require(listening, "IPC_LISTEN_FAILED", server_.errorString());
  listening_ = true;
  connect(&server_, &QLocalServer::newConnection, this, [this] {
    while (auto* socket = server_.nextPendingConnection()) attachConnection(socket);
  });
}
void RpcServer::attachConnection(QLocalSocket* socket) {
      socket->setReadBufferSize(FrameLimit + 1);
      struct State { SourceRegistry sources; QByteArray buffer; bool authenticated = false; QHash<QString, std::shared_ptr<std::atomic_bool>> pending; };
      auto state = std::make_shared<State>();
      connect(socket, &QLocalSocket::disconnected, socket, [this, socket, state] {
        for (const auto& token : state->pending) token->store(true);
        if (state->authenticated) requestShutdown("host-disconnected");
        socket->deleteLater();
      });
      connect(socket, &QLocalSocket::readyRead, socket, [this, socket, state] {
        state->buffer += socket->read(FrameLimit + 1 - state->buffer.size());
        if (state->buffer.size() > FrameLimit) { socket->abort(); return; }
        while (state->buffer.contains('\n')) {
          const int lineEnd = state->buffer.indexOf('\n'); const auto line = state->buffer.left(lineEnd); state->buffer.remove(0, lineEnd + 1);
          QJsonParseError parse; const auto doc = QJsonDocument::fromJson(line, &parse); const auto request = doc.object(); const auto id = request.value("id");
          const QString key = QString::fromUtf8(QJsonDocument(QJsonArray{id}).toJson(QJsonDocument::Compact));
          QPointer<QLocalSocket> watched(socket);
          auto reply = [watched](QJsonObject response) {
            if (!watched) return;
            auto bytes = QJsonDocument(response).toJson(QJsonDocument::Compact);
            if (bytes.size() > FrameLimit) bytes = QJsonDocument(QJsonObject{{"jsonrpc", "2.0"}, {"id", response.value("id")}, {"error", QJsonObject{{"code", -32000}, {"message", "响应过大，请使用分页或按范围读取。"}, {"data", QJsonObject{{"code", "RESPONSE_TOO_LARGE"}}}}}}).toJson(QJsonDocument::Compact);
            watched->write(bytes + '\n');
          };
          auto reject = [id, reply](const RuntimeError& e) { reply({{"jsonrpc", "2.0"}, {"id", id}, {"error", QJsonObject{{"code", -32000}, {"message", e.message}, {"data", QJsonObject{{"code", e.code}}}}}}); };
          const auto method = request.value("method").toString(); auto params = request.value("params").toObject();
          if (method == "$/cancelRequest" && state->authenticated) { const auto cancelId = QString::fromUtf8(QJsonDocument(QJsonArray{params.value("id")}).toJson(QJsonDocument::Compact)); if (state->pending.contains(cancelId)) {state->pending[cancelId]->store(true);for(auto it=tmOperations_.begin();it!=tmOperations_.end();++it)if(it.value().value("requestId")==params.value("id")){it.value()["state"]="CANCELLING";it.value()["cancellable"]=false;}}continue; }
          if (parse.error != QJsonParseError::NoError || !doc.isObject() || request.value("jsonrpc") != "2.0" || (!id.isString() && !id.isDouble()) || method.isEmpty()) { reject(RuntimeError("INVALID_REQUEST", "无效 JSON-RPC 请求。")); continue; }
          try {
            require(params.value("protocolVersion").toInt() == 1, "IPC_VERSION_MISMATCH", "IPC 协议版本不匹配。");
            if (!state->authenticated) { require(method == "runtime.hello" && params.value("token").toString() == bootstrap_.value("token").toString() && params.value("profileId") == bootstrap_.value("profileId"), "IPC_UNAUTHORIZED", "IPC 身份或 Profile 校验失败。"); state->authenticated = true; }
            require(!state->pending.contains(key), "DUPLICATE_RPC_ID", "当前请求 ID 正在执行。");
            if (method == "runtime.scope.register") {
              require(!stopping_, "RUNTIME_STOPPING", "Runtime 正在停止。");
              RequestGuard guard(std::make_shared<std::atomic_bool>(false), qint64(params.value("deadlineUtcMs").toDouble()));
              RequestGuard::checkpoint();
              reply({{"jsonrpc", "2.0"}, {"id", id}, {"result", state->sources.add(params)}});
              continue;
            }
            state->sources.expand(params);
          } catch (const RuntimeError& e) { reject(e); continue; }
          if(method=="tm.operation.status"){
            try{const auto model=params.value("modelId").toString();require(!model.isEmpty()&&model==params.value("scope").toObject().value("modelId").toString(),"MODEL_SCOPE_DENIED","长任务状态未关联当前型号。");RequestGuard guard(std::make_shared<std::atomic_bool>(false),qint64(params.value("deadlineUtcMs").toDouble()));RequestGuard::checkpoint();reply({{"jsonrpc","2.0"},{"id",id},{"result",QJsonObject{{"status","OK"},{"modelId",model},{"operation",tmOperations_.value(model,QJsonObject{{"state","IDLE"},{"cancellable",false}})}}}});}catch(const RuntimeError& e){reject(e);}continue;
          }
          if (method == "runtime.hello" || method == "runtime.version" || method == "runtime.health" || method == "runtime.status") {
            try { RequestGuard guard(std::make_shared<std::atomic_bool>(false), qint64(params.value("deadlineUtcMs").toDouble())); RequestGuard::checkpoint(); reply({{"jsonrpc", "2.0"}, {"id", id}, {"result", runtimeInformation(bootstrap_, method, mainCapabilities_, busy_.load(), stopping_)}}); } catch (const RuntimeError& e) { reject(e); }
            continue;
          }
          if (method == "runtime.shutdown") {
            try {
              RequestGuard guard(std::make_shared<std::atomic_bool>(false), qint64(params.value("deadlineUtcMs").toDouble()));
              RequestGuard::checkpoint();
              requestShutdown("host-request");
              reply({{"jsonrpc", "2.0"}, {"id", id}, {"result", QJsonObject{{"status", "STOPPING"}}}});
              socket->flush();
            } catch (const RuntimeError& e) { reject(e); }
            continue;
          }
          if (stopping_) { reject(RuntimeError("RUNTIME_STOPPING", "Runtime 正在安全停止。")); continue; }
          if (method == "test.execute.stop") {
            // Authenticate and check scope before crossing the worker boundary.
            // The normal RPC remains synchronous unless the UI opts into a
            // pending acknowledgement. Acknowledgement never means STOPPED.
            try {
              const ResourceScope scope(params);
              require(scope.actor.value("kind") == "ui", "HUMAN_APPROVAL_REQUIRED", "请从测试工作台控制运行任务。");
              RequestGuard guard(std::make_shared<std::atomic_bool>(false), qint64(params.value("deadlineUtcMs").toDouble()));
              RequestGuard::checkpoint();
              const auto runId = params.value("runId").toString();
              if (stop_->request(scope.modelId, runId) && params.value("acceptPending").toBool()) {
                reply({{"jsonrpc","2.0"}, {"id",id}, {"result",QJsonObject{
                    {"status","OK"}, {"stopPending",true}, {"runId",runId}}}});
                continue;
              }
            } catch (const RuntimeError& e) { reject(e); continue; }
          }
          if (method.startsWith("tm.testing.")) {
            reject(RuntimeError("METHOD_NOT_FOUND", "此方法仅供测试细则内核调用。"));
            continue;
          }
          const bool testRecord = method.startsWith("test.record.");
          if (testRecord && !mainCapabilities_.value("test").toObject().value("loaded").toBool()) {
            reject(RuntimeError("CAPABILITY_UNAVAILABLE", "当前 Runtime 未加载测试细则能力。"));
            continue;
          }
          auto cancelled = std::make_shared<std::atomic_bool>(false); state->pending[key] = cancelled;
          activeTokens_.insert(cancelled);
          const bool telemetry=method.startsWith("tm.");
          const bool history=method.startsWith("tm.history.");
          const bool lightRead=method=="tm.telemetry.values"||method=="tm.source.status"||method=="tm.runtime.status"||method=="tm.recording.status"||method=="tm.source.raw";
          const bool trackTmOperation=telemetry&&!lightRead&&!history;
          auto* lane=method=="event.export"?exportExecutor_:testRecord?testRecordExecutor_:history?historyExecutor_:lightRead?tmReadExecutor_:telemetry?tmExecutor_:executor_;
          QMetaObject::invokeMethod(lane, [this, state, id, key, method, params, reply, watched, cancelled,telemetry,history,testRecord,trackTmOperation] {
            QJsonObject response{{"jsonrpc", "2.0"}, {"id", id}};
            busy_.fetch_add(1);
            if(trackTmOperation){const auto model=params.value("modelId").toString();QMetaObject::invokeMethod(this,[this,model,id,method]{if(!model.isEmpty())tmOperations_[model]=QJsonObject{{"requestId",id},{"method",method},{"state","RUNNING"},{"startedAtUtc",QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)},{"cancellable",true}};},Qt::QueuedConnection);}
            try { RequestGuard guard(cancelled, qint64(params.value("deadlineUtcMs").toDouble())); RequestGuard::checkpoint();
              if (method == "event.export") {
                const auto model = params.value("modelId").toString();
                const auto scope = params.value("scope").toObject();
                require(!model.isEmpty() && model == scope.value("modelId").toString(), "MODEL_SCOPE_DENIED", "事件不属于当前授权型号。");
                EventStore snapshot(bootstrap_.value("stateDirectory").toString(), EventStore::Access::Snapshot);
                auto result = snapshot.exportEvents(model, params, scope);
                bool saved = false;
                QMetaObject::invokeMethod(executor_, [&]{ saved = events_->rememberExport(result); }, Qt::BlockingQueuedConnection);
                result["destinationRemembered"] = saved;
                if (!saved) result["message"] = "文件已导出，默认目录未保存。";
                response["result"] = result;
              } else if (testRecord) response["result"] = TestRecords{}.call(method, params, ResourceScope(params));
              else if(telemetry){RpcHandler handler;{QMutexLocker lock(&tmHandlerMutex_);handler=tmHandler_;}require(bool(handler),"CAPABILITY_UNAVAILABLE","当前 Runtime 未加载 TM 能力。");response["result"]=handler(method,params);}else response["result"] = invoke(method, params);RequestGuard::checkpoint(); }
            catch (const RuntimeError& e) { response["error"] = QJsonObject{{"code", -32000}, {"message", e.message}, {"data", QJsonObject{{"code", e.code}, {"detail", e.detail}}}}; }
            catch (const std::exception& e) { response["error"] = QJsonObject{{"code", -32603}, {"message", QString::fromUtf8(e.what())}, {"data", QJsonObject{{"code", "INTERNAL_ERROR"}}}}; }
            busy_.fetch_sub(1);
            if (history || testRecord || method.startsWith("test.")) {
              auto frames = historyReplyFrames(response);
              QMetaObject::invokeMethod(this, [this, state, key, watched, cancelled, frames = std::move(frames)] {
                state->pending.remove(key);
                activeTokens_.erase(cancelled);
                if (watched)
                  for (const auto& frame : frames) watched->write(frame);
              }, Qt::QueuedConnection);
              return;
            }
            QMetaObject::invokeMethod(this, [this, state, key, method, reply, response, cancelled,params,id,trackTmOperation] { state->pending.remove(key); activeTokens_.erase(cancelled);if(trackTmOperation){auto& operation=tmOperations_[params.value("modelId").toString()];if(operation.value("requestId")==id){const auto error=response.value("error").toObject().value("data").toObject().value("code").toString();operation["state"]=error=="REQUEST_CANCELLED"?"CANCELLED":response.contains("error")?"FAILED":"COMPLETED";operation["finishedAtUtc"]=QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);operation["cancellable"]=false;if(!error.isEmpty())operation["errorCode"]=error;}}const auto result = response.value("result").toObject(); if ((method == "runtime.capabilities" || method == "runtime.requireCapabilities") && result.contains("capabilities")) mainCapabilities_ = result.value("capabilities").toObject(); reply(response); }, Qt::QueuedConnection);
          }, Qt::QueuedConnection);
        }
      });
}
QJsonObject RpcServer::invoke(const QString& method, const QJsonObject& p) {
  if (method == "runtime.hello" || method == "runtime.version" || method == "runtime.status" || method == "runtime.health") return runtimeInformation(bootstrap_, method, capabilities_, busy_.load(), false);
  if (method == "runtime.capabilities" || method == "runtime.requireCapabilities") {
    if (method == "runtime.requireCapabilities") for (const auto& value : p.value("capabilities").toArray()) { const auto name = value.toString(); require(providers_.contains(name), "CAPABILITY_UNAVAILABLE", "所需 Native 能力缺失或已禁用。"); if (!handlers_.contains(name)) { handlers_[name] = providers_[name](*events_);if(name=="tm"){QMutexLocker lock(&tmHandlerMutex_);tmHandler_=handlers_[name];}auto description = capabilities_[name].toObject(); description["loaded"] = true; capabilities_[name] = description; } }
    return {{"status", "OK"}, {"capabilities", capabilities_}};
  }
  if (method.startsWith("event.")) {
    const auto scope = p.value("scope").toObject(); const auto model = p.value("modelId").toString(); require(!model.isEmpty() && model == scope.value("modelId").toString(), "MODEL_SCOPE_DENIED", "事件不属于当前授权型号。");
    if (method == "event.clear") return events_->clearDisplay(model, p.value("sendOnly").toBool());
    if (method == "event.query" || method == "event.subscribe") return events_->query(model, p);
    if (method == "event.export.options") return events_->exportOptions(model, scope);
    if (method == "event.describe") return {{"status", "OK"}, {"event", events_->describe(model, p.value("eventId").toString())}};
  }
  const auto capability = method.section('.', 0, 0); if (handlers_.contains(capability)) return handlers_[capability](method, p);
  throw RuntimeError(method.startsWith("tc.") ? "CAPABILITY_UNAVAILABLE" : "METHOD_NOT_FOUND", "当前 Runtime 未加载请求的能力或方法。");
}
}
