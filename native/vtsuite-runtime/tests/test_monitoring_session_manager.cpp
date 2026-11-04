#include "monitoring/MonitoringSessionManager.h"
#include "monitoring/MonitoringProfileStore.h"
#include "monitoring/MonitoringRuntime.h"
#include "core/TelemetryStore.h"

#include <QTemporaryDir>
#include <QtTest>

namespace {
MonitoringProfile profile(const QString& id)
{
    MonitoringProfile result;
    result.profileId = id;
    result.name = id;
    MonitoringGroup group;
    group.groupId = id + QStringLiteral("-group");
    group.name = QStringLiteral("常规监视");
    MonitoringRule rule;
    rule.ruleId = id + QStringLiteral("-rule");
    rule.name = QStringLiteral("母线电压");
    rule.requirement = QStringLiteral("HOLD");
    MonitoringCriterion criterion;
    criterion.criterionId = id + QStringLiteral("-criterion");
    criterion.telemetryId = QStringLiteral("BUS_VOLTAGE");
    criterion.op = QStringLiteral("between");
    criterion.lower = 20.0;
    criterion.upper = 32.0;
    rule.assertionCriteria.append(criterion);
    group.rules.append(rule);
    result.groups.append(group);
    return result;
}

bool hasEvent(const QJsonArray& events, const QString& kind)
{
    for (const QJsonValue& value : events)
        if (value.toObject().value(QStringLiteral("kind")).toString() == kind)
            return true;
    return false;
}
}

class MonitoringSessionManagerTest : public QObject
{
    Q_OBJECT
private slots:
    void latestSessionCountsKeepParallelRunsAndHistoricalEvidence()
    {
        QTemporaryDir directory; QVERIFY(directory.isValid());
        TelemetryStore telemetry;
        TelemetryDefinition definition; definition.id = "BUS_VOLTAGE";
        QString error; QVERIFY(telemetry.initialize({definition}, &error));
        MonitoringProfileStore profiles(directory.path());
        const auto first = profile("PROFILE_A"), second = profile("PROFILE_B");
        QVERIFY(profiles.save(first, &error)); QVERIFY(profiles.save(second, &error));
        MonitoringRuntime primary(&telemetry, &profiles);
        MonitoringSessionManager sessions(&telemetry, &profiles, &primary);
        QVERIFY(sessions.start(first.profileId, &error));
        QVERIFY(sessions.start(second.profileId, &error));
        const QString oldSession = sessions.existingRuntime(first.profileId)->sessionId();
        const auto appendAlarm = [&](const QString& profileId, const QString& eventId) {
            return profiles.appendEvent(profileId, QJsonObject{
                {"event_id", eventId}, {"session_id", sessions.existingRuntime(profileId)->sessionId()},
                {"kind", "ALARM_STARTED"}, {"event_class", "ALARM"},
                {"rule_id", profileId + "-rule"}, {"occurred_at_utc", "2026-10-12T01:00:00.000Z"},
                {"acknowledged", false}}, &error);
        };
        QVERIFY(appendAlarm(first.profileId, "ALARM-A"));
        QVERIFY(appendAlarm(second.profileId, "ALARM-B"));
        QCOMPARE(sessions.latestSessionPendingAlarmCount(), 2);
        QCOMPARE(sessions.activeAlarmCount(), 2);
        QVERIFY(sessions.stop(first.profileId, &error));
        QVERIFY(sessions.start(first.profileId, &error));
        QVERIFY(sessions.existingRuntime(first.profileId)->sessionId() != oldSession);
        QCOMPARE(sessions.latestSessionPendingAlarmCount(), 1);
        QCOMPARE(sessions.activeAlarmCount(), 1);
        bool preserved = false;
        for (const auto& value : profiles.alarmEvents(first.profileId)) {
            const auto alarm = value.toObject();
            if (alarm.value("event_id").toString() == "ALARM-A")
                preserved = !alarm.value("acknowledged").toBool() && alarm.value("session_id").toString() == oldSession;
        }
        QVERIFY(preserved);
        // The archive remains independently confirmable. A confirmed active
        // alarm remains active until recovery, without contributing pending.
        QVERIFY(sessions.acknowledge(first.profileId, "ALARM-A", &error));
        QVERIFY(profiles.acknowledgeEvent(second.profileId, "ALARM-B", &error));
        QCOMPARE(sessions.latestSessionPendingAlarmCount(), 0);
        QCOMPARE(sessions.activeAlarmCount(), 1);
    }

    void pendingCountIsProfileScopedAndRestartLeavesOldArchiveUntouched()
    {
        QTemporaryDir directory; QVERIFY(directory.isValid());
        TelemetryStore telemetry;
        TelemetryDefinition definition; definition.id = QStringLiteral("BUS_VOLTAGE");
        QString error; QVERIFY(telemetry.initialize({definition}, &error));
        MonitoringProfileStore profiles(directory.path());
        const auto first = profile(QStringLiteral("PROFILE_A"));
        const auto second = profile(QStringLiteral("PROFILE_B"));
        QVERIFY(profiles.save(first, &error)); QVERIFY(profiles.save(second, &error));
        MonitoringRuntime primary(&telemetry, &profiles);
        MonitoringSessionManager sessions(&telemetry, &profiles, &primary);
        QVERIFY(sessions.start(first.profileId, &error));
        QVERIFY(sessions.start(second.profileId, &error));
        const QString oldSession = sessions.existingRuntime(first.profileId)->sessionId();
        const auto appendAlarm = [&](const QString& profileId, const QString& eventId) {
            return profiles.appendEvent(profileId, QJsonObject{
                {"event_id", eventId},
                {"session_id", sessions.existingRuntime(profileId)->sessionId()},
                {"kind", "ALARM_OCCURRED"}, {"event_class", "ALARM"},
                {"rule_id", profileId + "-rule"}, {"occurred_at_utc", "2026-10-13T01:00:00.000Z"},
                {"active", false}, {"acknowledged", false}}, &error);
        };
        QVERIFY(appendAlarm(first.profileId, QStringLiteral("A-OLD")));
        QVERIFY(appendAlarm(second.profileId, QStringLiteral("B-CURRENT")));
        QCOMPARE(sessions.latestSessionPendingAlarmCount(first.profileId), 1);
        QCOMPARE(sessions.latestSessionPendingAlarmCount(second.profileId), 1);

        QVERIFY(sessions.pause(first.profileId, &error));
        QCOMPARE(sessions.latestSessionPendingAlarmCount(first.profileId), 1);
        QVERIFY(sessions.resume(first.profileId, &error));
        QCOMPARE(sessions.latestSessionPendingAlarmCount(first.profileId), 1);
        QVERIFY(sessions.stop(first.profileId, &error));
        QVERIFY(sessions.start(first.profileId, &error));
        QVERIFY(sessions.existingRuntime(first.profileId)->sessionId() != oldSession);
        QCOMPARE(sessions.latestSessionPendingAlarmCount(first.profileId), 0);
        QCOMPARE(sessions.latestSessionPendingAlarmCount(second.profileId), 1);

        bool preserved = false;
        for (const QJsonValue& value : profiles.alarmEvents(first.profileId)) {
            const QJsonObject event = value.toObject();
            if (event.value("event_id").toString() == QStringLiteral("A-OLD"))
                preserved = event.value("session_id").toString() == oldSession
                    && !event.value("acknowledged").toBool();
        }
        QVERIFY(preserved);
        QVERIFY(appendAlarm(first.profileId, QStringLiteral("A-NEW")));
        QCOMPARE(sessions.latestSessionPendingAlarmCount(first.profileId), 1);
        QCOMPARE(sessions.latestSessionPendingAlarmCount(), 2);
    }

    void runsDistinctProfilesWithSnapshotsAndStopsEachNormally()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        TelemetryStore telemetry;
        TelemetryDefinition definition;
        definition.id = QStringLiteral("BUS_VOLTAGE");
        definition.name = QStringLiteral("母线电压");
        QString error;
        QVERIFY2(telemetry.initialize({definition}, &error), qPrintable(error));
        MonitoringProfileStore profiles(directory.path());
        MonitoringProfile first = profile(QStringLiteral("PROFILE_A"));
        MonitoringProfile second = profile(QStringLiteral("PROFILE_B"));
        QVERIFY2(profiles.save(first, &error), qPrintable(error));
        QVERIFY2(profiles.save(second, &error), qPrintable(error));
        MonitoringRuntime primary(&telemetry, &profiles);
        MonitoringSessionManager sessions(&telemetry, &profiles, &primary);
        QVERIFY2(sessions.start(first.profileId, &error), qPrintable(error));
        QVERIFY2(sessions.start(second.profileId, &error), qPrintable(error));
        QCOMPARE(sessions.activeCount(), 2);
        QVERIFY(sessions.existingRuntime(first.profileId)
                != sessions.existingRuntime(second.profileId));
        QVERIFY2(sessions.start(first.profileId, &error), qPrintable(error));
        QCOMPARE(sessions.activeCount(), 2);

        first.name = QStringLiteral("磁盘上已修改");
        QVERIFY2(profiles.save(first, &error), qPrintable(error));
        QCOMPARE(sessions.existingRuntime(first.profileId)->profile().name,
                 QStringLiteral("PROFILE_A"));
        QVERIFY2(sessions.pause(second.profileId, &error), qPrintable(error));
        QCOMPARE(sessions.state(second.profileId), MonitoringSessionState::Paused);
        QVERIFY2(sessions.stopAll(&error), qPrintable(error));
        QCOMPARE(sessions.activeCount(), 0);
        QVERIFY(hasEvent(profiles.events(first.profileId),
                         QStringLiteral("SESSION_STOPPED")));
        QVERIFY(hasEvent(profiles.events(second.profileId),
                         QStringLiteral("SESSION_STOPPED")));
        QVERIFY2(sessions.start(first.profileId, &error), qPrintable(error));
        QCOMPARE(sessions.existingRuntime(first.profileId)->profile().name,
                 QStringLiteral("磁盘上已修改"));
        QVERIFY2(sessions.stop(first.profileId, &error), qPrintable(error));
    }
};

QTEST_MAIN(MonitoringSessionManagerTest)
#include "test_monitoring_session_manager.moc"
