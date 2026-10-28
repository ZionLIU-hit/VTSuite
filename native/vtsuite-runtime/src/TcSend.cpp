#include "TcService.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include <QCryptographicHash>
#include <QDateTime>
#include <QFileInfo>
#include <QHostAddress>
#include <QJsonDocument>
#include <QMessageAuthenticationCode>
#include <QSqlError>
#include <QSqlQuery>
#include <QUdpSocket>
#include <QUuid>
namespace vtsuite {
static QString compact(const QJsonObject& o) { return QString::fromUtf8(QJsonDocument(o).toJson(QJsonDocument::Compact)); }
static QString sha(const QByteArray& bytes) { return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex()); }
static QJsonObject endpoint(QJsonObject settings, const QString& target) {
  auto config = settings.value(target).toObject();
  if (config.isEmpty()) config = {{"host", "127.0.0.1"}, {"port", target == "standard" ? 50006 : 50007}, {"mode", "simulation"}, {"enabled", true}, {"wrapStandard", false}, {"maxDatagramBytes", 65507}, {"revision", "initial"}};
  return config;
}
QJsonObject TcService::interfaceConfiguration(const QString& modelId, const QString& targetType) const {
  require(targetType == "standard" || targetType == "dynamics", "INVALID_TARGET_TYPE", "当前协议的发送目标无效。"); return endpoint(getState(modelId, "interfaces"), targetType);
}
static QByteArray wireBytes(const QByteArray& payload, const QString& target, const QString& semantics, const QJsonObject& config) {
  require(semantics == "command_payload" || semantics == "full_datagram", "PAYLOAD_SEMANTICS_REQUIRED", "发送前必须明确 BIN 内容语义。");
  if (target != "standard" || semantics == "full_datagram" || !config.value("wrapStandard").toBool()) return payload;
  // Exact VTC EB65 wrapper: its legacy checksum is taken before length bytes
  // are filled. Do not silently replace this established transport format.
  QByteArray wrapped = QByteArray::fromHex("EB65EB65000000000101"); wrapped.append(payload);
  quint16 sum = 0; for (const char byte : wrapped) sum = quint16(sum + quint8(byte));
  const quint32 length = quint32(payload.size() + 8); wrapped[4] = char(length >> 24); wrapped[5] = char(length >> 16); wrapped[6] = char(length >> 8); wrapped[7] = char(length);
  wrapped.append(char(sum >> 8)); wrapped.append(char(sum)); return wrapped;
}
QJsonObject TcService::interfaces(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  const auto target = p.value("targetType").toString("standard"); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "目标必须是 standard 或 dynamics。");
  auto settings = getState(m.id, "interfaces"); auto config = endpoint(settings, target);
  if (method == "tc.interface.list") return {{"status", "OK"}, {"interfaces", QJsonArray{QJsonObject{{"targetType", "standard"}, {"configuration", endpoint(settings, "standard")}}, QJsonObject{{"targetType", "dynamics"}, {"configuration", endpoint(settings, "dynamics")}}}}, {"realSendingAllowed", allowReal_}};
  if (method == "tc.interface.describe" || method == "tc.interface.check") return {{"status", "OK"}, {"targetType", target}, {"configuration", config}, {"realSendingAllowed", allowReal_}, {"deviceConnectionVerified", false}};
  if (method == "tc.interface.review" || method == "tc.interface.update") {
    require(p.value("configuration").isObject(), "INVALID_ARGUMENT", "接口修改需要 configuration 对象。");
    const auto patch = p.value("configuration").toObject();
    for (const auto& key : {"host", "port", "mode", "enabled", "wrapStandard", "maxDatagramBytes"}) if (patch.contains(key)) config[key] = patch[key];
    QHostAddress address(config.value("host").toString()); require(!address.isNull(), "INVALID_TARGET", "发送目标必须是明确的 IP 地址。");
    const auto mode = config.value("mode").toString(); require(mode == "simulation" || mode == "real", "INVALID_INTERFACE_MODE", "接口必须区分 simulation 与 real。");
    require(mode != "simulation" || address.isLoopback(), "SIMULATION_TARGET_REQUIRED", "仿真接口只允许 loopback 地址。");
    require(mode != "real" || allowReal_, "REAL_SENDING_DISABLED", "当前 Profile 未由操作者启用真实发送能力。");
    const int port = config.value("port").toInt(), maximum = config.value("maxDatagramBytes").toInt(); require(port > 0 && port <= 65535 && maximum > 0 && maximum <= 65507, "INVALID_INTERFACE", "端口或 UDP 数据报上限无效。");
    const auto binding = compact({{"operation", "tc.interface.update"}, {"modelId", m.id}, {"targetType", target}, {"configuration", config}});
    if (method == "tc.interface.review") return {{"status", "REVIEW_REQUIRED"}, {"bindingMessage", binding}, {"configuration", config}};
    if (mode == "real") {
      const auto proof = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(), operatorSecret_.toUtf8(), QCryptographicHash::Sha256).toHex());
      require(p.value("operatorProof").toString() == proof && p.value("bindingMessage").toString() == binding, "HUMAN_APPROVAL_REQUIRED", "真实接口修改需要受控人工确认，Agent 参数不能授权。");
    }
    if (p.contains("expectedRevision")) require(p.value("expectedRevision") == endpoint(settings, target).value("revision"), "VERSION_CONFLICT", "接口配置已改变。");
    config["revision"] = QUuid::createUuid().toString(QUuid::WithoutBraces); settings[target] = config; putState(m.id, "interfaces", settings);
    event(scope, "tc.interface.updated", "OK", "发送接口配置已更新，旧请求授权不可用于新配置。", {{"target", config}, {"targetType", target}});
    return {{"status", "OK"}, {"configuration", config}, {"targetType", target}};
  }
  throw RuntimeError("METHOD_NOT_FOUND", "未知接口 API。");
}
QJsonObject TcService::send(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  const auto requestId = p.value("requestId").toString(); require(!requestId.isEmpty() && requestId.size() <= 128, "REQUEST_ID_REQUIRED", "发送必须提供稳定且不超过 128 字符的 requestId。");
  auto load = [&]() -> QJsonObject { QSqlQuery q(events_.database()); q.prepare("SELECT modelId,state,body FROM send_requests WHERE requestId=?"); q.addBindValue(requestId); require(q.exec(), "STATE_STORE_ERROR", q.lastError().text()); if (!q.next()) return {}; require(q.value(0).toString() == m.id, "MODEL_SCOPE_DENIED", "发送请求不属于当前型号。"); auto record = QJsonDocument::fromJson(q.value(2).toByteArray()).object(); record["state"] = q.value(1).toString(); return record; };
  auto save = [&](QJsonObject record) { QSqlQuery q(events_.database()); q.prepare("INSERT INTO send_requests(requestId,modelId,state,body) VALUES(?,?,?,?) ON CONFLICT(requestId) DO UPDATE SET state=excluded.state,body=excluded.body WHERE send_requests.modelId=excluded.modelId"); q.addBindValue(requestId); q.addBindValue(m.id); q.addBindValue(record.value("state").toString()); q.addBindValue(compact(record)); require(q.exec(), "STATE_STORE_ERROR", q.lastError().text()); };
  auto visible = [](QJsonObject record) { record.remove("payloadBase64"); record.remove("intent"); record.remove("input"); record.remove("sourcePath"); return record; };
  auto record = load();
  auto sendEvent = [&](const QString& type, const QString& status, const QString& summary, QJsonObject details) {
    auto auditScope = scope; const auto saved = record.value("correlation").toObject(); if (!saved.isEmpty()) auditScope.correlation = saved;
    // Event details are the immutable send-time snapshot, never a reread of a BIN.
    for (const auto& key : {"commandName", "commandId", "parameters", "commandHex", "hex", "target", "targetType", "semantics", "deviceResult", "error", "errorCode"}) if (record.contains(key) && !details.contains(key)) details[key] = record[key];
    event(auditScope, type, status, summary, details);
  };
  if (method == "tc.command.status" || method == "tc.send.review") { require(!record.isEmpty(), "REQUEST_NOT_FOUND", "发送请求不存在。"); return {{"status", "OK"}, {"request", visible(record)}}; }
  if (method == "tc.command.abort") {
    require(!record.isEmpty(), "REQUEST_NOT_FOUND", "发送请求不存在。"); const auto state = record.value("state").toString();
    if (state == "PENDING_AUTH") { record["state"] = "CANCELLED"; save(record); sendEvent("tc.send.cancelled", "CANCELLED", "未发出的请求已取消。", {{"requestId", requestId}}); }
    return {{"status", "OK"}, {"request", visible(record)}, {"recalled", false}};
  }
  if (method != "tc.send.confirm") {
    require(method == "tc.send.prepare" || method == "tc.command.send" || method == "tc.bin.send" || method == "tc.artifact.send", "METHOD_NOT_FOUND", "未知发送 API。");
    QJsonObject intent{{"modelId", m.id}}; for (const auto& key : {"protocolResourceId", "commandId", "parameters", "resourceId", "artifactId", "targetType", "expectedVersion", "expectedPayloadHash", "validityMs", "runId", "stepId"}) if (p.contains(key)) intent[key] = p[key];
    if (!record.isEmpty()) { require(record.value("intent").toString() == compact(intent), "REQUEST_ID_CONFLICT", "requestId 已绑定其他报文或参数，不能重复用于新发送。"); return {{"status", "EXISTING_REQUEST"}, {"request", visible(record)}}; }
    QByteArray payload; QString target, semantics, sourcePath, sourceVersion, protocolVersion, commandName, commandId; QJsonObject input, parameters;
    if (p.contains("artifactId")) {
      const auto* artifact = m.catalog.findBinaryByResourceId(p.value("artifactId").toString()); require(artifact != nullptr, "ARTIFACT_NOT_FOUND", "工程产物不属于当前型号。"); require(artifact->resourceSize <= 65507, "DATAGRAM_TOO_LARGE", "工程产物超过 UDP 数据报最大长度。");
      vtc::ArtifactService service(&m.catalog, m.catalogPath); QJsonObject meta; QString error; require(service.read(artifact->commandId, &meta, &payload, &error, false), "ARTIFACT_VERIFY_FAILED", error); target = artifact->targetType; semantics = vtc::effectiveBinaryPayloadSemantics(*artifact); sourceVersion = sha(payload); input = {{"artifactId", artifact->commandId}};
      commandName = artifact->name; commandId = artifact->metadata.value("source_command_id").toString(); parameters = artifact->metadata.value("parameters").toObject();
    } else if (p.contains("resourceId")) {
      sourcePath = scope.resolve(p.value("resourceId").toString()); require(QFileInfo(sourcePath).size() <= 65507, "DATAGRAM_TOO_LARGE", "BIN 超过 UDP 数据报最大长度，不会读取后截断发送。"); payload = readBounded(sourcePath, 65507); require(!payload.startsWith("VTCBIN01"), "BIN_CONTAINER_NOT_PHYSICAL", "BIN 容器不能作为一个物理报文发送，请选择其中的独立指令。"); sourceVersion = sha(payload);
      if (p.contains("expectedVersion")) require(p.value("expectedVersion").toString() == sourceVersion, "RESOURCE_CHANGED", "BIN 已变化，旧预览失效。");
      const auto info = bin("tc.bin.metadata.get", p, scope, m).value("metadata").toObject(); target = info.value("targetType").toString(); semantics = info.value("payloadSemantics").toString(); input = {{"resourceId", p.value("resourceId")}, {"binMetadata", QJsonObject{{"targetType", target}, {"payloadSemantics", semantics}}}};
      commandName = QFileInfo(sourcePath).fileName();
    } else {
      const auto r = preview(m, scope, p); payload = r.encoded; target = r.targetType; semantics = "command_payload"; auto& doc = document(m, scope, p.value("protocolResourceId").toString()); protocolVersion = doc.version; input = p; input.remove("scope"); input.remove("protocolVersion"); input.remove("deadlineUtcMs");
      commandId = p.value("commandId").toString(); const auto* definition = m.catalog.findLogical(commandId); if (definition) commandName = definition->name; parameters = r.parameters;
      if (definition) for (const auto& field : definition->fields) {
        const auto value = vtc::resolvedInputValue(field);
        if (field.inputMode.compare("fixed", Qt::CaseInsensitive) == 0 || !parameters.contains(field.name)) if (!value.isUndefined() && !value.isNull()) parameters[field.name] = value;
      }
    }
    require(!payload.isEmpty(), "EMPTY_PAYLOAD", "空报文不能发送。"); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "必须设置 BIN/指令发送目标。");
    require(!p.contains("targetType") || p.value("targetType").toString() == target, "TARGET_METADATA_CONFLICT", "BIN 发送目标与保存的元数据不一致，请先通过 metadata API 更新目标。");
    const auto config = endpoint(getState(m.id, "interfaces"), target); require(config.value("enabled").toBool(), "INTERFACE_DISABLED", "发送接口已禁用。");
    QHostAddress address(config.value("host").toString()); require(!address.isNull(), "INVALID_TARGET", "发送目标 IP 无效。"); require(config.value("mode") != "simulation" || address.isLoopback(), "SIMULATION_TARGET_REQUIRED", "仿真发令只能使用 loopback。"); require(config.value("mode") != "real" || allowReal_, "REAL_SENDING_DISABLED", "真实发送已禁用。");
    const auto logicalHash = sha(payload); if (p.contains("expectedPayloadHash")) require(p.value("expectedPayloadHash").toString() == logicalHash, "PREVIEW_CHANGED", "报文或参数已经变化，旧预览不可用于发送。");
    const auto bytes = wireBytes(payload, target, semantics, config); require(bytes.size() <= config.value("maxDatagramBytes").toInt(65507) && bytes.size() <= 65507, "DATAGRAM_TOO_LARGE", "实际封装报文超过接口上限，不会截断或发送。");
    const auto validity = p.value("validityMs").toInt(5 * 60 * 1000); require(validity > 0 && validity <= 5 * 60 * 1000, "INVALID_VALIDITY", "授权有效期必须为 1–300000ms。");
    const auto expires = double(QDateTime::currentMSecsSinceEpoch() + validity);
    QJsonObject binding{{"modelId", m.id}, {"requestId", requestId}, {"payloadHash", sha(bytes)}, {"targetType", target}, {"target", config}, {"action", "udp.writeDatagram"}, {"expiresUtcMs", expires}, {"correlation", scope.correlation}, {"nonce", QUuid::createUuid().toString(QUuid::WithoutBraces)}};
    record = {{"correlation", scope.correlation}, {"requestId", requestId}, {"modelId", m.id}, {"state", "PENDING_AUTH"}, {"intent", compact(intent)}, {"bindingMessage", compact(binding)}, {"binding", binding}, {"payloadHash", sha(bytes)}, {"logicalPayloadHash", logicalHash}, {"payloadBase64", QString::fromLatin1(bytes.toBase64())}, {"hex", vtc::CommandEncoder::hex(bytes)}, {"totalBytes", bytes.size()}, {"input", input}, {"sourcePath", sourcePath}, {"sourceVersion", sourceVersion}, {"protocolResourceVersion", protocolVersion}, {"targetType", target}, {"target", config}, {"semantics", semantics}, {"deviceResult", "UNKNOWN"}};
    record["commandName"] = commandName; record["commandId"] = commandId; record["parameters"] = parameters; record["commandHex"] = vtc::CommandEncoder::hex(payload);
    save(record); sendEvent("tc.send.requested", "PENDING_AUTH", "发送请求已创建，等待人工授权。", {{"requestId", requestId}, {"payloadHash", sha(bytes)}, {"target", config}, {"bytes", bytes.size()}});
    return {{"status", "PENDING_AUTH"}, {"request", visible(record)}};
  }
  require(!record.isEmpty(), "REQUEST_NOT_FOUND", "发送请求不存在。");
  if (record.value("state") != "PENDING_AUTH") return {{"status", "EXISTING_REQUEST"}, {"request", visible(record)}};
  const auto binding = record.value("bindingMessage").toString();
  const auto proof = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(), operatorSecret_.toUtf8(), QCryptographicHash::Sha256).toHex());
  require(!operatorSecret_.isEmpty() && p.value("bindingMessage").toString() == binding && p.value("operatorProof").toString() == proof, "HUMAN_APPROVAL_REQUIRED", "发送需要绑定当前请求的人工授权，approved=true 无效。");
  const auto decision = p.value("decision").toString(); require(decision == "approve" || decision == "deny", "INVALID_ARGUMENT", "确认必须为 approve 或 deny。");
  if (decision == "deny") { record["state"] = "AUTH_REJECTED"; save(record); sendEvent("tc.send.authorization", "AUTH_REJECTED", "人工拒绝发送。", {{"requestId", requestId}}); return {{"status", "AUTH_REJECTED"}, {"request", visible(record)}}; }
  require(QDateTime::currentMSecsSinceEpoch() < record.value("binding").toObject().value("expiresUtcMs").toDouble(), "APPROVAL_EXPIRED", "发送请求已过期，请重新预览和创建请求。");
  bool attempted = false;
  try {
    const auto target = record.value("targetType").toString(); const auto config = endpoint(getState(m.id, "interfaces"), target);
    require(config == record.value("target").toObject(), "INTERFACE_CHANGED", "接口配置已变化，旧授权失效。");
    require(config.value("enabled").toBool(), "INTERFACE_DISABLED", "接口已禁用。");
    const auto input = record.value("input").toObject();
    if (input.contains("resourceId")) {
      const auto file = scope.resolve(input.value("resourceId").toString()); require(fileVersion(file, 65507) == record.value("sourceVersion").toString(), "RESOURCE_CHANGED", "发送前 BIN 文件已变化。");
      auto q = p; q["resourceId"] = input.value("resourceId"); const auto meta = bin("tc.bin.metadata.get", q, scope, m).value("metadata").toObject(); require(QJsonObject{{"targetType", meta.value("targetType")}, {"payloadSemantics", meta.value("payloadSemantics")}} == input.value("binMetadata").toObject(), "BIN_METADATA_CHANGED", "BIN 目标或内容语义已变化，旧授权失效。");
    } else if (input.contains("artifactId")) {
      const auto* artifact = m.catalog.findBinaryByResourceId(input.value("artifactId").toString()); require(artifact && artifact->targetType == record.value("targetType").toString() && vtc::effectiveBinaryPayloadSemantics(*artifact) == record.value("semantics").toString(), "BIN_METADATA_CHANGED", "产物发送目标或内容语义已变化。");
      vtc::ArtifactService service(&m.catalog, m.catalogPath); QJsonObject metadata; QByteArray actual; QString error;
      require(service.read(input.value("artifactId").toString(), &metadata, &actual, &error, false), "ARTIFACT_VERIFY_FAILED", error); require(sha(actual) == record.value("sourceVersion").toString(), "RESOURCE_CHANGED", "产物已变化。");
    } else {
      auto& doc = document(m, scope, input.value("protocolResourceId").toString()); require(doc.version == record.value("protocolResourceVersion").toString(), "PROTOCOL_CHANGED", "协议已变化。"); const auto current = preview(m, scope, input); require(sha(current.encoded) == record.value("logicalPayloadHash").toString(), "PREVIEW_CHANGED", "参数或编码结果已变化。");
    }
    const auto bytes = QByteArray::fromBase64(record.value("payloadBase64").toString().toLatin1()); require(sha(bytes) == record.value("payloadHash").toString(), "REQUEST_CORRUPT", "持久化发送报文校验失败。");
    require(bytes.size() <= config.value("maxDatagramBytes").toInt() && bytes.size() <= 65507, "DATAGRAM_TOO_LARGE", "报文超过 UDP 接口上限。");
    RequestGuard::checkpoint(); sendEvent("tc.send.authorization", "AUTH_CONFIRMED", "人工授权已确认。", {{"requestId", requestId}, {"payloadHash", record.value("payloadHash")}, {"target", config}});
    record["state"] = "LOCAL_SENDING"; save(record);
    RequestGuard::checkpoint(); attempted = true; QString transportError; const auto written = datagramWriter_(bytes, config.value("host").toString(), quint16(config.value("port").toInt()), &transportError);
    record["state"] = written == bytes.size() ? "LOCAL_UDP_WRITTEN" : "LOCAL_SEND_FAILED"; record["bytesWritten"] = double(qMax<qint64>(written, 0)); record["deviceResult"] = "UNKNOWN";
    if (written != bytes.size()) record["error"] = transportError;
    require(events_.database().transaction(), "STATE_STORE_ERROR", "无法持久化发送结果。");
    try { save(record); sendEvent(written == bytes.size() ? "tc.send.udpWritten" : "tc.send.failed", record.value("state").toString(), written == bytes.size() ? "本机 UDP 已写入；设备执行结果未知。" : "本机 UDP 写入失败。", {{"requestId", requestId}, {"payloadHash", record.value("payloadHash")}, {"target", config}, {"hex", record.value("hex")}, {"bytesWritten", record.value("bytesWritten")}, {"deviceResult", "UNKNOWN"}}); require(events_.database().commit(), "STATE_STORE_ERROR", "发送结果提交失败。"); }
    catch (...) { events_.database().rollback(); throw; }
    return {{"status", record.value("state")}, {"request", visible(record)}};
  } catch (const RuntimeError& e) {
    if (!attempted && e.code == "REQUEST_CANCELLED") record["state"] = "CANCELLED"; else if (attempted && (record.value("state") == "LOCAL_SENDING" || record.value("state") == "LOCAL_UDP_WRITTEN")) record["state"] = "STATE_UNCERTAIN"; else record["state"] = "LOCAL_SEND_FAILED";
    record["errorCode"] = e.code; record["error"] = e.message; save(record); sendEvent("tc.send.failed", e.code, e.message, {{"requestId", requestId}}); throw;
  }
}
}
