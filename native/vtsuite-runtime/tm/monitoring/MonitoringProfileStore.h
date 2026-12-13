#pragma once

#include "MonitoringProfile.h"

#include <QJsonArray>
#include <QString>
#include <QStringList>
#include <QVector>
#include <memory>

class MonitoringProfileStore
{
public:
    explicit MonitoringProfileStore(QString directory = {});
    ~MonitoringProfileStore();

    QString directory() const { return directory_; }
    QVector<MonitoringProfile> profiles(QString* error = nullptr) const;
    QStringList eventProfileIds(QString* error = nullptr) const;
    QStringList eventProfileIdsForSource(const QString& source, QString* error = nullptr) const;
    bool load(const QString& profileId, MonitoringProfile* profile,
              QString* error = nullptr) const;
    bool loadFile(const QString& path, MonitoringProfile* profile,
                  QString* error = nullptr) const;
    QString profileFilePath(const QString& profileId) const;
    bool save(const MonitoringProfile& profile, QString* error = nullptr) const;
    bool remove(const QString& profileId, QString* error = nullptr) const;
    QJsonArray events(const QString& profileId, QString* error = nullptr) const;
    bool appendEvent(const QString& profileId, const QJsonObject& event,
                     QString* error = nullptr) const;
    bool beginSession(const MonitoringProfile& profile, const QString& sessionId,
                      const QString& startedAtUtc, QString* error = nullptr) const;
    QJsonArray sessions(const QString& profileId = {}, QString* error = nullptr) const;
    QJsonObject reportSession(const QString& profileId, const QString& sessionId, QString* error) const;
    QJsonArray sessionEvents(const QString& profileId, const QString& sessionId,
                             int offset, int limit, QString* error = nullptr, qint64* cursor = nullptr) const;
    bool exportSessionEvents(const QString& profileId, const QString& sessionId,
                             const QString& destination, QString* error = nullptr) const;
    QJsonArray alarmEvents(const QString& profileId = {}, QString* error = nullptr) const;
    QJsonArray workspaceAlarmEvents(const QString& profileId = {}, QString* error = nullptr) const;
    QJsonArray recentWorkspaceEvents(QString* error = nullptr) const;
    int activeAlarmCount(const QString& profileId = {}, QString* error = nullptr) const;
    int historicalPendingAlarmCount(const QString& profileId = {},
                                   QString* error = nullptr) const;
    QJsonObject eventStreamTails(QString* error = nullptr) const;
    QJsonObject workspaceEventDisplayBoundary(QString* error = nullptr) const;
    bool saveWorkspaceEventDisplayBoundary(const QJsonObject& boundary,
                                           QString* error = nullptr) const;
    QJsonObject annotateEventArchivePosition(const QString& profileId,
                                             const QJsonObject& event) const;
    bool acknowledgeEvent(const QString& profileId, const QString& alarmEventId,
                         QString* error = nullptr, QJsonObject* appendedEvent = nullptr) const;

private:
    bool ensureDirectory(QString* error) const;
    QString profilePath(const MonitoringProfile& profile) const;
    QStringList profilePaths(const QString& profileId) const;
    QString eventsPath(const QString& profileId) const;
    bool ensureArchiveIndex(QString* error) const;
    void applyIndexedEvent(const QString& profileId, const QJsonObject& event) const;
    bool updateSessionMetadata(const QString& profileId, const QJsonObject& event,
                               QString* error) const;
    bool appendToPath(const QString& path, const QJsonObject& event, QString* error) const;
    struct ArchiveCache;

    QString directory_;
    std::shared_ptr<ArchiveCache> archive_;
};
