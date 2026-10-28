#include "TcService.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include <QCryptographicHash>
#include <QFileInfo>
#include <QDir>
namespace vtsuite {
QJsonObject withProtocolRemarks(QJsonObject decoded, const ProtocolDocument& document) {
  auto matches = decoded.value("matches").toArray();
  for (int i = 0; i < matches.size(); ++i) {
    auto match = matches[i].toObject(); const auto id = match.value("command_id").toString();
    const auto definition = std::find_if(document.commands.begin(), document.commands.end(), [&](const auto& c) { return c.commandId == id; });
    if (definition == document.commands.end()) continue;
    match["remark"] = definition->description; auto fields = match.value("fields").toArray();
    for (int j = 0; j < fields.size(); ++j) { auto field = fields[j].toObject(); const int index = field.value("field_index").toInt(-1); if (index >= 0 && index < definition->fields.size()) field["remark"] = vtc::resolvedRemark(definition->fields[index]); fields[j] = field; }
    match["fields"] = fields; matches[i] = match;
  }
  decoded["matches"] = matches; return decoded;
}
vtc::PreviewResult TcService::preview(TcModel& m, const ResourceScope& scope, const QJsonObject& p) {
  auto& doc = document(m, scope, p.value("protocolResourceId").toString()); activate(m, doc);
  const auto* command = m.catalog.findLogical(p.value("commandId").toString()); require(command != nullptr, "COMMAND_NOT_FOUND", "当前协议中未找到此指令。");
  auto selected = *command;
  if (p.contains("targetType")) { const auto target = p.value("targetType").toString(); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "目标必须是 standard 或 dynamics。"); selected.targetType = target; }
  vtc::AppConfig config; const auto cfg = getState(m.id, "interfaces");
  config.soft.standardHost = cfg.value("standard").toObject().value("host").toString("127.0.0.1"); config.soft.standardPort = quint16(cfg.value("standard").toObject().value("port").toInt(50006));
  config.soft.dynamicsHost = cfg.value("dynamics").toObject().value("host").toString("127.0.0.1"); config.soft.dynamicsPort = quint16(cfg.value("dynamics").toObject().value("port").toInt(50007));
  const auto result = vtc::CommandEncoder().preview(selected, p.value("parameters").toObject(), config);
  require(result.ok, result.errorCode.isEmpty() ? "ENCODE_FAILED" : result.errorCode, result.errorMessage);
  return result;
}
QJsonObject TcService::previewJson(const vtc::PreviewResult& r, const ProtocolDocument& doc, int offset, int length) const {
  require(offset >= 0 && length > 0 && length <= 16384 && offset <= r.encoded.size(), "INVALID_RANGE", "HEX 范围无效。");
  QJsonArray segments;
  for (const auto& s : r.segments) if (s.offset < offset + length && s.offset + s.length > offset) segments.append(QJsonObject{{"name", s.name}, {"role", s.role}, {"fieldIndex", s.fieldIndex}, {"offset", s.offset}, {"length", s.length}});
  QJsonArray checksums; for (const auto& c : r.fieldChecksums) checksums.append(QJsonObject{{"fieldIndex", c.fieldIndex}, {"algorithm", c.algorithm}, {"value", double(c.value)}, {"valid", true}});
  return {{"status", "OK"}, {"commandId", r.commandId}, {"protocolResourceId", doc.resourceId}, {"protocolVersion", doc.version}, {"targetType", r.targetType}, {"target", r.target},
    {"transport", interfaceConfiguration(doc.modelId, r.targetType)}, {"payloadSemantics", "command_payload"}, {"hex", vtc::CommandEncoder::hex(r.encoded.mid(offset, length))}, {"byteOffset", offset}, {"bytesReturned", qMin(length, int(r.encoded.size()) - offset)}, {"totalBytes", r.encoded.size()},
    {"payloadHash", QString::fromLatin1(QCryptographicHash::hash(r.encoded, QCryptographicHash::Sha256).toHex())}, {"checksumKnown", r.checksumKnown}, {"checksumValid", r.checksumValid}, {"fieldChecksums", checksums}, {"fieldMap", segments}, {"nextOffset", offset + length < r.encoded.size() ? QJsonValue(offset + length) : QJsonValue(QJsonValue::Null)}};
}
QJsonArray TcService::generate(TcModel& m, const QList<vtc::GeneratedMemoryCommand>& generated, const ProtocolDocument& doc, const ResourceScope& scope, const QString& sourceType, const QString& targetType) {
  activate(m, doc); QList<vtc::ArtifactService::BinaryInput> inputs;
  for (const auto& g : generated) {
    const auto* c = m.catalog.findLogical(g.commandId); require(c != nullptr, "COMMAND_NOT_FOUND", "生成协议不存在。");
    if (!targetType.isEmpty()) { require(targetType == "standard" || targetType == "dynamics", "INVALID_TARGET_TYPE", "发送目标无效。"); auto selected = *c; selected.targetType = targetType; m.catalog.upsert(selected); c = m.catalog.findLogical(g.commandId); }
    const auto r = vtc::CommandEncoder().preview(*c, g.parameters, {}); require(r.ok, r.errorCode, r.errorMessage);
    vtc::ArtifactService::BinaryInput input; input.bytes = r.encoded; input.sourceType = sourceType; input.sourceCommandId = c->commandId; input.name = c->name; input.category = c->category; input.checksumKnown = r.checksumKnown; input.checksumValid = r.checksumValid; input.sourceProtocolVersion = doc.version; input.physicalIndex = inputs.size(); input.createdBy = scope.actor.value("kind").toString("api");
    input.verifiedContentSha256 = QString::fromLatin1(QCryptographicHash::hash(r.encoded, QCryptographicHash::Sha256).toHex());
    input.outputPath = QDir(m.catalog.binaryContext().binRoot()).filePath("artifact_" + input.verifiedContentSha256.left(24) + "_" + c->targetType + ".bin");
    input.metadata = {{"target_type", c->targetType}, {"binary_payload_semantics", "command_payload"}, {"protocol_resource_id", doc.resourceId}, {"protocol_version", doc.version}, {"parameters", g.parameters}, {"model_id", scope.modelId}};
    inputs.append(input);
  }
  require(!inputs.isEmpty(), "NOTHING_TO_GENERATE", "没有可生成的物理指令。");
  vtc::ArtifactService artifacts(&m.catalog, m.catalogPath); QJsonArray result; QString error;
  RequestGuard::checkpoint(); require(artifacts.createBinaryBatch(inputs, &result, &error), "ARTIFACT_CREATE_FAILED", error);
  event(scope, "tc.command.generated", "OK", "已生成独立 BIN 产物，尚未发送。", {{"count", result.size()}, {"resourceRef", doc.resourceId}});
  return result;
}
QJsonObject TcService::command(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  auto& doc = document(m, scope, p.value("protocolResourceId").toString()); activate(m, doc);
  if (method == "tc.command.list" || method == "tc.command.search") {
    const auto query = p.value("query").toString(); const auto category = p.value("category").toString(); const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(100);
    require(offset >= 0 && limit >= 1 && limit <= 200, "INVALID_ARGUMENT", "指令分页参数无效。");
    QJsonArray items; int total = 0;
    const auto generator = p.value("generatorType").toString();
    for (const auto& c : doc.commands) if ((query.isEmpty() || (c.commandId + c.name + c.description).contains(query, Qt::CaseInsensitive)) && (category.isEmpty() || category == c.category) && (generator.isEmpty() || generator == c.generatorType)) { if (total >= offset && items.size() < limit) items.append(vtc::ProtocolService::summary(c)); ++total; }
    return {{"status", "OK"}, {"commands", items}, {"total", total}, {"nextOffset", offset + limit < total ? QJsonValue(offset + limit) : QJsonValue(QJsonValue::Null)}, {"protocolVersion", doc.version}};
  }
  if (method == "tc.command.describe") {
    const auto* c = m.catalog.findLogical(p.value("commandId").toString()); require(c != nullptr, "COMMAND_NOT_FOUND", "当前协议中未找到此指令。");
    auto definition = vtc::CommandCatalog::toJson(*c); const auto fields = definition.value("parameters").toArray(); const int offset = p.value("fieldOffset").toInt(), limit = p.value("fieldLimit").toInt(200);
    require(offset >= 0 && limit >= 1 && limit <= 1000, "INVALID_ARGUMENT", "字段分页参数无效。"); QJsonArray page, indices; QJsonObject initialValues; int matched = 0; const auto query = p.value("fieldQuery").toString();
    for (int i = 0; i < fields.size(); ++i) { const auto field = fields[i].toObject(); if (!query.isEmpty() && !(field.value("name").toString() + field.value("remark").toString() + field.value("unit").toString() + QString::number(i + 1)).contains(query, Qt::CaseInsensitive)) continue; if (matched++ < offset || page.size() >= limit) continue; page.append(field); indices.append(i); const auto value = vtc::resolvedInputValue(c->fields[i]); if (!value.isUndefined()) initialValues[c->fields[i].name] = value; }
    definition["parameters"] = page;
    return {{"status", "OK"}, {"definition", definition}, {"fieldIndices", indices}, {"initialValues", initialValues}, {"fieldOffset", offset}, {"fieldCount", fields.size()}, {"matchedFieldCount", matched}, {"nextFieldOffset", offset + limit < matched ? QJsonValue(offset + limit) : QJsonValue(QJsonValue::Null)}, {"protocolVersion", doc.version}, {"protocolResourceId", doc.resourceId}};
  }
  if (method == "tc.command.preview") return previewJson(preview(m, scope, p), doc, p.value("byteOffset").toInt(), p.value("byteLength").toInt(4096));
  if (method == "tc.command.previewBatch") {
    const auto items = p.value("items").toArray(); require(!items.isEmpty() && items.size() <= 100, "INVALID_ARGUMENT", "批量预览需要 1–100 项。"); QJsonArray results;
    for (const auto& item : items) { auto request = p; request.remove("items"); const auto input = item.toObject(); require(!input.contains("protocolResourceId") || input.value("protocolResourceId") == p.value("protocolResourceId"), "INVALID_ARGUMENT", "一次批量预览必须使用同一协议。"); for (const auto& key : {"commandId", "parameters", "targetType"}) if (input.contains(key)) request[key] = input[key]; results.append(previewJson(preview(m, scope, request), doc)); }
    return {{"status", "OK"}, {"previews", results}};
  }
  if (method == "tc.command.generate") {
    preview(m, scope, p);
    return {{"status", "OK"}, {"artifacts", generate(m, {{p.value("commandId").toString(), p.value("parameters").toObject(), {}}}, doc, scope, "command", p.value("targetType").toString())}};
  }
  if (method == "tc.command.decode") {
    bool ok; const auto bytes = vtc::CommandEncoder::parseHex(p.value("hex").toString(), &ok); require(ok && bytes.size() <= 65507, "INVALID_ARGUMENT", "HEX 格式无效或超过 UDP 数据报最大长度。");
    return {{"status", "OK"}, {"decoded", withProtocolRemarks(vtc::CommandDecoder().decode(bytes, doc.commands).toJson(), doc)}, {"protocolVersion", doc.version}};
  }
  throw RuntimeError("METHOD_NOT_FOUND", "未知指令 API。");
}
}
