#pragma once

#include "TelemetryTypes.h"

#include <QHash>

class TelemetryStore
{
public:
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
    QVector<TelemetryDefinition> definitions_;
    QVector<TelemetryRuntimeValue> runtimeValues_;
    QHash<QString, int> idToIndex_;
    quint64 totalValueUpdates_ = 0;
    quint64 lastBatchSequence_ = 0;
    quint64 invalidUpdateCount_ = 0;
};
