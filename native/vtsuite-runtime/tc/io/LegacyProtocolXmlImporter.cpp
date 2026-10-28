#include "LegacyProtocolXmlImporter.h"
#include "core/OperationControl.h"

#include <QCryptographicHash>
#include <QFile>
#include <QRegularExpression>
#include <QXmlStreamReader>

namespace vtc {
namespace {

QString textOf(QXmlStreamReader &xml) { return xml.readElementText(QXmlStreamReader::IncludeChildElements).trimmed(); }

QString normalizeType(QString value) {
    return canonicalOutputDataType(value.isEmpty() ? QStringLiteral("uint08") : value);
}

QJsonValue scalarValue(QString value, const QString &type) {
    value = value.trimmed();
    if (value.isEmpty()) return QJsonValue::Undefined;
    value = value.split("//").first().trimmed();
    if (type == QStringLiteral("值") || type == QStringLiteral("原码") || type == QStringLiteral("raw")) return value;
    bool ok = false;
    const QString clean = value.startsWith("0x", Qt::CaseInsensitive) ? value.mid(2) : value;
    const auto integer = clean.toULongLong(&ok, value.startsWith("0x", Qt::CaseInsensitive) ? 16 : 10);
    if (ok) return QJsonValue(double(integer));
    const double number = value.toDouble(&ok);
    return ok ? QJsonValue(number) : QJsonValue(value);
}

int legacyInteger(const QString &text, int fallback = 0) {
    const QString value = text.trimmed();
    bool ok = false;
    const QByteArray bytes = CommandEncoder::parseHex(value, &ok);
    if (ok && !bytes.isEmpty() && bytes.size() <= 4) {
        int number = 0;
        for (const uchar byte : bytes) number = (number << 8) | byte;
        return number;
    }
    const int number = value.toInt(&ok, value.startsWith("0x", Qt::CaseInsensitive) ? 16 : 10);
    return ok ? number : fallback;
}

QString hashFor(const CommandDefinition &command) {
    QByteArray data = command.name.toUtf8();
    data += '\n' + CommandEncoder::hex(command.packetId).toUtf8();
    data += '\n' + CommandEncoder::hex(command.packetControl).toUtf8();
    data += '\n' + QByteArray::number(command.packetType);
    for (const auto &field : command.fields) {
        data += '\n' + field.name.toUtf8() + ':' + resolvedOutputDataType(field).toUtf8() + ':' + resolvedInputDataType(field).toUtf8();
    }
    return QString::fromLatin1(QCryptographicHash::hash(data, QCryptographicHash::Sha256).toHex().left(8)).toUpper();
}

QString extractedId(const QString &name) {
    static const QRegularExpression re(QStringLiteral("^(TCKR?[0-9A-F]+(?:-[A-Za-z0-9]+)?|TC[0-9A-F]+(?:-[A-Za-z0-9]+)?)"), QRegularExpression::CaseInsensitiveOption);
    const auto match = re.match(name.trimmed());
    return match.hasMatch() ? match.captured(1).toUpper() : QString();
}

QString splitCombinedName(QString name, QString *id) {
    static const QRegularExpression re(
        QStringLiteral("^(TCKR?[0-9A-F]+(?:-[A-Za-z0-9]+)?|TC[0-9A-F]+(?:-[A-Za-z0-9]+)?)[\\s:_\\-/：]*(.*)$"),
        QRegularExpression::CaseInsensitiveOption);
    const auto match = re.match(name.trimmed());
    if (!match.hasMatch()) return name.trimmed();
    if (id) *id = match.captured(1).toUpper();
    const QString displayName = match.captured(2).trimmed();
    return displayName.isEmpty() ? name.trimmed() : displayName;
}

void parseEnumList(QXmlStreamReader &xml, FieldDefinition *field) {
    while (xml.readNextStartElement()) {
        if (xml.name() == QStringLiteral("string")) {
            const QString value = textOf(xml);
            const QStringList parts = value.split("//");
            const QString raw = parts.value(0).trimmed();
            const QString label = parts.size() > 1 ? parts.mid(1).join("//").trimmed() : raw;
            bool ok = false;
            const QString clean = raw.startsWith("0x", Qt::CaseInsensitive) ? raw.mid(2) : raw;
            const int number = clean.toInt(&ok, raw.startsWith("0x", Qt::CaseInsensitive) ? 16 : 10);
            field->enumValues.insert(label.isEmpty() ? raw : label, ok ? QJsonValue(number) : QJsonValue(raw));
            field->inputOptions.append(value);
        } else {
            xml.skipCurrentElement();
        }
    }
}

void parseField(QXmlStreamReader &xml, FieldDefinition *field) {
    QString inputKind;
    QString inputValue;
    QString outputValue;
    QString script;
    bool explicitInputMode = false;
    while (xml.readNextStartElement()) {
        const QString tag = xml.name().toString();
        if (tag == "CmdContentName") field->name = textOf(xml);
        else if (tag == "CmdContentRemark") { field->remark = textOf(xml); field->description = field->remark; }
        else if (tag == "CmdContentInputValue") inputValue = textOf(xml);
        else if (tag == "CmdContentOutputValue") outputValue = textOf(xml);
        else if (tag == "CmdContentInputValueDataType") inputKind = textOf(xml);
        else if (tag == "CmdContentOutputValueDataType") field->outputType = normalizeType(textOf(xml));
        else if (tag == "CmdContentUnit") field->unit = textOf(xml);
        else if (tag == "CmdContentGenScript") script = textOf(xml);
        else if (tag == "VTCInputMode") { field->inputMode = textOf(xml).toLower(); explicitInputMode = true; }
        else if (tag == "VTCMemoryRole") field->memoryRole = textOf(xml).toLower();
        else if (tag == "ListInputValue") parseEnumList(xml, field);
        else xml.skipCurrentElement();
    }
    field->inputType = canonicalInputDataType(inputKind);
    if (field->inputType.isEmpty()) field->inputType = QStringLiteral("值");
    if (field->inputType == QStringLiteral("原码")) field->inputMode = "raw";
    if (field->outputType.isEmpty()) field->outputType = QStringLiteral("uint08");
    const QJsonValue sourceValue = scalarValue(inputValue.isEmpty() ? outputValue : inputValue,
                                               field->inputType == QStringLiteral("原码") ? QStringLiteral("原码") : field->outputType);
    const QJsonValue sourceOutputValue = scalarValue(outputValue, field->outputType);
    QJsonObject legacyMetadata;
    if (!sourceValue.isUndefined()) legacyMetadata.insert(QStringLiteral("source_value"), sourceValue);
    if (!sourceOutputValue.isUndefined()) legacyMetadata.insert(QStringLiteral("source_output_value"), sourceOutputValue);
    if (!inputValue.isEmpty()) legacyMetadata.insert(QStringLiteral("source_input_value"), inputValue);
    if (!outputValue.isEmpty()) legacyMetadata.insert(QStringLiteral("source_output_text"), outputValue);
    field->inputValue = QJsonValue(QJsonValue::Undefined);
    field->defaultValue = QJsonValue(QJsonValue::Undefined);
    field->outputValue = QJsonValue(QJsonValue::Undefined);
    field->type = field->outputType == QStringLiteral("值") ? QStringLiteral("raw") : field->outputType;
    if (field->type.endsWith(QStringLiteral("Inv"))) field->type.chop(3);
    if (field->type == QStringLiteral("uint08")) field->type = QStringLiteral("uint8");
    if (field->type == QStringLiteral("sint08")) field->type = QStringLiteral("int8");
    field->byteOrder = field->outputType.endsWith(QStringLiteral("Inv")) ? QStringLiteral("little") : QStringLiteral("big");
    if (explicitInputMode && field->inputMode == "fixed") {
        field->fixedValue = sourceOutputValue.isUndefined() ? sourceValue : sourceOutputValue;
        field->inputValue = field->fixedValue;
        field->defaultValue = field->fixedValue;
    }
    if (script.contains("*")) {
        bool ok = false; const double scale = script.section('*', 1).section(';', 0, 0).trimmed().toDouble(&ok);
        if (ok) legacyMetadata.insert(QStringLiteral("scale"), scale);
    } else if (script.contains('/')) {
        bool ok = false; const double divisor = script.section('/', 1).section(';', 0, 0).trimmed().toDouble(&ok);
        if (ok && !qFuzzyIsNull(divisor)) legacyMetadata.insert(QStringLiteral("scale"), 1.0 / divisor);
    }
    const QString compactScript = script.simplified().remove(QRegularExpression(QStringLiteral("\\s+")));
    if (compactScript.startsWith(QStringLiteral("returnvalue+"), Qt::CaseInsensitive)
        || compactScript.startsWith(QStringLiteral("returnvalue-"), Qt::CaseInsensitive)) {
        const int signIndex = compactScript.indexOf(QChar('+')) >= 0
            ? compactScript.indexOf(QChar('+')) : compactScript.indexOf(QChar('-'), QStringLiteral("returnvalue").size());
        bool ok = false;
        const double offset = compactScript.mid(signIndex).remove(QChar(';')).toDouble(&ok);
        if (ok) legacyMetadata.insert(QStringLiteral("offset"), offset);
    }
    if (!legacyMetadata.isEmpty()) field->metadata.insert(QStringLiteral("legacy"), legacyMetadata);
    field->scale = 1.0;
    field->offset = 0.0;
}

bool parseCommand(QXmlStreamReader &xml, CommandDefinition *command, QStringList *warnings) {
    *command = CommandDefinition{};
    command->category = QStringLiteral("导入/XML");
    QString explicitId;
    bool calculateAuxiliaryCheck = false;
    int auxStartField = 0;
    int auxEndField = 0;
    int auxOutputField = 0;
    while (xml.readNextStartElement()) {
        const QString tag = xml.name().toString();
        if (tag == "CmdName") command->name = textOf(xml);
        else if (tag == "VTCCommandId") explicitId = textOf(xml);
        else if (tag == "VTCCategory") command->category = textOf(xml);
        else if (tag == "VTCDescription") command->description = textOf(xml);
        else if (tag == "VTCRiskLevel") command->riskLevel = textOf(xml).toInt();
        else if (tag == "VTCVersion") command->version = textOf(xml);
        else if (tag == "VTCGeneratorType") command->generatorType = textOf(xml).toLower();
        else if (tag == "CmdPacketId") command->packetId = CommandEncoder::parseHex(textOf(xml));
        else if (tag == "CmdPacketCtrl") command->packetControl = CommandEncoder::parseHex(textOf(xml));
        else if (tag == "CmdPacketType") command->packetType = quint8(textOf(xml).toUInt(nullptr, 16));
        else if (tag == "IsNotIncludeHead") command->includeHeader = textOf(xml).compare("true", Qt::CaseInsensitive) != 0;
        else if (tag == "IsAutoFillReveseCode") command->autoReserve = textOf(xml).compare("true", Qt::CaseInsensitive) == 0;
        else if (tag == "IsFixedLen") command->fixedLength = textOf(xml).compare("true", Qt::CaseInsensitive) == 0;
        else if (tag == "FixedLen") command->fixedLengthBytes = legacyInteger(textOf(xml));
        else if (tag == "FixedCount") command->fixedCount = qMax(0, legacyInteger(textOf(xml)));
        else if (tag == "LengthMode") {
            const QString mode = textOf(xml).trimmed().toLower();
            command->fixedLength = mode == QStringLiteral("fixed_count") || mode == QStringLiteral("fixed")
                || mode == QStringLiteral("fixed_bytes");
        }
        else if (tag == "FilledContent") { bool ok = false; const auto bytes = CommandEncoder::parseHex(textOf(xml), &ok); if (ok && bytes.size() == 1) command->fillByte = quint8(bytes[0]); }
        else if (tag == "IsDynCmd") command->targetType = textOf(xml).compare("true", Qt::CaseInsensitive) == 0 ? "dynamics" : "standard";
        else if (tag == "CheckBytes") command->checksumBytes = textOf(xml).toInt();
        else if (tag == "IsCalAuxCheck" || tag == "IsCalculateAuxCheck") calculateAuxiliaryCheck = textOf(xml).compare("true", Qt::CaseInsensitive) == 0;
        else if (tag == "StartIndex") auxStartField = legacyInteger(textOf(xml));
        else if (tag == "EndIndex") auxEndField = legacyInteger(textOf(xml));
        else if (tag == "CheckOutIndex" || tag == "CheckOutputIndex") auxOutputField = legacyInteger(textOf(xml));
        else if (tag == "VTCGeneratorType") command->generatorType = textOf(xml).toLower();
        else if (tag == "ListCmdContentSet" || tag == "CmdContents") {
            while (xml.readNextStartElement()) { if (xml.name() == QStringLiteral("CmdContent")) { FieldDefinition field; parseField(xml, &field); if (!field.name.isEmpty()) command->fields.append(field); } else xml.skipCurrentElement(); }
        } else if (tag == "VTCDefinitionJson") {
            const QString raw = textOf(xml); QJsonParseError parseError; const auto doc = QJsonDocument::fromJson(raw.toUtf8(), &parseError);
            if (doc.isObject()) { CommandDefinition exact; QString validation; if (CommandCatalog::fromJson(doc.object(), &exact, &validation)) *command = exact; }
        } else xml.skipCurrentElement();
    }
    if (command->name.isEmpty()) {
        command->name = QStringLiteral("未命名协议_%1").arg(command->packetType, 2, 16, QLatin1Char('0')).toUpper();
        if (warnings) warnings->append(QStringLiteral("发现缺少 CmdName 的协议，已按包类型生成名称“%1”").arg(command->name));
    }
    if (command->packetId.size() != 2) command->packetId = QByteArray::fromHex("1601");
    if (command->packetControl.size() != 2) command->packetControl = QByteArray::fromHex("C000");
    if (command->generatorType.isEmpty() || command->generatorType == "normal") {
        if (command->packetType == 0x16 || command->name.contains("TCKR16", Qt::CaseInsensitive)) command->generatorType = "memory_write";
        else if (command->packetType == 0x17 || command->name.contains("TCKR17", Qt::CaseInsensitive)) command->generatorType = "memory_dump";
        else command->generatorType = "normal";
    }
    command->checksumBytes = command->includeHeader ? 1 : 4;
    if (calculateAuxiliaryCheck) {
        command->auxChecksumStartField = auxStartField;
        command->auxChecksumEndField = auxEndField;
        command->auxChecksumOutputField = auxOutputField;
    }
    QHash<QString, int> counts;
    for (auto &field : command->fields) { const QString base = field.name; const int count = ++counts[base]; if (count > 1) { field.name = QStringLiteral("%1_%2").arg(base).arg(count); if (warnings) warnings->append(QStringLiteral("协议“%1”字段“%2”重复，已规范化为“%3”").arg(command->name, base, field.name)); } if (field.memoryRole.isEmpty()) field.memoryRole = "none"; }
    if (!explicitId.trimmed().isEmpty()) command->commandId = explicitId.trimmed();
    if (command->commandId.isEmpty()) {
        QString combinedId;
        const QString displayName = splitCombinedName(command->name, &combinedId);
        if (!combinedId.isEmpty()) {
            command->commandId = combinedId;
            command->name = displayName;
        } else {
            command->commandId = extractedId(command->name);
        }
    }
    if (command->commandId.isEmpty()) command->commandId = QStringLiteral("IMPORT_") + hashFor(*command);
    return true;
}

}

bool importLegacyProtocolXml(const QString &path, LegacyProtocolXmlImportResult *result, QString *error) {
    if (!result) return false;
    result->commands.clear(); result->warnings.clear();
    QFile file(path); if (!file.open(QIODevice::ReadOnly)) { if (error) *error = file.errorString(); return false; }
    QXmlStreamReader xml(&file);
    while (!xml.atEnd()) {
        checkOperation();
        xml.readNext();
        if (xml.isStartElement() && xml.name() == QStringLiteral("OneTypeCmdFormat")) {
            CommandDefinition command;
            if (!parseCommand(xml, &command, &result->warnings)) { if (error) *error = QStringLiteral("存在无法解析的 OneTypeCmdFormat（行 %1）").arg(xml.lineNumber()); return false; }
            result->commands.append(command);
        }
    }
    if (xml.hasError()) { if (error) *error = xml.errorString(); return false; }
    if (result->commands.isEmpty()) { if (error) *error = QStringLiteral("XML 中未找到 OneTypeCmdFormat"); return false; }
    QSet<QString> used;
    for (auto &command : result->commands) {
        QString id = command.commandId; const QString hash = hashFor(command);
        if (used.contains(id.toUpper())) id += QStringLiteral("_") + hash;
        while (used.contains(id.toUpper())) id += QStringLiteral("_") + hash;
        command.commandId = id; used.insert(id.toUpper());
        CommandDefinition normalized; QString validation;
        if (!CommandCatalog::fromJson(CommandCatalog::toJson(command), &normalized, &validation)) { if (error) *error = QStringLiteral("协议 %1 无效：%2").arg(command.name, validation); return false; }
        command = normalized;
    }
    return true;
}

}
