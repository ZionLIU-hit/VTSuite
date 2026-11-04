#pragma once

#include "TelemetryStore.h"

#include <QHash>
#include <QJsonObject>
#include <QQueue>

class EvidenceStore
{
public:
    explicit EvidenceStore(double retentionSeconds = 15.0, int maximumSamplesPerId = 1000);

    void clear();
    void record(const QStringList& telemetryIds);
    QJsonObject window(const QStringList& telemetryIds, qint64 centerTimestampNs,
                       double beforeSeconds, double afterSeconds) const;
    void setStore(const TelemetryStore* store) { store_ = store; }

private:
    const TelemetryStore* store_ = nullptr;
    double retentionSeconds_;
    int maximumSamplesPerId_;
    QHash<QString, QQueue<QJsonObject>> samples_;
};
