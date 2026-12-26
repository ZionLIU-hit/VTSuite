#include "RpcPageBudget.h"
#include <QRegularExpression>
#include "TcService.h"
#include "TcControlTemplate.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include <QCryptographicHash>
#include <QDir>
#include <QFileInfo>
#include <QFile>
#include <QJsonDocument>
#include "ProtocolCommit.h"
#include <QSqlError>
#include <QSqlQuery>
#include <QSet>
#include <QUrl>
#include "TcUdpWriter.h"
#include <QUuid>
namespace vtsuite {
static QJsonObject definitionInput(const QJsonObject& p) {
  if (p.value("commands").isArray()) return {{"commands", p.value("commands")}};
  if (p.value("definition").isObject()) return {{"definition", p.value("definition")}};
  throw RuntimeError("INVALID_ARGUMENT", "需要 commands 数组或 definition 对象；文件只能通过已登记 resourceId 打开。");
}
static QStringList libraryCategories(const QJsonValue& value, const QList<vtc::CommandDefinition>& commands) {
  QStringList categories;
  for (const auto& entry : value.toArray()) { const auto name = entry.toString().trimmed(); require(!name.isEmpty(), "INVALID_CATEGORY", "分类名称不能为空。"); if (!categories.contains(name)) categories.append(name); }
  for (const auto& command : commands) if (!command.category.isEmpty() && !categories.contains(command.category)) categories.append(command.category);
  return categories;
}
static QList<vtc::CommandDefinition> applyCommandChanges(QList<vtc::CommandDefinition> commands, const QJsonArray& changes) {
  for (const auto& item : changes) {
    const auto change = item.toObject(); const auto id = change.value("commandId").toString(); require(!id.isEmpty(), "INVALID_ARGUMENT", "指令修改需要原指令 ID。");
    auto found = std::find_if(commands.begin(), commands.end(), [&](const auto& c) { return c.commandId.compare(id, Qt::CaseInsensitive) == 0; });
    if (change.value("remove").toBool()) { require(found != commands.end(), "COMMAND_NOT_FOUND", "待删除指令不存在。"); commands.erase(found); }
    else { require(change.value("definition").isObject(), "INVALID_ARGUMENT", "指令修改需要完整 definition。"); vtc::CommandDefinition definition; QString error; require(vtc::CommandCatalog::fromJson(change.value("definition").toObject(), &definition, &error), "PROTOCOL_INVALID", error); if (found == commands.end()) commands.append(definition); else *found = definition; }
  }
  return commands;
}
static QByteArray libraryBytes(const QList<vtc::CommandDefinition>& commands, const QString& format, const QJsonObject& metadata, const QStringList& categories, vtc::CommandCatalog& catalog) {
  vtc::ProtocolService parser(&catalog); QString error; QByteArray bytes;
  require(parser.exportCatalog(commands, format, {}, &bytes, &error), "PROTOCOL_EXPORT_FAILED", error);
  if (format.compare("json", Qt::CaseInsensitive) == 0) {
    auto root = metadata; const auto exported = QJsonDocument::fromJson(bytes).object();
    for (auto it = exported.begin(); it != exported.end(); ++it) root[it.key()] = it.value();
    root["categories"] = QJsonArray::fromStringList(categories); bytes = QJsonDocument(root).toJson(QJsonDocument::Indented);
  }
  return bytes;
}
std::shared_ptr<QLockFile> TcService::claimControl() {
  if (auto held = control_.lock()) return held;
  const auto directory = controlDirectory_.isEmpty() ? stateDirectory_ : controlDirectory_;
  require(QDir().mkpath(directory), "CONTROL_UNAVAILABLE", "无法创建本机控制权目录，未发令。");
  auto lease = std::make_shared<QLockFile>(QDir(directory).filePath("vtsuite-control.lock"));
  lease->setStaleLockTime(0);
  require(lease->tryLock(0), "CONTROL_BUSY", "本机其他运行实例正持有控制权，或无法取得控制锁，未发令。");
  control_ = lease;
  return lease;
}
TcService::TcService(QString stateDirectory, EventStore& events, QString operatorSecret, DatagramWriter writer, bool communicationEnabled)
  : stateDirectory_(std::move(stateDirectory)), events_(events), operatorSecret_(std::move(operatorSecret)), datagramWriter_(std::move(writer)),
    communicationEnabled_(communicationEnabled) {
  if (communicationEnabled_ && !datagramWriter_) datagramWriter_ = makeTcUdpWriter();
  QSqlQuery q(events_.database());
  require(q.exec("CREATE TABLE IF NOT EXISTS tc_state(modelId TEXT NOT NULL,key TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(modelId,key))"), "STATE_STORE_ERROR", q.lastError().text());
}
QJsonObject TcService::getState(const QString& modelId, const QString& key) const {
  if (key == "interfaces") {
    const auto found = models_.find(modelId);
    if (found != models_.end() && !found->second->interfaceConfigurations.isEmpty()) return found->second->interfaceConfigurations;
  }
  QSqlQuery q(events_.database()); q.prepare("SELECT body FROM tc_state WHERE modelId=? AND key=?"); q.addBindValue(modelId); q.addBindValue(key);
  require(q.exec(), "STATE_STORE_ERROR", q.lastError().text()); return q.next() ? QJsonDocument::fromJson(q.value(0).toByteArray()).object() : QJsonObject{};
}
void TcService::putState(const QString& modelId, const QString& key, const QJsonObject& value) {
  QSqlQuery q(events_.database()); q.prepare("INSERT INTO tc_state(modelId,key,body) VALUES(?,?,?) ON CONFLICT(modelId,key) DO UPDATE SET body=excluded.body"); q.addBindValue(modelId); q.addBindValue(key); q.addBindValue(QString::fromUtf8(QJsonDocument(value).toJson(QJsonDocument::Compact)));
  require(q.exec(), "STATE_STORE_ERROR", q.lastError().text());
}
void TcService::event(const ResourceScope& scope, const QString& type, const QString& status, const QString& summary, QJsonObject details) {
  QJsonObject e{{"modelId", scope.modelId}, {"source", scope.actor.value("kind").toString("api")}, {"type", type}, {"status", status}, {"summary", summary}, {"details", details}};
  for (auto i = scope.correlation.begin(); i != scope.correlation.end(); ++i) e[i.key()] = i.value();
  for (const auto& key : {"requestId", "runId", "stepId", "resourceRef", "target"}) if (details.contains(key)) e[key] = details[key];
  if (status.contains("FAILED") || status.contains("DENIED")) e["severity"] = "warning";
  events_.append(e);
}
TcModel& TcService::model(const ResourceScope& scope) {
  auto& result = models_[scope.modelId];
  const auto root = QFileInfo(scope.rootPath).canonicalFilePath();
  const auto commands = root.isEmpty() ? QString{} : QDir(root).filePath("指令");
  if (!result) {
    result = std::make_unique<TcModel>(); result->id = scope.modelId;
    result->directory = QDir(stateDirectory_).filePath("models/" + QString::fromLatin1(QUrl::toPercentEncoding(scope.modelId)));
    require(QDir().mkpath(result->directory), "STATE_DIRECTORY_ERROR", "无法创建型号运行状态目录。");
    result->commandValues = std::make_shared<vtc::CommandValueStore>();
    QString commandValuesError;
    result->commandValues->configure(result->directory, &commandValuesError);
    result->catalogPath = QDir(result->directory).filePath("generated-catalog.json");
    result->catalog.configureBinaryResources(result->catalogPath, QDir(result->directory).filePath("generated"));
    result->catalog.setModelCommandsDirectory(commands);
    QString error;
    const bool loaded = QFileInfo::exists(result->catalogPath)
      ? result->catalog.load(result->catalogPath, &error) : result->catalog.loadBinaryRegistry(&error);
    require(loaded, "ARTIFACT_CATALOG_INVALID", error);
  } else result->catalog.setModelCommandsDirectory(commands);
  if (result->reconcileMetadata) reconcileMetadata(*result);
  return *result;
}
ProtocolDocument& TcService::document(TcModel& model, const ResourceScope& scope, const QString& resourceId, bool reload) {
  require(!resourceId.isEmpty(), "PROTOCOL_REQUIRED", "请指定协议 resourceId，不能依赖界面选中项。");
  const auto path = scope.resolveKind(resourceId, "tc_protocol"); const auto version = fileVersion(path);
  auto it = model.documents.find(resourceId);
  if (it != model.documents.end() && !reload) {
    require(it->second.path.compare(path, Qt::CaseInsensitive) == 0 && it->second.version == version, "PROTOCOL_CHANGED", "协议来源路径或内容已改变，请重新打开；旧预览和授权已失效。"); return it->second;
  }
  ProtocolDocument doc; doc.modelId = scope.modelId; doc.resourceId = resourceId; doc.path = path; doc.version = version;
  { QFile source(path); require(source.open(QIODevice::ReadOnly), "RESOURCE_READ_FAILED", source.errorString()); const auto prefix = source.peek(4096); doc.sourceFormat = prefix.contains("<BlockTemplateConfig") ? "BlockTemplateXML" : QFileInfo(path).suffix().compare("xml", Qt::CaseInsensitive) == 0 ? (prefix.contains("<VTCCommandCatalog") ? "CanonicalXML" : "ImportedXML") : "JSON"; }
  vtc::ProtocolService parser(&model.catalog); QString error, code;
  require(parser.parse({{"path", path}}, &doc.commands, &doc.warnings, &error), "PROTOCOL_PARSE_FAILED", error);
  require(parser.validate(doc.commands, true, &code, &error), code.isEmpty() ? "PROTOCOL_INVALID" : code, error);
  if (doc.sourceFormat == "JSON") {
    doc.libraryMetadata = QJsonDocument::fromJson(readBounded(path, 64LL * 1024 * 1024)).object();
    doc.libraryMetadata.remove("commands");
    if (doc.libraryMetadata.value("schema_version") == "1.2" && doc.libraryMetadata.contains("instances")) {
      // Rebuild the table from the edited definitions; never carry stale instances through save-as.
      for (const auto *key : {"instances", "templates", "scene_snapshots"}) doc.libraryMetadata.remove(key);
    }
  }
  doc.categories = libraryCategories(doc.libraryMetadata.value("categories"), doc.commands);
  require(version == fileVersion(path), "PROTOCOL_CHANGED", "协议在读取期间发生变化，请重试打开。");
  model.documents[resourceId] = std::move(doc); return model.documents[resourceId];
}
void TcService::activate(TcModel& m, const ProtocolDocument& doc) {
  auto all = doc.commands; all.append(m.catalog.generatedArtifacts()); m.catalog.replace(all);
}
void TcService::requireCommunication() const {
  require(communicationEnabled_, "CAPABILITY_DISABLED", "遥控通信已关闭，不能发令。");
}
QJsonObject TcService::call(const QString& method, const QJsonObject& incoming) {
  RequestGuard::checkpoint();
  // Keep inspection, cancellation and rejection of existing requests available.
  if (method == "tc.send.prepare" || method == "tc.command.send" || method == "tc.bin.send"
      || method == "tc.artifact.send" || (method == "tc.send.confirm" && incoming.value("decision") != "deny"))
    requireCommunication();
  auto p=incoming;
  if(p.contains("tcPayloadId")){
    const ResourceScope payloadScope(p);
    const auto id=p.value("tcPayloadId").toString();
    require(QRegularExpression("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$").match(id).hasMatch(),"INVALID_ARGUMENT","遥控载荷 ID 无效。");
    const auto root=QFileInfo(payloadScope.rootPath).canonicalFilePath();
    require(!root.isEmpty(),"ROOT_REQUIRED","型号主目录不可访问。");
    const auto file=QDir(root).filePath(".vtsuite/tc-payloads/"+id+".json");
    const QFileInfo info(file);
    require(info.isFile()&&!info.isSymLink()&&info.canonicalFilePath().compare(file,Qt::CaseInsensitive)==0,"OUTSIDE_REGISTERED_SCOPE","遥控载荷超出型号目录。");
    QJsonParseError error;
    const auto payload=QJsonDocument::fromJson(readBounded(file,64*1024*1024),&error);
    require(error.error==QJsonParseError::NoError&&payload.isObject(),"INVALID_ARGUMENT","遥控载荷 JSON 无效。");
    for(const auto& key:{"items","operations","addresses","parameters"})if(payload.object().contains(key))p[key]=payload.object().value(key);
    p.remove("tcPayloadId");
  }
  // GUI naming contract; both routes use the same native CommandValueStore.
  if (method == "tc.command.inputs.get") return call("tc.command.values.get", p);
  if (method == "tc.command.inputs.put") return call("tc.command.values.update", p);
  if (method == "tc.command.inputs.clear") return call("tc.command.values.clear", p);
  ResourceScope scope(p); auto& m = model(scope);
  m.interfaceConfigurations = scope.interfaceConfigurations;
  const auto operationId=p.value("operationId").toString();
  const bool importCommit=method=="tc.bin.import"&&p.value("confirmCopy").toBool();
  const bool generation=method=="tc.command.generate"||method=="tc.memory.write.generate"||method=="tc.memory.dump.generate";
  if(method=="tc.operation.result"||((importCommit||generation)&&!operationId.isEmpty())){
    require(QRegularExpression("^[a-f0-9-]{36,64}$").match(operationId).hasMatch(),"INVALID_ARGUMENT","产物操作 ID 无效。");
    const auto key="artifact-operation:"+operationId;
    auto receipt=getState(m.id,key);
    if(method!="tc.operation.result"){
      auto request=p;request.remove("scope");request.remove("deadlineUtcMs");
      const auto binding=QString::fromLatin1(QCryptographicHash::hash(QJsonDocument(request).toJson(QJsonDocument::Compact),QCryptographicHash::Sha256).toHex());
      if(receipt.isEmpty()){
        putState(m.id,key,{{"state","PENDING"},{"method",method},{"binding",binding}});
        const auto result=importCommit?bin(method,p,scope,m):method=="tc.command.generate"?command(method,p,scope,m):memory(method,p,scope,m);
        const auto listKey=importCommit?QStringLiteral("files"):QStringLiteral("artifacts");
        QJsonArray rows;
        for(const auto& value:result.value(listKey).toArray()){
          auto row=value.toObject();
          // Detailed generated-artifact metadata remains available via artifact.describe.
          if(!importCommit)row.remove("metadata");
          rows.append(row);
        }
        QJsonObject summary{{"status","OK"},{"sent",false}};
        for(const auto& field:{"resolution","destinationRoot"})if(result.contains(field))summary[field]=result.value(field);
        if(importCommit){
          auto importSummary=result.value("result").toObject();importSummary.remove("resources");
          summary["result"]=importSummary;
        }
        receipt={{"state","COMPLETE"},{"method",method},{"binding",binding},{"listKey",listKey},{"rows",rows},{"summary",summary}};
        putState(m.id,key,receipt);
      }else{
        require(receipt.value("method")==method&&receipt.value("binding")==binding,"OPERATION_CONFLICT","操作 ID 已关联其他请求。");
      }
    }
    require(!receipt.isEmpty(),"OPERATION_NOT_FOUND","找不到此型号的产物操作。");
    require(receipt.value("state")=="COMPLETE","OPERATION_PENDING","产物操作结果尚未确认，请检查工作集，禁止盲目重试。");
    if(method!="tc.operation.result")return {{"status","OK"},{"operationId",operationId},{"receipt",true}};
    const auto all=receipt.value("rows").toArray();
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(200),1000);
    auto response=receipt.value("summary").toObject();
    const auto listKey=receipt.value("listKey").toString();
    const auto progress=getState(m.id,"artifact-registration:"+operationId);
    response["registeredCount"]=progress.value("count").toInt();
    response["operationId"]=operationId;response["listKey"]=listKey;response["total"]=all.size();response["offset"]=offset;response[listKey]=QJsonArray{};
    RpcPageBudget budget(response);QJsonArray rows;
    for(int index=offset;index<all.size()&&rows.size()<limit;++index)
      if(!budget.append(rows,all[index].toObject()))break;
    response[listKey]=rows;
    response["nextOffset"]=offset<all.size()-rows.size()?QJsonValue(offset+rows.size()):QJsonValue(QJsonValue::Null);
    return response;
  }
  try {
    if (method.startsWith("tc.protocol.")) return protocol(method, p, scope, m);
    if (method.startsWith("tc.interface.")) return interfaces(method, p, scope, m);
    if (method.startsWith("tc.send.") || method == "tc.command.send" || method == "tc.bin.send" || method == "tc.artifact.send" || method == "tc.command.status" || method == "tc.command.abort") return send(method, p, scope, m);
    if (method.startsWith("tc.composition.")) return composition(method, p, scope, m);
    if (method.startsWith("tc.command.")) return command(method, p, scope, m);
    if (method.startsWith("tc.bin.")) return bin(method, p, scope, m);
    if (method.startsWith("tc.artifact.")) return artifact(method, p, scope, m);
    if (method.startsWith("tc.firmware.") || method.startsWith("tc.symbol.") || method.startsWith("tc.memory.")) return memory(method, p, scope, m);
    throw RuntimeError("METHOD_NOT_FOUND", "未知遥控 API。");
  } catch (const RuntimeError& e) {
    // A failed UI preview is a diagnostic, not a send attempt. Confirmed
    // dispatch failures already have their own immutable tc.send.failed event.
    if (scope.actor.value("kind") == "ui" && method.startsWith("tc.send."))
      event(scope, "tc.review.error", e.code, e.message, {{"requestId", p.value("requestId")}, {"method", method}});
    else if (method.contains("generate") || method.contains("open") || method.contains("verify") || method.contains("send"))
      event(scope, method, e.code, e.message, {{"requestId", p.value("requestId")}});
    throw;
  }
}
QJsonObject TcService::protocol(const QString& method, const QJsonObject& request, const ResourceScope& scope, TcModel& m) {
  auto p = request;
  const auto rid = p.value("protocolResourceId").toString(p.value("resourceId").toString());
  auto destination = [&]() {
    const auto sid = p.value("sourceId").toString(), relative = p.value("relativePath").toString();
    const auto kind = scope.source(sid).value("resourceKind").toString("unspecified");
    require(kind == "tc_protocol" || kind == "unspecified", "RESOURCE_KIND_MISMATCH", "不能把遥控协议写入已登记为遥测协议或指令库的来源。");
    const auto target = scope.destination(sid, relative);
    if (QFileInfo::exists(target)) scope.resolveKind(ResourceScope::id(sid, relative), "tc_protocol");
    return target;
  };
  if (method == "tc.protocol.destination") {
    const auto source = p.value("sourceId").toString(), relative = p.value("relativePath").toString(); const auto target = destination();
    if (!QFileInfo::exists(target)) return {{"status", "OK"}, {"exists", false}};
    const auto actual = scope.resolve(ResourceScope::id(source, relative));
    return {{"status", "OK"}, {"exists", true}, {"version", fileVersion(actual)}, {"file", fileMetadata(actual)}};
  }
  if (method == "tc.protocol.template") {
    const auto generator = p.value("generatorType").toString("normal"); vtc::CommandDefinition definition;
    if (generator == "normal") { definition.commandId = "TC_001"; definition.name = "新指令"; vtc::FieldDefinition field; field.name = "参数1"; field.inputType = "uint08"; field.outputType = "uint08"; field.metadata["definition_default"] = 0; definition.fields.append(field); }
    else { require(generator == "memory_write" || generator == "memory_dump", "INVALID_ARGUMENT", "指令模板类型无效。"); vtc::CommandCatalog templates; vtc::MemorySymbolService::ensureMemoryCommands(&templates); for (const auto& candidate : templates.logicalCommands()) if (candidate.generatorType == generator) { definition = candidate; break; } }
    const auto packetFormat = p.value("packetFormat").toString(p.value("packet_format").toString(vtc::LegacyVtcPacketFormat));
    if (packetFormat == "custom" || packetFormat == "sunwise_control") {
      require(generator == "normal", "INVALID_ARGUMENT", "自定义协议只支持普通指令。");
      return {{"status", "OK"}, {"definition", vtc::CommandCatalog::toJson(controlPacketTemplate(p))}};
    }
    require(packetFormat == vtc::LegacyVtcPacketFormat || packetFormat == vtc::CcsdsPusPacketFormat, "INVALID_PACKET_FORMAT", "请选择空白协议、TW2、ZLQ 或动力学场景模板。");
    definition.packetFormat = packetFormat;
    if (packetFormat == vtc::CcsdsPusPacketFormat) {
      const auto headers = vtc::defaultCcsdsPusHeaderFields();
      for (auto i = headers.crbegin(); i != headers.crend(); ++i) definition.fields.prepend(*i);
    }
    return {{"status", "OK"}, {"definition", vtc::CommandCatalog::toJson(definition)}};
  }
  if (method == "tc.protocol.list") {
    const auto all = scope.enumerate({"xml", "json"}, p.value("sourceId").toString(), qint64(p.value("deadlineUtcMs").toDouble()), {}, "tc_protocol"); QJsonArray items; const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(100); require(offset >= 0 && limit > 0 && limit <= 500, "INVALID_ARGUMENT", "协议列表分页参数无效。");
    for (int i = offset; i < all.size() && items.size() < limit; ++i) { auto row = all[i].toObject(); if (m.documents.contains(row.value("resourceId").toString())) row["state"] = "PARSED"; items.append(row); }
    QJsonObject result{{"status", "OK"}, {"protocols", items}, {"total", all.size()}, {"payloadsRead", 0},
      {"nextOffset", offset + items.size() < all.size() ? QJsonValue(offset + items.size()) : QJsonValue(QJsonValue::Null)}};
    // Reference-aware hosts already own the table. Echoing it would overflow
    // the response frame even for an empty page of protocols.
    if (!p.value("scope").toObject().contains("sourceRef")) result["directorySources"] = scope.sources;
    return result;
  }
  if (method == "tc.protocol.close") { m.documents.erase(rid); return {{"status", "OK"}}; }
  if (method == "tc.protocol.create") {
    const auto definition = definitionInput(p);
    const auto target = destination();
    require(!QFileInfo::exists(target), "RESOURCE_EXISTS", "目标文件已存在，不会覆盖。");
    vtc::ProtocolService parser(&m.catalog); QList<vtc::CommandDefinition> commands; QString error, code;
    require(parser.parse(definition, &commands, nullptr, &error), "PROTOCOL_INVALID", error); require(parser.validate(commands, true, &code, &error), code, error);
    const auto format = QFileInfo(target).suffix().toLower(); require(format == "json", "INVALID_FORMAT", "新建协议库使用 JSON 文件。");
    const auto writtenVersion = commitProtocol(target, libraryBytes(commands, format, {}, libraryCategories(p.value("categories"), commands), m.catalog));
    return {{"status", "OK"}, {"resourceId", ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString())}, {"version", writtenVersion}};
  }
  if (method == "tc.protocol.validate" && (p.contains("commands") || p.contains("definition"))) {
    vtc::ProtocolService parser(&m.catalog); QList<vtc::CommandDefinition> commands; QString error, code; require(parser.parse(definitionInput(p), &commands, nullptr, &error), "PROTOCOL_INVALID", error); require(parser.validate(commands, true, &code, &error), code, error); return {{"status", "OK"}, {"commandCount", commands.size()}};
  }
  auto& doc = document(m, scope, rid, method == "tc.protocol.open" || method == "tc.protocol.import"); activate(m, doc);
  if (method == "tc.protocol.patch.begin") {
    require(p.value("expectedVersion").toString() == doc.version, "VERSION_CONFLICT", "协议已变化，不能开始保存旧草稿。");
    // UI saves and Agent proposals can coexist. Each caller owns its uploadId;
    // expectedVersion still prevents a stale upload from committing.
    const auto id = QUuid::createUuid().toString(QUuid::WithoutBraces);
    m.protocolUploads[id] = {{"resourceId", rid}, {"version", doc.version}, {"commandChanges", QJsonArray{}}, {"bytes", 0}};
    return {{"status", "OK"}, {"uploadId", id}};
  }
  if (method == "tc.protocol.patch.append" || method == "tc.protocol.patch.cancel" || p.contains("uploadId")) {
    const auto id = p.value("uploadId").toString(); const auto found = m.protocolUploads.find(id);
    require(found != m.protocolUploads.end() && found->second.value("resourceId") == rid, "UPLOAD_NOT_FOUND", "此协议的分段保存会话不存在，请重试保存。");
    if (method == "tc.protocol.patch.cancel") { m.protocolUploads.erase(found); return {{"status", "OK"}}; }
    require(found->second.value("version") == doc.version, "VERSION_CONFLICT", "分段上传期间协议已变化，草稿未写入磁盘。");
    if (method == "tc.protocol.patch.append") {
      require(p.value("commandChanges").isArray(), "INVALID_ARGUMENT", "分段上传需要 commandChanges 数组。");
      const auto changes = p.value("commandChanges").toArray(); const int bytes = found->second.value("bytes").toInt() + QJsonDocument(changes).toJson(QJsonDocument::Compact).size();
      require(bytes <= 64 * 1024 * 1024, "UPLOAD_TOO_LARGE", "协议变更超过 64 MiB，请分批保存。");
      auto all = found->second.value("commandChanges").toArray(); for (const auto& change : changes) all.append(change);
      found->second["commandChanges"] = all; found->second["bytes"] = bytes; return {{"status", "OK"}, {"count", all.size()}};
    }
    require(method == "tc.protocol.update" || method == "tc.protocol.saveAs" || method == "tc.protocol.export" || method == "tc.protocol.validate", "INVALID_ARGUMENT", "分段内容只可用于验证、保存、另存或导出。");
    p["commandChanges"] = found->second.value("commandChanges");
  }
  if (method == "tc.protocol.snapshot") {
    const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(20); require(offset >= 0 && limit > 0 && limit <= 20, "INVALID_ARGUMENT", "协议快照分页无效。");
    QJsonArray commands; int index = offset, size = 0;
    for (; index < doc.commands.size() && commands.size() < limit; ++index) {
      const auto value = vtc::CommandCatalog::toJson(doc.commands[index]); const int length = QJsonDocument(value).toJson(QJsonDocument::Compact).size();
      require(length <= 700000, "DEFINITION_TOO_LARGE", "单条指令超过快照传输上限，请使用分页字段接口编辑。");
      if (!commands.isEmpty() && size + length > 700000) break;
      size += length; commands.append(value);
    }
    return {{"status", "OK"}, {"resourceId", rid}, {"version", doc.version}, {"commands", commands}, {"categories", QJsonArray::fromStringList(doc.categories)}, {"total", doc.commands.size()}, {"nextOffset", index < doc.commands.size() ? QJsonValue(index) : QJsonValue(QJsonValue::Null)}};
  }
  if (method == "tc.protocol.validate" && p.contains("commandChanges")) {
    require(p.value("expectedVersion").toString() == doc.version, "VERSION_CONFLICT", "协议版本已变化，草稿验证停止。");
    const auto changed = applyCommandChanges(doc.commands, p.value("commandChanges").toArray());
    vtc::ProtocolService parser(&m.catalog); QString error, code;
    require(parser.validate(changed, true, &code, &error), code, error);
    const auto categories = libraryCategories(p.contains("categories") ? p.value("categories") : QJsonArray::fromStringList(doc.categories), changed);
    return {{"status", "OK"}, {"commandCount", changed.size()}, {"categories", QJsonArray::fromStringList(categories)}, {"version", doc.version}, {"writesFile", false}};
  }
  if (method == "tc.protocol.saveAs") {
    require(p.value("expectedVersion").toString() == doc.version, "VERSION_CONFLICT", "协议版本已改变，不能另存旧内容。");
    const auto target = destination();
    const auto format = QFileInfo(target).suffix().toLower(); require(format == "json", "INVALID_FORMAT", "另存为协议库使用 JSON 文件；其他格式请导出。");
    const bool exists = QFileInfo::exists(target); const auto targetVersion = exists ? fileVersion(scope.resolve(ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString()))) : QString{};
    require(!exists || p.value("overwrite").toBool(), "RESOURCE_EXISTS", "目标文件已存在，需要明确覆盖确认。");
    require(!exists || p.value("expectedTargetVersion").toString() == targetVersion, "VERSION_CONFLICT", "另存目标已变化，请重新确认覆盖。");
    auto changed = applyCommandChanges(doc.commands, p.value("commandChanges").toArray()); vtc::ProtocolService parser(&m.catalog); QString error, code; require(parser.validate(changed, true, &code, &error), code, error);
    const auto categories = libraryCategories(p.contains("categories") ? p.value("categories") : QJsonArray::fromStringList(doc.categories), changed);
    const auto bytes = libraryBytes(changed, format, doc.libraryMetadata, categories, m.catalog);
    require(fileVersion(scope.resolve(rid)) == doc.version, "VERSION_CONFLICT", "源协议已发生外部修改。");
    if (exists) require(fileVersion(scope.resolve(ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString()))) == targetVersion, "VERSION_CONFLICT", "另存目标已变化。");
    const auto writtenVersion = commitProtocol(target, bytes, targetVersion);
    if (p.contains("uploadId")) m.protocolUploads.erase(p.value("uploadId").toString());
    return {{"status", "OK"}, {"resourceId", ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString())}, {"version", writtenVersion}, {"file", fileMetadata(target)}};
  }
  if (method == "tc.protocol.command.create" || method == "tc.protocol.command.remove" || method == "tc.protocol.command.clone") {
    auto commands = doc.commands;
    if (method.endsWith("create")) { vtc::CommandDefinition added; QString error; require(vtc::CommandCatalog::fromJson(p.value("definition").toObject(), &added, &error), "PROTOCOL_INVALID", error); commands.append(added); }
    else { const auto commandId = p.value("commandId").toString(); auto found = std::find_if(commands.begin(), commands.end(), [&](const auto& c) { return c.commandId == commandId; }); require(found != commands.end(), "COMMAND_NOT_FOUND", "当前协议中不存在此指令。"); if (method.endsWith("remove")) { commands.erase(found); } else { auto copied = *found; copied.commandId = p.value("newCommandId").toString(); copied.name = p.value("newName").toString(copied.name + " 副本"); require(!copied.commandId.trimmed().isEmpty(), "INVALID_ARGUMENT", "复制指令需要新的 ID。"); commands.append(copied); } }
    QJsonArray serialized; for (const auto& command : commands) serialized.append(vtc::CommandCatalog::toJson(command)); auto update = p; update.remove("definition"); update["commands"] = serialized; return protocol("tc.protocol.update", update, scope, m);
  }
  if (method == "tc.protocol.category.rename" || method == "tc.protocol.category.remove") {
    const auto from = p.value("category").toString(); const auto to = method.endsWith("remove") ? QStringLiteral("未分类") : p.value("newCategory").toString().trimmed(); require(!from.isEmpty() && !to.isEmpty(), "INVALID_ARGUMENT", "分类名称不能为空。");
    QJsonArray changed; int affected = 0; for (auto command : doc.commands) { if (command.category == from) { command.category = to; ++affected; } changed.append(vtc::CommandCatalog::toJson(command)); }
    require(affected > 0, "CATEGORY_NOT_FOUND", "协议中没有此分类。"); auto update = p; update["commands"] = changed; return protocol("tc.protocol.update", update, scope, m);
  }
  if (method == "tc.protocol.open" || method == "tc.protocol.import") event(scope, "tc.protocol.loaded", "OK", "遥控协议已解析。", {{"resourceRef", rid}, {"version", doc.version}, {"commandCount", doc.commands.size()}, {"warnings", QJsonArray::fromStringList(doc.warnings)}});
  if (method == "tc.protocol.update") {
    require(p.value("expectedVersion").toString() == doc.version, "VERSION_CONFLICT", "协议版本已改变，不能覆盖外部修改。");
    require((doc.sourceFormat != "BlockTemplateXML" && doc.sourceFormat != "ImportedXML") || p.value("confirmCanonicalConversion").toBool(), "FORMAT_CONVERSION_CONFIRMATION", "此 XML 导入格式无法原样写回。请导出新文件，或明确确认转换为标准协议 XML 后保存。");
    auto changed = doc.commands;
    if (p.contains("commandChanges")) changed = applyCommandChanges(changed, p.value("commandChanges").toArray());
    else if (p.contains("definition") || p.contains("fieldEdits") || p.contains("commandPatch")) {
      const auto id = p.value("commandId").toString(); auto it = std::find_if(changed.begin(), changed.end(), [&](const auto& c) { return c.commandId == id; }); require(it != changed.end(), "COMMAND_NOT_FOUND", "找不到待编辑指令。");
      auto definition = p.contains("definition") ? p.value("definition").toObject() : vtc::CommandCatalog::toJson(*it);
      const auto patch = p.value("commandPatch").toObject(); require(!patch.contains("parameters"), "INVALID_ARGUMENT", "参数表请使用 fieldEdits，以免覆盖未加载字段。"); for (auto i = patch.begin(); i != patch.end(); ++i) definition[i.key()] = i.value();
      auto fields = definition.value("parameters").toArray();
      for (const auto& edit : p.value("fieldEdits").toArray()) {
        const auto e = edit.toObject(); const auto action = e.value("action").toString("update"); const int index = e.value("index").toInt(-1);
        require(index >= 0 && index <= fields.size(), "FIELD_NOT_FOUND", "编辑字段索引越界。");
        if (action == "insert") fields.insert(index, e.value("field"));
        else { require(index < fields.size(), "FIELD_NOT_FOUND", "编辑字段不存在。"); if (action == "remove") fields.removeAt(index); else { require(action == "update", "INVALID_ARGUMENT", "字段操作无效。"); auto field = fields[index].toObject(); const auto patch = e.value("patch").toObject(); for (auto i = patch.begin(); i != patch.end(); ++i) field[i.key()] = i.value(); for (const auto& key : e.value("removeProperties").toArray()) { field.remove(key.toString()); if (key.toString() == "definition_default") { auto metadata = field.value("metadata").toObject(); metadata.remove("definition_default"); field["metadata"] = metadata; } } fields[index] = field; } }
      }
      definition["parameters"] = fields; vtc::CommandDefinition command; QString error; require(vtc::CommandCatalog::fromJson(definition, &command, &error), "PROTOCOL_INVALID", error); *it = command;
    }
    else if (p.contains("commands")) { vtc::ProtocolService parser; QString error; changed.clear(); require(parser.parse(definitionInput(p), &changed, nullptr, &error), "PROTOCOL_INVALID", error); }
    else require(p.contains("categories"), "INVALID_ARGUMENT", "更新需要 definition、commands、commandChanges 或 categories。");
    vtc::ProtocolService parser(&m.catalog); QString error, code; require(parser.validate(changed, true, &code, &error), code, error);
    const auto categories = libraryCategories(p.contains("categories") ? p.value("categories") : QJsonArray::fromStringList(doc.categories), changed);
    const auto content = libraryBytes(changed, QFileInfo(doc.path).suffix().toLower(), doc.libraryMetadata, categories, m.catalog);
    require(fileVersion(scope.resolve(rid)) == doc.version, "VERSION_CONFLICT", "协议已发生外部修改。");
    const auto writtenVersion = commitProtocol(doc.path, content, doc.version);
    if (p.contains("uploadId")) m.protocolUploads.erase(p.value("uploadId").toString());
    doc.commands = changed; doc.categories = categories; doc.version = writtenVersion; doc.sourceFormat = QFileInfo(doc.path).suffix().compare("xml", Qt::CaseInsensitive) == 0 ? "CanonicalXML" : "JSON"; activate(m, doc);
    event(scope, "tc.protocol.saved", "OK", "协议修改已保存。", {{"resourceRef", rid}, {"version", doc.version}});
  }
  if (method == "tc.protocol.export") {
    const auto target = destination(); require(!QFileInfo::exists(target), "RESOURCE_EXISTS", "导出目标已存在，不会覆盖。");
    auto candidateDefinitions = applyCommandChanges(doc.commands, p.value("commandChanges").toArray());
    QList<vtc::CommandDefinition> changed;
    auto categories = doc.categories;
    if (p.contains("commandIds")) {
      const auto requested = p.value("commandIds").toArray(); require(!requested.isEmpty(), "INVALID_ARGUMENT", "选择导出指令时至少需要一个 commandId。");
      QSet<QString> ids, exactIds;
      for (const auto& value : requested) { const auto id = value.toString().trimmed(); require(!id.isEmpty(), "INVALID_ARGUMENT", "导出指令 ID 不能为空。"); const auto normalized = id.toCaseFolded(); require(!ids.contains(normalized), "INVALID_ARGUMENT", "导出指令 ID 重复。"); ids.insert(normalized); exactIds.insert(id); }
      for (const auto& command : candidateDefinitions) if (exactIds.contains(command.commandId)) changed.append(command);
      require(changed.size() == exactIds.size(), "COMMAND_NOT_FOUND", "所选导出指令不属于当前打开的协议库。");
      QSet<QString> selectedCategories;
      for (const auto& command : changed) {
        QString category = command.category.trimmed();
        while (!category.isEmpty()) {
          selectedCategories.insert(category);
          const auto separator = category.lastIndexOf('/');
          if (separator < 0) break;
          category = category.left(separator);
        }
      }
      categories.clear();
      for (const auto& category : doc.categories) if (selectedCategories.contains(category)) categories.append(category);
      for (const auto& command : changed) {
        QString category = command.category.trimmed();
        while (!category.isEmpty()) { if (!categories.contains(category)) categories.append(category); const auto separator = category.lastIndexOf('/'); if (separator < 0) break; category = category.left(separator); }
      }
    } else changed = std::move(candidateDefinitions);
    vtc::ProtocolService parser(&m.catalog); QString error, code; require(parser.validate(changed, true, &code, &error), code, error);
    if (p.contains("expectedVersion")) require(p.value("expectedVersion").toString() == doc.version, "VERSION_CONFLICT", "导出源协议已改变。");
    const auto format = p.value("format").toString("json");
    if (format == "docx") commitProtocolExport(target, {}, "RESOURCE_EXISTS", [&](const QString& staged) {
      require(parser.exportCatalog(changed, format, staged, nullptr, &error), "PROTOCOL_EXPORT_FAILED", error);
    });
    else commitProtocol(target, libraryBytes(changed, format, doc.libraryMetadata, libraryCategories(p.contains("categories") && !p.contains("commandIds") ? p.value("categories") : QJsonArray::fromStringList(categories), changed), m.catalog));
    if (p.contains("uploadId")) m.protocolUploads.erase(p.value("uploadId").toString());
    return {{"status", "OK"}, {"resourceId", ResourceScope::id(p.value("sourceId").toString(), p.value("relativePath").toString())}, {"file", fileMetadata(target)}};
  }
  if (method != "tc.protocol.open" && method != "tc.protocol.import" && method != "tc.protocol.describe" && method != "tc.protocol.validate" && method != "tc.protocol.update" && method != "tc.protocol.category.list") throw RuntimeError("METHOD_NOT_FOUND", "未知协议 API。");
  const auto categories = QJsonArray::fromStringList(doc.categories);
  return {{"status", "OK"}, {"resourceId", rid}, {"version", doc.version}, {"commandCount", doc.commands.size()}, {"categories", categories}, {"warnings", QJsonArray::fromStringList(doc.warnings)}, {"sourceFormat", doc.sourceFormat}, {"saveConvertsFormat", doc.sourceFormat == "BlockTemplateXML" || doc.sourceFormat == "ImportedXML"}, {"state", "PARSED"}, {"file", fileMetadata(doc.path)}};
}
}
