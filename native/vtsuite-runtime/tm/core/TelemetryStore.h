#pragma once

#include "TelemetryTypes.h"

#include <QHash>

class TelemetryStore
{
public:
    static constexpr int retainedValidSamples = 10;

    struct SampleStamp {
        quint64 sequence = 0;
        quint64 frameSequence = 0;
        int frameOrdinal = 0;
        qint64 receiveTimestampNs = 0;
        qint64 receiveMonotonicNs = 0;
    };

    struct ValidSample {
        TelemetryRuntimeValue value;
        SampleStamp stamp;
    };

    bool initialize(QVector<TelemetryDefinition> definitions, QString* error);
    // Clear values while retaining stable definition/index identity. Historical
    // display contexts use this to seek backwards without rebuilding navigation.
    void resetRuntimeValues();
    // Restore decoder state from a derived checkpoint without synthesizing samples.
    void restoreRuntimeValue(int index, const TelemetryRuntimeValue& value);
    void applyBatch(const TelemetryBatch& batch);
    void setCalculatedValue(int index, double engineeringValue, DataQuality quality,
                            qint64 timestampNs, bool derived,
                            const TelemetryObservationContext* observation = nullptr);

    int size() const { return definitions_.size(); }
    const TelemetryDefinition& definition(int index) const { return definitions_.at(index); }
    const QVector<TelemetryDefinition>& definitions() const { return definitions_; }
    const TelemetryRuntimeValue& runtimeValue(int index) const { return runtimeValues_.at(index); }
    const SampleStamp& sampleStamp(int index) const { return sampleHistory_.at(index).latest; }
    int validSampleCount(int index) const
    {
        return qMin(retainedValidSamples, sampleHistory_.at(index).count);
    }
    const ValidSample* validSample(int index, int previous) const;
    int indexForId(const QString& id) const { return idToIndex_.value(id, -1); }
    int indexForReference(const QString& reference, int* elementIndex = nullptr) const;
    bool referenceValue(const QString& reference, double* engineeringValue,
                        double* rawValue = nullptr, DataQuality* quality = nullptr,
                        qint64* sourceTimestampNs = nullptr,
                        qint64* receiveTimestampNs = nullptr,
                        quint64* updateSequence = nullptr) const;

    quint64 totalValueUpdates() const { return totalValueUpdates_; }
    quint64 lastBatchSequence() const { return lastBatchSequence_; }
    quint64 invalidUpdateCount() const { return invalidUpdateCount_; }

private:
    struct SampleHistory {
        QVector<ValidSample> samples;
        SampleStamp latest;
        int next = 0;
        int count = 0;
        bool pendingConversion = false;
    };

    void rememberSample(int index, const SampleStamp& stamp,
                        bool acceptsConversion = false, bool revisesDecodedSample = false);

    QVector<TelemetryDefinition> definitions_;
    QVector<TelemetryRuntimeValue> runtimeValues_;
    QVector<SampleHistory> sampleHistory_;
    QHash<QString, int> idToIndex_;
    quint64 totalValueUpdates_ = 0;
    quint64 lastBatchSequence_ = 0;
    int lastFrameOrdinal_ = 0;
    qint64 lastFrameReceiveTimeNs_ = 0;
    qint64 lastFrameMonotonicNs_ = 0;
    quint64 invalidUpdateCount_ = 0;
};
