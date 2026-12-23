#include "ProtocolImportDraft.h"
#include "ProtocolJsonCodec.h"
#include "PhysicalBitOverlapIndex.h"
#include "Float32Padding.h"
#include "formula/FormulaEngine.h"

#include <QFile>
#include <QHash>
#include <QJsonDocument>
#include <QMap>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QTemporaryFile>

#include <algorithm>
#include <iterator>
#include <limits>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

QString sourceRowKey(const QJsonObject& definition)
{
    const int table = definition.value(QStringLiteral("sourceTableIndex")).toInt(-1);
    const int row = definition.value(QStringLiteral("sourceRowIndex")).toInt(-1);
    if (table < 0 || row < 0) return {};
    return QStringLiteral("%1:%2").arg(table).arg(row);
}

// A manually corrected conversion supersedes the original interchange
// formula. Retaining both would export the old code on the next round trip.
bool clearReplacedFormula(const QJsonObject& original, QJsonObject& definition)
{
    if (!original.contains("sourceFunction")
        || original.value("sourceFunction") != definition.value("sourceFunction")
        || original.value("sourceCoefficient") != definition.value("sourceCoefficient")) return false;
    auto before = original.value("conversion").toObject();
    auto after = definition.value("conversion").toObject();
    before.remove("outputType");
    after.remove("outputType");
    if (before == after && original.value("signTelemetryId") == definition.value("signTelemetryId"))
        return false;
    definition.remove("sourceFunction");
    definition.remove("sourceCoefficient");
    auto attributes = definition.value("satelliteAttributes").toObject();
    for (const auto& key : attributes.keys())
        if (key.startsWith("TmFunc")) attributes.remove(key);
    if (attributes.isEmpty()) definition.remove("satelliteAttributes");
    else definition.insert("satelliteAttributes", attributes);
    if (definition.value("availability") == "conversion_unresolved")
        definition.insert("availability", "available");
    return true;
}

QJsonObject resolveUnsupportedConversions(const QJsonObject& previous,
                                          const QJsonObject& edited)
{
    QHash<QString, QJsonObject> previousByRow;
    for (const QJsonValue& value : previous.value(QStringLiteral("telemetry")).toArray()) {
        const QJsonObject definition = value.toObject();
        const QString key = sourceRowKey(definition);
        if (!key.isEmpty()) previousByRow.insert(key, definition);
    }

    QJsonArray telemetry = edited.value(QStringLiteral("telemetry")).toArray();
    for (qsizetype index = 0; index < telemetry.size(); ++index) {
        QJsonObject definition = telemetry.at(index).toObject();
        const QJsonObject original = previousByRow.value(sourceRowKey(definition));
        if (clearReplacedFormula(original, definition))
            telemetry.replace(index, definition);
        const QJsonObject recovery = definition.value(
            QStringLiteral("unsupportedConversion")).toObject();
        const bool carriesUnsupportedState = definition.value(QStringLiteral("availability")).toString()
                == QStringLiteral("conversion_unsupported")
            || !recovery.isEmpty();
        const bool alreadyResolved = carriesUnsupportedState
            && original.value(QStringLiteral("availability")).toString()
                != QStringLiteral("conversion_unsupported")
            && original.value(QStringLiteral("conversion"))
                == definition.value(QStringLiteral("conversion"));
        if (alreadyResolved) {
            definition.remove(QStringLiteral("unsupportedConversion"));
            definition.insert(QStringLiteral("availability"), original.value(
                QStringLiteral("availability")));
            definition.insert(QStringLiteral("enabled"), original.value(
                QStringLiteral("enabled")));
            telemetry.replace(index, definition);
            continue;
        }
        if (original.value(QStringLiteral("availability")).toString()
                != QStringLiteral("conversion_unsupported")
            || !carriesUnsupportedState
            || original.value(QStringLiteral("conversion"))
                == definition.value(QStringLiteral("conversion"))) {
            continue;
        }

        const bool enabledWasEdited = definition.value(QStringLiteral("enabled"))
            != original.value(QStringLiteral("enabled"));
        if (!enabledWasEdited) {
            definition.insert(QStringLiteral("enabled"), recovery.value(
                QStringLiteral("enabledBeforeUnsupported")).toBool(
                    original.value(QStringLiteral("enabled")).toBool(false)));
        }
        definition.remove(QStringLiteral("unsupportedConversion"));
        definition.insert(QStringLiteral("availability"), QStringLiteral("available"));
        telemetry.replace(index, definition);
    }
    QJsonObject protocol = edited;
    protocol.insert(QStringLiteral("telemetry"), telemetry);
    return protocol;
}

bool writeJson(const QString& filePath, const QJsonObject& object, QString* error)
{
    QSaveFile file(filePath);
    if (!file.open(QIODevice::WriteOnly)) {
        return fail(error, QStringLiteral("无法写入文件：%1").arg(file.errorString()));
    }
    if (file.write(QJsonDocument(object).toJson(QJsonDocument::Indented)) < 0
        || !file.commit()) {
        return fail(error, QStringLiteral("写入文件失败：%1").arg(file.errorString()));
    }
    if (error) error->clear();
    return true;
}

void normalizeFloat32PaddingMode(QJsonObject* definition, bool replaceExisting)
{
    if (!definition) return;
    const QString type = definition->value(QStringLiteral("dataType")).toString();
    const bool scalarFloat32 = type == QStringLiteral("Float32")
        && definition->value(QStringLiteral("elementCount")).toInt(1) == 1
        && !definition->value(QStringLiteral("isDerived")).toBool(false)
        && !definition->value(QStringLiteral("isDerivedBitField")).toBool(false);
    if (!scalarFloat32) {
        definition->remove(QStringLiteral("rawFloatPaddingMode"));
        return;
    }

    const qint64 declaredBytes = definition->value(QStringLiteral("declaredLength")).toInteger(-1);
    const int bitWidth = definition->value(QStringLiteral("bitWidth")).toInt(0);
    const int streamBit = definition->value(QStringLiteral("streamBit")).toInt(7);
    const int effectiveWidth = bitWidth > 0
        ? bitWidth : declaredBytes > 0 && declaredBytes <= 4
            ? static_cast<int>(declaredBytes * 8) : 0;
    if (effectiveWidth == 32) {
        definition->remove(QStringLiteral("rawFloatPaddingMode"));
        return;
    }
    if (effectiveWidth < 1 || effectiveWidth >= 32) {
        if (replaceExisting) definition->remove(QStringLiteral("rawFloatPaddingMode"));
        return;
    }

    const auto current = definition->value(QStringLiteral("rawFloatPaddingMode")).toString();
    if (Float32Padding::matches(current, declaredBytes, bitWidth, streamBit)) return;
    const bool keepHigh = Float32Padding::isByteMode(current) && !Float32Padding::isLowMode(current);
    const QString mode = keepHigh
        ? Float32Padding::modeForLayout(declaredBytes, bitWidth, streamBit)
        : Float32Padding::importModeForLayout(declaredBytes, bitWidth, streamBit);
    if (!mode.isEmpty()) {
        if (replaceExisting || current.isEmpty())
            definition->insert(QStringLiteral("rawFloatPaddingMode"), mode);
        return;
    }
    if (replaceExisting) definition->remove(QStringLiteral("rawFloatPaddingMode"));
}

QString mappedType(const QString& input, int* elementCount, int* elementLength)
{
    const QString compact = input.trimmed().toLower().remove(QLatin1Char(' '))
        .replace(QLatin1Char('*'), QChar(0x00d7)).replace(QLatin1Char('x'), QChar(0x00d7));
    static const QHash<QString, QString> scalar{
        {QStringLiteral("float32"), QStringLiteral("Float32")},
        {QStringLiteral("float"), QStringLiteral("Float32")},
        {QStringLiteral("float64"), QStringLiteral("Float64")},
        {QStringLiteral("double"), QStringLiteral("Float64")},
        {QStringLiteral("uint8"), QStringLiteral("UInt8")},
        {QStringLiteral("int8"), QStringLiteral("Int8")},
        {QStringLiteral("uint16"), QStringLiteral("UInt16")},
        {QStringLiteral("int16"), QStringLiteral("Int16")},
        {QStringLiteral("uint32"), QStringLiteral("UInt32")},
        {QStringLiteral("int32"), QStringLiteral("Int32")},
        {QStringLiteral("uint64"), QStringLiteral("UInt64")},
        {QStringLiteral("int64"), QStringLiteral("Int64")},
        {QStringLiteral("布尔"), QStringLiteral("Boolean")},
        {QStringLiteral("bool"), QStringLiteral("Boolean")},
        {QStringLiteral("boolean"), QStringLiteral("Boolean")},
        // Enum and BitField are compatibility concepts, not user-facing raw
        // types.  Their source spelling remains in the raw import table.
        {QStringLiteral("枚举"), QStringLiteral("UInt8")},
        {QStringLiteral("enum"), QStringLiteral("UInt8")},
        {QStringLiteral("位域"), QStringLiteral("UInt8")},
        {QStringLiteral("bitfield"), QStringLiteral("UInt8")}};
    *elementCount = 1;
    *elementLength = -1;
    const QRegularExpression arrayPattern(
        QStringLiteral("^(\\d+)×(float32|float64|uint8|int8|uint16|int16|uint32|int32)$"));
    const QRegularExpressionMatch match = arrayPattern.match(compact);
    if (!match.hasMatch()) return scalar.value(compact, QStringLiteral("Unknown"));
    *elementCount = match.captured(1).toInt();
    const QString base = match.captured(2);
    const QHash<QString, int> lengths{{QStringLiteral("float32"), 4},
                                      {QStringLiteral("float64"), 8},
                                      {QStringLiteral("uint8"), 1},
                                      {QStringLiteral("int8"), 1},
                                      {QStringLiteral("uint16"), 2},
                                      {QStringLiteral("int16"), 2},
                                      {QStringLiteral("uint32"), 4},
                                      {QStringLiteral("int32"), 4}};
    *elementLength = lengths.value(base, -1);
    QString name = scalar.value(base);
    if (name.isEmpty()) {
        name = base.left(1).toUpper() + base.mid(1);
    }
    return name + QStringLiteral("Array");
}

bool normalizeDraftDefinition(QJsonObject* definition, QString* error)
{
    if (!definition) return fail(error, QStringLiteral("遥测草稿定义为空。"));
    const QString id = definition->value(QStringLiteral("id")).toString();
    if (definition->contains(QStringLiteral("legacy"))
        && !definition->value(QStringLiteral("legacy")).isObject())
        return fail(error, QStringLiteral("遥测 %1 的旧草稿 legacy 必须是对象。 ").arg(id));
    QJsonObject legacy = definition->value(QStringLiteral("legacy")).toObject();
    QString compatibilityType = legacy.value(QStringLiteral("compatibilityDataType")).toString();
    if (definition->contains(QStringLiteral("legacy"))) {
        for (auto it = legacy.constBegin(); it != legacy.constEnd(); ++it) {
            if (it.key() != QStringLiteral("compatibilityDataType"))
                return fail(error, QStringLiteral(
                    "遥测 %1 的旧草稿 legacy 仍含未投影字段 %2；请从原始协议重新导入。")
                    .arg(id, it.key()));
        }
        definition->remove(QStringLiteral("legacy"));
    }
    if (!compatibilityType.isEmpty() && compatibilityType != QStringLiteral("Enum")
        && compatibilityType != QStringLiteral("BitField"))
        return fail(error, QStringLiteral("遥测 %1 的旧 semantic 类型无法识别：%2。")
                               .arg(id, compatibilityType));

    QJsonObject conversion = definition->value(QStringLiteral("conversion")).toObject();
    if (definition->contains(QStringLiteral("conversion"))
        && !definition->value(QStringLiteral("conversion")).isObject())
        return fail(error, QStringLiteral("遥测 %1 的 conversion 必须是对象。 ").arg(id));
    for (const QString& oldKey : {QStringLiteral("scale"), QStringLiteral("bias"),
                                  QStringLiteral("formula")}) {
        if (!definition->contains(oldKey)) continue;
        const QJsonValue oldValue = definition->value(oldKey);
        if (conversion.contains(oldKey) && conversion.value(oldKey) != oldValue)
            return fail(error, QStringLiteral("遥测 %1 的旧 %2 与 conversion.%2 冲突。")
                                   .arg(id, oldKey));
        conversion.insert(oldKey, oldValue);
        definition->remove(oldKey);
    }
    if ((conversion.contains(QStringLiteral("scale"))
         && !conversion.value(QStringLiteral("scale")).isNull()
         && !conversion.value(QStringLiteral("scale")).isDouble()
         && !conversion.value(QStringLiteral("scale")).isString())
        || (conversion.contains(QStringLiteral("bias"))
            && !conversion.value(QStringLiteral("bias")).isDouble()
            && !conversion.value(QStringLiteral("bias")).isString())
        || (conversion.contains(QStringLiteral("formula"))
            && !conversion.value(QStringLiteral("formula")).isObject()))
        return fail(error, QStringLiteral("遥测 %1 的旧转换字段无法规范化。 ").arg(id));

    QString dataType = definition->value(QStringLiteral("dataType")).toString();
    QString semanticType = definition->value(QStringLiteral("semanticType")).toString();
    if (semanticType.isEmpty() || semanticType == QStringLiteral("Numeric")) {
        if (compatibilityType == QStringLiteral("Enum")
            || dataType == QStringLiteral("Enum")) semanticType = QStringLiteral("Enum");
        else if (compatibilityType == QStringLiteral("BitField")
                 || dataType == QStringLiteral("BitField"))
            semanticType = QStringLiteral("BitField");
        else if (!definition->value(QStringLiteral("enumMapping")).toObject().isEmpty())
            semanticType = QStringLiteral("Enum");
        else if (definition->value(QStringLiteral("isDerivedBitField")).toBool(false))
            semanticType = QStringLiteral("BitField");
    }

    if (dataType == QStringLiteral("Enum") || dataType == QStringLiteral("BitField")) {
        const bool bitField = dataType == QStringLiteral("BitField");
        const qint64 declaredLength = definition->value(QStringLiteral("declaredLength"))
            .toInteger(-1);
        const int bitWidth = definition->value(QStringLiteral("bitWidth")).toInt(0);
        const int declaredBits = declaredLength > 0 && declaredLength <= 8
            ? static_cast<int>(declaredLength * 8) : 0;
        const int physicalWidth = declaredBits > 0 ? declaredBits : bitWidth;
        if (physicalWidth <= 0 || physicalWidth > 64)
            return fail(error, QStringLiteral(
                "遥测 %1 的旧 semantic dataType %2 缺少可恢复的 raw 位宽。")
                .arg(id, dataType));
        int storageBits = physicalWidth <= 8 ? 8 : physicalWidth <= 16 ? 16
            : physicalWidth <= 32 ? 32 : 64;
        const bool signedValue = definition->value(QStringLiteral("bitFieldSigned")).toBool(false);
        dataType = QStringLiteral("%1%2").arg(signedValue ? QStringLiteral("Int")
                                                            : QStringLiteral("UInt"))
            .arg(storageBits);
        definition->insert(QStringLiteral("dataType"), dataType);
        if (bitField && !definition->value(QStringLiteral("isDerivedBitField")).toBool(false)
            && bitWidth <= 0) {
            definition->insert(QStringLiteral("bitLsb"), 0);
            definition->insert(QStringLiteral("bitWidth"), physicalWidth);
        }
    }
    if (!semanticType.isEmpty()) definition->insert(QStringLiteral("semanticType"), semanticType);
    if (!conversion.isEmpty()) definition->insert(QStringLiteral("conversion"), conversion);
    // Source imports that explicitly declare a scalar Float32 shorter than
    // 32 bits use the same zero-extension rule as fields created in the UI.
    // Invalid or undersized layouts remain untouched for validation below.
    normalizeFloat32PaddingMode(definition, false);
    if (error) error->clear();
    return true;
}

bool typedPositionsMatchLayout(const QJsonArray& positions, const QJsonObject& definition)
{
    const qint64 streamPosition = definition.value(QStringLiteral("streamPosition")).toInteger(-1);
    const qint64 declaredLength = definition.value(QStringLiteral("declaredLength")).toInteger(-1);
    const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(7);
    const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(0);
    if (positions.isEmpty() || streamPosition < 0 || declaredLength <= 0
        || streamBit < 0 || streamBit > 7) return false;

    qint64 firstByte = std::numeric_limits<qint64>::max();
    qint64 lastByte = -1;
    int logicalWidth = 0;
    int highestBitInFirstByte = -1;
    bool hasWholeBytes = false;
    bool hasBits = false;
    for (const QJsonValue& value : positions) {
        if (!value.isObject()) return false;
        const QJsonObject position = value.toObject();
        const qint64 byteOffset = position.value(QStringLiteral("byteOffset")).toInteger(-1);
        const int bit = position.value(QStringLiteral("bit")).toInt(-2);
        if (byteOffset < 0 || bit < -1 || bit > 7) return false;
        firstByte = qMin(firstByte, byteOffset);
        lastByte = qMax(lastByte, byteOffset);
        if (bit < 0) {
            hasWholeBytes = true;
            logicalWidth += 8;
        } else {
            hasBits = true;
            ++logicalWidth;
            if (byteOffset == streamPosition)
                highestBitInFirstByte = qMax(highestBitInFirstByte, bit);
        }
    }
    if (firstByte != streamPosition || lastByte - firstByte + 1 != declaredLength)
        return false;
    if (bitWidth > 0 && bitWidth != logicalWidth) return false;
    if (hasBits)
        return streamBit == (highestBitInFirstByte >= 0 ? highestBitInFirstByte : 7);
    return !hasWholeBytes || streamBit == 7;
}

bool hasPhysicalBitLayout(const QJsonObject& definition)
{
    if (Float32Padding::isShortMode(definition.value(
            QStringLiteral("rawFloatPaddingMode")).toString())) return false;
    if (definition.value(QStringLiteral("bitWidth")).toInt(0) > 0
        || definition.value(QStringLiteral("isDerivedBitField")).toBool(false)) return true;
    for (const QJsonValue& value : definition.value(QStringLiteral("positions")).toArray()) {
        const QJsonObject position = value.toObject();
        if (position.value(QStringLiteral("bit")).toInt(-1) >= 0) return true;
    }
    return false;
}

int integerStorageWidth(const QString& type)
{
    if (type.startsWith(QStringLiteral("UInt")) || type.startsWith(QStringLiteral("Int"))) {
        if (type.endsWith(QLatin1Char('8'))) return 8;
        if (type.endsWith(QStringLiteral("16"))) return 16;
        if (type.endsWith(QStringLiteral("32"))) return 32;
        if (type.endsWith(QStringLiteral("64"))) return 64;
    }
    return 0;
}

QVector<QPair<qint64, qint64>> physicalIntervals(const QJsonObject& definition, bool* valid)
{
    QVector<QPair<qint64, qint64>> intervals;
    QVector<qint64> bitCoordinates;
    if (valid) *valid = false;
    const qint64 streamPosition = definition.value(QStringLiteral("streamPosition")).toInteger(-1);
    const qint64 declaredLength = definition.value(QStringLiteral("declaredLength")).toInteger(-1);
    const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(7);
    const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(0);
    if (streamPosition < 0 || declaredLength <= 0 || streamBit < 0 || streamBit > 7)
        return intervals;

    const QJsonArray positions = definition.value(QStringLiteral("positions")).toArray();
    if (!positions.isEmpty()) {
        for (const QJsonValue& value : positions) {
            if (!value.isObject()) return {};
            const QJsonObject position = value.toObject();
            const qint64 byteOffset = position.value(QStringLiteral("byteOffset")).toInteger(-1);
            const int bit = position.value(QStringLiteral("bit")).toInt(-2);
            if (byteOffset < 0 || bit < -1 || bit > 7) return {};
            if (bit >= 0) {
                bitCoordinates.append(byteOffset * 8 + (7 - bit));
            } else {
                intervals.append({byteOffset * 8, byteOffset * 8 + 8});
            }
        }
    } else if (bitWidth > 0) {
        if (bitWidth > 64) return {};
        const int requiredBytes = qMax(1, (bitWidth + 14 - streamBit) / 8);
        const int sourceLength = static_cast<int>(qMax<qint64>(declaredLength, requiredBytes));
        const int bitOffset = sourceLength * 8 - 7 + streamBit - bitWidth;
        if (bitOffset < 0) return {};
        const bool littleEndian = definition.value(QStringLiteral("endianness")).toString()
            == QStringLiteral("LittleEndian");
        const bool msb0 = definition.value(QStringLiteral("bitNumbering")).toString()
            == QStringLiteral("MSB0");
        const int shift = msb0 ? sourceLength * 8 - bitOffset - bitWidth : bitOffset;
        if (shift < 0 || shift + bitWidth > sourceLength * 8) return {};
        for (int valueBit = shift; valueBit < shift + bitWidth; ++valueBit) {
            const int byteIndex = littleEndian ? valueBit / 8
                                               : sourceLength - 1 - valueBit / 8;
            if (byteIndex < 0 || byteIndex >= sourceLength) return {};
            bitCoordinates.append((streamPosition + byteIndex) * 8 + (7 - valueBit % 8));
        }
    } else {
        intervals.append({streamPosition * 8, (streamPosition + declaredLength) * 8});
    }

    std::sort(bitCoordinates.begin(), bitCoordinates.end());
    bitCoordinates.erase(std::unique(bitCoordinates.begin(), bitCoordinates.end()),
                         bitCoordinates.end());
    for (qint64 coordinate : bitCoordinates) {
        if (intervals.isEmpty() || intervals.last().second < coordinate)
            intervals.append({coordinate, coordinate + 1});
        else
            intervals.last().second = qMax(intervals.last().second, coordinate + 1);
    }
    std::sort(intervals.begin(), intervals.end(), [](const auto& left, const auto& right) {
        return left.first < right.first;
    });
    QVector<QPair<qint64, qint64>> merged;
    for (const auto& interval : intervals) {
        if (merged.isEmpty() || merged.last().second < interval.first)
            merged.append(interval);
        else
            merged.last().second = qMax(merged.last().second, interval.second);
    }
    if (valid) *valid = true;
    return merged;
}

QStringList physicalContexts(const QJsonObject& definition, const QString& sourceDocument)
{
    QStringList result;
    for (const QJsonValue& value : definition.value(QStringLiteral("packetBindings")).toArray()) {
        const QJsonObject binding = value.toObject();
        const QString packetId = binding.value(QStringLiteral("packetId")).toString().trimmed();
        if (!packetId.isEmpty()) {
            const QString sourceId = binding.value(QStringLiteral("sourceId")).toString().trimmed();
            const QString context = QStringLiteral("packet:%1:%2").arg(sourceId, packetId);
            if (!result.contains(context)) result.append(context);
        }
    }
    if (!result.isEmpty()) return result;
    const int tableIndex = definition.value(QStringLiteral("sourceTableIndex")).toInt(-1);
    const QString subsystem = definition.value(QStringLiteral("subsystem")).toString().trimmed();
    if (tableIndex >= 0)
        return {QStringLiteral("table:%1:%2:%3").arg(sourceDocument).arg(tableIndex).arg(subsystem)};
    return {QStringLiteral("subsystem:%1:%2").arg(sourceDocument, subsystem)};
}

QHash<QString, qint64> knownPacketPayloadLengths(const QJsonObject& protocol)
{
    QHash<QString, qint64> result;
    const QJsonObject model = protocol.value(QStringLiteral("telemetryModel")).toObject();
    QHash<QString, qint64> payloadStarts;
    for (const QJsonValue& value : model.value(QStringLiteral("templates")).toArray()) {
        const QJsonObject item = value.toObject();
        const QString templateId = item.value(QStringLiteral("id")).toString().trimmed();
        const QJsonObject payload = item.value(QStringLiteral("payload")).toObject();
        const qint64 offsetBit = payload.value(QStringLiteral("offsetBit")).toInteger(0);
        if (!templateId.isEmpty() && offsetBit >= 0 && offsetBit % 8 == 0)
            payloadStarts.insert(templateId, offsetBit / 8);
    }
    for (const QJsonValue& value : model.value(QStringLiteral("packets")).toArray()) {
        const QJsonObject packet = value.toObject();
        const QString packetId = packet.value(QStringLiteral("id")).toString().trimmed();
        if (packetId.isEmpty()) continue;
        const QJsonObject route = packet.value(QStringLiteral("route")).toObject();
        const qint64 dataLength = route.value(QStringLiteral("dataLength")).toInteger(-1);
        if (dataLength <= 0) continue;
        qint64 payloadStart = route.value(QStringLiteral("payloadStartByte")).toInteger(-1);
        if (payloadStart < 0)
            payloadStart = payloadStarts.value(
                packet.value(QStringLiteral("templateId")).toString(), 0);
        if (payloadStart < 0 || payloadStart >= dataLength) continue;
        const qint64 payloadLength = dataLength - payloadStart;
        const QJsonArray sourceIds = packet.value(
            QStringLiteral("protocolSetSourceIds")).toArray();
        if (sourceIds.isEmpty()) {
            result.insert(QStringLiteral("packet::%1").arg(packetId), payloadLength);
        } else {
            for (const QJsonValue& sourceValue : sourceIds) {
                const QString sourceId = sourceValue.toString().trimmed();
                result.insert(QStringLiteral("packet:%1:%2").arg(sourceId, packetId), payloadLength);
            }
        }
    }
    return result;
}
}

bool ProtocolImportDraft::loadFromFile(const QString& filePath, QString* error)
{
    QFile file(filePath);
    if (!file.open(QIODevice::ReadOnly)) {
        return fail(error, QStringLiteral("无法读取协议导入草稿：%1").arg(file.errorString()));
    }
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        return fail(error, QStringLiteral("协议导入草稿不是合法 JSON：%1")
                               .arg(parseError.errorString()));
    }
    return loadFromJson(document.object(), error);
}

bool ProtocolImportDraft::loadFromJson(const QJsonObject& object, QString* error)
{
    clear();
    if (object.value(QStringLiteral("schema_version")).toString() != QStringLiteral("1.0")) {
        return fail(error, QStringLiteral("协议导入草稿 schema_version 必须为 1.0。"));
    }
    if (!object.value(QStringLiteral("protocol")).isObject()
        || !object.value(QStringLiteral("issues")).isArray()
        || !object.value(QStringLiteral("statistics")).isObject()) {
        return fail(error, QStringLiteral("协议导入草稿缺少 protocol、issues 或 statistics。"));
    }
    draftId_ = object.value(QStringLiteral("draft_id")).toString().trimmed();
    sourceDocument_ = object.value(QStringLiteral("source_document")).toString();
    if (draftId_.isEmpty() || sourceDocument_.isEmpty()) {
        return fail(error, QStringLiteral("协议导入草稿的 draft_id 和 source_document 不能为空。"));
    }
    document_ = object;
    protocol_ = object.value(QStringLiteral("protocol")).toObject();
    if (protocol_.contains(QStringLiteral("legacyDatabase"))) {
        clear();
        return fail(error, QStringLiteral(
            "协议导入草稿仍包含 legacyDatabase；请从原始文件重新导入。"));
    }
    QJsonArray normalizedTelemetry;
    for (const QJsonValue& value : protocol_.value(QStringLiteral("telemetry")).toArray()) {
        QJsonObject definition = value.toObject();
        QString normalizationError;
        if (!normalizeDraftDefinition(&definition, &normalizationError)) {
            clear();
            return fail(error, normalizationError);
        }
        normalizedTelemetry.append(definition);
    }
    if (protocol_.value(QStringLiteral("telemetry")).isArray())
        protocol_.insert(QStringLiteral("telemetry"), normalizedTelemetry);
    document_.insert(QStringLiteral("protocol"), protocol_);
    issues_ = object.value(QStringLiteral("issues")).toArray();
    statistics_ = object.value(QStringLiteral("statistics")).toObject();
    confirmed_ = object.value(QStringLiteral("confirmed")).toBool(false);
    // Loading a persisted draft must retain source diagnostics verbatim; a
    // full rebuild here would turn intentionally planned rows without a
    // physical position into new errors.  The float layout rule is the one
    // structural check needed at load time to prevent an invalid physical
    // width from appearing clean before the user edits the row.  Subsequent
    // edits continue to use rebuildValidation().
    const QJsonArray telemetry = protocol_.value(QStringLiteral("telemetry")).toArray();
    QHash<QString, int> telemetryIdCounts;
    for (const QJsonValue& value : telemetry) {
        const QString id = value.toObject().value(QStringLiteral("id")).toString().trimmed();
        if (!id.isEmpty()) ++telemetryIdCounts[id];
    }
    QSet<QString> reportedFloatRows;
    QSet<QString> reportedFloatIds;
    for (const QJsonValue& value : issues_) {
        const QJsonObject issue = value.toObject();
        if (issue.value(QStringLiteral("code")).toString()
                != QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH")) continue;
        const QJsonValue table = issue.value(QStringLiteral("table_index"));
        const QJsonValue row = issue.value(QStringLiteral("row_index"));
        if (table.isDouble() && row.isDouble())
            reportedFloatRows.insert(QStringLiteral("%1:%2").arg(table.toInt()).arg(row.toInt()));
        const QString id = issue.value(QStringLiteral("telemetry_id")).toString();
        if (!id.isEmpty() && telemetryIdCounts.value(id) == 1) reportedFloatIds.insert(id);
    }
    QSet<QString> validShortFloatRows;
    for (const QJsonValue& value : telemetry) {
        const QJsonObject definition = value.toObject();
        const QString type = definition.value(QStringLiteral("dataType")).toString();
        if (type.endsWith(QStringLiteral("Array"))
            || (type != QStringLiteral("Float32") && type != QStringLiteral("Float64")))
            continue;
        const int declaredLength = definition.value(QStringLiteral("declaredLength")).toInt(-1);
        const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(0);
        if (bitWidth <= 0 && declaredLength <= 0) continue;
        const int expectedBits = type == QStringLiteral("Float32") ? 32 : 64;
        const int actualBits = bitWidth > 0 ? bitWidth : declaredLength * 8;
        const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(7);
        const QString paddingMode = definition.value(
            QStringLiteral("rawFloatPaddingMode")).toString();
        const bool paddedFloat32 = type == QStringLiteral("Float32")
            && definition.value(QStringLiteral("elementCount")).toInt(1) == 1
            && Float32Padding::matches(paddingMode, declaredLength, bitWidth, streamBit);
        const bool invalidPaddingMode = !definition.value(
            QStringLiteral("rawFloatPaddingMode")).toString().isEmpty()
            && !paddedFloat32;
        const bool standardFloat = actualBits == expectedBits && streamBit == 7;
        if (paddedFloat32) {
            const qint64 tableIndex = definition.value(
                QStringLiteral("sourceTableIndex")).toInteger(-1);
            const qint64 rowIndex = definition.value(
                QStringLiteral("sourceRowIndex")).toInteger(-1);
            if (tableIndex >= 0 && rowIndex >= 0)
                validShortFloatRows.insert(QStringLiteral("%1:%2")
                    .arg(tableIndex).arg(rowIndex));
            continue;
        }
        if (standardFloat && !invalidPaddingMode) continue;
        const qint64 tableIndex = definition.value(QStringLiteral("sourceTableIndex")).toInteger(-1);
        const qint64 rowIndex = definition.value(QStringLiteral("sourceRowIndex")).toInteger(-1);
        const QString sourceKey = tableIndex >= 0 && rowIndex >= 0
            ? QStringLiteral("%1:%2").arg(tableIndex).arg(rowIndex) : QString{};
        const QString id = definition.value(QStringLiteral("id")).toString();
        const bool alreadyReported = !sourceKey.isEmpty()
            ? reportedFloatRows.contains(sourceKey)
            : !id.isEmpty() && telemetryIdCounts.value(id) == 1 && reportedFloatIds.contains(id);
        if (!alreadyReported) {
            issues_.append(QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("error")},
                {QStringLiteral("code"), QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH")},
                {QStringLiteral("table_index"), definition.value(QStringLiteral("sourceTableIndex"))},
                {QStringLiteral("row_index"), definition.value(QStringLiteral("sourceRowIndex"))},
                {QStringLiteral("field"), QStringLiteral("bitWidth")},
                {QStringLiteral("message"), QStringLiteral(
                    "遥测 %1 的浮点原始位宽必须为 %2 bit 并从 D7 对齐，或配置有效的短 Float32；当前为 %3 bit、D%4。")
                    .arg(definition.value(QStringLiteral("id")).toString())
                    .arg(expectedBits).arg(actualBits).arg(streamBit)}});
            if (!sourceKey.isEmpty()) reportedFloatRows.insert(sourceKey);
            else if (!id.isEmpty() && telemetryIdCounts.value(id) == 1) reportedFloatIds.insert(id);
        }
    }
    if (!validShortFloatRows.isEmpty()) {
        QJsonArray filteredIssues;
        for (const QJsonValue& value : issues_) {
            const QJsonObject issue = value.toObject();
            const qint64 tableIndex = issue.value(QStringLiteral("table_index")).toInteger(
                issue.value(QStringLiteral("sourceTableIndex")).toInteger(-1));
            const qint64 rowIndex = issue.value(QStringLiteral("row_index")).toInteger(
                issue.value(QStringLiteral("sourceRowIndex")).toInteger(-1));
            const bool staleFloatWidthIssue = issue.value(QStringLiteral("code")).toString()
                    == QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH")
                && validShortFloatRows.contains(QStringLiteral("%1:%2")
                    .arg(tableIndex).arg(rowIndex));
            if (!staleFloatWidthIssue) filteredIssues.append(value);
        }
        issues_ = std::move(filteredIssues);
    }
    int loadErrors = 0;
    int loadWarnings = 0;
    for (const QJsonValue& value : issues_) {
        if (value.toObject().value(QStringLiteral("severity")).toString()
                .compare(QStringLiteral("error"), Qt::CaseInsensitive) == 0)
            ++loadErrors;
        else
            ++loadWarnings;
    }
    statistics_.insert(QStringLiteral("error_count"), loadErrors);
    statistics_.insert(QStringLiteral("warning_count"), loadWarnings);
    document_.insert(QStringLiteral("issues"), issues_);
    document_.insert(QStringLiteral("statistics"), statistics_);
    if (error) error->clear();
    return true;
}

bool ProtocolImportDraft::saveToFile(const QString& filePath, QString* error) const
{
    if (!isValid()) return fail(error, QStringLiteral("没有可保存的协议导入草稿。"));
    return writeJson(filePath, document_, error);
}

bool ProtocolImportDraft::toFormalProtocol(QJsonObject* formalProtocol, QString* error) const
{
    if (!formalProtocol) return fail(error, QStringLiteral("正式协议输出参数不能为空。"));
    if (!isValid()) return fail(error, QStringLiteral("没有可提交的协议导入草稿。"));
    if (!confirmed_) return fail(error, QStringLiteral("协议导入草稿尚未由用户确认。"));
    if (hasErrors()) return fail(error, QStringLiteral("协议导入草稿仍包含 Error，禁止提交。"));
    if (protocol_.contains(QStringLiteral("legacyDatabase")))
        return fail(error, QStringLiteral("协议仍包含未规范化的 legacyDatabase，禁止提交。"));
    QJsonObject protocol = protocol_;
    QJsonArray telemetry;
    for (const QJsonValue& value : protocol.value(QStringLiteral("telemetry")).toArray()) {
        QJsonObject definition = value.toObject();
        if (definition.value(QStringLiteral("availability")).toString()
                == QStringLiteral("conversion_unsupported"))
            continue;
        definition.remove(QStringLiteral("sourceDocument"));
        definition.remove(QStringLiteral("sourceOrder"));
        if (definition.contains(QStringLiteral("legacy")))
            return fail(error, QStringLiteral("遥测 %1 仍包含未规范化的 legacy 属性，禁止提交。")
                                   .arg(definition.value(QStringLiteral("id")).toString()));
        definition.remove(QStringLiteral("sourceTableIndex"));
        definition.remove(QStringLiteral("sourceRowIndex"));
        telemetry.append(definition);
    }
    protocol.insert(QStringLiteral("telemetry"), telemetry);
    *formalProtocol = protocol;
    if (error) error->clear();
    return true;
}

bool ProtocolImportDraft::writeProtocolFile(const QString& filePath, QString* error) const
{
    QJsonObject protocol;
    if (!toFormalProtocol(&protocol, error)) return false;
    QVector<TelemetryDefinition> definitions;
    QJsonObject metadata;
    QString codecError;
    if (!ProtocolJsonCodec::loadFromObject(protocol, &definitions, &codecError, &metadata))
        return fail(error, QStringLiteral("无法规范化正式协议：%1").arg(codecError));
    if (!ProtocolJsonCodec::saveToFile(filePath, definitions, &codecError, metadata))
        return fail(error, QStringLiteral("无法写入正式协议：%1").arg(codecError));
    if (error) error->clear();
    return true;
}

void ProtocolImportDraft::clear()
{
    document_ = {};
    draftId_.clear();
    sourceDocument_.clear();
    protocol_ = {};
    issues_ = {};
    statistics_ = {};
    confirmed_ = false;
}

bool ProtocolImportDraft::hasErrors() const
{
    for (const QJsonValue& value : issues_) {
        if (value.toObject().value(QStringLiteral("severity")).toString()
                .compare(QStringLiteral("error"), Qt::CaseInsensitive) == 0) {
            return true;
        }
    }
    return false;
}

bool ProtocolImportDraft::confirm(QString* error)
{
    if (!isValid()) return fail(error, QStringLiteral("没有可确认的协议导入草稿。"));
    if (hasErrors()) return fail(error, QStringLiteral("草稿包含 Error，必须修正后才能确认。"));
    confirmed_ = true;
    document_.insert(QStringLiteral("confirmed"), true);
    document_.insert(QStringLiteral("status"), QStringLiteral("Validated"));
    if (error) error->clear();
    return true;
}

bool ProtocolImportDraft::updateTelemetryDefinition(
    int sourceTableIndex, int sourceRowIndex, const QJsonObject& fields, QString* error,
    const QString& telemetryId)
{
    QJsonObject update{
        {QStringLiteral("sourceTableIndex"), sourceTableIndex},
        {QStringLiteral("sourceRowIndex"), sourceRowIndex},
        {QStringLiteral("fields"), fields}};
    if (!telemetryId.isEmpty()) update.insert(QStringLiteral("telemetryId"), telemetryId);
    return updateTelemetryDefinitions(QJsonArray{update}, error);
}

bool ProtocolImportDraft::updateTelemetryDefinitions(
    const QJsonArray& updates, QString* error)
{
    if (!isValid()) return fail(error, QStringLiteral("当前没有可编辑的协议导入草稿。"));
    static const QSet<QString> editableFields{
        QStringLiteral("id"), QStringLiteral("name"), QStringLiteral("subsystem"),
        QStringLiteral("sourceOrder"), QStringLiteral("streamPosition"),
        QStringLiteral("declaredLength"), QStringLiteral("streamBit"),
        QStringLiteral("elementCount"), QStringLiteral("elementLength"),
        QStringLiteral("dataType"),
        QStringLiteral("conversion"), QStringLiteral("sourceSymbol"),
        QStringLiteral("enabled"), QStringLiteral("availability"),
        QStringLiteral("enumMapping"), QStringLiteral("bitMapping"),
        QStringLiteral("description"), QStringLiteral("unit"),
        QStringLiteral("normalRange"), QStringLiteral("displayType"),
        QStringLiteral("endianness"), QStringLiteral("bitNumbering"),
        QStringLiteral("sourceFieldId"), QStringLiteral("sourceFieldName"),
        QStringLiteral("isDerivedBitField"), QStringLiteral("bitFieldSigned"),
        QStringLiteral("signTelemetryId"), QStringLiteral("bitLsb"),
        QStringLiteral("bitWidth")};
    static const QSet<QString> dataTypes{
        QStringLiteral("Float32"), QStringLiteral("Float64"), QStringLiteral("UInt8"),
        QStringLiteral("Int8"), QStringLiteral("UInt16"), QStringLiteral("Int16"),
        QStringLiteral("UInt32"), QStringLiteral("Int32"), QStringLiteral("UInt64"),
        QStringLiteral("Int64"), QStringLiteral("Boolean"),
        QStringLiteral("Float32Array"),
        QStringLiteral("Float64Array"), QStringLiteral("UInt8Array"),
        QStringLiteral("Int8Array"), QStringLiteral("UInt16Array"),
        QStringLiteral("Int16Array"), QStringLiteral("UInt32Array"),
        QStringLiteral("Int32Array")};
    if (updates.isEmpty()) {
        if (error) error->clear();
        return true;
    }

    QHash<QString, QJsonObject> fieldsBySource;
    const auto sourceKey = [](int tableIndex, int rowIndex, const QString& telemetryId) {
        return QStringLiteral("%1:%2:%3").arg(tableIndex).arg(rowIndex, 0, 10)
            .arg(telemetryId);
    };
    for (const QJsonValue& updateValue : updates) {
        if (!updateValue.isObject())
            return fail(error, QStringLiteral("批量协议修改项必须是 JSON 对象。"));
        const QJsonObject update = updateValue.toObject();
        if (!update.value(QStringLiteral("sourceTableIndex")).isDouble()
            || !update.value(QStringLiteral("sourceRowIndex")).isDouble()
            || !update.value(QStringLiteral("fields")).isObject()) {
            return fail(error, QStringLiteral(
                "批量协议修改项缺少 sourceTableIndex、sourceRowIndex 或 fields。"));
        }
        const int sourceTableIndex = update.value(QStringLiteral("sourceTableIndex")).toInt(-1);
        const int sourceRowIndex = update.value(QStringLiteral("sourceRowIndex")).toInt(-1);
        const QString telemetryId = update.value(QStringLiteral("telemetryId")).toString();
        const QJsonObject fields = update.value(QStringLiteral("fields")).toObject();
        const QString key = sourceKey(sourceTableIndex, sourceRowIndex, telemetryId);
        if (sourceTableIndex < 0 || sourceRowIndex < 0 || fieldsBySource.contains(key)) {
            return fail(error, QStringLiteral("批量协议修改项的来源表/行非法或重复：%1/%2。")
                                   .arg(sourceTableIndex).arg(sourceRowIndex));
        }
        for (auto it = fields.constBegin(); it != fields.constEnd(); ++it) {
            if (!editableFields.contains(it.key())) {
                return fail(error, QStringLiteral("协议导入字段不允许修改：%1").arg(it.key()));
            }
        }
        if (fields.contains(QStringLiteral("dataType"))
            && !dataTypes.contains(fields.value(QStringLiteral("dataType")).toString())) {
            return fail(error, QStringLiteral("不支持的数据类型：%1")
                                   .arg(fields.value(QStringLiteral("dataType")).toString()));
        }
        if (fields.contains(QStringLiteral("conversion"))) {
            if (!fields.value(QStringLiteral("conversion")).isObject())
                return fail(error, QStringLiteral("conversion 必须是对象。"));
            const QJsonObject conversion = fields.value(QStringLiteral("conversion")).toObject();
            if (conversion.contains(QStringLiteral("scale"))
                && !conversion.value(QStringLiteral("scale")).isNull()
                && !conversion.value(QStringLiteral("scale")).isDouble())
                return fail(error, QStringLiteral("conversion.scale 必须是数字或 null。"));
            if (conversion.contains(QStringLiteral("bias"))
                && !conversion.value(QStringLiteral("bias")).isDouble())
                return fail(error, QStringLiteral("conversion.bias 必须是数字。"));
            if (conversion.contains(QStringLiteral("outputType"))
                && !conversion.value(QStringLiteral("outputType")).isString())
                return fail(error, QStringLiteral("conversion.outputType 必须是类型名称。"));
            if (conversion.contains(QStringLiteral("formula"))
                && !conversion.value(QStringLiteral("formula")).isObject())
                return fail(error, QStringLiteral("conversion.formula 必须是对象。"));
        }
        fieldsBySource.insert(key, fields);
    }

    QJsonArray telemetry = protocol_.value(QStringLiteral("telemetry")).toArray();
    for (qsizetype index = 0; index < telemetry.size(); ++index) {
        QJsonObject definition = telemetry.at(index).toObject();
        const QString exactKey = sourceKey(
            definition.value(QStringLiteral("sourceTableIndex")).toInt(-1),
            definition.value(QStringLiteral("sourceRowIndex")).toInt(-1),
            definition.value(QStringLiteral("id")).toString());
        const QString fallbackKey = sourceKey(
            definition.value(QStringLiteral("sourceTableIndex")).toInt(-1),
            definition.value(QStringLiteral("sourceRowIndex")).toInt(-1), QString{});
        auto update = fieldsBySource.find(exactKey);
        if (update == fieldsBySource.end()) update = fieldsBySource.find(fallbackKey);
        if (update == fieldsBySource.end()) continue;
        const QJsonObject fields = update.value();
        const QJsonObject original = definition;
        const QJsonArray originalPositions = original.value(QStringLiteral("positions")).toArray();
        const auto changed = [&](const QString& key) {
            return fields.contains(key) && original.value(key) != fields.value(key);
        };
        const bool streamPositionChanged = changed(QStringLiteral("streamPosition"));
        const bool streamBitChanged = changed(QStringLiteral("streamBit"));
        const bool physicalOriginChanged = streamPositionChanged || streamBitChanged;
        const bool otherLayoutChanged = changed(QStringLiteral("declaredLength"))
            || streamBitChanged || changed(QStringLiteral("bitLsb"))
            || changed(QStringLiteral("bitWidth"));
        QJsonArray updatedPositions = originalPositions;
        bool translatedBitPositions = false;
        if (!originalPositions.isEmpty() && physicalOriginChanged) {
            const QJsonValue newPositionValue = fields.contains(QStringLiteral("streamPosition"))
                ? fields.value(QStringLiteral("streamPosition"))
                : original.value(QStringLiteral("streamPosition"));
            const QJsonValue newStreamBitValue = fields.contains(QStringLiteral("streamBit"))
                ? fields.value(QStringLiteral("streamBit"))
                : original.value(QStringLiteral("streamBit"));
            if (!newPositionValue.isDouble())
                return fail(error, QStringLiteral("streamPosition 必须是整数。"));
            const qint64 oldPosition = original.value(QStringLiteral("streamPosition")).toInteger(-1);
            const qint64 newPosition = newPositionValue.toInteger(-1);
            const int oldStreamBit = original.value(QStringLiteral("streamBit")).toInt(7);
            const int newStreamBit = newStreamBitValue.toInt(-1);
            if (oldPosition < 0 || newPosition < 0)
                return fail(error, QStringLiteral("包含精确 positions 的遥测必须保留非负 streamPosition。"));
            if (oldStreamBit < 0 || oldStreamBit > 7 || newStreamBit < 0 || newStreamBit > 7)
                return fail(error, QStringLiteral("包含精确 positions 的遥测起始位必须在 D0 到 D7 之间。"));

            bool allBitPositions = true;
            for (const QJsonValue& value : originalPositions) {
                if (!value.isObject())
                    return fail(error, QStringLiteral("遥测的 typed positions 不完整，不能平移。"));
                const int bit = value.toObject().value(QStringLiteral("bit")).toInt(-2);
                if (bit < -1 || bit > 7)
                    return fail(error, QStringLiteral("遥测的 typed positions 不完整，不能平移。"));
                allBitPositions = allBitPositions && bit >= 0;
            }
            if (streamBitChanged && !allBitPositions)
                return fail(error, QStringLiteral(
                    "包含整字节 positions 的遥测不能单独平移起始位；请保留原位置列表。"));

            if (allBitPositions) {
                const qint64 delta = (newPosition - oldPosition) * 8
                    + oldStreamBit - newStreamBit;
                for (qsizetype positionIndex = 0; positionIndex < updatedPositions.size();
                     ++positionIndex) {
                    QJsonObject position = updatedPositions.at(positionIndex).toObject();
                    const qint64 byteOffset = position.value(
                        QStringLiteral("byteOffset")).toInteger(-1);
                    const int bit = position.value(QStringLiteral("bit")).toInt(-2);
                    if (byteOffset < 0 || bit < 0 || bit > 7)
                        return fail(error, QStringLiteral("遥测的 typed positions 不完整，不能平移。"));
                    const qint64 coordinate = byteOffset * 8 + (7 - bit) + delta;
                    if (coordinate < 0)
                        return fail(error, QStringLiteral(
                            "起始位平移会使精确 positions 超出报文起点。"));
                    const qint64 shiftedByte = coordinate / 8;
                    const int shiftedBit = 7 - static_cast<int>(coordinate % 8);
                    position.insert(QStringLiteral("byteOffset"), shiftedByte);
                    position.insert(QStringLiteral("bit"), shiftedBit);
                    updatedPositions.replace(positionIndex, position);
                }
                translatedBitPositions = streamBitChanged;
            } else {
                const qint64 delta = newPosition - oldPosition;
                for (qsizetype positionIndex = 0; positionIndex < updatedPositions.size();
                     ++positionIndex) {
                    QJsonObject position = updatedPositions.at(positionIndex).toObject();
                    const qint64 byteOffset = position.value(QStringLiteral("byteOffset")).toInteger(-1);
                    if (byteOffset < 0)
                        return fail(error, QStringLiteral("遥测的 typed positions 不完整，不能平移。"));
                    position.insert(QStringLiteral("byteOffset"), byteOffset + delta);
                    updatedPositions.replace(positionIndex, position);
                }
            }
        }
        for (auto it = fields.constBegin(); it != fields.constEnd(); ++it)
            definition.insert(it.key(), it.value());
        if (translatedBitPositions && !fields.contains(QStringLiteral("declaredLength"))) {
            qint64 firstByte = std::numeric_limits<qint64>::max();
            qint64 lastByte = -1;
            for (const QJsonValue& value : updatedPositions) {
                const qint64 byteOffset = value.toObject().value(
                    QStringLiteral("byteOffset")).toInteger(-1);
                firstByte = qMin(firstByte, byteOffset);
                lastByte = qMax(lastByte, byteOffset);
            }
            if (firstByte < 0 || lastByte < firstByte)
                return fail(error, QStringLiteral("平移后的精确 positions 范围无效。"));
            definition.insert(QStringLiteral("declaredLength"), lastByte - firstByte + 1);
        }
        const bool floatLayoutChanged = changed(QStringLiteral("dataType"))
            || changed(QStringLiteral("declaredLength"))
            || changed(QStringLiteral("bitWidth"))
            || changed(QStringLiteral("streamBit"))
            || changed(QStringLiteral("elementCount"))
            || changed(QStringLiteral("elementLength"))
            || changed(QStringLiteral("positions"));
        if (floatLayoutChanged) normalizeFloat32PaddingMode(&definition, true);
        clearReplacedFormula(original, definition);
        if (original.value(QStringLiteral("availability")).toString()
                == QStringLiteral("conversion_unsupported")
            && changed(QStringLiteral("conversion"))) {
            const QJsonObject recovery = original.value(
                QStringLiteral("unsupportedConversion")).toObject();
            definition.remove(QStringLiteral("unsupportedConversion"));
            if (!fields.contains(QStringLiteral("enabled")))
                definition.insert(QStringLiteral("enabled"), recovery.value(
                    QStringLiteral("enabledBeforeUnsupported")).toBool(
                        original.value(QStringLiteral("enabled")).toBool(false)));
            definition.insert(QStringLiteral("availability"), QStringLiteral("available"));
        }
        if (!originalPositions.isEmpty()) {
            if ((physicalOriginChanged || otherLayoutChanged)
                && !typedPositionsMatchLayout(updatedPositions, definition))
                return fail(error, QStringLiteral(
                    "遥测 %1 的修改后位置/长度/位范围与精确 positions 不一致；请保留原布局或提交明确 positions。")
                    .arg(definition.value(QStringLiteral("id")).toString()));
            if (physicalOriginChanged)
                definition.insert(QStringLiteral("positions"), updatedPositions);
        }
        if (fields.contains(QStringLiteral("enumMapping"))
            && !definition.value(QStringLiteral("isDerivedBitField")).toBool(false)) {
            definition.insert(QStringLiteral("semanticType"),
                fields.value(QStringLiteral("enumMapping")).toObject().isEmpty()
                    ? QStringLiteral("Numeric") : QStringLiteral("Enum"));
        }
        telemetry.replace(index, definition);
        fieldsBySource.erase(update);
    }
    if (!fieldsBySource.isEmpty()) {
        return fail(error, QStringLiteral("找不到来源表/行对应的 %1 条遥测定义。")
                               .arg(fieldsBySource.size()));
    }
    protocol_.insert(QStringLiteral("telemetry"), telemetry);
    document_.insert(QStringLiteral("protocol"), protocol_);
    confirmed_ = false;
    document_.insert(QStringLiteral("confirmed"), false);
    document_.insert(QStringLiteral("status"), QStringLiteral("Draft"));
    rebuildValidation();
    if (error) error->clear();
    return true;
}

bool ProtocolImportDraft::replaceProtocol(const QJsonObject& protocol, QString* error)
{
    if (!isValid()) return fail(error, QStringLiteral("当前没有可编辑的协议导入草稿。"));
    if (!protocol.value(QStringLiteral("telemetry")).isArray())
        return fail(error, QStringLiteral("统一编辑器返回的协议缺少 telemetry 数组。"));
    protocol_ = resolveUnsupportedConversions(protocol_, protocol);
    document_.insert(QStringLiteral("protocol"), protocol_);
    confirmed_ = false;
    document_.insert(QStringLiteral("confirmed"), false);
    document_.insert(QStringLiteral("status"), QStringLiteral("Draft"));
    rebuildValidation();
    if (error) error->clear();
    return true;
}

bool ProtocolImportDraft::remapTableFields(
    int sourceTableIndex, const QJsonObject& fieldToColumn, QString* error)
{
    if (!isValid()) return fail(error, QStringLiteral("当前没有可编辑的协议导入草稿。"));
    static const QStringList required{
        QStringLiteral("source_order"), QStringLiteral("id"), QStringLiteral("name"),
        QStringLiteral("stream_position"), QStringLiteral("declared_length"),
        QStringLiteral("data_type"), QStringLiteral("scale")};
    QSet<int> usedColumns;
    for (const QString& field : required) {
        if (!fieldToColumn.value(field).isDouble())
            return fail(error, QStringLiteral("字段映射缺少列：%1").arg(field));
        const int column = fieldToColumn.value(field).toInt(-1);
        if (column < 0 || usedColumns.contains(column))
            return fail(error, QStringLiteral("字段映射列必须有效且不能重复：%1").arg(field));
        usedColumns.insert(column);
    }

    QJsonArray tables = document_.value(QStringLiteral("tables")).toArray();
    QJsonObject table;
    qsizetype tableArrayIndex = -1;
    for (qsizetype index = 0; index < tables.size(); ++index) {
        if (tables.at(index).toObject().value(QStringLiteral("table_index")).toInt(-1)
            == sourceTableIndex) {
            table = tables.at(index).toObject();
            tableArrayIndex = index;
            break;
        }
    }
    if (tableArrayIndex < 0) return fail(error, QStringLiteral("找不到 Word 表 %1。")
                                               .arg(sourceTableIndex));
    const QJsonArray headers = table.value(QStringLiteral("headers")).toArray();
    const int optionalSymbolColumn=fieldToColumn.value(QStringLiteral("source_symbol")).toInt(-1);
    if(optionalSymbolColumn>=0){
      if(usedColumns.contains(optionalSymbolColumn))
        return fail(error,QStringLiteral("字段映射列必须有效且不能重复：source_symbol"));
      usedColumns.insert(optionalSymbolColumn);
    }
    for (int column : usedColumns) {
        if (column >= headers.size())
            return fail(error, QStringLiteral("字段映射列 %1 超出表头范围。 ").arg(column));
    }

    QJsonArray telemetry = protocol_.value(QStringLiteral("telemetry")).toArray();
    QHash<int, QJsonObject> previousByRow;
    QJsonArray retained;
    for (const QJsonValue& value : telemetry) {
        const QJsonObject definition = value.toObject();
        if (definition.value(QStringLiteral("sourceTableIndex")).toInt(-1)
            == sourceTableIndex) {
            previousByRow.insert(definition.value(QStringLiteral("sourceRowIndex")).toInt(-1),
                                 definition);
        } else {
            retained.append(definition);
        }
    }
    QJsonArray mappingIssues;
    QJsonArray mappedRows;
    const QJsonObject previousMapping = table.value(QStringLiteral("header_mapping")).toObject();
    const QString subsystem = table.value(QStringLiteral("subsystem"))
        .toString(QStringLiteral("未分类"));
    const bool planned = subsystem.contains(QStringLiteral("建议补充"))
        || subsystem.contains(QStringLiteral("计划"));
    for (const QJsonValue& rowValue : table.value(QStringLiteral("rows")).toArray()) {
        QJsonObject rowObject = rowValue.toObject();
        const QJsonArray cells = rowObject.value(QStringLiteral("cells")).toArray();
        const auto cell = [&cells, &fieldToColumn](const QString& field) {
            const int column = fieldToColumn.value(field).toInt(-1);
            return column >= 0 && column < cells.size() ? cells.at(column).toString() : QString{};
        };
        bool orderOk = false, positionOk = false, lengthOk = false, scaleOk = false;
        const int sourceOrder = cell(QStringLiteral("source_order")).trimmed().toInt(&orderOk);
        const int position = cell(QStringLiteral("stream_position")).trimmed().toInt(&positionOk);
        const int length = cell(QStringLiteral("declared_length")).trimmed().toInt(&lengthOk);
        const QString scaleText = cell(QStringLiteral("scale")).trimmed();
        const double scaleNumber = scaleText.toDouble(&scaleOk);
        int elementCount = 1, elementLength = -1;
        const QString type = mappedType(cell(QStringLiteral("data_type")),
                                        &elementCount, &elementLength);
        const int rowIndex = rowObject.value(QStringLiteral("row_index")).toInt(-1);
        const QJsonObject previous = previousByRow.value(rowIndex);
        const auto changed = [&previous, &previousMapping, &fieldToColumn](const QString& field) {
            return previous.isEmpty() || previousMapping.value(field) != fieldToColumn.value(field);
        };
        QJsonObject conversion = previous.value(QStringLiteral("conversion")).toObject();
        if (changed(QStringLiteral("scale"))) {
            if (scaleText.isEmpty() || !scaleOk)
                conversion.insert(QStringLiteral("scale"), QJsonValue(QJsonValue::Null));
            else if (scaleNumber == 1.0)
                conversion.remove(QStringLiteral("scale"));
            else
                conversion.insert(QStringLiteral("scale"), scaleNumber);
        }
        QJsonObject values = rowObject.value(QStringLiteral("values")).toObject();
        for (auto it=fieldToColumn.constBegin();it!=fieldToColumn.constEnd();++it)
            if(it.value().isDouble()) values.insert(it.key(),cell(it.key()));
        rowObject.insert(QStringLiteral("values"), values);
        mappedRows.append(rowObject);
        // A column mapping changes the mapped fields. Start with the already
        // projected definition so formulas, exact wire positions and fields
        // outside this table's visible columns remain authoritative.
        QJsonObject definition = previous;
        if (definition.isEmpty()) {
            definition = QJsonObject{
                {QStringLiteral("aliases"), QJsonArray{}},
                {QStringLiteral("subsystem"), subsystem},
                {QStringLiteral("semanticType"), QStringLiteral("Numeric")},
                {QStringLiteral("writable"), false},
                {QStringLiteral("streamBit"), 7},
                {QStringLiteral("positionRule"), QStringLiteral("current_plus_length_plus_one")},
                {QStringLiteral("endianness"), QStringLiteral("BigEndian")},
                {QStringLiteral("bitNumbering"), QStringLiteral("Unspecified")},
                {QStringLiteral("bitWidth"), 0},
                {QStringLiteral("enumMapping"), QJsonObject{}},
                {QStringLiteral("bitMapping"), QJsonObject{}},
                {QStringLiteral("enabled"), !planned},
                {QStringLiteral("availability"), planned ? QStringLiteral("planned") : QStringLiteral("available")}};
        }
        const auto update = [&definition, &changed](const QString& mapped, const QString& key, const QJsonValue& value) {
            if (changed(mapped)) definition.insert(key, value);
        };
        update(QStringLiteral("id"), QStringLiteral("id"), cell(QStringLiteral("id")).trimmed());
        update(QStringLiteral("name"), QStringLiteral("name"), cell(QStringLiteral("name")).trimmed());
        update(QStringLiteral("source_order"), QStringLiteral("sourceOrder"), orderOk ? sourceOrder : 0);
        if(fieldToColumn.value(QStringLiteral("source_symbol")).isDouble())
            update(QStringLiteral("source_symbol"), QStringLiteral("sourceSymbol"), cell(QStringLiteral("source_symbol")).trimmed());
        if (changed(QStringLiteral("stream_position")) && positionOk && !previous.isEmpty()) {
            const qint64 delta = qint64(position) - previous.value(QStringLiteral("streamPosition")).toInteger();
            QJsonArray positions = previous.value(QStringLiteral("positions")).toArray();
            for (qsizetype i = 0; i < positions.size(); ++i) {
                QJsonObject item = positions[i].toObject();
                item.insert(QStringLiteral("byteOffset"), item.value(QStringLiteral("byteOffset")).toInteger() + delta);
                positions[i] = item;
            }
            if (!positions.isEmpty()) definition.insert(QStringLiteral("positions"), positions);
        }
        update(QStringLiteral("stream_position"), QStringLiteral("streamPosition"), positionOk ? position : -1);
        update(QStringLiteral("declared_length"), QStringLiteral("declaredLength"), lengthOk ? length : -1);
        if (changed(QStringLiteral("data_type"))) {
            definition.insert(QStringLiteral("dataType"), type);
            definition.insert(QStringLiteral("elementCount"), elementCount);
            definition.insert(QStringLiteral("elementLength"), elementLength);
        }
        if (changed(QStringLiteral("scale"))) definition.insert(QStringLiteral("conversion"), conversion);
        definition.insert(QStringLiteral("sourceDocument"), previous.contains(QStringLiteral("sourceDocument")) ? previous.value(QStringLiteral("sourceDocument")) : protocol_.value(QStringLiteral("sourceDocument")));
        definition.insert(QStringLiteral("sourceTableIndex"), sourceTableIndex);
        definition.insert(QStringLiteral("sourceRowIndex"), rowIndex);
        retained.append(definition);
        if (!scaleText.isEmpty() && !scaleOk) {
            mappingIssues.append(QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("error")},
                {QStringLiteral("code"), QStringLiteral("SCALE_INVALID")},
                {QStringLiteral("table_index"), sourceTableIndex},
                {QStringLiteral("row_index"), rowIndex},
                {QStringLiteral("field"), QStringLiteral("scale")},
                {QStringLiteral("message"), QStringLiteral("当量“%1”不是数字。 ").arg(scaleText)}});
        }
    }
    QJsonObject mergedMapping = previousMapping;
    if(!fieldToColumn.value(QStringLiteral("source_symbol")).isDouble())
        mergedMapping.remove(QStringLiteral("source_symbol"));
    for (auto it = fieldToColumn.begin(); it != fieldToColumn.end(); ++it) mergedMapping.insert(it.key(), it.value());
    table.insert(QStringLiteral("header_mapping"), mergedMapping);
    table.insert(QStringLiteral("rows"), mappedRows);
    tables.replace(tableArrayIndex, table);
    document_.insert(QStringLiteral("tables"), tables);
    protocol_.insert(QStringLiteral("telemetry"), retained);
    document_.insert(QStringLiteral("protocol"), protocol_);

    QJsonArray retainedIssues;
    for (const QJsonValue& value : issues_) {
        const QJsonObject issue = value.toObject();
        const QString code = issue.value(QStringLiteral("code")).toString();
        if (issue.value(QStringLiteral("table_index")).toInt(-1) == sourceTableIndex
            && (code == QStringLiteral("PROTOCOL_HEADER_UNRECOGNIZED")
                || code == QStringLiteral("SCALE_INVALID"))) continue;
        if (code == QStringLiteral("PROTOCOL_TABLE_NOT_FOUND")) continue;
        retainedIssues.append(issue);
    }
    for (const QJsonValue& value : mappingIssues) retainedIssues.append(value);
    issues_ = retainedIssues;
    int recognized = 0;
    for (const QJsonValue& value : tables) {
        const QJsonObject mapping = value.toObject().value(QStringLiteral("header_mapping")).toObject();
        bool complete = true;
        for (const QString& field : required) complete = complete && mapping.contains(field);
        if (complete) ++recognized;
    }
    statistics_.insert(QStringLiteral("recognized_table_count"), recognized);
    confirmed_ = false;
    document_.insert(QStringLiteral("confirmed"), false);
    document_.insert(QStringLiteral("status"), QStringLiteral("Draft"));
    rebuildValidation();
    if (error) error->clear();
    return true;
}

void ProtocolImportDraft::rebuildValidation()
{
    static const QSet<QString> regeneratedCodes{
        QStringLiteral("TELEMETRY_ID_EMPTY"), QStringLiteral("TELEMETRY_NAME_EMPTY"),
        QStringLiteral("STREAM_POSITION_INVALID"), QStringLiteral("DECLARED_LENGTH_INVALID"),
        QStringLiteral("STREAM_POSITION_OR_LENGTH_INVALID"),
        QStringLiteral("UNSUPPORTED_PROTOCOL_TYPE"), QStringLiteral("ARRAY_LENGTH_CONFLICT"),
        QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH"), QStringLiteral("FLOAT_BIT_WIDTH_INVALID"),
        QStringLiteral("CONVERSION_FUNCTION_SKIPPED"),
        QStringLiteral("CONVERSION_FUNCTION_UNRESOLVED"),
        QStringLiteral("SCALE_MISSING"), QStringLiteral("SUBSYSTEM_MISSING"),
        QStringLiteral("BIT_MAPPING_MISSING"), QStringLiteral("PLANNED_TELEMETRY"),
        QStringLiteral("DUPLICATE_TELEMETRY_ID"), QStringLiteral("ENUM_MAPPING_MISSING"),
        QStringLiteral("FORMULA_SYNTAX_ERROR"), QStringLiteral("FORMULA_UNKNOWN_VARIABLE"),
        QStringLiteral("FORMULA_UNKNOWN_FUNCTION"), QStringLiteral("FORMULA_CIRCULAR_DEPENDENCY"),
        QStringLiteral("FORMULA_INVALID_PARAMETER"), QStringLiteral("DERIVED_DEPENDENCY_MISSING"),
        QStringLiteral("FORMULA_DEPENDENCY_NOT_DECLARED"),
        QStringLiteral("FORMULA_VALIDATION_ERROR"),
        QStringLiteral("BIT_NUMBERING_MISSING"),
        QStringLiteral("BIT_NUMBERING_INVALID"),
        QStringLiteral("STREAM_BIT_INVALID"),
        QStringLiteral("ENDIANNESS_MISSING"),
        QStringLiteral("ENDIANNESS_INVALID"),
        QStringLiteral("PHYSICAL_LAYOUT_INVALID"),
        QStringLiteral("PHYSICAL_LAYOUT_RANGE_INVALID"),
        QStringLiteral("PHYSICAL_POSITIONS_INVALID"),
        QStringLiteral("PHYSICAL_POSITION_OVERLAP"),
        QStringLiteral("BITFIELD_SOURCE_MISSING"),
        QStringLiteral("BITFIELD_RANGE_INVALID"),
        QStringLiteral("BITFIELD_OVERLAP"),
        QStringLiteral("BIT_MAPPING_MISSING"),
        QStringLiteral("BITFIELD_MAPPING_INCOMPLETE"),
        QStringLiteral("ENUM_MAPPING_INCOMPLETE"),
        QStringLiteral("FORMULA_MAPPING_AMBIGUOUS"),
        QStringLiteral("FORMULA_UNIT_WARNING"),
        QStringLiteral("DERIVED_TELEMETRY_ID_DUPLICATE")};
    QJsonArray rebuilt;
    const QJsonArray telemetry = protocol_.value(QStringLiteral("telemetry")).toArray();
    for (const QJsonValue& value : issues_) {
        const QJsonObject issue = value.toObject();
        // Keep imported diagnostics when no telemetry definitions are
        // available to regenerate them (for example a missing table). Once
        // definitions exist, edits recompute the structural diagnostics and
        // remove stale errors as before.
        if (telemetry.isEmpty()
            || !regeneratedCodes.contains(issue.value(QStringLiteral("code")).toString()))
            rebuilt.append(issue);
    }
    QHash<QString, int> idCounts;
    QHash<QString, QVector<QJsonObject>> formulaDefinitionsById;
    for (qsizetype row = 0; row < telemetry.size(); ++row) {
        const QJsonObject definition = telemetry.at(row).toObject();
        const QString id = definition.value(QStringLiteral("id")).toString().trimmed();
        if (!id.isEmpty()) ++idCounts[id];
        if (!definition.value(QStringLiteral("conversion")).toObject()
                 .value(QStringLiteral("formula")).toObject().isEmpty()) {
            QJsonObject indexed = definition;
            indexed.insert(QStringLiteral("draftRowIndex"), static_cast<int>(row));
            formulaDefinitionsById[id].append(indexed);
        }
    }
    QHash<QString, QJsonObject> importedBySourceRow;
    QHash<QString, QJsonObject> importedByUniqueId;
    const auto issueKey = [](const QString& code, const QJsonValue& first,
                             const QJsonValue& second) {
        return code + QChar(0x1f) + QString::fromLatin1(
            QJsonDocument(QJsonArray{first, second}).toJson(QJsonDocument::Compact));
    };
    const auto idIssueKey = [](const QString& code, const QString& id) {
        return code + QChar(0x1f) + id;
    };
    for (const QJsonValue& value : issues_) {
        const QJsonObject previous = value.toObject();
        const QString code = previous.value(QStringLiteral("code")).toString();
        const QJsonValue table = previous.value(QStringLiteral("table_index"));
        const QJsonValue row = previous.value(QStringLiteral("row_index"));
        if (table.isDouble() && row.isDouble() && table.toInt(-1) >= 0 && row.toInt(-1) >= 0) {
            const QString key = issueKey(code, table, row);
            if (!importedBySourceRow.contains(key)) importedBySourceRow.insert(key, previous);
        }
        const QString id = previous.value(QStringLiteral("telemetry_id")).toString();
        if (!id.isEmpty() && idCounts.value(id) == 1) {
            const QString key = idIssueKey(code, id);
            if (!importedByUniqueId.contains(key)) importedByUniqueId.insert(key, previous);
        }
    }
    QHash<QString, QString> packetNames;
    for (const QJsonValue& value : protocol_.value(QStringLiteral("telemetryModel"))
             .toObject().value(QStringLiteral("packets")).toArray()) {
        const QJsonObject packet = value.toObject();
        const QString packetId = packet.value(QStringLiteral("id")).toString();
        if (!packetId.isEmpty() && !packetNames.contains(packetId))
            packetNames.insert(packetId, packet.value(QStringLiteral("name")).toString());
    }
    auto addIssue = [this, &rebuilt, &idCounts, &importedBySourceRow, &importedByUniqueId,
                     &issueKey, &idIssueKey, &packetNames](const QString& severity, const QString& code,
                               const QJsonObject& definition, const QString& field,
                               const QString& message) {
        const QString id = definition.value(QStringLiteral("id")).toString();
        const int draftRow = definition.value(QStringLiteral("draftRowIndex")).toInt(-1);
        const int table = definition.value(QStringLiteral("sourceTableIndex")).toInt(-1);
        const int sourceRow = definition.value(QStringLiteral("sourceRowIndex")).toInt(-1);
        QString stableDefinitionId;
        if (table >= 0 && sourceRow >= 0)
            stableDefinitionId = QStringLiteral("%1:%2:%3").arg(sourceDocument_).arg(table).arg(sourceRow);
        else if (draftRow >= 0)
            stableDefinitionId = QStringLiteral("%1:draft:%2").arg(draftId_).arg(draftRow);
        QString packetId = definition.value(QStringLiteral("packetId")).toString();
        if (packetId.isEmpty()) {
            const QJsonArray bindings = definition.value(QStringLiteral("packetBindings")).toArray();
            if (!bindings.isEmpty()) packetId = bindings.first().toObject().value(QStringLiteral("packetId")).toString();
        }
        const QString packetName = packetNames.value(packetId);
        QJsonObject diagnostic{
            {QStringLiteral("severity"), severity}, {QStringLiteral("code"), code},
            {QStringLiteral("table_index"), definition.value(QStringLiteral("sourceTableIndex"))},
            {QStringLiteral("row_index"), definition.value(QStringLiteral("sourceRowIndex"))},
            {QStringLiteral("telemetry_id"), definition.value(QStringLiteral("id"))},
            {QStringLiteral("telemetryId"), definition.value(QStringLiteral("id"))},
            {QStringLiteral("telemetryName"), definition.value(QStringLiteral("name"))},
            {QStringLiteral("name"), definition.value(QStringLiteral("name"))},
            {QStringLiteral("draftRowIndex"), definition.value(QStringLiteral("draftRowIndex"))},
            {QStringLiteral("draftId"), draftId_},
            {QStringLiteral("stableDefinitionId"), stableDefinitionId},
            {QStringLiteral("packetId"), packetId},
            {QStringLiteral("packetName"), packetName},
            {QStringLiteral("source_document"), sourceDocument_},
            {QStringLiteral("field"), field}, {QStringLiteral("message"), message}};
        const QString protocolSetSourceId = document_.value(QStringLiteral("protocolSetSourceId")).toString();
        if (!protocolSetSourceId.isEmpty()) diagnostic.insert(QStringLiteral("sourceId"), protocolSetSourceId);
        QJsonObject previous;
        const QJsonValue diagnosticTable = diagnostic.value(QStringLiteral("table_index"));
        const QJsonValue row = diagnostic.value(QStringLiteral("row_index"));
        if (diagnosticTable.isDouble() && row.isDouble() && diagnosticTable.toInt(-1) >= 0 && row.toInt(-1) >= 0)
            previous = importedBySourceRow.value(issueKey(code, table, row));
        const QString diagnosticId = definition.value(QStringLiteral("id")).toString();
        if (previous.isEmpty() && !diagnosticId.isEmpty() && idCounts.value(diagnosticId) == 1)
            previous = importedByUniqueId.value(idIssueKey(code, diagnosticId));
        if (!previous.isEmpty()) {
            for (const QString& key : {QStringLiteral("line"), QStringLiteral("column"),
                    QStringLiteral("node"), QStringLiteral("attribute"), QStringLiteral("suggestion")})
                if (previous.contains(key)) diagnostic.insert(key, previous.value(key));
        }
        rebuilt.append(diagnostic);
    };
    auto addIssueContext = [&rebuilt](const QString& code, const QJsonObject& definition,
                                      const QJsonObject& context) {
        const int table = definition.value(QStringLiteral("sourceTableIndex")).toInt(-1);
        const int row = definition.value(QStringLiteral("sourceRowIndex")).toInt(-1);
        if (rebuilt.isEmpty()) return;
        const qsizetype index = rebuilt.size() - 1;
        QJsonObject issue = rebuilt.at(index).toObject();
        if (issue.value(QStringLiteral("code")).toString() != code) return;
        if (table >= 0 && row >= 0
            && (issue.value(QStringLiteral("table_index")).toInt(-1) != table
                || issue.value(QStringLiteral("row_index")).toInt(-1) != row)) return;
        for (auto it = context.constBegin(); it != context.constEnd(); ++it)
            issue.insert(it.key(), it.value());
        rebuilt.replace(index, issue);
    };
    int scalarCount = 0, arrayCount = 0, bitfieldCount = 0, enumCount = 0, plannedCount = 0;
    int skippedConversionCount = 0;
    QSet<QString> subsystems;
    QHash<QString, QVector<QPair<int, int>>> bitRanges;
    QHash<QString, PhysicalBitOverlapIndex> physicalBitRanges;
    const QHash<QString, qint64> payloadLengths = knownPacketPayloadLengths(protocol_);
    for (qsizetype definitionRow = 0; definitionRow < telemetry.size(); ++definitionRow) {
        QJsonObject definition = telemetry.at(definitionRow).toObject();
        definition.insert(QStringLiteral("draftRowIndex"), static_cast<int>(definitionRow));
        const QString id = definition.value(QStringLiteral("id")).toString().trimmed();
        const QString type = definition.value(QStringLiteral("dataType")).toString();
        if (definition.value(QStringLiteral("availability")).toString()
                == QStringLiteral("conversion_unresolved")) {
            const auto code = definition.value(QStringLiteral("sourceFunction")).toString();
            const bool enabled = definition.value(QStringLiteral("enabled")).toBool(true);
            addIssue(enabled ? QStringLiteral("error") : QStringLiteral("warning"),
                QStringLiteral("CONVERSION_FUNCTION_UNRESOLVED"), definition, QStringLiteral("conversion"),
                enabled ? QStringLiteral("遥测 %1 的 %2（无法解析），请修正公式后再启用。").arg(id, code)
                        : QStringLiteral("遥测 %1 的 %2（无法解析），已保留原始公式和系数，未启用此遥测。").arg(id, code));
            addIssueContext(QStringLiteral("CONVERSION_FUNCTION_UNRESOLVED"), definition,
                QJsonObject{{QStringLiteral("functionCode"), code},
                    {QStringLiteral("originalValue"), definition.value(QStringLiteral("sourceCoefficient"))}});
        }
        const bool unsupportedConversion = definition.value(QStringLiteral("availability"))
            .toString() == QStringLiteral("conversion_unsupported");
        if (unsupportedConversion) {
            ++skippedConversionCount;
            const QJsonObject skipped = definition.value(
                QStringLiteral("unsupportedConversion")).toObject();
            const QString functionCode = skipped.value(QStringLiteral("code")).toString();
            const QString functionName = skipped.value(QStringLiteral("name")).toString();
            const QJsonObject parameters = skipped.value(QStringLiteral("parameters")).toObject();
            const QString parameterText = QString::fromUtf8(
                QJsonDocument(parameters).toJson(QJsonDocument::Compact));
            addIssue(QStringLiteral("error"), QStringLiteral("CONVERSION_FUNCTION_SKIPPED"),
                definition, QStringLiteral("conversion"),
                QStringLiteral("遥测 %1 的换算函数 %2（%3）暂不支持；参数 %4。修正换算后才能保存正式协议。")
                    .arg(id, functionName, functionCode, parameterText));
            const int sourceTable = definition.value(QStringLiteral("sourceTableIndex")).toInt(-1);
            const int sourceRow = definition.value(QStringLiteral("sourceRowIndex")).toInt(-1);
            const QString stableId = sourceTable >= 0 && sourceRow >= 0
                ? QStringLiteral("%1:%2:%3").arg(sourceDocument_).arg(sourceTable).arg(sourceRow)
                : QStringLiteral("%1:%2").arg(sourceDocument_, id);
            addIssueContext(QStringLiteral("CONVERSION_FUNCTION_SKIPPED"), definition,
                QJsonObject{{QStringLiteral("name"), definition.value(QStringLiteral("name"))},
                    {QStringLiteral("telemetryName"), definition.value(QStringLiteral("name"))},
                    {QStringLiteral("functionCode"), functionCode},
                    {QStringLiteral("functionName"), functionName},
                    {QStringLiteral("parameters"), parameters},
                    {QStringLiteral("originalValue"), skipped.value(QStringLiteral("rawCoefficient"))},
                    {QStringLiteral("suggestion"), QStringLiteral("原换算函数代码及参数已保留。请选择受支持的换算方式，或输入经过校验的等价公式。")},
                    {QStringLiteral("stableDefinitionId"), stableId},
                    {QStringLiteral("draft_id"), draftId_}});
        }
        if (id.isEmpty()) addIssue(QStringLiteral("error"), QStringLiteral("TELEMETRY_ID_EMPTY"),
            definition, QStringLiteral("id"), QStringLiteral("遥测 ID 为空。"));
        else if (idCounts.value(id) > 1) addIssue(QStringLiteral("error"),
            definition.value(QStringLiteral("isDerived")).toBool(false)
                ? QStringLiteral("DERIVED_TELEMETRY_ID_DUPLICATE")
                : QStringLiteral("DUPLICATE_TELEMETRY_ID"),
            definition, QStringLiteral("id"),
            QStringLiteral("遥测 ID %1 重复。").arg(id));
        if (definition.value(QStringLiteral("name")).toString().trimmed().isEmpty())
            addIssue(QStringLiteral("error"), QStringLiteral("TELEMETRY_NAME_EMPTY"),
                     definition, QStringLiteral("name"), QStringLiteral("遥测名称为空。"));
        const bool derived = definition.value(QStringLiteral("isDerived")).toBool(false);
        if (!derived && definition.value(QStringLiteral("streamPosition")).toInt(-1) < 0)
            addIssue(QStringLiteral("error"), QStringLiteral("STREAM_POSITION_INVALID"),
                     definition, QStringLiteral("streamPosition"), QStringLiteral("遥测位置非法。"));
        const int length = definition.value(QStringLiteral("declaredLength")).toInt(-1);
        if (!derived && length <= 0) addIssue(QStringLiteral("error"),
            QStringLiteral("DECLARED_LENGTH_INVALID"), definition,
            QStringLiteral("declaredLength"), QStringLiteral("遥测长度非法。"));
        if (type.isEmpty() || type == QStringLiteral("Unknown"))
            addIssue(QStringLiteral("error"), QStringLiteral("UNSUPPORTED_PROTOCOL_TYPE"),
                     definition, QStringLiteral("dataType"), QStringLiteral("数据类型尚未确认。"));
        const bool arrayType = type.endsWith(QStringLiteral("Array"));
        if (!arrayType && (type == QStringLiteral("Float32")
                           || type == QStringLiteral("Float64"))
            && (definition.value(QStringLiteral("bitWidth")).toInt(0) > 0 || length > 0)) {
            const int expectedBits = type == QStringLiteral("Float32") ? 32 : 64;
            const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(0);
            const int actualBits = bitWidth > 0 ? bitWidth : length * 8;
            const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(7);
            const QString paddingMode = definition.value(
                QStringLiteral("rawFloatPaddingMode")).toString();
            const bool paddedFloat32 = type == QStringLiteral("Float32")
                && definition.value(QStringLiteral("elementCount")).toInt(1) == 1
                && Float32Padding::matches(paddingMode, length, bitWidth, streamBit);
            const bool invalidPaddingMode = !paddingMode.isEmpty() && !paddedFloat32;
            if (!paddedFloat32
                && (actualBits != expectedBits || streamBit != 7 || invalidPaddingMode))
                addIssue(QStringLiteral("error"), QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH"),
                         definition, QStringLiteral("bitWidth"),
                         QStringLiteral("遥测 %1 的浮点原始位宽必须为 %2 bit 并从 D7 对齐，或配置有效的短 Float32；当前为 %3 bit、D%4。")
                             .arg(id, QString::number(expectedBits), QString::number(actualBits),
                                  QString::number(streamBit)));
        }
        if (arrayType) {
            ++arrayCount;
            if (definition.value(QStringLiteral("elementCount")).toInt()
                * definition.value(QStringLiteral("elementLength")).toInt() != length)
                addIssue(QStringLiteral("error"), QStringLiteral("ARRAY_LENGTH_CONFLICT"),
                         definition, QStringLiteral("declaredLength"),
                         QStringLiteral("数组总长度与元素数量不一致。"));
        } else if (definition.value(QStringLiteral("isDerivedBitField")).toBool(false)) {
            const QString bitNumbering = definition.value(
                QStringLiteral("bitNumbering")).toString();
            const QString endianness = definition.value(QStringLiteral("endianness")).toString();
            const bool logical = true;
            const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(-1);
            if (logical && (bitNumbering.isEmpty()
                            || bitNumbering == QStringLiteral("Unspecified"))) {
                addIssue(QStringLiteral("warning"), QStringLiteral("BIT_NUMBERING_MISSING"),
                    definition, QStringLiteral("bitNumbering"),
                    QStringLiteral("位域拆分未指定 LSB0/MSB0；运行时将默认按 LSB0 处理。"));
            } else if (logical && bitNumbering != QStringLiteral("LSB0")
                       && bitNumbering != QStringLiteral("MSB0")) {
                addIssue(QStringLiteral("error"), QStringLiteral("BIT_NUMBERING_INVALID"),
                    definition, QStringLiteral("bitNumbering"),
                    QStringLiteral("位序必须是 LSB0 或 MSB0。"));
            }
            if (logical && endianness.isEmpty()) {
                addIssue(QStringLiteral("warning"), QStringLiteral("ENDIANNESS_MISSING"),
                    definition, QStringLiteral("endianness"),
                    QStringLiteral("位域拆分缺少 BigEndian/LittleEndian 定义。"));
            } else if (logical && endianness != QStringLiteral("BigEndian")
                       && endianness != QStringLiteral("LittleEndian")) {
                addIssue(QStringLiteral("error"), QStringLiteral("ENDIANNESS_INVALID"),
                    definition, QStringLiteral("endianness"),
                    QStringLiteral("字节序必须是 BigEndian 或 LittleEndian。"));
            }
            if (logical) {
                const QString sourceId = definition.value(
                    QStringLiteral("sourceFieldId")).toString().trimmed();
                const int bitLsb = definition.value(QStringLiteral("bitLsb")).toInt(-1);
                const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(-1);
                if (sourceId.isEmpty()) {
                    addIssue(QStringLiteral("error"), QStringLiteral("BITFIELD_SOURCE_MISSING"),
                        definition, QStringLiteral("sourceFieldId"),
                        QStringLiteral("拆分逻辑遥测必须保留父字段 ID。"));
                }
                if (bitLsb < 0 || bitWidth <= 0 || length <= 0
                    || bitLsb + bitWidth > length * 8) {
                    addIssue(QStringLiteral("warning"), QStringLiteral("BITFIELD_RANGE_INVALID"),
                        definition, QStringLiteral("bitLsb/bitWidth"),
                        QStringLiteral("逻辑子字段位范围超出当前长度；请确认源字段实际位宽。"));
                } else if (!sourceId.isEmpty()) {
                    const QPair<int, int> current{bitLsb, bitLsb + bitWidth};
                    auto& ranges = bitRanges[sourceId];
                    const bool overlaps = std::any_of(ranges.cbegin(), ranges.cend(),
                        [&](const QPair<int, int>& range) {
                            return current.first < range.second
                                && range.first < current.second;
                        });
                    if (overlaps) {
                        addIssue(QStringLiteral("warning"), QStringLiteral("BITFIELD_OVERLAP"),
                            definition, QStringLiteral("bitLsb/bitWidth"),
                            QStringLiteral("同一父字段的逻辑子字段发生重叠；允许作为不同解释方式保留。"));
                    }
                    ranges.append(current);
                }
                const QJsonObject mapping = definition.value(
                    QStringLiteral("enumMapping")).toObject();
                if (mapping.isEmpty()) {
                    addIssue(QStringLiteral("warning"), QStringLiteral("BIT_MAPPING_MISSING"),
                        definition, QStringLiteral("enumMapping"),
                        QStringLiteral("逻辑子字段缺少值映射。"));
                } else if (bitWidth > 1 && mapping.size() == 2
                           && mapping.contains(QStringLiteral("0"))
                           && mapping.contains(QStringLiteral("1"))) {
                    addIssue(QStringLiteral("warning"),
                        QStringLiteral("BITFIELD_MAPPING_INCOMPLETE"), definition,
                        QStringLiteral("enumMapping"),
                        QStringLiteral("多位逻辑子字段只定义了 0/1，2 及以上取值未定义。"));
                }
            }
        } else {
            ++scalarCount;
        }

        const bool derivedBitField = definition.value(
            QStringLiteral("isDerivedBitField")).toBool(false);
        const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(0);
        const QJsonArray exactPositions = definition.value(QStringLiteral("positions")).toArray();
        const bool physicalBitLayout = hasPhysicalBitLayout(definition);
        bool physicalLayoutValid = true;
        if (!derivedBitField && definition.contains(QStringLiteral("bitWidth"))
            && bitWidth < 0) {
            physicalLayoutValid = false;
            addIssue(QStringLiteral("error"), QStringLiteral("PHYSICAL_LAYOUT_INVALID"),
                definition, QStringLiteral("bitWidth"),
                QStringLiteral("物理位长度不能为负数。"));
        }
        if (!derivedBitField && definition.contains(QStringLiteral("streamBit"))) {
            const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(-1);
            if (streamBit < 0 || streamBit > 7) {
                physicalLayoutValid = false;
                addIssue(QStringLiteral("error"), QStringLiteral("STREAM_BIT_INVALID"),
                    definition, QStringLiteral("streamBit"),
                    QStringLiteral("起始位必须在 D0 到 D7 之间。"));
            }
        }
        if (!derivedBitField && length > 0
            && definition.value(QStringLiteral("streamPosition")).toInteger(-1) >= 0) {
            const qint64 streamPosition = definition.value(
                QStringLiteral("streamPosition")).toInteger(-1);
            for (const QString& context : physicalContexts(definition, sourceDocument_)) {
                const auto payloadLength = payloadLengths.constFind(context);
                if (payloadLength == payloadLengths.cend()
                    || streamPosition + length <= payloadLength.value()) continue;
                physicalLayoutValid = false;
                addIssue(QStringLiteral("error"), QStringLiteral("PHYSICAL_LAYOUT_RANGE_INVALID"),
                    definition, QStringLiteral("declaredLength"),
                    QStringLiteral("遥测 %1 的物理范围超出已知报文 payload 长度 %2 byte。")
                        .arg(id).arg(payloadLength.value()));
                break;
            }
        }
        if (!arrayType && physicalBitLayout) {
            ++bitfieldCount;
            if (!derivedBitField) {
                const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(-1);
                const QString endianness = definition.value(QStringLiteral("endianness")).toString();
                const QString bitNumbering = definition.value(QStringLiteral("bitNumbering")).toString();
                const int integerWidth = integerStorageWidth(type);
                if (bitWidth <= 0 || bitWidth > 64) {
                    physicalLayoutValid = false;
                    addIssue(QStringLiteral("error"), QStringLiteral("PHYSICAL_LAYOUT_INVALID"),
                        definition, QStringLiteral("bitWidth"),
                        QStringLiteral("物理位长度必须在 1 到 64 bit 之间。"));
                }
                if (bitWidth > 0 && bitWidth <= 64 && streamBit >= 0 && streamBit <= 7) {
                    const int requiredBytes = qMax(1, (bitWidth + 14 - streamBit) / 8);
                    if (requiredBytes > length) {
                        physicalLayoutValid = false;
                        addIssue(QStringLiteral("error"), QStringLiteral("PHYSICAL_LAYOUT_RANGE_INVALID"),
                            definition, QStringLiteral("declaredLength"),
                            QStringLiteral("起始位与位长度需要至少 %1 个字节，当前长度为 %2。")
                                .arg(requiredBytes).arg(length));
                    }
                }
                if (integerWidth > 0 && bitWidth > integerWidth) {
                    physicalLayoutValid = false;
                    addIssue(QStringLiteral("error"), QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH"),
                        definition, QStringLiteral("dataType"),
                        QStringLiteral("%1 无法容纳 %2 bit 的物理数据。")
                            .arg(type).arg(bitWidth));
                } else if (type == QStringLiteral("Boolean") && bitWidth > 1) {
                    physicalLayoutValid = false;
                    addIssue(QStringLiteral("error"), QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH"),
                        definition, QStringLiteral("dataType"),
                        QStringLiteral("Boolean 物理长度只能为 1 bit。"));
                }
                if (!endianness.isEmpty() && endianness != QStringLiteral("BigEndian")
                    && endianness != QStringLiteral("LittleEndian")) {
                    physicalLayoutValid = false;
                    addIssue(QStringLiteral("error"), QStringLiteral("ENDIANNESS_INVALID"),
                        definition, QStringLiteral("endianness"),
                        QStringLiteral("字节序必须是 BigEndian 或 LittleEndian。"));
                }
                if (!bitNumbering.isEmpty() && bitNumbering != QStringLiteral("Unspecified")
                    && bitNumbering != QStringLiteral("LSB0")
                    && bitNumbering != QStringLiteral("MSB0")) {
                    physicalLayoutValid = false;
                    addIssue(QStringLiteral("error"), QStringLiteral("BIT_NUMBERING_INVALID"),
                        definition, QStringLiteral("bitNumbering"),
                        QStringLiteral("位序必须是 LSB0 或 MSB0。"));
                }
                if (!exactPositions.isEmpty()
                    && !typedPositionsMatchLayout(exactPositions, definition)) {
                    physicalLayoutValid = false;
                    addIssue(QStringLiteral("error"), QStringLiteral("PHYSICAL_POSITIONS_INVALID"),
                        definition, QStringLiteral("positions"),
                        QStringLiteral("精确 positions 必须与起始位置、物理长度和位宽一致。"));
                }
            }

        }
        if (!derivedBitField && physicalLayoutValid) {
            bool positionsValid = false;
            const auto occupiedIntervals = physicalIntervals(definition, &positionsValid);
            if (positionsValid && !occupiedIntervals.isEmpty()) {
                std::optional<PhysicalBitOverlapIndex::Conflict> conflict;
                const QStringList contexts = physicalContexts(definition, sourceDocument_);
                for (const QString& context : contexts) {
                    auto& ranges = physicalBitRanges[context];
                    for (const auto& interval : occupiedIntervals) {
                        const auto overlap = ranges.add(interval.first, interval.second, id,
                                                        static_cast<int>(definitionRow));
                        if (!conflict && overlap) conflict = overlap;
                    }
                }
                if (conflict)
                    addIssue(QStringLiteral("warning"), QStringLiteral("PHYSICAL_POSITION_OVERLAP"),
                        definition, QStringLiteral("positions"),
                        QStringLiteral("遥测 %1 与 %2 在%3占用了相同物理位；若为有意复用可保留。")
                            .arg(id, conflict->telemetryId,
                                 PhysicalBitOverlapIndex::positionText(conflict->firstBit,
                                                                       conflict->endBit)));
            }
        }
        const QJsonObject enumMapping = definition.value(
            QStringLiteral("enumMapping")).toObject();
        const QString semanticType = definition.value(QStringLiteral("semanticType")).toString();
        if (!enumMapping.isEmpty() || semanticType == QStringLiteral("Enum")) {
            ++enumCount;
            if (semanticType == QStringLiteral("Enum") && enumMapping.isEmpty())
                addIssue(QStringLiteral("warning"), QStringLiteral("ENUM_MAPPING_INCOMPLETE"),
                         definition, QStringLiteral("enumMapping"),
                         QStringLiteral("枚举遥测缺少对查值定义。"));
        }
        const QJsonObject conversion = definition.value(QStringLiteral("conversion")).toObject();
        const QJsonObject formula = conversion.value(QStringLiteral("formula")).toObject();
        if (!formula.isEmpty()) {
            if (!enumMapping.isEmpty())
                addIssue(QStringLiteral("warning"),
                         QStringLiteral("FORMULA_MAPPING_AMBIGUOUS"), definition,
                         QStringLiteral("enumMapping"),
                         QStringLiteral("当前遥测同时配置了对查值和公式，请确认显示语义。"));
            const QString outputUnit = formula.value(QStringLiteral("outputUnit")).toString();
            const QString unit = definition.value(QStringLiteral("unit")).toString();
            if (!outputUnit.isEmpty() && !unit.isEmpty() && outputUnit != unit)
                addIssue(QStringLiteral("warning"), QStringLiteral("FORMULA_UNIT_WARNING"),
                    definition, QStringLiteral("formula.outputUnit"),
                    QStringLiteral("公式输出单位 %1 与遥测单位 %2 不一致。")
                        .arg(outputUnit, unit));
        }
        if (conversion.contains(QStringLiteral("scale"))
            && conversion.value(QStringLiteral("scale")).isNull())
            addIssue(QStringLiteral("warning"), QStringLiteral("SCALE_MISSING"),
                     definition, QStringLiteral("conversion.scale"),
                     QStringLiteral("当量为空，保留 null。"));
        const QString subsystem = definition.value(QStringLiteral("subsystem")).toString();
        subsystems.insert(subsystem);
        if (subsystem.isEmpty() || subsystem == QStringLiteral("未分类"))
            addIssue(QStringLiteral("warning"), QStringLiteral("SUBSYSTEM_MISSING"),
                     definition, QStringLiteral("subsystem"), QStringLiteral("所属章节为空。"));
        if (definition.value(QStringLiteral("availability")).toString() == QStringLiteral("planned")) {
            ++plannedCount;
            addIssue(QStringLiteral("warning"), QStringLiteral("PLANNED_TELEMETRY"),
                     definition, QStringLiteral("availability"),
                     QStringLiteral("计划遥测默认禁用。"));
        }
    }
    bool hasErrors = false;
    for (const QJsonValue& value : rebuilt)
        hasErrors = hasErrors || value.toObject().value(QStringLiteral("severity"))
            == QStringLiteral("error");
    if (!hasErrors) {
        QTemporaryFile temporary;
        if (temporary.open()) {
            const QByteArray content = QJsonDocument(protocol_).toJson();
            if (temporary.write(content) == content.size() && temporary.flush()) {
                temporary.close();
                QVector<TelemetryDefinition> definitions;
                QString parseError;
                if (ProtocolJsonCodec::loadFromFile(temporary.fileName(), &definitions, &parseError)) {
                    FormulaEngine engine;
                    QStringList formulaErrors;
                    engine.configure(definitions, &formulaErrors);
                    for (const QString& formulaError : formulaErrors) {
                        QString code = QStringLiteral("FORMULA_VALIDATION_ERROR");
                        for (const QString& candidate : regeneratedCodes) {
                            if (candidate.startsWith(QStringLiteral("FORMULA_"))
                                || candidate == QStringLiteral("DERIVED_DEPENDENCY_MISSING")) {
                                if (formulaError.contains(candidate)) { code = candidate; break; }
                            }
                        }
                        const QString id = formulaError.section(QLatin1Char(':'), 0, 0);
                        const QVector<QJsonObject> matches = formulaDefinitionsById.value(id);
                        if (matches.isEmpty()) {
                            addIssue(QStringLiteral("error"), code,
                                QJsonObject{{QStringLiteral("id"), id}},
                                QStringLiteral("formula"), formulaError);
                        } else if (matches.size() == 1) {
                            addIssue(QStringLiteral("error"), code, matches.first(),
                                QStringLiteral("formula"), formulaError);
                        } else {
                            addIssue(QStringLiteral("error"), code,
                                QJsonObject{{QStringLiteral("id"), id}},
                                QStringLiteral("formula"), formulaError + QStringLiteral(
                                    "（多个遥测共用此 ID，公式错误无法唯一定位。请先修正重复 ID，再检查对应公式。）"));
                        }
                    }
                }
            }
        }
    }
    issues_ = rebuilt;
    int errors = 0, warnings = 0;
    for (const QJsonValue& value : issues_) {
        if (value.toObject().value(QStringLiteral("severity")).toString() == QStringLiteral("error"))
            ++errors;
        else ++warnings;
    }
    statistics_.insert(QStringLiteral("telemetry_count"), telemetry.size());
    statistics_.insert(QStringLiteral("imported_count"), telemetry.size() - skippedConversionCount);
    statistics_.insert(QStringLiteral("skipped_count"), skippedConversionCount);
    statistics_.insert(QStringLiteral("subsystem_count"), subsystems.size());
    statistics_.insert(QStringLiteral("scalar_count"), scalarCount);
    statistics_.insert(QStringLiteral("array_count"), arrayCount);
    statistics_.insert(QStringLiteral("bitfield_count"), bitfieldCount);
    statistics_.insert(QStringLiteral("enum_count"), enumCount);
    statistics_.insert(QStringLiteral("planned_count"), plannedCount);
    statistics_.insert(QStringLiteral("error_count"), errors);
    statistics_.insert(QStringLiteral("warning_count"), warnings);
    document_.insert(QStringLiteral("issues"), issues_);
    document_.insert(QStringLiteral("statistics"), statistics_);
}
