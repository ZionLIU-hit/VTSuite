#include "RpcServer.h"
#include "RuntimeError.h"
#include <QCoreApplication>
#include <QDateTime>
#include <QJsonDocument>
#include <QLocalSocket>
#include <QPointer>
#include <QSet>
#include <QTimer>
namespace vtsuite {
constexpr qint64 FrameLimit = 1024 * 1024;
RpcServer::RpcServer(QJsonObject b, EventStore& e) : bootstrap_(std::move(b)), events_(e) {}
void RpcServer::registerCapability(const QString& name, const QString& version, RpcHandler handler) {
  require(!handlers_.contains(name), "DUPLICATE_CAPABILITY", "能力已注册。");
  capabilities_[name] = QJsonObject{{"version", version}, {"available", true}}; handlers_[name] = std::move(handler);
}
void RpcServer::listen() {
  server_.setSocketOptions(QLocalServer::UserAccessOption);
  require(server_.listen(bootstrap_.value("socketName").toString()), "IPC_LISTEN_FAILED", server_.errorString());
  connect(&server_, &QLocalServer::newConnection, this, [this] {
    while (auto* socket = server_.nextPendingConnection()) {
      socket->setReadBufferSize(FrameLimit + 1);
      struct State { QByteArray buffer; bool authenticated = false; QSet<QString> canceled; QSet<QString> pending; };
      auto state = std::make_shared<State>();
      connect(socket, &QLocalSocket::disconnected, socket, &QObject::deleteLater);
      connect(socket, &QLocalSocket::readyRead, socket, [this, socket, state] {
        state->buffer += socket->read(FrameLimit + 1 - state->buffer.size());
        if (state->buffer.size() > FrameLimit) { socket->abort(); return; }
        while (state->buffer.contains('\n')) {
          const int lineEnd = state->buffer.indexOf('\n');
          const auto line = state->buffer.left(lineEnd); state->buffer.remove(0, lineEnd + 1);
          QJsonParseError parse; const auto doc = QJsonDocument::fromJson(line, &parse); auto request = doc.object();
          const auto id = request.value("id"); const QString key = QString::fromUtf8(QJsonDocument(QJsonArray{id}).toJson(QJsonDocument::Compact));
          auto reply = [socket](QJsonObject response) {
            auto bytes = QJsonDocument(response).toJson(QJsonDocument::Compact);
            if (bytes.size() > FrameLimit) bytes = QJsonDocument(QJsonObject{{"jsonrpc", "2.0"}, {"id", response.value("id")}, {"error", QJsonObject{{"code", -32000}, {"message", "响应过大，请使用分页或按范围读取。"}, {"data", QJsonObject{{"code", "RESPONSE_TOO_LARGE"}}}}}}).toJson(QJsonDocument::Compact);
            socket->write(bytes + '\n');
          };
          const auto method = request.value("method").toString(); const auto params = request.value("params").toObject();
          if (method == "$/cancelRequest" && state->authenticated) { state->canceled.insert(QString::fromUtf8(QJsonDocument(QJsonArray{params.value("id")}).toJson(QJsonDocument::Compact))); continue; }
          if (parse.error != QJsonParseError::NoError || !doc.isObject() || request.value("jsonrpc") != "2.0" || (!id.isString() && !id.isDouble()) || method.isEmpty()) {
            reply({{"jsonrpc", "2.0"}, {"id", id}, {"error", QJsonObject{{"code", -32600}, {"message", "无效 JSON-RPC 请求。"}}}}); continue;
          }
          if (state->pending.contains(key)) { socket->abort(); return; }
          state->pending.insert(key);
          QTimer::singleShot(0, socket, [this, socket, state, request, id, key, method, params, reply] {
            QJsonObject response{{"jsonrpc", "2.0"}, {"id", id}};
            try {
              require(!state->canceled.remove(key), "REQUEST_CANCELLED", "请求已取消。");
              require(params.value("protocolVersion").toInt() == 1, "IPC_VERSION_MISMATCH", "IPC 协议版本不匹配。");
              if (!state->authenticated) {
                require(method == "runtime.hello" && params.value("token").toString() == bootstrap_.value("token").toString() && params.value("profileId") == bootstrap_.value("profileId"), "IPC_UNAUTHORIZED", "IPC 身份或 Profile 校验失败。");
                state->authenticated = true;
              }
              const auto deadline = params.value("deadlineUtcMs").toDouble(0);
              require(!deadline || QDateTime::currentMSecsSinceEpoch() < deadline, "REQUEST_TIMEOUT", "请求已超时，未执行。");
              response["result"] = invoke(method, params);
            } catch (const RuntimeError& e) { response["error"] = QJsonObject{{"code", -32000}, {"message", e.message}, {"data", QJsonObject{{"code", e.code}, {"detail", e.detail}}}}; }
            catch (const std::exception& e) { response["error"] = QJsonObject{{"code", -32603}, {"message", QString::fromUtf8(e.what())}, {"data", QJsonObject{{"code", "INTERNAL_ERROR"}}}}; }
            state->pending.remove(key); reply(response);
          });
        }
      });
    }
  });
}
QJsonObject RpcServer::invoke(const QString& method, const QJsonObject& p) {
  if (method == "runtime.hello" || method == "runtime.version") return {{"status", "OK"}, {"version", VTSUITE_RUNTIME_VERSION}, {"protocolVersion", 1}, {"pid", double(QCoreApplication::applicationPid())}, {"profileId", bootstrap_.value("profileId")}};
  if (method == "runtime.status" || method == "runtime.health") return {{"status", "OK"}, {"state", "READY"}, {"capabilities", capabilities_}};
  if (method == "runtime.capabilities") return {{"status", "OK"}, {"capabilities", capabilities_}};
  if (method == "runtime.shutdown") { QTimer::singleShot(20, qApp, &QCoreApplication::quit); return {{"status", "STOPPING"}}; }
  if (method.startsWith("event.")) {
    auto scope = p.value("scope").toObject(); const auto model = p.value("modelId").toString();
    require(!model.isEmpty() && model == scope.value("modelId").toString(), "MODEL_SCOPE_DENIED", "事件不属于当前授权型号。");
    if (method == "event.query" || method == "event.subscribe" || method == "event.export") return events_.query(model, p);
    if (method == "event.describe") return {{"status", "OK"}, {"event", events_.describe(model, p.value("eventId").toString())}};
  }
  const auto capability = method.section('.', 0, 0);
  if (handlers_.contains(capability)) return handlers_[capability](method, p);
  throw RuntimeError(method.startsWith("tc.") ? "CAPABILITY_UNAVAILABLE" : "METHOD_NOT_FOUND", "当前 Runtime 未提供请求的能力或方法。");
}
}
