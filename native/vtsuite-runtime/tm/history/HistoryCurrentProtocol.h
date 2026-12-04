#pragma once
#include "TelemetryTypes.h"
#include <QReadWriteLock>
#include <QJsonObject>
#include <QString>
#include <QStringList>
#include <QMutex>
#include <QList>
#include <atomic>
#include <functional>
#include <memory>

class HistoryDecodePlan;
struct HistoryDecodePlanConfiguration;

// The normal current application protocol model shared by query and replay.
// Tasks hold a generation token; protocol changes invalidate their decoder state.
class HistoryCurrentProtocol {
public:
    HistoryCurrentProtocol();
    void setCurrent(const QVector<TelemetryDefinition>& definitions, const QJsonObject& metadata);
    quint64 generation() const { return generation_.load(); }
    QString identity() const { return identity_; }
    QString decodeFingerprint(quint64 expectedGeneration) const;
    bool isLoaded() const;
    // Current protocol formats have no explicit production-clock contract.
    bool hasProductionTime() const { return false; }
    void ensureCurrent(quint64 expectedGeneration) const;
    void configure(quint64 expectedGeneration,
                   const std::function<void(const QVector<TelemetryDefinition>&, const QJsonObject&)>& reader) const;
    // Ordinary history queries only. cacheHit means an exact projected plan
    // hit; a different requested set still reuses the complete configuration.
    std::shared_ptr<const HistoryDecodePlan> queryPlan(quint64 expectedGeneration,
        const QStringList& ids, QString* error = nullptr, bool* cacheHit = nullptr) const;
private:
    struct QueryPlanEntry {
        QStringList ids;
        std::shared_ptr<const HistoryDecodePlan> plan;
    };
    mutable QReadWriteLock lock_;
    QVector<TelemetryDefinition> definitions_;
    QJsonObject metadata_;
    QString fingerprint_;
    std::atomic<quint64> generation_{0};
    const QString identity_;
    // Workers serialize only the cold full configuration. Protocol editing
    // never takes this mutex and publishes a new generation immediately.
    mutable QMutex queryConfigurationBuildMutex_;
    mutable std::shared_ptr<const HistoryDecodePlanConfiguration> queryConfiguration_;
    mutable QList<QueryPlanEntry> queryPlans_; // At most four, oldest first.
};
