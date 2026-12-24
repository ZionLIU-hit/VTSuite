#include "core/CommandCore.h"
#include "core/BinSettingsStore.h"


#include <QDir>
#include <QDebug>
#include <QFile>
#include <QFileInfo>
#include <QCryptographicHash>
#include <QElapsedTimer>
#include <QSaveFile>
#include <QJsonParseError>
#include <QRandomGenerator>
#include <QHostInfo>
#include <QRegularExpression>
#include <QVector>
#include <QtEndian>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <functional>
#include <limits>
#include <array>
#include <utility>

namespace vtc {

namespace {

bool validSunwiseControl(const QJsonObject &control) {
    static const QSet<QString> nodes{"VXWORK", "VXWORKBB", "VXWORKB", "VXWORKC"};
    const auto fits = [&control](const QString &key, int limit) {
        const int number = control.value(key).toInt(-1);
        return number >= 0 && number <= limit;
    };
    return nodes.contains(control.value("node").toString())
        && fits("function_id", 65535) && fits("interface_id", 65535) && fits("unit_id", 255)
        && (!control.contains("split_994") || control.value("split_994").isBool());
}

QString canonicalPacketFormat(QString value) {
    value = value.trimmed().toLower();
    if (value == QStringLiteral("legacy_vtc")) return QString::fromLatin1(LegacyVtcPacketFormat);
    if (value == QStringLiteral("ccsds_pus")) return QString::fromLatin1(CcsdsPusPacketFormat);
    return value;
}

QString normalizedResourceKind(const QString &value) {
    const QString kind = value.trimmed().toLower();
    if (kind == QStringLiteral("manual_bin")) return QStringLiteral("manual_bin");
    if (kind == QStringLiteral("artifact") || kind == QStringLiteral("bin")
        || kind == QStringLiteral("generated_artifact")
        || kind == QStringLiteral("generated-artifact"))
        return QStringLiteral("generated_artifact");
    if (kind == QStringLiteral("logical_command")) return QStringLiteral("logical_command");
    return {};
}

bool isExplicitRegistryKind(const QString &value) {
    const QString kind = value.trimmed().toLower();
    return kind == QStringLiteral("manual_bin")
        || kind == QStringLiteral("artifact")
        || kind == QStringLiteral("generated_artifact")
        || kind == QStringLiteral("generated-artifact")
        || kind == QStringLiteral("logical_command");
}

bool isBinaryTargetType(const QString &value) {
    const QString target = value.trimmed().toLower();
    return target.isEmpty() || target == QStringLiteral("standard")
        || target == QStringLiteral("dynamics") || target == QStringLiteral("unknown");
}

} // namespace

static bool isManualBinRuntime(const CommandDefinition &command) {
    return command.binaryPassthrough
        && command.resourceKind == QStringLiteral("manual_bin");
}

static bool isManualBinRegistryRecord(const QJsonObject &object) {
    const QString explicitKind = object.value(QStringLiteral("resource_kind")).toString().trimmed();
    if (!explicitKind.isEmpty())
        return normalizedResourceKind(explicitKind) == QStringLiteral("manual_bin");
    const QString explicitType = object.value(QStringLiteral("resource_type")).toString().trimmed();
    if (isExplicitRegistryKind(explicitType))
        return normalizedResourceKind(explicitType) == QStringLiteral("manual_bin");
    // Legacy records were written before the runtime kind was explicit.
    const QString createdBy = object.value(QStringLiteral("created_by")).toString();
    const QJsonObject metadata = object.value(QStringLiteral("metadata")).toObject();
    return createdBy == QStringLiteral("manual-bin")
        || createdBy == QStringLiteral("managed-root-refresh")
        || !metadata.value(QStringLiteral("source_key")).toString().isEmpty();
}

QString resolveBinaryResourceId(const QJsonObject &object,
                                bool allowLegacyCommandId,
                                QString *error) {
    const QString resourceId = object.value(QStringLiteral("resource_id")).toString().trimmed();
    const QString artifactId = object.value(QStringLiteral("artifact_id")).toString().trimmed();
    if (!resourceId.isEmpty() && !artifactId.isEmpty()
        && resourceId.compare(artifactId, Qt::CaseInsensitive) != 0) {
        if (error) *error = QStringLiteral(
            "resource_id 与兼容别名 artifact_id 冲突：%1 / %2")
                .arg(resourceId, artifactId);
        return {};
    }
    if (error) error->clear();
    if (!resourceId.isEmpty()) return resourceId;
    if (!artifactId.isEmpty()) return artifactId;
    return allowLegacyCommandId
        ? object.value(QStringLiteral("command_id")).toString().trimmed() : QString{};
}

QString resolveBinaryResourceSha256(const QJsonObject &object, QString *error) {
    QStringList values;
    for (const QString &key : {QStringLiteral("resource_sha256"),
                               QStringLiteral("content_sha256"),
                               QStringLiteral("sha256")}) {
        const QString value = object.value(key).toString().trimmed().toLower();
        if (!value.isEmpty()) values.append(value);
    }
    for (int index = 1; index < values.size(); ++index) {
        if (values.at(index).compare(values.first(), Qt::CaseInsensitive) != 0) {
            if (error) *error = QStringLiteral(
                "resource_sha256/content_sha256/sha256 别名值冲突：%1 / %2")
                    .arg(values.first(), values.at(index));
            return {};
        }
    }
    if (error) error->clear();
    return values.isEmpty() ? QString{} : values.first();
}

QString effectiveBinaryPayloadSemantics(const CommandDefinition &command) {
    QString semantics = command.metadata.value(
        QStringLiteral("binary_payload_semantics")).toString().trimmed().toLower();
    if (command.binaryPassthrough
        && command.resourceKind == QStringLiteral("manual_bin")
        && (semantics.isEmpty() || semantics == QStringLiteral("unknown")))
        return QStringLiteral("command_payload");
    return semantics.isEmpty() ? QStringLiteral("unknown") : semantics;
}

static bool isManualBinRuntime(const ResourceMetadata &resource) {
    return resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0
        && resource.resourceKind == QStringLiteral("manual_bin");
}

QString canonicalInputDataType(const QString &value) {
    const QString trimmed = value.trimmed();
    const QString lower = trimmed.toLower();
    static const QHash<QString, QString> aliases{
        {QStringLiteral("value"), QStringLiteral("值")},
        {QStringLiteral("parameter"), QStringLiteral("值")},
        {QStringLiteral("参数"), QStringLiteral("值")},
        {QStringLiteral("list"), QStringLiteral("对查值")},
        {QStringLiteral("enum"), QStringLiteral("对查值")},
        {QStringLiteral("枚举"), QStringLiteral("对查值")},
        {QStringLiteral("raw"), QStringLiteral("原码")},
        {QStringLiteral("hex"), QStringLiteral("原码")},
        {QStringLiteral("bytes"), QStringLiteral("原码")},
        {QStringLiteral("原始"), QStringLiteral("原码")},
        {QStringLiteral("bitfield"), QStringLiteral("按位编辑")},
        {QStringLiteral("bit_edit"), QStringLiteral("按位编辑")},
        {QStringLiteral("按位编辑"), QStringLiteral("按位编辑")},
        {QStringLiteral("computed_length"), QStringLiteral("自动长度")},
        {QStringLiteral("checksum"), QStringLiteral("校验和")},
        {QStringLiteral("sum"), QStringLiteral("校验和")},
        {QStringLiteral("uint8"), QStringLiteral("uint08")},
        {QStringLiteral("int8"), QStringLiteral("sint08")},
        {QStringLiteral("int08"), QStringLiteral("sint08")},
        {QStringLiteral("int24"), QStringLiteral("sint24")}, {QStringLiteral("int48"), QStringLiteral("sint48")},
        {QStringLiteral("int16"), QStringLiteral("sint16")},
        {QStringLiteral("int32"), QStringLiteral("sint32")},
        {QStringLiteral("int64"), QStringLiteral("sint64")},
        {QStringLiteral("float"), QStringLiteral("float32")},
        {QStringLiteral("double"), QStringLiteral("float64")},
    };
    if (aliases.contains(lower)) return aliases.value(lower);
    if (trimmed == QStringLiteral("值") || trimmed == QStringLiteral("原码")
        || trimmed == QStringLiteral("校验和") || trimmed == QStringLiteral("自动长度")) return trimmed;
    if (trimmed == QStringLiteral("列表") || trimmed == QStringLiteral("对查值")) return QStringLiteral("对查值");
    if (lower == QStringLiteral("uint08") || lower == QStringLiteral("uint16") || lower == QStringLiteral("uint32")
        || lower == QStringLiteral("uint64") || lower == QStringLiteral("sint08") || lower == QStringLiteral("sint16")
        || lower == QStringLiteral("sint32") || lower == QStringLiteral("sint64") || lower == QStringLiteral("float32")
        || lower == QStringLiteral("float64") || lower == QStringLiteral("uint24") || lower == QStringLiteral("uint48")
        || lower == QStringLiteral("sint24") || lower == QStringLiteral("sint48")) return lower;
    return trimmed;
}

QString canonicalOutputDataType(const QString &value) {
    const QString trimmed = value.trimmed();
    if (trimmed == QStringLiteral("值") || trimmed == QStringLiteral("原码") || trimmed == QStringLiteral("原始"))
        return QStringLiteral("值");
    QString lower = trimmed.toLower();
    bool inv = lower.endsWith(QStringLiteral("inv"));
    if (inv) lower.chop(3);
    static const QHash<QString, QString> aliases{
        {QStringLiteral("raw"), QStringLiteral("值")}, {QStringLiteral("bytes"), QStringLiteral("值")},
        {QStringLiteral("hex"), QStringLiteral("值")}, {QStringLiteral("uint8"), QStringLiteral("uint08")},
        {QStringLiteral("byte"), QStringLiteral("uint08")}, {QStringLiteral("uchar"), QStringLiteral("uint08")},
        {QStringLiteral("int8"), QStringLiteral("sint08")}, {QStringLiteral("int08"), QStringLiteral("sint08")},
        {QStringLiteral("int24"), QStringLiteral("sint24")}, {QStringLiteral("int48"), QStringLiteral("sint48")},
        {QStringLiteral("int16"), QStringLiteral("sint16")}, {QStringLiteral("int32"), QStringLiteral("sint32")},
        {QStringLiteral("int64"), QStringLiteral("sint64")},
        {QStringLiteral("short"), QStringLiteral("sint16")}, {QStringLiteral("ushort"), QStringLiteral("uint16")},
        {QStringLiteral("long"), QStringLiteral("sint32")}, {QStringLiteral("ulong"), QStringLiteral("uint32")},
        {QStringLiteral("float"), QStringLiteral("float32")}, {QStringLiteral("double"), QStringLiteral("float64")},
    };
    const QString base = aliases.value(lower, lower);
    if (base == QStringLiteral("值")) return base;
    return inv ? base + QStringLiteral("Inv") : base;
}

QString resolvedInputDataType(const FieldDefinition &field) {
    if (!field.inputType.trimmed().isEmpty()) return canonicalInputDataType(field.inputType);
    if (field.inputMode.compare(QStringLiteral("raw"), Qt::CaseInsensitive) == 0 || field.type == QStringLiteral("raw"))
        return QStringLiteral("原码");
    if (!field.enumValues.isEmpty()) return QStringLiteral("对查值");
    const QString legacyType = canonicalInputDataType(field.type);
    if (QSet<QString>{QStringLiteral("uint08"), QStringLiteral("uint16"), QStringLiteral("uint24"), QStringLiteral("uint32"), QStringLiteral("uint48"), QStringLiteral("uint64"),
                      QStringLiteral("sint08"), QStringLiteral("sint16"), QStringLiteral("sint24"), QStringLiteral("sint32"), QStringLiteral("sint48"), QStringLiteral("sint64"),
                      QStringLiteral("float32"), QStringLiteral("float64")}.contains(legacyType))
        return legacyType;
    return QStringLiteral("值");
}

QString resolvedOutputDataType(const FieldDefinition &field) {
    const QString inputType = canonicalInputDataType(field.inputType);
    if (inputType == QStringLiteral("指令组合")) return QStringLiteral("值");
    if (inputType == QStringLiteral("自动长度")) {
        const QString type = field.computedLength.resultType == QStringLiteral("uint8")
            ? QStringLiteral("uint08") : field.computedLength.resultType;
        return type + (type != QStringLiteral("uint08") && field.computedLength.byteOrder == QStringLiteral("little")
            ? QStringLiteral("Inv") : QString());
    }
    if (inputType == QStringLiteral("校验和")) {
        QString resultType = field.checksum.resultType.trimmed().toLower();
        if (resultType == QStringLiteral("uint08")) resultType = QStringLiteral("uint8");
        if (resultType.isEmpty()) {
            resultType = canonicalOutputDataType(field.outputType).toLower();
            if (resultType.endsWith(QStringLiteral("inv"))) resultType.chop(3);
            if (resultType == QStringLiteral("uint08")) resultType = QStringLiteral("uint8");
        }
        if (resultType != QStringLiteral("uint16")) resultType = QStringLiteral("uint8");
        const bool little = field.checksum.byteOrder.compare(QStringLiteral("little"), Qt::CaseInsensitive) == 0;
        return resultType == QStringLiteral("uint8")
            ? QStringLiteral("uint08")
            : (little ? QStringLiteral("uint16Inv") : QStringLiteral("uint16"));
    }
    const bool numericInput = QSet<QString>{
        QStringLiteral("uint08"), QStringLiteral("uint16"), QStringLiteral("uint24"), QStringLiteral("uint32"), QStringLiteral("uint48"), QStringLiteral("uint64"),
        QStringLiteral("sint08"), QStringLiteral("sint16"), QStringLiteral("sint24"), QStringLiteral("sint32"), QStringLiteral("sint48"), QStringLiteral("sint64"),
        QStringLiteral("float32"), QStringLiteral("float64")}.contains(inputType);
    const bool little = field.byteOrder.compare(QStringLiteral("little"), Qt::CaseInsensitive) == 0;

    if (inputType == QStringLiteral("原码")) return QStringLiteral("值");

    QString type;
    if (numericInput) {
        // A numeric input type is the complete type declaration for new
        // definitions. Do not let a stale historical output_type change its
        // width or numeric representation.
        type = inputType;
    } else {
        // "值", "对查值" and "按位编辑" do not carry a wire width. Keep
        // their historical output_type/type fallback for old catalogs.
        const bool canonical = !field.outputType.trimmed().isEmpty();
        type = canonical ? canonicalOutputDataType(field.outputType) : canonicalOutputDataType(field.type);
        if (type.isEmpty()) type = QStringLiteral("uint08");
    }
    if (type != QStringLiteral("值") && little && !type.endsWith(QStringLiteral("Inv"))) type += QStringLiteral("Inv");
    return type;
}

QJsonValue resolvedInputValue(const FieldDefinition &field) {
    if (resolvedInputDataType(field) == QStringLiteral("校验和")) return QJsonValue(QJsonValue::Undefined);
    if (!field.inputValue.isUndefined() && !field.inputValue.isNull()) return field.inputValue;
    if (field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) == 0) return field.fixedValue;
    if (!field.defaultValue.isUndefined() && !field.defaultValue.isNull()) return field.defaultValue;
    return field.outputValue;
}

QJsonValue resolvedOutputValue(const FieldDefinition &field) {
    if (resolvedInputDataType(field) == QStringLiteral("校验和")) return QJsonValue(QJsonValue::Undefined);
    if (!field.outputValue.isUndefined() && !field.outputValue.isNull()) return field.outputValue;
    if (!field.inputValue.isUndefined() && !field.inputValue.isNull()) return field.inputValue;
    if (field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) == 0) return field.fixedValue;
    return field.defaultValue;
}

QString resolvedRemark(const FieldDefinition &field) {
    return field.remark.isEmpty() ? field.description : field.remark;
}

QJsonArray resolvedInputOptions(const FieldDefinition &field) {
    if (!field.inputOptions.isEmpty()) return field.inputOptions;
    QJsonArray options;
    for (auto it = field.enumValues.constBegin(); it != field.enumValues.constEnd(); ++it)
        options.append(QJsonObject{{QStringLiteral("label"), it.key()}, {QStringLiteral("value"), it.value()}});
    return options;
}

bool isInputDataType(const QString &value) {
    const QString type = canonicalInputDataType(value);
    return QSet<QString>{QStringLiteral("值"), QStringLiteral("对查值"), QStringLiteral("指令组合"), QStringLiteral("原码"), QStringLiteral("按位编辑"), QStringLiteral("校验和"), QStringLiteral("自动长度"),
                         QStringLiteral("uint08"), QStringLiteral("uint16"), QStringLiteral("uint24"), QStringLiteral("uint32"), QStringLiteral("uint48"), QStringLiteral("uint64"),
                         QStringLiteral("sint08"), QStringLiteral("sint16"), QStringLiteral("sint24"), QStringLiteral("sint32"), QStringLiteral("sint48"), QStringLiteral("sint64"),
                         QStringLiteral("float32"), QStringLiteral("float64")}.contains(type);
}

bool isOutputDataType(const QString &value) {
    const QString type = canonicalOutputDataType(value);
    return QSet<QString>{QStringLiteral("值"), QStringLiteral("uint08"), QStringLiteral("uint08Inv"),
                         QStringLiteral("uint24"), QStringLiteral("uint24Inv"), QStringLiteral("uint48"), QStringLiteral("uint48Inv"),
                         QStringLiteral("sint24"), QStringLiteral("sint24Inv"), QStringLiteral("sint48"), QStringLiteral("sint48Inv"),
                         QStringLiteral("uint16"), QStringLiteral("uint16Inv"), QStringLiteral("uint32"), QStringLiteral("uint32Inv"),
                         QStringLiteral("uint64"), QStringLiteral("uint64Inv"), QStringLiteral("sint08"),
                         QStringLiteral("sint08Inv"), QStringLiteral("sint16"), QStringLiteral("sint16Inv"),
                         QStringLiteral("sint32"), QStringLiteral("sint32Inv"), QStringLiteral("sint64"), QStringLiteral("sint64Inv"),
                         QStringLiteral("float32"), QStringLiteral("float32Inv"), QStringLiteral("float64"), QStringLiteral("float64Inv")}.contains(type);
}

namespace {
enum class FieldSum { Bytes, BigEndianWords, CkPair, Invalid };

// The wire format already stores the algorithm in both JSON and XML.
// A suffix keeps legacy readers from silently omitting the inversion.
FieldSum fieldSumKind(QString algorithm, bool *invert = nullptr) {
    algorithm = algorithm.trimmed().toLower();
    const bool complement = algorithm.endsWith(QStringLiteral("_not"));
    if (complement) algorithm.chop(4);
    if (invert) *invert = complement;
    if (algorithm == QStringLiteral("sum")) return FieldSum::Bytes;
    if (algorithm == QStringLiteral("word_sum_be")) return FieldSum::BigEndianWords;
    if (algorithm == QStringLiteral("ck1_ck2")) return FieldSum::CkPair;
    return FieldSum::Invalid;
}

struct CkPairAccumulator {
    unsigned c0 = 0, c1 = 0;
    void add(quint8 byte) {
        c0 = (c0 + byte) % 255;
        c1 = (c1 + c0) % 255;
    }
    quint16 result() const {
        return quint16(((255 - ((c0 + c1) % 255)) << 8) | (c1 == 0 ? 255 : c1));
    }
};

// Header coordinates are byte intervals in the final packet. A packed byte
// belongs to the range only once, even when multiple roles share its bits.
struct WireRange {
    int headerFrom = 0, headerSize = 0;
    int first = 0, last = -1;
    bool valid = false;
};

WireRange wireRange(const CommandDefinition &command, const QString &start, const QString &end) {
    const bool zlq = command.packetFormat == QLatin1String(CcsdsPusPacketFormat);
    const bool tw2 = command.packetFormat == QLatin1String(LegacyVtcPacketFormat) && command.includeHeader;
    const int bytes = zlq ? 16 : tw2 ? 8 : 0;
    struct Bound { int index = -1, byte = -1; };
    auto resolve = [&](const QString &name, bool last) -> Bound {
        for (int i = 0; i < command.fields.size(); ++i) {
            const auto &field = command.fields.at(i);
            if (field.name != name) continue;
            if (field.packetRole.isEmpty()) return {i, -1};
            // Older editors wrote the individual CCSDS field name.
            if (!zlq || field.packetBitOffset < 0 || field.packetBitOffset >= 128 ||
                field.packetBitWidth < 1 || field.packetBitWidth > 128 - field.packetBitOffset ||
                field.packetRole == "packet_checksum") return {};
            return {-1, (field.packetBitOffset + (last ? field.packetBitWidth - 1 : 0)) / 8};
        }
        static const QRegularExpression pattern(QStringLiteral("^@(tw2|zlq):([0-9]{1,2})-([0-9]{1,2})$"));
        const auto match = pattern.match(name);
        if (!bytes || !match.hasMatch() || match.captured(1) != command.packetFormat) return {};
        const int from = match.captured(2).toInt(), to = match.captured(3).toInt();
        if (from > to || to >= bytes) return {};
        return {-1, last ? to : from};
    };
    const auto a = resolve(start, false), b = resolve(end, true);
    WireRange range;
    if ((a.index < 0 && a.byte < 0) || (b.index < 0 && b.byte < 0)) return range;
    if (a.byte >= 0) {
        range.headerFrom = a.byte;
        range.headerSize = (b.byte >= 0 ? b.byte + 1 : bytes) - a.byte;
        if (range.headerSize <= 0 || command.usesZlqMemoryLayout()) return {};
    } else if (b.byte >= 0 || a.index > b.index) return {};
    range.first = std::max(0, a.index);
    range.last = b.index;
    range.valid = true;
    return range;
}
} // namespace

bool validateChecksumDefinition(const CommandDefinition &command, int checksumFieldIndex,
                               QString *error) {
    auto fail = [error](const QString &message) {
        if (error) *error = message;
        return false;
    };
    if (checksumFieldIndex < 0 || checksumFieldIndex >= command.fields.size())
        return fail(QStringLiteral("校验和字段索引无效"));
    const auto &field = command.fields.at(checksumFieldIndex);
    if (canonicalInputDataType(field.inputType) != QStringLiteral("校验和"))
        return fail(QStringLiteral("字段“%1”不是校验和字段").arg(field.name));
    if (fieldSumKind(field.checksum.algorithm) == FieldSum::Invalid)
        return fail(QStringLiteral("%1：不支持的字段校验算法 %2").arg(field.name, field.checksum.algorithm));
    const QString resultType = field.checksum.resultType.trimmed().toLower();
    if (resultType != QStringLiteral("uint8") && resultType != QStringLiteral("uint08")
        && resultType != QStringLiteral("uint16"))
        return fail(QStringLiteral("%1：校验和结果类型只能是 uint8 或 uint16").arg(field.name));
    const QString byteOrder = field.checksum.byteOrder.trimmed().toLower();
    if (byteOrder != QStringLiteral("big") && byteOrder != QStringLiteral("little"))
        return fail(QStringLiteral("%1：校验和字节序只能是 big 或 little").arg(field.name));
    const QString startName = field.checksum.startField.trimmed();
    const QString endName = field.checksum.endField.trimmed();
    if (startName.isEmpty() || endName.isEmpty())
        return fail(QStringLiteral("%1：必须选择起始字段和结束字段").arg(field.name));
    const auto range = wireRange(command, startName, endName);
    if (!range.valid)
        return fail(QStringLiteral("%1：起始字段或结束字段不存在、顺序无效或帧头与当前包格式不匹配").arg(field.name));
    if (range.last >= checksumFieldIndex)
        return fail(QStringLiteral("%1：结束字段必须位于当前校验和字段之前").arg(field.name));
    return true;
}

namespace {

QString isoNow() { return QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs); }

bool isFullSha256Text(const QString &value) {
    static const QRegularExpression expression(QStringLiteral("^[0-9a-fA-F]{64}$"));
    return expression.match(value.trimmed()).hasMatch();
}

QString newRequestId() {
    return QStringLiteral("REQ-%1-%2")
        .arg(QDateTime::currentDateTimeUtc().toString("yyyyMMddhhmmsszzz"))
        .arg(QRandomGenerator::global()->bounded(100000), 5, 10, QLatin1Char('0'));
}

QByteArray normalizedBytes(const QJsonValue &value, bool *ok) {
    if (value.isString()) return CommandEncoder::parseHex(value.toString(), ok);
    *ok = false;
    return {};
}

QJsonObject endpointJson(const PlatformEndpoint &endpoint) {
    return {{"standard_host", endpoint.standardHost}, {"standard_port", int(endpoint.standardPort)},
            {"dynamics_host", endpoint.dynamicsHost}, {"dynamics_port", int(endpoint.dynamicsPort)},
            {"wrap_standard", endpoint.wrapStandard}};
}

QJsonValue normalizedEnumScalar(const QJsonValue &raw) {
    if (!raw.isString()) return raw;
    const QString text = raw.toString().trimmed();
    if (text.isEmpty()) return raw;
    bool ok = false;
    const qlonglong integer = text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)
        ? text.mid(2).toLongLong(&ok, 16) : text.toLongLong(&ok, 10);
    return ok ? QJsonValue(integer) : raw;
}

// Numeric strings in older lookup defaults can be stored as decimal or hex.
// Compare integer magnitudes exactly, including JSON int64 and text uint64.
// A floating candidate may match its own spelling, never a rounded near miss.
QString lookupCode(const QJsonValue &raw) {
    if (raw.isDouble()) {
        const QVariant stored = raw.toVariant();
        if (stored.typeId() == QMetaType::LongLong) return QString::number(stored.toLongLong());
        const double value = raw.toDouble();
        if (!std::isfinite(value) || std::abs(value) > 9007199254740991.0) return {};
        return stored.toString();
    }
    if (!raw.isString()) return {};
    const auto text = raw.toString().trimmed();
    static const QRegularExpression integer(QStringLiteral(R"(\A[+-]?(?:0[xX][0-9a-fA-F]+|[0-9]+)\z)"));
    if (!integer.match(text).hasMatch()) {
        bool ok = false;
        const double number = text.toDouble(&ok);
        return ok && std::isfinite(number) ? text : QString{};
    }
    const bool negative = text.startsWith('-');
    const int start = negative || text.startsWith('+') ? 1 : 0;
    const bool hex = text.mid(start, 2).compare(QStringLiteral("0x"), Qt::CaseInsensitive) == 0;
    bool ok = false;
    const auto magnitude = text.mid(start + (hex ? 2 : 0)).toULongLong(&ok, hex ? 16 : 10);
    if (!ok) return {};
    return (negative && magnitude ? QStringLiteral("-") : QString{}) + QString::number(magnitude);
}

QJsonObject normalizedEnumEntry(const QJsonValue &raw) {
    if (raw.isObject()) {
        const auto object = raw.toObject();
        QString label = object.value(QStringLiteral("label")).toString(
            object.value(QStringLiteral("name")).toString(object.value(QStringLiteral("text")).toString()));
        QJsonValue value;
        for (const auto &key : {QStringLiteral("value"), QStringLiteral("raw_value"),
                                QStringLiteral("rawValue"), QStringLiteral("output_value"),
                                QStringLiteral("code"), QStringLiteral("key")}) {
            if (!object.value(key).isUndefined()) {
                value = normalizedEnumScalar(object.value(key));
                break;
            }
        }
        if (label.isEmpty() && !value.isUndefined()) label = value.toVariant().toString();
        if (label.isEmpty() || value.isUndefined() || value.isNull()) return {};
        return {{QStringLiteral("label"), label.trimmed()}, {QStringLiteral("value"), value}};
    }
    if (!raw.isString()) return {};
    const QString text = raw.toString().trimmed();
    if (text.isEmpty()) return {};
    for (const auto &separator : {QStringLiteral("//"), QStringLiteral("="),
                                  QStringLiteral(":"), QStringLiteral("：")}) {
        const int index = text.indexOf(separator);
        if (index < 0) continue;
        const QString left = text.left(index).trimmed();
        const QString right = text.mid(index + separator.size()).trimmed();
        bool leftOk = false;
        const qlonglong leftNumber = left.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)
            ? left.mid(2).toLongLong(&leftOk, 16) : left.toLongLong(&leftOk, 10);
        if (leftOk && !right.isEmpty())
            return {{QStringLiteral("label"), right}, {QStringLiteral("value"), leftNumber}};
        bool rightOk = false;
        const qlonglong rightNumber = right.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)
            ? right.mid(2).toLongLong(&rightOk, 16) : right.toLongLong(&rightOk, 10);
        if (rightOk && !left.isEmpty())
            return {{QStringLiteral("label"), left}, {QStringLiteral("value"), rightNumber}};
    }
    return {};
}

QJsonArray normalizedEnumEntries(const FieldDefinition &field) {
    if (canonicalInputDataType(field.inputType) == QStringLiteral("指令组合")) {
        // Combination values are byte strings, including one-byte "01".
        // Numeric enum normalization would lose their width and leading zeros.
        return field.inputOptions;
    }
    QJsonArray source = field.inputOptions;
    if (source.isEmpty()) {
        for (auto it = field.enumValues.constBegin(); it != field.enumValues.constEnd(); ++it) {
            const QJsonValue keyValue = normalizedEnumScalar(QJsonValue(it.key()));
            const QJsonValue mappedValue = normalizedEnumScalar(it.value());
            // Accept both label->raw (VTC canonical/legacy) and raw->label
            // maps found in imported protocol documents.
            const bool keyIsNumeric = keyValue.isDouble();
            const bool valueIsNumeric = mappedValue.isDouble();
            source.append(keyIsNumeric && !valueIsNumeric
                ? QJsonObject{{QStringLiteral("label"), mappedValue.toString()},
                              {QStringLiteral("value"), keyValue}}
                : QJsonObject{{QStringLiteral("label"), it.key()},
                              {QStringLiteral("value"), mappedValue}});
        }
    }
    QJsonArray result;
    QSet<QString> seen;
    for (const auto &raw : source) {
        QJsonObject entry = normalizedEnumEntry(raw);
        if (entry.isEmpty()) continue;
        // The same raw->label spelling can arrive as an array of objects
        // (`{label:"0", value:"SAFE"}`), not only as a map. Normalize it
        // to the canonical label->raw shape as well.
        const QJsonValue labelValue = normalizedEnumScalar(entry.value(QStringLiteral("label")));
        const QJsonValue rawValue = normalizedEnumScalar(entry.value(QStringLiteral("value")));
        if (labelValue.isDouble() && !rawValue.isDouble()) {
            entry.insert(QStringLiteral("label"), entry.value(QStringLiteral("value")).toString());
            entry.insert(QStringLiteral("value"), labelValue);
        }
        // QJsonValue has no stable generic stringifier; the label plus the
        // compact value text is sufficient for the small editor option lists.
        const QString stableKey = entry.value(QStringLiteral("label")).toString()
            + QStringLiteral("\x1f") + entry.value(QStringLiteral("value")).toVariant().toString();
        if (seen.contains(stableKey)) continue;
        seen.insert(stableKey);
        result.append(entry);
    }
    return result;
}

int normalizedBitNumber(const QJsonObject &object, const QStringList &keys, int fallback) {
    for (const auto &key : keys) {
        const QJsonValue value = object.value(key);
        if (value.isDouble()) return value.toInt(fallback);
        QString text = value.toString().trimmed();
        if (text.startsWith(QStringLiteral("D"), Qt::CaseInsensitive)) text.remove(0, 1);
        bool ok = false;
        const int number = text.toInt(&ok, 10);
        if (ok) return number;
    }
    return fallback;
}

QJsonArray normalizedBitItems(const FieldDefinition &field) {
    QJsonArray result;
    int index = 0;
    for (const auto &raw : field.bitItems) {
        if (!raw.isObject()) { ++index; continue; }
        const QJsonObject original = raw.toObject();
        QJsonObject item = original;
        const int high = normalizedBitNumber(original,
            {QStringLiteral("high_bit"), QStringLiteral("start_high_bit"), QStringLiteral("startHigBit"),
             QStringLiteral("_StartHigBit"), QStringLiteral("high")}, -1);
        const int low = normalizedBitNumber(original,
            {QStringLiteral("low_bit"), QStringLiteral("end_low_bit"), QStringLiteral("endLowBit"),
             QStringLiteral("_EndLowBit"), QStringLiteral("low")}, -1);
        if (high >= 0) item.insert(QStringLiteral("high_bit"), high);
        if (low >= 0) item.insert(QStringLiteral("low_bit"), low);
        QString name = original.value(QStringLiteral("name")).toString(
            original.value(QStringLiteral("label")).toString(original.value(QStringLiteral("id")).toString()));
        if (name.trimmed().isEmpty()) name = QStringLiteral("位域%1").arg(index + 1);
        item.insert(QStringLiteral("name"), name.trimmed());
        QJsonArray candidates;
        QJsonObject candidateMap;
        for (const auto &key : {QStringLiteral("candidate_values"), QStringLiteral("values"),
                                QStringLiteral("list_values"), QStringLiteral("_ListPysContent"),
                                QStringLiteral("options")}) {
            const QJsonValue candidateValue = original.value(key);
            candidates = candidateValue.toArray();
            if (!candidates.isEmpty()) break;
            candidateMap = candidateValue.toObject();
            if (!candidateMap.isEmpty()) break;
        }
        FieldDefinition optionField;
        optionField.inputOptions = candidates;
        optionField.enumValues = candidateMap;
        auto entries = normalizedEnumEntries(optionField);
        // JSON numbers above 2^53-1 are lossy in the browser. Retain exact
        // integer candidates for 64-bit fields through reopening and editing.
        for (int i = 0; i < entries.size(); ++i) {
            auto candidate = entries.at(i).toObject();
            const auto integer = candidate.value(QStringLiteral("value")).toInteger(-1);
            if (integer > 9007199254740991LL) {
                candidate.insert(QStringLiteral("value"), QStringLiteral("0x") + QString::number(integer, 16).toUpper());
                entries[i] = candidate;
            }
        }
        item.insert(QStringLiteral("candidate_values"), entries);
        result.append(item);
        ++index;
    }
    return result;
}

PlatformEndpoint endpointFromJson(const QJsonObject &json, const PlatformEndpoint &fallback) {
    PlatformEndpoint out = fallback;
    out.standardHost = json.value("standard_host").toString(out.standardHost);
    const int standardPort = json.value("standard_port").toInt(out.standardPort);
    out.standardPort = standardPort >= 1 && standardPort <= 65535 ? quint16(standardPort) : 0;
    out.dynamicsHost = json.value("dynamics_host").toString(out.dynamicsHost);
    const int dynamicsPort = json.value("dynamics_port").toInt(out.dynamicsPort);
    out.dynamicsPort = dynamicsPort >= 1 && dynamicsPort <= 65535 ? quint16(dynamicsPort) : 0;
    out.wrapStandard = json.value("wrap_standard").toBool(out.wrapStandard);
    return out;
}

bool isEditablePacketHeader(const FieldDefinition &field) {
    return field.packetRole == QLatin1String(CcsdsPusPacketRole::ServiceType)
        || field.packetRole == QLatin1String(CcsdsPusPacketRole::ServiceSubtype)
        || field.packetRole == QLatin1String(CcsdsPusPacketRole::DestinationAddress);
}

QJsonObject fieldJson(const FieldDefinition &field) {
    const QString inputType = resolvedInputDataType(field);
    const QString derivedOutputType = resolvedOutputDataType(field);
    // Raw input always encodes directly as bytes, but keep a historical wire
    // type alias when one was supplied so legacy import metadata round-trips.
    const QString historicalRawOutputType = canonicalOutputDataType(field.outputType);
    const QString outputType = inputType == QStringLiteral("原码")
        && !historicalRawOutputType.isEmpty() && historicalRawOutputType != QStringLiteral("值")
        ? historicalRawOutputType : derivedOutputType;
    const QString remark = resolvedRemark(field);
    const QJsonArray inputOptions = normalizedEnumEntries(field);
    QJsonArray bitItems = normalizedBitItems(field);
    for (int index = 0; index < bitItems.size(); ++index) {
        if (!bitItems.at(index).isObject()) continue;
        QJsonObject item = bitItems.at(index).toObject();
        item.remove(QStringLiteral("selected_index"));
        item.remove(QStringLiteral("selectedIndex"));
        item.remove(QStringLiteral("selected_value"));
        bitItems[index] = item;
    }
    QString compatibilityType = outputType;
    if (compatibilityType.endsWith(QStringLiteral("Inv"))) compatibilityType.chop(3);
    if (compatibilityType == QStringLiteral("值")) compatibilityType = QStringLiteral("raw");
    else if (compatibilityType == QStringLiteral("uint08")) compatibilityType = QStringLiteral("uint8");
    else if (compatibilityType == QStringLiteral("sint08")) compatibilityType = QStringLiteral("int8");
    QJsonObject compatibilityEnum;
    for (const auto &option : inputOptions) if (option.isObject()) {
        const auto object = option.toObject();
        const QString label = object.value(QStringLiteral("label")).toString();
        if (!label.isEmpty() && !object.value(QStringLiteral("value")).isUndefined())
            compatibilityEnum.insert(label, object.value(QStringLiteral("value")));
    }
    const bool checksumField = inputType == QStringLiteral("校验和") || inputType == QStringLiteral("自动长度");
    const QString persistedByteOrder = inputType == QStringLiteral("自动长度") ? field.computedLength.byteOrder : checksumField && !field.checksum.byteOrder.isEmpty()
        ? field.checksum.byteOrder.toLower() : field.byteOrder.toLower();
    QJsonObject out{{"name", field.name}, {"description", remark}, {"remark", remark},
                    {"input_type", inputType},
                    {"output_type", outputType},
                    {"input_options", inputOptions}, {"enum_entries", inputOptions},
                    {"bit_items", bitItems},
                    // Compatibility keys are intentionally emitted as aliases;
                    // output_type is derived from input_type for new numeric
                    // fields and remains readable by older consumers.
                    {"input_mode", field.inputMode}, {"type", compatibilityType},
                     {"byte_order", persistedByteOrder == QStringLiteral("little") ? QStringLiteral("little") : QStringLiteral("big")}, {"unit", field.unit},
                     {"required", inputType == QStringLiteral("自动长度") ? false : field.required}, {"enum", compatibilityEnum},
                     {"memory_role", field.memoryRole.isEmpty() ? QStringLiteral("none") : field.memoryRole}};
    if (!field.packetRole.isEmpty()) {
        out.insert(QStringLiteral("packet_role"), field.packetRole);
        out.insert(QStringLiteral("packet_bit_offset"), field.packetBitOffset);
        out.insert(QStringLiteral("packet_bit_width"), field.packetBitWidth);
        out.insert(QStringLiteral("packet_fixed_value_configured"), field.packetFixedValueConfigured);
        if (field.packetFieldAutomatic) out.insert(QStringLiteral("packet_field_automatic"), true);
    }
    // A command catalog is a protocol definition, not a command instance.
    // Do not serialize ordinary input/output/default values or bit selections
    // back into the definition. Fixed protocol constants remain definition
    // data and therefore keep their explicit fixed_value.
    if (field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) == 0
        && !field.packetFieldAutomatic
        && (field.packetRole.isEmpty() || field.packetFixedValueConfigured))
        out.insert(QStringLiteral("fixed_value"), field.fixedValue);
    if (!qFuzzyCompare(field.scale, 1.0)) out[QStringLiteral("scale")] = field.scale;
    if (!qFuzzyIsNull(field.offset)) out[QStringLiteral("offset")] = field.offset;
    if (field.hasMin) out["min"] = field.minimum;
    if (field.hasMax) out["max"] = field.maximum;
    if (!field.metadata.isEmpty()) out[QStringLiteral("metadata")] = field.metadata;
    // Explicit protocol defaults are distinct from the last command instance's
    // input_value, which must still never leak back into a definition.
    if (field.metadata.contains(QStringLiteral("definition_default")))
        out[QStringLiteral("definition_default")] = field.metadata.value(QStringLiteral("definition_default"));
    if (inputType == QStringLiteral("校验和") || !field.checksum.algorithm.trimmed().isEmpty()
        || !field.checksum.startField.trimmed().isEmpty() || !field.checksum.endField.trimmed().isEmpty()
        || field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
        const bool packetChecksum = field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum);
        out[QStringLiteral("checksum")] = QJsonObject{
            {QStringLiteral("algorithm"), field.checksum.algorithm.isEmpty() ? (packetChecksum ? QStringLiteral("unconfigured") : QStringLiteral("sum")) : field.checksum.algorithm},
            {QStringLiteral("start_field"), packetChecksum && field.checksum.startField.isEmpty() ? QStringLiteral("packet[0]") : field.checksum.startField},
            {QStringLiteral("end_field"), packetChecksum && field.checksum.endField.isEmpty() ? QStringLiteral("payload[last]") : field.checksum.endField},
            {QStringLiteral("result_type"), field.checksum.resultType.isEmpty() ? (packetChecksum ? QStringLiteral("uint16") : QStringLiteral("uint8")) : field.checksum.resultType},
            {QStringLiteral("byte_order"), field.checksum.byteOrder.isEmpty() ? QStringLiteral("big") : field.checksum.byteOrder}
        };
    }
    if (field.packetInitialValueConfigured && isEditablePacketHeader(field)) {
        const auto initial = !field.inputValue.isUndefined() ? field.inputValue : field.defaultValue;
        if (!initial.isUndefined() && !initial.isNull()) out[QStringLiteral("initial_value")] = initial;
    }
    if (inputType == QStringLiteral("自动长度")) out.insert(QStringLiteral("computed_length"), QJsonObject{
        {QStringLiteral("start_field"), field.computedLength.startField}, {QStringLiteral("end_field"), field.computedLength.endField},
        {QStringLiteral("result_type"), field.computedLength.resultType}, {QStringLiteral("byte_order"), field.computedLength.byteOrder}});
    return out;
}

FieldDefinition fieldFromJson(const QJsonObject &json) {
    FieldDefinition field;
    const QJsonObject legacy = json.value(QStringLiteral("legacy")).toObject();
    const auto firstValue = [&json, &legacy](const QStringList &keys) {
        for (const QString &key : keys) {
            if (json.contains(key)) return json.value(key);
            if (legacy.contains(key)) return legacy.value(key);
        }
        return QJsonValue(QJsonValue::Undefined);
    };
    field.name = json.value("name").toString();
    field.description = json.value("description").toString();
    field.remark = json.contains("remark") ? json.value("remark").toString() : field.description;
    field.inputMode = json.value("input_mode").toString("parameter");
    const QString legacyType = json.value("type").toString("uint8");
    field.type = legacyType;
    const QJsonValue byteOrderValue = firstValue({QStringLiteral("byte_order"), QStringLiteral("byteOrder")});
    const bool hasByteOrder = !byteOrderValue.isUndefined() && !byteOrderValue.toString().trimmed().isEmpty();
    field.byteOrder = hasByteOrder ? byteOrderValue.toString() : QStringLiteral("big");
    field.unit = json.value("unit").toString();
    field.defaultValue = json.contains("default") ? json.value("default") : QJsonValue(QJsonValue::Undefined);
    field.fixedValue = json.contains("fixed_value") ? json.value("fixed_value") : QJsonValue(0);
    field.scale = json.value("scale").toDouble(1.0);
    field.offset = json.value("offset").toDouble(0.0);
    field.required = json.value("required").toBool(true);
    field.hasMin = json.contains("min");
    field.minimum = json.value("min").toDouble();
    field.hasMax = json.contains("max");
    field.maximum = json.value("max").toDouble();
    field.enumValues = json.value("enum").toObject();
    field.metadata = json.value(QStringLiteral("metadata")).toObject();
    field.packetRole = json.value(QStringLiteral("packet_role")).toString().trimmed();
    field.packetBitOffset = json.value(QStringLiteral("packet_bit_offset")).toInt(-1);
    field.packetBitWidth = json.value(QStringLiteral("packet_bit_width")).toInt(0);
    field.packetFixedValueConfigured = json.contains(QStringLiteral("packet_fixed_value_configured"))
        ? json.value(QStringLiteral("packet_fixed_value_configured")).toBool() : field.packetRole.isEmpty();
    if (!field.packetFixedValueConfigured) field.fixedValue = QJsonValue(QJsonValue::Undefined);
    field.packetFieldAutomatic = json.value(QStringLiteral("packet_field_automatic")).toBool(false);
    if (json.contains(QStringLiteral("definition_default"))) {
        if (json.value(QStringLiteral("definition_default")).isNull()) field.metadata.remove(QStringLiteral("definition_default"));
        else field.metadata[QStringLiteral("definition_default")] = json.value(QStringLiteral("definition_default"));
    }
    const auto checksum = json.value(QStringLiteral("checksum")).toObject();
    field.checksum.algorithm = checksum.value(QStringLiteral("algorithm")).toString().trimmed().toLower();
    field.checksum.startField = checksum.value(QStringLiteral("start_field")).toString().trimmed();
    field.checksum.endField = checksum.value(QStringLiteral("end_field")).toString().trimmed();
    field.checksum.resultType = checksum.value(QStringLiteral("result_type")).toString().trimmed().toLower();
    if (field.checksum.resultType == QStringLiteral("uint08")) field.checksum.resultType = QStringLiteral("uint8");
    field.checksum.byteOrder = checksum.value(QStringLiteral("byte_order")).toString().trimmed().toLower();
    if (field.checksum.byteOrder.isEmpty()) field.checksum.byteOrder = QStringLiteral("big");
    const QJsonObject computedLength = json.value(QStringLiteral("computed_length")).toObject();
    field.computedLength = {computedLength.value(QStringLiteral("start_field")).toString(),
        computedLength.value(QStringLiteral("end_field")).toString(),
        computedLength.value(QStringLiteral("result_type")).toString(QStringLiteral("uint16")),
        computedLength.value(QStringLiteral("byte_order")).toString(QStringLiteral("big"))};
    const QJsonValue inputTypeValue = firstValue({QStringLiteral("input_type"), QStringLiteral("inputDataType"), QStringLiteral("input_data_type")});
    field.inputType = !inputTypeValue.isUndefined() ? canonicalInputDataType(inputTypeValue.toString()) : QString();
    field.inputValue = firstValue({QStringLiteral("input_value"), QStringLiteral("inputValue")});
    if (json.contains(QStringLiteral("initial_value"))) {
        field.packetInitialValueConfigured = true;
        field.inputValue = json.value(QStringLiteral("initial_value"));
        field.defaultValue = field.inputValue;
    }
    // output_type is accepted as a historical compatibility field. It is
    // normalized below after input_type has been resolved, so numeric
    // input_type remains the single source of truth for new definitions.
    const QJsonValue outputTypeValue = firstValue({QStringLiteral("output_type"), QStringLiteral("outputDataType"), QStringLiteral("output_data_type")});
    field.outputType = !outputTypeValue.isUndefined() ? canonicalOutputDataType(outputTypeValue.toString()) : QString();
    field.outputValue = firstValue({QStringLiteral("output_value"), QStringLiteral("outputValue")});
    const QJsonValue inputOptionsValue = json.value("input_options");
    field.inputOptions = inputOptionsValue.toArray();
    // The editor can intentionally clear a header list. Do not revive stale
    // compatibility aliases from an older snapshot when the list was edited.
    const bool explicitOptions = isEditablePacketHeader(field) && inputOptionsValue.isArray()
        && (field.metadata.value("header_options_configured").toBool()
            || (field.packetRole == QLatin1String(CcsdsPusPacketRole::DestinationAddress)
                && field.metadata.value("destination_options_configured").toBool()));
    if (explicitOptions) field.enumValues = {};
    else if (field.inputOptions.isEmpty()) {
        const QJsonValue enumEntriesValue = json.value("enum_entries");
        field.inputOptions = enumEntriesValue.toArray();
        if (field.inputOptions.isEmpty() && inputOptionsValue.isObject() && field.enumValues.isEmpty())
            field.enumValues = inputOptionsValue.toObject();
        if (field.inputOptions.isEmpty() && enumEntriesValue.isObject() && field.enumValues.isEmpty())
            field.enumValues = enumEntriesValue.toObject();
    }
    if (field.inputOptions.isEmpty() && !field.enumValues.isEmpty()) {
        for (auto it = field.enumValues.constBegin(); it != field.enumValues.constEnd(); ++it)
            field.inputOptions.append(QJsonObject{{"label", it.key()}, {"value", it.value()}});
    }
    field.bitItems = json.value("bit_items").toArray();
    if (field.bitItems.isEmpty()) field.bitItems = json.value("bitItems").toArray();
    field.inputOptions = normalizedEnumEntries(field);
    field.bitItems = normalizedBitItems(field);
    if (field.inputType.isEmpty()) {
        if (field.inputMode.compare(QStringLiteral("raw"), Qt::CaseInsensitive) == 0 || legacyType == QStringLiteral("raw"))
            field.inputType = QStringLiteral("原码");
        else if (!field.enumValues.isEmpty()) field.inputType = QStringLiteral("对查值");
        else {
            const QString inferred = canonicalInputDataType(legacyType);
            field.inputType = isInputDataType(inferred) ? inferred : QStringLiteral("值");
        }
    }
    // Older canonical JSON used output_type/outputDataType as the only place
    // to record little endian. Infer it only when byte_order is absent; once
    // the explicit byte_order field exists, the visible byte-order setting is
    // authoritative even if a stale output_type alias is also present.
    if (!hasByteOrder && field.outputType.endsWith(QStringLiteral("Inv")))
        field.byteOrder = QStringLiteral("little");
    const QString historicalOutputType = field.outputType;
    const QString derivedOutputType = resolvedOutputDataType(field);
    field.outputType = field.inputType == QStringLiteral("原码")
        && !historicalOutputType.isEmpty() && historicalOutputType != QStringLiteral("值")
        ? historicalOutputType : derivedOutputType;
    if (field.inputValue.isUndefined()) {
        field.inputValue = field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) == 0
            ? field.fixedValue : field.defaultValue;
    }
    if (field.defaultValue.isUndefined() && !field.inputValue.isUndefined()
        && field.inputType != QStringLiteral("校验和")) field.defaultValue = field.inputValue;
    // Keep old runtime users coherent until their call sites are migrated.
    field.description = field.remark;
    if (field.inputType == QStringLiteral("原码") && field.inputMode != QStringLiteral("fixed"))
        field.inputMode = QStringLiteral("raw");
    field.type = field.outputType == QStringLiteral("值") ? QStringLiteral("raw") : field.outputType;
    if (field.type.endsWith(QStringLiteral("Inv"))) field.type.chop(3);
    if (field.type == QStringLiteral("uint08")) field.type = QStringLiteral("uint8");
    if (field.type == QStringLiteral("sint08")) field.type = QStringLiteral("int8");
    if (!hasByteOrder)
        field.byteOrder = field.outputType.endsWith(QStringLiteral("Inv")) ? QStringLiteral("little") : QStringLiteral("big");
    if (field.inputType == QStringLiteral("对查值") || !field.inputOptions.isEmpty()) {
        field.enumValues = {};
        for (const auto &option : field.inputOptions) {
            if (!option.isObject()) continue;
            const auto object = option.toObject();
            const QString label = object.value(QStringLiteral("label")).toString(object.value(QStringLiteral("name")).toString());
            const QJsonValue optionValue = object.value(QStringLiteral("value"));
            if (!label.isEmpty() && !optionValue.isUndefined()) field.enumValues.insert(label, optionValue);
        }
    }
    field.memoryRole = json.value("memory_role").toString(QStringLiteral("none")).trimmed().toLower();
    if (field.memoryRole.isEmpty()) field.memoryRole = QStringLiteral("none");
    if (field.inputType == QStringLiteral("校验和")) {
        field.inputMode = QStringLiteral("parameter");
        field.inputValue = QJsonValue(QJsonValue::Undefined);
        field.defaultValue = QJsonValue(QJsonValue::Undefined);
        field.outputValue = QJsonValue(QJsonValue::Undefined);
        if (field.checksum.algorithm.isEmpty()) field.checksum.algorithm = QStringLiteral("sum");
        if (field.checksum.resultType.isEmpty()) {
            const QString output = resolvedOutputDataType(field);
            field.checksum.resultType = output.startsWith(QStringLiteral("uint16"))
                ? QStringLiteral("uint16") : QStringLiteral("uint8");
        }
    }
    if (field.inputType == QStringLiteral("自动长度")) {
        field.inputValue = QJsonValue(QJsonValue::Undefined); field.defaultValue = QJsonValue(QJsonValue::Undefined);
        field.outputValue = QJsonValue(QJsonValue::Undefined); field.inputMode = QStringLiteral("parameter");
    }
    if (field.metadata.contains(QStringLiteral("definition_default")) && field.inputType != QStringLiteral("自动长度") && field.inputType != QStringLiteral("校验和") && field.inputMode != QStringLiteral("fixed") && !field.packetInitialValueConfigured) {
        field.defaultValue = field.metadata.value(QStringLiteral("definition_default"));
        field.inputValue = field.defaultValue;
    }
    return field;
}

bool migrateLegacyAuxChecksum(CommandDefinition *command, QString *error) {
    if (!command) return false;
    if (command->auxChecksumStartField == 0 && command->auxChecksumEndField == 0
        && command->auxChecksumOutputField == 0) return true;
    const int start = command->auxChecksumStartField - 1;
    const int end = command->auxChecksumEndField - 1;
    const int output = command->auxChecksumOutputField - 1;
    if (start < 0 || end < start || output < 0 || end >= command->fields.size()
        || output >= command->fields.size() || end >= output) {
        if (error) *error = QStringLiteral("旧 aux_checksum 字段索引无效");
        return false;
    }
    auto &field = command->fields[output];
    if (canonicalInputDataType(field.inputType) != QStringLiteral("校验和")) {
        QString outputType = resolvedOutputDataType(field).toLower();
        if (outputType.endsWith(QStringLiteral("inv"))) outputType.chop(3);
        if (outputType == QStringLiteral("uint08")) field.checksum.resultType = QStringLiteral("uint8");
        else if (outputType == QStringLiteral("uint16")) field.checksum.resultType = QStringLiteral("uint16");
        else {
            if (error) *error = QStringLiteral("旧 aux_checksum 输出字段必须是 uint8 或 uint16");
            return false;
        }
        // The legacy CommandEncoder always wrote a two-byte aux checksum in
        // big-endian order, even when the output field itself was little-endian.
        field.checksum.byteOrder = QStringLiteral("big");
        field.checksum.algorithm = QStringLiteral("sum");
        field.checksum.startField = command->fields.at(start).name;
        field.checksum.endField = command->fields.at(end).name;
        field.inputType = QStringLiteral("校验和");
        field.inputMode = QStringLiteral("parameter");
        field.inputValue = QJsonValue(QJsonValue::Undefined);
        field.defaultValue = QJsonValue(QJsonValue::Undefined);
        field.outputValue = QJsonValue(QJsonValue::Undefined);
    }
    const QString validationBeforeClear = field.name;
    if (!validateChecksumDefinition(*command, output, error)) {
        if (error && error->isEmpty()) *error = QStringLiteral("旧 aux_checksum 无法转换为字段级校验和：%1").arg(validationBeforeClear);
        return false;
    }
    command->auxChecksumStartField = 0;
    command->auxChecksumEndField = 0;
    command->auxChecksumOutputField = 0;
    return true;
}

namespace {
struct CcsdsPusHeaderFieldSpec {
    const char *role;
    const char *displayName;
    const char *type;
    int bitOffset;
    int bitWidth;
    bool parameter;
    bool zeroFixed;
    bool automatic;
};

const std::array<CcsdsPusHeaderFieldSpec, 17> &ccsdsPusHeaderSpecs() {
    static const std::array<CcsdsPusHeaderFieldSpec, 17> specs{{
        {CcsdsPusPacketRole::PacketVersion, "包版本号", "uint8", 0, 3, false, false, false},
        {CcsdsPusPacketRole::PacketType, "包类型", "uint8", 3, 1, false, false, false},
        {CcsdsPusPacketRole::SecondaryHeaderFlag, "副导头标志", "uint8", 4, 1, false, false, false},
        {CcsdsPusPacketRole::PrimaryApid, "主导头APID", "uint16", 5, 11, false, false, false},
        {CcsdsPusPacketRole::SequenceFlags, "序列标志", "uint8", 16, 2, false, false, false},
        {CcsdsPusPacketRole::SequenceCount, "包序列计数", "uint16", 18, 14, false, true, false},
        {CcsdsPusPacketRole::PacketDataLength, "包数据长度", "uint16", 32, 16, false, false, true},
        {CcsdsPusPacketRole::PusVersion, "PUS版本号", "uint8", 48, 4, false, false, false},
        {CcsdsPusPacketRole::PusFlags, "标志位", "uint8", 52, 4, false, false, false},
        {CcsdsPusPacketRole::ServiceType, "业务类型", "uint8", 56, 8, true, false, false},
        {CcsdsPusPacketRole::ServiceSubtype, "业务子类型", "uint8", 64, 8, true, false, false},
        {CcsdsPusPacketRole::PacketCounter, "包计数器", "uint8", 72, 8, false, true, false},
        {CcsdsPusPacketRole::Spare, "空闲", "uint8", 80, 5, false, true, false},
        {CcsdsPusPacketRole::SecondaryApid, "第二个APID", "uint16", 85, 11, false, true, false},
        {CcsdsPusPacketRole::SourceAddress, "源地址", "uint16", 96, 16, false, true, false},
        {CcsdsPusPacketRole::DestinationAddress, "目的地址", "uint16", 112, 16, true, false, false},
        {CcsdsPusPacketRole::PacketChecksum, "校验和", "uint16", -1, 16, false, false, true}
    }};
    return specs;
}
} // namespace

void appendUnsigned(QByteArray *output, quint64 value, int size, bool little) {
    QByteArray bytes(size, 0);
    for (int i = 0; i < size; ++i) {
        const int index = little ? i : size - 1 - i;
        bytes[index] = char((value >> (8 * i)) & 0xff);
    }
    output->append(bytes);
}

bool calculateFieldChecksum(const FieldChecksumDefinition &definition,
                            const CommandDefinition &command, const QByteArray &header,
                            const QList<QByteArray> &fieldChunks,
                            const QList<int> &chunkFieldIndices,
                            int checksumFieldIndex, QByteArray *output,
                            quint64 *value, QString *error) {
    const auto &fields = command.fields;
    if (!output || !value || checksumFieldIndex < 0 || checksumFieldIndex >= fields.size()) {
        if (error) *error = QStringLiteral("字段级校验和上下文无效");
        return false;
    }
    const auto range = wireRange(command, definition.startField, definition.endField);
    if (!range.valid || range.last >= checksumFieldIndex || range.headerFrom + range.headerSize > header.size()) {
        if (error) *error = QStringLiteral("%1：校验和覆盖范围无效").arg(fields.at(checksumFieldIndex).name);
        return false;
    }
    bool invert = false;
    const auto kind = fieldSumKind(definition.algorithm, &invert);
    if (kind == FieldSum::Invalid) {
        if (error) *error = QStringLiteral("%1：不支持的字段校验算法 %2").arg(fields.at(checksumFieldIndex).name, definition.algorithm);
        return false;
    }
    QString resultType = definition.resultType.trimmed().toLower();
    if (resultType == QStringLiteral("uint08")) resultType = QStringLiteral("uint8");
    if (resultType != QStringLiteral("uint8") && resultType != QStringLiteral("uint16")) {
        if (error) *error = QStringLiteral("%1：校验和结果类型只能是 uint8 或 uint16").arg(fields.at(checksumFieldIndex).name);
        return false;
    }
    const QString byteOrder = definition.byteOrder.trimmed().toLower();
    if (byteOrder != QStringLiteral("big") && byteOrder != QStringLiteral("little")) {
        if (error) *error = QStringLiteral("%1：校验和字节序只能是 big 或 little").arg(fields.at(checksumFieldIndex).name);
        return false;
    }
    quint16 sum = 0;
    CkPairAccumulator pair;
    int highByte = -1;
    auto accumulate = [&](const QByteArray &chunk) {
        for (const char byte : chunk) {
            if (kind == FieldSum::Bytes) {
                sum = quint16(sum + quint8(byte));
            } else if (kind == FieldSum::BigEndianWords) {
                // Pair consecutive wire bytes, including across field boundaries.
                if (highByte < 0) highByte = quint8(byte);
                else {
                    sum = quint16(sum + (highByte << 8) + quint8(byte));
                    highByte = -1;
                }
            } else {
                pair.add(quint8(byte));
            }
        }
    };
    if (range.headerSize) accumulate(header.mid(range.headerFrom, range.headerSize));
    for (int chunkIndex = 0; chunkIndex < fieldChunks.size(); ++chunkIndex) {
        const int index = chunkFieldIndices.at(chunkIndex);
        if (index >= range.first && index <= range.last) accumulate(fieldChunks.at(chunkIndex));
    }
    if (highByte >= 0) {
        if (error) *error = QStringLiteral("%1：按 16 位字累加时，校验范围的字节数必须为偶数。").arg(fields.at(checksumFieldIndex).name);
        return false;
    }
    if (kind == FieldSum::CkPair) sum = pair.result();
    if (invert) sum = quint16(~sum);
    *value = resultType == QStringLiteral("uint8") ? (sum & 0xff) : sum;
    output->clear();
    if (resultType == QStringLiteral("uint8")) output->append(char(*value));
    else appendUnsigned(output, *value, 2, byteOrder == QStringLiteral("little"));
    return true;
}

QString targetFor(const CommandDefinition &command, const AppConfig &config) {
    const PlatformEndpoint &endpoint = config.environment == "HARD" ? config.hard : config.soft;
    return command.targetType == "dynamics"
        ? QString("%1:%2").arg(endpoint.dynamicsHost).arg(endpoint.dynamicsPort)
        : QString("%1:%2").arg(endpoint.standardHost).arg(endpoint.standardPort);
}

} // namespace

bool MemoryProtocolTemplate::isMemoryGenerator(const QString &generatorType) {
    const QString normalized = generatorType.trimmed().toLower();
    return normalized == QStringLiteral("memory_write")
        || normalized == QStringLiteral("memory_dump");
}

QList<FieldDefinition> MemoryProtocolTemplate::canonicalFields(const QString &generatorType) {
    const QString normalized = generatorType.trimmed().toLower();
    const auto canonicalize = [](QList<FieldDefinition> fields) {
        for (auto &field : fields) {
            field.inputType = canonicalInputDataType(field.inputMode == QStringLiteral("raw") ? QStringLiteral("原码") : field.type);
            field.inputValue = field.inputMode == QStringLiteral("fixed") ? field.fixedValue : field.defaultValue;
            field.outputType = canonicalOutputDataType(field.type);
            field.outputValue = field.inputValue;
        }
        return fields;
    };
    if (normalized == QStringLiteral("memory_write")) {
        FieldDefinition count;
        count.name = QStringLiteral("参数个数");
        count.type = QStringLiteral("uint8");
        count.byteOrder = QStringLiteral("big");
        count.inputMode = QStringLiteral("parameter");
        count.memoryRole = QStringLiteral("write_count");
        count.defaultValue = QJsonValue(0);
        count.required = true;

        FieldDefinition address;
        address.name = QStringLiteral("数据单元地址");
        address.type = QStringLiteral("uint32");
        address.byteOrder = QStringLiteral("big");
        address.inputMode = QStringLiteral("parameter");
        address.memoryRole = QStringLiteral("write_address");
        address.defaultValue = QJsonValue(0);
        address.required = true;

        FieldDefinition data;
        data.name = QStringLiteral("数据单元数据");
        data.type = QStringLiteral("uint32");
        data.byteOrder = QStringLiteral("big");
        data.inputMode = QStringLiteral("parameter");
        data.memoryRole = QStringLiteral("write_data");
        data.defaultValue = QJsonValue(0);
        data.required = true;
        return canonicalize({count, address, data});
    }
    if (normalized == QStringLiteral("memory_dump")) {
        FieldDefinition address;
        address.name = QStringLiteral("起始地址");
        address.type = QStringLiteral("uint32");
        address.byteOrder = QStringLiteral("big");
        address.inputMode = QStringLiteral("parameter");
        address.memoryRole = QStringLiteral("dump_address");
        address.defaultValue = QJsonValue(0);
        address.required = true;

        FieldDefinition length;
        length.name = QStringLiteral("下卸长度");
        length.type = QStringLiteral("uint16");
        length.byteOrder = QStringLiteral("big");
        length.inputMode = QStringLiteral("parameter");
        length.memoryRole = QStringLiteral("dump_length");
        length.defaultValue = QJsonValue(0);
        length.required = true;

        FieldDefinition fill;
        fill.name = QStringLiteral("填充");
        fill.type = QStringLiteral("uint8");
        fill.byteOrder = QStringLiteral("big");
        fill.inputMode = QStringLiteral("fixed");
        fill.memoryRole = QStringLiteral("none");
        fill.defaultValue = QJsonValue(170);
        fill.fixedValue = QJsonValue(170);
        fill.required = true;
        return canonicalize({address, length, fill});
    }
    return {};
}

bool validateComputedLengthDefinition(const CommandDefinition &command, int fieldIndex, QString *error) {
    if (fieldIndex < 0 || fieldIndex >= command.fields.size()) return false;
    const auto &definition = command.fields.at(fieldIndex).computedLength;
    const auto fail = [&](const QString &message) { if (error) *error = message; return false; };
    if (!QStringList{"uint8", "uint16", "uint32"}.contains(definition.resultType)) return fail(QStringLiteral("自动长度结果类型只支持 uint8、uint16、uint32"));
    if (definition.byteOrder != QStringLiteral("big") && definition.byteOrder != QStringLiteral("little")) return fail(QStringLiteral("自动长度字节序无效"));
    const auto range = wireRange(command, definition.startField, definition.endField);
    if (!range.valid) return fail(QStringLiteral("自动长度的起始/结束字段不存在或顺序无效"));
    quint64 knownBytes = range.headerSize;
    for (int i = range.first; i <= range.last; ++i) {
        if (!command.fields.at(i).packetRole.isEmpty()) continue;
        QString wire = resolvedOutputDataType(command.fields.at(i)).toLower(); wire.remove("inv");
        if (wire == QStringLiteral("值")) continue;
        if (wire == QStringLiteral("uint08") || wire == QStringLiteral("sint08")) knownBytes += 1;
        else { bool ok = false; const int bits = wire.mid(wire.startsWith("float") ? 5 : 4).toInt(&ok); if (ok) knownBytes += bits / 8; }
    }
    const quint64 maximum = definition.resultType == "uint8" ? 255 : definition.resultType == "uint16" ? 65535 : quint64(0xffffffffu);
    if (knownBytes > maximum) return fail(QStringLiteral("自动长度范围的已知 wire width 超出结果类型范围"));
    if (error) error->clear(); return true;
}

bool validateBitItems(const QJsonArray &bitItems, int fieldWidthBits, QString *error) {
    if (fieldWidthBits <= 0 || fieldWidthBits > 64) {
        if (error) *error = QStringLiteral("按位编辑字段宽度必须在 1..64 bit 范围内");
        return false;
    }
    if (bitItems.isEmpty()) {
        if (error) *error = QStringLiteral("按位编辑至少需要一个有效位域");
        return false;
    }

    const std::function<bool(QString, quint64 *)> integerText = [&](QString text, quint64 *value) {
        text = text.trimmed();
        for (const QString &separator : {QStringLiteral("//"), QStringLiteral("="),
                                         QStringLiteral(":"), QStringLiteral("：")}) {
            const int index = text.indexOf(separator);
            if (index >= 0) {
                const QString left = text.left(index).trimmed();
                const QString right = text.mid(index + separator.size()).trimmed();
                if (integerText(left, value) || integerText(right, value)) return true;
                return false;
            }
        }
        if (text.startsWith(QChar('+'))) text.remove(0, 1);
        if (text.isEmpty() || text.startsWith(QChar('-'))) return false;
        bool ok = false;
        const quint64 parsed = text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)
            ? text.mid(2).toULongLong(&ok, 16) : text.toULongLong(&ok, 10);
        if (ok && value) *value = parsed;
        return ok;
    };
    const auto intMember = [](const QJsonObject &object, const QStringList &names, int fallback) {
        for (const QString &name : names) if (object.contains(name)) {
            const QJsonValue candidate = object.value(name);
            if (candidate.isDouble()) return candidate.toInt(fallback);
            QString text = candidate.toString().trimmed();
            if (text.startsWith(QStringLiteral("D"), Qt::CaseInsensitive)) text.remove(0, 1);
            bool ok = false;
            const int parsed = text.toInt(&ok, 10);
            if (ok) return parsed;
        }
        return fallback;
    };
    const auto candidateArray = [](const QJsonObject &object) {
        for (const QString &key : {QStringLiteral("candidate_values"), QStringLiteral("values"),
                                   QStringLiteral("_ListPysContent"), QStringLiteral("list_values")}) {
            const QJsonArray values = object.value(key).toArray();
            if (!values.isEmpty()) return values;
        }
        return QJsonArray{};
    };
    const auto candidateNumber = [&](const QJsonValue &candidate, quint64 *value) {
        if (candidate.isDouble()) {
            const double number = candidate.toDouble();
            if (!std::isfinite(number) || number < 0 || std::floor(number) != number) return false;
            if (number > static_cast<long double>(std::numeric_limits<quint64>::max())) return false;
            *value = static_cast<quint64>(number);
            return true;
        }
        if (candidate.isString()) return integerText(candidate.toString(), value);
        return false;
    };
    QSet<int> usedBits;
    int validItems = 0;
    for (int itemIndex = 0; itemIndex < bitItems.size(); ++itemIndex) {
        if (!bitItems.at(itemIndex).isObject()) {
            if (error) *error = QStringLiteral("第 %1 个位域必须是对象").arg(itemIndex + 1);
            return false;
        }
        const QJsonObject object = bitItems.at(itemIndex).toObject();
        const int high = intMember(object, {QStringLiteral("high_bit"), QStringLiteral("start_high_bit"),
                                            QStringLiteral("startHigBit"), QStringLiteral("_StartHigBit"), QStringLiteral("high")}, -1);
        const int low = intMember(object, {QStringLiteral("low_bit"), QStringLiteral("end_low_bit"),
                                           QStringLiteral("endLowBit"), QStringLiteral("_EndLowBit"), QStringLiteral("low")}, -1);
        if (high < low || low < 0 || high >= fieldWidthBits) {
            if (error) *error = QStringLiteral("第 %1 个位域范围无效：必须满足 0 <= low_bit <= high_bit < %2")
                                         .arg(itemIndex + 1).arg(fieldWidthBits);
            return false;
        }
        for (int bit = low; bit <= high; ++bit) {
            if (usedBits.contains(bit)) {
                if (error) *error = QStringLiteral("第 %1 个位域与已有位域重叠（D%2）").arg(itemIndex + 1).arg(bit);
                return false;
            }
            usedBits.insert(bit);
        }
        const QJsonArray candidates = candidateArray(object);
        const int itemWidth = high - low + 1;
        const quint64 maximum = itemWidth == 64 ? std::numeric_limits<quint64>::max()
                                                 : ((quint64(1) << itemWidth) - 1);
        for (int candidateIndex = 0; candidateIndex < candidates.size(); ++candidateIndex) {
            QJsonValue value = candidates.at(candidateIndex);
            if (value.isObject()) {
                const QJsonObject candidate = value.toObject();
                value = candidate.value(QStringLiteral("value"));
                if (value.isUndefined()) value = candidate.value(QStringLiteral("output_value"));
                if (value.isUndefined()) value = candidate.value(QStringLiteral("raw"));
                if (value.isUndefined()) value = candidate.value(QStringLiteral("code"));
            }
            quint64 number = 0;
            if (!candidateNumber(value, &number) || number > maximum) {
                if (error) *error = QStringLiteral("第 %1 个位域的候选值 %2 超出 %3 bit 可表示范围")
                                             .arg(itemIndex + 1).arg(candidateIndex + 1).arg(high - low + 1);
                return false;
            }
        }
        ++validItems;
    }
    if (validItems == 0) {
        if (error) *error = QStringLiteral("按位编辑至少需要一个有效位域");
        return false;
    }
    return true;
}

namespace {

int encodedFieldWidth(const FieldDefinition &field) {
    QString type = resolvedOutputDataType(field).trimmed().toLower();
    if (type.endsWith(QStringLiteral("inv"))) type.chop(3);
    if (type == QStringLiteral("uint08") || type == QStringLiteral("sint08")) return 1;
    if (type == QStringLiteral("uint16") || type == QStringLiteral("sint16")) return 2;
    if (type == QStringLiteral("uint32") || type == QStringLiteral("sint32") || type == QStringLiteral("float32")) return 4;
    if (type == QStringLiteral("uint64") || type == QStringLiteral("sint64") || type == QStringLiteral("float64")) return 8;
    return 0;
}

}

bool MemoryProtocolTemplate::normalize(CommandDefinition *command, QString *error) {
    if (!command) {
        if (error) *error = QStringLiteral("协议定义为空");
        return false;
    }
    const QString generator = command->generatorType.trimmed().toLower();
    if (!isMemoryGenerator(generator)) return true;
    if (command->binaryPassthrough) {
        if (error) *error = QStringLiteral("内存协议不能是 binary_passthrough");
        return false;
    }
    if (command->packetFormat == QLatin1String(CcsdsPusPacketFormat)) {
        const QString format = command->packetFormat;
        QList<FieldDefinition> packetFields, payloadFields;
        CommandDefinition payload = *command;
        payload.packetFormat = QString::fromLatin1(LegacyVtcPacketFormat);
        for (const auto &field : command->fields)
            (field.packetRole.isEmpty() ? payloadFields : packetFields).append(field);
        if (command->usesZlqMemoryLayout()) {
            command->autoReserve = false;
            if (generator == "memory_write") {
                if (command->fixedCount > 0 || command->fixedLength) {
                    if (error) *error = QStringLiteral("ZLQ 块式写入采用动态长度，请关闭固定单元数和定长设置");
                    return false;
                }
                // The firmware service supplies ordered byte blocks at runtime.
                // Retain only header roles, never the legacy word-cell defaults.
                command->fields = packetFields;
            } else {
                command->fields = packetFields;
                command->fields.append(canonicalFields(generator));
            }
            return true;
        }
        payload.fields = payloadFields;
        if (!normalize(&payload, error)) return false;
        *command = payload;
        command->packetFormat = format;
        command->fields = packetFields;
        command->fields.append(payload.fields);
        if (command->fixedLength)
            command->fixedLengthBytes = payload.fixedLengthBytes - payload.checksumBytes
                - (payload.includeHeader ? 1 : 0) + 18;
        return true;
    }
    command->generatorType = generator;
    command->fields = canonicalFields(generator);
    if (generator == QStringLiteral("memory_write")) {
        command->autoReserve = false;
        const auto &fields = command->fields;
        const int countWidth = fields.size() > 0 ? encodedFieldWidth(fields.at(0)) : 0;
        const int cellWidth = fields.size() > 2
            ? encodedFieldWidth(fields.at(1)) + encodedFieldWidth(fields.at(2)) : 0;
        const int legacyBodyBytes = command->fixedLengthBytes - command->checksumBytes
            - (command->includeHeader ? 1 : 0);

        // Catalogs created before fixed_count used the derived packet length
        // as their only fixed-mode setting. Recover the cell count once, then
        // persist the new setting on the next save.
        if (command->fixedCount <= 0 && command->fixedLength && countWidth > 0 && cellWidth > 0
            && legacyBodyBytes >= countWidth
            && (legacyBodyBytes - countWidth) % cellWidth == 0) {
            command->fixedCount = (legacyBodyBytes - countWidth) / cellWidth;
        }
        if (command->fixedCount > 0 && countWidth > 0 && cellWidth > 0) {
            command->fixedLength = true;
            // Keep the legacy packet-length alias coherent for existing
            // exporters and consumers. The user configures fixed_count only.
            command->fixedLengthBytes = countWidth + command->fixedCount * cellWidth
                + command->checksumBytes + (command->includeHeader ? 1 : 0);
        } else {
            command->fixedCount = 0;
            command->fixedLength = false;
            command->fixedLengthBytes = 0;
        }
    }
    return true;
}

bool MemoryProtocolTemplate::validate(const CommandDefinition &command, QString *error) {
    const QString generator = command.generatorType.trimmed().toLower();
    if (!isMemoryGenerator(generator)) return true;
    if (command.binaryPassthrough) {
        if (error) *error = QStringLiteral("内存协议不能是 binary_passthrough");
        return false;
    }
    if (command.packetFormat == QLatin1String(CcsdsPusPacketFormat)) {
        CommandDefinition payload = command;
        payload.packetFormat = QString::fromLatin1(LegacyVtcPacketFormat);
        payload.fields.clear();
        for (const auto &field : command.fields)
            if (field.packetRole.isEmpty()) payload.fields.append(field);
        if (command.usesZlqMemoryLayout() && generator == "memory_write") {
            if (payload.fields.isEmpty() && !command.fixedLength && command.fixedCount == 0) return true;
            if (error) *error = QStringLiteral("ZLQ 块数据必须由生成器提供，不能混入普通字段或固定单元");
            return false;
        }
        return validate(payload, error);
    }
    const auto expected = canonicalFields(generator);
    if (command.fields.size() != expected.size()) {
        if (error) *error = QStringLiteral("%1 必须使用标准内存协议模板（字段数量不一致）")
                                 .arg(generator == QStringLiteral("memory_write") ? QStringLiteral("memory_write") : QStringLiteral("memory_dump"));
        return false;
    }
    const auto sameField = [](const FieldDefinition &actual, const FieldDefinition &wanted) {
        return actual.name == wanted.name
            && actual.inputMode == wanted.inputMode
            && actual.type == wanted.type
            && actual.byteOrder == wanted.byteOrder
            && actual.defaultValue == wanted.defaultValue
            && actual.fixedValue == wanted.fixedValue
            && qFuzzyCompare(actual.scale, wanted.scale)
            && qFuzzyCompare(actual.offset + 1.0, wanted.offset + 1.0)
            && actual.required == wanted.required
            && actual.hasMin == wanted.hasMin
            && actual.hasMax == wanted.hasMax
            && (!actual.hasMin || qFuzzyCompare(actual.minimum + 1.0, wanted.minimum + 1.0))
            && (!actual.hasMax || qFuzzyCompare(actual.maximum + 1.0, wanted.maximum + 1.0))
            && actual.unit == wanted.unit
            && actual.enumValues == wanted.enumValues
            && actual.memoryRole == wanted.memoryRole;
    };
    for (int index = 0; index < expected.size(); ++index) {
        if (sameField(command.fields.at(index), expected.at(index))) continue;
        if (error) *error = QStringLiteral("%1 第 %2 个字段不符合标准内存协议模板")
                                 .arg(generator).arg(index + 1);
        return false;
    }
    return true;
}

QJsonObject PreviewResult::toJson() const {
    QJsonArray jsonSegments;
    for (const auto &segment : this->segments) {
        jsonSegments.append(QJsonObject{{"name", segment.name},
                                        {"role", segment.role},
                                        {"field_index", segment.fieldIndex},
                                        {"offset", segment.offset},
                                        {"length", segment.length},
                                        {"hex", CommandEncoder::hex(segment.bytes)}});
    }
    QJsonArray jsonFieldChecksums;
    for (const auto &checksum : fieldChecksums) {
        jsonFieldChecksums.append(QJsonObject{
            {QStringLiteral("field_index"), checksum.fieldIndex},
            {QStringLiteral("field_name"), checksum.fieldName},
            {QStringLiteral("algorithm"), checksum.algorithm},
            {QStringLiteral("start_field"), checksum.startField},
            {QStringLiteral("end_field"), checksum.endField},
            {QStringLiteral("result_type"), checksum.resultType},
            {QStringLiteral("byte_order"), checksum.byteOrder},
            {QStringLiteral("value"), static_cast<qint64>(checksum.value)},
            {QStringLiteral("hex"), CommandEncoder::hex(checksum.bytes)}
        });
    }
    QJsonObject result{{"ok", ok}, {"error_code", errorCode}, {"error_message", errorMessage},
            {"command_id", commandId}, {"command_name", commandName},
            {"target_type", targetType}, {"risk_level", riskLevel},
            {"parameters", parameters}, {"hex", CommandEncoder::hex(encoded)},
            {"length", encoded.size()}, {"segments", jsonSegments}, {"target", target},
            {"environment", environment}, {"field_checksums", jsonFieldChecksums}, {"field_lengths", fieldLengths}};
    if (checksumKnown) result[QStringLiteral("checksum_valid")] = checksumValid;
    if (sendabilityKnown) {
        result[QStringLiteral("sendability_known")] = true;
        result[QStringLiteral("sendable")] = sendable;
        if (!sendabilityMessage.isEmpty()) result[QStringLiteral("sendability_message")] = sendabilityMessage;
        if (!checksumKnown) result[QStringLiteral("checksum_known")] = false;
    }
    return result;
}

QJsonObject SendResult::toJson() const {
    const QString sendState = sent ? QStringLiteral("SENT")
        : accepted ? QStringLiteral("ACCEPTED")
        : errorCode.isEmpty() ? QStringLiteral("NOT_SENT") : QStringLiteral("FAILED");
    return {{"request_id", requestId}, {"command_id", commandId}, {"accepted", accepted},
            {"encoded", encoded}, {"sent", sent}, {"bytes_sent", bytesSent},
            {"wire_payload_size", wirePayloadSize},
            {"wire_payload_sha256", wirePayloadSha256},
            {"wire_wrapper", wireWrapper},
            {"timestamp", timestamp}, {"error_code", errorCode},
            {"error_message", errorMessage}, {"target", target}, {"status", status},
            {"send_state", sendState}};
}

QJsonObject CommandCatalog::toJson(const CommandDefinition &command) {
    const bool generatedArtifact = command.binaryPassthrough;
    const QString resourceKind = generatedArtifact
        ? (normalizedResourceKind(command.resourceKind).isEmpty()
               ? QStringLiteral("generated_artifact")
               : normalizedResourceKind(command.resourceKind))
        : QStringLiteral("logical_command");
    QJsonArray fields;
    for (const auto &field : command.fields) fields.append(fieldJson(field));
    const QString templateId = command.commandTemplateId.trimmed().isEmpty()
        ? (command.includeHeader ? QStringLiteral("legacy_standard")
                                 : QStringLiteral("legacy_dynamics"))
        : command.commandTemplateId;
    const QString templateName = command.commandTemplateName.trimmed().isEmpty()
        ? (command.includeHeader ? QStringLiteral("旧星上遥控兼容模板")
                                 : QStringLiteral("旧动力学遥控兼容模板"))
        : command.commandTemplateName;
    const QJsonObject compiledFormat{{"packet_id", CommandEncoder::hex(command.packetId)},
                                     {"packet_control", CommandEncoder::hex(command.packetControl)},
                                     {"packet_type", QString("%1").arg(command.packetType, 2, 16, QLatin1Char('0')).toUpper()},
                                     {"include_header", command.includeHeader},
                                     {"auto_reserve", command.autoReserve},
                                     {"fixed_length", command.fixedLength},
                                     {"fixed_length_bytes", command.fixedLengthBytes},
                                     {"fixed_count", command.fixedCount},
                                     {"fill_byte", QString("%1").arg(command.fillByte, 2, 16, QLatin1Char('0')).toUpper()},
                                     {"checksum_bytes", command.checksumBytes}};
    QJsonObject persistedFormat = compiledFormat;
    const QString packetFormat = command.packetFormat.trimmed().isEmpty()
        ? QString::fromLatin1(LegacyVtcPacketFormat) : canonicalPacketFormat(command.packetFormat);
    persistedFormat[QStringLiteral("packet_format")] = packetFormat;
    QJsonObject result{{"command_id", command.commandId}, {"name", command.name},
            {"description", command.description}, {"category", command.category},
            {"risk_level", command.riskLevel}, {"target_type", command.targetType},
            {"generator_type", command.generatorType.isEmpty() ? QStringLiteral("normal") : command.generatorType},
            {"enabled", command.enabled}, {"version", command.version},
            {"resource_kind", resourceKind},
            {"binary_passthrough", generatedArtifact},
            {"command_packet_template", QJsonObject{
                {"schema_version", QStringLiteral("1.0")}, {"template_id", templateId},
                {"name", templateName}, {"compiled_format", persistedFormat}}},
            {"send_interface_profile", QJsonObject{
                {"profile_id", command.sendInterfaceProfileId.trimmed().isEmpty()
                     ? command.targetType : command.sendInterfaceProfileId},
                {"target_type", command.targetType}}},
            {"format", persistedFormat},
            {"parameters", fields}};
    result[QStringLiteral("packet_format")] = packetFormat;
    if (generatedArtifact) {
        result["resource_type"] = resourceKind;
        result["resource_path"] = command.resourcePath;
        result["resource_sha256"] = command.resourceSha256;
        result["resource_size"] = command.resourceSize > 0 ? command.resourceSize : command.binaryData.size();
        result["resource_id"] = command.commandId;
        if (!command.sourceProtocolId.isEmpty()) result["source_protocol_id"] = command.sourceProtocolId;
        if (!command.sourceProtocolVersion.isEmpty()) result["source_protocol_version"] = command.sourceProtocolVersion;
        if (!command.createdAt.isEmpty()) result["created_at"] = command.createdAt;
        if (!command.createdBy.isEmpty()) result["created_by"] = command.createdBy;
    }
    if (!command.metadata.isEmpty()) result["metadata"] = command.metadata;
    for (const auto &key : {QStringLiteral("specification_id"), QStringLiteral("specification_name"),
                            QStringLiteral("publication_revision")})
        if (command.metadata.contains(key)) result[key] = command.metadata.value(key);
    return result;
}

// VTC owns the generated payload outside the field list. VTSuite uses one
// raw payload field for these editors and a header-only block writer. Normalize
// at the input boundary so a later save/reopen uses the regular VTSuite schema.
static bool migrateVtcGenerator(CommandDefinition &command, const QJsonObject &json, QString *error) {
    const auto generator = command.generatorType;
    const bool blocks = generator == "memory_write"
        && command.metadata.value("memory_layout") == QStringLiteral("address_length_data");
    if (!blocks && generator != "parameter_injection" && generator != "telemetry_replacement") return true;
    auto fail = [error](const QString &message) { if (error) *error = message; return false; };
    if (command.packetFormat != QLatin1String(CcsdsPusPacketFormat) || command.binaryPassthrough
        || !json.value("plugin_config").toObject().isEmpty())
        return fail(QStringLiteral("专用生成器需要 ZLQ 包头，不能与 BIN 或其他插件配置混用。"));
    if ((generator != "parameter_injection" && command.metadata.value("parameter_injection").toBool())
        || (generator != "telemetry_replacement" && command.metadata.value("telemetry_replacement").toBool()))
        return fail(QStringLiteral("专用生成器与协议元数据冲突。"));
    const auto carrierName = command.metadata.value("memory_block_field").toString();
    int payloadCount = 0;
    for (const auto &field : std::as_const(command.fields)) {
        if (!field.packetRole.isEmpty()) continue;
        ++payloadCount;
        if (!blocks || field.name != carrierName || field.inputMode == "fixed"
            || resolvedInputDataType(field) != QStringLiteral("原码"))
            return fail(QStringLiteral("专用生成器中存在意外的业务字段：%1").arg(field.name));
    }
    if (blocks) {
        if (payloadCount != 1 || (command.metadata.contains("zlq_memory_layout")
                                  && !command.metadata.value("zlq_memory_layout").toBool()))
            return fail(QStringLiteral("可变长度内存块需要一个原码承载字段和块式布局。"));
        command.metadata.remove("memory_layout");
        command.metadata.remove("memory_block_field");
        command.metadata["zlq_memory_layout"] = true;
        // MemoryProtocolTemplate::normalize removes the validated carrier.
        return true;
    }
    FieldDefinition payload;
    payload.name = generator == "parameter_injection" ? QStringLiteral("参数注入数据")
                                                      : QStringLiteral("遥测替换数据");
    for (const auto &field : std::as_const(command.fields))
        if (field.name == payload.name)
            return fail(QStringLiteral("包头字段与专用数据字段重名：%1").arg(field.name));
    payload.type = payload.inputMode = QStringLiteral("raw");
    payload.inputType = QStringLiteral("原码");
    payload.outputType = QStringLiteral("值");
    command.fields.append(payload);
    command.metadata[generator] = true;
    command.generatorType = QStringLiteral("normal");
    return true;
}

bool CommandCatalog::fromJson(const QJsonObject &json, CommandDefinition *command, QString *error) {
    if (error) error->clear();
    if (!command) return false;
    CommandDefinition out;
    out.name = json.value("name").toString().trimmed();
    QString rawKind = json.value(QStringLiteral("resource_kind")).toString().trimmed();
    if (rawKind.isEmpty()) rawKind = json.value(QStringLiteral("resource_type")).toString().trimmed();
    rawKind = rawKind.toLower();
    const QString resourceKind = normalizedResourceKind(rawKind);
    const bool legacyBinaryFlag = json.value(QStringLiteral("binary_passthrough")).toBool(false);
    if (resourceKind == QStringLiteral("logical_command") && legacyBinaryFlag) {
        if (error) *error = QStringLiteral(
            "resource_kind=logical_command 与 binary_passthrough=true 冲突");
        return false;
    }
    out.binaryPassthrough = resourceKind == QStringLiteral("manual_bin")
        || resourceKind == QStringLiteral("generated_artifact")
        || (resourceKind != QStringLiteral("logical_command") && legacyBinaryFlag);
    out.resourceKind = out.binaryPassthrough
        ? (resourceKind == QStringLiteral("manual_bin")
               ? QStringLiteral("manual_bin") : QStringLiteral("generated_artifact"))
        : QStringLiteral("logical_command");
    out.commandId = out.binaryPassthrough
        ? resolveBinaryResourceId(json, true, error)
        : json.value("command_id").toString().trimmed();
    if (out.commandId.isEmpty() || out.name.isEmpty()) {
        if (error && error->isEmpty()) *error = "command_id/resource_id 和 name 不能为空";
        return false;
    }
    out.description = json.value("description").toString();
    out.category = json.value("category").toString("未分类");
    const int legacyRiskLevel = json.value("risk_level").toInt(1);
    out.riskLevel = legacyRiskLevel >= 0 && legacyRiskLevel <= 4 ? legacyRiskLevel : 1;
    out.metadata = json.value("metadata").toObject();
    if (out.resourceKind == QStringLiteral("manual_bin"))
        out.metadata.insert(QStringLiteral("binary_payload_semantics"),
                            effectiveBinaryPayloadSemantics(out));
    const QString storedSemantics = out.metadata.value(
        QStringLiteral("binary_payload_semantics")).toString().trimmed().toLower();
    out.targetType = json.value("target_type").toString(
        out.binaryPassthrough ? QStringLiteral("unknown") : QStringLiteral("standard"))
        .trimmed().toLower();
    if (out.binaryPassthrough && storedSemantics.isEmpty())
        out.targetType = QStringLiteral("unknown");
    if (out.targetType.isEmpty() && out.binaryPassthrough)
        out.targetType = QStringLiteral("unknown");
    if ((!out.binaryPassthrough
         && out.targetType != "standard" && out.targetType != "dynamics")
        || (out.binaryPassthrough
            && out.targetType != "standard" && out.targetType != "dynamics"
            && out.targetType != "unknown")) {
        if (error) *error = "target_type 必须是 standard 或 dynamics；未知 BIN 目标可留空";
        return false;
    }
    const bool hasGeneratorType = json.contains("generator_type");
    out.generatorType = json.value("generator_type").toString(QStringLiteral("normal")).trimmed().toLower();
    if (out.generatorType.isEmpty()) out.generatorType = QStringLiteral("normal");
    if (!QSet<QString>{"normal", "memory_write", "memory_dump", "parameter_injection", "telemetry_replacement"}.contains(out.generatorType)) {
        if (error) *error = QString("generator_type invalid: %1").arg(out.generatorType);
        return false;
    }
    if (!hasGeneratorType) {
        if (out.commandId.compare("TCW_043_16", Qt::CaseInsensitive) == 0
            || out.commandId.compare("TCKR16", Qt::CaseInsensitive) == 0
            || out.name.contains("TCKR16", Qt::CaseInsensitive)
            || out.packetType == 0x16) out.generatorType = QStringLiteral("memory_write");
        else if (out.commandId.compare("TCW_044_17", Qt::CaseInsensitive) == 0
                 || out.commandId.compare("TCKR17", Qt::CaseInsensitive) == 0
                 || out.name.contains("TCKR17", Qt::CaseInsensitive)
                 || out.packetType == 0x17) out.generatorType = QStringLiteral("memory_dump");
    }
    out.enabled = json.value("enabled").toBool(true);
    out.version = json.value("version").toString("1.0");
    bool ok = false;
    out.resourcePath = json.value("resource_path").toString(
        json.value(QStringLiteral("path")).toString()).trimmed();
    if (out.binaryPassthrough) {
        QString hashError;
        out.resourceSha256 = resolveBinaryResourceSha256(json, &hashError);
        if (!hashError.isEmpty()) {
            if (error) *error = hashError;
            return false;
        }
    } else {
        out.resourceSha256 = json.value("resource_sha256").toString().trimmed().toLower();
        if (out.resourceSha256.isEmpty())
            out.resourceSha256 = json.value(QStringLiteral("content_sha256")).toString().trimmed().toLower();
        if (out.resourceSha256.isEmpty())
            out.resourceSha256 = json.value(QStringLiteral("sha256")).toString().trimmed().toLower();
    }
    out.resourceSize = json.value("resource_size").toVariant().toLongLong();
    if (out.resourceSize <= 0) out.resourceSize = json.value(QStringLiteral("size")).toVariant().toLongLong();
    out.sourceProtocolId = json.value("source_protocol_id").toString(
        json.value(QStringLiteral("logical_command_id")).toString()).trimmed();
    out.sourceProtocolVersion = json.value("source_protocol_version").toString().trimmed();
    out.createdAt = json.value("created_at").toString().trimmed();
    out.createdBy = json.value("created_by").toString().trimmed();
    for (const auto &key : {QStringLiteral("specification_id"), QStringLiteral("specification_name"),
                            QStringLiteral("publication_revision")})
        if (json.contains(key)) out.metadata.insert(key, json.value(key));
    if (json.contains("binary_data")) {
        out.binaryData = normalizedBytes(json.value("binary_data"), &ok);
        // Older catalogs may retain an empty binary_data placeholder while
        // the payload has already been moved to resource_path.  Accept that
        // form and let load() resolve the external file.
        if (out.binaryPassthrough && (!ok || (out.binaryData.isEmpty() && out.resourcePath.isEmpty()))) {
            if (error) *error = "binary_passthrough 指令的 binary_data 无效";
            return false;
        }
    }
    const QJsonObject packetTemplate = json.value(QStringLiteral("command_packet_template")).toObject();
    const QJsonObject sendProfile = json.value(QStringLiteral("send_interface_profile")).toObject();
    out.commandTemplateId = packetTemplate.value(QStringLiteral("template_id")).toString().trimmed();
    out.commandTemplateName = packetTemplate.value(QStringLiteral("name")).toString().trimmed();
    out.sendInterfaceProfileId = sendProfile.value(QStringLiteral("profile_id")).toString().trimmed();
    const auto format = packetTemplate.value(QStringLiteral("compiled_format")).isObject()
        ? packetTemplate.value(QStringLiteral("compiled_format")).toObject()
        : json.value("format").toObject();
    const QString rootPacketFormat = canonicalPacketFormat(json.value(QStringLiteral("packet_format")).toString());
    const QString formatPacketFormat = canonicalPacketFormat(json.value(QStringLiteral("format"))
        .toObject().value(QStringLiteral("packet_format")).toString());
    const QString compiledPacketFormat = canonicalPacketFormat(format.value(QStringLiteral("packet_format")).toString());
    if ((!rootPacketFormat.isEmpty() && !compiledPacketFormat.isEmpty()
         && rootPacketFormat != compiledPacketFormat)
        || (!formatPacketFormat.isEmpty() && !compiledPacketFormat.isEmpty()
            && formatPacketFormat != compiledPacketFormat)
        || (!rootPacketFormat.isEmpty() && !formatPacketFormat.isEmpty()
            && rootPacketFormat != formatPacketFormat)) {
        if (error) *error = QStringLiteral("packet_format 与 compiled_format.packet_format 冲突");
        return false;
    }
    out.packetFormat = !rootPacketFormat.isEmpty() ? rootPacketFormat
        : !compiledPacketFormat.isEmpty() ? compiledPacketFormat
        : !formatPacketFormat.isEmpty() ? formatPacketFormat
        : QString::fromLatin1(LegacyVtcPacketFormat);
    const bool custom = out.packetFormat == QStringLiteral("custom");
    const bool controlFormat = out.packetFormat == QStringLiteral("sunwise_control");
    if (out.packetFormat != QLatin1String(LegacyVtcPacketFormat)
        && out.packetFormat != QLatin1String(CcsdsPusPacketFormat) && !controlFormat && !custom) {
        if (error) *error = QStringLiteral("不支持此协议格式，请选择自定义、TW2 或 ZLQ");
        return false;
    }
    if (!out.binaryPassthrough && (controlFormat || out.metadata.contains("sunwise_control"))
        && ((!controlFormat && !custom && (out.metadata.contains("sunwise_payload_size")
               || out.metadata.value("scene_template").toBool())) || out.generatorType != "normal"
            || !validSunwiseControl(out.metadata.value("sunwise_control").toObject()))) {
        if (error) *error = QStringLiteral("主控协议的生成器或封装绑定无效。");
        return false;
    }
    ok = false;
    out.packetId = normalizedBytes(format.value("packet_id"), &ok);
    if (!ok || out.packetId.size() != 2) { if (error) *error = "packet_id 必须是 2 字节 Hex"; return false; }
    out.packetControl = normalizedBytes(format.value("packet_control"), &ok);
    if (!ok || out.packetControl.size() != 2) { if (error) *error = "packet_control 必须是 2 字节 Hex"; return false; }
    const auto typeBytes = CommandEncoder::parseHex(format.value("packet_type").toString("00"), &ok);
    if (!ok || typeBytes.size() != 1) { if (error) *error = "packet_type 必须是 1 字节 Hex"; return false; }
    out.packetType = quint8(typeBytes[0]);
    if (!hasGeneratorType && out.generatorType == QStringLiteral("normal")) {
        if (out.packetType == 0x16) out.generatorType = QStringLiteral("memory_write");
        else if (out.packetType == 0x17) out.generatorType = QStringLiteral("memory_dump");
    }
    out.includeHeader = format.value("include_header").toBool(!custom && out.targetType != "dynamics");
    out.autoReserve = format.value("auto_reserve").toBool(false);
    out.fixedLength = format.value("fixed_length").toBool(false);
    out.fixedLengthBytes = format.value("fixed_length_bytes").toInt(0);
    if (format.contains(QStringLiteral("fixed_count")))
        out.fixedCount = qMax(0, format.value(QStringLiteral("fixed_count")).toInt(0));
    else if (format.contains(QStringLiteral("fixed_length_count")))
        out.fixedCount = qMax(0, format.value(QStringLiteral("fixed_length_count")).toInt(0));
    const auto fill = CommandEncoder::parseHex(format.value("fill_byte").toString("00"), &ok);
    if (!ok || fill.size() != 1) { if (error) *error = "fill_byte 必须是 1 字节 Hex"; return false; }
    out.fillByte = quint8(fill[0]);
    out.checksumBytes = format.value("checksum_bytes").toInt(custom ? 0 : out.includeHeader ? 1 : 4);
    if (custom) {
        if (out.includeHeader || out.autoReserve || out.checksumBytes != 0 || out.generatorType != "normal"
            || (out.fixedLength && (out.fixedLengthBytes < 1 || out.fixedLengthBytes > 65535))) {
            if (error) *error = QStringLiteral("自定义协议使用显式字段配置包头与校验，固定长度范围为 1–65535 字节。");
            return false;
        }
        if (out.commandTemplateId.isEmpty()) out.commandTemplateId = "custom";
        if (out.commandTemplateName.isEmpty()) out.commandTemplateName = QStringLiteral("自定义协议");
    } else if ((out.includeHeader && out.checksumBytes != 1) || (!out.includeHeader && out.checksumBytes != 4)) {
        if (error) *error = out.includeHeader ? "含包头的协议 checksum_bytes 必须为 1" : "无包头的协议 checksum_bytes 必须为 4";
        return false;
    }
    if (out.commandTemplateId.isEmpty())
        out.commandTemplateId = out.includeHeader ? QStringLiteral("legacy_standard")
                                                  : QStringLiteral("legacy_dynamics");
    if (out.commandTemplateName.isEmpty())
        out.commandTemplateName = out.includeHeader
            ? QStringLiteral("旧星上遥控兼容模板") : QStringLiteral("旧动力学遥控兼容模板");
    if (out.sendInterfaceProfileId.isEmpty()) out.sendInterfaceProfileId = out.targetType;
    const auto aux = format.value("aux_checksum").toObject();
    out.auxChecksumStartField = aux.value("start_field").toInt(0);
    out.auxChecksumEndField = aux.value("end_field").toInt(0);
    out.auxChecksumOutputField = aux.value("output_field").toInt(0);
    const auto fields = json.value("parameters").toArray();
    QSet<QString> fieldNames;
    for (const auto &value : fields) {
        if (!value.isObject()) { if (error) *error = "parameters 元素必须是对象"; return false; }
        auto field = fieldFromJson(value.toObject());
        if (field.name.trimmed().isEmpty()) { if (error) *error = "参数 name 不能为空"; return false; }
        if (fieldNames.contains(field.name)) { if (error) *error = QString("参数名重复: %1").arg(field.name); return false; }
        fieldNames.insert(field.name);
        if (!isInputDataType(resolvedInputDataType(field))) {
            if (error) *error = QString("%1: 不支持输入数据类型 %2").arg(field.name, field.inputType);
            return false;
        }
        if (resolvedInputDataType(field) == QStringLiteral("指令组合")) {
            QSet<QString> labels;
            if (field.inputOptions.isEmpty()) { if (error) *error = field.name + QStringLiteral("：指令组合不能为空"); return false; }
            for (const auto &option : field.inputOptions) {
                const auto entry = option.toObject();
                const QString label = entry.value("label").toString().trimmed();
                bool bytesOk = false; CommandEncoder::parseHex(entry.value("value").toString(), &bytesOk);
                if (label.isEmpty() || labels.contains(label) || !bytesOk) {
                    if (error) *error = field.name + QStringLiteral("：组合名称必须唯一且编码必须是有效 HEX");
                    return false;
                }
                labels.insert(label);
            }
        }
        if (!isOutputDataType(resolvedOutputDataType(field))) {
            if (error) *error = QString("%1: 不支持数据类型 %2").arg(field.name, resolvedInputDataType(field));
            return false;
        }
        if (!QSet<QString>{"parameter", "fixed", "raw"}.contains(field.inputMode)) { if (error) *error = QString("%1: input_mode 无效").arg(field.name); return false; }
        if (!QSet<QString>{"big", "little"}.contains(field.byteOrder.toLower())) { if (error) *error = QString("%1: byte_order 无效").arg(field.name); return false; }
        if (!QSet<QString>{"none", "write_count", "write_address", "write_data", "dump_address", "dump_length"}.contains(field.memoryRole)) {
            if (error) *error = QString("%1: memory_role 无效").arg(field.name);
            return false;
        }
        if (!std::isfinite(field.scale) || !std::isfinite(field.offset)) { if (error) *error = QString("%1: scale/offset 非法").arg(field.name); return false; }
        if (field.hasMin && field.hasMax && field.minimum > field.maximum) { if (error) *error = QString("%1: min 大于 max").arg(field.name); return false; }
        if (field.metadata.contains(QStringLiteral("definition_default")) && field.inputType != QStringLiteral("自动长度") && field.inputType != QStringLiteral("校验和")) {
            QByteArray checked;
            if (!CommandEncoder::encodeField(field, field.defaultValue, &checked, error)) return false;
        }
        out.fields.append(field);
    }
    if (!migrateVtcGenerator(out, json, error)) return false;
    if (!migrateLegacyAuxChecksum(&out, error)) return false;
    if (out.generatorType == QStringLiteral("normal"))
        for (auto &field : out.fields) field.memoryRole = QStringLiteral("none");
    for (int index = 0; index < out.fields.size(); ++index) {
        if (resolvedInputDataType(out.fields.at(index)) == QStringLiteral("自动长度") && !validateComputedLengthDefinition(out, index, error)) return false;
        if (resolvedInputDataType(out.fields.at(index)) != QStringLiteral("校验和")) continue;
        if (!validateChecksumDefinition(out, index, error)) return false;
    }
    if (out.packetFormat == QLatin1String(CcsdsPusPacketFormat)
        && !CommandEncoder::validateCcsdsPusLayout(out, error)) return false;
    QString templateError;
    if (!MemoryProtocolTemplate::normalize(&out, &templateError)) {
        if (error) *error = templateError;
        return false;
    }
    *command = out;
    return true;
}

static QDir catalogResourceDirectory(const QString &path) {
    QDir directory = QFileInfo(path).absoluteDir();
    if (directory.dirName().compare(QStringLiteral("command_catalog"),
                                    Qt::CaseInsensitive) == 0)
        directory.cdUp();
    return directory;
}

static QString artifactRegistryPath(const QDir &resourceDirectory) {
    return resourceDirectory.filePath(QStringLiteral("commands/artifacts/registry.json"));
}

bool copyBinaryForMigration(const QString &sourcePath, const QString &destinationPath,
                            QString *error) {
    QFile source(sourcePath);
    if (!source.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("无法读取外部 BIN：%1").arg(sourcePath);
        return false;
    }
    const QByteArray bytes = source.readAll();
    if (!QDir().mkpath(QFileInfo(destinationPath).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建 BIN 迁移目录：%1")
            .arg(QFileInfo(destinationPath).absolutePath());
        return false;
    }
    QSaveFile target(destinationPath);
    if (!target.open(QIODevice::WriteOnly | QIODevice::Truncate)
        || target.write(bytes) != bytes.size() || !target.commit()) {
        if (error) *error = QStringLiteral("无法复制 BIN 到受管根目录：%1")
            .arg(destinationPath);
        return false;
    }
    const QFileInfo copied(destinationPath);
    if (!copied.exists() || copied.size() != bytes.size()) {
        if (error) *error = QStringLiteral("BIN 迁移后大小校验失败：%1")
            .arg(destinationPath);
        return false;
    }
    return true;
}

bool sameFilePath(const QString &left, const QString &right) {
    return QDir::cleanPath(QFileInfo(left).absoluteFilePath())
        .compare(QDir::cleanPath(QFileInfo(right).absoluteFilePath()),
                Qt::CaseInsensitive) == 0;
}

bool CommandCatalog::load(const QString &path, QString *error) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) { if (error) *error = file.errorString(); return false; }
    QJsonParseError parseError;
    const auto document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        if (error) *error = QString("JSON 解析失败: %1").arg(parseError.errorString());
        return false;
    }
    QList<CommandDefinition> loaded;
    const QDir catalogDirectory = catalogResourceDirectory(path);
    catalogDirectory_ = catalogDirectory.absolutePath();
    if (!binaryContext_.isConfigured() && !binaryContextExplicit_)
        binaryContext_.configure(path, catalogDirectory.filePath(QStringLiteral("commands")));
    const auto items = document.object().value("commands").isArray()
        ? document.object().value("commands").toArray()
        : document.object().value(QStringLiteral("logical_commands")).toArray();
    for (int i = 0; i < items.size(); ++i) {
        const QJsonObject commandJson = items[i].toObject();
        if (isManualBinRegistryRecord(commandJson)) {
            QString idError;
            resolveBinaryResourceId(commandJson, false, &idError);
            if (!idError.isEmpty()) {
                if (error) *error = idError;
                return false;
            }
            continue;
        }
        CommandDefinition command;
        QString itemError;
        if (!fromJson(commandJson, &command, &itemError)) {
            if (error) *error = QString("commands[%1]: %2").arg(i).arg(itemError);
            return false;
        }
        if (isManualBinRuntime(command)) continue;
        if (command.binaryPassthrough) {
            // Keep startup metadata-only.  Opening and hashing thousands of
            // small BIN files here made every launch perform a full disk
            // scan.  Validate only the path; the payload and SHA256 are
            // checked when the command is previewed or sent.
            if (command.binaryData.isEmpty()) {
                if (command.resourcePath.isEmpty()) {
                    if (error) *error = QString("commands[%1] 缺少 BIN 资源路径").arg(i);
                    return false;
                }
                if (!command.metadata.contains(QLatin1String(BinaryResourceContext::PathBaseKey)))
                    command.metadata = BinaryResourceContext::withPathBase(
                        command.metadata, QLatin1String(BinaryResourceContext::LegacyCatalogBase));
                QString pathError;
                const QString resource = binaryContext_.resolveReadPath(
                    command.resourcePath, command.metadata, &pathError);
                const QString pathBase = command.metadata.value(
                    QLatin1String(BinaryResourceContext::PathBaseKey)).toString().trimmed();
                const bool pendingAbsoluteMigration = !pathError.isEmpty()
                    && pathBase.compare(QLatin1String(BinaryResourceContext::BinRootBase),
                                        Qt::CaseInsensitive) == 0
                    && QFileInfo(command.resourcePath).isAbsolute();
                const QFileInfo resourceInfo(resource);
                if (pendingAbsoluteMigration) {
                    // A previous candidate could have written an absolute
                    // source path while already declaring the new bin_root
                    // model.  Defer this one known migration shape until the
                    // Registry and command entries are merged below; all
                    // other invalid paths remain ordinary load errors.
                    command.metadata.insert(QStringLiteral("resource_status"),
                                            QStringLiteral("migration_pending"));
                } else if (!pathError.isEmpty()) {
                    if (error) *error = pathError;
                    return false;
                } else if (!resourceInfo.exists() || !resourceInfo.isFile()) {
                    command.metadata.insert(QStringLiteral("resource_status"),
                                            QStringLiteral("missing"));
                    command.metadata.insert(QStringLiteral("resource_warning"),
                        QStringLiteral("BIN 资源不存在：%1").arg(resource));
                    qWarning().noquote() << QStringLiteral("VTC catalog warning: commands[%1] BIN 资源不存在：%2")
                        .arg(i).arg(resource);
                } else {
                    command.metadata.remove(QStringLiteral("resource_warning"));
                    command.metadata.insert(QStringLiteral("resource_status"),
                                            QStringLiteral("available"));
                    if (command.resourceSize <= 0) command.resourceSize = resourceInfo.size();
                }
            } else {
                const QString actual = QString::fromLatin1(QCryptographicHash::hash(command.binaryData, QCryptographicHash::Sha256).toHex());
                if (isFullSha256Text(command.resourceSha256)
                    && actual.compare(command.resourceSha256, Qt::CaseInsensitive) != 0) {
                    if (error) *error = QString("commands[%1] BIN 资源 SHA256 不匹配").arg(i);
                    return false;
                }
                command.resourceSha256 = actual;
                command.resourceSize = command.binaryData.size();
            }
        }
        for (const auto &existing : loaded) {
            if (existing.commandId.compare(command.commandId, Qt::CaseInsensitive) == 0) {
                if (error) *error = QString("重复 command_id: %1").arg(command.commandId);
                return false;
            }
        }
        loaded.append(command);
    }
    QList<ResourceMetadata> loadedResources;
    QJsonObject root = document.object();
    QString registrySchema;
    QFile registryFile(binaryContext_.registryPath());
    if (registryFile.open(QIODevice::ReadOnly)) {
        const QJsonDocument registryDocument = QJsonDocument::fromJson(registryFile.readAll());
        if (!registryDocument.isObject()) {
            if (error) *error = QStringLiteral("BIN Registry 不是合法 JSON 对象：%1")
                .arg(binaryContext_.registryPath());
            return false;
        } else {
            const QJsonObject registry = registryDocument.object();
            registrySchema = registry.value(QStringLiteral("schema_version")).toString();
            for (const QString &key : {QStringLiteral("resources"),
                                       QStringLiteral("generated_artifacts")}) {
                QJsonArray merged = root.value(key).toArray();
                for (const QJsonValue &value : registry.value(key).toArray()) {
                    const QJsonObject object = value.toObject();
                    QString idError;
                    resolveBinaryResourceId(object, false, &idError);
                    if (!idError.isEmpty()) {
                        if (error) *error = idError;
                        return false;
                    }
                    if (isManualBinRegistryRecord(object)) continue;
                    merged.append(value);
                }
                root.insert(key, merged);
            }
        }
    }
    registryFile.close();
    const auto appendResource = [this, registrySchema, &loadedResources, error](
                                    const QJsonObject &object, const QString &defaultType) {
        ResourceMetadata resource;
        QString idError;
        resource.resourceId = resolveBinaryResourceId(object, false, &idError);
        if (!idError.isEmpty()) {
            if (error) *error = idError;
            return false;
        }
        if (isManualBinRegistryRecord(object)) return true;
        resource.type = object.value("type").toString(defaultType).trimmed().toLower();
        if (resource.type == QStringLiteral("artifact")
            || resource.type == QStringLiteral("generated_artifact")
            || resource.type == QStringLiteral("generated-artifact"))
            resource.type = QStringLiteral("bin");
        resource.name = object.value("name").toString();
        resource.category = object.value("category").toString(".");
        resource.targetType = object.value(QStringLiteral("target_type")).toString()
            .trimmed().toLower();
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0
            && !isBinaryTargetType(resource.targetType)) {
            if (error) *error = QStringLiteral("BIN Registry target_type 无效：%1")
                .arg(resource.targetType);
            return false;
        }
        resource.filePath = object.value("file_path").toString(
            object.value(QStringLiteral("path")).toString(
                object.value(QStringLiteral("artifact_path")).toString())).trimmed();
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0) {
            QString hashError;
            resource.sha256 = resolveBinaryResourceSha256(object, &hashError);
            if (!hashError.isEmpty()) {
                if (error) *error = hashError;
                return false;
            }
        } else {
            resource.sha256 = object.value("sha256").toString(
                object.value(QStringLiteral("content_sha256")).toString()).trimmed().toLower();
        }
        resource.size = object.value("size").toVariant().toLongLong();
        resource.sourceProtocolId = object.value("source_protocol_id").toString(
            object.value(QStringLiteral("logical_command_id")).toString()).trimmed();
        resource.sourceProtocolVersion = object.value("source_protocol_version").toString().trimmed();
        resource.createdAt = object.value("created_at").toString().trimmed();
        resource.createdBy = object.value("created_by").toString().trimmed();
        QString rawResourceKind = object.value(QStringLiteral("resource_kind")).toString().trimmed();
        if (rawResourceKind.isEmpty())
            rawResourceKind = object.value(QStringLiteral("resource_type")).toString().trimmed();
        resource.resourceKind = normalizedResourceKind(rawResourceKind);
        if (resource.resourceKind.isEmpty()) resource.resourceKind = QStringLiteral("generated_artifact");
        resource.metadata = object.value(QStringLiteral("metadata")).toObject();
        if (!resource.metadata.contains(QLatin1String(BinaryResourceContext::PathBaseKey))) {
            resource.metadata = BinaryResourceContext::withPathBase(
                resource.metadata,
                registrySchema.startsWith(QLatin1Char('3'))
                    ? QLatin1String(BinaryResourceContext::BinRootBase)
                    : QLatin1String(BinaryResourceContext::LegacyCatalogBase));
        }
        for (const auto &key : {QStringLiteral("logical_step_id"), QStringLiteral("step_id"),
                                QStringLiteral("physical_step_id"), QStringLiteral("specification_id"),
                                QStringLiteral("specification_name"), QStringLiteral("publication_revision")})
            if (object.contains(key)) resource.metadata.insert(key, object.value(key));
        if (!resource.resourceId.isEmpty() && !resource.type.isEmpty() && !resource.filePath.isEmpty())
            loadedResources.append(resource);
        return true;
    };
    for (const auto &value : root.value("resources").toArray()) {
        if (value.isObject()
            && !appendResource(value.toObject(), QStringLiteral("bin"))) return false;
    }
    // Newer catalogs may keep generated artifacts in a dedicated array so the
    // logical command catalog is never confused with physical resources.
    for (const auto &key : {QStringLiteral("generated_artifacts"), QStringLiteral("artifacts")}) {
        for (const auto &value : root.value(key).toArray()) {
            if (!value.isObject()) continue;
            const auto object = value.toObject();
            QString idError;
            const QString objectId = resolveBinaryResourceId(object, false, &idError);
            if (!idError.isEmpty()) {
                if (error) *error = idError;
                return false;
            }
            bool duplicate = false;
            for (const auto &resource : loadedResources)
                if (resource.type == QStringLiteral("bin")
                    && resource.resourceId.compare(objectId, Qt::CaseInsensitive) == 0) {
                    duplicate = true;
                    break;
                }
            if (!duplicate && !appendResource(object, QStringLiteral("bin"))) return false;
        }
    }
    for (const auto &resource : loadedResources) {
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0) continue;
        bool known = false;
        for (const auto &command : loaded)
            if (command.commandId.compare(resource.resourceId, Qt::CaseInsensitive) == 0) {
                known = true;
                break;
            }
        if (known) continue;
        CommandDefinition artifact;
        artifact.commandId = resource.resourceId;
        artifact.name = resource.name.isEmpty() ? resource.resourceId : resource.name;
        artifact.category = resource.category;
        if (!resource.targetType.isEmpty()) artifact.targetType = resource.targetType;
        artifact.binaryPassthrough = true;
        artifact.resourceKind = resource.resourceKind;
        artifact.resourcePath = resource.filePath;
        artifact.resourceSha256 = resource.sha256;
        artifact.resourceSize = resource.size;
        artifact.sourceProtocolId = resource.sourceProtocolId;
        artifact.sourceProtocolVersion = resource.sourceProtocolVersion;
        artifact.createdAt = resource.createdAt;
        artifact.createdBy = resource.createdBy;
        artifact.metadata = resource.metadata;
        loaded.append(artifact);
    }
    // Older catalogs did not persist a separate resources array.  Rebuild the
    // BIN registry from the command definitions so resource_id remains the
    // same after a restart or a portable-package migration.
    for (const auto &command : loaded) {
        if (!command.binaryPassthrough || command.resourcePath.isEmpty()) continue;
        bool known = false;
        for (const auto &resource : loadedResources) {
            if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0
                && resource.resourceId.compare(command.commandId, Qt::CaseInsensitive) == 0) {
                known = true;
                break;
            }
        }
        if (known) continue;
        ResourceMetadata resource;
        resource.resourceId = command.commandId;
        resource.type = QStringLiteral("bin");
        resource.name = command.name;
        resource.category = command.category;
        resource.targetType = command.targetType;
        resource.filePath = command.resourcePath;
        resource.sha256 = command.resourceSha256;
        resource.size = command.resourceSize;
        resource.sourceProtocolId = command.sourceProtocolId;
        resource.sourceProtocolVersion = command.sourceProtocolVersion;
        resource.createdAt = command.createdAt;
        resource.createdBy = command.createdBy;
        resource.resourceKind = command.resourceKind;
        resource.metadata = command.metadata;
        loadedResources.append(resource);
    }
    commands_ = loaded;
    resources_ = loadedResources;
    protocolCategories_.clear();
    const QJsonObject protocolRoot = document.object();
    if (protocolRoot.value(QStringLiteral("categories")).isArray()) {
        for (const QJsonValue &value : protocolRoot.value(QStringLiteral("categories")).toArray()) {
            const QString category = value.toString().trimmed();
            if (!category.isEmpty() && !protocolCategories_.contains(category))
                protocolCategories_.append(category);
        }
    }
    // Older protocol documents have no root categories. Rebuild the visible
    // tree from command assignments and persist it on the next save.
    for (const CommandDefinition &command : std::as_const(commands_)) {
        if (!command.binaryPassthrough && !command.category.trimmed().isEmpty()
            && !protocolCategories_.contains(command.category))
            protocolCategories_.append(command.category);
    }
    for (auto &command : commands_) {
        if (!command.binaryPassthrough) continue;
        for (const auto &resource : resources_) {
            if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0
                || resource.resourceId.compare(command.commandId, Qt::CaseInsensitive) != 0) continue;
            if (command.resourcePath.isEmpty()) command.resourcePath = resource.filePath;
            if (command.resourceSha256.isEmpty()) command.resourceSha256 = resource.sha256;
            if (command.resourceSize <= 0) command.resourceSize = resource.size;
            if (command.sourceProtocolId.isEmpty()) command.sourceProtocolId = resource.sourceProtocolId;
            if (command.sourceProtocolVersion.isEmpty()) command.sourceProtocolVersion = resource.sourceProtocolVersion;
            if (command.createdAt.isEmpty()) command.createdAt = resource.createdAt;
            if (command.createdBy.isEmpty()) command.createdBy = resource.createdBy;
            if (command.metadata.isEmpty()) command.metadata = resource.metadata;
            if (!resource.targetType.isEmpty()) command.targetType = resource.targetType;
            break;
        }
        QString pathError;
        const QString resourcePath = binaryContext_.resolveReadPath(
            command.resourcePath, command.metadata, &pathError);
        if (!QFileInfo(resourcePath).isFile()) {
            command.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("missing"));
            command.metadata.insert(QStringLiteral("resource_warning"),
                                    QStringLiteral("BIN 资源不存在：%1").arg(resourcePath));
        } else {
            command.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("available"));
            command.metadata.remove(QStringLiteral("resource_warning"));
        }
    }
    if (!migrateBinaryRegistryPaths(error)) return false;
    // Migration may have changed a command path or metadata.  Recompute the
    // cheap availability marker only after the new relative path is in place.
    for (auto &command : commands_) {
        if (!command.binaryPassthrough) continue;
        QString pathError;
        const QString resourcePath = binaryContext_.resolveReadPath(
            command.resourcePath, command.metadata, &pathError);
        if (!QFileInfo(resourcePath).isFile()) {
            command.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("missing"));
            command.metadata.insert(QStringLiteral("resource_warning"),
                                    QStringLiteral("BIN 资源不存在，请重新定位或导入文件。"));
        } else {
            command.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("available"));
            command.metadata.remove(QStringLiteral("resource_warning"));
        }
    }
    ++revision_;
    return true;
}

bool CommandCatalog::migrateBinaryRegistryPaths(QString *error) {
    if (!binaryContext_.isConfigured()) return true;
    bool changed = false;
    for (auto &resource : resources_) {
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0)
            continue;
        const QString raw = resource.filePath.trimmed();
        if (raw.isEmpty() || BinaryResourceContext::isLegacyCatalogRelative(resource.metadata)
            || !QFileInfo(raw).isAbsolute()) continue;
        const QString base = resource.metadata.value(
            QLatin1String(BinaryResourceContext::PathBaseKey)).toString().trimmed();
        if (base.compare(QLatin1String(BinaryResourceContext::BinRootBase),
                         Qt::CaseInsensitive) != 0) continue;

        const QFileInfo sourceInfo(raw);
        QString relative;
        QString pathError;
        const QString insideRelative = binaryContext_.relativeToBinRoot(raw, &pathError);
        if (!insideRelative.isEmpty()) {
            relative = insideRelative;
        } else if (sourceInfo.exists() && sourceInfo.isFile()) {
            QString folder = sourceInfo.dir().dirName().trimmed();
            if (folder.isEmpty() || folder == QStringLiteral(".") || folder == QStringLiteral(".."))
                folder = QStringLiteral("迁移");
            relative = QDir::fromNativeSeparators(
                QDir(folder).filePath(sourceInfo.fileName()));
            QString destinationError;
            const QString candidate = binaryContext_.resolveWritePath(relative, &destinationError);
            if (candidate.isEmpty()) {
                if (error) *error = destinationError;
                return false;
            }
            if (QFileInfo::exists(candidate)
                && !sameFilePath(candidate, sourceInfo.absoluteFilePath())) {
                relative = QStringLiteral("迁移/%1/%2").arg(resource.resourceId,
                                                           sourceInfo.fileName());
            }
            const QString destination = binaryContext_.resolveWritePath(relative, &destinationError);
            if (destination.isEmpty()
                || !copyBinaryForMigration(sourceInfo.absoluteFilePath(), destination, error))
                return false;
            const QByteArray bytes = [&] {
                QFile file(sourceInfo.absoluteFilePath());
                return file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray{};
            }();
            const QString actualSha = QString::fromLatin1(
                QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
            if (!resource.sha256.isEmpty()
                && resource.sha256.compare(actualSha, Qt::CaseInsensitive) != 0) {
                resource.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("changed"));
                resource.metadata.insert(QStringLiteral("resource_warning"),
                                         QStringLiteral("源 BIN 内容与 Registry 中保存的 SHA256 不一致。"));
                resource.metadata.insert(QStringLiteral("last_seen_sha256"), actualSha);
            }
            resource.metadata.insert(QStringLiteral("source_original_path"),
                                     sourceInfo.absoluteFilePath());
        } else {
            relative = QStringLiteral("缺失/%1.bin").arg(resource.resourceId);
            resource.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("missing"));
            resource.metadata.insert(QStringLiteral("resource_warning"),
                                     QStringLiteral("外部 BIN 源文件不存在，请重新定位后导入。"));
            resource.metadata.insert(QStringLiteral("source_original_path"), raw);
        }
        QString validError;
        if (!binaryContext_.validateRegistryPath(relative, &validError)) {
            if (error) *error = validError;
            return false;
        }
        resource.filePath = relative;
        resource.metadata = BinaryResourceContext::withPathBase(
            resource.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
        for (auto &command : commands_) {
            if (!command.binaryPassthrough
                || command.commandId.compare(resource.resourceId, Qt::CaseInsensitive) != 0) continue;
            command.resourcePath = resource.filePath;
            command.metadata = resource.metadata;
            break;
        }
        changed = true;
    }
    if (!changed) {
        for (const auto &command : std::as_const(commands_)) {
            if (!command.binaryPassthrough || command.resourcePath.trimmed().isEmpty()) continue;
            const QString base = command.metadata.value(
                QLatin1String(BinaryResourceContext::PathBaseKey)).toString().trimmed();
            if (base.compare(QLatin1String(BinaryResourceContext::BinRootBase),
                             Qt::CaseInsensitive) == 0
                && QFileInfo(command.resourcePath).isAbsolute()) {
                if (error) *error = QStringLiteral(
                    "BIN Registry 包含未迁移的绝对路径：%1").arg(command.resourcePath);
                return false;
            }
        }
        return true;
    }
    QString saveError;
    if (!saveBinaryRegistry(&saveError)) {
        if (error) *error = saveError;
        return false;
    }
    return true;
}

bool CommandCatalog::save(const QString &path, QString *error) {
    // Direct Core/legacy GUI callers predate resource.bind and only provide
    // the catalog path.  Preserve that supported entry by establishing the
    // historical sibling commands directory exactly once.  Explicit VTP/API
    // bindings (including an intentionally empty bin_root) never enter this
    // compatibility branch.
    if (!binaryContext_.isConfigured() && !binaryContextExplicit_) {
        const QDir directory = catalogResourceDirectory(path);
        binaryContext_.configure(path, directory.filePath(QStringLiteral("commands")));
    }
    return saveImpl(path, error, true, nullptr);
}

bool CommandCatalog::saveMetadata(const QString &path, QString *error,
                                  QJsonObject *timing) {
    Q_UNUSED(path);
    return saveBinaryRegistry(error, timing);
}

bool CommandCatalog::saveProtocol(const QString &path, QString *error) {
    QJsonArray commands;
    QJsonArray logicalCommands;
    for (const auto &command : std::as_const(commands_)) {
        if (command.binaryPassthrough) continue;
        const QJsonObject item = toJson(command);
        commands.append(item);
        logicalCommands.append(item);
    }
    QJsonArray logicalResources;
    for (const auto &resource : std::as_const(resources_)) {
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0) continue;
        logicalResources.append(QJsonObject{{"resource_id", resource.resourceId},
                                            {"type", resource.type},
                                            {"name", resource.name},
                                            {"category", resource.category},
                                            {"file_path", resource.filePath},
                                            {"sha256", resource.sha256},
                                            {"size", resource.size},
                                            {"source_protocol_id", resource.sourceProtocolId},
                                            {"source_protocol_version", resource.sourceProtocolVersion},
                                            {"created_at", resource.createdAt},
                                            {"created_by", resource.createdBy},
                                            {"metadata", resource.metadata}});
    }
    const QJsonObject root{{"schema_version", "2.1"},
                           {"categories", QJsonArray::fromStringList(protocolCategories_)},
                           {"commands", commands},
                           {"logical_commands", logicalCommands},
                           {"resources", logicalResources}};
    if (!QDir().mkpath(QFileInfo(path).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建遥控协议目录。");
        return false;
    }
    QSaveFile file(path);
    const QByteArray bytes = QJsonDocument(root).toJson(QJsonDocument::Indented);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)
        || file.write(bytes) != bytes.size() || !file.commit()) {
        if (error) *error = file.errorString();
        return false;
    }
    if (error) error->clear();
    return true;
}

bool CommandCatalog::saveBinaryRegistry(QString *error, QJsonObject *timing) {
    if (timing) *timing = QJsonObject();
    if (!binaryContext_.isConfigured()) {
        if (error) *error = QStringLiteral("BIN 根目录尚未绑定，无法保存 Registry。");
        return false;
    }
    if (saveFailurePoint_ == QStringLiteral("registry_write")) {
        if (error) *error = QStringLiteral("无法保存 BIN artifact registry：故障注入");
        return false;
    }
    QJsonArray artifacts;
    QJsonArray resources;
    QList<ResourceMetadata> synchronizedResources;
    QSet<QString> currentGeneratedIds;
    for (const auto &resource : std::as_const(resources_))
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0
            || isManualBinRuntime(resource))
            synchronizedResources.append(resource);
    for (const auto &command : std::as_const(commands_)) {
        if (!command.binaryPassthrough) continue;
        if (isManualBinRuntime(command)) continue;
        const QString base = command.metadata.value(
            QLatin1String(BinaryResourceContext::PathBaseKey)).toString().trimmed();
        if (base.compare(QLatin1String(BinaryResourceContext::BinRootBase),
                         Qt::CaseInsensitive) == 0) {
            QString pathError;
            if (!binaryContext_.validateRegistryPath(command.resourcePath, &pathError)) {
                if (error) *error = pathError;
                return false;
            }
        }
        artifacts.append(QJsonObject{
            {QStringLiteral("artifact_id"), command.commandId},
            {QStringLiteral("resource_id"), command.commandId},
            {QStringLiteral("resource_type"), QStringLiteral("generated_artifact")},
            {QStringLiteral("resource_kind"), QStringLiteral("generated_artifact")},
            {QStringLiteral("name"), command.name},
            {QStringLiteral("category"), command.category},
            {QStringLiteral("target_type"), command.targetType},
            {QStringLiteral("path"), command.resourcePath},
            {QStringLiteral("size"), command.resourceSize},
            {QStringLiteral("sha256"), command.resourceSha256},
            {QStringLiteral("content_sha256"), command.resourceSha256},
            {QStringLiteral("source_protocol_id"), command.sourceProtocolId},
            {QStringLiteral("source_protocol_version"), command.sourceProtocolVersion},
            {QStringLiteral("created_at"), command.createdAt},
                                     {QStringLiteral("created_by"), command.createdBy},
                                     {QStringLiteral("metadata"), command.metadata}});
        currentGeneratedIds.insert(command.commandId.toCaseFolded());
        ResourceMetadata resource;
        resource.resourceId = command.commandId;
        resource.type = QStringLiteral("bin");
        resource.name = command.name;
        resource.category = command.category;
        resource.targetType = command.targetType;
        resource.filePath = command.resourcePath;
        resource.sha256 = command.resourceSha256;
        resource.size = command.resourceSize;
        resource.sourceProtocolId = command.sourceProtocolId;
        resource.sourceProtocolVersion = command.sourceProtocolVersion;
        resource.createdAt = command.createdAt;
        resource.createdBy = command.createdBy;
        resource.resourceKind = command.resourceKind;
        resource.metadata = command.metadata;
        synchronizedResources.append(resource);
        resources.append(QJsonObject{{"resource_id", command.commandId},
                                     {"type", QStringLiteral("bin")},
                                     {"name", command.name},
                                     {"category", command.category},
                                     {"target_type", command.targetType},
                                     {"file_path", command.resourcePath},
                                     {"sha256", command.resourceSha256},
                                     {"size", command.resourceSize},
                                     {"source_protocol_id", command.sourceProtocolId},
                                     {"source_protocol_version", command.sourceProtocolVersion},
                                     {"created_at", command.createdAt},
                                     {"created_by", command.createdBy},
                                     {"metadata", command.metadata}});
    }
    const QString registryPath = binaryContext_.registryPath();
    // Keep legacy manually imported rows available to older external
    // consumers, while excluding the current on-demand workset and rows whose
    // same ID is now explicitly represented as a generated artifact.
    if (QFileInfo::exists(registryPath)) {
        QFile previousRegistry(registryPath);
        if (!previousRegistry.open(QIODevice::ReadOnly)) {
            if (error) *error = QStringLiteral("无法读取现有 BIN Registry：%1")
                .arg(previousRegistry.errorString());
            return false;
        }
        QJsonParseError parseError;
        const QJsonDocument previous = QJsonDocument::fromJson(previousRegistry.readAll(),
                                                                &parseError);
        if (!previous.isObject()) {
            if (error) *error = QStringLiteral("现有 BIN Registry 无效：%1")
                .arg(parseError.errorString());
            return false;
        }
        const QJsonObject previousRoot = previous.object();
        const auto preserveLegacyManual = [&currentGeneratedIds, error](
                                              const QJsonValue &value,
                                              QJsonArray *destination) {
            if (!value.isObject() || !isManualBinRegistryRecord(value.toObject())) return true;
            QString idError;
            const QString id = resolveBinaryResourceId(value.toObject(), false, &idError);
            if (!idError.isEmpty()) {
                if (error) *error = idError;
                return false;
            }
            if (!id.isEmpty() && currentGeneratedIds.contains(id.toCaseFolded())) return true;
            destination->append(value);
            return true;
        };
        for (const QJsonValue &value : previousRoot.value(QStringLiteral("generated_artifacts")).toArray())
            if (!preserveLegacyManual(value, &artifacts)) return false;
        for (const QJsonValue &value : previousRoot.value(QStringLiteral("resources")).toArray())
            if (!preserveLegacyManual(value, &resources)) return false;
    }
    if (!QDir().mkpath(QFileInfo(registryPath).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建 BIN Registry 目录。");
        return false;
    }
    QElapsedTimer timer;
    timer.start();
    QSaveFile registry(registryPath);
    const QByteArray bytes = QJsonDocument(QJsonObject{
        {QStringLiteral("schema_version"), QStringLiteral("3.0")},
        {QStringLiteral("generated_artifacts"), artifacts},
        {QStringLiteral("resources"), resources}}).toJson(QJsonDocument::Indented);
    if (!registry.open(QIODevice::WriteOnly | QIODevice::Truncate)
        || registry.write(bytes) != bytes.size() || !registry.commit()) {
        if (error) *error = QStringLiteral("无法保存 BIN Registry：%1").arg(registry.errorString());
        return false;
    }
    resources_ = synchronizedResources;
    ++binaryRegistryGeneration_;
    ++revision_;
    if (timing) timing->insert(QStringLiteral("registry_save_ms"), timer.elapsed());
    if (error) error->clear();
    return true;
}

bool CommandCatalog::saveImpl(const QString &path, QString *error,
                              bool persistPayloads, QJsonObject *timing) {
    if (timing) *timing = QJsonObject();
    if (!binaryContext_.isConfigured()) {
        const bool hasBinaryResources = std::any_of(
            commands_.cbegin(), commands_.cend(), [](const CommandDefinition &command) {
                return command.binaryPassthrough && !isManualBinRuntime(command);
            });
        if (hasBinaryResources) {
            if (error) *error = QStringLiteral(
                "BIN 根目录尚未绑定，不能保存包含 BIN 资源的 Catalog。");
            return false;
        }
        QElapsedTimer protocolTimer;
        protocolTimer.start();
        const bool saved = saveProtocol(path, error);
        if (saved && timing)
            timing->insert(QStringLiteral("catalog_save_ms"), protocolTimer.elapsed());
        return saved;
    }
    QList<CommandDefinition> persisted = commands_;
    static const QStringList usageMetadataKeys{
        QStringLiteral("specification_id"), QStringLiteral("specification_name"),
        QStringLiteral("publication_revision"), QStringLiteral("step_name"),
        QStringLiteral("step_sequence"), QStringLiteral("archive_time_token"),
        QStringLiteral("logical_step_id"), QStringLiteral("step_id"),
        QStringLiteral("physical_step_id"), QStringLiteral("logicalStepId"),
        QStringLiteral("physicalStepId")};
    for (auto &command : persisted) {
        if (!command.binaryPassthrough || isManualBinRuntime(command)) continue;
        QString destination;
        if (command.resourcePath.trimmed().isEmpty()) {
            destination = binaryContext_.resolveWritePath(
                QStringLiteral("%1.bin").arg(command.commandId), error);
        } else {
            destination = binaryContext_.resolveReadPath(
                command.resourcePath, command.metadata, error);
        }
        if (destination.isEmpty()) return false;
        if (persistPayloads && !command.binaryData.isEmpty()) {
            if (!QDir().mkpath(QFileInfo(destination).absolutePath())) {
                if (error) *error = QString("无法创建 BIN 资源目录：%1").arg(QFileInfo(destination).absolutePath());
                return false;
            }
            QSaveFile payload(destination);
            if (!payload.open(QIODevice::WriteOnly) || payload.write(command.binaryData) != command.binaryData.size() || !payload.commit()) {
                if (error) *error = QString("无法保存 BIN 资源：%1").arg(destination);
                return false;
            }
        }
        // Release/Step usage belongs to the usage manifest, never to the
        // immutable content-addressed artifact identity. Older registries are
        // accepted on load and normalized on the next metadata commit.
        for (const auto &key : usageMetadataKeys) command.metadata.remove(key);
        command.resourcePath = binaryContext_.relativeToBinRoot(destination, error);
        if (command.resourcePath.isEmpty()) return false;
        command.metadata = BinaryResourceContext::withPathBase(
            command.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
        if (persistPayloads && !command.binaryData.isEmpty()) {
            command.resourceSha256 = QString::fromLatin1(QCryptographicHash::hash(command.binaryData, QCryptographicHash::Sha256).toHex());
            command.resourceSize = command.binaryData.size();
        } else {
            // Existing external resources stay external.  Do not read and
            // hash every BIN merely because another catalog field changed.
            const QFileInfo resourceInfo(destination);
            if (!resourceInfo.exists() || !resourceInfo.isFile()) {
                command.metadata.insert(QStringLiteral("resource_status"),
                                        QStringLiteral("missing"));
                command.metadata.insert(QStringLiteral("resource_warning"),
                    QStringLiteral("BIN 资源不存在：%1").arg(destination));
            } else {
                command.metadata.remove(QStringLiteral("resource_warning"));
                command.metadata.insert(QStringLiteral("resource_status"),
                                        QStringLiteral("available"));
                if (command.resourceSize <= 0) command.resourceSize = resourceInfo.size();
            }
        }
    }
    commands_ = persisted;
    QList<ResourceMetadata> persistedResources;
    for (const auto &resource : resources_) {
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0
            || isManualBinRuntime(resource))
            persistedResources.append(resource);
    }
    for (const auto &command : persisted) {
        if (!command.binaryPassthrough || isManualBinRuntime(command)) continue;
        ResourceMetadata resource;
        resource.resourceId = command.commandId;
        resource.type = QStringLiteral("bin");
        resource.name = command.name;
        resource.category = command.category;
        resource.targetType = command.targetType;
        resource.filePath = command.resourcePath;
        resource.sha256 = command.resourceSha256;
        resource.size = command.resourceSize;
        resource.sourceProtocolId = command.sourceProtocolId;
        resource.sourceProtocolVersion = command.sourceProtocolVersion;
        resource.createdAt = command.createdAt;
        resource.createdBy = command.createdBy;
        resource.resourceKind = command.resourceKind;
        resource.metadata = command.metadata;
        persistedResources.append(resource);
    }
    resources_ = persistedResources;
    QElapsedTimer catalogTimer;
    catalogTimer.start();
    if (!saveProtocol(path, error)) return false;
    if (timing) timing->insert(QStringLiteral("catalog_save_ms"), catalogTimer.elapsed());
    return saveBinaryRegistry(error, timing);
}

bool CommandCatalog::loadBinaryPayload(CommandDefinition *command, QString *error) const {
    if (!command || !command->binaryPassthrough) return true;
    if (!command->binaryData.isEmpty()) return true;
    if (command->resourcePath.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("BIN 指令缺少资源路径");
        return false;
    }
    const QString resource = binaryContext_.resolveReadPath(
        command->resourcePath, command->metadata, error, command->resourceSha256);
    if (resource.isEmpty()) return false;
    QFile payload(resource);
    if (!payload.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("BIN 资源 %1 的 SHA256 无法读取：路径 %2；期望 SHA %3，期望大小 %4；实际文件读取失败：%5")
            .arg(command->commandId, resource, command->resourceSha256).arg(command->resourceSize).arg(payload.errorString());
        return false;
    }
    const QByteArray bytes = payload.readAll();
    if (bytes.isEmpty()) {
        if (error) *error = QStringLiteral("BIN 资源为空");
        return false;
    }
    if (command->resourceSize > 0 && bytes.size() != command->resourceSize) {
        if (error) *error = QStringLiteral("BIN 资源 %1 大小不匹配：路径 %2；期望 %3，实际 %4")
            .arg(command->commandId, resource).arg(command->resourceSize).arg(bytes.size());
        return false;
    }
    const QString actual = QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
    // Older catalogs may carry a short/noncanonical digest. It is metadata
    // only and must not block a readback; always replace it with the complete
    // SHA256 after the payload has been materialized.
    if (isFullSha256Text(command->resourceSha256)
        && actual.compare(command->resourceSha256, Qt::CaseInsensitive) != 0) {
        if (error) *error = QStringLiteral("BIN 资源 %1 SHA256 不匹配：路径 %2；期望 %3，实际 %4")
            .arg(command->commandId, resource, command->resourceSha256, actual);
        return false;
    }
    command->binaryData = bytes;
    command->resourceSha256 = actual;
    command->resourceSize = bytes.size();
    return true;
}

bool CommandCatalog::loadBinaryPayload(const QString &idOrName, QString *error) {
    for (auto &command : commands_) {
        if (command.commandId.compare(idOrName, Qt::CaseInsensitive) == 0
            || command.name.compare(idOrName, Qt::CaseInsensitive) == 0)
            return loadBinaryPayload(&command, error);
    }
    if (error) *error = QString("未找到指令：%1").arg(idOrName);
    return false;
}

QList<CommandDefinition> CommandCatalog::logicalCommands() const {
    QList<CommandDefinition> result;
    for (const auto &command : commands_)
        if (!command.binaryPassthrough) result.append(command);
    return result;
}

QList<CommandDefinition> CommandCatalog::generatedArtifacts() const {
    QList<CommandDefinition> result;
    for (const auto &command : commands_)
        if (!isManualBinRuntime(command)
            && command.binaryPassthrough)
            result.append(command);
    return result;
}

const CommandDefinition *CommandCatalog::find(const QString &idOrName) const {
    for (const auto &command : commands_) {
        if (command.commandId.compare(idOrName, Qt::CaseInsensitive) == 0 ||
            command.name.compare(idOrName, Qt::CaseInsensitive) == 0) return &command;
    }
    return nullptr;
}

const CommandDefinition *CommandCatalog::findLogical(const QString &idOrName) const {
    for (const auto &command : commands_) {
        if (command.binaryPassthrough) continue;
        if (command.commandId.compare(idOrName, Qt::CaseInsensitive) == 0
            || command.name.compare(idOrName, Qt::CaseInsensitive) == 0) return &command;
    }
    return nullptr;
}

const CommandDefinition *CommandCatalog::findBinaryByResourceId(const QString &resourceId) const {
    const QString requested = resourceId.trimmed();
    if (requested.isEmpty()) return nullptr;
    for (const auto &command : commands_) {
        if (command.binaryPassthrough && command.commandId.compare(requested, Qt::CaseInsensitive) == 0)
            return &command;
    }
    for (const auto &resource : resources_) {
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0
            || resource.resourceId.compare(requested, Qt::CaseInsensitive) != 0) continue;
        for (const auto &command : commands_) {
            if (command.binaryPassthrough && command.commandId.compare(resource.resourceId, Qt::CaseInsensitive) == 0)
                return &command;
        }
    }
    return nullptr;
}

const CommandDefinition *CommandCatalog::findBinaryBySha256(const QString &sha256Value) const {
    const QString requested = sha256Value.trimmed();
    if (requested.isEmpty()) return nullptr;
    for (const auto &command : commands_) {
        if (command.binaryPassthrough
            && (command.resourceSha256.compare(requested, Qt::CaseInsensitive) == 0
                || (!command.binaryData.isEmpty()
                    && QString::fromLatin1(QCryptographicHash::hash(command.binaryData,
                                                                      QCryptographicHash::Sha256).toHex())
                           .compare(requested, Qt::CaseInsensitive) == 0)))
            return &command;
    }
    return nullptr;
}

bool CommandCatalog::resolveBinaryResource(const QString &resourceId, CommandDefinition *command,
                                           QString *errorCode, QString *errorMessage) const {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    CommandDefinition resolved;
    QString resolveError;
    if (!resolveBinaryResourceMetadata(resourceId, &resolved, &resolveError)) {
        const bool missing = resolveError.contains(QStringLiteral("未找到 BIN 资源"))
            || resolveError.contains(QStringLiteral("BIN 设置中未找到"));
        if (errorCode) *errorCode = missing
            ? QStringLiteral("BINARY_RESOURCE_NOT_FOUND")
            : QStringLiteral("BINARY_RESOURCE_ERROR");
        if (errorMessage) *errorMessage = resolveError;
        return false;
    }
    if (!command) return true;
    *command = resolved;
    // Sending must verify the managed file, even if import/generation cached bytes.
    if (!command->resourcePath.isEmpty()) command->binaryData.clear();
    QString loadError;
    if (!loadBinaryPayload(command, &loadError)) {
        if (errorCode) *errorCode = (loadError.contains(QStringLiteral("SHA256")) || loadError.contains(QStringLiteral("大小")))
            ? QStringLiteral("RESOURCE_INTEGRITY_FAILED")
            : QStringLiteral("BINARY_RESOURCE_ERROR");
        if (errorMessage) *errorMessage = loadError;
        return false;
    }
    if (command->resourceSize > 0 && command->binaryData.size() != command->resourceSize) {
        if (errorCode) *errorCode = QStringLiteral("RESOURCE_INTEGRITY_FAILED");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 资源大小不匹配：%1").arg(resourceId);
        return false;
    }
    const QString actual = QString::fromLatin1(QCryptographicHash::hash(command->binaryData, QCryptographicHash::Sha256).toHex());
    if (!command->resourceSha256.isEmpty()
        && actual.compare(command->resourceSha256, Qt::CaseInsensitive) != 0) {
        if (errorCode) *errorCode = QStringLiteral("RESOURCE_INTEGRITY_FAILED");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 资源 SHA256 不匹配：%1").arg(resourceId);
        return false;
    }
    command->resourceSha256 = actual;
    return true;
}

bool CommandCatalog::resolveBinaryResourceMetadata(const QString &resourceId,
                                                   CommandDefinition *command,
                                                   QString *error) const {
    if (error) error->clear();
    if (!command) {
        if (error) *error = QStringLiteral("BIN 资源输出对象为空。");
        return false;
    }
    const QString requested = resourceId.trimmed();
    if (requested.isEmpty()) {
        if (error) *error = QStringLiteral("resource_id 不能为空。");
        return false;
    }
    if (const auto *stored = findBinaryByResourceId(requested)) {
        *command = *stored;
        return true;
    }
    if (!binaryContext_.isConfigured()) {
        if (error) *error = QStringLiteral("BIN 根目录尚未绑定。");
        return false;
    }

    // A cleared manual workset is not active in the catalog, but its stable
    // ID remains persisted in bin-settings.json. Resolve only that exact
    // mapping; never scan the commands tree or register the result in memory.
    BinSettingsStore settings;
    QString settingsError;
    if (!settings.configure(binaryContext_.binRoot(), &settingsError)) {
        if (error) *error = QStringLiteral("无法读取 BIN 设置：%1").arg(settingsError);
        return false;
    }
    QString relativePath;
    if (!settings.pathForResourceId(requested, &relativePath, &settingsError)) {
        if (error) *error = settingsError;
        return false;
    }
    CommandDefinition manual;
    manual.commandId = settings.resourceId(relativePath);
    manual.name = QFileInfo(relativePath).completeBaseName();
    manual.category = QFileInfo(relativePath).path();
    if (manual.category.isEmpty() || manual.category == QStringLiteral("."))
        manual.category = QStringLiteral("未分类");
    manual.targetType = settings.targetType(relativePath);
    if (manual.targetType.isEmpty())
        manual.targetType = defaultBinTargetType(QFileInfo(relativePath).fileName());
    manual.binaryPassthrough = true;
    manual.resourceKind = QStringLiteral("manual_bin");
    manual.resourcePath = relativePath;
    manual.createdBy = QStringLiteral("manual-bin");
    manual.metadata.insert(QStringLiteral("binary_payload_semantics"),
                           settings.binaryPayloadSemantics(relativePath));
    manual.metadata.insert(QStringLiteral("source_key"), relativePath);
    manual.metadata.insert(QStringLiteral("original_file_name"),
                           QFileInfo(relativePath).fileName());
    manual.metadata = BinaryResourceContext::withPathBase(
        manual.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
    *command = manual;
    return true;
}

void CommandCatalog::upsert(const CommandDefinition &command) {
    for (auto &existing : commands_) {
        if (existing.commandId.compare(command.commandId, Qt::CaseInsensitive) == 0) {
            existing = command;
            ++revision_;
            return;
        }
    }
    commands_.append(command);
    ++revision_;
}

bool CommandCatalog::remove(const QString &commandId) {
    for (qsizetype i = 0; i < commands_.size(); ++i) {
        if (commands_[i].commandId.compare(commandId, Qt::CaseInsensitive) == 0) {
            commands_.removeAt(i);
            for (qsizetype resourceIndex = resources_.size() - 1; resourceIndex >= 0; --resourceIndex) {
                if (resources_[resourceIndex].type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) == 0
                    && resources_[resourceIndex].resourceId.compare(commandId, Qt::CaseInsensitive) == 0)
                    resources_.removeAt(resourceIndex);
            }
            ++revision_;
            ++binaryRegistryGeneration_;
            return true;
        }
    }
    return false;
}

bool CommandCatalog::loadBinaryRegistry(QString *error) {
    if (!binaryContext_.isConfigured()) {
        if (error) *error = QStringLiteral("BIN 根目录尚未绑定。");
        return false;
    }
    QList<CommandDefinition> logical;
    for (const auto &command : std::as_const(commands_))
        if (!command.binaryPassthrough) logical.append(command);
    QList<ResourceMetadata> nonBinaryResources;
    for (const auto &resource : std::as_const(resources_))
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0)
            nonBinaryResources.append(resource);

    const QString path = binaryContext_.registryPath();
    if (!QFileInfo::exists(path)) {
        commands_ = logical;
        resources_ = nonBinaryResources;
        ++revision_;
        ++binaryRegistryGeneration_;
        if (error) error->clear();
        return true;
    }
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("无法读取 BIN Registry：%1").arg(file.errorString());
        return false;
    }
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (!document.isObject()) {
        if (error) *error = QStringLiteral("BIN Registry 无效：%1").arg(parseError.errorString());
        return false;
    }
    const QJsonObject root = document.object();
    const bool currentSchema = root.value(QStringLiteral("schema_version"))
        .toString().startsWith(QLatin1Char('3'));
    const QString pathBase = currentSchema
        ? QLatin1String(BinaryResourceContext::BinRootBase)
        : QLatin1String(BinaryResourceContext::LegacyCatalogBase);
    const auto append = [&](const QJsonObject &object) {
        if (isManualBinRegistryRecord(object)) return true;
        ResourceMetadata resource;
        QString idError;
        resource.resourceId = resolveBinaryResourceId(object, false, &idError);
        if (!idError.isEmpty()) {
            if (error) *error = idError;
            return false;
        }
        resource.type = QStringLiteral("bin");
        resource.name = object.value(QStringLiteral("name")).toString(resource.resourceId);
        resource.category = object.value(QStringLiteral("category")).toString(QStringLiteral("."));
        resource.targetType = object.value(QStringLiteral("target_type")).toString()
            .trimmed().toLower();
        if (!isBinaryTargetType(resource.targetType)) {
            if (error) *error = QStringLiteral("BIN Registry target_type 无效：%1")
                .arg(resource.targetType);
            return false;
        }
        resource.filePath = object.value(QStringLiteral("file_path")).toString(
            object.value(QStringLiteral("path")).toString()).trimmed();
        QString hashError;
        resource.sha256 = resolveBinaryResourceSha256(object, &hashError);
        if (!hashError.isEmpty()) {
            if (error) *error = hashError;
            return false;
        }
        resource.size = object.value(QStringLiteral("size")).toInteger();
        resource.sourceProtocolId = object.value(QStringLiteral("source_protocol_id")).toString();
        resource.sourceProtocolVersion = object.value(QStringLiteral("source_protocol_version")).toString();
        resource.createdAt = object.value(QStringLiteral("created_at")).toString();
        resource.createdBy = object.value(QStringLiteral("created_by")).toString();
        QString rawResourceKind = object.value(QStringLiteral("resource_kind")).toString().trimmed();
        if (rawResourceKind.isEmpty())
            rawResourceKind = object.value(QStringLiteral("resource_type")).toString().trimmed();
        resource.resourceKind = normalizedResourceKind(rawResourceKind);
        if (resource.resourceKind.isEmpty()) resource.resourceKind = QStringLiteral("generated_artifact");
        if (resource.resourceKind == QStringLiteral("logical_command")) {
            if (error) *error = QStringLiteral(
                "BIN Registry 的物理资源不能使用 resource_kind=logical_command：%1")
                    .arg(resource.resourceId);
            return false;
        }
        resource.metadata = object.value(QStringLiteral("metadata")).toObject();
        if (!resource.metadata.contains(QLatin1String(BinaryResourceContext::PathBaseKey)))
            resource.metadata = BinaryResourceContext::withPathBase(resource.metadata, pathBase);
        if (resource.resourceId.isEmpty() || resource.filePath.isEmpty()) return true;
        for (const auto &existing : std::as_const(nonBinaryResources))
            if (existing.resourceId.compare(resource.resourceId, Qt::CaseInsensitive) == 0)
                return true;
        nonBinaryResources.append(resource);
        CommandDefinition command;
        command.commandId = resource.resourceId;
        command.name = resource.name;
        command.category = resource.category;
        if (!resource.targetType.isEmpty()) command.targetType = resource.targetType;
        command.binaryPassthrough = true;
        command.resourceKind = resource.resourceKind;
        command.resourcePath = resource.filePath;
        command.resourceSha256 = resource.sha256;
        command.resourceSize = resource.size;
        command.sourceProtocolId = resource.sourceProtocolId;
        command.sourceProtocolVersion = resource.sourceProtocolVersion;
        command.createdAt = resource.createdAt;
        command.createdBy = resource.createdBy;
        command.metadata = resource.metadata;
        logical.append(command);
        return true;
    };
    QSet<QString> seen;
    for (const QString &key : {QStringLiteral("generated_artifacts"), QStringLiteral("resources")}) {
        for (const QJsonValue &value : root.value(key).toArray()) {
            const QJsonObject object = value.toObject();
            QString idError;
            const QString id = resolveBinaryResourceId(object, false, &idError).toCaseFolded();
            if (!idError.isEmpty()) {
                if (error) *error = idError;
                return false;
            }
            if (id.isEmpty() || seen.contains(id)) continue;
            seen.insert(id);
            if (!append(object)) return false;
        }
    }
    file.close();
    commands_ = logical;
    resources_ = nonBinaryResources;
    if (!migrateBinaryRegistryPaths(error)) return false;
    ++revision_;
    ++binaryRegistryGeneration_;
    if (error) error->clear();
    return true;
}

QByteArray CommandEncoder::parseHex(const QString &text, bool *ok) {
    QString clean;
    for (const QChar c : text) if (!c.isSpace() && c != ':' && c != '-') clean.append(c);
    if (clean.startsWith("0x", Qt::CaseInsensitive)) clean.remove(0, 2);
    if (clean.isEmpty() || clean.size() % 2 != 0) { if (ok) *ok = false; return {}; }
    QByteArray result;
    result.reserve(clean.size() / 2);
    for (qsizetype i = 0; i < clean.size(); i += 2) {
        bool byteOk = false;
        const int value = clean.mid(i, 2).toInt(&byteOk, 16);
        if (!byteOk) { if (ok) *ok = false; return {}; }
        result.append(char(value));
    }
    if (ok) *ok = true;
    return result;
}

QString CommandEncoder::hex(const QByteArray &data) {
    return QString::fromLatin1(data.toHex(' ')).toUpper();
}

QList<FieldDefinition> defaultCcsdsPusHeaderFields() {
    QList<FieldDefinition> result; result.reserve(int(ccsdsPusHeaderSpecs().size()));
    for (const auto &spec : ccsdsPusHeaderSpecs()) {
        FieldDefinition field; field.name = QString::fromLatin1(spec.role);
        field.description = QString::fromUtf8(spec.displayName); field.remark = field.description;
        field.inputType = QString::fromLatin1(spec.type); field.outputType = field.inputType;
        field.type = field.inputType; field.byteOrder = QStringLiteral("big"); field.required = spec.parameter;
        field.packetRole = QString::fromLatin1(spec.role); field.packetBitOffset = spec.bitOffset;
        field.packetBitWidth = spec.bitWidth; field.packetFieldAutomatic = spec.automatic;
        if (spec.parameter) { field.inputMode = QStringLiteral("parameter"); field.packetFixedValueConfigured = true; }
        else {
            field.inputMode = QStringLiteral("fixed"); field.packetFixedValueConfigured = spec.zeroFixed;
            field.fixedValue = spec.zeroFixed ? QJsonValue(0) : QJsonValue(QJsonValue::Undefined);
            if (spec.automatic) field.required = false;
        }
        if (!spec.parameter && !spec.zeroFixed && !spec.automatic)
            field.remark += QStringLiteral("（请按协议配置固定值）");
        if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
            field.checksum.algorithm = QStringLiteral("unconfigured");
            field.checksum.startField = QStringLiteral("packet[0]");
            field.checksum.endField = QStringLiteral("payload[last]");
            field.checksum.resultType = QStringLiteral("uint16"); field.checksum.byteOrder = QStringLiteral("big");
            field.remark = QStringLiteral("末尾 16-bit 校验域，需明确配置计算规则");
        }
        result.append(std::move(field));
    }
    return result;
}

bool CommandEncoder::validateCcsdsPusLayout(const CommandDefinition &command, QString *error) {
    const auto fail = [error](const QString &message) { if (error) *error = message; return false; };
    if (command.packetFormat != QLatin1String(CcsdsPusPacketFormat)) return fail(QStringLiteral("packet_format 不是 zlq"));
    if (command.metadata.contains("zlq_memory_layout")
        && (!command.metadata.value("zlq_memory_layout").isBool()
            || (command.metadata.value("zlq_memory_layout").toBool() && !command.usesZlqMemoryLayout())))
        return fail(QStringLiteral("zlq_memory_layout 仅用于 ZLQ 内存修改与下卸协议，须为布尔值"));
    if (command.metadata.contains("pad_payload_to_even") && !command.metadata.value("pad_payload_to_even").isBool())
        return fail(QStringLiteral("pad_payload_to_even 必须为布尔值"));
    QHash<QString, int> indexByRole;
    for (int index = 0; index < command.fields.size(); ++index) {
        const auto &field = command.fields.at(index);
        if (field.packetRole.isEmpty()) {
            if (field.packetBitOffset != -1 || field.packetBitWidth || field.packetFieldAutomatic || !field.packetFixedValueConfigured)
                return fail(QStringLiteral("%1：未绑定 packet_role 的字段包含 CCSDS 包字段设置").arg(field.name));
            continue;
        }
        bool known = false;
        for (const auto &spec : ccsdsPusHeaderSpecs()) if (field.packetRole == QLatin1String(spec.role)) { known = true; break; }
        if (!known) return fail(QStringLiteral("%1：不支持的 CCSDS packet_role：%2").arg(field.name, field.packetRole));
        if (indexByRole.contains(field.packetRole)) return fail(QStringLiteral("CCSDS packet_role 重复：%1").arg(field.packetRole));
        indexByRole.insert(field.packetRole, index);
    }
    for (const auto &spec : ccsdsPusHeaderSpecs()) {
        const QString role = QString::fromLatin1(spec.role);
        if (!indexByRole.contains(role)) return fail(QStringLiteral("CCSDS/PUS 缺少包字段：%1").arg(role));
        const auto &field = command.fields.at(indexByRole.value(role));
        if (field.packetBitOffset != spec.bitOffset || field.packetBitWidth != spec.bitWidth)
            return fail(QStringLiteral("%1：packet_role 的 bitOffset/bitWidth 必须为 %2/%3").arg(role).arg(spec.bitOffset).arg(spec.bitWidth));
        const QString inputType = canonicalInputDataType(field.inputType);
        const QString expectedType = canonicalInputDataType(QString::fromLatin1(spec.type));
        const bool lookup = spec.parameter && inputType == QStringLiteral("对查值")
            && canonicalOutputDataType(field.outputType) == canonicalOutputDataType(expectedType);
        if (inputType != expectedType && !lookup) return fail(QStringLiteral("%1：packet_role 数据类型必须为 %2").arg(role, QString::fromLatin1(spec.type)));
        if (field.byteOrder.compare(QStringLiteral("big"), Qt::CaseInsensitive) != 0
            || !qFuzzyCompare(field.scale, 1.0) || !qFuzzyIsNull(field.offset))
            return fail(QStringLiteral("%1：CCSDS bit-field 必须按 big byte order 和无缩放值配置").arg(role));
        if (field.packetFieldAutomatic != spec.automatic) return fail(QStringLiteral("%1：packet_field_automatic 不符合该包字段").arg(role));
        if (spec.automatic) {
            if (field.inputMode != QStringLiteral("fixed") || field.packetFixedValueConfigured)
                return fail(QStringLiteral("%1：自动计算字段不能配置 fixed_value").arg(role));
            if (role == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
                const QString algorithm = field.checksum.algorithm.trimmed().toLower();
                if (algorithm.isEmpty()) return fail(QStringLiteral("packet_checksum 必须显式标记算法状态"));
                const QString start = field.checksum.startField.trimmed().isEmpty() ? QStringLiteral("packet[0]") : field.checksum.startField.trimmed();
                const QString end = field.checksum.endField.trimmed().isEmpty() ? QStringLiteral("payload[last]") : field.checksum.endField.trimmed();
                if ((start != QStringLiteral("packet[0]") && start != QStringLiteral("packet[6]")) || end != QStringLiteral("payload[last]"))
                    return fail(QStringLiteral("CCSDS/PUS packet_checksum 覆盖范围无效"));
                if (algorithm != QStringLiteral("unconfigured")) {
                    if (field.checksum.resultType.trimmed().toLower() != QStringLiteral("uint16")
                        || (field.checksum.byteOrder.trimmed().toLower() != QStringLiteral("big")
                            && field.checksum.byteOrder.trimmed().toLower() != QStringLiteral("little")))
                        return fail(QStringLiteral("CCSDS/PUS 校验输出须为 uint16 并设置 big/little 字节序"));
                    if (algorithm != QStringLiteral("sum") && algorithm != QStringLiteral("ck1_ck2"))
                        return fail(QStringLiteral("不支持的 CCSDS/PUS 校验算法：%1").arg(algorithm));
                }
            }
            continue;
        }
        if (spec.parameter) {
            if (field.inputMode == QStringLiteral("fixed") && !field.packetFixedValueConfigured)
                return fail(QStringLiteral("%1：固定字段值尚未配置").arg(role));
            const auto initial = field.inputMode == QStringLiteral("fixed") ? field.fixedValue : resolvedInputValue(field);
            if (!initial.isUndefined() && !initial.isNull()) {
                QByteArray bytes; QString encodeError;
                if (!encodeField(field, initial, &bytes, &encodeError)) return fail(QStringLiteral("%1：初始值无效：%2").arg(role, encodeError));
                quint64 value = 0;
                for (qsizetype i = 0; i < bytes.size(); ++i)
                    value = (value << 8) | quint8(field.byteOrder.compare(QStringLiteral("little"), Qt::CaseInsensitive) == 0 ? bytes.at(bytes.size() - i - 1) : bytes.at(i));
                if (spec.bitWidth < 64 && value >= (quint64(1) << spec.bitWidth)) return fail(QStringLiteral("%1：初始值超出 %2 bit 范围").arg(role).arg(spec.bitWidth));
            }
        } else {
            if (field.inputMode != QStringLiteral("fixed")) return fail(QStringLiteral("%1：包头固定字段必须为 input_mode=fixed").arg(role));
            if (!field.packetFixedValueConfigured) continue;
            QByteArray bytes; QString encodeError;
            if (!encodeField(field, field.fixedValue, &bytes, &encodeError)) return fail(QStringLiteral("%1：固定值无效：%2").arg(role, encodeError));
            if (bytes.size() > 8) return fail(QStringLiteral("%1：固定值宽度超出64 bit").arg(role));
            quint64 value = 0;
            for (qsizetype i = 0; i < bytes.size(); ++i)
                value = (value << 8) | quint8(field.byteOrder.compare(QStringLiteral("little"), Qt::CaseInsensitive) == 0 ? bytes.at(bytes.size() - i - 1) : bytes.at(i));
            if (spec.bitWidth < 64 && value >= (quint64(1) << spec.bitWidth)) return fail(QStringLiteral("%1：固定值超出 %2 bit 范围").arg(role).arg(spec.bitWidth));
        }
    }
    if (error) error->clear(); return true;
}

bool readPacketFieldBits(const QByteArray &packet, int bitOffset, int bitWidth, quint64 *value, QString *error) {
    if (!value || bitOffset < 0 || bitWidth <= 0 || bitWidth > 64 || quint64(bitOffset) + quint64(bitWidth) > quint64(packet.size()) * 8) {
        if (error) *error = QStringLiteral("packet bit-field is truncated or has an invalid range"); return false;
    }
    quint64 decoded = 0;
    for (int i = 0; i < bitWidth; ++i) { const int bit = bitOffset + i; decoded = (decoded << 1) | ((quint8(packet.at(bit / 8)) >> (7 - bit % 8)) & 1U); }
    *value = decoded; if (error) error->clear(); return true;
}

bool writePacketFieldBits(QByteArray *packet, int bitOffset, int bitWidth, quint64 value, QString *error) {
    if (!packet || bitOffset < 0 || bitWidth <= 0 || bitWidth > 64) { if (error) *error = QStringLiteral("packet bit-field has an invalid range"); return false; }
    if (bitWidth < 64 && value >= (quint64(1) << bitWidth)) { if (error) *error = QStringLiteral("packet bit-field value exceeds the declared width"); return false; }
    const quint64 bytes = (quint64(bitOffset) + quint64(bitWidth) + 7) / 8;
    if (bytes > quint64(std::numeric_limits<int>::max())) { if (error) *error = QStringLiteral("packet bit-field offset exceeds QByteArray capacity"); return false; }
    if (packet->size() < int(bytes)) packet->resize(int(bytes));
    for (int i = 0; i < bitWidth; ++i) { const int bit = bitOffset + i, index = bit / 8; const quint8 mask = quint8(1U << (7 - bit % 8)); quint8 byte = quint8(packet->at(index)); const int valueBit = bitWidth - 1 - i; byte = ((value >> valueBit) & 1U) ? quint8(byte | mask) : quint8(byte & quint8(~mask)); (*packet)[index] = char(byte); }
    if (error) error->clear(); return true;
}

bool CommandEncoder::encodeField(const FieldDefinition &field, const QJsonValue &input,
                                 QByteArray *output, QString *error) {
    QJsonValue value = field.inputMode == QStringLiteral("fixed") ? field.fixedValue : input;
    const QString inputType = resolvedInputDataType(field);
    const QString outputType = resolvedOutputDataType(field);

    if (inputType == QStringLiteral("指令组合")) {
        const QString selected = value.toString().trimmed();
        bool rawOk = false;
        const auto selectedBytes = parseHex(selected, &rawOk);
        for (const auto &option : field.inputOptions) {
            const auto entry = option.toObject();
            bool ok = false;
            const auto bytes = parseHex(entry.value("value").toString(), &ok);
            if (ok && (entry.value("label").toString() == selected || (rawOk && bytes == selectedBytes))) {
                output->append(bytes);
                return true;
            }
        }
        if (error) *error = QStringLiteral("%1：请选择协议中已定义的指令组合").arg(field.name);
        return false;
    }

    auto numericCandidate = [](QString text, QJsonValue *result) -> bool {
        text = text.trimmed();
        for (const QString &separator : {QStringLiteral("//"), QStringLiteral("="),
                                         QStringLiteral(":"), QStringLiteral("：")}) {
            const int index = text.indexOf(separator);
            if (index >= 0) {
                const QString left = text.left(index).trimmed();
                const QString right = text.mid(index + separator.size()).trimmed();
                bool leftOk = false;
                const qlonglong leftValue = left.toLongLong(&leftOk, left.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive) ? 16 : 10);
                if (leftOk) { *result = leftValue; return true; }
                bool rightOk = false;
                const qlonglong rightValue = right.toLongLong(&rightOk, right.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive) ? 16 : 10);
                if (rightOk) { *result = rightValue; return true; }
            }
        }
        bool ok = false;
        const qlonglong integer = text.toLongLong(&ok, text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive) ? 16 : 10);
        if (ok) { *result = integer; return true; }
        const double real = text.toDouble(&ok);
        if (ok) { *result = real; return true; }
        return false;
    };

    // The UI resolves HEX text and list labels to numbers before encoding.
    // Numeric API inputs still use decimal or 0x notation even when a
    // suggestion has a numeric label such as "84" with the value 0x84.
    if (value.isString() && isEditablePacketHeader(field))
        value = normalizedEnumScalar(value);

    // Enum/lookup metadata may accompany a numeric input_type in newer
    // catalogs. Resolve a displayed label before numeric encoding, while
    // retaining numeric raw values for callers that already send them.
    if (!resolvedInputOptions(field).isEmpty() && value.isString()) {
        bool matched = false;
        const QString wanted = value.toString().trimmed();
        for (const auto &option : resolvedInputOptions(field)) {
            QString label;
            QJsonValue candidate;
            if (option.isObject()) {
                const auto object = option.toObject();
                label = object.value(QStringLiteral("label")).toString(object.value(QStringLiteral("name")).toString());
                candidate = object.value(QStringLiteral("value"));
                if (candidate.isUndefined()) candidate = object.value(QStringLiteral("output_value"));
            } else if (option.isString()) {
                const QString raw = option.toString();
                label = raw;
                numericCandidate(raw, &candidate);
                for (const QString &separator : {QStringLiteral("//"), QStringLiteral("="),
                                                 QStringLiteral(":"), QStringLiteral("：")}) {
                    const int index = raw.indexOf(separator);
                    if (index < 0) continue;
                    QJsonValue leftValue;
                    const QString left = raw.left(index).trimmed();
                    if (numericCandidate(left, &leftValue)) label = raw.mid(index + separator.size()).trimmed();
                    else label = left;
                    break;
                }
            }
            if (label == wanted || label.startsWith(wanted + QStringLiteral(" //"))) {
                if (candidate.isUndefined() || candidate.isNull()) {
                    if (!numericCandidate(label, &candidate)) break;
                }
                value = candidate;
                matched = true;
                break;
            }
        }
        if (!matched && !field.enumValues.isEmpty() && field.enumValues.contains(wanted)) {
            value = field.enumValues.value(wanted);
            matched = true;
        }
        if (!matched && inputType == QStringLiteral("对查值") && outputType != QStringLiteral("值")) {
            // Only fall back after all labels (including numeric labels) have
            // been tried. Keep the exact decimal text for the scalar encoder.
            const auto code = lookupCode(value);
            if (!code.isEmpty()) {
                for (const auto &option : resolvedInputOptions(field)) {
                    const auto entry = option.toObject();
                    auto candidate = entry.value(QStringLiteral("value"));
                    if (candidate.isUndefined()) candidate = entry.value(QStringLiteral("output_value"));
                    if (lookupCode(candidate) != code) continue;
                    value = code;
                    matched = true;
                    break;
                }
            }
        }
        if (!matched && inputType == QStringLiteral("对查值")) {
            if (error) *error = QString("%1: 对查值不存在").arg(field.name);
            return false;
        }
    }

    if (inputType == QStringLiteral("按位编辑") && value.isObject()) {
        quint64 combined = 0;
        const auto supplied = value.toObject();
        int itemIndex = 0;
        for (const auto &item : field.bitItems) {
            if (!item.isObject()) continue;
            const auto object = item.toObject();
            auto intMember = [&](const QStringList &names, int fallback) {
                for (const QString &name : names) if (object.contains(name)) {
                    const auto candidate = object.value(name);
                    if (candidate.isDouble()) return candidate.toInt(fallback);
                    QString text = candidate.toString().trimmed();
                    // TCWorkStation's OneContentByBitEidit uses D0/D1...
                    // labels for bit positions.  The reader normally
                    // normalizes these, but accepting the legacy spelling
                    // here keeps hand-exported DTOs interoperable too.
                    if (text.startsWith(QStringLiteral("D"), Qt::CaseInsensitive)) text.remove(0, 1);
                    bool ok = false;
                    const int value = text.toInt(&ok, 10);
                    if (ok) return value;
                }
                return fallback;
            };
            const int high = intMember({QStringLiteral("high_bit"), QStringLiteral("start_high_bit"), QStringLiteral("startHigBit"), QStringLiteral("_StartHigBit"), QStringLiteral("high")}, -1);
            const int low = intMember({QStringLiteral("low_bit"), QStringLiteral("end_low_bit"), QStringLiteral("endLowBit"), QStringLiteral("_EndLowBit"), QStringLiteral("low")}, -1);
            if (high < low || low < 0 || high > 63) { ++itemIndex; continue; }
            QJsonValue selected;
            const QString key = object.value(QStringLiteral("name")).toString(object.value(QStringLiteral("id")).toString());
            if (!key.isEmpty() && supplied.contains(key)) selected = supplied.value(key);
            else if (supplied.contains(QString::number(itemIndex))) selected = supplied.value(QString::number(itemIndex));
            if (selected.isUndefined()) selected = object.value(QStringLiteral("value"));
            if (selected.isUndefined()) selected = object.value(QStringLiteral("current_value"));
            if (selected.isUndefined()) selected = object.value(QStringLiteral("bit_value"));
            if (selected.isUndefined()) {
                const int selectedIndex = intMember({QStringLiteral("selected_index"), QStringLiteral("SelectedIndex"), QStringLiteral("_SelectedIndex")}, -1);
                auto candidates = object.value(QStringLiteral("candidate_values")).toArray();
                if (candidates.isEmpty()) candidates = object.value(QStringLiteral("values")).toArray();
                if (candidates.isEmpty()) candidates = object.value(QStringLiteral("_ListPysContent")).toArray();
                if (selectedIndex >= 0 && selectedIndex < candidates.size()) selected = candidates.at(selectedIndex);
            }
            if (selected.isObject()) {
                const auto selectedObject = selected.toObject();
                selected = selectedObject.value(QStringLiteral("value"));
                if (selected.isUndefined()) selected = selectedObject.value(QStringLiteral("output_value"));
                if (selected.isUndefined()) selected = selectedObject.value(QStringLiteral("raw"));
                if (selected.isUndefined()) selected = selectedObject.value(QStringLiteral("code"));
            }
            if (selected.isString()) {
                QJsonArray candidates = object.value(QStringLiteral("candidate_values")).toArray();
                if (candidates.isEmpty()) candidates = object.value(QStringLiteral("values")).toArray();
                if (candidates.isEmpty()) candidates = object.value(QStringLiteral("options")).toArray();
                const QString wanted = selected.toString().trimmed();
                for (const auto &candidate : candidates) {
                    const QJsonObject entry = normalizedEnumEntry(candidate);
                    if (entry.isEmpty()) continue;
                    const QString label = entry.value(QStringLiteral("label")).toString().trimmed();
                    if (label == wanted) {
                        selected = entry.value(QStringLiteral("value"));
                        break;
                    }
                }
            }
            QJsonValue numeric;
            if (selected.isDouble()) numeric = selected;
            else if (!numericCandidate(selected.toString(), &numeric)) { ++itemIndex; continue; }
            const quint64 mask = high - low == 63 ? std::numeric_limits<quint64>::max() : ((quint64(1) << (high - low + 1)) - 1);
            combined |= (quint64(qMax<qint64>(0, numeric.toVariant().toLongLong())) & mask) << low;
            ++itemIndex;
        }
        value = QStringLiteral("0x%1").arg(combined, 0, 16);
    }

    if (outputType == QStringLiteral("值")) {
        bool ok = false;
        const auto bytes = parseHex(value.toString(), &ok);
        if (!ok) { if (error) *error = QString("%1: 原码必须是偶数字符 Hex").arg(field.name); return false; }
        output->append(bytes);
        return true;
    }
    if (inputType == QStringLiteral("原码") && value.isString()) {
        bool rawOk = false;
        const QByteArray raw = parseHex(value.toString(), &rawOk);
        if (rawOk && raw.size() <= 8) {
            quint64 number = 0;
            for (const char byte : raw) number = (number << 8) | quint8(byte);
            value = QStringLiteral("0x%1").arg(number, 0, 16);
        }
    }
    const bool little = outputType.endsWith(QStringLiteral("Inv"));
    const QString type = outputType.toLower().endsWith(QStringLiteral("inv"))
        ? outputType.left(outputType.size() - 3).toLower() : outputType.toLower();
    if (type == "float32" || type == "float64") {
        bool numericOk = false;
        const double semantic = value.isDouble() ? value.toDouble() : value.toString().toDouble(&numericOk);
        if (value.isDouble()) numericOk = true;
        if (!numericOk || !std::isfinite(semantic)) { if (error) *error = QString("%1: 不是有效数值").arg(field.name); return false; }
        if (field.hasMin && semantic < field.minimum) { if (error) *error = QString("%1: 小于最小值 %2").arg(field.name).arg(field.minimum); return false; }
        if (field.hasMax && semantic > field.maximum) { if (error) *error = QString("%1: 大于最大值 %2").arg(field.name).arg(field.maximum); return false; }
        const double encoded = semantic * field.scale + field.offset;
        QByteArray bytes;
        if (type == "float32") {
            const float f = float(encoded);
            bytes.resize(4);
            std::memcpy(bytes.data(), &f, 4);
        } else {
            bytes.resize(8);
            std::memcpy(bytes.data(), &encoded, 8);
        }
#if Q_BYTE_ORDER == Q_BIG_ENDIAN
        if (little) std::reverse(bytes.begin(), bytes.end());
#else
        if (!little) std::reverse(bytes.begin(), bytes.end());
#endif
        output->append(bytes);
        return true;
    }
    const bool signedType = type.startsWith("int") || type.startsWith("sint");
    QString bitsText = type;
    bitsText.remove("uint"); bitsText.remove("sint"); bitsText.remove("int");
    bool bitsOk = false;
    const int bits = bitsText.toInt(&bitsOk);
    if (!bitsOk || !QList<int>{8, 16, 24, 32, 48, 64}.contains(bits)) { if (error) *error = QString("%1: 不支持数据类型 %2").arg(field.name, inputType); return false; }
    bool numericOk = false;
    long double semantic = 0;
    if (value.isDouble()) {
        semantic = value.toDouble();
        numericOk = std::isfinite(value.toDouble());
    } else {
        QString token = value.toString().trimmed();
        const bool negative = token.startsWith('-');
        if (negative || token.startsWith('+')) token.remove(0, 1);
        if (token.startsWith("0x", Qt::CaseInsensitive)) {
            const quint64 magnitude = token.mid(2).toULongLong(&numericOk, 16);
            semantic = negative ? -static_cast<long double>(magnitude) : static_cast<long double>(magnitude);
        } else if (!token.contains('.') && !token.contains('e', Qt::CaseInsensitive)) {
            if (signedType) {
                const QString signedToken = negative ? QString("-") + token : token;
                semantic = static_cast<long double>(signedToken.toLongLong(&numericOk, 10));
            }
            else if (!negative) semantic = static_cast<long double>(token.toULongLong(&numericOk, 10));
        } else {
            const double parsed = (negative ? "-" + token : token).toDouble(&numericOk);
            semantic = parsed;
        }
    }
    if (!numericOk || !std::isfinite(semantic)) { if (error) *error = QString("%1: 不是有效数值").arg(field.name); return false; }
    if (field.hasMin && semantic < field.minimum) { if (error) *error = QString("%1: 小于最小值 %2").arg(field.name).arg(field.minimum); return false; }
    if (field.hasMax && semantic > field.maximum) { if (error) *error = QString("%1: 大于最大值 %2").arg(field.name).arg(field.maximum); return false; }
    const long double encoded = semantic * static_cast<long double>(field.scale) + static_cast<long double>(field.offset);
    // Preserve the legacy Convert.ToXxx(double) behavior: fractional conversion
    // results are rounded to nearest (ties-to-even under the default FP mode).
    const long double roundedEncoded = std::nearbyint(encoded);
    quint64 raw = 0;
    if (signedType) {
        const long double min = -std::ldexp(1.0L, bits - 1);
        const long double max = std::ldexp(1.0L, bits - 1) - 1.0L;
        if (roundedEncoded < min || roundedEncoded > max) { if (error) *error = QString("%1: 编码值越界").arg(field.name); return false; }
        raw = quint64(qint64(roundedEncoded));
        if (bits < 64) raw &= ((quint64(1) << bits) - 1);
    } else {
        const long double max = bits == 64 ? std::numeric_limits<quint64>::max() : (quint64(1) << bits) - 1;
        if (roundedEncoded < 0 || static_cast<long double>(roundedEncoded) > max) { if (error) *error = QString("%1: 编码值越界").arg(field.name); return false; }
        raw = quint64(roundedEncoded);
    }
    appendUnsigned(output, raw, bits / 8, little);
    return true;
}

static bool encodeZlqBlocks(const QJsonArray &blocks, QByteArray &body,
                            QList<PreviewSegment> &segments, QString &error) {
    if (blocks.isEmpty() || blocks.size() > 255) {
        error = QStringLiteral("ZLQ 块式写入需要 1–255 个内存块");
        return false;
    }
    body.append(char(blocks.size()));
    segments.append({"内存块数", "memory_block_count", -1, 0, 1, body});
    static const QRegularExpression addressPattern("^[0-9A-Fa-f]{1,8}$");
    static const QRegularExpression bytesPattern("^(?:[0-9A-Fa-f]{2})+$");
    for (qsizetype index = 0; index < blocks.size(); ++index) {
        const auto block = blocks.at(index).toObject();
        auto addressText = block.value("address").toString().trimmed();
        auto dataText = block.value("data").toString().simplified().remove(' ');
        if (addressText.startsWith("0x", Qt::CaseInsensitive)) addressText.remove(0, 2);
        if (dataText.startsWith("0x", Qt::CaseInsensitive)) dataText.remove(0, 2);
        if (!addressPattern.match(addressText).hasMatch() || dataText.size() > 2 * (65524 - body.size() - 8)
            || !bytesPattern.match(dataText).hasMatch()) {
            error = QStringLiteral("第 %1 块地址、HEX 数据或块长无效").arg(index + 1);
            return false;
        }
        const quint64 address = addressText.toULongLong(nullptr, 16);
        const auto data = QByteArray::fromHex(dataText.toLatin1());
        if (address + quint64(data.size()) > 0x100000000ULL) {
            error = QStringLiteral("第 %1 块超出 32 位地址范围").arg(index + 1);
            return false;
        }
        const int offset = body.size();
        appendUnsigned(&body, address, 4, false);
        appendUnsigned(&body, data.size(), 4, false);
        body.append(data);
        const auto label = QStringLiteral("块 %1").arg(index + 1);
        segments.append({label + " · 地址", "memory_block_address", -1, offset, 4, body.mid(offset, 4)});
        segments.append({label + " · 长度", "memory_block_length", -1, offset + 4, 4, body.mid(offset + 4, 4)});
        segments.append({label + " · 数据", "memory_block_data", -1, offset + 8, int(data.size()), data});
    }
    return true;
}

PreviewResult CommandEncoder::preview(const CommandDefinition &command, const QJsonObject &parameters,
                                      const AppConfig &config) const {
    PreviewResult result;
    result.commandId = command.commandId;
    result.commandName = command.name;
    result.targetType = command.targetType;
    result.riskLevel = command.riskLevel;
    result.parameters = parameters;
    result.environment = config.environment;
    result.target = targetFor(command, config);
    if (!command.enabled) { result.errorCode = "COMMAND_DISABLED"; result.errorMessage = "指令已禁用"; return result; }
    if (command.binaryPassthrough) {
        if (command.binaryData.isEmpty()) { result.errorCode = "BINARY_DATA_EMPTY"; result.errorMessage = "导入的 BIN 指令内容为空"; return result; }
        result.encoded = command.binaryData;
        result.segments.append({"固定 BIN", "binary", -1, 0, int(command.binaryData.size()), command.binaryData});
        result.ok = true;
        return result;
    }

    const bool ccsdsPus = command.packetFormat == QLatin1String(CcsdsPusPacketFormat);
    const bool custom = command.packetFormat == QStringLiteral("custom");
    const bool sunwise = command.packetFormat == QStringLiteral("sunwise_control");
    if (command.packetFormat != QLatin1String(LegacyVtcPacketFormat) && !ccsdsPus && !sunwise && !custom) {
        result.errorCode = QStringLiteral("PACKET_FORMAT_UNSUPPORTED");
        result.errorMessage = QStringLiteral("不支持的 packet_format：%1").arg(command.packetFormat);
        return result;
    }
    if (ccsdsPus) {
        result.sendabilityKnown = true;
        result.sendable = false;
        if (!validateCcsdsPusLayout(command, &result.errorMessage)) {
            result.errorCode = QStringLiteral("CCSDS_LAYOUT_INVALID");
            return result;
        }
    }

    if (command.usesZlqMemoryLayout() && !MemoryProtocolTemplate::validate(command, &result.errorMessage)) {
        result.errorCode = "MEMORY_TEMPLATE_INVALID";
        return result;
    }
    constexpr const char *memoryCellsKey = "__vtc_memory_cells";
    const QJsonArray memoryCells = parameters.value(QString::fromLatin1(memoryCellsKey)).toArray();
    const bool dynamicMemoryWrite = command.generatorType == QStringLiteral("memory_write") && !memoryCells.isEmpty();
    int firstDynamicField = -1;
    int lastDynamicField = -1;
    int countField = -1;
    for (int i = 0; i < command.fields.size(); ++i) {
        const auto &field = command.fields.at(i);
        if (field.memoryRole == QStringLiteral("write_count")) countField = i;
        if (dynamicMemoryWrite && (field.memoryRole == QStringLiteral("write_address") || field.memoryRole == QStringLiteral("write_data"))) {
            if (firstDynamicField < 0) firstDynamicField = i;
            lastDynamicField = i;
        }
    }
    if (dynamicMemoryWrite) {
        if (countField < 0 || firstDynamicField < 0 || lastDynamicField < firstDynamicField) {
            result.errorCode = "MEMORY_TEMPLATE_INVALID";
            result.errorMessage = "TCKR16 动态模板必须包含参数个数、写入地址和写入数据字段";
            return result;
        }
        for (int i = firstDynamicField; i <= lastDynamicField; ++i) {
            const auto role = command.fields.at(i).memoryRole;
            if (role != QStringLiteral("write_address") && role != QStringLiteral("write_data")) {
                result.errorCode = "MEMORY_TEMPLATE_INVALID";
                result.errorMessage = "TCKR16 动态地址/数据字段之间不能插入其它字段";
                return result;
            }
        }
    }

    QList<QByteArray> fieldChunks;
    QList<int> chunkFieldIndices;
    QList<int> segmentByChunk;
    QList<PreviewSegment> bodySegments;
    const auto appendField = [&](const FieldDefinition &field, int fieldIndex, const QJsonValue &value, const QString &displayName) -> bool {
        QByteArray chunk;
        if (!encodeField(field, value, &chunk, &result.errorMessage)) {
            result.errorCode = "PARAMETER_INVALID";
            return false;
        }
        fieldChunks.append(chunk);
        chunkFieldIndices.append(fieldIndex);
        bodySegments.append({displayName.isEmpty() ? field.name : displayName,
                             field.memoryRole.isEmpty() ? QStringLiteral("field") : field.memoryRole,
                             fieldIndex, 0, int(chunk.size()), chunk});
        segmentByChunk.append(bodySegments.size() - 1);
        return true;
    };

    const auto appendChecksumField = [&](const FieldDefinition &field, int fieldIndex) -> bool {
        if (!validateChecksumDefinition(command, fieldIndex, &result.errorMessage)) {
            result.errorCode = QStringLiteral("CHECKSUM_CONFIG_INVALID");
            return false;
        }
        const QString outputType = resolvedOutputDataType(field).toLower();
        const int width = outputType.startsWith(QStringLiteral("uint16")) ? 2
            : outputType == QStringLiteral("uint08") ? 1 : 0;
        if (width == 0) {
            result.errorCode = QStringLiteral("CHECKSUM_CONFIG_INVALID");
            result.errorMessage = QStringLiteral("%1：校验和输出必须是 uint8 或 uint16").arg(field.name);
            return false;
        }
        fieldChunks.append(QByteArray(width, char(0)));
        chunkFieldIndices.append(fieldIndex);
        bodySegments.append({field.name, QStringLiteral("field_checksum"), fieldIndex, 0, width, QByteArray(width, char(0))});
        segmentByChunk.append(bodySegments.size() - 1);
        return true;
    };

    for (int i = 0; i < command.fields.size();) {
        if (dynamicMemoryWrite && i == firstDynamicField) {
            for (int cellIndex = 0; cellIndex < memoryCells.size(); ++cellIndex) {
                const auto cell = memoryCells.at(cellIndex).toObject();
                for (int fieldIndex = firstDynamicField; fieldIndex <= lastDynamicField; ++fieldIndex) {
                    const auto &field = command.fields.at(fieldIndex);
                    const QString key = field.memoryRole == QStringLiteral("write_address") ? QStringLiteral("address") : QStringLiteral("data");
                    if (!cell.contains(key)) {
                        result.errorCode = "MEMORY_PARAMETER_INVALID";
                        result.errorMessage = QString("动态内存单元缺少 %1").arg(key == QStringLiteral("address") ? "地址" : "数据");
                        return result;
                    }
                    if (!appendField(field, fieldIndex, cell.value(key), QString("%1[%2]").arg(field.name).arg(cellIndex + 1))) return result;
                    const auto &word = fieldChunks.last();
                    if (word.size() != 4) {
                        result.errorCode = "MEMORY_PARAMETER_INVALID";
                        result.errorMessage = QStringLiteral("内存修改地址和数据必须编码为 4 字节。");
                        return result;
                    }
                    if (key == QStringLiteral("address")) {
                        const auto *raw = reinterpret_cast<const uchar *>(word.constData());
                        const bool little = resolvedOutputDataType(field).endsWith(QStringLiteral("Inv"));
                        const quint32 address = little ? qFromLittleEndian<quint32>(raw) : qFromBigEndian<quint32>(raw);
                        if (address % 4 != 0) {
                            result.errorCode = "MEMORY_PARAMETER_INVALID";
                            result.errorMessage = QStringLiteral("内存修改地址必须按 4 字节对齐。");
                            return result;
                        }
                    }
                }
            }
            i = lastDynamicField + 1;
            continue;
        }
        const auto &field = command.fields.at(i);
        if (!field.packetRole.isEmpty()) { ++i; continue; }
        if (resolvedInputDataType(field) == QStringLiteral("自动长度")) {
            if (!validateComputedLengthDefinition(command, i, &result.errorMessage)) { result.errorCode = "LENGTH_CONFIG_INVALID"; return result; }
            const int width = field.computedLength.resultType == "uint8" ? 1 : field.computedLength.resultType == "uint16" ? 2 : 4;
            fieldChunks.append(QByteArray(width, char(0))); chunkFieldIndices.append(i);
            bodySegments.append({field.name, "computed_length", i, 0, width, QByteArray(width, char(0))}); segmentByChunk.append(bodySegments.size()-1);
            ++i; continue;
        }
        if (resolvedInputDataType(field) == QStringLiteral("校验和")) {
            if (!appendChecksumField(field, i)) return result;
            ++i;
            continue;
        }
        QJsonValue value;
        if (field.inputMode == "fixed") value = field.fixedValue;
        else if (parameters.contains(field.name)) value = parameters.value(field.name);
        else if (!resolvedInputValue(field).isUndefined() && !resolvedInputValue(field).isNull()) value = resolvedInputValue(field);
        else if (field.required) { result.errorCode = "PARAMETER_REQUIRED"; result.errorMessage = QString("缺少参数: %1").arg(field.name); return result; }
        else value = 0;
        if (!appendField(field, i, value, {})) return result;
        ++i;
    }
    for (int fieldIndex = 0; fieldIndex < command.fields.size(); ++fieldIndex) {
        const auto &field = command.fields.at(fieldIndex);
        if (resolvedInputDataType(field) != QStringLiteral("自动长度")) continue;
        const auto range = wireRange(command, field.computedLength.startField, field.computedLength.endField);
        int output = -1;
        quint64 length = range.headerSize;
        for (int i = 0; i < fieldChunks.size(); ++i) {
            if (chunkFieldIndices.at(i) >= range.first && chunkFieldIndices.at(i) <= range.last) length += quint64(fieldChunks.at(i).size());
            if (chunkFieldIndices.at(i) == fieldIndex) output = i;
        }
        const int width = field.computedLength.resultType == "uint8" ? 1 : field.computedLength.resultType == "uint16" ? 2 : 4;
        const quint64 maximum = width == 4 ? quint64(0xffffffffu) : (quint64(1) << (width * 8)) - 1;
        if (length > maximum) { result.errorCode = "LENGTH_OVERFLOW"; result.errorMessage = QStringLiteral("自动长度 %1 = %2 bytes，超出 %3 范围").arg(field.name).arg(length).arg(field.computedLength.resultType); return result; }
        QByteArray encodedLength; appendUnsigned(&encodedLength, length, width, field.computedLength.byteOrder == "little");
        fieldChunks[output] = encodedLength; bodySegments[segmentByChunk.at(output)].bytes = encodedLength;
        bodySegments[segmentByChunk.at(output)].role = QStringLiteral("computed_length");
        result.fieldLengths.append(QJsonObject{{"field_index", fieldIndex}, {"field_name", field.name}, {"start_field", field.computedLength.startField},
            {"end_field", field.computedLength.endField}, {"result_type", field.computedLength.resultType},
            {"byte_order", field.computedLength.byteOrder}, {"value", qint64(length)}, {"hex", CommandEncoder::hex(encodedLength)}});
    }
    bool hasFieldChecksum = false, needsHeader = false;
    for (const auto &field : command.fields) {
        if (resolvedInputDataType(field) != QStringLiteral("校验和")) continue;
        hasFieldChecksum = true;
        needsHeader |= wireRange(command, field.checksum.startField, field.checksum.endField).headerSize > 0;
    }
    // Header lengths depend on the padded body. Resolve dependent checksums
    // together, in definition order, after those lengths have been written.
    auto finishChecksums = [&](const QByteArray &header, QByteArray *body) {
        for (int fieldIndex = 0; fieldIndex < command.fields.size(); ++fieldIndex) {
            const auto &field = command.fields.at(fieldIndex);
            if (resolvedInputDataType(field) != QStringLiteral("校验和")) continue;
            QByteArray checksumBytes;
            quint64 checksumValue = 0;
            if (!calculateFieldChecksum(field.checksum, command, header, fieldChunks, chunkFieldIndices,
                                        fieldIndex, &checksumBytes, &checksumValue, &result.errorMessage)) {
                result.errorCode = QStringLiteral("CHECKSUM_CONFIG_INVALID");
                return false;
            }
            int chunkIndex = -1;
            for (int index = 0; index < chunkFieldIndices.size(); ++index)
                if (chunkFieldIndices.at(index) == fieldIndex) { chunkIndex = index; break; }
            if (chunkIndex < 0) {
                result.errorCode = QStringLiteral("CHECKSUM_CONFIG_INVALID");
                result.errorMessage = QStringLiteral("校验和字段没有对应的 wire bytes：%1").arg(field.name);
                return false;
            }
            if (checksumBytes.size() != fieldChunks.at(chunkIndex).size()) {
                result.errorCode = "CHECKSUM_CONFIG_INVALID";
                result.errorMessage = QStringLiteral("校验结果长度与字段宽度不一致");
                return false;
            }
            if (body) body->replace(bodySegments.at(segmentByChunk.at(chunkIndex)).offset, checksumBytes.size(), checksumBytes);
            fieldChunks[chunkIndex] = checksumBytes;
            bodySegments[segmentByChunk.at(chunkIndex)].bytes = checksumBytes;
            bodySegments[segmentByChunk.at(chunkIndex)].length = checksumBytes.size();
            result.fieldChecksums.append({fieldIndex, field.name, field.checksum.algorithm,
                                          field.checksum.startField, field.checksum.endField,
                                          field.checksum.resultType, field.checksum.byteOrder,
                                          checksumValue, checksumBytes});
        }
        return true;
    };
    if (hasFieldChecksum && !needsHeader && !finishChecksums({}, nullptr)) return result;
    if (!hasFieldChecksum && command.auxChecksumOutputField > 0) {
        const int start = command.auxChecksumStartField - 1;
        const int end = command.auxChecksumEndField - 1;
        const int output = command.auxChecksumOutputField - 1;
        if (start < 0 || end < start || output < 0 || end >= command.fields.size() || output >= command.fields.size()
            || end >= output) {
            result.errorCode = "AUX_CHECKSUM_CONFIG_INVALID"; result.errorMessage = "内部校验字段索引无效"; return result;
        }
        FieldChecksumDefinition legacy;
        legacy.algorithm = QStringLiteral("sum");
        legacy.startField = command.fields.at(start).name;
        legacy.endField = command.fields.at(end).name;
        const QString outputType = resolvedOutputDataType(command.fields.at(output)).toLower();
        legacy.resultType = outputType.startsWith(QStringLiteral("uint16")) ? QStringLiteral("uint16")
            : outputType == QStringLiteral("uint08") ? QStringLiteral("uint8") : QString();
        legacy.byteOrder = QStringLiteral("big");
        QByteArray checksumBytes;
        quint64 checksumValue = 0;
        if (!calculateFieldChecksum(legacy, command, {}, fieldChunks, chunkFieldIndices,
                                    output, &checksumBytes, &checksumValue, &result.errorMessage)) {
            result.errorCode = "AUX_CHECKSUM_CONFIG_INVALID";
            return result;
        }
        int chunkIndex = -1;
        for (int index = 0; index < chunkFieldIndices.size(); ++index)
            if (chunkFieldIndices.at(index) == output) { chunkIndex = index; break; }
        if (chunkIndex < 0 || checksumBytes.size() != fieldChunks.at(chunkIndex).size()) {
            result.errorCode = "AUX_CHECKSUM_CONFIG_INVALID";
            result.errorMessage = "内部校验输出字段必须为 uint8/uint16";
            return result;
        }
        fieldChunks[chunkIndex] = checksumBytes;
        bodySegments[segmentByChunk.at(chunkIndex)].bytes = checksumBytes;
        bodySegments[segmentByChunk.at(chunkIndex)].length = checksumBytes.size();
    }

    QByteArray body;
    for (int i = 0; i < fieldChunks.size(); ++i) {
        bodySegments[segmentByChunk.at(i)].offset = body.size();
        body.append(fieldChunks.at(i));
    }
    if (sunwise || custom) {
        if (custom && (body.isEmpty() || body.size() > 65535 || command.includeHeader || command.autoReserve
                       || command.checksumBytes != 0 || command.generatorType != "normal" || needsHeader)) {
            result.errorCode = "CUSTOM_LAYOUT_INVALID";
            result.errorMessage = QStringLiteral("请检查自定义字段及校验范围，编码长度须为 1–65535 字节。");
            return result;
        }
        // VTC stores the inner data only. The selected node frames it at send time.
        if ((sunwise || command.metadata.contains("sunwise_control")) &&
            (body.isEmpty() ||
             !validSunwiseControl(command.metadata.value("sunwise_control").toObject()))) {
            result.errorCode = "LEGACY_MAIN_CONTROL_INVALID";
            result.errorMessage = QStringLiteral("主控数据区为空或接口绑定无效。");
            return result;
        }
        if (command.metadata.contains("sunwise_payload_size")) {
            const int size = command.metadata.value("sunwise_payload_size").toInt(-1);
            if (size < 1 || size > 65535) {
                result.errorCode = "LEGACY_MAIN_CONTROL_INVALID";
                result.errorMessage = QStringLiteral("主控数据区长度无效。");
                return result;
            }
            // As in ZlqCodec::placeMainControlFields, later fields may intentionally
            // overwrite part of a preceding value. Keep definition order.
            body = QByteArray(size, char(0));
            for (qsizetype i = 0; i < fieldChunks.size(); ++i) {
                const auto &field = command.fields.at(chunkFieldIndices.at(i));
                const int offset = field.metadata.value("sunwise_byte_offset").toInt(-1);
                const auto &bytes = fieldChunks.at(i);
                if (offset < 0 || offset > size || bytes.size() > size - offset) {
                    result.errorCode = "LEGACY_MAIN_CONTROL_INVALID";
                    result.errorMessage = QStringLiteral("字段“%1”超出主控数据区。").arg(field.name);
                    return result;
                }
                body.replace(offset, bytes.size(), bytes);
                bodySegments[segmentByChunk.at(i)].offset = offset;
            }
        }
        if (custom && command.fixedLength) {
            if (command.fixedLengthBytes < body.size() || command.fixedLengthBytes > 65535) {
                result.errorCode = "FIXED_LENGTH_TOO_SMALL";
                result.errorMessage = QStringLiteral("固定长度小于已编码字段长度或超过 65535 字节。");
                return result;
            }
            const int offset = int(body.size());
            const QByteArray fill(command.fixedLengthBytes - offset, char(command.fillByte));
            if (!fill.isEmpty()) bodySegments.append({"填充", "fill", -1, offset, int(fill.size()), fill});
            body.append(fill);
        }
        result.encoded = body;
        result.segments = bodySegments;
        result.sendabilityKnown = true;
        result.sendable = true;
        result.ok = true;
        return result;
    }
    if (command.usesZlqMemoryLayout()) {
        if (command.generatorType == "memory_write") {
            if (!encodeZlqBlocks(parameters.value("__vtc_memory_blocks").toArray(), body, bodySegments, result.errorMessage)) {
                result.errorCode = "MEMORY_PARAMETER_INVALID";
                return result;
            }
        } else {
            // The canonical dump fields already include the trailing AA byte.
            if (body.size() != 7 || quint8(body.back()) != 0xAA) {
                result.errorCode = "MEMORY_TEMPLATE_INVALID";
                result.errorMessage = QStringLiteral("ZLQ 下卸协议必须包含地址、长度与 AA 尾字节");
                return result;
            }
            const auto address = qFromBigEndian<quint32>(body.constData());
            const auto length = qFromBigEndian<quint16>(body.constData() + 4);
            if (!length || length > 32767 || quint64(address) + length > 0x100000000ULL) {
                result.errorCode = "MEMORY_PARAMETER_INVALID";
                result.errorMessage = QStringLiteral("ZLQ 下卸长度须为 1–32767 字节，且地址范围不能超出 32 位");
                return result;
            }
            body.prepend(char(0xE1));
            for (auto &segment : bodySegments) ++segment.offset;
            bodySegments.prepend({"内存下卸标识", "memory_dump_prefix", -1, 0, 1, body.left(1)});
        }
    }
    const bool fixedMemoryWrite = dynamicMemoryWrite && command.generatorType == QStringLiteral("memory_write")
        && command.fixedCount > 0;
    if (fixedMemoryWrite) {
        int dynamicBytes = 0;
        for (int i = 0; i < fieldChunks.size(); ++i) {
            const int fieldIndex = bodySegments.at(segmentByChunk.at(i)).fieldIndex;
            if (fieldIndex >= firstDynamicField && fieldIndex <= lastDynamicField)
                dynamicBytes += fieldChunks.at(i).size();
        }
        if (memoryCells.isEmpty() || dynamicBytes <= 0 || dynamicBytes % memoryCells.size() != 0) {
            result.errorCode = "MEMORY_TEMPLATE_INVALID";
            result.errorMessage = "固定条数模式无法计算单个内存数据单元长度";
            return result;
        }
        const int cellWidth = dynamicBytes / memoryCells.size();
        if (memoryCells.size() > command.fixedCount) {
            result.errorCode = "MEMORY_FIXED_COUNT_EXCEEDED";
            result.errorMessage = QString("实际内存数据单元数 %1 超过协议固定条数 %2")
                                      .arg(memoryCells.size()).arg(command.fixedCount);
            return result;
        }
        const int offset = body.size();
        const QByteArray fill((command.fixedCount - memoryCells.size()) * cellWidth, char(command.fillByte));
        body.append(fill);
        if (!fill.isEmpty()) bodySegments.append({"填充", "fill", -1, offset, int(fill.size()), fill});
    } else if (command.fixedLength && !ccsdsPus) {
        // TCKR16's standard memory-write packet stores effective_len and
        // checksum in packet_len, while packet type is outside that count.
        // Other fixed commands retain the legacy body+checksum behavior.
        const bool memoryWritePacketLength = command.includeHeader
            && command.generatorType == QStringLiteral("memory_write");
        const int targetBody = command.fixedLengthBytes - command.checksumBytes
            - (memoryWritePacketLength ? 1 : 0);
        if (targetBody < body.size()) { result.errorCode = "FIXED_LENGTH_TOO_SMALL"; result.errorMessage = "固定长度小于现有参数和校验总长度"; return result; }
        const int offset = body.size();
        const QByteArray fill(targetBody - body.size(), char(command.fillByte));
        body.append(fill);
        if (!fill.isEmpty()) bodySegments.append({"填充", "fill", -1, offset, int(fill.size()), fill});
    }
    if (ccsdsPus && command.fixedLength) {
        const int targetPayloadBytes = command.fixedLengthBytes - 16 - 2;
        if (targetPayloadBytes < body.size()) {
            result.errorCode = QStringLiteral("FIXED_LENGTH_TOO_SMALL");
            result.errorMessage = QStringLiteral("CCSDS/PUS 固定包长小于16字节头、用户数据和2字节校验之和");
            return result;
        }
        const int offset = body.size();
        const QByteArray fill(targetPayloadBytes - body.size(), char(command.fillByte));
        body.append(fill);
        if (!fill.isEmpty()) bodySegments.append({QStringLiteral("填充"), QStringLiteral("fill"), -1, offset, int(fill.size()), fill});
    }
    // ZLQ even padding takes precedence over the legacy odd-length reserve.
    // A fixed-length ZLQ format already includes any padding in its total.
    if (ccsdsPus && command.metadata.value("pad_payload_to_even").toBool()) {
        if (!command.fixedLength && body.size() % 2 != 0) {
            const int offset = body.size();
            body.append(char(command.fillByte));
            bodySegments.append({"填充", "fill", -1, offset, 1, QByteArray(1, char(command.fillByte))});
        }
    } else if (command.autoReserve && body.size() % 2 == 0) {
        const int offset = body.size();
        body.append(char(0xAA));
        bodySegments.append({"保留码", "reserve", -1, offset, 1, QByteArray(1, char(0xAA))});
    }

    QByteArray encoded;
    QByteArray header;
    if (ccsdsPus) {
        // CCSDS/PUS has a 16-byte primary/secondary header and a two-byte
        // checksum trailer. packet_data_length is total packet bytes minus 7.
        if (body.size() > 65524) {
            result.errorCode = QStringLiteral("CCSDS_PACKET_LENGTH_OVERFLOW");
            result.errorMessage = QStringLiteral("CCSDS/PUS payload %1 bytes makes total-7 exceed uint16").arg(body.size());
            return result;
        }
        encoded = QByteArray(16 + body.size() + 2, char(0));
        const quint64 dataLength = quint64(body.size()) + 11;
        int checksumFieldIndex = -1;
        const FieldDefinition *checksumField = nullptr;
        for (const auto &spec : ccsdsPusHeaderSpecs()) {
            int fieldIndex = -1;
            for (int index = 0; index < command.fields.size(); ++index) {
                if (command.fields.at(index).packetRole == QLatin1String(spec.role)) {
                    fieldIndex = index;
                    break;
                }
            }
            if (fieldIndex < 0) {
                result.errorCode = QStringLiteral("CCSDS_LAYOUT_INVALID");
                result.errorMessage = QStringLiteral("缺少 CCSDS packet_role：%1").arg(QString::fromLatin1(spec.role));
                return result;
            }
            const auto &field = command.fields.at(fieldIndex);
            if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
                checksumFieldIndex = fieldIndex;
                checksumField = &field;
                continue;
            }
            quint64 rawValue = 0;
            if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketDataLength)) {
                rawValue = dataLength;
            } else {
                QJsonValue input;
                if (field.inputMode.compare(QStringLiteral("fixed"), Qt::CaseInsensitive) == 0) {
                    if (!field.packetFixedValueConfigured) {
                        result.errorCode = QStringLiteral("PACKET_HEADER_VALUE_UNCONFIGURED");
                        result.errorMessage = QStringLiteral("%1 尚未配置真实协议固定值")
                            .arg(field.description.isEmpty() ? field.name : field.description);
                        return result;
                    }
                    input = field.fixedValue;
                } else if (parameters.contains(field.name)) {
                    input = parameters.value(field.name);
                } else {
                    input = resolvedInputValue(field);
                    if ((input.isUndefined() || input.isNull()) && field.required) {
                        result.errorCode = QStringLiteral("PARAMETER_REQUIRED");
                        result.errorMessage = QStringLiteral("缺少参数：%1").arg(field.name);
                        return result;
                    }
                    if (input.isUndefined() || input.isNull()) input = 0;
                }
                QByteArray fieldBytes;
                if (!encodeField(field, input, &fieldBytes, &result.errorMessage)) {
                    result.errorCode = QStringLiteral("PARAMETER_INVALID");
                    return result;
                }
                for (const char byte : fieldBytes) rawValue = (rawValue << 8) | quint8(byte);
            }
            if (!writePacketFieldBits(&encoded, field.packetBitOffset, field.packetBitWidth,
                                      rawValue, &result.errorMessage)) {
                result.errorCode = field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketDataLength)
                    ? QStringLiteral("CCSDS_PACKET_LENGTH_OVERFLOW")
                    : QStringLiteral("CCSDS_HEADER_FIELD_INVALID");
                return result;
            }
            const int firstByte = field.packetBitOffset / 8;
            const int byteCount = ((field.packetBitOffset % 8) + field.packetBitWidth + 7) / 8;
            result.segments.append({field.description.isEmpty() ? field.name : field.description,
                field.packetRole, fieldIndex, firstByte, byteCount, encoded.mid(firstByte, byteCount)});
            if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketDataLength))
                result.fieldLengths.append(QJsonObject{{"field_index", fieldIndex}, {"field_name", field.name},
                    {"start_field", "CCSDS packet byte 0"}, {"end_field", "payload last byte"},
                    {"result_type", "uint16"}, {"byte_order", "big"},
                    {"value", qint64(dataLength)}, {"hex", CommandEncoder::hex(encoded.mid(4, 2))}});
        }
        // Several header roles share a byte. Refresh previews after all bits were written.
        for (auto &segment : result.segments) segment.bytes = encoded.mid(segment.offset, segment.length);
        if (needsHeader && !finishChecksums(encoded.left(16), &body)) return result;
        encoded.replace(16, body.size(), body);
        for (auto segment : bodySegments) {
            segment.offset += 16;
            result.segments.append(std::move(segment));
        }
        const QString algorithm = checksumField->checksum.algorithm.trimmed().toLower();
        const QString checksumStart = checksumField->checksum.startField.trimmed().isEmpty()
            ? QStringLiteral("packet[0]") : checksumField->checksum.startField.trimmed();
        const qsizetype firstByte = checksumStart == QStringLiteral("packet[6]") ? 6 : 0;
        const bool ckPair = algorithm == QStringLiteral("ck1_ck2");
        const QString byteOrder = ckPair ? QStringLiteral("big") : checksumField->checksum.byteOrder.trimmed().toLower();
        quint16 checksum = 0;
        if (algorithm == QStringLiteral("unconfigured")) {
            result.checksumKnown = false;
            result.checksumValid = false;
            result.sendabilityKnown = true;
            result.sendable = false;
            result.sendabilityMessage = QStringLiteral("16-bit 校验算法尚未配置；预览不可发送，也不会生成可发送 BIN。");
        } else if (algorithm == QStringLiteral("sum") || ckPair) {
            if (ckPair) {
                // The two octets are ordered CK1, CK2. Represent zero residues
                // as FF exactly as the ZLQ plugin does, including after padding.
                CkPairAccumulator pair;
                for (qsizetype index = firstByte; index < encoded.size() - 2; ++index)
                    pair.add(quint8(encoded.at(index)));
                checksum = pair.result();
            } else {
                for (qsizetype index = firstByte; index < encoded.size() - 2; ++index)
                    checksum = quint16(checksum + quint8(encoded.at(index)));
            }
            QByteArray checksumBytes;
            appendUnsigned(&checksumBytes, checksum, 2, byteOrder == QStringLiteral("little"));
            encoded.replace(encoded.size() - 2, 2, checksumBytes);
            result.checksumKnown = true;
            result.checksumValid = true;
            result.sendabilityKnown = true;
            result.sendable = true;
        } else {
            result.errorCode = QStringLiteral("CCSDS_CHECKSUM_ALGORITHM_UNSUPPORTED");
            result.errorMessage = QStringLiteral("不支持的 CCSDS/PUS 16-bit 校验算法：%1").arg(algorithm);
            return result;
        }
        result.segments.append({checksumField->description.isEmpty() ? checksumField->name : checksumField->description,
            QStringLiteral("packet_checksum"), checksumFieldIndex, int(encoded.size() - 2), 2, encoded.right(2)});
        result.fieldChecksums.append({checksumFieldIndex, checksumField->name, algorithm, checksumStart,
            QStringLiteral("payload[last]"), QStringLiteral("uint16"), byteOrder, checksum, encoded.right(2)});
        result.encoded = encoded;
        result.ok = true;
        return result;
    }
    if (command.includeHeader) {
        if (body.size() > 255 || body.size() + 2 > 65535) { result.errorCode = "COMMAND_TOO_LONG"; result.errorMessage = "标准指令长度超出协议范围"; return result; }
        header.append(command.packetId);
        header.append(command.packetControl);
        appendUnsigned(&header, quint64(body.size() + 2), 2, false);
        header.append(char(command.packetType));
        header.append(char(body.size()));
        if (needsHeader && !finishChecksums(header, &body)) return result;
        encoded.append(header);
        encoded.append(body);
        quint8 sum = 0;
        for (qsizetype i = 6; i < encoded.size(); ++i) sum = quint8(sum + quint8(encoded[i]));
        encoded.append(char(sum));
    } else {
        encoded = body;
        quint16 sum = 0; // The legacy encoder uses UInt16, then writes it as 4 big-endian bytes.
        for (const char byte : body) sum = quint16(sum + quint8(byte));
        appendUnsigned(&encoded, sum, 4, false);
    }
    result.segments.clear();
    if (!header.isEmpty()) result.segments.append({"包头", "header", -1, 0, int(header.size()), header});
    const int bodyOffset = header.size();
    for (auto segment : bodySegments) {
        segment.offset += bodyOffset;
        result.segments.append(segment);
    }
    const int checksumBytes = command.includeHeader ? 1 : 4;
    result.segments.append({"校验", "checksum", -1, int(encoded.size() - checksumBytes), checksumBytes,
                            encoded.right(checksumBytes)});
    result.encoded = encoded;
    result.checksumKnown = true;
    result.checksumValid = true;
    result.ok = true;
    return result;
}


} // namespace vtc
