#include "TelemetryStore.h"

#include <QRegularExpression>
#include <QSet>
#include <QDateTime>
#include <cmath>

namespace {
// Preserve the tenth preceding sample until an in-place conversion of the
// provisional newest value either succeeds or invalidates it.
constexpr int historyCapacity = TelemetryStore::retainedValidSamples + 1;

bool validSampleValue(const TelemetryRuntimeValue& value)
{
    return value.updateSequence > 0 && value.quality == DataQuality::Valid
        && (std::isfinite(value.engineeringValue) || !value.rawInteger.isEmpty()
            || !value.logicalRawHex.isEmpty());
}
}

void TelemetryStore::restoreRuntimeValue(int index, const TelemetryRuntimeValue& value)
{
    runtimeValues_[index] = value;
    totalValueUpdates_ = qMax(totalValueUpdates_, value.updateSequence);
    auto& history = sampleHistory_[index];
    history = {};
    if (value.updateSequence > 0)
        rememberSample(index, {value.updateSequence, 0, 0, value.receiveTimestampNs});
}

const TelemetryStore::ValidSample* TelemetryStore::validSample(int index, int previous) const
{
    const auto& history = sampleHistory_.at(index);
    if (previous < 0 || previous >= validSampleCount(index)) return nullptr;
    const int slot = (history.next + historyCapacity - previous - 1) % historyCapacity;
    return &history.samples[slot];
}

void TelemetryStore::rememberSample(int index, const SampleStamp& stamp,
                                    bool acceptsConversion, bool revisesDecodedSample)
{
    auto& history = sampleHistory_[index];
    const auto& value = runtimeValues_.at(index);
    const auto* previous = validSample(index, 0);
    if (previous && previous->value.observation.isKnown() && value.observation.isKnown()
        && !previous->value.observation.compatibleWith(value.observation)) {
        history.count = 0;
        history.next = 0;
        previous = nullptr;
    }

    // A non-derived conversion revises the provisional engineering value of
    // the same decoded sample. It cannot count as a second telemetry frame.
    if (revisesDecodedSample && previous
        && previous->stamp.sequence == history.latest.sequence) {
        history.next = (history.next + historyCapacity - 1) % historyCapacity;
        --history.count;
    }
    history.latest = stamp;
    history.pendingConversion = acceptsConversion;
    if (!validSampleValue(value)) return;
    if (history.next == history.samples.size())
        history.samples.append(ValidSample{value, stamp});
    else history.samples[history.next] = {value, stamp};
    history.next = (history.next + 1) % historyCapacity;
    history.count = qMin(historyCapacity, history.count + 1);
}

bool TelemetryStore::initialize(QVector<TelemetryDefinition> definitions, QString* error)
{
    QHash<QString, int> index;
    QSet<QString> ambiguousAliases;
    index.reserve(definitions.size());
    for (int i = 0; i < definitions.size(); ++i) {
        const QString id = definitions.at(i).id.trimmed();
        if (id.isEmpty()) {
            if (error) {
                *error = QStringLiteral("Store 初始化失败：第 %1 个遥测定义的 ID 为空。").arg(i + 1);
            }
            return false;
        }
        if (index.contains(id)) {
            if (error) {
                *error = QStringLiteral("Store 初始化失败：遥测 ID“%1”重复。").arg(id);
            }
            return false;
        }
        index.insert(id, i);
    }
    for (int i = 0; i < definitions.size(); ++i) {
        for (const QString& rawAlias : definitions.at(i).aliases) {
            const QString alias = rawAlias.trimmed();
            if (alias.isEmpty() || alias == definitions.at(i).id
                || ambiguousAliases.contains(alias))
                continue;
            const auto existing = index.constFind(alias);
            if (existing == index.cend()) {
                index.insert(alias, i);
            } else if (existing.value() != i) {
                index.remove(alias);
                ambiguousAliases.insert(alias);
            }
        }
    }
    definitions_ = std::move(definitions);
    runtimeValues_.fill(TelemetryRuntimeValue{}, definitions_.size());
    sampleHistory_.fill(SampleHistory{}, definitions_.size());
    idToIndex_ = std::move(index);
    totalValueUpdates_ = 0;
    lastBatchSequence_ = 0;
    lastFrameOrdinal_ = 0;
    lastFrameReceiveTimeNs_ = 0;
    lastFrameMonotonicNs_ = 0;
    invalidUpdateCount_ = 0;
    if (error) {
        error->clear();
    }
    return true;
}

void TelemetryStore::resetRuntimeValues()
{
    runtimeValues_.fill(TelemetryRuntimeValue{}, definitions_.size());
    sampleHistory_.fill(SampleHistory{}, definitions_.size());
    totalValueUpdates_ = 0;
    lastBatchSequence_ = 0;
    lastFrameOrdinal_ = 0;
    lastFrameReceiveTimeNs_ = 0;
    lastFrameMonotonicNs_ = 0;
    invalidUpdateCount_ = 0;
}

void TelemetryStore::applyBatch(const TelemetryBatch& batch)
{
    // conditionApplicability describes this frame's route/condition outcome.
    // A frame that does not contribute a sample must not replace the last
    // stored sample's semantic availability or freshness.
    for (const auto& update : batch.updates) {
        if (update.telemetryIndex < 0 || update.telemetryIndex >= runtimeValues_.size()) {
            ++invalidUpdateCount_;
            continue;
        }
        auto& runtime = runtimeValues_[update.telemetryIndex];
        runtime.observation = batch.observation;
        const auto& definition = definitions_[update.telemetryIndex];
        const double scale = definition.scale.value_or(1.0);
        runtime.rawInteger = update.rawInteger;
        runtime.logicalRawHex = update.logicalRawHex;
        runtime.rawIntegerArray = update.rawIntegerArray;
        runtime.logicalRawHexArray = update.logicalRawHexArray;
        runtime.logicalRawBitWidth = update.logicalRawBitWidth;
        runtime.logicalRawSigned = update.logicalRawSigned;
        runtime.rawBytes = update.rawBytes;
        runtime.sourceRawBytes = update.sourceRawBytes;
        runtime.rawArray.clear();
        runtime.engineeringArray.clear();
        if (!update.rawArray.isEmpty()) {
            if (definition.elementCount <= 1
                || update.rawArray.size() != definition.elementCount) {
                runtime.rawValue = 0.0;
                runtime.engineeringValue = 0.0;
                runtime.quality = DataQuality::ParseError;
                ++invalidUpdateCount_;
            } else {
                runtime.rawArray = update.rawArray;
                runtime.engineeringArray.reserve(update.rawArray.size());
                for (double raw : update.rawArray)
                    runtime.engineeringArray.append(raw * scale + definition.bias);
                runtime.rawValue = runtime.rawArray.first();
                runtime.engineeringValue = runtime.engineeringArray.first();
                runtime.quality = update.quality;
            }
        } else {
            runtime.rawValue = update.rawValue;
            runtime.engineeringValue = update.rawValue * scale + definition.bias;
            runtime.quality = update.quality;
        }
        runtime.sourceTimestampNs = update.timestampNs != 0 ? update.timestampNs : batch.timestampNs;
        runtime.receiveTimestampNs = batch.timestampNs;
        if (runtime.quality == DataQuality::Valid) {
            runtime.hasValidSample = true;
            runtime.lastValidSampleTimestampNs = batch.timestampNs > 0
                ? batch.timestampNs : QDateTime::currentMSecsSinceEpoch() * 1000000LL;
            runtime.applicability = TelemetryApplicability::Applicable;
        }
        runtime.alarmLevel = AlarmLevel::Normal;
        ++runtime.updateSequence;
        ++totalValueUpdates_;
        rememberSample(update.telemetryIndex, {
            totalValueUpdates_, batch.batchSequence, batch.logicalFrameOrdinal,
            batch.timestampNs, batch.receiveMonotonicNs}, definition.formula.has_value() && !definition.isDerived);
    }
    lastBatchSequence_ = batch.batchSequence;
    lastFrameOrdinal_ = batch.logicalFrameOrdinal;
    lastFrameReceiveTimeNs_ = batch.timestampNs;
    lastFrameMonotonicNs_ = batch.receiveMonotonicNs;
}

void TelemetryStore::setCalculatedValue(int index, double engineeringValue,
                                        DataQuality quality, qint64 timestampNs,
                                        bool derived, const TelemetryObservationContext* observation)
{
    if (index < 0 || index >= runtimeValues_.size()) return;
    auto& runtime = runtimeValues_[index];
    if (observation) runtime.observation = *observation;
    if (derived) {
        runtime.rawInteger.clear();
        runtime.logicalRawHex.clear();
        runtime.rawIntegerArray.clear();
        runtime.logicalRawHexArray.clear();
        runtime.logicalRawBitWidth = 0;
        runtime.logicalRawSigned = false;
        runtime.rawBytes.clear();
        runtime.sourceRawBytes.clear();
        runtime.rawValue = engineeringValue;
    }
    runtime.engineeringValue = engineeringValue;
    runtime.quality = quality;
    runtime.sourceTimestampNs = timestampNs;
    // Formula conversions inherit the current frame's receive clock. Replay
    // passes no observation and supplies the stored timestamp independently.
    runtime.receiveTimestampNs = observation && lastFrameReceiveTimeNs_ > 0 ? lastFrameReceiveTimeNs_ : timestampNs;
    if (quality == DataQuality::Valid) {
        runtime.hasValidSample = true;
        runtime.applicability = TelemetryApplicability::Applicable;
    }
    if (quality == DataQuality::Valid && runtime.receiveTimestampNs > 0)
        runtime.lastValidSampleTimestampNs = runtime.receiveTimestampNs;
    ++runtime.updateSequence;
    ++totalValueUpdates_;
    const auto previousStamp = sampleHistory_.at(index).latest;
    const bool revisesDecodedSample = !derived && sampleHistory_.at(index).pendingConversion
        && previousStamp.frameSequence == lastBatchSequence_;
    rememberSample(index, {totalValueUpdates_,
                           revisesDecodedSample ? previousStamp.frameSequence : lastBatchSequence_,
                           lastFrameOrdinal_,
                           lastFrameReceiveTimeNs_ > 0 ? lastFrameReceiveTimeNs_ : timestampNs,
                           lastFrameMonotonicNs_},
                   false, revisesDecodedSample);
}

int TelemetryStore::indexForReference(const QString& reference, int* elementIndex) const
{
    if (elementIndex) *elementIndex = -1;
    const QString trimmed = reference.trimmed();
    const int direct = indexForId(trimmed);
    if (direct >= 0) return direct;
    static const QRegularExpression pattern(QStringLiteral("^(.+)\\[(\\d+)\\]$"));
    const QRegularExpressionMatch match = pattern.match(trimmed);
    if (!match.hasMatch()) return -1;
    const int index = indexForId(match.captured(1));
    if (index < 0) return -1;
    bool ok = false;
    const int element = match.captured(2).toInt(&ok);
    if (!ok || element < 0 || element >= definitions_.at(index).elementCount
        || definitions_.at(index).elementCount <= 1) return -1;
    if (elementIndex) *elementIndex = element;
    return index;
}

bool TelemetryStore::referenceValue(
    const QString& reference, double* engineeringValue, double* rawValue,
    DataQuality* quality, qint64* sourceTimestampNs, qint64* receiveTimestampNs,
    quint64* updateSequence) const
{
    int element = -1;
    const int index = indexForReference(reference, &element);
    if (index < 0 || !engineeringValue) return false;
    const TelemetryRuntimeValue& runtime = runtimeValues_.at(index);
    DataQuality resolvedQuality = runtime.quality;
    double engineering = runtime.engineeringValue;
    double raw = runtime.rawValue;
    if (element >= 0) {
        if (element < runtime.engineeringArray.size() && element < runtime.rawArray.size()) {
            engineering = runtime.engineeringArray.at(element);
            raw = runtime.rawArray.at(element);
        } else {
            engineering = 0.0;
            raw = 0.0;
            resolvedQuality = runtime.quality == DataQuality::ParseError
                ? DataQuality::ParseError : DataQuality::Invalid;
        }
    }
    *engineeringValue = engineering;
    if (rawValue) *rawValue = raw;
    if (quality) *quality = resolvedQuality;
    if (sourceTimestampNs) *sourceTimestampNs = runtime.sourceTimestampNs;
    if (receiveTimestampNs) *receiveTimestampNs = runtime.receiveTimestampNs;
    if (updateSequence) *updateSequence = runtime.updateSequence;
    return true;
}
