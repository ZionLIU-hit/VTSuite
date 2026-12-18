#include "core/ProtocolService.h"
#include "core/ProtocolTemplates.h"

#include "io/LegacyProtocolXmlImporter.h"
#include "io/BlockTemplateXmlImporter.h"
#include "io/ProtocolDocxExporter.h"

#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QSaveFile>
#include <QXmlStreamReader>
#include <QXmlStreamWriter>

namespace vtc {
namespace {

int fieldWidth(const FieldDefinition &field) {
    const QString type = resolvedOutputDataType(field).toLower();
    if (type == QStringLiteral("值")) {
        bool ok = false;
        const auto bytes = CommandEncoder::parseHex(resolvedOutputValue(field).toString(), &ok);
        return ok && !bytes.isEmpty() ? bytes.size() : 1;
    }
    if (type == QStringLiteral("uint08") || type == QStringLiteral("sint08")) return 1;
    if (type == QStringLiteral("uint24") || type == QStringLiteral("sint24") || type == QStringLiteral("uint24inv") || type == QStringLiteral("sint24inv")) return 3;
    if (type == QStringLiteral("uint48") || type == QStringLiteral("sint48") || type == QStringLiteral("uint48inv") || type == QStringLiteral("sint48inv")) return 6;
    if (type == QStringLiteral("uint16") || type == QStringLiteral("sint16") || type == QStringLiteral("uint16inv") || type == QStringLiteral("sint16inv")) return 2;
    if (type == QStringLiteral("uint32") || type == QStringLiteral("sint32") || type == QStringLiteral("float32") || type == QStringLiteral("uint32inv") || type == QStringLiteral("sint32inv") || type == QStringLiteral("float32inv")) return 4;
    if (type == QStringLiteral("uint64") || type == QStringLiteral("sint64") || type == QStringLiteral("float64") || type == QStringLiteral("uint64inv") || type == QStringLiteral("sint64inv") || type == QStringLiteral("float64inv")) return 8;
    return 1;
}

QString commandLayout(const CommandDefinition &command) {
    if (command.usesZlqMemoryLayout()) {
        if (command.fixedLength) return QString::number(command.fixedLengthBytes);
        if (command.generatorType == "memory_dump") return QStringLiteral("26");
        return command.metadata.value("pad_payload_to_even").toBool()
            ? QStringLiteral("16 + 1 + Σ(8 + 数据长度) + 补偶 + 2")
            : QStringLiteral("16 + 1 + Σ(8 + 数据长度) + 2");
    }
    int length = 0;
    if (command.generatorType == QStringLiteral("memory_write")) {
        int count = 0;
        int address = 0;
        int data = 0;
        for (const auto &field : command.fields) {
            if (field.memoryRole == QStringLiteral("write_count")) count += fieldWidth(field);
            else if (field.memoryRole == QStringLiteral("write_address")) address += fieldWidth(field);
            else if (field.memoryRole == QStringLiteral("write_data")) data += fieldWidth(field);
            else length += fieldWidth(field);
        }
        if (count && address && data) return QStringLiteral("1 + N×(%1+%2) + %3").arg(address).arg(data).arg(length);
    } else {
        for (const auto &field : command.fields) length += fieldWidth(field);
    }
    return QString::number(length);
}

bool hasId(const CommandCatalog &catalog, const QString &id) {
    return catalog.find(id) != nullptr;
}

} // namespace

ProtocolService::ProtocolService(CommandCatalog *catalog, QString catalogPath)
    : catalog_(catalog), catalogPath_(std::move(catalogPath)) {}

void ProtocolService::configure(CommandCatalog *catalog, QString catalogPath) {
    catalog_ = catalog;
    catalogPath_ = std::move(catalogPath);
}



QString ProtocolService::normalizeId(const QString &value) {
    return value.trimmed().toCaseFolded();
}

QJsonObject ProtocolService::summary(const CommandDefinition &command) {
    QJsonObject result{{"command_id", command.commandId}, {"name", command.name},
            {"description", command.description}, {"category", command.category},
            {"risk_level", command.riskLevel}, {"target_type", command.targetType},
            {"generator_type", command.generatorType}, {"enabled", command.enabled},
            {"packet_type", QString("0x%1").arg(command.packetType, 2, 16, QLatin1Char('0')).toUpper()},
            {"effective_length", commandLayout(command)}};
    if (command.metadata.value("parameter_injection").toBool()) result["specialKind"] = "parameter_injection";
    else if (command.metadata.value("telemetry_replacement").toBool()) result["specialKind"] = "telemetry_replacement";
    return result;
}

bool ProtocolService::parse(const QJsonObject &input, QList<CommandDefinition> *commands,
                            QStringList *warnings, QString *error) const {
    if (!commands) return false;
    commands->clear();
    if (warnings) warnings->clear();

    QJsonArray definitions;
    bool vtcCatalog = false;
    if (input.value("schema_version") == "1.2" && input.contains("instances")) {
        if (!protocol_templates::unpack(input, definitions, error)) return false;
    } else if (input.value(QStringLiteral("definition")).isObject()) definitions.append(input.value(QStringLiteral("definition")));
    else if (input.value(QStringLiteral("commands")).isArray()) definitions = input.value(QStringLiteral("commands")).toArray();
    else if (input.value(QStringLiteral("command")).isObject()) definitions.append(input.value(QStringLiteral("command")));
    else if (input.value(QStringLiteral("path")).isString()) {
        const QString path = input.value(QStringLiteral("path")).toString().trimmed();
        if (QFileInfo(path).suffix().compare(QStringLiteral("xml"), Qt::CaseInsensitive) == 0) {
            QFile probe(path);
            if (!probe.open(QIODevice::ReadOnly)) {
                if (error) *error = probe.errorString();
                return false;
            }
            const QByteArray prefix = probe.read(64 * 1024);
            probe.close();
            if (prefix.contains("<VTCCommandCatalog")) return parseCanonicalXml(path, commands, error);
            LegacyProtocolXmlImportResult imported;
            if (prefix.contains("<BlockTemplateConfig")) {
                if (!importBlockTemplateXml(path, &imported, error)) return false;
                *commands = imported.commands;
                if (warnings) *warnings = imported.warnings;
                return true;
            }
            if (importLegacyProtocolXml(path, &imported, error)) {
                *commands = imported.commands;
                if (warnings) *warnings = imported.warnings;
                return true;
            }
            return parseCanonicalXml(path, commands, error);
        }
        QFile file(path);
        if (!file.open(QIODevice::ReadOnly)) {
            if (error) *error = file.errorString();
            return false;
        }
        QJsonParseError parseError;
        const auto document = QJsonDocument::fromJson(file.readAll(), &parseError);
        if (!document.isObject()) {
            if (error) *error = parseError.errorString();
            return false;
        }
        const auto root = document.object();
        // VTC 2.1 catalogs emit E1 on all ZLQ dumps. The standalone
        // VTSuite protocol schema is 1.1 and keeps the explicit layout flag.
        vtcCatalog = root.value("schema_version") == "2.1" && root.value("logical_commands").isArray()
            && root.value("resources").isArray();
        if (root.value("schema_version") == "1.2" && (root.contains("instances") || root.contains("templates"))) {
            if (!protocol_templates::unpack(root, definitions, error)) return false;
        } else {
            definitions = root.value(QStringLiteral("commands")).isArray()
                ? root.value(QStringLiteral("commands")).toArray() : QJsonArray{root};
        }
    } else {
        if (error) *error = QStringLiteral("需要 definition、commands 或 path");
        return false;
    }
    // An explicit commands collection is a library, including an empty one.
    // Invalid single-definition objects still pass through fromJson below.
    for (int i = 0; i < definitions.size(); ++i) {
        CommandDefinition command;
        QString itemError;
        if (!definitions.at(i).isObject() ||
            !CommandCatalog::fromJson(definitions.at(i).toObject(), &command, &itemError)) {
            if (error) *error = QStringLiteral("协议[%1] 无效：%2").arg(i).arg(itemError);
            return false;
        }
        if (vtcCatalog && command.packetFormat == QLatin1String(CcsdsPusPacketFormat)
            && command.generatorType == "memory_dump" && !command.metadata.contains("zlq_memory_layout"))
            command.metadata["zlq_memory_layout"] = true;
        commands->append(command);
    }
    return true;
}

bool ProtocolService::validate(const QList<CommandDefinition> &commands, bool allowExisting,
                               QString *errorCode, QString *errorMessage) const {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("协议目录服务尚未初始化");
        return false;
    }
    QSet<QString> ids;
    for (const auto &command : commands) {
        QString templateError;
        if (!MemoryProtocolTemplate::validate(command, &templateError)) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_TEMPLATE_INVALID");
            if (errorMessage) *errorMessage = templateError;
            return false;
        }
        const QString id = normalizeId(command.commandId);
        if (id.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_INVALID");
            if (errorMessage) *errorMessage = QStringLiteral("协议 ID 不能为空");
            return false;
        }
        if (ids.contains(id)) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_ID_CONFLICT");
            if (errorMessage) *errorMessage = QStringLiteral("协议 ID 重复：%1").arg(command.commandId);
            return false;
        }
        if (!allowExisting && hasId(*catalog_, command.commandId)) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_ID_CONFLICT");
            if (errorMessage) *errorMessage = QStringLiteral("协议 ID 已存在：%1").arg(command.commandId);
            return false;
        }
        ids.insert(id);
    }
    return true;
}

bool ProtocolService::create(const CommandDefinition &command, QString *errorCode,
                             QString *errorMessage) {
    CommandDefinition normalized = command;
    QString templateError;
    if (!MemoryProtocolTemplate::normalize(&normalized, &templateError)) {
        if (errorCode) *errorCode = QStringLiteral("PROTOCOL_TEMPLATE_INVALID");
        if (errorMessage) *errorMessage = templateError;
        return false;
    }
    if (!validate({normalized}, false, errorCode, errorMessage)) return false;
    auto commands = catalog_->commands();
    commands.append(normalized);
    if (!persist(commands, errorMessage)) {
        if (errorCode) *errorCode = QStringLiteral("PERSIST_FAILED");
        return false;
    }
    return true;
}

bool ProtocolService::update(const QString &originalId, const CommandDefinition &command,
                             QString *errorCode, QString *errorMessage) {
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("协议目录服务尚未初始化");
        return false;
    }
    CommandDefinition normalized = command;
    QString templateError;
    if (!MemoryProtocolTemplate::normalize(&normalized, &templateError)) {
        if (errorCode) *errorCode = QStringLiteral("PROTOCOL_TEMPLATE_INVALID");
        if (errorMessage) *errorMessage = templateError;
        return false;
    }
    int index = -1;
    auto commands = catalog_->commands();
    for (int i = 0; i < commands.size(); ++i) {
        if (commands.at(i).commandId.compare(originalId, Qt::CaseInsensitive) == 0) {
            index = i;
            break;
        }
    }
    if (index < 0 || commands.at(index).binaryPassthrough) {
        if (errorCode) *errorCode = QStringLiteral("RESOURCE_NOT_FOUND");
        if (errorMessage) *errorMessage = QStringLiteral("未找到待更新协议：%1").arg(originalId);
        return false;
    }
    for (int i = 0; i < commands.size(); ++i) {
        if (i != index && commands.at(i).commandId.compare(normalized.commandId, Qt::CaseInsensitive) == 0) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_ID_CONFLICT");
            if (errorMessage) *errorMessage = QStringLiteral("协议 ID 已存在：%1").arg(command.commandId);
            return false;
        }
    }
    commands[index] = normalized;
    if (!persist(commands, errorMessage)) {
        if (errorCode) *errorCode = QStringLiteral("PERSIST_FAILED");
        return false;
    }
    return true;
}

bool ProtocolService::importCommands(const QList<CommandDefinition> &imported,
                                     ProtocolImportMode mode, QStringList *warnings,
                                     QString *errorCode, QString *errorMessage) {
    if (warnings) warnings->clear();
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("协议目录服务尚未初始化");
        return false;
    }
    if (imported.isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("PROTOCOL_INVALID");
        if (errorMessage) *errorMessage = QStringLiteral("协议定义不能为空");
        return false;
    }
    QList<CommandDefinition> normalizedImported;
    normalizedImported.reserve(imported.size());
    for (const auto &command : imported) {
        if (command.binaryPassthrough) {
            normalizedImported.append(command);
            continue;
        }
        CommandDefinition normalized = command;
        QString templateError;
        if (!MemoryProtocolTemplate::normalize(&normalized, &templateError)) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_TEMPLATE_INVALID");
            if (errorMessage) *errorMessage = templateError;
            return false;
        }
        normalizedImported.append(normalized);
    }
    QList<CommandDefinition> commands;
    if (mode == ProtocolImportMode::Replace) {
        for (const auto &existing : catalog_->commands())
            if (existing.binaryPassthrough) commands.append(existing);
    } else {
        commands = catalog_->commands();
    }
    QSet<QString> ids;
    for (const auto &command : commands) ids.insert(normalizeId(command.commandId));
    for (const auto &command : normalizedImported) {
        if (command.binaryPassthrough) {
            if (warnings) warnings->append(QStringLiteral("跳过 BIN 资源：%1").arg(command.commandId));
            continue;
        }
        const QString key = normalizeId(command.commandId);
        if (key.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("PROTOCOL_INVALID");
            if (errorMessage) *errorMessage = QStringLiteral("协议 ID 不能为空");
            return false;
        }
        if (ids.contains(key)) {
            if (mode == ProtocolImportMode::Merge) {
                if (errorCode) *errorCode = QStringLiteral("PROTOCOL_ID_CONFLICT");
                if (errorMessage) *errorMessage = QStringLiteral("协议 ID 已存在：%1").arg(command.commandId);
                return false;
            }
            for (int i = 0; i < commands.size(); ++i)
                if (normalizeId(commands.at(i).commandId) == key) commands[i] = command;
        } else {
            commands.append(command);
            ids.insert(key);
        }
    }
    if (!persist(commands, errorMessage)) {
        if (errorCode) *errorCode = QStringLiteral("PERSIST_FAILED");
        return false;
    }
    return true;
}

bool ProtocolService::commitImportPlan(const ProtocolImportPlan &plan, QStringList *importedIds,
                                       QStringList *warnings, QString *errorCode,
                                       QString *errorMessage) {
    if (importedIds) importedIds->clear();
    if (warnings) warnings->clear();
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("协议目录服务尚未初始化");
        return false;
    }
    for (const auto &diagnostic : plan.diagnostics) {
        // A command-scoped error is skipped below while the remaining
        // candidates continue. Only an unassigned/global error aborts the
        // whole transaction.
        if (diagnostic.commandId.trimmed().isEmpty() && diagnostic.commandName.trimmed().isEmpty()
            && diagnostic.severity == ProtocolImportSeverity::Error) {
            if (errorCode) *errorCode = QStringLiteral("IMPORT_VALIDATION_FAILED");
            if (errorMessage) *errorMessage = diagnostic.message;
            return false;
        }
    }

    QList<CommandDefinition> next = catalog_->commands();
    QSet<QString> ids;
    for (const auto &command : next) ids.insert(normalizeId(command.commandId));
    int applied = 0;
    for (const auto &candidate : plan.commands) {
        bool hasError = false;
        for (const auto &diagnostic : candidate.diagnostics) {
            if (diagnostic.severity == ProtocolImportSeverity::Error) {
                hasError = true;
                if (warnings) warnings->append(QStringLiteral("跳过错误项 %1：%2")
                    .arg(candidate.command.name, diagnostic.message));
            }
        }
        if (hasError || candidate.command.binaryPassthrough) continue;
        if (candidate.decision == ProtocolImportDecision::Skip) continue;

        CommandDefinition command = candidate.command;
        const QString originalId = command.commandId;
        const QString key = normalizeId(originalId);
        int existingIndex = -1;
        for (int index = 0; index < next.size(); ++index) {
            if (normalizeId(next.at(index).commandId) == key) {
                existingIndex = index;
                break;
            }
        }
        if (candidate.decision == ProtocolImportDecision::Replace) {
            if (existingIndex < 0) {
                if (errorCode) *errorCode = QStringLiteral("IMPORT_PLAN_STALE");
                if (errorMessage) *errorMessage = QStringLiteral("待替换协议已不存在：%1").arg(originalId);
                return false;
            }
            next[existingIndex] = command;
            ++applied;
            continue;
        }
        if (candidate.decision == ProtocolImportDecision::Copy) {
            QString copyId = originalId;
            int suffix = 1;
            do {
                copyId = QStringLiteral("%1_%2").arg(originalId).arg(suffix++);
            } while (ids.contains(normalizeId(copyId)));
            command.commandId = copyId;
            command.metadata.insert(QStringLiteral("source_command_id"), originalId);
            next.append(command);
            ids.insert(normalizeId(copyId));
            ++applied;
            if (importedIds) importedIds->append(copyId);
            continue;
        }
        if (candidate.decision == ProtocolImportDecision::Add) {
            if (ids.contains(key)) {
                if (errorCode) *errorCode = QStringLiteral("PROTOCOL_ID_CONFLICT");
                if (errorMessage) *errorMessage = QStringLiteral("新增协议 ID 已存在：%1").arg(originalId);
                return false;
            }
            next.append(command);
            ids.insert(key);
            ++applied;
            if (importedIds) importedIds->append(command.commandId);
        }
    }
    if (!persist(next, errorMessage)) {
        if (errorCode) *errorCode = QStringLiteral("PERSIST_FAILED");
        return false;
    }
    if (warnings && applied == 0 && !plan.commands.isEmpty())
        warnings->append(QStringLiteral("没有可提交的协议项"));
    return true;
}

bool ProtocolService::persist(const QList<CommandDefinition> &commands, QString *error) {
    if (!catalog_ || catalogPath_.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("未配置 command_catalog.json 路径");
        return false;
    }
    CommandCatalog candidate;
    candidate.replace(commands);
    candidate.replaceResources(catalog_->resources());
    if (!candidate.save(catalogPath_, error)) return false;
    catalog_->replace(commands);
    return true;
}

bool ProtocolService::exportCatalog(const QList<CommandDefinition> &commands,
                                    const QString &format, const QString &outputPath,
                                    QByteArray *content, QString *error) const {
    const QString normalized = format.trimmed().toLower();
    QByteArray bytes;
    if (normalized == QStringLiteral("docx") || normalized == QStringLiteral("word")) {
        if (outputPath.trimmed().isEmpty()) {
            if (error) *error = QStringLiteral("Word 导出需要 output_path");
            return false;
        }
        if (!ProtocolDocxExporter::exportCatalog(commands, outputPath, error)) return false;
    } else if (normalized == QStringLiteral("xml")) {
        bytes = canonicalXml(commands);
    } else if (normalized == QStringLiteral("legacy_xml") || normalized == QStringLiteral("commandsets")) {
        for (const auto &command : commands) {
            if (command.packetFormat == QStringLiteral("custom")) {
                if (error) *error = QStringLiteral("旧版 XML 不支持自定义协议，请导出为标准 XML 或 JSON。");
                return false;
            }
        }
        bytes = legacyXml(commands);
    } else if (normalized == QStringLiteral("json")) {
        QJsonArray array;
        for (const auto &command : commands) array.append(CommandCatalog::toJson(command));
        QJsonObject root;
        if (!protocol_templates::write(array, &root, error)) return false;
        bytes = QJsonDocument(root).toJson(QJsonDocument::Indented);
    } else {
        if (error) *error = QStringLiteral("format 必须为 json、xml 或 docx");
        return false;
    }
    if (!outputPath.trimmed().isEmpty() && !bytes.isEmpty()) {
        if (!writeTextFile(outputPath, bytes, error)) return false;
    }
    if (content) *content = bytes;
    return true;
}

QByteArray ProtocolService::legacyXml(const QList<CommandDefinition> &commands) {
    QString output;
    QXmlStreamWriter xml(&output);
    xml.setAutoFormatting(true);
    xml.writeStartDocument();
    xml.writeStartElement(QStringLiteral("CommandSets"));
    xml.writeAttribute(QStringLiteral("schema_version"), QStringLiteral("1.0"));
    for (const auto &command : commands) {
        if (command.binaryPassthrough) continue;
        xml.writeStartElement(QStringLiteral("OneTypeCmdFormat"));
        xml.writeTextElement(QStringLiteral("CmdName"), command.name);
        xml.writeTextElement(QStringLiteral("VTCCommandId"), command.commandId);
        xml.writeTextElement(QStringLiteral("VTCCategory"), command.category);
        xml.writeTextElement(QStringLiteral("VTCDescription"), command.description);
        xml.writeTextElement(QStringLiteral("VTCRiskLevel"), QString::number(command.riskLevel));
        xml.writeTextElement(QStringLiteral("VTCVersion"), command.version);
        xml.writeTextElement(QStringLiteral("VTCGeneratorType"), command.generatorType.isEmpty() ? QStringLiteral("normal") : command.generatorType);
        xml.writeTextElement(QStringLiteral("CmdPacketId"), CommandEncoder::hex(command.packetId));
        xml.writeTextElement(QStringLiteral("CmdPacketCtrl"), CommandEncoder::hex(command.packetControl));
        xml.writeTextElement(QStringLiteral("CmdPacketType"), QString("%1").arg(command.packetType, 2, 16, QLatin1Char('0')).toUpper());
        xml.writeTextElement(QStringLiteral("IsNotIncludeHead"), command.includeHeader ? QStringLiteral("false") : QStringLiteral("true"));
        xml.writeTextElement(QStringLiteral("IsAutoFillReveseCode"), command.autoReserve ? QStringLiteral("true") : QStringLiteral("false"));
        xml.writeTextElement(QStringLiteral("LengthMode"), command.generatorType == QStringLiteral("memory_write")
            ? (command.fixedLength ? QStringLiteral("fixed_count") : QStringLiteral("dynamic"))
            : (command.fixedLength ? QStringLiteral("fixed_bytes") : QStringLiteral("dynamic")));
        xml.writeTextElement(QStringLiteral("FixedCount"), QString::number(command.fixedCount));
        xml.writeTextElement(QStringLiteral("FilledContent"), CommandEncoder::hex(QByteArray(1, char(command.fillByte))));
        xml.writeTextElement(QStringLiteral("IsDynCmd"), command.targetType == QStringLiteral("dynamics") ? QStringLiteral("true") : QStringLiteral("false"));
        xml.writeTextElement(QStringLiteral("CheckBytes"), QString::number(command.checksumBytes));
        xml.writeStartElement(QStringLiteral("CmdContents"));
        for (const auto &field : command.fields) {
            xml.writeStartElement(QStringLiteral("CmdContent"));
            xml.writeTextElement(QStringLiteral("CmdContentName"), field.name);
            xml.writeTextElement(QStringLiteral("CmdContentRemark"), resolvedRemark(field));
            xml.writeTextElement(QStringLiteral("CmdContentInputValueDataType"), resolvedInputDataType(field));
            xml.writeTextElement(QStringLiteral("CmdContentOutputValueDataType"), resolvedOutputDataType(field));
            xml.writeTextElement(QStringLiteral("VTCInputMode"), field.inputMode);
            xml.writeTextElement(QStringLiteral("VTCMemoryRole"), field.memoryRole.isEmpty() ? QStringLiteral("none") : field.memoryRole);
            xml.writeTextElement(QStringLiteral("CmdContentInputValue"), resolvedInputValue(field).toVariant().toString());
            xml.writeTextElement(QStringLiteral("CmdContentOutputValue"), resolvedOutputValue(field).toVariant().toString());
            xml.writeTextElement(QStringLiteral("CmdContentUnit"), field.unit);
            const auto inputOptions = resolvedInputOptions(field);
            if (!inputOptions.isEmpty()) {
                xml.writeStartElement(QStringLiteral("ListInputValue"));
                for (const auto &option : inputOptions) {
                    if (option.isObject()) {
                        const auto object = option.toObject();
                        const QString label = object.value(QStringLiteral("label")).toString(object.value(QStringLiteral("name")).toString());
                        const QString value = object.value(QStringLiteral("value")).toVariant().toString();
                        xml.writeTextElement(QStringLiteral("string"), label.isEmpty() ? value : QString("%1//%2").arg(value, label));
                    } else {
                        xml.writeTextElement(QStringLiteral("string"), option.toString());
                    }
                }
                xml.writeEndElement();
            }
            xml.writeEndElement();
        }
        xml.writeEndElement();
        xml.writeTextElement(QStringLiteral("VTCDefinitionJson"), QString::fromUtf8(QJsonDocument(CommandCatalog::toJson(command)).toJson(QJsonDocument::Compact)));
        xml.writeEndElement();
    }
    xml.writeEndElement();
    xml.writeEndDocument();
    return output.toUtf8();
}

QByteArray ProtocolService::canonicalXml(const QList<CommandDefinition> &commands) {
    QString output;
    QXmlStreamWriter xml(&output);
    xml.setAutoFormatting(true);
    xml.writeStartDocument();
    xml.writeStartElement(QStringLiteral("VTCCommandCatalog"));
    xml.writeAttribute(QStringLiteral("schema_version"), QStringLiteral("1.1"));
    for (const auto &command : commands) {
        if (command.binaryPassthrough) continue;
        xml.writeStartElement(QStringLiteral("Command"));
        xml.writeTextElement(QStringLiteral("CommandId"), command.commandId);
        xml.writeTextElement(QStringLiteral("Name"), command.name);
        xml.writeTextElement(QStringLiteral("Description"), command.description);
        xml.writeTextElement(QStringLiteral("Category"), command.category);
        xml.writeTextElement(QStringLiteral("GeneratorType"), command.generatorType);
        xml.writeTextElement(QStringLiteral("TargetType"), command.targetType);
        xml.writeTextElement(QStringLiteral("PacketId"), CommandEncoder::hex(command.packetId));
        xml.writeTextElement(QStringLiteral("PacketControl"), CommandEncoder::hex(command.packetControl));
        xml.writeTextElement(QStringLiteral("PacketType"), QString("0x%1").arg(command.packetType, 2, 16, QLatin1Char('0')).toUpper());
        xml.writeTextElement(QStringLiteral("IncludeHeader"), command.includeHeader ? QStringLiteral("true") : QStringLiteral("false"));
        xml.writeTextElement(QStringLiteral("AutoReserve"), command.autoReserve ? QStringLiteral("true") : QStringLiteral("false"));
        const bool extended = command.packetFormat == QLatin1String(CcsdsPusPacketFormat)
            || command.packetFormat == QStringLiteral("sunwise_control")
            || command.packetFormat == QStringLiteral("custom");
        if (extended) xml.writeTextElement(QStringLiteral("PacketFormat"), command.packetFormat);
        if (!command.metadata.isEmpty())
            xml.writeTextElement(QStringLiteral("Metadata"), QString::fromUtf8(QJsonDocument(command.metadata).toJson(QJsonDocument::Compact)));
        xml.writeTextElement(QStringLiteral("LengthMode"), command.generatorType == QStringLiteral("memory_write")
            ? (command.fixedLength ? QStringLiteral("fixed_count") : QStringLiteral("dynamic"))
            : (command.fixedLength ? QStringLiteral("fixed_bytes") : QStringLiteral("dynamic")));
        xml.writeTextElement(QStringLiteral("FixedLength"), command.fixedLength ? QStringLiteral("true") : QStringLiteral("false"));
        xml.writeTextElement(QStringLiteral("FixedLengthBytes"), QString::number(command.fixedLengthBytes));
        xml.writeTextElement(QStringLiteral("FixedCount"), QString::number(command.fixedCount));
        xml.writeTextElement(QStringLiteral("FillByte"), CommandEncoder::hex(QByteArray(1, char(command.fillByte))));
        xml.writeStartElement(QStringLiteral("Fields"));
        for (const auto &field : command.fields) {
            xml.writeStartElement(QStringLiteral("Field"));
            xml.writeAttribute(QStringLiteral("name"), field.name);
            xml.writeAttribute(QStringLiteral("type"), field.type);
            xml.writeAttribute(QStringLiteral("byte_order"), field.byteOrder);
            xml.writeAttribute(QStringLiteral("memory_role"), field.memoryRole);
            xml.writeAttribute(QStringLiteral("input_mode"), field.inputMode);
            xml.writeAttribute(QStringLiteral("input_type"), resolvedInputDataType(field));
            xml.writeAttribute(QStringLiteral("output_type"), resolvedOutputDataType(field));
            if (extended) {
                xml.writeAttribute(QStringLiteral("required"), field.required ? QStringLiteral("true") : QStringLiteral("false"));
                if (!field.packetRole.isEmpty()) {
                    xml.writeAttribute(QStringLiteral("packet_role"), field.packetRole);
                    xml.writeAttribute(QStringLiteral("packet_bit_offset"), QString::number(field.packetBitOffset));
                    xml.writeAttribute(QStringLiteral("packet_bit_width"), QString::number(field.packetBitWidth));
                    xml.writeAttribute(QStringLiteral("packet_field_automatic"), field.packetFieldAutomatic ? QStringLiteral("true") : QStringLiteral("false"));
                    xml.writeAttribute(QStringLiteral("packet_fixed_value_configured"), field.packetFixedValueConfigured ? QStringLiteral("true") : QStringLiteral("false"));
                    if (field.packetInitialValueConfigured)
                        xml.writeAttribute(QStringLiteral("packet_initial_value_configured"), QStringLiteral("true"));
                }
            }
            if (!qFuzzyCompare(field.scale, 1.0)) xml.writeAttribute(QStringLiteral("scale"), QString::number(field.scale, 'g', 17));
            if (!qFuzzyIsNull(field.offset)) xml.writeAttribute(QStringLiteral("offset"), QString::number(field.offset, 'g', 17));
            xml.writeTextElement(QStringLiteral("Description"), resolvedRemark(field));
            xml.writeTextElement(QStringLiteral("InputValue"), resolvedInputValue(field).toVariant().toString());
            xml.writeTextElement(QStringLiteral("OutputValue"), resolvedOutputValue(field).toVariant().toString());
            xml.writeTextElement(QStringLiteral("Unit"), field.unit);
            const auto inputOptions = resolvedInputOptions(field);
            if (!inputOptions.isEmpty())
                xml.writeTextElement(QStringLiteral("InputOptions"), QString::fromUtf8(QJsonDocument(inputOptions).toJson(QJsonDocument::Compact)));
            if (!field.bitItems.isEmpty())
                xml.writeTextElement(QStringLiteral("BitItems"), QString::fromUtf8(QJsonDocument(field.bitItems).toJson(QJsonDocument::Compact)));
            if (resolvedInputDataType(field) == QStringLiteral("校验和")
                || field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum))
                xml.writeTextElement(QStringLiteral("Checksum"), QString::fromUtf8(QJsonDocument(QJsonObject{
                    {QStringLiteral("algorithm"), field.checksum.algorithm},
                    {QStringLiteral("start_field"), field.checksum.startField},
                    {QStringLiteral("end_field"), field.checksum.endField},
                    {QStringLiteral("result_type"), field.checksum.resultType},
                    {QStringLiteral("byte_order"), field.checksum.byteOrder}
                }).toJson(QJsonDocument::Compact)));
            if (!field.metadata.isEmpty())
                xml.writeTextElement(QStringLiteral("Metadata"), QString::fromUtf8(QJsonDocument(field.metadata).toJson(QJsonDocument::Compact)));
            if (resolvedInputDataType(field) == QStringLiteral("自动长度"))
                xml.writeTextElement(QStringLiteral("ComputedLength"), QString::fromUtf8(QJsonDocument(
                    QJsonObject{{"start_field", field.computedLength.startField}, {"end_field", field.computedLength.endField},
                                {"result_type", field.computedLength.resultType}, {"byte_order", field.computedLength.byteOrder}}
                ).toJson(QJsonDocument::Compact)));
            xml.writeEndElement();
        }
        xml.writeEndElement();
        xml.writeEndElement();
    }
    xml.writeEndElement();
    xml.writeEndDocument();
    return output.toUtf8();
}

bool ProtocolService::parseCanonicalXml(const QString &path, QList<CommandDefinition> *commands,
                                        QString *error) const {
    if (!commands) return false;
    commands->clear();
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        if (error) *error = file.errorString();
        return false;
    }
    QXmlStreamReader xml(&file);
    bool rootConsumed = false;
    while (xml.readNextStartElement()) {
        if (!rootConsumed) {
            rootConsumed = true;
            if (xml.name() != QStringLiteral("VTCCommandCatalog")) {
                if (error) *error = QStringLiteral("Canonical XML 根节点必须是 VTCCommandCatalog");
                return false;
            }
            continue;
        }
        if (xml.name() != QStringLiteral("Command")) {
            xml.skipCurrentElement();
            continue;
        }
        CommandDefinition command;
        while (xml.readNextStartElement()) {
            const QString tag = xml.name().toString();
            if (tag == QStringLiteral("CommandId")) command.commandId = xml.readElementText().trimmed();
            else if (tag == QStringLiteral("Name")) command.name = xml.readElementText();
            else if (tag == QStringLiteral("Description")) command.description = xml.readElementText();
            else if (tag == QStringLiteral("Category")) command.category = xml.readElementText();
            else if (tag == QStringLiteral("GeneratorType")) command.generatorType = xml.readElementText().trimmed().toLower();
            else if (tag == QStringLiteral("TargetType")) command.targetType = xml.readElementText().trimmed().toLower();
            else if (tag == QStringLiteral("PacketId")) { bool ok = false; command.packetId = CommandEncoder::parseHex(xml.readElementText(), &ok); if (!ok) command.packetId.clear(); }
            else if (tag == QStringLiteral("PacketControl")) { bool ok = false; command.packetControl = CommandEncoder::parseHex(xml.readElementText(), &ok); if (!ok) command.packetControl.clear(); }
            else if (tag == QStringLiteral("PacketType")) command.packetType = quint8(xml.readElementText().trimmed().toUInt(nullptr, 0));
            else if (tag == QStringLiteral("IncludeHeader")) command.includeHeader = xml.readElementText().trimmed().compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0;
            else if (tag == QStringLiteral("AutoReserve")) command.autoReserve = xml.readElementText().trimmed().compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0;
            else if (tag == QStringLiteral("PacketFormat")) command.packetFormat = xml.readElementText().trimmed().toLower();
            else if (tag == QStringLiteral("Metadata")) {
                const auto document = QJsonDocument::fromJson(xml.readElementText().toUtf8());
                if (!document.isObject()) {
                    if (error) *error = QStringLiteral("协议 Metadata 必须为 JSON 对象");
                    return false;
                }
                command.metadata = document.object();
            }
            else if (tag == QStringLiteral("LengthMode")) {
                const QString mode = xml.readElementText().trimmed().toLower();
                command.fixedLength = mode == QStringLiteral("fixed_count") || mode == QStringLiteral("fixed") || mode == QStringLiteral("fixed_bytes");
            }
            else if (tag == QStringLiteral("FixedLength") || tag == QStringLiteral("IsFixedLen"))
                command.fixedLength = xml.readElementText().trimmed().compare(QStringLiteral("true"), Qt::CaseInsensitive) == 0;
            else if (tag == QStringLiteral("FixedLengthBytes") || tag == QStringLiteral("FixedLen"))
                command.fixedLengthBytes = xml.readElementText().trimmed().toInt();
            else if (tag == QStringLiteral("FixedCount"))
                command.fixedCount = qMax(0, xml.readElementText().trimmed().toInt());
            else if (tag == QStringLiteral("FillByte") || tag == QStringLiteral("FilledContent")) {
                bool ok = false;
                const auto bytes = CommandEncoder::parseHex(xml.readElementText(), &ok);
                if (ok && bytes.size() == 1) command.fillByte = quint8(bytes.at(0));
            }
            else if (tag == QStringLiteral("Fields")) {
                while (xml.readNextStartElement()) {
                    if (xml.name() != QStringLiteral("Field")) { xml.skipCurrentElement(); continue; }
                    FieldDefinition field;
                    const auto attributes = xml.attributes();
                    field.name = attributes.value(QStringLiteral("name")).toString();
                    field.type = attributes.value(QStringLiteral("type")).toString();
                    if (field.type.isEmpty()) field.type = QStringLiteral("uint8");
                    field.byteOrder = attributes.value(QStringLiteral("byte_order")).toString();
                    if (field.byteOrder.isEmpty()) field.byteOrder = QStringLiteral("big");
                    field.memoryRole = attributes.value(QStringLiteral("memory_role")).toString();
                    if (field.memoryRole.isEmpty()) field.memoryRole = QStringLiteral("none");
                    field.inputMode = attributes.value(QStringLiteral("input_mode")).toString();
                    if (field.inputMode.isEmpty()) field.inputMode = QStringLiteral("parameter");
                    field.inputType = canonicalInputDataType(attributes.value(QStringLiteral("input_type")).toString());
                    field.outputType = canonicalOutputDataType(attributes.value(QStringLiteral("output_type")).toString());
                    if (attributes.hasAttribute(QStringLiteral("required")))
                        field.required = attributes.value(QStringLiteral("required")) == QStringLiteral("true");
                    if (attributes.hasAttribute(QStringLiteral("packet_role"))) {
                        field.packetRole = attributes.value(QStringLiteral("packet_role")).toString();
                        field.packetBitOffset = attributes.value(QStringLiteral("packet_bit_offset")).toInt();
                        field.packetBitWidth = attributes.value(QStringLiteral("packet_bit_width")).toInt();
                        field.packetFieldAutomatic = attributes.value(QStringLiteral("packet_field_automatic")) == QStringLiteral("true");
                        field.packetFixedValueConfigured = attributes.value(QStringLiteral("packet_fixed_value_configured")) == QStringLiteral("true");
                        field.packetInitialValueConfigured = attributes.value(QStringLiteral("packet_initial_value_configured")) == QStringLiteral("true");
                    }
                    if (attributes.hasAttribute(QStringLiteral("scale"))) field.scale = attributes.value(QStringLiteral("scale")).toDouble();
                    if (attributes.hasAttribute(QStringLiteral("offset"))) field.offset = attributes.value(QStringLiteral("offset")).toDouble();
                    while (xml.readNextStartElement()) {
                        if (xml.name() == QStringLiteral("Description")) field.description = xml.readElementText();
                        else if (xml.name() == QStringLiteral("InputValue")) field.inputValue = QJsonValue(xml.readElementText());
                        else if (xml.name() == QStringLiteral("OutputValue")) field.outputValue = QJsonValue(xml.readElementText());
                        else if (xml.name() == QStringLiteral("Unit")) field.unit = xml.readElementText();
                        else if (xml.name() == QStringLiteral("InputOptions")) {
                            QJsonParseError parseError{};
                            const auto document = QJsonDocument::fromJson(xml.readElementText().toUtf8(), &parseError);
                            if (parseError.error == QJsonParseError::NoError && document.isArray()) field.inputOptions = document.array();
                        } else if (xml.name() == QStringLiteral("BitItems")) {
                            QJsonParseError parseError{};
                            const auto document = QJsonDocument::fromJson(xml.readElementText().toUtf8(), &parseError);
                            if (parseError.error == QJsonParseError::NoError && document.isArray()) field.bitItems = document.array();
                        } else if (xml.name() == QStringLiteral("Checksum")) {
                            QJsonParseError parseError{};
                            const auto document = QJsonDocument::fromJson(xml.readElementText().toUtf8(), &parseError);
                            if (parseError.error == QJsonParseError::NoError && document.isObject()) {
                                const auto checksum = document.object();
                                field.checksum.algorithm = checksum.value(QStringLiteral("algorithm")).toString();
                                field.checksum.startField = checksum.value(QStringLiteral("start_field")).toString();
                                field.checksum.endField = checksum.value(QStringLiteral("end_field")).toString();
                                field.checksum.resultType = checksum.value(QStringLiteral("result_type")).toString();
                                field.checksum.byteOrder = checksum.value(QStringLiteral("byte_order")).toString();
                            }
                        } else if (xml.name() == QStringLiteral("ComputedLength")) {
                            const auto rule = QJsonDocument::fromJson(xml.readElementText().toUtf8()).object();
                            field.computedLength = {rule.value("start_field").toString(), rule.value("end_field").toString(),
                                                    rule.value("result_type").toString(), rule.value("byte_order").toString()};
                        } else if (xml.name() == QStringLiteral("Metadata")) {
                            QJsonParseError parseError{};
                            const auto document = QJsonDocument::fromJson(xml.readElementText().toUtf8(), &parseError);
                            if (parseError.error == QJsonParseError::NoError && document.isObject()) field.metadata = document.object();
                        }
                        else xml.skipCurrentElement();
                    }
                    if (field.inputType.isEmpty()) field.inputType = field.inputMode.compare(QStringLiteral("raw"), Qt::CaseInsensitive) == 0
                        ? QStringLiteral("原码") : QStringLiteral("值");
                    if (field.outputType.isEmpty()) field.outputType = resolvedOutputDataType(field);
                    field.remark = field.description;
                    if (!field.packetRole.isEmpty() && !field.packetInitialValueConfigured
                        && (field.inputMode != QStringLiteral("fixed") || !field.packetFixedValueConfigured)) {
                        field.inputValue = QJsonValue(QJsonValue::Undefined);
                        field.outputValue = QJsonValue(QJsonValue::Undefined);
                    }
                    if (field.inputMode == QStringLiteral("fixed"))
                        field.fixedValue = field.inputValue.isUndefined() ? field.outputValue : field.inputValue;
                    command.fields.append(field);
                }
            } else {
                xml.skipCurrentElement();
            }
        }
        if (command.commandId.isEmpty() || command.name.isEmpty()) {
            if (error) *error = QStringLiteral("Canonical XML 的 Command 缺少 CommandId 或 Name");
            return false;
        }
        if (command.packetId.size() != 2) command.packetId = QByteArray::fromHex("1601");
        if (command.packetControl.size() != 2) command.packetControl = QByteArray::fromHex("C000");
        if (!command.targetType.isEmpty() && command.targetType != QStringLiteral("standard")
            && command.targetType != QStringLiteral("dynamics")) command.targetType = QStringLiteral("standard");
        command.checksumBytes = command.packetFormat == QStringLiteral("custom") ? 0 : (command.includeHeader ? 1 : 4);
        if (command.generatorType.isEmpty()) command.generatorType = QStringLiteral("normal");
        commands->append(command);
    }
    if (xml.hasError()) {
        if (error) *error = xml.errorString();
        return false;
    }
    QList<CommandDefinition> normalized;
    for (const auto &command : *commands) {
        CommandDefinition parsed;
        QString validation;
        if (!CommandCatalog::fromJson(CommandCatalog::toJson(command), &parsed, &validation)) {
            if (error) *error = validation;
            return false;
        }
        normalized.append(parsed);
    }
    *commands = normalized;
    return true;
}



bool ProtocolService::writeTextFile(const QString &path, const QByteArray &data, QString *error) {
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly)) {
        if (error) *error = file.errorString();
        return false;
    }
    if (file.write(data) != data.size() || !file.commit()) {
        if (error) *error = file.errorString();
        return false;
    }
    return true;
}

} // namespace vtc
