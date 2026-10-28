#include "TcService.h"
#include "RuntimeError.h"
#include <QDir>
#include <QJsonDocument>
#include <QFileInfo>
namespace vtsuite {
static QString scalarText(const QJsonValue& value) {
  return value.isString() ? value.toString() : value.isBool() ? (value.toBool() ? "true" : "false") : QString::number(value.toDouble(), 'g', 17);
}
QJsonObject TcService::memory(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  if (method == "tc.firmware.status") {
    const auto saved = getState(m.id, "firmware"); const auto rid = saved.value("resourceId").toString();
    if (rid.isEmpty()) return {{"status", "OK"}, {"selected", false}, {"parseState", "UNSELECTED"}, {"symbolCount", 0}};
    auto result = saved; result["status"] = "OK"; result["selected"] = true; result["parseState"] = m.memory.hasFirmware() && m.firmwareResourceId == rid ? "PARSED" : "NOT_LOADED";
    result["symbolCount"] = saved.value("symbolCount");
    try { const auto path = scope.resolve(rid); result["file"] = fileMetadata(path); const auto previous = saved.value("file").toObject(); const auto current = result.value("file").toObject(); if (previous.value("size") != current.value("size") || previous.value("modifiedAt") != current.value("modifiedAt")) result["parseState"] = "STALE"; }
    catch (const RuntimeError& error) { result["parseState"] = "UNAVAILABLE"; result["errorCode"] = error.code; result["message"] = error.message; }
    return result;
  }
  if (method == "tc.firmware.select") {
    const auto rid = p.value("firmwareResourceId").toString(); const auto file = scope.resolve(rid); const auto hash = fileVersion(file, 512LL * 1024 * 1024); QString error;
    vtc::MemorySymbolService parsed; require(parsed.importFirmware(file, QDir(m.directory).filePath("symbol-cache"), p.value("forceReparse").toBool(), &error), "FIRMWARE_PARSE_FAILED", error);
    require(hash == fileVersion(file, 512LL * 1024 * 1024), "FIRMWARE_CHANGED", "固件在解析期间发生变化。");
    require(parsed.firmware().sha256 == hash, "FIRMWARE_CHANGED", "解析出的固件身份与当前读取版本不一致。"); m.memory.adoptFirmware(parsed.firmware(), parsed.symbols(), parsed.cacheHits(), parsed.parseCount());
    m.firmwareResourceId = rid; m.firmwareVersion = hash;
    const QJsonObject selection{{"resourceId", rid}, {"version", hash}, {"firmware", m.memory.firmware().toJson()}, {"file", fileMetadata(file)}, {"symbolCount", m.memory.symbols().size()}};
    putState(m.id, "firmware", selection);
    auto result = selection; result["status"] = "OK"; result["parseState"] = "PARSED"; result["selected"] = true; return result;
  }
  const bool addresses = method.startsWith("tc.memory.") && p.contains("addresses");
  if (!addresses) {
    const auto saved = getState(m.id, "firmware"); const auto rid = p.value("firmwareResourceId").toString(saved.value("resourceId").toString()); require(!rid.isEmpty(), "FIRMWARE_REQUIRED", "请选择当前型号登记的 ELF/OUT 固件。");
    const auto actualVersion = fileVersion(scope.resolve(rid), 512LL * 1024 * 1024);
    if (rid == saved.value("resourceId").toString()) require(actualVersion == saved.value("version").toString(), "FIRMWARE_CHANGED", "固件已变化，必须明确重新解析后才能使用符号。");
    if (p.contains("firmwareVersion")) require(p.value("firmwareVersion").toString() == actualVersion, "FIRMWARE_CHANGED", "请求中的符号来自旧固件，请重新选择变量。");
    if (m.firmwareResourceId != rid || !m.memory.hasFirmware()) { auto request = p; request["firmwareResourceId"] = rid; memory("tc.firmware.select", request, scope, m); }
    require(fileVersion(scope.resolve(rid), 512LL * 1024 * 1024) == m.firmwareVersion, "FIRMWARE_CHANGED", "固件内容已改变，请重新选择并解析，旧符号不可继续使用。");
    if (method == "tc.firmware.describe") return {{"status", "OK"}, {"resourceId", rid}, {"version", m.firmwareVersion}, {"firmware", m.memory.firmware().toJson()}};
    if (method == "tc.symbol.search") {
      const auto matches = m.memory.searchSymbols(p.value("query").toString()); const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(100); require(offset >= 0 && limit > 0 && limit <= 200, "INVALID_ARGUMENT", "符号分页参数无效。"); QJsonArray result;
      for (int i = offset; i < matches.size() && result.size() < limit; ++i) result.append(matches[i].toJson());
      return {{"status", "OK"}, {"symbols", result}, {"total", matches.size()}, {"nextOffset", offset + limit < matches.size() ? QJsonValue(offset + limit) : QJsonValue(QJsonValue::Null)}, {"firmwareResourceId", rid}, {"firmwareVersion", m.firmwareVersion}};
    }
  }
  require(method == "tc.memory.write.preview" || method == "tc.memory.write.generate" || method == "tc.memory.dump.preview" || method == "tc.memory.dump.generate", "METHOD_NOT_FOUND", "未知内存 API。");
  const auto type = method.contains(".write.") ? vtc::MemoryOperationType::Write : vtc::MemoryOperationType::Dump;
  auto& doc = document(m, scope, p.value("protocolResourceId").toString()); activate(m, doc);
  vtc::MemorySymbolService local; QString error;
  QList<vtc::MemoryWriteOperationRequest> batchRequests;
  if (addresses) {
    const auto inputs = p.value("addresses").toArray(); require(!inputs.isEmpty() && inputs.size() <= 1000, "INVALID_ARGUMENT", "地址操作需要 1–1000 项。");
    const auto byteOrder = p.value("byteOrder").toString("little"); require(byteOrder == "little" || byteOrder == "big", "INVALID_ARGUMENT", "字节序必须是 little 或 big。");
    QList<vtc::MemoryOperation> operations;
    for (const auto& input : inputs) {
      const auto row = input.toObject(); bool valid = false; const auto address = scalarText(row.value("address")).toULongLong(&valid, 0); require(valid, "INVALID_ADDRESS", "地址必须是有效整数或 0x 十六进制。");
      vtc::MemoryOperation operation; operation.operationType = type; operation.resolvedAddress = address; operation.symbolName = QString("0x%1").arg(address, 0, 16); operation.status = QStringLiteral("正常");
      if (type == vtc::MemoryOperationType::Write) {
        require(row.contains("value"), "VALUE_REQUIRED", "内存修改必须填写 value。");
        vtc::FieldDefinition field; field.name = "地址写入值"; field.inputType = row.value("dataType").toString("uint32"); field.outputType = field.inputType; field.byteOrder = byteOrder;
        require(vtc::CommandEncoder::encodeField(field, row.value("value"), &operation.encodedData, &error), "INVALID_VALUE", error); require(operation.encodedData.size() <= 8, "INVALID_VALUE", "按地址修改只接受 1/2/4/8 字节标量。");
        operation.dataType = field.inputType; operation.symbolSize = operation.encodedData.size();
      } else { operation.dumpLength = scalarText(row.value("length")).toULongLong(&valid, 0); require(valid && operation.dumpLength > 0, "INVALID_LENGTH", "下卸长度必须大于 0。"); operation.symbolSize = operation.dumpLength; }
      operations.append(operation);
    }
    local.adoptAddressOperations(operations, byteOrder);
  } else {
    local.adoptFirmware(m.memory.firmware(), m.memory.symbols());
    auto operations = p.value("operations").toArray(); if (operations.isEmpty()) operations.append(p);
    require(operations.size() <= 1000, "INVALID_ARGUMENT", "内存操作数量超过限制。");
    const bool batch = type == vtc::MemoryOperationType::Write && std::any_of(operations.begin(), operations.end(), [](const auto& value) { const auto row = value.toObject(); return row.contains("values") || row.contains("elementCount"); });
    for (const auto& input : operations) {
      const auto row = input.toObject(); QList<vtc::SymbolDescriptor> matches;
      for (const auto& symbol : local.symbols()) if ((row.contains("symbolId") && symbol.id == qint64(row.value("symbolId").toDouble())) || (!row.value("qualifiedName").toString().isEmpty() && symbol.qualifiedName == row.value("qualifiedName").toString())) matches.append(symbol);
      require(matches.size() == 1, matches.isEmpty() ? "SYMBOL_NOT_FOUND" : "SYMBOL_AMBIGUOUS", "需要唯一的当前固件符号标识。");
      if (batch) { vtc::MemoryWriteOperationRequest request; request.firmwareSha256 = local.firmware().sha256; request.symbolId = matches.first().id; request.qualifiedName = matches.first().qualifiedName; request.values = row.value("values").toArray(); if (request.values.isEmpty() && row.contains("value")) request.values.append(row.value("value")); request.elementCount = row.value("elementCount").toInt(request.values.size()); require(!request.values.isEmpty(), "VALUE_REQUIRED", "批量内存修改需要 values。"); batchRequests.append(request); continue; }
      const int index = local.operations().size();
      require(type == vtc::MemoryOperationType::Write ? local.addWriteOperation(matches.first().id, &error) : local.addDumpOperation(matches.first().id, &error), "MEMORY_OPERATION_INVALID", error);
      if (type == vtc::MemoryOperationType::Write) { require(row.contains("value"), "VALUE_REQUIRED", "内存修改必须填写 value。"); require(local.updateWriteValue(index, scalarText(row.value("value")), &error), "INVALID_VALUE", error); }
      else if (row.contains("length")) { bool ok; const auto length = scalarText(row.value("length")).toULongLong(&ok, 0); require(ok && local.updateDumpLength(index, length, &error), "INVALID_LENGTH", error); }
    }
  }
  QJsonObject resolution; const auto generated = batchRequests.isEmpty() ? local.generateCommandsForType(m.catalog, type, p.value("commandId").toString(), &error, &resolution) : local.generateBatchWriteCommands(m.catalog, batchRequests, p.value("commandId").toString(), nullptr, &resolution, nullptr, &error); require(!generated.isEmpty(), "MEMORY_GENERATE_FAILED", error);
  require(generated.size() <= 1000, "MEMORY_PACKET_LIMIT", "生成结果超过 1000 条物理指令，请缩小范围。");
  if (method.endsWith("generate")) return {{"status", "OK"}, {"artifacts", generate(m, generated, doc, scope, type == vtc::MemoryOperationType::Write ? "memory_write" : "memory_dump", p.value("targetType").toString())}, {"sent", false}, {"resolution", resolution}};
  QJsonArray previews; const int offset = p.value("offset").toInt(), limit = p.value("limit").toInt(20); require(offset >= 0 && limit > 0 && limit <= 100, "INVALID_ARGUMENT", "内存预览分页无效。");
  for (int i = offset; i < generated.size() && previews.size() < limit; ++i) { auto q = p; q["commandId"] = generated[i].commandId; q["parameters"] = generated[i].parameters; auto result = previewJson(preview(m, scope, q), doc); result["physicalIndex"] = i; result["parameters"] = generated[i].parameters; previews.append(result); }
  return {{"status", "OK"}, {"previews", previews}, {"total", generated.size()}, {"nextOffset", offset + limit < generated.size() ? QJsonValue(offset + limit) : QJsonValue(QJsonValue::Null)}, {"resolution", resolution}, {"sent", false}};
}
}
