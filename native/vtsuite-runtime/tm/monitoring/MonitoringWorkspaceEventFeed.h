#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QHash>
#include <QSet>
#include <QString>
#include <QVector>
#include <functional>

// Workspace view only. Clearing stores archive stream tails and event identities;
// source audit and active alarms are untouched. The compact table shows 100 rows.
class MonitoringWorkspaceEventFeed
{
public:
    enum class View { Important, Alarms, Run, All, ActiveAlarms, PendingAlarms };
    bool collect(const QString& sourceProfileId, QJsonObject event);
    QJsonArray displayed(const QString& currentProfileId, View view,
        const QString& retainedProfileId = {}, const QString& retainedEventId = {},
        const QString& profileFilterId = {},
        const std::function<bool(const QJsonObject&)>& extraFilter = {},
        const QJsonArray& retainedEvents = {}) const;
    static bool matches(const QJsonObject& event, View view);
    QJsonArray displayed(const QString& currentProfileId, bool alarmsOnly = false,
        const QString& retainedProfileId = {}, const QString& retainedEventId = {}) const;
    bool contains(const QString& profileId, const QString& eventId) const;
    bool isVisible(const QString& profileId, const QString& eventId) const;
    bool isVisible(const QJsonObject& event) const;
    QVector<QJsonObject> exportSnapshot() const { return events_; }
    QJsonArray visibleSnapshot() const;
    QJsonObject displayBoundary() const;
    QJsonObject boundaryAfterClear(const QJsonObject& archiveBoundary = {}) const;
    void setDisplayBoundary(const QJsonObject& boundary);
    void clear(const QJsonObject& archiveBoundary = {});
    int size() const { return qMin<qsizetype>(100, recent_.size()); }
    qsizetype visibleSize() const;
private:
    QVector<QJsonObject> events_;
    QHash<QString, qsizetype> index_;
    QVector<qsizetype> recent_;
    QVector<qsizetype> recentAlarms_;
    QVector<qsizetype> recentImportant_;
    QVector<qsizetype> recentRun_;
    QHash<QString, qint64> boundarySequences_;
    QHash<QString, QString> boundaryTailEventIds_;
    QSet<QString> hiddenUnpositionedEventIds_;
};
