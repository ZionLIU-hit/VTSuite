#include "VerdictEngine.h"
#include "CounterIncrement.h"

#include "TestSpecificationJsonCodec.h"
#include "core/TelemetryRawComparison.h"
#include "formula/FormulaEngine.h"

#include <QDateTime>
#include <cmath>
#include <limits>

namespace {
enum class SampleKind { Current, Raw, Previous, Baseline };

struct Reference {
    QString name;
    QString canonical;
    QString sourceId;
    QString packetId;
    int index = -1;
    int element = -1;
    bool ambiguous = false;
    SampleKind kind = SampleKind::Current;
    int previous = 0;
};

using PacketIdResolver = VerdictEngine::TestingPacketId;

bool hasRoute(const TelemetryDefinition& definition, const Reference& reference,
              const PacketIdResolver& packetId)
{
    const auto& source = reference.sourceId;
    const auto& packet = reference.packetId;
    for (const auto& binding : definition.packetBindings) {
        const auto sources = !binding.sourceId.isEmpty() ? QStringList{binding.sourceId}
            : binding.resolvedPacket ? binding.resolvedPacket->sourceIds : QStringList{};
        if (!source.isEmpty() && !sources.contains(source)) continue;
        if (packet.isEmpty() || binding.packetId == packet) return true;
        if (packetId) {
            for (const auto& routeSource : sources) {
                if ((!source.isEmpty() && routeSource != source)) continue;
                if (binding.packetId == packetId(routeSource, packet)) return true;
            }
        }
    }
    return packet.isEmpty() && definition.sourceIds.contains(source);
}

Reference bindReference(const TelemetryStore& store, const QString& text,
                        const PacketIdResolver& packetId, bool formula = false,
                        const QString& source = {}, const QString& packet = {})
{
    Reference reference;
    reference.name = text.trimmed();
    reference.sourceId = source;
    reference.packetId = packet;
    const QChar quote(0x60);
    if (formula) {
        const qsizetype dot = reference.name.lastIndexOf(QLatin1Char('.'));
        const qsizetype quoteEnd = reference.name.lastIndexOf(quote);
        if (dot >= 0 && dot > quoteEnd) {
            const QString suffix = reference.name.mid(dot + 1).toLower();
            if (suffix == QStringLiteral("raw")) reference.kind = SampleKind::Raw;
            else if (suffix == QStringLiteral("baseline")) reference.kind = SampleKind::Baseline;
            else if (suffix.size() == 4 && suffix.startsWith(QStringLiteral("pre"))
                     && suffix.back() >= QLatin1Char('1') && suffix.back() <= QLatin1Char('9')) {
                reference.kind = SampleKind::Previous;
                reference.previous = suffix.back().digitValue();
            }
            if (reference.kind != SampleKind::Current || suffix == QStringLiteral("value"))
                reference.name.truncate(dot);
        }
        reference.name.remove(quote);
    }

    QString field = reference.name;
    if (source.isEmpty() && packet.isEmpty()) {
        reference.index = store.indexForReference(field, &reference.element);
        if (reference.index < 0) {
            const qsizetype first = field.indexOf(QLatin1Char('/'));
            const qsizetype second = first >= 0 ? field.indexOf(QLatin1Char('/'), first + 1) : -1;
            if (first <= 0 || second <= first + 1 || second == field.size() - 1) return reference;
            reference.sourceId = field.left(first);
            reference.packetId = field.mid(first + 1, second - first - 1);
            field = field.mid(second + 1);
        }
    } else {
        reference.name = QStringLiteral("%1/%2/%3").arg(source, packet, field);
    }
    if (reference.index < 0) {
        const qsizetype bracket = field.lastIndexOf(QLatin1Char('['));
        const QString id = bracket >= 0 ? field.left(bracket) : field;
        for (int i = 0; i < store.size(); ++i) {
            const auto& definition = store.definition(i);
            if (definition.id != id && definition.originalId != id
                && !definition.aliases.contains(id)) continue;
            if (!hasRoute(definition, reference, packetId)) continue;
            int element = -1;
            if (bracket >= 0 && store.indexForReference(definition.id + field.mid(bracket), &element) != i)
                continue;
            if (reference.index >= 0) {
                reference.index = -1;
                reference.ambiguous = true;
                return reference;
            }
            reference.index = i;
            reference.element = element;
        }
    }
    if (reference.index >= 0) {
        reference.canonical = store.definition(reference.index).id;
        if (reference.element >= 0)
            reference.canonical += QStringLiteral("[%1]").arg(reference.element);
    }
    return reference;
}

Reference bindStructuredReference(const TelemetryStore& store, const QJsonObject& criterion,
                                  const PacketIdResolver& packetId)
{
    const QJsonValue specRef = criterion.value("telemetry_ref");
    const auto identity = specRef.toObject();
    const auto id = specRef.toString(identity.value("telemetryId")
        .toString(criterion.value("telemetry_id").toString()));
    const auto source = identity.value("sourceId").toString(criterion.value("source_id").toString());
    const auto packet = identity.value("packetId").toString(criterion.value("packet_id").toString());
    return bindReference(store, id, packetId, false, source, packet);
}

std::optional<quint64> unsignedValue(const QJsonValue& value)
{
    quint64 output = 0;
    if (value.isString() && parseTelemetryRawLiteral(value.toString(), &output)) return output;
    constexpr double maxExactJsonNumber = 9007199254740991.0;
    const double number = value.toDouble(-1.0);
    if (number >= 0.0 && number <= maxExactJsonNumber && std::floor(number) == number)
        return static_cast<quint64>(number);
    return {};
}

std::optional<qint64> enumTarget(const QJsonValue& value)
{
    if (value.isString()) {
        bool valid = false;
        const qint64 code = value.toString().toLongLong(&valid);
        return valid ? std::optional<qint64>(code) : std::nullopt;
    }
    const auto code = value.toInteger(std::numeric_limits<qint64>::min());
    return code == value.toInteger(std::numeric_limits<qint64>::max())
        ? std::optional<qint64>(code) : std::nullopt;
}

std::optional<quint64> counterIncrement(const QJsonObject& criterion)
{
    // Legacy step atoms used the operator name as the count field.
    if (CounterIncrement::mode(criterion) == "exact" && !criterion.contains("increment")
        && criterion.contains("counter_increment"))
        return unsignedValue(criterion.value("counter_increment"));
    const auto increment = CounterIncrement::target(criterion);
    return unsignedValue(increment.isUndefined() ? QJsonValue(1) : increment);
}

// Integer types are storage buckets. A two-bit slice may be represented by
// UInt8 and a three-byte counter by UInt32. Match the logical decoder width.
int counterWidth(const TelemetryDefinition& field)
{
    if (field.bitFieldSigned || (field.isDerived && !field.isDerivedBitField)) return 0;
    int nativeWidth = 0;
    switch (field.dataType) {
    case TelemetryDataType::Boolean: return 1;
    case TelemetryDataType::BitField:
    case TelemetryDataType::Enum:
    case TelemetryDataType::UInt8:
    case TelemetryDataType::UInt8Array: nativeWidth = 8; break;
    case TelemetryDataType::UInt16:
    case TelemetryDataType::UInt16Array: nativeWidth = 16; break;
    case TelemetryDataType::UInt32:
    case TelemetryDataType::UInt32Array: nativeWidth = 32; break;
    case TelemetryDataType::UInt64: nativeWidth = 64; break;
    default: return 0;
    }
    if (field.bitWidth < 0 || field.bitWidth > 64) return 0;
    if (field.elementCount > 1) {
        const auto bytes = field.elementLength > 0 ? field.elementLength
            : field.declaredLength > 0 ? field.declaredLength / field.elementCount : 0;
        return bytes > 8 ? 0 : bytes > 0 ? int(bytes * 8) : nativeWidth;
    }
    // A logical subfield may list positions for its entire parent word.
    if (field.isDerivedBitField) return field.bitWidth;
    if (!field.positions.isEmpty()) {
        int width = 0;
        for (const auto& position : field.positions) {
            if (position.bit < -1 || position.bit > 7) return 0;
            width += position.bit < 0 ? 8 : 1;
            if (width > 64) return 0;
        }
        return width;
    }
    if (field.bitWidth > 0) return field.bitWidth;
    if (field.declaredLength > 8) return 0;
    return field.declaredLength > 0 ? int(field.declaredLength * 8) : nativeWidth;
}

// A zero modulus represents exactly 2^64 after successful validation.
quint64 counterModulus(const QJsonObject& criterion, int width)
{
    if (const auto explicitModulus = unsignedValue(criterion.value("wrap_modulus")))
        return *explicitModulus;
    return RelativeVerdictEvaluator::modulusForWidth(
        criterion.value("telemetry_width_bits").toInt(width));
}

QString counterIssue(const QJsonObject& criterion, const TelemetryDefinition& definition)
{
    const auto mode = CounterIncrement::mode(criterion);
    if (!CounterIncrement::validMode(mode))
        return QStringLiteral("计数增加模式必须是 exact、any 或 none。");
    const auto increment = counterIncrement(criterion);
    if (mode == "exact" && (!increment || *increment == 0))
        return QStringLiteral("计数判据的增加次数必须为正整数。");
    const int width = counterWidth(definition);
    if (!width)
        return QStringLiteral("计数增加需要 1 至 64 位的无符号整数、位域或布尔遥测。");
    if (criterion.contains("wrap_modulus")
        && unsignedValue(criterion.value("wrap_modulus")).value_or(0) == 0)
        return QStringLiteral("计数判据的回绕模数必须为正整数。");
    if (criterion.contains("telemetry_width_bits")) {
        const int configured = criterion.value("telemetry_width_bits").toInt();
        if (configured < 1 || configured > width)
            return QStringLiteral("计数判据的原码位宽必须在 1 至 %1 位之间。").arg(width);
    }
    const auto modulus = counterModulus(criterion, width);
    if (width < 64 && modulus > RelativeVerdictEvaluator::modulusForWidth(width))
        return QStringLiteral("回绕模数超出 %1 位遥测的取值范围。").arg(width);
    if (mode == "exact" && modulus > 0 && *increment >= modulus)
        return QStringLiteral("计数判据的增加次数必须小于回绕模数 %1。").arg(modulus);
    return {};
}

std::optional<quint64> rawBits(const TelemetryRuntimeValue& value, int element)
{
    quint64 result = 0;
    if (element < 0) return telemetryLogicalRawBits(value, &result)
        ? std::optional<quint64>(result) : std::nullopt;
    const auto raw = value.logicalRawHexArray.value(element);
    if (!raw.isEmpty() && parseTelemetryRawLiteral(QStringLiteral("0x") + raw, &result)) return result;
    TelemetryRuntimeValue scalar;
    scalar.rawInteger = value.rawIntegerArray.value(element);
    scalar.logicalRawBitWidth = value.logicalRawBitWidth;
    return telemetryLogicalRawBits(scalar, &result) ? std::optional<quint64>(result) : std::nullopt;
}

std::optional<double> engineeringValue(const TelemetryRuntimeValue& value, int element)
{
    if (element >= value.engineeringArray.size()) return {};
    const double engineering = element < 0 ? value.engineeringValue : value.engineeringArray.at(element);
    return std::isfinite(engineering) ? std::optional<double>(engineering) : std::nullopt;
}

std::optional<qint64> enumCode(const TelemetryRuntimeValue& value, int element)
{
    bool ok = false;
    const QString text = element < 0 ? value.rawInteger : value.rawIntegerArray.value(element);
    const qint64 exact = text.toLongLong(&ok);
    if (ok) return exact;
    if (!text.isEmpty() || element >= value.rawArray.size()) return {};
    const double raw = element < 0 ? value.rawValue : value.rawArray.at(element);
    const double limit = std::ldexp(1.0, 63);
    if (raw >= -limit && raw < limit && raw == std::floor(raw)) return static_cast<qint64>(raw);
    return {};
}

QString enumDisplay(const TelemetryDefinition& definition, qint64 code)
{
    const auto label = definition.enumMapping.value(code).trimmed();
    const auto number = QString::number(code);
    return label.isEmpty() ? number : QStringLiteral("%1（%2）").arg(label, number);
}

QString engineeringDisplay(const TelemetryDefinition& definition, const TelemetryRuntimeValue& sample,
                           int element, double value)
{
    // Only attach a raw code's meaning to an unchanged engineering reading.
    if (!definition.enumMapping.isEmpty() && !definition.formula.has_value()
        && definition.scale.value_or(1.0) == 1.0 && definition.bias == 0.0) {
        const auto code = enumCode(sample, element);
        if (code && static_cast<double>(*code) == value) return enumDisplay(definition, *code);
    }
    return QString::number(value, 'g', 16);
}

QJsonObject diagnostic(const Reference& ref, const TelemetryDefinition& definition, const TelemetryRuntimeValue& sample,
                       const TelemetryStore::SampleStamp& stamp, qint64 nowNs)
{
    const qint64 receiveNs = stamp.receiveTimestampNs > 0
        ? stamp.receiveTimestampNs : sample.receiveTimestampNs;
    QJsonObject result{{"telemetry_id", ref.canonical},
                       {"reference", ref.name},
                       {"sample_sequence", QString::number(stamp.sequence)},
                       {"frame_sequence", QString::number(stamp.frameSequence)},
                       {"frame_ordinal", stamp.frameOrdinal},
                       {"sample_time_ns", QString::number(sample.sourceTimestampNs)},
                       {"receive_time_ns", QString::number(receiveNs)},
                       {"quality", dataQualityString(sample.quality)}};
    if (!definition.name.isEmpty()) result.insert("telemetryName", definition.name);
    if (!ref.sourceId.isEmpty()) result.insert("source_id", ref.sourceId);
    if (!ref.packetId.isEmpty()) result.insert("packet_id", ref.packetId);
    if (receiveNs > 0) {
        const qint64 ageMs = nowNs > receiveNs ? (nowNs - receiveNs) / 1000000LL : 0;
        result.insert("age_ms", ageMs);
    }
    if (sample.updateSequence > 0) {
        if (const auto value = engineeringValue(sample, ref.element))
            result.insert("value", *value);
        if (const auto raw = rawBits(sample, ref.element))
            result.insert("raw", QString::number(*raw));
    }
    return result;
}

QString sampleIssue(const TelemetryRuntimeValue& sample,
                    const TelemetryStore::SampleStamp& stamp,
                    const QJsonObject& diagnostic, const QJsonObject& context,
                    qint64 maxAgeMs)
{
    if (sample.updateSequence == 0) return QStringLiteral("NOT_RECEIVED");
    if (sample.quality == DataQuality::Stale
        || (maxAgeMs > 0 && diagnostic.value("age_ms").toInteger() > maxAgeMs))
        return QStringLiteral("STALE");
    if (sample.quality != DataQuality::Valid) return QStringLiteral("INVALID_QUALITY");
    const auto minimumSequence = unsignedValue(context.value("waterline_sequence")).value_or(0);
    const auto minimumReceiveNs = unsignedValue(context.value("waterline_receive_ns")).value_or(0);
    const auto receiveNs = unsignedValue(diagnostic.value("receive_time_ns")).value_or(0);
    // A frame may advance the sequence between preflight and the UDP write.
    // Compare the process-local receive time as well, including within one UTC ms.
    const auto boundary = unsignedValue(context.value("waterline_monotonic_ns")).value_or(0);
    if ((minimumSequence > 0 && stamp.sequence <= minimumSequence)
        || (minimumReceiveNs > 0 && receiveNs < minimumReceiveNs)
        || (boundary > 0 && (stamp.receiveMonotonicNs <= 0 || quint64(stamp.receiveMonotonicNs) <= boundary)))
        return QStringLiteral("BEFORE_WATERLINE");
    return {};
}

QJsonObject resultFor(const QString& state, const QJsonArray& diagnostics, const QString& error = {})
{
    QJsonObject result{{"state", state}, {"matched", state == QStringLiteral("TRUE")},
                       {"diagnostics", diagnostics}};
    if (!error.isEmpty()) result.insert("error", error);
    return result;
}

bool validRawOperation(const QJsonObject& criterion)
{
    const QString op = criterion.value("op").toString();
    if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
        const auto lower = unsignedValue(criterion.value("raw_lower").isUndefined()
            ? criterion.value("lower") : criterion.value("raw_lower"));
        const auto upper = unsignedValue(criterion.value("raw_upper").isUndefined()
            ? criterion.value("upper") : criterion.value("raw_upper"));
        return lower && upper && *lower <= *upper;
    }
    static const QSet<QString> operations{"equal", "not_equal", "greater", "greater_equal",
                                           "less", "less_equal"};
    return operations.contains(op) && unsignedValue(criterion.value("raw_target").isUndefined()
        ? criterion.value("value") : criterion.value("raw_target")).has_value();
}

QJsonObject canonicalRawCriterion(QJsonObject criterion)
{
    for (const auto& pair : {std::pair{"raw_target", "value"}, std::pair{"raw_lower", "lower"},
                             std::pair{"raw_upper", "upper"}}) {
        const auto value = criterion.value(pair.first);
        if (const auto raw = unsignedValue(value.isUndefined() ? criterion.value(pair.second) : value))
            criterion.insert(pair.first, QString::number(*raw));
    }
    return criterion;
}

bool matchesRaw(quint64 actual, const QJsonObject& criterion)
{
    const QString op = criterion.value("op").toString();
    if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
        const bool inside = actual >= *unsignedValue(criterion.value("raw_lower"))
            && actual <= *unsignedValue(criterion.value("raw_upper"));
        return op == QStringLiteral("between") ? inside : !inside;
    }
    const auto target = *unsignedValue(criterion.value("raw_target"));
    if (op == QStringLiteral("equal")) return actual == target;
    if (op == QStringLiteral("not_equal")) return actual != target;
    if (op == QStringLiteral("greater")) return actual > target;
    if (op == QStringLiteral("greater_equal")) return actual >= target;
    if (op == QStringLiteral("less")) return actual < target;
    return actual <= target;
}

bool formulaCriterion(const QJsonObject& criterion)
{
    return criterion.value("kind").toString().compare(QStringLiteral("FORMULA"), Qt::CaseInsensitive) == 0;
}

QString bindIssue(const TelemetryStore& store, const Reference& reference, bool enumMembership)
{
    if (reference.index < 0) {
        const auto field = reference.name.section(QLatin1Char('/'), -1).trimmed();
        if (field.isEmpty())
            return QStringLiteral("尚未选择遥测，请先选取这条判据的遥测参数。");
        bool ambiguous = reference.ambiguous;
        if (reference.sourceId.isEmpty() && reference.packetId.isEmpty()) {
            // An ambiguous alias is deliberately absent from TelemetryStore's direct lookup.
            const auto id = field.section(QLatin1Char('['), 0, 0);
            int matches = 0;
            for (int i = 0; i < store.size(); ++i) {
                const auto& definition = store.definition(i);
                if ((definition.id == id || definition.originalId == id || definition.aliases.contains(id))
                    && ++matches > 1) {
                    ambiguous = true;
                    break;
                }
            }
        }
        if (ambiguous)
            return QStringLiteral("存在多个同名遥测“%1”，请从列表指定来源和报文。").arg(field);
        if (!reference.sourceId.isEmpty() || !reference.packetId.isEmpty())
            return QStringLiteral("所选来源或报文中未找到“%1”，请重新选取遥测。").arg(field);
        return QStringLiteral("当前协议未找到“%1”，请核对遥测标识或切换协议。").arg(field);
    }
    const auto& definition = store.definition(reference.index);
    if (!definition.enabled)
        return QStringLiteral("遥测未启用：%1。").arg(reference.name);
    if (reference.element < 0 && definition.elementCount > 1)
        return QStringLiteral("请选择数组元素：%1。").arg(reference.name);
    if (enumMembership && definition.enumMapping.isEmpty())
        return QStringLiteral("遥测未配置对查值：%1。").arg(reference.name);
    return {};
}

qint64 nowNanoseconds()
{
    return QDateTime::currentMSecsSinceEpoch() * 1000000LL;
}

QVector<Reference> baselineReferences(const QJsonObject& criterion, const TelemetryStore& store,
                                     const PacketIdResolver& packetId)
{
    if (!formulaCriterion(criterion)) {
        return RelativeVerdictEvaluator::isCounterIncrement(criterion)
            ? QVector<Reference>{bindStructuredReference(store, criterion, packetId)}
            : QVector<Reference>{};
    }
    QStringList dependencies;
    if (!FormulaEngine::inspectTestingFormula(criterion.value("expression").toString(),
                                              &dependencies, nullptr, nullptr)) return {};
    QVector<Reference> required;
    for (const auto& dependency : dependencies) {
        const auto reference = bindReference(store, dependency, packetId, true);
        if (reference.kind == SampleKind::Baseline) required.append(reference);
    }
    return required;
}

QJsonObject validateCriterion(const TelemetryStore& store, const QJsonObject& criterion,
                              bool includeCompiled, const PacketIdResolver& packetId)
{
    QString error;
    QStringList dependencies;
    QStringList enumDependencies;
    QJsonArray references;
    QJsonObject compiled;
    if (formulaCriterion(criterion)) {
        QJsonObject ast;
        FormulaEngine::inspectTestingFormula(criterion.value("expression").toString(),
            &dependencies, &enumDependencies, &error, includeCompiled ? &ast : nullptr);
        QJsonObject bindings;
        for (const auto& dependency : dependencies) {
            const auto reference = bindReference(store, dependency, packetId, true);
            const bool usesEnum = enumDependencies.contains(dependency);
            error = bindIssue(store, reference, usesEnum);
            if (error.isEmpty() && usesEnum && reference.kind == SampleKind::Baseline)
                error = QStringLiteral("INENUM 不支持发令前基线。");
            if (!error.isEmpty()) break;
            if (!references.contains(reference.canonical)) references.append(reference.canonical);
            if (includeCompiled) {
                QString sampleKind = QStringLiteral("CURRENT");
                switch (reference.kind) {
                case SampleKind::Raw: sampleKind = QStringLiteral("RAW"); break;
                case SampleKind::Previous: sampleKind = QStringLiteral("PREVIOUS"); break;
                case SampleKind::Baseline: sampleKind = QStringLiteral("BASELINE"); break;
                case SampleKind::Current: break;
                }
                bindings.insert(dependency, QJsonObject{{"telemetry_id", reference.canonical},
                    {"sample", sampleKind}, {"previous", reference.previous}, {"enum_membership", usesEnum}});
            }
        }
        compiled = {{"kind", "FORMULA"}, {"ast", ast}, {"bindings", bindings},
                    {"partial_logic", criterion.value("partial_logic").toBool(true)}};
    } else {
        const QString kind = criterion.value("kind").toString(QStringLiteral("STRUCTURED")).toUpper();
        const auto reference = bindStructuredReference(store, criterion, packetId);
        const QString op = criterion.value("op").toString();
        const bool usesEnum = op == QStringLiteral("enum_equal") || op == QStringLiteral("enum_not_equal");
        error = bindIssue(store, reference, usesEnum);
        if (kind != QStringLiteral("STRUCTURED")) {
            error = QStringLiteral("未知判据类型：%1。").arg(kind);
        } else if (error.isEmpty()) {
            references.append(reference.canonical);
            if (usesEnum) {
                const auto code = enumTarget(criterion.value("value"));
                const auto& mapping = store.definition(reference.index).enumMapping;
                const QString label = criterion.value("enum_label").toString();
                if (!code || !mapping.contains(*code) || (!label.isEmpty() && mapping.value(*code) != label))
                    error = QStringLiteral("对查值与遥测协议不一致。");
            } else if (op == QStringLiteral("counter_increment")) {
                error = counterIssue(criterion, store.definition(reference.index));
            } else if (criterion.value("value_source").toString() == QStringLiteral("RAW")) {
                if (!validRawOperation(criterion)) error = QStringLiteral("RAW 阈值必须为有效的无符号原码。");
            } else {
                static const QSet<QString> operations{"equal", "not_equal", "approximately_equal",
                    "approximately_not_equal", "greater", "greater_equal", "less", "less_equal",
                    "between", "outside", "abs_less_equal", "abs_greater"};
                QJsonObject normalized = criterion;
                normalized.insert("telemetry_id", reference.canonical);
                if (!operations.contains(op)) error = QStringLiteral("未知操作符：%1。").arg(op);
                else TestSpecificationJsonCodec::validateCriterionExpression(normalized, &error);
            }
            compiled = criterion;
            if (op == "counter_increment" && CounterIncrement::mode(criterion) != "exact") {
                compiled.remove("increment");
                compiled.remove("counter_increment");
                compiled.remove("value");
            }
            compiled.insert("kind", "STRUCTURED");
            compiled.insert("telemetry_id", reference.canonical);
        }
    }
    QJsonObject result{{"valid", error.isEmpty()}, {"error", error}, {"references", references}};
    if (includeCompiled && error.isEmpty()) result.insert("compiled", compiled);
    return result;
}
}

QJsonObject VerdictEngine::validateTestingCriterion(const TelemetryStore& store,
                                                    const QJsonObject& criterion,
                                                    const TestingPacketId& packetId)
{
    return validateCriterion(store, criterion, true, packetId);
}

QJsonObject VerdictEngine::evaluateTestingCriterion(const TelemetryStore& store,
                                                    const QJsonObject& criterion,
                                                    const QJsonObject& context,
                                                    const TestingPacketId& packetId)
{
    const auto validation = validateCriterion(store, criterion, false, packetId);
    if (!validation.value("valid").toBool())
        return resultFor(QStringLiteral("INDETERMINATE"), {}, validation.value("error").toString());

    const qint64 now = context.value("now_ns").toVariant().toLongLong();
    const qint64 effectiveNow = now > 0 ? now : nowNanoseconds();
    const qint64 maxAge = criterion.value("max_age_ms").toInteger(context.value("max_age_ms").toInteger());
    const QJsonObject baselines = context.value("baseline").toObject();
    QJsonArray diagnostics;
    auto resolve = [&](const Reference& reference, bool needsEnum)
        -> std::optional<FormulaEngine::TestingValue> {
        const auto& current = store.runtimeValue(reference.index);
        const auto& stamp = store.sampleStamp(reference.index);
        const auto& definition = store.definition(reference.index);
        QJsonObject row = diagnostic(reference, definition, current, stamp, effectiveNow);
        QString reason;
        QJsonValue historic;
        const TelemetryRuntimeValue* effective = &current;
        std::optional<FormulaEngine::TestingValue> value;
        if (reference.kind == SampleKind::Baseline) {
            // A snapshot captured before dispatch is independent of live data
            // updates. Only the live operands must clear the waterline.
            const auto baseline = baselines.value(reference.canonical).toObject();
            if (baseline.value("value").isDouble()) {
                value = FormulaEngine::TestingValue{baseline.value("value").toDouble(), {}};
                row = baseline;
                historic = baseline;
            } else {
                reason = QStringLiteral("BASELINE_MISSING");
            }
        } else {
            reason = sampleIssue(current, stamp, row, context, maxAge);
        }
        if (reason.isEmpty() && reference.kind == SampleKind::Previous) {
            const auto* previous = store.validSample(reference.index, reference.previous);
            if (previous) {
                effective = &previous->value;
                historic = diagnostic(reference, definition, previous->value, previous->stamp, effectiveNow);
            } else {
                reason = QStringLiteral("HISTORY_MISSING");
                row.insert("previous", reference.previous);
                row.insert("required_samples", reference.previous + 1);
                row.insert("available_samples", store.validSampleCount(reference.index));
            }
        }

        if (reason.isEmpty() && !value) {
            if (needsEnum) {
                if (const auto code = enumCode(*effective, reference.element)) {
                    const bool recognized = definition.enumMapping.contains(*code);
                    row.insert("actualDisplay", enumDisplay(definition, *code));
                    value = FormulaEngine::TestingValue{recognized ? 1.0 : 0.0, {}};
                } else reason = QStringLiteral("ENUM_VALUE_INVALID");
            } else if (reference.kind == SampleKind::Raw) {
                if (const auto bits = rawBits(*effective, reference.element)) {
                    value = FormulaEngine::TestingValue{static_cast<double>(*bits), bits};
                    row.insert("actualDisplay", QStringLiteral("0x%1 (%2)")
                        .arg(QString::number(*bits, 16).toUpper(), QString::number(*bits)));
                } else reason = QStringLiteral("RAW_UNAVAILABLE");
            } else if (const auto number = engineeringValue(*effective, reference.element)) {
                value = FormulaEngine::TestingValue{*number, {}};
                row.insert("actualDisplay", engineeringDisplay(definition, *effective, reference.element, *number));
            } else reason = QStringLiteral("INVALID_QUALITY");
        }
        if (maxAge > 0) row.insert("max_age_ms", maxAge);
        row.insert("reason", reason.isEmpty() ? QStringLiteral("READY") : reason);
        if (historic.isObject()) {
            // A prior sample or baseline is the operand, even if a newer value
            // is present in the live diagnostic. Preserve it for archived runs.
            auto operand = historic.toObject();
            if (!definition.name.isEmpty()) row.insert("telemetryName", definition.name);
            if (!row.contains("actualDisplay") && value)
                row.insert("actualDisplay", QString::number(value->value, 'g', 16));
            operand.insert("telemetryName", row.value("telemetryName"));
            operand.insert("actualDisplay", row.value("actualDisplay"));
            row.insert("referenced_sample", operand);
        }
        diagnostics.append(row);
        return value;
    };

    QString state = QStringLiteral("INDETERMINATE");
    QString error;
    if (formulaCriterion(criterion)) {
        double value = 0.0;
        const bool computed = FormulaEngine::evaluateTestingFormula(criterion.value("expression").toString(),
            criterion.value("partial_logic").toBool(true), [&](const QString& name, bool needsEnum) {
                return resolve(bindReference(store, name, packetId, true), needsEnum);
            }, &value, &error);
        if (computed) state = value != 0.0 ? QStringLiteral("TRUE") : QStringLiteral("FALSE");
    } else {
        auto reference = bindStructuredReference(store, criterion, packetId);
        const QString op = criterion.value("op").toString();
        const bool counter = RelativeVerdictEvaluator::isCounterIncrement(criterion);
        const bool raw = criterion.value("value_source").toString() == QStringLiteral("RAW");
        const bool usesEnum = op == QStringLiteral("enum_equal") || op == QStringLiteral("enum_not_equal");
        if ((raw && !usesEnum) || counter) reference.kind = SampleKind::Raw;
        const auto value = resolve(reference, usesEnum);
        if (value) {
            if (counter) {
                const auto baseline = baselines.value(reference.canonical).toObject();
                const auto before = unsignedValue(baseline.value("raw"));
                const auto baselineSequence = unsignedValue(baseline.value("sample_sequence"));
                const auto mode = CounterIncrement::mode(criterion);
                const auto increment = counterIncrement(criterion);
                const auto& definition = store.definition(reference.index);
                const auto modulus = counterModulus(criterion, counterWidth(definition));
                // Trigger checks intentionally accept cached ordinary telemetry.
                // The baseline itself cannot establish that a counter stayed still.
                if (before && mode != "exact" && (!baselineSequence ||
                    store.sampleStamp(reference.index).sequence <= *baselineSequence)) {
                    auto row = diagnostics.last().toObject();
                    row.insert("reason", "WAITING_FOR_COUNTER_SAMPLE");
                    diagnostics.replace(diagnostics.size() - 1, row);
                } else if (before && increment && value->exactInteger &&
                    (!modulus || (*before < modulus && *value->exactInteger < modulus))) {
                    const quint64 latest = *value->exactInteger;
                    // Unsigned subtraction naturally wraps modulo 2^64.
                    const quint64 delta = modulus && latest < *before
                        ? modulus - (*before - latest) : latest - *before;
                    state = CounterIncrement::matches(mode, delta, *increment) ? QStringLiteral("TRUE") : QStringLiteral("FALSE");
                    auto row = diagnostics.last().toObject();
                    row.insert("increment_mode", mode);
                    row.insert("delta", QString::number(delta));
                    diagnostics.replace(diagnostics.size() - 1, row);
                } else {
                    auto row = diagnostics.last().toObject();
                    row.insert("reason", before ? QStringLiteral("COUNTER_INPUT_INVALID")
                                               : QStringLiteral("BASELINE_MISSING"));
                    diagnostics.replace(diagnostics.size() - 1, row);
                }
            } else if (usesEnum) {
                const auto code = enumCode(store.runtimeValue(reference.index), reference.element);
                if (code) {
                    const bool equal = code == enumTarget(criterion.value("value"));
                    state = equal == (op == QStringLiteral("enum_equal"))
                        ? QStringLiteral("TRUE") : QStringLiteral("FALSE");
                }
            } else if (raw && value->exactInteger) {
                state = matchesRaw(*value->exactInteger, canonicalRawCriterion(criterion))
                    ? QStringLiteral("TRUE") : QStringLiteral("FALSE");
            } else state = evaluateScalarValue(value->value, criterion);
        }
    }
    if (state == QStringLiteral("FALSE")) {
        for (qsizetype i = 0; i < diagnostics.size(); ++i) {
            auto row = diagnostics.at(i).toObject();
            if (row.value("reason").toString() != QStringLiteral("READY")) continue;
            row.insert("reason", QStringLiteral("CONDITION_UNMET"));
            if (!formulaCriterion(criterion)) {
                row.insert("operator", criterion.value("op"));
                if (RelativeVerdictEvaluator::isCounterIncrement(criterion)) {
                    if (CounterIncrement::mode(criterion) == "exact")
                        row.insert("target", QString::number(counterIncrement(criterion).value_or(1)));
                } else row.insert("target", criterion.value("raw_target").isUndefined()
                    ? criterion.value("value") : criterion.value("raw_target"));
            }
            diagnostics.replace(i, row);
        }
    }
    return resultFor(state, diagnostics, error);
}

QJsonObject VerdictEngine::captureTestingBaseline(const TelemetryStore& store,
                                                  const QJsonArray& criteria,
                                                  qint64 beforeReceiveNs,
                                                  const TestingPacketId& packetId)
{
    const qint64 anchor = beforeReceiveNs > 0 ? beforeReceiveNs : nowNanoseconds();
    QJsonObject baselines;
    QJsonArray diagnostics;
    bool valid = true;
    for (const auto& entry : criteria) {
        const auto criterion = entry.toObject();
        const qint64 maxAge = criterion.value("max_age_ms").toInteger();
        for (const auto& reference : baselineReferences(criterion, store, packetId)) {
            if (!bindIssue(store, reference, false).isEmpty()) {
                diagnostics.append(QJsonObject{{"reference", reference.name}, {"reason", "UNBOUND"}});
                valid = false;
                continue;
            }
            const auto* sample = &store.runtimeValue(reference.index);
            const auto* stamp = &store.sampleStamp(reference.index);
            if (beforeReceiveNs > 0) {
                const TelemetryStore::ValidSample* preceding = nullptr;
                for (int i = 0; i < store.validSampleCount(reference.index); ++i) {
                    const auto* candidate = store.validSample(reference.index, i);
                    const qint64 receiveNs = candidate->stamp.receiveTimestampNs;
                    if (receiveNs <= 0 || receiveNs >= beforeReceiveNs) continue;
                    preceding = candidate;
                    break;
                }
                if (!preceding) {
                    QJsonObject missing{{"reference", reference.name},
                        {"telemetry_id", reference.canonical}, {"reason", "BASELINE_MISSING"}};
                    const auto& definition = store.definition(reference.index);
                    if (!definition.name.isEmpty()) missing.insert("telemetryName", definition.name);
                    diagnostics.append(missing);
                    valid = false;
                    continue;
                }
                sample = &preceding->value;
                stamp = &preceding->stamp;
            }
            const auto& definition = store.definition(reference.index);
            auto row = diagnostic(reference, definition, *sample, *stamp, anchor);
            QString reason = sampleIssue(*sample, *stamp, row, {}, maxAge);
            const bool counter = RelativeVerdictEvaluator::isCounterIncrement(criterion);
            if (reason.isEmpty() && !row.contains(counter ? "raw" : "value"))
                reason = QStringLiteral("BASELINE_MISSING");
            if (!reason.isEmpty()) {
                row.insert("reason", reason);
                diagnostics.append(row);
                valid = false;
            } else {
                if (row.contains("value"))
                    row.insert("actualDisplay", engineeringDisplay(definition, *sample, reference.element, row.value("value").toDouble()));
                baselines.insert(reference.canonical, row);
            }
        }
    }
    return {{"valid", valid}, {"baseline", baselines}, {"diagnostics", diagnostics},
            {"waterline_sequence", QString::number(store.totalValueUpdates())}};
}
