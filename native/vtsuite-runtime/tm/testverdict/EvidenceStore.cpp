#include "EvidenceStore.h"

#include "application/ServiceTypes.h"

#include <QJsonArray>

EvidenceStore::EvidenceStore(double retentionSeconds, int maximumSamplesPerId)
    : retentionSeconds_(retentionSeconds), maximumSamplesPerId_(maximumSamplesPerId)
{
}

void EvidenceStore::clear()
{
    samples_.clear();
}

void EvidenceStore::record(const QStringList& telemetryIds)
{
    if (!store_) return;
    for (const QString& id : telemetryIds) {
        double engineering = 0.0, raw = 0.0;
        DataQuality quality = DataQuality::Invalid;
        qint64 sourceTimestamp = 0, timestamp = 0;
        quint64 sequence = 0;
        if (!store_->referenceValue(id, &engineering, &raw, &quality,
                                    &sourceTimestamp, &timestamp, &sequence)) continue;
        const int telemetryIndex = store_->indexForReference(id);
        const TelemetryRuntimeValue& runtime = store_->runtimeValue(telemetryIndex);
        if (timestamp <= 0) continue;
        QQueue<QJsonObject>& samples = samples_[id];
        if (!samples.isEmpty()
            && samples.back().value(QStringLiteral("sequence")).toInteger()
                == static_cast<qint64>(sequence)) {
            continue;
        }
        samples.enqueue({
            {QStringLiteral("timestamp_ns"), timestamp},
            {QStringLiteral("source_timestamp_ns"), sourceTimestamp},
            {QStringLiteral("value"), engineering},
            {QStringLiteral("raw_value"), raw},
            {QStringLiteral("raw_hex"), QString::fromLatin1(
                runtime.rawBytes.toHex().toUpper())},
            {QStringLiteral("source_raw_hex"), QString::fromLatin1(
                runtime.sourceRawBytes.toHex().toUpper())},
            {QStringLiteral("quality"), dataQualityString(quality)},
            {QStringLiteral("sequence"), static_cast<qint64>(sequence)}
        });
        const qint64 cutoff = timestamp - static_cast<qint64>(retentionSeconds_ * 1.0e9);
        while (!samples.isEmpty()
               && (samples.front().value(QStringLiteral("timestamp_ns")).toInteger() < cutoff
                   || samples.size() > maximumSamplesPerId_)) {
            samples.dequeue();
        }
    }
}

QJsonObject EvidenceStore::window(const QStringList& telemetryIds, qint64 centerTimestampNs,
                                  double beforeSeconds, double afterSeconds) const
{
    const qint64 start = centerTimestampNs - static_cast<qint64>(beforeSeconds * 1.0e9);
    const qint64 end = centerTimestampNs + static_cast<qint64>(afterSeconds * 1.0e9);
    QJsonObject output;
    for (const QString& id : telemetryIds) {
        QJsonArray values;
        const auto it = samples_.constFind(id);
        if (it != samples_.constEnd()) {
            for (const QJsonObject& sample : it.value()) {
                const qint64 timestamp = sample.value(QStringLiteral("timestamp_ns")).toInteger();
                if (timestamp >= start && timestamp <= end) values.append(sample);
            }
        }
        output.insert(id, values);
    }
    return output;
}
