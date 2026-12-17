#include "core/CommandDecoder.h"

#include <QCryptographicHash>
#include <QtEndian>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>

namespace vtc {
namespace {

constexpr long double kJsonExactInteger = 9007199254740991.0L;

QString sha256(const QByteArray &bytes) {
    return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

int fieldWidth(const FieldDefinition &field) {
    QString type = resolvedOutputDataType(field).trimmed().toLower();
    if (type.endsWith(QStringLiteral("inv"))) type.chop(3);
    if (type == QStringLiteral("值") && field.inputMode == QStringLiteral("fixed"))
        return CommandEncoder::parseHex(field.fixedValue.toString()).size();
    if (resolvedInputDataType(field) == QStringLiteral("指令组合")) {
        int width = -1;
        for (const auto &option : field.inputOptions) {
            const int size = CommandEncoder::parseHex(option.toObject().value("value").toString()).size();
            if (width >= 0 && width != size) return -1;
            width = size;
        }
        return width;
    }
    if (type == QStringLiteral("uint08") || type == QStringLiteral("sint08")) return 1;
    if (type == QStringLiteral("uint24") || type == QStringLiteral("sint24") || type == QStringLiteral("uint24inv") || type == QStringLiteral("sint24inv")) return 3;
    if (type == QStringLiteral("uint48") || type == QStringLiteral("sint48") || type == QStringLiteral("uint48inv") || type == QStringLiteral("sint48inv")) return 6;
    if (type == QStringLiteral("uint16") || type == QStringLiteral("sint16")) return 2;
    if (type == QStringLiteral("uint32") || type == QStringLiteral("sint32")
        || type == QStringLiteral("float32")) return 4;
    if (type == QStringLiteral("uint64") || type == QStringLiteral("sint64")
        || type == QStringLiteral("float64")) return 8;
    return type == QStringLiteral("值") ? -1 : 0;
}

quint64 unsignedValue(QByteArray bytes, bool little) {
    if (little) std::reverse(bytes.begin(), bytes.end());
    quint64 value = 0;
    for (const char byte : bytes) value = (value << 8) | quint8(byte);
    return value;
}

QJsonValue integerJson(long double value, bool unsignedType) {
    if (std::fabs(value) <= kJsonExactInteger && std::floor(value) == value)
        return QJsonValue(static_cast<double>(value));
    if (unsignedType) return QString::number(static_cast<quint64>(value));
    return QString::number(static_cast<qint64>(value));
}

bool optionNumber(const QJsonValue &value, long double *number) {
    if (value.isDouble()) {
        *number = value.toDouble();
        return std::isfinite(value.toDouble());
    }
    QString text = value.toString().trimmed();
    if (text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) {
        bool ok = false;
        const quint64 parsed = text.mid(2).toULongLong(&ok, 16);
        if (ok) *number = parsed;
        return ok;
    }
    bool ok = false;
    const double parsed = text.toDouble(&ok);
    if (ok && std::isfinite(parsed)) *number = parsed;
    return ok && std::isfinite(parsed);
}

bool unsignedInteger(const QJsonValue &value, quint64 *number) {
    if (!number) return false;
    bool ok = false;
    if (value.isDouble()) {
        const double candidate = value.toDouble();
        if (!std::isfinite(candidate) || candidate < 0
            || std::floor(candidate) != candidate) return false;
        *number = static_cast<quint64>(candidate);
        return true;
    }
    QString text = value.toString().trimmed();
    const int base = text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive) ? 16 : 10;
    if (base == 16) text.remove(0, 2);
    *number = text.toULongLong(&ok, base);
    return ok;
}

QString fixedHex(quint64 value, int byteLength) {
    return QStringLiteral("0x%1").arg(
        QString::number(value, 16).rightJustified(qMax(1, byteLength * 2), QLatin1Char('0')).toUpper());
}

QString jsonText(const QJsonValue &value) {
    if (value.isString()) return value.toString();
    if (value.isBool()) return value.toBool() ? QStringLiteral("true") : QStringLiteral("false");
    if (value.isDouble()) return QString::number(value.toDouble(), 'g', 17);
    if (value.isNull() || value.isUndefined()) return {};
    if (value.isArray()) return QString::fromUtf8(QJsonDocument(value.toArray()).toJson(QJsonDocument::Compact));
    return QString::fromUtf8(QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact));
}

bool provenanceContentMatches(const QJsonObject &provenance, const QString &actualSha);

bool reliableProvenance(const CommandDefinition &command, const QByteArray &bytes,
                        const QJsonObject &provenance) {
    const QString commandId = provenance.value(QStringLiteral("command_id")).toString(
        provenance.value(QStringLiteral("source_protocol_id")).toString(
            provenance.value(QStringLiteral("logical_command_id")).toString())).trimmed();
    const QString definitionSha = provenance.value(
        QStringLiteral("command_definition_sha256")).toString().trimmed();
    return commandId.compare(command.commandId, Qt::CaseInsensitive) == 0
        && definitionSha.size() == 64
        && commandDefinitionSha256(command).compare(definitionSha, Qt::CaseInsensitive) == 0
        && provenanceContentMatches(provenance, sha256(bytes));
}

QJsonValue decodeMemoryScalar(const QByteArray &bytes, const QString &dataType,
                              const QString &byteOrder, bool *ok) {
    if (ok) *ok = false;
    if (!QList<int>{1, 2, 4, 8}.contains(bytes.size())) return {};
    QByteArray native = bytes;
#if Q_BYTE_ORDER == Q_BIG_ENDIAN
    if (byteOrder.compare(QStringLiteral("little"), Qt::CaseInsensitive) == 0)
        std::reverse(native.begin(), native.end());
#else
    if (byteOrder.compare(QStringLiteral("big"), Qt::CaseInsensitive) == 0)
        std::reverse(native.begin(), native.end());
#endif
    const QString normalized = dataType.toLower();
    if (normalized.contains(QStringLiteral("float"))
        || normalized.contains(QStringLiteral("double"))) {
        double result = 0;
        if (native.size() == 4) {
            float value = 0;
            std::memcpy(&value, native.constData(), sizeof(value));
            result = value;
        } else if (native.size() == 8) {
            std::memcpy(&result, native.constData(), sizeof(result));
        } else return {};
        if (!std::isfinite(result)) return {};
        if (ok) *ok = true;
        return result;
    }
    quint64 raw = 0;
    std::memcpy(&raw, native.constData(), size_t(native.size()));
    const bool signedType = (normalized.contains(QStringLiteral("int"))
                             && !normalized.contains(QStringLiteral("uint")))
        || normalized.contains(QStringLiteral("signed"));
    if (ok) *ok = true;
    if (!signedType) return integerJson(raw, true);
    const int bits = native.size() * 8;
    qint64 signedValue = static_cast<qint64>(raw);
    if (bits < 64 && (raw & (quint64(1) << (bits - 1))))
        signedValue = static_cast<qint64>(raw | (~quint64(0) << bits));
    return integerJson(signedValue, false);
}

QStringList lookupLabels(const FieldDefinition &field, const QJsonValue &businessValue) {
    if (resolvedInputDataType(field) == QStringLiteral("指令组合")) {
        QStringList labels;
        const auto bytes = CommandEncoder::parseHex(businessValue.toString());
        for (const auto &option : field.inputOptions) {
            const auto entry = option.toObject();
            if (CommandEncoder::parseHex(entry.value("value").toString()) == bytes)
                labels.append(entry.value("label").toString());
        }
        return labels;
    }
    long double wanted = 0;
    if (!optionNumber(businessValue, &wanted)) return {};
    QStringList labels;
    for (const auto &option : resolvedInputOptions(field)) {
        QJsonValue candidate;
        QString label;
        if (option.isObject()) {
            const auto object = option.toObject();
            candidate = object.value(QStringLiteral("value"));
            if (candidate.isUndefined()) candidate = object.value(QStringLiteral("output_value"));
            label = object.value(QStringLiteral("label")).toString(
                object.value(QStringLiteral("name")).toString());
        } else if (option.isString()) {
            const QString text = option.toString();
            for (const auto &separator : {QStringLiteral("//"), QStringLiteral("="),
                                          QStringLiteral(":"), QStringLiteral("：")}) {
                const int index = text.indexOf(separator);
                if (index < 0) continue;
                const QString left = text.left(index).trimmed();
                const QString right = text.mid(index + separator.size()).trimmed();
                long double parsed = 0;
                if (optionNumber(left, &parsed)) {
                    candidate = left;
                    label = right;
                } else if (optionNumber(right, &parsed)) {
                    candidate = right;
                    label = left;
                }
                break;
            }
            if (candidate.isUndefined()) candidate = text;
        }
        long double value = 0;
        if (optionNumber(candidate, &value) && value == wanted && !label.isEmpty()
            && !labels.contains(label)) labels.append(label);
    }
    for (auto it = field.enumValues.constBegin(); it != field.enumValues.constEnd(); ++it) {
        long double value = 0;
        if (optionNumber(it.value(), &value) && value == wanted
            && !labels.contains(it.key())) labels.append(it.key());
    }
    return labels;
}

int bitMember(const QJsonObject &item, const QStringList &names, int fallback) {
    for (const QString &name : names) {
        if (!item.contains(name)) continue;
        const QJsonValue value = item.value(name);
        if (value.isDouble() && std::isfinite(value.toDouble()))
            return value.toInt(fallback);
        QString text = value.toString().trimmed();
        if (text.startsWith(QStringLiteral("D"), Qt::CaseInsensitive)) text.remove(0, 1);
        bool ok = false;
        const int parsed = text.toInt(&ok, 10);
        if (ok) return parsed;
    }
    return fallback;
}

bool bitUnsigned(const QJsonValue &value, quint64 *result) {
    if (!result) return false;
    if (value.isDouble()) {
        const double number = value.toDouble();
        if (!std::isfinite(number) || number < 0 || std::floor(number) != number)
            return false;
        const long double wide = number;
        if (wide > static_cast<long double>(std::numeric_limits<quint64>::max())) return false;
        *result = static_cast<quint64>(number);
        return true;
    }
    QString text = value.toString().trimmed();
    if (text.isEmpty()) return false;
    int base = 10;
    if (text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) {
        base = 16;
        text.remove(0, 2);
    }
    bool ok = false;
    const quint64 parsed = text.toULongLong(&ok, base);
    if (ok) *result = parsed;
    return ok;
}

bool bitOption(const QJsonValue &option, quint64 *value, QString *label) {
    if (option.isObject()) {
        const QJsonObject object = option.toObject();
        QJsonValue candidate = object.value(QStringLiteral("value"));
        if (candidate.isUndefined()) candidate = object.value(QStringLiteral("output_value"));
        if (candidate.isUndefined()) candidate = object.value(QStringLiteral("raw_value"));
        if (candidate.isUndefined()) candidate = object.value(QStringLiteral("code"));
        if (!bitUnsigned(candidate, value)) return false;
        if (label) *label = object.value(QStringLiteral("label")).toString(
            object.value(QStringLiteral("name")).toString(
                object.value(QStringLiteral("text")).toString()));
        return true;
    }
    if (!option.isString()) return false;
    const QString text = option.toString().trimmed();
    for (const QString &separator : {QStringLiteral("//"), QStringLiteral("="),
                                     QStringLiteral(":"), QStringLiteral("：")}) {
        const int index = text.indexOf(separator);
        if (index < 0) continue;
        const QString left = text.left(index).trimmed();
        const QString right = text.mid(index + separator.size()).trimmed();
        if (bitUnsigned(left, value)) {
            if (label) *label = right;
            return true;
        }
        if (bitUnsigned(right, value)) {
            if (label) *label = left;
            return true;
        }
    }
    return false;
}

QJsonArray decodeBitFields(const FieldDefinition &field, const QByteArray &bytes,
                           int parentFieldIndex, bool little, QString *error) {
    if (field.bitItems.isEmpty()) return {};
    if (bytes.isEmpty() || bytes.size() > 8) {
        if (error) *error = QStringLiteral("字段 %1 的位域宽度不受支持").arg(field.name);
        return {};
    }
    const quint64 pattern = unsignedValue(bytes, little);
    QJsonArray decoded;
    for (int index = 0; index < field.bitItems.size(); ++index) {
        const QJsonValue itemValue = field.bitItems.at(index);
        if (!itemValue.isObject()) {
            if (error) *error = QStringLiteral("字段 %1 的位域[%2] 不是对象").arg(field.name).arg(index);
            return {};
        }
        const QJsonObject item = itemValue.toObject();
        const int high = bitMember(item, {QStringLiteral("high_bit"), QStringLiteral("start_high_bit"),
                                          QStringLiteral("startHigBit"), QStringLiteral("_StartHigBit"),
                                          QStringLiteral("high")}, -1);
        const int low = bitMember(item, {QStringLiteral("low_bit"), QStringLiteral("end_low_bit"),
                                         QStringLiteral("endLowBit"), QStringLiteral("_EndLowBit"),
                                         QStringLiteral("low")}, -1);
        const int availableBits = bytes.size() * 8;
        if (high < low || low < 0 || high >= availableBits || high >= 64) {
            if (error) *error = QStringLiteral("字段 %1 的位域[%2] 范围无效：D%3~D%4")
                .arg(field.name).arg(index).arg(high).arg(low);
            return {};
        }
        const int width = high - low + 1;
        const quint64 mask = width == 64 ? std::numeric_limits<quint64>::max()
                                         : ((quint64(1) << width) - 1);
        const quint64 raw = (pattern >> low) & mask;
        QStringList labels;
        QJsonArray options = item.value(QStringLiteral("candidate_values")).toArray();
        if (options.isEmpty()) options = item.value(QStringLiteral("values")).toArray();
        if (options.isEmpty()) options = item.value(QStringLiteral("options")).toArray();
        for (const QJsonValue &option : options) {
            quint64 candidate = 0;
            QString label;
            if (bitOption(option, &candidate, &label) && candidate == raw
                && !label.trimmed().isEmpty() && !labels.contains(label.trimmed()))
                labels.append(label.trimmed());
        }
        const QJsonValue rawJson = integerJson(raw, true);
        const QString rawText = jsonText(rawJson);
        const QString display = labels.isEmpty()
            ? rawText : labels.join(QStringLiteral(" / ")) + QStringLiteral("（") + rawText + QStringLiteral("）");
        QJsonObject result{
            {QStringLiteral("parent_field_index"), parentFieldIndex},
            {QStringLiteral("parent_field_name"), field.name},
            {QStringLiteral("bit_index"), index},
            {QStringLiteral("name"), item.value(QStringLiteral("name")).toString(
                 item.value(QStringLiteral("label")).toString(QStringLiteral("位域 %1").arg(index + 1)))},
            {QStringLiteral("high_bit"), high},
            {QStringLiteral("low_bit"), low},
            {QStringLiteral("bit_width"), width},
            {QStringLiteral("raw_value"), rawJson},
            {QStringLiteral("business_value"), rawJson},
            {QStringLiteral("display_value"), display},
            {QStringLiteral("raw_hex"), fixedHex(raw, qMax(1, (width + 7) / 8))},
        };
        if (!labels.isEmpty()) {
            result.insert(QStringLiteral("lookup_labels"), QJsonArray::fromStringList(labels));
            if (labels.size() == 1) result.insert(QStringLiteral("lookup_label"), labels.first());
        }
        decoded.append(result);
    }
    return decoded;
}

bool decodeField(const FieldDefinition &field, const QByteArray &bytes,
                 QJsonValue *rawValue, QJsonValue *businessValue, QString *error) {
    QString outputType = resolvedOutputDataType(field).trimmed();
    const bool little = outputType.endsWith(QStringLiteral("Inv"), Qt::CaseInsensitive);
    if (little) outputType.chop(3);
    const QString type = outputType.toLower();
    if (type == QStringLiteral("值")) {
        const QString value = CommandEncoder::hex(bytes);
        *rawValue = value;
        *businessValue = value;
        return true;
    }
    if (bytes.isEmpty()) {
        if (error) *error = QStringLiteral("字段 %1 没有可反解字节").arg(field.name);
        return false;
    }
    if (type == QStringLiteral("float32") || type == QStringLiteral("float64")) {
        QByteArray native = bytes;
#if Q_BYTE_ORDER == Q_BIG_ENDIAN
        if (little) std::reverse(native.begin(), native.end());
#else
        if (!little) std::reverse(native.begin(), native.end());
#endif
        double encoded = 0;
        if (type == QStringLiteral("float32")) {
            float value = 0;
            std::memcpy(&value, native.constData(), sizeof(value));
            encoded = value;
        } else {
            std::memcpy(&encoded, native.constData(), sizeof(encoded));
        }
        if (!std::isfinite(encoded) || field.scale == 0.0) {
            if (error) *error = QStringLiteral("字段 %1 的浮点值或比例无效").arg(field.name);
            return false;
        }
        *rawValue = encoded;
        *businessValue = (encoded - field.offset) / field.scale;
        return true;
    }
    const bool signedType = type.startsWith(QStringLiteral("sint"))
        || type.startsWith(QStringLiteral("int"));
    const quint64 raw = unsignedValue(bytes, little);
    long double encoded = raw;
    if (signedType) {
        const int bits = bytes.size() * 8;
        if (bits < 64 && (raw & (quint64(1) << (bits - 1))))
            encoded = static_cast<qint64>(raw | (~quint64(0) << bits));
        else if (bits == 64) encoded = static_cast<qint64>(raw);
    }
    if (field.scale == 0.0) {
        if (error) *error = QStringLiteral("字段 %1 的比例不能为 0").arg(field.name);
        return false;
    }
    *rawValue = integerJson(encoded, !signedType);
    const long double semantic = (encoded - field.offset) / field.scale;
    *businessValue = integerJson(semantic, !signedType && semantic >= 0);
    if (std::floor(semantic) != semantic)
        *businessValue = QJsonValue(static_cast<double>(semantic));
    return true;
}

struct Envelope {
    QByteArray body;
    int bodyOffset{0};
    bool ccsdsPus{false};
};

const FieldDefinition *fieldForPacketRole(const CommandDefinition &command,
                                          const QString &role) {
    for (const auto &field : command.fields)
        if (field.packetRole == role) return &field;
    return nullptr;
}

bool packetFixedInteger(const FieldDefinition &field, quint64 *value) {
    if (!value || !field.packetFixedValueConfigured
        || field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) != 0)
        return false;
    return unsignedInteger(resolvedInputValue(field), value);
}

bool extractCcsdsEnvelope(const CommandDefinition &command, const QByteArray &bytes,
                          Envelope *envelope, QString *error, bool *staticPrefixMatched) {
    const auto *primaryApid = fieldForPacketRole(command,
        QString::fromLatin1(CcsdsPusPacketRole::PrimaryApid));
    if (!primaryApid || !primaryApid->packetFixedValueConfigured) return false;
    quint64 configuredApid = 0;
    if (!packetFixedInteger(*primaryApid, &configuredApid)) return false;
    quint64 packetApid = 0;
    QString fieldError;
    if (!readPacketFieldBits(bytes, primaryApid->packetBitOffset,
                             primaryApid->packetBitWidth, &packetApid, &fieldError))
        return false;
    if (packetApid != configuredApid) return false;
    *staticPrefixMatched = true;
    if (bytes.size() < 18) {
        if (error) *error = QStringLiteral("CCSDS/PUS 包不完整：固定头、用户数据和16-bit校验域至少需要18字节");
        return false;
    }
    if (!CommandEncoder::validateCcsdsPusLayout(command, error)) return false;
    const auto *length = fieldForPacketRole(command,
        QString::fromLatin1(CcsdsPusPacketRole::PacketDataLength));
    quint64 declaredLength = 0;
    if (!length || !readPacketFieldBits(bytes, length->packetBitOffset,
                                        length->packetBitWidth, &declaredLength, error))
        return false;
    if (declaredLength != quint64(bytes.size() - 7)) {
        if (error) *error = QStringLiteral("CCSDS/PUS 包数据长度字段与实际总包长不一致");
        return false;
    }
    for (const auto &field : command.fields) {
        if (field.packetRole.isEmpty() || field.packetFieldAutomatic
            || field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) != 0)
            continue;
        quint64 expected = 0, actual = 0;
        if (!packetFixedInteger(field, &expected)) {
            if (error) *error = QStringLiteral("CCSDS/PUS 固定头字段 %1 尚未配置，无法验证反解候选").arg(field.name);
            return false;
        }
        if (!readPacketFieldBits(bytes, field.packetBitOffset, field.packetBitWidth, &actual, error)) return false;
        if (actual != expected) {
            if (error) *error = QStringLiteral("CCSDS/PUS 固定头字段 %1 与协议定义不一致").arg(field.name);
            return false;
        }
    }
    envelope->ccsdsPus = true;
    envelope->bodyOffset = 16;
    envelope->body = bytes.mid(16, bytes.size() - 18);
    return true;
}

bool extractEnvelope(const CommandDefinition &command, const QByteArray &bytes,
                     Envelope *envelope, QString *error, bool *staticPrefixMatched) {
    *staticPrefixMatched = false;
    if (command.packetFormat == QLatin1String(CcsdsPusPacketFormat))
        return extractCcsdsEnvelope(command, bytes, envelope, error, staticPrefixMatched);
    if (command.packetFormat == QStringLiteral("custom")) {
        // There is no implicit trailer or identifying wire prefix. Rejecting
        // this candidate must not turn unrelated data into a malformed frame.
        if (bytes.isEmpty() || command.fields.isEmpty()
            || (command.fixedLength && bytes.size() != command.fixedLengthBytes)) return false;
        envelope->body = bytes;
        return true;
    }
    if (command.includeHeader) {
        if (bytes.size() < 9) return false;
        if (bytes.left(2) != command.packetId || bytes.mid(2, 2) != command.packetControl
            || quint8(bytes.at(6)) != command.packetType) return false;
        *staticPrefixMatched = true;
        const int bodySize = quint8(bytes.at(7));
        const int packetLength = (quint8(bytes.at(4)) << 8) | quint8(bytes.at(5));
        if (packetLength != bodySize + 2 || bytes.size() != 8 + bodySize + 1) {
            if (error) *error = QStringLiteral("标准包长度字段与实际字节数不一致");
            return false;
        }
        quint8 checksum = 0;
        for (int index = 6; index < bytes.size() - 1; ++index)
            checksum = quint8(checksum + quint8(bytes.at(index)));
        if (checksum != quint8(bytes.back())) {
            if (error) *error = QStringLiteral("标准包 checksum 校验失败");
            return false;
        }
        envelope->body = bytes.mid(8, bodySize);
        envelope->bodyOffset = 8;
        return true;
    }
    if (bytes.size() < 4) return false;
    const QByteArray body = bytes.left(bytes.size() - 4);
    quint16 checksum = 0;
    for (const char byte : body) checksum = quint16(checksum + quint8(byte));
    const quint32 stored = qFromBigEndian<quint32>(
        reinterpret_cast<const uchar *>(bytes.constData() + bytes.size() - 4));
    if (stored != checksum) {
        if (error) *error = QStringLiteral("无头包 checksum 校验失败");
        return false;
    }
    *staticPrefixMatched = true;
    envelope->body = body;
    return true;
}

int minimumTailWidth(const CommandDefinition &command, int firstField) {
    int total = 0;
    for (int index = firstField; index < command.fields.size(); ++index) {
        const int width = fieldWidth(command.fields.at(index));
        if (width < 0) return -1;
        total += width;
    }
    return total;
}

void enrichMemoryFields(const CommandDefinition &command, const QByteArray &bytes,
                        const QJsonObject &provenance,
                        DecodedCommandCandidate *candidate) {
    if (!candidate || !MemoryProtocolTemplate::isMemoryGenerator(command.generatorType)
        || !reliableProvenance(command, bytes, provenance)) return;
    const QString firmwareSha = provenance.value(QStringLiteral("firmware_sha256")).toString().trimmed();
    const QString firmwareOrder = provenance.value(QStringLiteral("firmware_byte_order")).toString(
        provenance.value(QStringLiteral("firmware_endianness")).toString()).trimmed().toLower();
    const bool firmwareVerified = provenance.value(QStringLiteral("firmware_verified")).toBool(false);
    const QJsonArray operations = provenance.value(QStringLiteral("logical_operations")).toArray();
    if (operations.isEmpty()) return;

    struct Cell {
        int occurrence{0};
        quint64 address{0};
        int addressField{-1};
        int dataField{-1};
    };
    QHash<int, Cell> byOccurrence;
    for (int index = 0; index < candidate->fields.size(); ++index) {
        const auto &field = candidate->fields.at(index);
        if (field.occurrence <= 0) continue;
        Cell cell = byOccurrence.value(field.occurrence);
        cell.occurrence = field.occurrence;
        if (field.role == QStringLiteral("write_address")) {
            quint64 address = 0;
            if (unsignedInteger(field.businessValue, &address)) {
                cell.address = address;
                cell.addressField = index;
            }
        } else if (field.role == QStringLiteral("write_data")) {
            cell.dataField = index;
        }
        byOccurrence.insert(field.occurrence, cell);
    }

    QList<Cell> cells = byOccurrence.values();
    std::sort(cells.begin(), cells.end(), [](const Cell &left, const Cell &right) {
        return left.address == right.address ? left.occurrence < right.occurrence
                                             : left.address < right.address;
    });
    for (const QJsonValue &operationValue : operations) {
        const QJsonObject operation = operationValue.toObject();
        quint64 address = 0;
        quint64 size = 0;
        if (!unsignedInteger(operation.value(QStringLiteral("address")), &address)
            || !unsignedInteger(operation.value(QStringLiteral("size")), &size)
            || size == 0 || address > std::numeric_limits<quint64>::max() - size) continue;
        const QString variable = operation.value(QStringLiteral("qualified_name")).toString(
            operation.value(QStringLiteral("variable_name")).toString()).trimmed();
        const QString dataType = operation.value(QStringLiteral("data_type")).toString(
            operation.value(QStringLiteral("type_name")).toString(
                operation.value(QStringLiteral("type")).toString())).trimmed();
        const QString byteOrder = operation.value(QStringLiteral("byte_order")).toString(
            firmwareOrder.isEmpty() ? QStringLiteral("unknown") : firmwareOrder).trimmed().toLower();
        if (variable.isEmpty() || dataType.isEmpty()) continue;

        QList<Cell> mapped;
        for (const Cell &cell : cells) {
            if (cell.addressField < 0 || cell.address < address || cell.address >= address + size) continue;
            mapped.append(cell);
            for (const int fieldIndex : {cell.addressField, cell.dataField}) {
                if (fieldIndex < 0 || fieldIndex >= candidate->fields.size()) continue;
                auto &field = candidate->fields[fieldIndex];
                field.variableName = variable;
                field.variableDataType = dataType;
                field.variableByteOrder = byteOrder;
                field.variableOffset = int(cell.address - address);
                field.variableSize = int(qMin<quint64>(size, quint64(std::numeric_limits<int>::max())));
                field.firmwareSha256 = firmwareSha;
                field.interpretationStatus = firmwareVerified
                    ? QStringLiteral("VERIFIED_FIRMWARE_MAPPING")
                    : QStringLiteral("VERIFIED_GENERATION_PROVENANCE");
                field.interpretationBasis = firmwareVerified
                    ? QStringLiteral("artifact_content+protocol_definition+firmware_symbol")
                    : QStringLiteral("artifact_content+protocol_definition+generation_provenance");
            }
        }
        if (mapped.isEmpty() || command.generatorType != QStringLiteral("memory_write")) continue;

        QByteArray memoryBytes;
        bool complete = mapped.first().address == address;
        quint64 expected = address;
        for (const Cell &cell : mapped) {
            if (cell.dataField < 0 || cell.address != expected) {
                complete = false;
                break;
            }
            quint64 numeric = 0;
            const auto &dataField = candidate->fields.at(cell.dataField);
            if (!unsignedInteger(dataField.rawValue, &numeric)) {
                complete = false;
                break;
            }
            QByteArray chunk(4, '\0');
            if (byteOrder == QStringLiteral("little"))
                qToLittleEndian<quint32>(quint32(numeric), reinterpret_cast<uchar *>(chunk.data()));
            else if (byteOrder == QStringLiteral("big"))
                qToBigEndian<quint32>(quint32(numeric), reinterpret_cast<uchar *>(chunk.data()));
            else {
                complete = false;
                break;
            }
            const quint64 remaining = size - quint64(memoryBytes.size());
            if (remaining < 4 && byteOrder == QStringLiteral("big"))
                chunk = chunk.right(int(remaining));
            else if (remaining < 4) chunk = chunk.left(int(remaining));
            memoryBytes.append(chunk);
            expected += 4;
            if (quint64(memoryBytes.size()) >= size) break;
        }
        complete = complete && quint64(memoryBytes.size()) == size;
        bool engineeringOk = false;
        const QJsonValue engineering = complete
            ? decodeMemoryScalar(memoryBytes, dataType, byteOrder, &engineeringOk)
            : QJsonValue{};
        if (engineeringOk) {
            for (const Cell &cell : mapped) {
                if (cell.dataField < 0) continue;
                candidate->fields[cell.dataField].engineeringValue = engineering;
            }
        }
    }
}

bool decodeCandidate(const CommandDefinition &command, const QByteArray &bytes,
                     const QJsonObject &provenance, const QJsonObject &firmware,
                     DecodedCommandCandidate *candidate, QString *error,
                     bool *staticPrefixMatched) {
    Envelope envelope;
    if (!extractEnvelope(command, bytes, &envelope, error, staticPrefixMatched)) return false;

    int firstDynamic = -1;
    int lastDynamic = -1;
    for (int index = 0; index < command.fields.size(); ++index) {
        const QString role = command.fields.at(index).memoryRole;
        if (role == QStringLiteral("write_address") || role == QStringLiteral("write_data")) {
            if (firstDynamic < 0) firstDynamic = index;
            lastDynamic = index;
        }
    }
    const bool dynamicMemory = command.generatorType == QStringLiteral("memory_write")
        && firstDynamic >= 0;
    int dynamicCount = -1;
    QJsonArray memoryCells;
    int offset = 0;
    int unknownRawFields = 0;
    for (const auto &field : command.fields) unknownRawFields += fieldWidth(field) < 0 ? 1 : 0;
    if (unknownRawFields > 1) {
        if (error) *error = QStringLiteral("协议包含多个不定长原码字段，无法确定字段边界");
        return false;
    }

    auto appendDecoded = [&](const FieldDefinition &field, int fieldIndex, int occurrence,
                             const QByteArray &fieldBytes, int wireOffset,
                             QJsonObject *memoryCell) -> bool {
        QJsonValue raw;
        QJsonValue business;
        if (!decodeField(field, fieldBytes, &raw, &business, error)) return false;
        DecodedCommandField decoded;
        decoded.name = field.name;
        decoded.role = !field.packetRole.isEmpty() ? field.packetRole
            : field.memoryRole.isEmpty() ? QStringLiteral("field") : field.memoryRole;
        decoded.fieldIndex = fieldIndex;
        decoded.occurrence = occurrence;
        decoded.offset = envelope.bodyOffset + wireOffset;
        decoded.length = fieldBytes.size();
        decoded.bytes = fieldBytes;
        decoded.rawValue = raw;
        decoded.businessValue = business;
        decoded.wireType = resolvedOutputDataType(field);
        decoded.byteOrder = decoded.wireType.endsWith(QStringLiteral("Inv"), Qt::CaseInsensitive)
            ? QStringLiteral("little") : QStringLiteral("big");
        decoded.bitWidth = fieldBytes.size() * 8;
        decoded.displayValue = jsonText(business);
        decoded.lookupLabels = lookupLabels(field, business);
        decoded.bitFields = decodeBitFields(field, fieldBytes, fieldIndex,
                                            decoded.byteOrder == QStringLiteral("little"), error);
        if (!field.bitItems.isEmpty() && decoded.bitFields.isEmpty() && error && !error->isEmpty())
            return false;
        decoded.unit = field.unit;
        const bool ccsdsParameterRole = field.packetRole == QLatin1String(CcsdsPusPacketRole::ServiceType)
            || field.packetRole == QLatin1String(CcsdsPusPacketRole::ServiceSubtype)
            || field.packetRole == QLatin1String(CcsdsPusPacketRole::DestinationAddress);
        decoded.businessParameter = !envelope.ccsdsPus && field.inputMode != QStringLiteral("fixed")
            && resolvedInputDataType(field) != QStringLiteral("校验和")
            && resolvedInputDataType(field) != QStringLiteral("自动长度")
            && field.memoryRole != QStringLiteral("fill");
        if (envelope.ccsdsPus) {
            const auto inputType = resolvedInputDataType(field);
            const bool payloadParameter = field.packetRole.isEmpty()
                && field.inputMode != QStringLiteral("fixed")
                && inputType != QStringLiteral("校验和")
                && inputType != QStringLiteral("自动长度")
                && field.memoryRole != QStringLiteral("fill");
            decoded.businessParameter = payloadParameter
                || (ccsdsParameterRole && field.inputMode != QStringLiteral("fixed"));
        }
        candidate->fields.append(decoded);
        if (memoryCell) {
            const QString key = field.memoryRole == QStringLiteral("write_address")
                ? QStringLiteral("address") : QStringLiteral("data");
            memoryCell->insert(key, business);
        } else if (!envelope.ccsdsPus
                   && resolvedInputDataType(field) != QStringLiteral("校验和")
                   && resolvedInputDataType(field) != QStringLiteral("自动长度")) {
            candidate->parameters.insert(field.name, business);
        } else if (envelope.ccsdsPus && ccsdsParameterRole
                   && field.inputMode != QStringLiteral("fixed")) {
            candidate->parameters.insert(field.name, business);
        } else if (envelope.ccsdsPus && field.packetRole.isEmpty()
                   && resolvedInputDataType(field) != QStringLiteral("校验和")
                   && resolvedInputDataType(field) != QStringLiteral("自动长度")) {
            candidate->parameters.insert(field.name, business);
        }
        if (field.memoryRole == QStringLiteral("write_count"))
            dynamicCount = business.toVariant().toInt();
        return true;
    };

    if (envelope.ccsdsPus) {
        for (int index = 0; index < command.fields.size(); ++index) {
            const auto &field = command.fields.at(index);
            if (field.packetRole.isEmpty()) continue;
            quint64 raw = 0;
            int byteOffset = 0;
            QByteArray physicalBytes;
            if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
                byteOffset = bytes.size() - 2;
                physicalBytes = bytes.mid(byteOffset, 2);
                const bool little = field.checksum.algorithm.trimmed().compare(QStringLiteral("sum"), Qt::CaseInsensitive) == 0
                    && field.checksum.byteOrder.trimmed().compare(QStringLiteral("little"), Qt::CaseInsensitive) == 0;
                raw = unsignedValue(physicalBytes, little);
            } else {
                if (!readPacketFieldBits(bytes, field.packetBitOffset, field.packetBitWidth, &raw, error))
                    return false;
                byteOffset = field.packetBitOffset / 8;
                const int width = ((field.packetBitOffset % 8) + field.packetBitWidth + 7) / 8;
                physicalBytes = bytes.mid(byteOffset, width);
            }
            const int logicalByteLength = (field.packetBitWidth + 7) / 8;
            QByteArray logicalBytes;
            for (int byte = logicalByteLength - 1; byte >= 0; --byte)
                logicalBytes.append(char((raw >> (byte * 8)) & 0xff));
            if (!appendDecoded(field, index, 0, logicalBytes,
                               byteOffset - envelope.bodyOffset, nullptr)) return false;
            auto &decoded = candidate->fields.last();
            decoded.offset = byteOffset;
            decoded.length = physicalBytes.size();
            decoded.bytes = physicalBytes;
            decoded.bitWidth = field.packetBitWidth;
            if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketDataLength))
                decoded.displayValue = QStringLiteral("%1（总包长−7；已核对）")
                    .arg(decoded.businessValue.toVariant().toString());
            if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
                decoded.businessParameter = false;
                decoded.byteOrder = field.checksum.algorithm.trimmed().compare(QStringLiteral("ck1_ck2"), Qt::CaseInsensitive) == 0
                    || field.checksum.byteOrder.trimmed().isEmpty() ? QStringLiteral("big") : field.checksum.byteOrder.trimmed().toLower();
                decoded.displayValue = QStringLiteral("0x%1（校验规则未配置，无法验证）")
                    .arg(raw, 4, 16, QLatin1Char('0')).toUpper();
            }
        }
    }

    if (command.usesZlqMemoryLayout()) {
        if (command.generatorType == "memory_dump") {
            if (envelope.body.size() < 8 || quint8(envelope.body.front()) != 0xE1) {
                if (error) *error = QStringLiteral("ZLQ 下卸缺少 E1 标识或正文不完整");
                return false;
            }
            offset = 1;
        } else {
            const int count = envelope.body.isEmpty() ? 0 : quint8(envelope.body.front());
            if (!count) {
                if (error) *error = QStringLiteral("ZLQ 内存块数不能为零");
                return false;
            }
            offset = 1;
            QJsonArray blocks;
            for (int index = 0; index < count; ++index) {
                if (envelope.body.size() - offset < 8) {
                    if (error) *error = QStringLiteral("第 %1 块内存块头不完整").arg(index + 1);
                    return false;
                }
                const auto address = envelope.body.mid(offset, 4).toHex();
                const auto length = qFromBigEndian<quint32>(envelope.body.constData() + offset + 4);
                offset += 8;
                if (!length || length > quint64(envelope.body.size() - offset)) {
                    if (error) *error = QStringLiteral("第 %1 块数据长度无效").arg(index + 1);
                    return false;
                }
                blocks.append(QJsonObject{{"address", QString::fromLatin1(address)},
                    {"data", QString::fromLatin1(envelope.body.mid(offset, length).toHex())}});
                offset += int(length);
            }
            candidate->parameters["__vtc_memory_blocks"] = blocks;
        }
    }

    for (int index = 0; index < command.fields.size();) {
        if (envelope.ccsdsPus && !command.fields.at(index).packetRole.isEmpty()) {
            ++index;
            continue;
        }
        if (dynamicMemory && index == firstDynamic) {
            if (dynamicCount < 0 || dynamicCount > 4096) {
                if (error) *error = QStringLiteral("动态内存单元数量无效");
                return false;
            }
            for (int occurrence = 0; occurrence < dynamicCount; ++occurrence) {
                QJsonObject cell;
                for (int fieldIndex = firstDynamic; fieldIndex <= lastDynamic; ++fieldIndex) {
                    const auto &field = command.fields.at(fieldIndex);
                    const int width = fieldWidth(field);
                    if (width <= 0 || offset + width > envelope.body.size()) {
                        if (error) *error = QStringLiteral("动态内存字段长度不足");
                        return false;
                    }
                    if (!appendDecoded(field, fieldIndex, occurrence + 1,
                                       envelope.body.mid(offset, width), offset, &cell)) return false;
                    offset += width;
                }
                memoryCells.append(cell);
            }
            index = lastDynamic + 1;
            continue;
        }
        const auto &field = command.fields.at(index);
        int width = fieldWidth(field);
        if (width < 0) {
            const int tail = minimumTailWidth(command, index + 1);
            if (tail < 0) {
                if (error) *error = QStringLiteral("不定长原码字段边界不唯一");
                return false;
            }
            width = envelope.body.size() - offset - tail;
        }
        if (width < 0 || offset + width > envelope.body.size()) {
            if (error) *error = QStringLiteral("字段 %1 超出 BIN 正文范围").arg(field.name);
            return false;
        }
        if (!appendDecoded(field, index, 0, envelope.body.mid(offset, width), offset, nullptr))
            return false;
        offset += width;
        ++index;
    }
    if (!memoryCells.isEmpty())
        candidate->parameters.insert(QStringLiteral("__vtc_memory_cells"), memoryCells);

    // Remaining bytes may only be encoder-defined fill/reserve bytes. Exact
    // re-encoding below is the authority for their length and value.
    if (offset > envelope.body.size()) return false;
    CommandDefinition reencodeCommand = command;
    reencodeCommand.enabled = true;
    CommandEncoder encoder;
    const auto preview = encoder.preview(reencodeCommand, candidate->parameters, AppConfig{});
    if (preview.ok) for (const auto &value : preview.fieldLengths) {
        const auto length = value.toObject();
        for (auto &decoded : candidate->fields) if (decoded.name == length.value("field_name").toString()) {
            if (CommandEncoder::hex(decoded.bytes) != length.value("hex").toString()) {
                if (error) *error = QStringLiteral("长度字段不匹配：%1；报文字段值 %2，实际范围长度 %3")
                    .arg(decoded.name).arg(decoded.rawValue.toVariant().toString()).arg(length.value("value").toInteger());
                return false;
            }
            if (!envelope.ccsdsPus
                || decoded.role != QLatin1String(CcsdsPusPacketRole::PacketDataLength)) {
                decoded.role = "computed_length";
                decoded.displayValue += QStringLiteral("（自动计算；%1 → %2；长度校验正确）")
                    .arg(length.value("start_field").toString(), length.value("end_field").toString());
            }
        }
    }
    if (!preview.ok) {
        if (error) *error = QStringLiteral("反解参数重新编码失败：%1").arg(preview.errorMessage);
        return false;
    }
    if (envelope.ccsdsPus && preview.sendabilityKnown && !preview.sendable
        && !preview.checksumKnown) {
        if (preview.encoded.size() != bytes.size() || bytes.size() < 2
            || preview.encoded.left(bytes.size() - 2) != bytes.left(bytes.size() - 2)) {
            if (error) *error = QStringLiteral("CCSDS/PUS 头字段或用户数据与协议定义重新编码结果不一致");
            return false;
        }
        candidate->checksumKnown = false;
        candidate->checksumValid = false;
        candidate->sendabilityKnown = true;
        candidate->sendable = false;
        candidate->sendabilityMessage = preview.sendabilityMessage;
        candidate->reencodedExact = false;
    } else {
        if (preview.encoded != bytes) {
            const bool checksumOnly = envelope.ccsdsPus && bytes.size() >= 2
                && preview.encoded.size() == bytes.size()
                && preview.encoded.left(bytes.size() - 2) == bytes.left(bytes.size() - 2);
            if (error) *error = checksumOnly
                ? QStringLiteral("CCSDS/PUS 16-bit 校验值与协议校验规则不一致")
                : QStringLiteral("反解参数重新编码后与原 BIN 不一致");
            return false;
        }
        if (command.packetFormat == QStringLiteral("custom")) {
            candidate->checksumKnown = !preview.fieldChecksums.isEmpty();
            candidate->checksumValid = candidate->checksumKnown;
            candidate->sendabilityKnown = preview.sendabilityKnown;
            candidate->sendable = preview.sendable;
            candidate->sendabilityMessage = preview.sendabilityMessage;
        }
        if (envelope.ccsdsPus) {
            candidate->checksumKnown = preview.checksumKnown;
            candidate->checksumValid = preview.checksumKnown && preview.checksumValid;
            candidate->sendabilityKnown = preview.sendabilityKnown;
            candidate->sendable = preview.sendable;
            candidate->sendabilityMessage = preview.sendabilityMessage;
            for (auto &field : candidate->fields) {
                if (field.role != QLatin1String(CcsdsPusPacketRole::PacketChecksum)) continue;
                const quint16 checksum = quint16(unsignedValue(field.bytes, field.byteOrder == QStringLiteral("little")));
                field.displayValue = QStringLiteral("0x%1（checksum 校验通过）")
                    .arg(checksum, 4, 16, QLatin1Char('0')).toUpper();
            }
        }
        candidate->reencodedExact = true;
    }
    if (command.usesZlqMemoryLayout()) {
        for (const auto &segment : preview.segments) {
            if (!segment.role.startsWith("memory_block_") && segment.role != "memory_dump_prefix") continue;
            DecodedCommandField field;
            field.role = segment.role;
            field.name = segment.name;
            field.offset = segment.offset;
            field.length = segment.length;
            field.bitWidth = segment.length * 8;
            field.bytes = segment.bytes;
            field.byteOrder = "big";
            field.wireType = "raw";
            field.displayValue = CommandEncoder::hex(segment.bytes);
            field.rawValue = field.businessValue = field.displayValue;
            field.businessParameter = false;
            candidate->fields.append(field);
        }
    }
    candidate->commandId = command.commandId;
    candidate->commandName = command.name;
    candidate->protocolVersion = command.version;
    candidate->generatorType = command.generatorType;

    const QString provenanceCommand = provenance.value(QStringLiteral("command_id")).toString(
        provenance.value(QStringLiteral("source_protocol_id")).toString(
            provenance.value(QStringLiteral("logical_command_id")).toString()));
    candidate->provenanceMatched = !provenanceCommand.isEmpty()
        && provenanceCommand.compare(command.commandId, Qt::CaseInsensitive) == 0;

    for (auto &field : candidate->fields) {
        const bool memoryRaw = field.role == QStringLiteral("write_address")
            || field.role == QStringLiteral("dump_address")
            || field.role == QStringLiteral("write_data");
        quint64 numeric = 0;
        if (memoryRaw && unsignedInteger(field.rawValue, &numeric))
            field.displayValue = fixedHex(numeric, field.length);
        field.interpretationStatus = memoryRaw
            ? QStringLiteral("RAW_PROTOCOL_FIELD") : QStringLiteral("PROTOCOL_FIELD");
        field.interpretationBasis = QStringLiteral("protocol_definition_exact_round_trip");
    }
    enrichMemoryFields(command, bytes, provenance, candidate);

    Q_UNUSED(firmware);
    return true;
}

QString provenanceCommandId(const QJsonObject &provenance) {
    return provenance.value(QStringLiteral("command_id")).toString(
        provenance.value(QStringLiteral("source_protocol_id")).toString(
            provenance.value(QStringLiteral("logical_command_id")).toString())).trimmed();
}

bool provenanceContentMatches(const QJsonObject &provenance, const QString &actualSha) {
    QString expected = provenance.value(QStringLiteral("sha256")).toString(
        provenance.value(QStringLiteral("content_sha256")).toString(
            provenance.value(QStringLiteral("encoded_sha256")).toString(
                provenance.value(QStringLiteral("binary_sha256")).toString()))).trimmed();
    return expected.size() == 64 && expected.compare(actualSha, Qt::CaseInsensitive) == 0;
}

} // namespace

QString commandDecodeStatusName(CommandDecodeStatus status) {
    switch (status) {
    case CommandDecodeStatus::UniqueMatch: return QStringLiteral("UNIQUE_MATCH");
    case CommandDecodeStatus::NoMatch: return QStringLiteral("NO_MATCH");
    case CommandDecodeStatus::Ambiguous: return QStringLiteral("AMBIGUOUS");
    case CommandDecodeStatus::DecodeError: return QStringLiteral("DECODE_ERROR");
    }
    return QStringLiteral("DECODE_ERROR");
}

QString commandDefinitionSha256(const CommandDefinition &command) {
    return sha256(QJsonDocument(CommandCatalog::toJson(command)).toJson(QJsonDocument::Compact));
}

QJsonObject DecodedCommandField::toJson() const {
    QJsonObject result{{QStringLiteral("name"), name}, {QStringLiteral("role"), role},
                       {QStringLiteral("field_index"), fieldIndex}, {QStringLiteral("occurrence"), occurrence},
                       {QStringLiteral("offset"), offset}, {QStringLiteral("length"), length},
                       {QStringLiteral("bit_width"), bitWidth},
                       {QStringLiteral("wire_type"), wireType},
                       {QStringLiteral("byte_order"), byteOrder},
                       {QStringLiteral("hex"), CommandEncoder::hex(bytes)},
                       {QStringLiteral("raw_hex"), QStringLiteral("0x%1").arg(
                            QString::fromLatin1(bytes.toHex()).toUpper())},
                       {QStringLiteral("raw_value"), rawValue},
                        {QStringLiteral("business_value"), businessValue},
                        {QStringLiteral("display_value"), displayValue},
                       {QStringLiteral("interpretation_status"), interpretationStatus},
                       {QStringLiteral("interpretation_basis"), interpretationBasis}};
    result.insert(QStringLiteral("is_parameter"), businessParameter);
    if (!lookupLabels.isEmpty()) {
        result.insert(QStringLiteral("lookup_labels"), QJsonArray::fromStringList(lookupLabels));
        if (lookupLabels.size() == 1)
            result.insert(QStringLiteral("lookup_label"), lookupLabels.first());
    }
    if (!bitFields.isEmpty()) result.insert(QStringLiteral("bit_fields"), bitFields);
    if (!unit.isEmpty()) result.insert(QStringLiteral("unit"), unit);
    if (!variableName.isEmpty()) {
        result.insert(QStringLiteral("variable_name"), variableName);
        result.insert(QStringLiteral("variable_data_type"), variableDataType);
        result.insert(QStringLiteral("variable_byte_order"), variableByteOrder);
        result.insert(QStringLiteral("variable_offset"), variableOffset);
        result.insert(QStringLiteral("variable_size"), variableSize);
    }
    if (!engineeringValue.isUndefined() && !engineeringValue.isNull())
        result.insert(QStringLiteral("engineering_value"), engineeringValue);
    if (!firmwareSha256.isEmpty()) result.insert(QStringLiteral("firmware_sha256"), firmwareSha256);
    return result;
}

QJsonObject DecodedCommandCandidate::toJson() const {
    QJsonArray orderedFields;
    for (const auto &field : fields) orderedFields.append(field.toJson());
    QJsonObject result{{QStringLiteral("command_id"), commandId},
                       {QStringLiteral("command_name"), commandName},
                       {QStringLiteral("protocol_version"), protocolVersion},
                       {QStringLiteral("generator_type"), generatorType},
                       {QStringLiteral("parameters"), parameters},
                       {QStringLiteral("fields"), orderedFields},
                       {QStringLiteral("provenance_matched"), provenanceMatched},
                       {QStringLiteral("reencoded_exact"), reencodedExact}};
    if (sendabilityKnown) {
        result.insert(QStringLiteral("checksum_known"), checksumKnown);
        if (checksumKnown) result.insert(QStringLiteral("checksum_valid"), checksumValid);
        result.insert(QStringLiteral("sendability_known"), true);
        result.insert(QStringLiteral("sendable"), sendable);
        if (!sendabilityMessage.isEmpty())
            result.insert(QStringLiteral("sendability_message"), sendabilityMessage);
    }
    return result;
}

QJsonObject CommandDecodeResult::toJson() const {
    QJsonArray matches;
    for (const auto &candidate : candidates) matches.append(candidate.toJson());
    QJsonObject result{{QStringLiteral("status"), commandDecodeStatusName(status)},
                       {QStringLiteral("size"), bytes.size()},
                       {QStringLiteral("sha256"), sha256},
                       {QStringLiteral("hex"), CommandEncoder::hex(bytes)},
                       {QStringLiteral("matches"), matches},
                       {QStringLiteral("candidate_count"), matches.size()},
                       {QStringLiteral("diagnostics"), diagnostics}};
    if (status == CommandDecodeStatus::UniqueMatch && !matches.isEmpty())
        result.insert(QStringLiteral("match"), matches.first());
    if (!errorCode.isEmpty()) result.insert(QStringLiteral("error_code"), errorCode);
    if (!errorMessage.isEmpty()) result.insert(QStringLiteral("error_message"), errorMessage);
    return result;
}

CommandDecodeResult CommandDecoder::decode(const QByteArray &bytes,
                                           const CommandCatalog &catalog,
                                           const QJsonObject &provenance,
                                           const QJsonObject &firmwareReference) const {
    return decode(bytes, catalog.logicalCommands(), provenance, firmwareReference);
}

CommandDecodeResult CommandDecoder::decode(const QByteArray &bytes,
                                           const QList<CommandDefinition> &commands,
                                           const QJsonObject &provenance,
                                           const QJsonObject &firmwareReference) const {
    CommandDecodeResult result;
    result.bytes = bytes;
    result.sha256 = sha256(bytes);
    if (bytes.isEmpty()) {
        result.status = CommandDecodeStatus::DecodeError;
        result.errorCode = QStringLiteral("BIN_EMPTY");
        result.errorMessage = QStringLiteral("BIN 内容为空");
        return result;
    }

    QList<CommandDefinition> logical;
    for (const auto &command : commands)
        if (!command.binaryPassthrough)
            logical.append(command);

    const QString provenanceId = provenanceCommandId(provenance);
    const QString provenanceDefinitionHash = provenance
        .value(QStringLiteral("command_definition_sha256")).toString().trimmed();
    const bool contentProvenance = !provenanceId.isEmpty()
        && provenanceContentMatches(provenance, result.sha256);
    const auto reliableFor = [&](const CommandDefinition &command) {
        return contentProvenance && provenanceDefinitionHash.size() == 64
            && command.commandId.compare(provenanceId, Qt::CaseInsensitive) == 0
            && commandDefinitionSha256(command).compare(
                provenanceDefinitionHash, Qt::CaseInsensitive) == 0;
    };
    QList<CommandDefinition> ordered = logical;
    if (contentProvenance && !provenanceDefinitionHash.isEmpty()) {
        std::stable_sort(ordered.begin(), ordered.end(), [&](const auto &left, const auto &right) {
            return reliableFor(left) && !reliableFor(right);
        });
    }

    bool recognizedButInvalid = false;
    QString firstRecognizedError;
    QJsonArray rejectedCandidates;
    for (const auto &command : ordered) {
        DecodedCommandCandidate candidate;
        QString error;
        bool staticPrefixMatched = false;
        if (decodeCandidate(command, bytes, provenance, firmwareReference,
                            &candidate, &error, &staticPrefixMatched)) {
            if (candidate.sendabilityKnown && !candidate.sendable)
                result.diagnostics.append(QJsonObject{
                    {QStringLiteral("command_id"), command.commandId},
                    {QStringLiteral("code"), QStringLiteral("PACKET_CHECKSUM_UNVERIFIED")},
                    {QStringLiteral("message"), candidate.sendabilityMessage}});
            result.candidates.append(candidate);
            // Reliable provenance plus an exact round trip is authoritative.
            if (reliableFor(command)) break;
        } else if (staticPrefixMatched) {
            recognizedButInvalid = true;
            if (firstRecognizedError.isEmpty()) firstRecognizedError = error;
            rejectedCandidates.append(QJsonObject{{QStringLiteral("command_id"), command.commandId},
                                                   {QStringLiteral("message"), error}});
        }
    }

    if (result.candidates.size() == 1) {
        result.status = CommandDecodeStatus::UniqueMatch;
    } else if (result.candidates.size() > 1) {
        result.status = CommandDecodeStatus::Ambiguous;
        result.diagnostics.append(rejectedCandidates);
        result.errorCode = QStringLiteral("BIN_PROTOCOL_AMBIGUOUS");
        result.errorMessage = QStringLiteral("BIN 与多个逻辑遥控协议完全匹配，未自动选择协议");
    } else if (recognizedButInvalid) {
        result.diagnostics.append(rejectedCandidates);
        result.status = CommandDecodeStatus::DecodeError;
        result.errorCode = QStringLiteral("BIN_DECODE_ERROR");
        result.errorMessage = firstRecognizedError.isEmpty()
            ? QStringLiteral("BIN 包络可识别，但字段或校验不合法") : firstRecognizedError;
    } else {
        result.status = CommandDecodeStatus::NoMatch;
        result.errorCode = QStringLiteral("BIN_PROTOCOL_NO_MATCH");
        result.errorMessage = QStringLiteral("当前 VTC 逻辑遥控协议中没有与该 BIN 完全匹配的定义");
    }
    return result;
}

} // namespace vtc
