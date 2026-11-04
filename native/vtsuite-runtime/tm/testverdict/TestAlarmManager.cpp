#include "TestAlarmManager.h"

#include <QDateTime>
#include <QUuid>

void TestAlarmManager::clear()
{
    alarmedRules_.clear();
    alarms_ = {};
}

bool TestAlarmManager::createOnce(
    const QString& testRunId, const QString& testCaseId, const QString& stepId,
    const QString& ruleId, const QString& severity, const QString& message,
    qint64 timestampNs, const QJsonObject& evidence)
{
    if (alarmedRules_.contains(ruleId)) return false;
    alarmedRules_.insert(ruleId);
    alarms_.append(QJsonObject{
        {QStringLiteral("alarm_id"), QUuid::createUuid().toString(QUuid::WithoutBraces)},
        {QStringLiteral("test_run_id"), testRunId},
        {QStringLiteral("test_case_id"), testCaseId},
        {QStringLiteral("step_id"), stepId},
        {QStringLiteral("rule_id"), ruleId},
        {QStringLiteral("severity"), severity},
        {QStringLiteral("message"), message},
        {QStringLiteral("timestamp_ns"), timestampNs},
        {QStringLiteral("acknowledged"), false},
        {QStringLiteral("evidence"), evidence}
    });
    return true;
}

bool TestAlarmManager::acknowledge(const QString& alarmId, const QString& actor)
{
    for (qsizetype index = 0; index < alarms_.size(); ++index) {
        QJsonObject alarm = alarms_.at(index).toObject();
        if (alarm.value(QStringLiteral("alarm_id")).toString() != alarmId) continue;
        alarm.insert(QStringLiteral("acknowledged"), true);
        alarm.insert(QStringLiteral("acknowledged_by"), actor);
        alarm.insert(QStringLiteral("acknowledged_at"),
                     QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
        alarms_[index] = alarm;
        return true;
    }
    return false;
}
