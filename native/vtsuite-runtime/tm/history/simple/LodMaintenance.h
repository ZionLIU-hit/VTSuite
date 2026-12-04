#pragma once
#include <QJsonObject>
#include <QString>
#include <atomic>
#include <memory>

namespace VtmHistory {
// Owns one low-priority thread. Offers are monotone packet publication fences,
// not copies of either raw datagrams or decoded telemetry.
class LodMaintenance final {
public:
    LodMaintenance();
    ~LodMaintenance();
    void begin(const QString& observationFile, const QString& session, const QString& fingerprint,
               std::shared_ptr<std::atomic_bool> writerPressure);
    void offer(qint64 finalizedUpper,bool stopped=false);
    QJsonObject status() const;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// Explicit maintenance on an existing row sidecar. Reads only the contiguous
// terminal prefix (durable coverage plus individually recorded rejections).
QJsonObject buildHistoryLod(const QString& observationFile);
}
