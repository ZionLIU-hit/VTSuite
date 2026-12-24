#include "RpcPageBudget.h"
#include "TcService.h"
#include "RuntimeError.h"
#include <QDir>
#include <QJsonDocument>
#include <QFileInfo>
#include <limits>
#include <QRegularExpression>
#ifdef Q_OS_WIN
#include <qt_windows.h>
#elif defined(Q_OS_LINUX)
#include <sys/stat.h>
#endif
namespace vtsuite {
vtc::SymbolDescriptor uniqueFirmwareSymbol(const QList<vtc::SymbolDescriptor>& symbols, const QJsonObject& selector) {
  QList<vtc::SymbolDescriptor> matches;
  const auto name = selector.value("qualifiedName").toString();
  for (const auto& symbol : symbols) if ((selector.contains("symbolId") || !name.isEmpty())
    && (!selector.contains("symbolId") || symbol.id == qint64(selector.value("symbolId").toDouble()))
    && (name.isEmpty() || symbol.qualifiedName == name)) matches.append(symbol);
  require(matches.size() == 1, matches.isEmpty() ? "SYMBOL_NOT_FOUND" : "SYMBOL_AMBIGUOUS", "需要唯一的当前固件符号标识。");
  return matches.first();
}
// Only UI-style read-only searches of a verified, selected image can reuse
// its digest. Include file identity and metadata change time (mtime can be
// restored). Unsupported filesystems fall back to full content verification.
static QString searchStamp(const QString& path) {
#ifdef Q_OS_WIN
  const auto native = QDir::toNativeSeparators(path);
  HANDLE file = CreateFileW(reinterpret_cast<LPCWSTR>(native.utf16()), GENERIC_READ, FILE_SHARE_READ,
                            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return {};
  BY_HANDLE_FILE_INFORMATION id{};
  FILE_BASIC_INFO info{};
  const bool ok = GetFileInformationByHandle(file, &id)
      && GetFileInformationByHandleEx(file, FileBasicInfo, &info, sizeof(info));
  CloseHandle(file);
  if (!ok || !info.ChangeTime.QuadPart || !(id.nFileIndexHigh || id.nFileIndexLow)) return {};
  return QStringLiteral("%1:%2:%3:%4:%5:%6:%7:").arg(id.dwVolumeSerialNumber)
      .arg(id.nFileIndexHigh).arg(id.nFileIndexLow).arg(id.nFileSizeHigh).arg(id.nFileSizeLow)
      .arg(info.LastWriteTime.QuadPart).arg(info.ChangeTime.QuadPart) + path;
#elif defined(Q_OS_LINUX)
  struct stat st{};
  if (::stat(QFile::encodeName(path).constData(), &st) != 0) return {};
  return QStringLiteral("%1:%2:%3:%4:%5:%6:%7:").arg(st.st_dev).arg(st.st_ino).arg(st.st_size)
      .arg(st.st_mtim.tv_sec).arg(st.st_mtim.tv_nsec).arg(st.st_ctim.tv_sec).arg(st.st_ctim.tv_nsec) + path;
#else
  Q_UNUSED(path)
  return {};
#endif
}

static QString scalarText(const QJsonValue& value) {
  return value.isString() ? value.toString() : value.isBool() ? (value.toBool() ? "true" : "false") : QString::number(value.toDouble(), 'g', 17);
}
static quint64 dataUnitsForBytes(quint64 lengthBytes) { return lengthBytes / 4 + (lengthBytes % 4 ? 1 : 0); }
static QJsonObject memoryOperationSummary(qint64 symbolId, const QString& qualifiedName, quint64 address, quint64 lengthBytes, const QString& status, int elementCount = 1) {
  return {{"symbolId", double(symbolId)}, {"qualifiedName", qualifiedName}, {"address", QString("0x%1").arg(address, 8, 16, QLatin1Char('0')).toUpper()}, {"lengthBytes", double(lengthBytes)}, {"dataUnits", double(dataUnitsForBytes(lengthBytes))}, {"status", status}, {"elementCount", elementCount}};
}
// Use the same protocol field encoder as the VTC variable-block editor.
static QJsonObject encodeManualBlock(const QJsonObject& block, int index) {
  const auto prefix = QStringLiteral("第 %1 块：").arg(index + 1);
  static const QRegularExpression addressPattern("^(?:0[xX])?[0-9a-fA-F]{1,8}$");
  const auto address = block.value("address").toString().trimmed();
  require(addressPattern.match(address).hasMatch(), "INVALID_ADDRESS", prefix + "起始地址须为 1–8 位 HEX。");
  const auto value = block.value("value").toString().trimmed();
  const auto type = block.value("dataType").toString();
  QByteArray payload;
  if (type == "raw") {
    bool ok = false;
    payload = vtc::CommandEncoder::parseHex(value, &ok);
    require(ok && !payload.isEmpty(), "INVALID_VALUE", prefix + "原始 HEX 需要完整字节。");
  } else {
    static const QRegularExpression numeric("^(?:[us]int(?:08|16|24|32|48|64)|float(?:32|64))$");
    vtc::FieldDefinition field;
    field.name = "数据";
    field.inputType = type;
    field.byteOrder = block.value("byteOrder").toString();
    require(numeric.match(type).hasMatch() && (field.byteOrder == "big" || field.byteOrder == "little"),
            "INVALID_VALUE", prefix + "请选择有效的编码方式。");
    for (const auto& part : value.split(QRegularExpression("[,，]"))) {
      QByteArray bytes;
      QString error;
      require(!part.trimmed().isEmpty(), "INVALID_VALUE", prefix + "数值数组不能包含空元素。");
      const auto ok = vtc::CommandEncoder::encodeField(field, part.trimmed(), &bytes, &error);
      require(ok && !bytes.isEmpty(), "INVALID_VALUE", prefix + error);
      payload.append(bytes);
    }
  }
  require(address.toULongLong(nullptr, 16) + quint64(payload.size()) <= 0x100000000ULL,
          "INVALID_ADDRESS", prefix + "写入范围超过 32 位地址空间。");
  return {{"address", address}, {"data", QString::fromLatin1(payload.toHex())}};
}

QJsonObject TcService::memory(const QString& method, const QJsonObject& p, const ResourceScope& scope, TcModel& m) {
  if (method == "tc.firmware.status") {
    const auto saved = getState(m.id, "firmware"); const auto rid = saved.value("resourceId").toString();
    if (rid.isEmpty()) return {{"status", "OK"}, {"selected", false}, {"parseState", "UNSELECTED"}, {"symbolCount", 0}};
    auto result = saved; result["status"] = "OK"; result["selected"] = true; result["parseState"] = m.memory.hasFirmware() && m.firmwareResourceId == rid ? "PARSED" : "NOT_LOADED";
    if (result.value("parseState") == "PARSED" && m.firmwareVersion == saved.value("version").toString()) {
      result["symbolCount"] = m.memory.symbols().size();
      result["firmware"] = m.memory.firmware().toJson();
    }
    try { const auto path = scope.resolve(rid); result["file"] = fileMetadata(path); const auto previous = saved.value("file").toObject(); const auto current = result.value("file").toObject(); if (previous.value("size") != current.value("size") || previous.value("modifiedAt") != current.value("modifiedAt")) result["parseState"] = "STALE"; }
    catch (const RuntimeError& error) { result["parseState"] = "UNAVAILABLE"; result["errorCode"] = error.code; result["message"] = error.message; }
    return result;
  }
  if (method == "tc.firmware.select") {
    const auto rid = p.value("firmwareResourceId").toString(); const auto file = scope.resolve(rid);
    const auto before = searchStamp(file);
    const auto hash = fileVersion(file, 512LL * 1024 * 1024); QString error;
    vtc::MemorySymbolService parsed; require(parsed.importFirmware(file, QDir(m.directory).filePath("symbol-cache"), p.value("forceReparse").toBool(), &error), "FIRMWARE_PARSE_FAILED", error);
    require(hash == fileVersion(file, 512LL * 1024 * 1024), "FIRMWARE_CHANGED", "固件在解析期间发生变化。");
    require(parsed.firmware().sha256 == hash, "FIRMWARE_CHANGED", "解析出的固件身份与当前读取版本不一致。");
    const QJsonObject selection{{"resourceId", rid}, {"version", hash}, {"firmware", parsed.firmware().toJson()},
                                {"file", fileMetadata(file)}, {"symbolCount", parsed.symbols().size()}};
    putState(m.id, "firmware", selection);
    m.memory.adoptFirmware(parsed.firmware(), parsed.symbols(), parsed.cacheHits(), parsed.parseCount());
    m.firmwareResourceId = rid; m.firmwareVersion = hash;
    m.symbolSearch = {};
    m.firmwareSearchStamp = before == searchStamp(file) ? before : QString();
    auto result = selection; result["status"] = "OK"; result["parseState"] = "PARSED"; result["selected"] = true; return result;
  }
  const bool addresses = method.startsWith("tc.memory.") && p.contains("addresses");
  const auto rows = p.value("operations").toArray();
  const auto isManual = [](const QJsonValue& row) { return row.toObject().contains("manualBlock"); };
  const bool blocks = method.startsWith("tc.memory.") && std::any_of(rows.begin(), rows.end(), isManual);
  const bool manualOnly = blocks && std::all_of(rows.begin(), rows.end(), isManual);
  vtc::MemorySymbolService queriedFirmware;
  const vtc::MemorySymbolService* firmware = &m.memory;
  if (!addresses && !manualOnly) {
    const auto saved = getState(m.id, "firmware"); const auto rid = p.value("firmwareResourceId").toString(saved.value("resourceId").toString()); require(!rid.isEmpty(), "FIRMWARE_REQUIRED", "请选择当前型号登记的 ELF/OUT 固件。");
    const auto current = saved.value("resourceId").toString();
    const bool selected = current == rid;
    if (!current.isEmpty() && scope.actor.value("kind") == "ui")
      require(selected, "FIRMWARE_CHANGED", "当前固件已替换，请重新选择变量。");
    const auto path = scope.resolve(rid);
    const bool browsing = selected && method == "tc.symbol.search";
    const auto stamp = browsing ? searchStamp(path) : QString();
    const bool reuse = !stamp.isEmpty() && stamp == m.firmwareSearchStamp
        && m.firmwareResourceId == rid && m.memory.hasFirmware() && m.firmwareVersion == saved.value("version").toString();
    const auto actualVersion = reuse ? m.firmwareVersion : fileVersion(path, 512LL * 1024 * 1024);
    if (selected) require(actualVersion == saved.value("version").toString(), "FIRMWARE_CHANGED", "固件已变化，必须明确重新解析后才能使用符号。");
    if (p.contains("firmwareVersion")) require(p.value("firmwareVersion").toString() == actualVersion, "FIRMWARE_CHANGED", "请求中的符号来自旧固件，请重新选择变量。");
    if (m.firmwareResourceId != rid || m.firmwareVersion != actualVersion || !m.memory.hasFirmware()) {
      QString error;
      // Explicit agent lookups may inspect a registered file without
      // switching the model or displacing the selected firmware on disk.
      const auto cache = selected ? QDir(m.directory).filePath("symbol-cache") : QString();
      require(queriedFirmware.importFirmware(scope.resolve(rid), cache, false, &error), "FIRMWARE_PARSE_FAILED", error);
      firmware = &queriedFirmware;
    }
    const auto checkedPath = scope.resolve(rid);
    const bool stable = !stamp.isEmpty() && stamp == searchStamp(checkedPath);
    require(((reuse && stable) || fileVersion(checkedPath, 512LL * 1024 * 1024) == actualVersion)
            && firmware->firmware().sha256 == actualVersion, "FIRMWARE_CHANGED", "固件内容已改变，请重新选择并解析，旧符号不可继续使用。");
    if (method == "tc.firmware.describe") return {{"status", "OK"}, {"resourceId", rid}, {"version", actualVersion}, {"firmware", firmware->firmware().toJson()}};
    if (method == "tc.symbol.search") {
      if (selected) {
        if (firmware == &queriedFirmware) {
          // First search after restart. Keep the verified table for subsequent pages.
          m.memory.adoptFirmware(firmware->firmware(), firmware->symbols(), firmware->cacheHits(), firmware->parseCount());
          m.firmwareResourceId = rid;
          m.firmwareVersion = actualVersion;
          firmware = &m.memory;
        }
        m.firmwareSearchStamp = stable ? stamp : QString();
      }
      vtc::SymbolSearch transient;
      auto& search = selected ? m.symbolSearch : transient;
      const auto& table = firmware->symbols();
      const int offset=p.value("offset").toInt(),limit=p.value("limit").toInt(100);
      require(offset>=0&&limit>0&&limit<=200,"INVALID_ARGUMENT","符号分页参数无效。");
      const auto& matches = search.find(table, p.value("query").toString());
      QJsonObject result{{"status","OK"},{"symbols",QJsonArray{}},{"total",matches.size()},{"offset",offset},{"firmwareResourceId",rid},{"firmwareVersion",actualVersion}};
      RpcPageBudget budget(result);QJsonArray symbols;
      for(int i=offset;i<matches.size()&&symbols.size()<limit;++i)if(!budget.append(symbols,table.at(matches.at(i)).toJson()))break;
      result["symbols"]=symbols;
      result["nextOffset"]=offset<matches.size()-symbols.size()?QJsonValue(offset+symbols.size()):QJsonValue(QJsonValue::Null);
      return result;
    }
  }
  require(method == "tc.memory.write.preview" || method == "tc.memory.write.generate" || method == "tc.memory.dump.preview" || method == "tc.memory.dump.generate", "METHOD_NOT_FOUND", "未知内存 API。");
  const auto type = method.contains(".write.") ? vtc::MemoryOperationType::Write : vtc::MemoryOperationType::Dump;
  auto& doc = document(m, scope, p.value("protocolResourceId").toString()); activate(m, doc);
  const auto commandId = p.value("commandId").toString();
  if (blocks) {
    const auto* definition = m.catalog.find(commandId);
    require(!addresses && type == vtc::MemoryOperationType::Write && definition
            && definition->generatorType == "memory_write" && definition->usesZlqMemoryLayout(),
            "INVALID_ARGUMENT", "仅 ZLQ 变长内存修改协议支持手工块。");
    require(rows.size() <= 255, "MEMORY_PACKET_LIMIT", "单包最多支持 255 个内存块。");
  }
  vtc::MemorySymbolService local; QString error;
  QList<vtc::MemoryWriteOperationRequest> batchRequests;
  QJsonArray batchOperationSummaries;
  if (addresses) {
    const auto inputs = p.value("addresses").toArray(); require(!inputs.isEmpty() && inputs.size() <= 1000, "INVALID_ARGUMENT", "地址操作需要 1–1000 项。");
    const auto byteOrder = p.value("byteOrder").toString("little"); require(byteOrder == "little" || byteOrder == "big", "INVALID_ARGUMENT", "字节序必须是 little 或 big。");
    QList<vtc::MemoryOperation> operations;
    for (const auto& input : inputs) {
      const auto row = input.toObject(); bool valid = false; const auto address = scalarText(row.value("address")).toULongLong(&valid, 0); require(valid, "INVALID_ADDRESS", "地址必须是有效整数或 0x 十六进制。");
      vtc::MemoryOperation operation; operation.operationType = type; operation.resolvedAddress = address; operation.symbolName = QString("0x%1").arg(address, 0, 16); operation.status = QStringLiteral("正常");
      if (type == vtc::MemoryOperationType::Write) {
        require(row.contains("value"), "VALUE_REQUIRED", "内存修改必须填写 value。");
        operation.dataType = row.value("dataType").toString("uint32");
        operation.encodedData = vtc::MemorySymbolService::encodeAddressScalar(operation.dataType, scalarText(row.value("value")), byteOrder, &error);
        require(!operation.encodedData.isEmpty(), "INVALID_VALUE", error);
        operation.symbolSize = operation.encodedData.size();
      } else { operation.dumpLength = scalarText(row.value("length")).toULongLong(&valid, 0); require(valid && operation.dumpLength > 0, "INVALID_LENGTH", "下卸长度必须大于 0。"); operation.symbolSize = operation.dumpLength; }
      operations.append(operation);
    }
    local.adoptAddressOperations(operations, byteOrder);
  } else if (!manualOnly) {
    local.adoptFirmware(firmware->firmware(), firmware->symbols());
    auto operations = p.value("operations").toArray(); if (operations.isEmpty()) operations.append(p);
    require(operations.size() <= 1000, "INVALID_ARGUMENT", "内存操作数量超过限制。");
    const bool batch = type == vtc::MemoryOperationType::Write && std::any_of(operations.begin(), operations.end(), [](const auto& value) { const auto row = value.toObject(); return row.contains("values") || row.contains("elementCount"); });
    for (const auto& input : operations) {
      if (isManual(input)) continue;
      const auto row = input.toObject(); const auto matched = uniqueFirmwareSymbol(local.symbols(), row);
      if (batch) {
        vtc::MemoryWriteOperationRequest request; request.firmwareSha256 = local.firmware().sha256; request.symbolId = matched.id; request.qualifiedName = matched.qualifiedName;
        request.values = row.value("values").toArray(); if (request.values.isEmpty() && row.contains("value")) request.values.append(row.value("value"));
        request.elementCount = row.value("elementCount").toInt(request.values.size()); require(!request.values.isEmpty(), "VALUE_REQUIRED", "批量内存修改需要 values。");
        const auto& symbol = matched;
        // generateBatchWriteCommands validates elementCount against this Core
        // symbol and expands the values into exact scalar operations. Summarize
        // the requested span using the same symbol size/shape; packet-level
        // __vtc_memory_cells can mix adjacent operations and cannot be mapped
        // back to a UI row safely.
        const quint64 elements = quint64(qMax(1, request.elementCount));
        const quint64 elementBytes = symbol.arrayElementCount > 0 ? symbol.size / symbol.arrayElementCount : symbol.arrayElementSize > 0 ? quint64(symbol.arrayElementSize) : symbol.size;
        const quint64 requestedBytes = elementBytes && elements > std::numeric_limits<quint64>::max() / elementBytes ? symbol.size : qMin(symbol.size, elementBytes * elements);
        batchOperationSummaries.append(memoryOperationSummary(symbol.id, symbol.qualifiedName, symbol.address, requestedBytes, "正常", request.elementCount));
        batchRequests.append(request); continue;
      }
      const int index = local.operations().size();
      require(type == vtc::MemoryOperationType::Write ? local.addWriteOperation(matched.id, &error) : local.addDumpOperation(matched.id, &error), "MEMORY_OPERATION_INVALID", error);
      if (type == vtc::MemoryOperationType::Write) { require(row.contains("value"), "VALUE_REQUIRED", "内存修改必须填写 value。"); require(local.updateWriteValue(index, scalarText(row.value("value")), &error), "INVALID_VALUE", error); }
      else if (row.contains("length")) { bool ok; const auto length = scalarText(row.value("length")).toULongLong(&ok, 0); require(ok && local.updateDumpLength(index, length, &error), "INVALID_LENGTH", error); }
    }
  }
  QJsonObject resolution;
  QList<vtc::GeneratedMemoryCommand> generated;
  if (manualOnly) {
    QJsonObject parameters;
    for (const auto& field : m.catalog.find(commandId)->fields)
      parameters.insert(field.name, vtc::resolvedInputValue(field));
    generated.append(vtc::GeneratedMemoryCommand{commandId, parameters, "变长内存修改"});
  } else {
    generated = batchRequests.isEmpty() ? local.generateCommandsForType(m.catalog, type, commandId, &error, &resolution)
        : local.generateBatchWriteCommands(m.catalog, batchRequests, commandId, nullptr, &resolution, nullptr, &error);
    require(!generated.isEmpty(), "MEMORY_GENERATE_FAILED", error);
  }
  if (blocks) {
    // Firmware operations remain validated against the current symbol table.
    // Splice the hand-entered blocks back into their original positions.
    require(generated.size() == 1, "MEMORY_GENERATE_FAILED", "变长写入应生成一个物理包。");
    const auto symbols = generated.first().parameters.value("__vtc_memory_blocks").toArray();
    QJsonArray ordered;
    int cursor = 0, symbolIndex = 0;
    for (int i = 0; i < rows.size(); ++i) {
      const auto row = rows.at(i).toObject();
      if (isManual(row)) {
        require(row.size() == 1, "INVALID_ARGUMENT", "手工块不能同时绑定固件变量。");
        ordered.append(encodeManualBlock(row.value("manualBlock").toObject(), i));
      } else {
        const int count = batchRequests.isEmpty() ? 1 : batchRequests.at(symbolIndex++).elementCount;
        for (int j = 0; j < count; ++j) ordered.append(symbols.at(cursor++));
      }
    }
    require(cursor == symbols.size(), "MEMORY_GENERATE_FAILED", "固件变量与生成块数量不符。");
    generated.first().parameters["__vtc_memory_blocks"] = ordered;
  }
  require(generated.size() <= 1000, "MEMORY_PACKET_LIMIT", "生成结果超过 1000 条物理指令，请缩小范围。");
  if (p.contains("headerParameters"))
    require(p.value("headerParameters").isObject(), "INVALID_ARGUMENT", "headerParameters 必须是以协议参数字段名为键的对象。");
  const auto headerParameters = p.value("headerParameters").toObject();
  QStringList acceptedHeaderParameters;
  for (auto& physicalCommand : generated) {
    const auto definition = std::find_if(doc.commands.cbegin(), doc.commands.cend(),
      [&](const auto& value) { return value.commandId == physicalCommand.commandId; });
    require(definition != doc.commands.cend(), "COMMAND_NOT_FOUND", "Native 内存生成结果不属于已打开的型号协议。");
    for (const auto& field : definition->fields) {
      const bool isHeaderParameter =
        field.packetRole == QLatin1String(vtc::CcsdsPusPacketRole::ServiceType)
        || field.packetRole == QLatin1String(vtc::CcsdsPusPacketRole::ServiceSubtype)
        || field.packetRole == QLatin1String(vtc::CcsdsPusPacketRole::DestinationAddress);
      if (!isHeaderParameter || field.inputMode == QStringLiteral("fixed")) continue;
      acceptedHeaderParameters.append(field.name);
      if (headerParameters.contains(field.name))
        physicalCommand.parameters[field.name] = headerParameters.value(field.name);
      else if (field.packetInitialValueConfigured) {
        const auto configured = vtc::resolvedInputValue(field);
        if (!configured.isUndefined() && !configured.isNull())
          physicalCommand.parameters[field.name] = configured;
      }
    }
  }
  for (auto value = headerParameters.begin(); value != headerParameters.end(); ++value)
    require(acceptedHeaderParameters.contains(value.key()), "FIELD_NOT_FOUND",
      QStringLiteral("headerParameters 不属于当前内存协议的可编辑 CCSDS/PUS 头字段：%1").arg(value.key()));
  QJsonArray operationSummaries;
  if (!batchRequests.isEmpty()) operationSummaries = batchOperationSummaries;
  else for (const auto& operation : local.operations()) operationSummaries.append(memoryOperationSummary(operation.symbolId, operation.symbolName, operation.resolvedAddress, operation.symbolSize, operation.status));
  if (method.endsWith("generate")) {
    require(!p.contains("saveTo") || (p.value("saveTo").isObject() && !p.value("saveTo").toObject().isEmpty()), "INVALID_ARGUMENT", "保存位置无效，未生成文件。");
    return {{"status", "OK"}, {"artifacts", generate(m, generated, doc, scope, type == vtc::MemoryOperationType::Write ? "memory_write" : "memory_dump", p.value("targetType").toString(), p.value("saveTo").toObject())}, {"sent", false}, {"resolution", resolution}, {"operationSummaries", operationSummaries}};
  }
  const int offset=p.value("offset").toInt(),limit=p.value("limit").toInt(20);
  require(offset>=0&&limit>0&&limit<=100,"INVALID_ARGUMENT","内存预览分页无效。");
  QJsonObject result{{"status","OK"},{"previews",QJsonArray{}},{"total",generated.size()},{"resolution",resolution},{"operationSummaries",operationSummaries},{"sent",false}};
  RpcPageBudget budget(result);QJsonArray previews;
  for(int i=offset;i<generated.size()&&previews.size()<limit;++i){
    auto q=p;q["commandId"]=generated[i].commandId;q["parameters"]=generated[i].parameters;
    auto item=previewJson(preview(m,scope,q),doc);item["physicalIndex"]=i;item["parameters"]=generated[i].parameters;
    if(!budget.append(previews,item))break;
  }
  result["previews"]=previews;
  result["nextOffset"]=offset<generated.size()-previews.size()?QJsonValue(offset+previews.size()):QJsonValue(QJsonValue::Null);
  return result;
}
}
