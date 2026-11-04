#pragma once

#include "MonitoringProfile.h"

#include <QHash>
#include <QJsonArray>
#include <QObject>
#include <QStringList>

class MonitoringProfileStore;
class MonitoringRuntime;
class TelemetryStore;

class MonitoringSessionManager final : public QObject
{
    Q_OBJECT
public:
    MonitoringSessionManager(const TelemetryStore* telemetry,
                             MonitoringProfileStore* profiles,
                             MonitoringRuntime* primaryRuntime,
                             QObject* parent = nullptr);
    ~MonitoringSessionManager() override;

    MonitoringRuntime* runtimeFor(const QString& profileId);
    MonitoringRuntime* existingRuntime(const QString& profileId) const;
    MonitoringSessionState state(const QString& profileId) const;
    bool isActive(const QString& profileId) const;
    QStringList activeProfileIds() const;
    int activeCount() const { return activeProfileIds().size(); }
    int activeAlarmCount() const;
    int historicalPendingAlarmCount() const;
    int latestSessionPendingAlarmCount(const QString& profileId = {}) const;
    QJsonArray activeAlarms() const;
    QJsonArray historicalPendingAlarms() const;
    QJsonArray latestSessionPendingAlarms(const QString& profileId = {}) const;
    bool acknowledge(const QString& profileId, const QString& eventId, QString* error = nullptr);

    bool start(const QString& profileId, QString* error = nullptr);
    bool pause(const QString& profileId, QString* error = nullptr);
    bool resume(const QString& profileId, QString* error = nullptr);
    bool stop(const QString& profileId, QString* error = nullptr);
    bool stopAll(QString* error = nullptr);
    void evaluateNow();

signals:
    void sessionStateChanged(const QString& profileId, MonitoringSessionState state);
    void activeSessionsChanged();
    void alarmCountsChanged();
    void eventRecorded(const QString& profileId, const QJsonObject& event);

private:
    void connectRuntime(const QString& profileId, MonitoringRuntime* runtime);
    bool belongsToLatestSession(const QJsonObject& alarm) const;

    const TelemetryStore* telemetry_ = nullptr;
    MonitoringProfileStore* profiles_ = nullptr;
    MonitoringRuntime* primaryRuntime_ = nullptr;
    QString primaryProfileId_;
    QHash<QString, MonitoringRuntime*> runtimes_;
};
