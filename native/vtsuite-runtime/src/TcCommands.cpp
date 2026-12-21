#include "core/SearchMatcher.h"
#include "RpcPageBudget.h"
#include "TcService.h"
#include "TcCommandControl.h"
#include "VtcBinPolicy.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include "presentation/CommandParameterPresentation.h"
#include <QCryptographicHash>
#include <QDate>
#include <QFileInfo>
#include <QFile>
#include <QDir>
#include <QHash>
#include <QJsonDocument>
#include <QSet>
namespace vtsuite {
namespace {
void checkBinDirectory(const QString& path) {
  const QFileInfo info(path);
  require(!info.isSymLink() && !info.isJunction() && (!info.exists() || info.isDir()),
      "BIN_SAVE_FAILED", "指令目录不可用或存在重定向。");
}
QString generatedPath(const QDir& directory, const QString& name, const QString& digest,
    const QByteArray& bytes, QHash<QString, QByteArray>& planned, const QString& bindingTag) {
  const int filenameBudget = 259 - QDir::toNativeSeparators(directory.absolutePath()).size() - 1;
  for (const int length : {10, 16, 24, 32, 64}) {
    const auto suffix = bindingTag + "_" + digest.left(length) + ".bin";
    const int stemBudget = qMin(80, filenameBudget - suffix.size());
    if (stemBudget < 2) break;
    const auto file = directory.filePath(vtc::ArtifactService::safeBinaryStem(name, stemBudget) + suffix);
    const auto key = file.toCaseFolded();
    if (planned.contains(key) && planned.value(key) != bytes) continue;
    if (QFileInfo(file).isSymLink()) continue;
    QFile existing(file);
    // Read only a size-matched BIN, so a short prefix collision cannot
    // replace an existing artifact or a file changed outside VTSuite.
    if (existing.exists() && (existing.size() != bytes.size() || !existing.open(QIODevice::ReadOnly)
        || existing.read(bytes.size() + 1) != bytes)) continue;
    planned.insert(key, bytes);
    return file;
  }
  throw RuntimeError("BIN_SAVE_FAILED", "无法分配指令文件名，目标目录过长或已有同名文件。");
}
}
QJsonObject withProtocolRemarks(QJsonObject decoded, const ProtocolDocument& document) {
  decoded["protocolName"] = QFileInfo(document.path).fileName();
  decoded["protocolResourceId"] = document.resourceId;
  auto matches = decoded.value("matches").toArray();
  for (int i = 0; i < matches.size(); ++i) {
    auto match = matches[i].toObject(); const auto id = match.value("command_id").toString();
    const auto definition = std::find_if(document.commands.begin(), document.commands.end(), [&](const auto& c) { return c.commandId == id; });
    if (definition != document.commands.end()) {
      match["remark"] = definition->description;
      // Dedicated ZLQ generators share the normal command shape. Carry their
      // declared identity with each candidate instead of inferring it from HEX.
      const bool injection = definition->metadata.value("parameter_injection").toBool();
      const bool replacement = definition->metadata.value("telemetry_replacement").toBool();
      if (injection || replacement) {
        match["specialKind"] = injection ? "parameter_injection" : "telemetry_replacement";
        const bool even = definition->metadata.value("pad_payload_to_even").toBool();
        if (injection == replacement || definition->packetFormat != "zlq"
            || definition->fixedLength || (definition->autoReserve && !even))
          match["specialLayoutUnsupported"] = true;
        if (even) match["specialPadByte"] = double(definition->fillByte);
      }
    }
    auto fields = match.value("fields").toArray(); QJsonArray businessRows; QList<vtc::CommandParameterRow> clipboardRows;
    for (int j = 0; j < fields.size(); ++j) {
      auto field = fields[j].toObject(); const int index = field.value("field_index").toInt(-1);
      if (definition != document.commands.end() && index >= 0 && index < definition->fields.size()) field["remark"] = vtc::resolvedRemark(definition->fields[index]);
      if (field.value("is_parameter").toBool()) {
        const auto rows = vtc::formatCommandParameterRows(QJsonArray{field});
        if (!rows.isEmpty()) {
          const auto row = rows.first(); clipboardRows.append(row);
          businessRows.append(QJsonObject{{"name", row.name}, {"value", row.value}, {"remark", field.value("remark").toString()}});
        }
      }
      fields[j] = field;
    }
    match["fields"] = fields;
    match["businessRows"] = businessRows;
    match["clipboardText"] = vtc::formatCommandParameterClipboard(match.value("command_name").toString(), id, clipboardRows);
    matches[i] = match;
  }
  decoded["matches"] = matches;
  if (decoded.value("status").toString() == QStringLiteral("UNIQUE_MATCH") && matches.size() == 1)
    decoded["match"] = matches.first();
  else decoded.remove("match");
  return decoded;
}
vtc::PreviewResult TcService::preview(TcModel& m, const ResourceScope& scope, const QJsonObject& p) {
  auto& doc = document(m, scope, p.value("protocolResourceId").toString()); activate(m, doc);
  const auto* command = m.catalog.findLogical(p.value("commandId").toString()); require(command != nullptr, "COMMAND_NOT_FOUND", "当前协议中未找到此指令。");
  auto selected = *command;
  if (p.contains("targetType")) { const auto target = p.value("targetType").toString(); require(target == "standard" || target == "dynamics", "INVALID_TARGET_TYPE", "目标必须是 standard 或 dynamics。"); selected.targetType = target; }
  auto supplied = p.value("parameters").toObject();
  for (auto& field : selected.fields) {
    if (field.inputMode == QStringLiteral("fixed")) continue;
    const auto inputType = vtc::resolvedInputDataType(field);
    if (inputType == QStringLiteral("自动长度") || inputType == QStringLiteral("校验和")) continue;
    const bool ccsdsHeaderParameter = field.packetRole == QLatin1String(vtc::CcsdsPusPacketRole::ServiceType)
      || field.packetRole == QLatin1String(vtc::CcsdsPusPacketRole::ServiceSubtype)
      || field.packetRole == QLatin1String(vtc::CcsdsPusPacketRole::DestinationAddress);
    if (!supplied.contains(field.name) && ccsdsHeaderParameter && field.packetInitialValueConfigured) {
      const auto initial = vtc::resolvedInputValue(field);
      if (!initial.isUndefined() && !initial.isNull()) supplied[field.name] = initial;
    }
    const auto value = supplied.value(field.name);
    const bool emptyText = value.isString() && value.toString().trimmed().isEmpty();
    if (!supplied.contains(field.name) || value.isUndefined() || value.isNull() || emptyText) {
      require(!field.required, "PARAMETER_REQUIRED", QStringLiteral("缺少参数：%1。请填写本次指令输入。统一指令定义中的默认值不会作为本次输入。").arg(field.name));
      // Optional fields retain the encoder's normal zero-fill behaviour, but
      // must not silently take a legacy definition_default/input_value.
      field.inputValue = QJsonValue(QJsonValue::Undefined);
      field.defaultValue = QJsonValue(QJsonValue::Undefined);
      field.outputValue = QJsonValue(QJsonValue::Undefined);
      field.metadata.remove(QStringLiteral("definition_default"));
    }
  }
  vtc::AppConfig config; const auto cfg = getState(m.id, "interfaces");
  config.soft.standardHost = cfg.value("standard").toObject().value("host").toString(); config.soft.standardPort = quint16(cfg.value("standard").toObject().value("port").toInt());
  config.soft.dynamicsHost = cfg.value("dynamics").toObject().value("host").toString(); config.soft.dynamicsPort = quint16(cfg.value("dynamics").toObject().value("port").toInt());
  const auto result = vtc::CommandEncoder().preview(selected, supplied, config);
  require(result.ok, result.errorCode.isEmpty() ? "ENCODE_FAILED" : result.errorCode, result.errorMessage);
  return result;
}
QJsonObject TcService::previewJson(const vtc::PreviewResult& r, const ProtocolDocument& doc, int offset, int length) const {
  require(offset >= 0 && length > 0 && length <= 16384 && offset <= r.encoded.size(), "INVALID_RANGE", "HEX 范围无效。");
  QJsonArray segments;
  for (const auto& s : r.segments) if (s.offset < offset + length && s.offset + s.length > offset) segments.append(QJsonObject{{"name", s.name}, {"role", s.role}, {"fieldIndex", s.fieldIndex}, {"offset", s.offset}, {"length", s.length}});
  // Keep lengths independent of HEX pagination without repeating field names or rules.
  // Above 1024 automatic lengths, return those intersecting the requested page only.
  QJsonObject lengths;
  QSet<int> pageFields;
  if (r.fieldLengths.size() > 1024)
    for (const auto& s : segments) pageFields.insert(s.toObject().value("fieldIndex").toInt());
  for (const auto& entry : r.fieldLengths) {
    const auto item = entry.toObject();
    const int index = item.value("field_index").toInt(-1);
    if (index >= 0 && (r.fieldLengths.size() <= 1024 || pageFields.contains(index)))
      lengths.insert(QString::number(index), item.value("value"));
  }
  QJsonArray checksums; for (const auto& c : r.fieldChecksums) checksums.append(QJsonObject{{"fieldIndex", c.fieldIndex}, {"algorithm", c.algorithm}, {"value", double(c.value)}, {"valid", c.algorithm != "unconfigured"}});
  QJsonObject result{{"status", "OK"}, {"commandId", r.commandId}, {"protocolResourceId", doc.resourceId}, {"protocolVersion", doc.version}, {"targetType", r.targetType}, {"target", r.target},
    {"transport", interfaceConfiguration(doc.modelId, r.targetType)}, {"payloadSemantics", "command_payload"}, {"hex", vtc::CommandEncoder::hex(r.encoded.mid(offset, length))}, {"byteOffset", offset}, {"bytesReturned", qMin(length, int(r.encoded.size()) - offset)}, {"totalBytes", r.encoded.size()},
    {"payloadHash", QString::fromLatin1(QCryptographicHash::hash(r.encoded, QCryptographicHash::Sha256).toHex())}, {"checksumKnown", r.checksumKnown}, {"checksumValid", r.checksumValid},
    {"sendabilityKnown", r.sendabilityKnown}, {"sendable", r.sendable},
    {"sendabilityMessage", r.sendabilityMessage},
    {"fieldChecksums", checksums}, {"fieldLengths", lengths}, {"fieldMap", segments}, {"nextOffset", offset + length < r.encoded.size() ? QJsonValue(offset + length) : QJsonValue(QJsonValue::Null)}};
  if (result.value("transport").toObject().value("deleted").toBool()) {
    result.remove("transport");
    result.remove("target");
  }
  for (const auto& command : doc.commands) {
    if (command.commandId != r.commandId) continue;
    const auto control = command.metadata.value("sunwise_control").toObject();
    if (!control.isEmpty()) {
      result["vtcControl"] = control;
      result["vtcNode"] = control.value("node");
      result["target"] = control.value("node");
      result.remove("transport"); // The ordinary standard endpoint is not the node's route.
    }
    break;
  }
  return result;
}
QJsonArray TcService::generate(TcModel& m, const QList<vtc::GeneratedMemoryCommand>& generated, const ProtocolDocument& doc, const ResourceScope& scope, const QString& sourceType, const QString& targetType, const QJsonObject& saveTo) {
  const bool namedSave = !saveTo.isEmpty();
  const auto outputSource = saveTo.value("sourceId").toString(), relative = saveTo.value("relativePath").toString();
  if (namedSave) {
    require(saveTo.value("protocolVersion").toString() == doc.version, "VERSION_CONFLICT", "协议定义已变化，请重新加载协议后保存。");
    require(QFileInfo(relative).suffix().compare("bin", Qt::CaseInsensitive) == 0, "INVALID_ARGUMENT", "保存文件名必须以 .bin 结尾。");
    scope.destination(outputSource, relative);
  }
  activate(m, doc); QList<vtc::ArtifactService::BinaryInput> inputs;
  const auto& context = m.catalog.binaryContext();
  const bool modelOutput = !namedSave && !scope.rootPath.isEmpty();
  require(!modelOutput || (!context.modelCommands().isEmpty() && QFileInfo(scope.rootPath).isDir() && !QFileInfo(scope.rootPath).isSymLink() && !QFileInfo(scope.rootPath).isJunction()),
      "BIN_SAVE_FAILED", "型号主目录不可用，请在型号库检查主文件夹。");
  QDir outputDirectory(modelOutput ? context.modelCommands() : QDir(context.binRoot()).filePath("指令"));
  if (!namedSave) checkBinDirectory(outputDirectory.absolutePath());
  if (modelOutput) {
    outputDirectory.setPath(outputDirectory.filePath("独立指令"));
    checkBinDirectory(outputDirectory.absolutePath());
    outputDirectory.setPath(outputDirectory.filePath(QDate::currentDate().toString(Qt::ISODate)));
    checkBinDirectory(outputDirectory.absolutePath());
  }
  QHash<QString, QByteArray> planned;
  for (const auto& g : generated) {
    vtc::PreviewResult encoded;
    if (sourceType == QStringLiteral("command")) {
      QJsonObject request{{"protocolResourceId", doc.resourceId}, {"commandId", g.commandId}, {"parameters", g.parameters}};
      if (!targetType.isEmpty()) request["targetType"] = targetType;
      encoded = preview(m, scope, request);
    }
    const auto* c = m.catalog.findLogical(g.commandId); require(c != nullptr, "COMMAND_NOT_FOUND", "生成协议不存在。");
    if (!targetType.isEmpty()) { require(targetType == "standard" || targetType == "dynamics", "INVALID_TARGET_TYPE", "发送目标无效。"); auto selected = *c; selected.targetType = targetType; m.catalog.upsert(selected); c = m.catalog.findLogical(g.commandId); }
    if (sourceType != QStringLiteral("command")) encoded = vtc::CommandEncoder().preview(*c, g.parameters, {});
    const auto& r = encoded; require(r.ok, r.errorCode, r.errorMessage);
    require(!r.sendabilityKnown || r.sendable, "COMMAND_NOT_SENDABLE",
        r.sendabilityMessage.isEmpty() ? QStringLiteral("Native 校验未证明此包可发送。") : r.sendabilityMessage);
    vtc::ArtifactService::BinaryInput input; input.bytes = r.encoded; input.sourceType = sourceType; input.sourceCommandId = c->commandId; input.name = c->name; input.category = c->category; input.checksumKnown = r.checksumKnown; input.checksumValid = r.checksumValid; input.sourceProtocolVersion = doc.version; input.physicalIndex = inputs.size(); input.createdBy = scope.actor.value("kind").toString("api");
    // Bind an interface by model-local ID, never by address or by packet bytes.
    const auto defaultId = c->metadata.value("default_interface_id").toString().trimmed();
    // Validate the newly encoded payload and register the same bytes after export.
    input.verifiedContentSha256 = QString::fromLatin1(QCryptographicHash::hash(input.bytes, QCryptographicHash::Sha256).toHex());
    if (!namedSave) {
      checkBinDirectory(outputDirectory.absolutePath());
      // A shared filename would also share the workset binding when different
      // controls happen to have identical data and display names.
      QString bindingTag;
      if (c->metadata.contains("sunwise_control")) {
        const auto key = QJsonDocument(c->metadata.value("sunwise_control").toObject()).toJson(QJsonDocument::Compact);
        bindingTag = "_" + QString::fromLatin1(QCryptographicHash::hash(key, QCryptographicHash::Sha256).toHex().left(10));
      }
      // Equal bytes generated for two interfaces must remain separate workset entries.
      if (!defaultId.isEmpty())
        bindingTag += "_i" + QString::fromLatin1(QCryptographicHash::hash(defaultId.toUtf8(), QCryptographicHash::Sha256).toHex().left(12));
      // Historical no-ID bindings can share the bytes/name but not the old destination.
      else if (c->targetType == "dynamics")
        bindingTag += "_i" + QString::fromLatin1(QCryptographicHash::hash(c->targetType.toUtf8(), QCryptographicHash::Sha256).toHex().left(12));
      input.outputPath = generatedPath(outputDirectory, c->name, input.verifiedContentSha256, r.encoded, planned, bindingTag);
      input.saveInModelCommands = modelOutput;
    }
    input.metadata = {{"target_type", c->targetType}, {"binary_payload_semantics", "command_payload"}, {"protocol_resource_id", doc.resourceId}, {"protocol_version", doc.version}, {"parameters", g.parameters}, {"model_id", scope.modelId}};
    if (c->metadata.contains("sunwise_control"))
      input.metadata["sunwise_control"] = c->metadata.value("sunwise_control");
    if (!defaultId.isEmpty()) input.metadata["default_interface_id"] = defaultId;
    inputs.append(input);
  }
  require(!inputs.isEmpty(), "NOTHING_TO_GENERATE", "没有可生成的物理指令。");
  vtc::ArtifactService artifacts(&m.catalog, m.catalogPath); QJsonArray result; QString error;
  const bool single = namedSave && sourceType == "command";
  QJsonObject identity;
  auto bindGeneratedBin = [&](const vtc::ArtifactService::BinaryInput& input) {
    const auto control = input.metadata.value("sunwise_control").toObject();
    const auto defaultId = input.metadata.value("default_interface_id").toString();
    if (!single && control.isEmpty() && defaultId.isEmpty()) return;
    const auto& hash = input.verifiedContentSha256;
    QJsonObject metadata{{"targetType", input.metadata.value("target_type")}, {"payloadSemantics", "command_payload"},
        {"catalogHash", hash},
        {"sourceCommandId", input.sourceCommandId}, {"commandCode", input.sourceCommandId},
        {"commandName", input.name}, {"category", input.category}};
    if (single) {
      metadata["sourceProtocolResourceId"] = doc.resourceId;
      metadata["sourceProtocolVersion"] = doc.version;
      for (auto it = identity.constBegin(); it != identity.constEnd(); ++it) metadata[it.key()] = it.value();
    }
    if (!control.isEmpty()) {
      metadata["vtcControl"] = control;
      metadata["vtcNode"] = control.value("node");
    }
    if (!defaultId.isEmpty()) metadata["defaultInterfaceId"] = defaultId;
    // Retain parameter provenance for ordinary single-scene generation as
    // well as the dedicated composer, never deriving it from the raw bytes.
    QJsonObject snapshot;
    if (control.value("unit_id").toInt() == 1 && input.bytes.size() == 276)
      snapshot = singleSceneSnapshot(doc, input.sourceCommandId, input.metadata.value("parameters").toObject(), hash);
    // Workset IDs are relative to a source. Index all registered aliases for
    // this output so the generated data cannot lose its binding on reopen.
    for (const auto& value : scope.sources) {
      const auto source = value.toObject();
      if (source.value("type") != "directory" || (source.value("resourceKind") != "command_library"
          && (!namedSave || source.value("id") != outputSource))) continue;
      const auto path = QDir(source.value("absolutePath").toString()).relativeFilePath(input.outputPath);
      if (path == ".." || path.startsWith("../") || QDir::isAbsolutePath(path)) continue;
      const auto rid = ResourceScope::id(source.value("id").toString(), path);
      putState(m.id, "bin-meta:" + rid, metadata);
      if (!snapshot.isEmpty()) putState(m.id, "scene-snapshot:" + rid, snapshot);
    }
  };
  if (namedSave) {
    const QFileInfo chosen(relative); const auto parent = chosen.path();
    for (int i = 0; i < inputs.size(); ++i) {
      const auto filename = inputs.size() == 1 ? chosen.fileName() : chosen.completeBaseName() + "_" + QString::number(i + 1).rightJustified(3, '0') + ".bin";
      inputs[i].outputPath = scope.destination(outputSource, parent == "." ? filename : parent + "/" + filename);
      require(!QFileInfo::exists(inputs[i].outputPath), "RESOURCE_EXISTS", "同名 BIN 已存在，请修改文件名；不会覆盖原文件。");
    }
    // Validate the finished command before committing any bytes. A per-instance
    // interface is applied to the copy only, never to the source definition.
    if (single) {
      require(inputs.size() == 1 && (!saveTo.contains("catalog") || saveTo.value("catalog").isObject()),
              "INVALID_BIN_CATALOG", "单条指令的成品设置无效。");
      auto& input = inputs.first();
      const auto patch = saveTo.value("catalog").toObject();
      identity = generatedIdentity(scope, patch, input.sourceCommandId, input.name, input.category, input.outputPath);
      const auto control = input.metadata.value("sunwise_control").toObject();
      QJsonObject meta{{"targetType", input.metadata.value("target_type")}, {"payloadSemantics", "command_payload"}};
      if (!control.isEmpty()) {
        meta["catalogHash"] = input.verifiedContentSha256;
        meta["vtcNode"] = control.value("node");
        meta["vtcControl"] = control;
      }
      assignCommandControl(meta, patch);
      if (meta.contains("vtcControlOverride")) identity["vtcControlOverride"] = meta.value("vtcControlOverride");
      else if (control.isEmpty() && meta.contains("vtcControl")) identity["vtcControl"] = meta.value("vtcControl");
      if (patch.contains("defaultInterfaceId")) {
        require(patch.value("defaultInterfaceId").isString(), "INVALID_INTERFACE", "默认接口标识无效。");
        const auto route = patch.value("defaultInterfaceId").toString();
        if (route.isEmpty()) input.metadata.remove("default_interface_id");
        else {
          validateEditInterface(m.id, meta, input.bytes, route, patch.value("interfaceRevision").toString());
          input.metadata["default_interface_id"] = route;
        }
      }
    }
    RequestGuard::checkpoint(); require(artifacts.exportBinaryCopies(inputs, &error), "BIN_SAVE_FAILED", error);
    for (const auto& input : inputs) bindGeneratedBin(input);
    for (const auto& input : inputs) {
      QJsonObject row{{"name", QFileInfo(input.outputPath).fileName()}, {"path", input.outputPath},
          {"source_command_id", input.sourceCommandId}, {"source_protocol_version", doc.version},
          {"physical_index", input.physicalIndex}, {"target_type", input.metadata.value("target_type")},
          {"binary_payload_semantics", "command_payload"}, {"size", input.bytes.size()},
          {"sha256", input.verifiedContentSha256}, {"saved", true}};
      if (single) {
        row["commandCode"] = identity.value("commandCode");
        row["generatedSourceId"] = outputSource;
        row["generatedRelativePath"] = QDir::fromNativeSeparators(relative);
      }
      if (input.metadata.contains("default_interface_id")) row["default_interface_id"] = input.metadata.value("default_interface_id");
      result.append(row);
    }
    event(scope, "tc.bin.saved", "OK", "BIN 已按指定名称保存，尚未发送。", {{"count", result.size()}, {"resourceRef", doc.resourceId}});
    return result;
  }
  RequestGuard::checkpoint(); require(artifacts.createBinaryBatch(inputs, &result, &error), "ARTIFACT_CREATE_FAILED", error);
  for (const auto& input : inputs) bindGeneratedBin(input);
  for (int i = 0; i < result.size(); ++i) {
    auto row = result.at(i).toObject();
    const auto metadata = row.value("metadata").toObject();
    if (metadata.contains("default_interface_id")) {
      row["default_interface_id"] = metadata.value("default_interface_id");
      result[i] = row;
    }
  }
  event(scope, "tc.command.generated", "OK", "已生成独立 BIN 产物，尚未发送。", {{"count", result.size()}, {"resourceRef", doc.resourceId}});
  return result;
}
QJsonObject TcService::command(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  auto& doc = document(m, scope, p.value("protocolResourceId").toString()); activate(m, doc);
  if (method == "tc.command.values.get" || method == "tc.command.values.update" || method == "tc.command.values.clear") {
    const auto commandId = p.value("commandId").toString();
    require(!commandId.isEmpty(), "INVALID_ARGUMENT", "最近输入操作需要指令 ID。");
    require(m.commandValues != nullptr && m.commandValues->loadError().isEmpty(), "COMMAND_VALUES_READ_FAILED", m.commandValues ? m.commandValues->loadError() : QStringLiteral("最近使用值存储未初始化。"));
    const auto identity = doc.resourceId;
    if (method == "tc.command.values.clear") {
      QString error; require(m.commandValues->clear(identity, commandId, &error), "COMMAND_VALUES_WRITE_FAILED", error);
      return {{"status", "OK"}, {"protocolResourceId", doc.resourceId}, {"commandId", commandId}, {"values", QJsonObject{}}, {"bindings", QJsonObject{}}};
    }
    const auto definition = std::find_if(doc.commands.begin(), doc.commands.end(), [&](const auto& item) { return item.commandId == commandId; });
    require(definition != doc.commands.end() && !definition->binaryPassthrough, "COMMAND_NOT_FOUND", "当前协议库中不存在此生成指令。");
    auto savedValues = [&] { return m.commandValues->values(identity, *definition); };
    auto valueBindings = [&](const QJsonObject& values) {
      QJsonObject result; QMap<QString, int> counts;
      for (const auto& field : definition->fields) if (field.inputMode != QStringLiteral("fixed")) ++counts[field.name];
      for (const auto& field : definition->fields) if (field.inputMode != QStringLiteral("fixed") && counts.value(field.name) == 1 && values.contains(field.name))
        result[field.name] = QJsonObject{{"input_type", vtc::resolvedInputDataType(field)}, {"data_type", vtc::resolvedOutputDataType(field)}, {"input_mode", field.inputMode}};
      return result;
    };
    if (method == "tc.command.values.get") {
      const auto values = savedValues();
      return {{"status", "OK"}, {"protocolResourceId", doc.resourceId}, {"commandId", commandId}, {"values", values}, {"bindings", valueBindings(values)}};
    }
    QString error;
    const auto raw = p.value("values").toObject();
    const auto requestedBindings = p.value("bindings").toObject();
    for (auto it = raw.begin(); it != raw.end(); ++it) {
      int matches = 0;
      const vtc::FieldDefinition* match = nullptr;
      for (const auto& field : definition->fields) if (field.name == it.key() && field.inputMode != QStringLiteral("fixed")) { ++matches; match = &field; }
      require(matches == 1, matches == 0 ? "FIELD_NOT_FOUND" : "FIELD_IDENTITY_AMBIGUOUS", matches == 0 ? QStringLiteral("最近输入包含不属于当前指令的参数：%1").arg(it.key()) : QStringLiteral("参数名称重复，不能安全恢复最近输入：%1").arg(it.key()));
      const auto requested = requestedBindings.value(it.key()).toObject();
      require(requested.value("input_type").toString() == vtc::resolvedInputDataType(*match)
        && requested.value("data_type").toString() == vtc::resolvedOutputDataType(*match)
        && requested.value("input_mode").toString() == match->inputMode,
        "FIELD_DEFINITION_CHANGED", QStringLiteral("参数定义在最近输入保存前发生变化：%1。请重新打开指令后再录入。").arg(it.key()));
    }
    require(m.commandValues->put(identity, *definition, raw, &error), "COMMAND_VALUES_WRITE_FAILED", error);
    const auto values = savedValues();
    return {{"status", "OK"}, {"protocolResourceId", doc.resourceId}, {"commandId", commandId}, {"values", values}, {"bindings", valueBindings(values)}};
  }
  if (method == "tc.command.list" || method == "tc.command.search") {
    const SearchMatcher matches(p.value("query").toString()); const auto category = p.value("category").toString(); const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(100);
    require(offset >= 0 && limit >= 1 && limit <= 200, "INVALID_ARGUMENT", "指令分页参数无效。");
    QJsonArray items; int total = 0;
    const auto generator = p.value("generatorType").toString();
    for (const auto& c : doc.commands) {
      if ((!category.isEmpty() && category != c.category) || (!generator.isEmpty() && generator != c.generatorType)) continue;
      const auto node = c.metadata.value("sunwise_control").toObject().value("node");
      if (!matches({c.commandId, c.name, c.description, c.category.isEmpty() ? QStringLiteral("未分类") : c.category,
                    node.isString() ? vtcSearchAlias(c.commandId, true) : QString(),
                    node.isString() ? vtcSearchAlias(c.commandId) : QString()})) continue;
      if (total++ >= offset && items.size() < limit) {
        auto summary = vtc::ProtocolService::summary(c);
        if (node.isString()) summary["vtcNode"] = node;
        if (c.metadata.contains("sunwise_control")) summary["vtcControl"] = c.metadata.value("sunwise_control");
        const auto defaultId = c.metadata.value("default_interface_id").toString().trimmed();
        if (!defaultId.isEmpty()) summary["defaultInterfaceId"] = defaultId;
        items.append(summary);
      }
    }
    return {{"status", "OK"}, {"commands", items}, {"total", total}, {"nextOffset", offset + limit < total ? QJsonValue(offset + limit) : QJsonValue(QJsonValue::Null)}, {"protocolVersion", doc.version}};
  }
  if (method == "tc.command.describe") {
    const auto* c = m.catalog.findLogical(p.value("commandId").toString()); require(c != nullptr, "COMMAND_NOT_FOUND", "当前协议中未找到此指令。");
    auto definition = vtc::CommandCatalog::toJson(*c); const auto fields = definition.value("parameters").toArray(); const int offset = p.value("fieldOffset").toInt(), limit = p.value("fieldLimit").toInt(200);
    require(offset>=0&&limit>=1&&limit<=1000,"INVALID_ARGUMENT","字段分页参数无效。");
    definition["parameters"]=QJsonArray{};
    QJsonObject result{{"status","OK"},{"definition",definition},{"fieldIndices",QJsonArray{}},{"initialValues",QJsonObject{}},
      {"fieldOffset",offset},{"fieldCount",fields.size()},{"protocolVersion",doc.version},{"protocolResourceId",doc.resourceId}};
    RpcPageBudget budget(result);QJsonArray page,indices,counted;QJsonObject initialValues;
    int matched=0;bool full=false;const SearchMatcher matches(p.value("fieldQuery").toString());
    for(int i=0;i<fields.size();++i){
      const auto field=fields[i].toObject();
      if (!matches.empty() && !matches({field.value("name").toString(), field.value("remark").toString(),
                                        field.value("unit").toString(), QString::number(i + 1)})) continue;
      if(matched++<offset||full||page.size()>=limit)continue;
      auto value=vtc::resolvedInputValue(c->fields[i]);
      if (c->packetFormat == "sunwise_control" && (value.isNull() || value.isUndefined() || (value.isString() && value.toString().isEmpty())))
        value = c->fields[i].metadata.value("xlsx_initial_value");
      QJsonObject row{{"field",field},{"index",i}};
      if(!value.isUndefined())row["initial"]=QJsonObject{{c->fields[i].name,value}};
      if(!budget.append(counted,row)){full=true;continue;}
      page.append(field);indices.append(i);
      if(!value.isUndefined())initialValues[c->fields[i].name]=value;
    }
    definition["parameters"]=page;result["definition"]=definition;
    result["fieldIndices"]=indices;result["initialValues"]=initialValues;result["matchedFieldCount"]=matched;
    result["nextFieldOffset"]=offset<matched-page.size()?QJsonValue(offset+page.size()):QJsonValue(QJsonValue::Null);
    return result;
  }
  if (method == "tc.command.preview") return previewJson(preview(m, scope, p), doc, p.value("byteOffset").toInt(), p.value("byteLength").toInt(4096));
  if (method == "tc.command.previewBatch") {
    const auto items = p.value("items").toArray();
    require(!items.isEmpty() && items.size() <= 100, "INVALID_ARGUMENT", "批量预览需要 1–100 项。");
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(100),100);
    QJsonObject result{{"status","OK"},{"previews",QJsonArray{}},{"total",items.size()},{"offset",offset},{"limit",limit}};
    RpcPageBudget budget(result);QJsonArray previews;
    for(int i=offset;i<items.size()&&previews.size()<limit;++i){
      auto request=p;request.remove("items");
      const auto input=items[i].toObject();
      require(!input.contains("protocolResourceId")||input.value("protocolResourceId")==p.value("protocolResourceId"),"INVALID_ARGUMENT","一次批量预览必须使用同一协议。");
      for(const auto& key:{"commandId","parameters","targetType"})if(input.contains(key))request[key]=input[key];
      if(!budget.append(previews,previewJson(preview(m,scope,request),doc)))break;
    }
    result["previews"]=previews;
    result["nextOffset"]=offset<items.size()-previews.size()?QJsonValue(offset+previews.size()):QJsonValue(QJsonValue::Null);
    return result;
  }
  if (method == "tc.command.generate") {
    require(!p.contains("saveTo") || (p.value("saveTo").isObject() && !p.value("saveTo").toObject().isEmpty()), "INVALID_ARGUMENT", "保存位置无效，未生成文件。");
    return {{"status", "OK"}, {"artifacts", generate(m, {{p.value("commandId").toString(), p.value("parameters").toObject(), {}}}, doc, scope, "command", p.value("targetType").toString(), p.value("saveTo").toObject())}, {"sent", false}};
  }
  if (method == "tc.command.decode") {
    bool ok; const auto bytes = vtc::CommandEncoder::parseHex(p.value("hex").toString(), &ok); require(ok && bytes.size() <= 65507, "INVALID_ARGUMENT", "HEX 格式无效或超过 UDP 数据报最大长度。");
    return {{"status", "OK"}, {"decoded", withProtocolRemarks(vtc::CommandDecoder().decode(bytes, doc.commands).toJson(), doc)}, {"protocolVersion", doc.version}};
  }
  throw RuntimeError("METHOD_NOT_FOUND", "未知指令 API。");
}
}
