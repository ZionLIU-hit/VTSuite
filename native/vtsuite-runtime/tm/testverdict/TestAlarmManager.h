#pragma once

#include <QJsonArray>
#include <QJsonObject>
#include <QSet>

class TestAlarmManager
{
public:
    void clear();
    bool createOnce(const QString& testRunId, const QString& testCaseId,
                    const QString& stepId, const QString& ruleId,
                    const QString& severity, const QString& message,
                    qint64 timestampNs, const QJsonObject& evidence);
    bool acknowledge(const QString& alarmId, const QString& actor);
    QJsonArray alarms() const { return alarms_; }

private:
    QSet<QString> alarmedRules_;
    QJsonArray alarms_;
};
