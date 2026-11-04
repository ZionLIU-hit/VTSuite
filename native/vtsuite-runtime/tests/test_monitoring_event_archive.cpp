#include "monitoring/MonitoringProfileStore.h"
#include "monitoring/MonitoringWorkspaceEventFeed.h"

#include <QDir>
#include <QElapsedTimer>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSet>
#include <QTemporaryDir>
#include <QtTest>

#ifdef Q_OS_WIN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <psapi.h>
#endif

namespace {
MonitoringProfile profile(const QString& id = "PROFILE-A")
{
    MonitoringProfile p;
    p.profileId = id;
    p.name = QStringLiteral("姿态/:*?监视.");
    MonitoringGroup group;
    group.groupId = "GROUP-A";
    group.name = QStringLiteral("姿态");
    MonitoringRule rule;
    rule.ruleId = "RULE-A";
    rule.name = QStringLiteral("姿态误差");
    rule.intervalEntryWindowMs = 0;
    MonitoringCriterion criterion;
    criterion.criterionId = "CRITERION-A";
    criterion.telemetryId = "TM1";
    criterion.op = "equal";
    criterion.value = 0;
    rule.assertionCriteria.append(criterion);
    group.rules.append(rule);
    p.groups.append(group);
    return p;
}

QJsonObject makeEvent(const QString& id, const QString& sessionId, const QString& kind,
                  const QString& related = {})
{
    return {{"event_id", id}, {"session_id", sessionId}, {"kind", kind},
        {"rule_id", "RULE-A"}, {"monitor_id", "RULE-A"}, {"group_id", "GROUP-A"},
        {"event_class", kind.startsWith("ALARM_") ? "ALARM" : "EVENT"},
        {"occurred_at_utc", "2026-10-10T01:02:03.000Z"},
        {"related_event_id", related}, {"acknowledged", false},
        {"evidence", QJsonObject{{"value", 3}}}};
}

QByteArray read(const QString& path)
{
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) return {};
    return file.readAll();
}

qint64 processWorkingSetBytes()
{
#ifdef Q_OS_WIN
    using QueryMemory = BOOL (WINAPI *)(HANDLE, PPROCESS_MEMORY_COUNTERS, DWORD);
    HMODULE module = LoadLibraryW(L"Psapi.dll");
    if (!module) return -1;
    auto query = reinterpret_cast<QueryMemory>(GetProcAddress(module, "GetProcessMemoryInfo"));
    PROCESS_MEMORY_COUNTERS_EX counters{};
    counters.cb = sizeof(counters);
    const BOOL ok = query && query(GetCurrentProcess(),
        reinterpret_cast<PPROCESS_MEMORY_COUNTERS>(&counters), sizeof(counters));
    FreeLibrary(module);
    return ok ? qint64(counters.WorkingSetSize) : -1;
#else
    return -1;
#endif
}
}

class MonitoringEventArchiveTest : public QObject
{
    Q_OBJECT
private slots:
    void sameSecondNamesAndShortIdCollisionsCreateIndependentArchives()
    {
        // Detects accidental directory reuse and illegal Windows filename output.
        QTemporaryDir temporary;
        MonitoringProfileStore store(temporary.path());
        const auto p = profile();
        QString error;
        const QString a = "SESSION-A-123456789012";
        const QString b = "SESSION-B-123456789012";
        QVERIFY2(store.beginSession(p, a, "2026-10-10T09:02:03.000+08:00", &error), qPrintable(error));
        QVERIFY2(store.beginSession(p, b, "2026-10-10T09:02:03.000+08:00", &error), qPrintable(error));
        QVERIFY2(store.beginSession(profile("PROFILE-B"), "SESSION-C", "2026-10-10T01:02:03.000Z", &error), qPrintable(error));
        const auto list = store.sessions({}, &error);
        QCOMPARE(list.size(), 3);
        QSet<QString> paths;
        for (const auto& value : list) {
            const auto metadata = value.toObject();
            const QString path = metadata.value("archive_path").toString();
            paths.insert(path);
            QVERIFY(!QFileInfo(path).fileName().contains(QRegularExpression("[<>:\"/\\\\|?*]")));
            QVERIFY(QFileInfo::exists(QDir(path).filePath("session.json")));
            QVERIFY(QFileInfo::exists(QDir(path).filePath("events.jsonl")));
            QCOMPARE(metadata.value("started_at").toString(), QString("2026-10-10T01:02:03.000Z"));
            QCOMPARE(metadata.value("rules").toArray().first().toObject().value("rule_id").toString(), QString("RULE-A"));
            QCOMPARE(metadata.value("event_count").toInt(), 0);
        }
        QCOMPARE(paths.size(), 3);
    }

    void completeArchiveExceedsDisplayLimitAndPagesAndExportsOriginalFacts()
    {
        // Detects UI's 100-row limit leaking into persistence or page boundaries.
        QTemporaryDir temporary;
        MonitoringProfileStore store(temporary.path());
        const auto p = profile();
        QString error;
        QVERIFY(store.beginSession(p, "SESSION-A", "2026-10-10T01:02:03.000Z", &error));
        for (int i = 0; i < 225; ++i)
            QVERIFY2(store.appendEvent(p.profileId, makeEvent(QString("E-%1").arg(i), "SESSION-A",
                i == 0 ? "SESSION_STARTED" : i == 224 ? "SESSION_STOPPED"
                : i == 1 ? "ALARM_OCCURRED" : "JUDGEMENT_CYCLE_STARTED"), &error), qPrintable(error));
        const auto metadata = store.sessions(p.profileId).first().toObject();
        QCOMPARE(metadata.value("event_count").toInt(), 225);
        QCOMPARE(metadata.value("alarm_count").toInt(), 1);
        QCOMPARE(metadata.value("state").toString(), QString("STOPPED"));
        QVERIFY(!metadata.value("ended_at").toString().isEmpty());
        QJsonArray all;
        for (int offset = 0; offset < 225; offset += 50)
            for (const auto& value : store.sessionEvents(p.profileId, "SESSION-A", offset, 50, &error)) all.append(value);
        QCOMPARE(all.size(), 225);
        for (int i = 0; i < all.size(); ++i)
            QCOMPARE(all.at(i).toObject().value("event_id").toString(), QString("E-%1").arg(i));
        QCOMPARE(store.events(p.profileId).size(), 225);
        QCOMPARE(store.historicalPendingAlarmCount(), 1);
        const QString source = QDir(metadata.value("archive_path").toString()).filePath("events.jsonl");
        const QString output = QDir(temporary.path()).filePath("export.jsonl");
        QVERIFY2(store.exportSessionEvents(p.profileId, "SESSION-A", output, &error), qPrintable(error));
        QCOMPARE(read(output), read(source));
        QVERIFY(!store.exportSessionEvents(p.profileId, "SESSION-A", source, &error));
        QVERIFY(!store.sessionEvents(p.profileId, "SESSION-A", -1, 50, &error).size());
    }

    void acknowledgementDoesNotRecoverAndIndependentAlarmsRemainPending()
    {
        // Detects ACK incorrectly releasing active alarms or collapsing same-rule events.
        QTemporaryDir temporary;
        MonitoringProfileStore store(temporary.path());
        const auto p = profile();
        QString error;
        QVERIFY(store.beginSession(p, "SESSION-A", "2026-10-10T01:02:03.000Z"));
        QVERIFY(store.appendEvent(p.profileId, makeEvent("A", "SESSION-A", "ALARM_STARTED")));
        QCOMPARE(store.activeAlarmCount(), 1);
        QCOMPARE(store.historicalPendingAlarmCount(), 0);
        QJsonObject ack;
        QVERIFY(store.acknowledgeEvent(p.profileId, "A", &error, &ack));
        QCOMPARE(ack.value("related_event_id").toString(), QString("A"));
        QCOMPARE(ack.value("session_id").toString(), QString("SESSION-A"));
        QCOMPARE(ack.value("rule_id").toString(), QString("RULE-A"));
        QCOMPARE(store.activeAlarmCount(), 1);
        QCOMPARE(store.historicalPendingAlarmCount(), 0);
        const int count = store.events(p.profileId).size();
        QVERIFY(store.acknowledgeEvent(p.profileId, "A", &error, &ack));
        QVERIFY(ack.isEmpty());
        QCOMPARE(store.events(p.profileId).size(), count);
        QVERIFY(store.appendEvent(p.profileId, makeEvent("R", "SESSION-A", "ALARM_RECOVERED", "A")));
        QCOMPARE(store.activeAlarmCount(), 0);
        QCOMPARE(store.historicalPendingAlarmCount(), 0);
        QVERIFY(store.appendEvent(p.profileId, makeEvent("B", "SESSION-A", "ALARM_STARTED")));
        QVERIFY(store.appendEvent(p.profileId, makeEvent("O", "SESSION-A", "ALARM_OCCURRED")));
        auto counter = makeEvent("C1", "SESSION-A", "COUNTER_INCREASED");
        counter.insert("event_class", "ALARM");
        QVERIFY(store.appendEvent(p.profileId, counter));
        counter.insert("event_id", "C2");
        QVERIFY(store.appendEvent(p.profileId, counter));
        QVERIFY(store.appendEvent(p.profileId, makeEvent("P", "SESSION-A", "PROMPT_OCCURRED")));
        QVERIFY(store.appendEvent(p.profileId, makeEvent("V", "SESSION-A", "VIOLATION_LOGGED")));
        QCOMPARE(store.activeAlarmCount(), 1);
        QCOMPARE(store.historicalPendingAlarmCount(), 3);
        QVERIFY(store.appendEvent(p.profileId, makeEvent("S", "SESSION-A", "SESSION_STOPPED")));
        QCOMPARE(store.activeAlarmCount(), 0);
        QCOMPARE(store.historicalPendingAlarmCount(), 4);
        for (const auto& value : store.alarmEvents()) {
            const auto alarm = value.toObject();
            if (alarm.value("event_id").toString() == "B") {
                QVERIFY(alarm.value("recovered_at_utc").toString().isEmpty());
                QCOMPARE(alarm.value("session_state").toString(), QString("STOPPED"));
            }
        }
        QVERIFY(store.acknowledgeEvent(p.profileId, "C1", &error, &ack));
        QCOMPARE(store.historicalPendingAlarmCount(), 3);
        QVERIFY(store.acknowledgeEvent(p.profileId, "B", &error, &ack));
        QCOMPARE(store.historicalPendingAlarmCount(), 2);
        QCOMPARE(store.sessions(p.profileId).first().toObject().value("alarm_count").toInt(), 5);
    }

    void anotherStoreSharesLiveStateButAbandonedSessionRecoversAsInterrupted()
    {
        // Detects the supported same-process multi-view case being treated as a crash.
        QTemporaryDir temporary;
        QString archivePath;
        QByteArray rawBefore;
        {
            MonitoringProfileStore producer(temporary.path());
            const auto p = profile();
            QVERIFY(producer.beginSession(p, "SESSION-A", "2026-10-10T01:02:03.000Z"));
            QVERIFY(producer.appendEvent(p.profileId, makeEvent("A", "SESSION-A", "ALARM_STARTED")));
            MonitoringProfileStore otherView(temporary.path());
            QCOMPARE(otherView.activeAlarmCount(), 1);
            QCOMPARE(otherView.sessions().first().toObject().value("state").toString(), QString("RUNNING"));
            QVERIFY(producer.appendEvent(p.profileId, makeEvent("O", "SESSION-A", "ALARM_OCCURRED")));
            QCOMPARE(otherView.historicalPendingAlarmCount(), 1);
            archivePath = producer.sessions().first().toObject().value("archive_path").toString();
            rawBefore = read(QDir(archivePath).filePath("events.jsonl"));
        }
        MonitoringProfileStore restored(temporary.path());
        QCOMPARE(restored.activeAlarmCount(), 0);
        QCOMPARE(restored.historicalPendingAlarmCount(), 2);
        const auto metadata = restored.sessions().first().toObject();
        QCOMPARE(metadata.value("state").toString(), QString("INTERRUPTED"));
        QVERIFY(metadata.value("ended_at").isNull());
        QCOMPARE(metadata.value("event_count").toInt(), 2);
        QCOMPARE(metadata.value("alarm_count").toInt(), 2);
        QCOMPARE(read(QDir(archivePath).filePath("events.jsonl")), rawBefore);
        QVERIFY(restored.acknowledgeEvent("PROFILE-A", "A"));
        QCOMPARE(restored.historicalPendingAlarmCount(), 1);
    }

    void legacyEventsAreNeverDeletedAndConfirmationsDoNotRewriteThem()
    {
        // Detects destructive profile deletion/migration and legacy counter ACK rejection.
        QTemporaryDir temporary;
        const auto p = profile();
        const QString legacyPath = QDir(temporary.path()).filePath(p.profileId + ".events.jsonl");
        auto old = makeEvent("OLD-A", "OLD-SESSION", "COUNTER_INCREASED");
        old.insert("event_class", "ALARM");
        QFile file(legacyPath);
        QVERIFY(file.open(QIODevice::WriteOnly));
        const auto oldBytes = QJsonDocument(old).toJson(QJsonDocument::Compact) + '\n';
        QCOMPARE(file.write(oldBytes), oldBytes.size());
        file.close();
        {
            MonitoringProfileStore store(temporary.path());
            QString error;
            QVERIFY2(store.save(p, &error), qPrintable(error));
            QCOMPARE(store.historicalPendingAlarmCount(), 1);
            QJsonObject ack;
            QVERIFY2(store.acknowledgeEvent(p.profileId, "OLD-A", &error, &ack), qPrintable(error));
            QCOMPARE(ack.value("session_id").toString(), QString("OLD-SESSION"));
            QCOMPARE(store.historicalPendingAlarmCount(), 0);
            QCOMPARE(store.events(p.profileId).size(), 2);
            QVERIFY(store.sessions(p.profileId).isEmpty());
            QVERIFY(store.remove(p.profileId, &error));
            QCOMPARE(store.events(p.profileId).size(), 2);
            QCOMPARE(read(legacyPath), oldBytes);
        }
        MonitoringProfileStore reopened(temporary.path());
        QCOMPARE(reopened.historicalPendingAlarmCount(), 0);
        QVERIFY(reopened.events(p.profileId).first().toObject().value("acknowledged").toBool());
        QCOMPARE(read(legacyPath), oldBytes);
    }

    void legacyUnclosedAlarmsBecomeUnknownEndPendingWithoutInventingSessions()
    {
        // Detects ghost active alarms surviving a restart of the old per-profile format.
        QTemporaryDir temporary;
        const QString legacyPath = QDir(temporary.path()).filePath("PROFILE-A.events.jsonl");
        const auto missingSession = makeEvent("LEGACY-NO-SESSION", {}, "ALARM_STARTED");
        const auto knownSession = makeEvent("LEGACY-KNOWN-SESSION", "ORIGINAL-SESSION", "ALARM_STARTED");
        const QByteArray original = QJsonDocument(missingSession).toJson(QJsonDocument::Compact) + '\n'
            + QJsonDocument(knownSession).toJson(QJsonDocument::Compact) + '\n';
        QFile file(legacyPath);
        QVERIFY(file.open(QIODevice::WriteOnly));
        QCOMPARE(file.write(original), original.size());
        file.close();
        MonitoringProfileStore restored(temporary.path());
        QCOMPARE(restored.activeAlarmCount(), 0);
        QCOMPARE(restored.historicalPendingAlarmCount(), 2);
        QVERIFY(restored.sessions().isEmpty());
        for (const auto& value : restored.alarmEvents()) {
            const auto alarm = value.toObject();
            QVERIFY(!alarm.value("active").toBool());
            QCOMPARE(alarm.value("session_state").toString(), QString("UNKNOWN_END"));
            QVERIFY(alarm.value("recovered_at_utc").toString().isEmpty());
            QVERIFY(alarm.value("session_ended_at_utc").toString().isEmpty());
            if (alarm.value("event_id").toString() == "LEGACY-NO-SESSION")
                QVERIFY(alarm.value("session_id").toString().isEmpty());
            else QCOMPARE(alarm.value("session_id").toString(), QString("ORIGINAL-SESSION"));
        }
        QCOMPARE(read(legacyPath), original);
    }

    void vtpSessionInventorySurvivesWithoutSavedProfile()
    {
        QTemporaryDir temporary;
        QVERIFY(temporary.isValid());
        const auto external = profile(QStringLiteral("VTP-SPEC-A"));
        QString sessionId;
        {
            MonitoringProfileStore store(temporary.path());
            QVERIFY(!QFileInfo::exists(store.profileFilePath(external.profileId)));
            QVERIFY(store.beginSession(external, QStringLiteral("MON-SESSION-VTP-A"),
                                       QStringLiteral("2026-10-10T01:02:03.000Z")));
            QJsonObject event = makeEvent(QStringLiteral("VTP-EVENT-A"),
                QStringLiteral("MON-SESSION-VTP-A"), QStringLiteral("JUDGEMENT_CYCLE_ENDED"));
            event.insert(QStringLiteral("profile_id"), external.profileId);
            event.insert(QStringLiteral("vtp_context"),
                QJsonObject{{QStringLiteral("source"), QStringLiteral("VTP")},
                            {QStringLiteral("execution_id"), QStringLiteral("EXEC-A")}});
            QVERIFY(store.appendEvent(external.profileId, event));
            sessionId = store.sessions(external.profileId).first().toObject()
                .value(QStringLiteral("session_id")).toString();
            QCOMPARE(sessionId, QStringLiteral("MON-SESSION-VTP-A"));
            QCOMPARE(store.eventProfileIdsForSource(QStringLiteral("VTP")),
                     QStringList{external.profileId});
            QCOMPARE(store.events(external.profileId).size(), 1);
        }

        MonitoringProfileStore restored(temporary.path());
        QVERIFY(!QFileInfo::exists(restored.profileFilePath(external.profileId)));
        QVERIFY(restored.profiles().isEmpty());
        QCOMPARE(restored.eventProfileIds(), QStringList{external.profileId});
        QCOMPARE(restored.eventProfileIdsForSource(QStringLiteral("VTP")),
                 QStringList{external.profileId});
        const auto sessions = restored.sessions(external.profileId);
        QCOMPARE(sessions.size(), 1);
        QCOMPARE(sessions.first().toObject().value(QStringLiteral("profile_name")).toString(),
                 external.name);
        const auto events = restored.sessionEvents(external.profileId, sessionId, 0, 10);
        QCOMPARE(events.size(), 1);
        QCOMPARE(events.last().toObject().value(QStringLiteral("vtp_context")).toObject()
                     .value(QStringLiteral("execution_id")).toString(), QStringLiteral("EXEC-A"));
    }

    void compactFixtureRebuildAndCachedGettersDoNotReadFiles()
    {
        // Measures one small synthetic run, then proves cached getters work without
        // readable event files. A failure would require fixing the hot refresh path.
        QTemporaryDir temporary;
        qint64 appendMs = 0;
        {
            MonitoringProfileStore writer(temporary.path());
            const auto p = profile();
            QElapsedTimer appendTimer;
            appendTimer.start();
            QVERIFY(writer.beginSession(p, "PERF-SESSION", "2026-10-10T01:02:03.000Z"));
            QVERIFY(writer.appendEvent(p.profileId, makeEvent("BEGIN", "PERF-SESSION", "SESSION_STARTED")));
            for (int i = 1; i <= 300; ++i)
                QVERIFY(writer.appendEvent(p.profileId, makeEvent(QString("PERF-%1").arg(i), "PERF-SESSION",
                    i % 20 == 0 ? "ALARM_OCCURRED" : "JUDGEMENT_CYCLE_STARTED")));
            QVERIFY(writer.appendEvent(p.profileId, makeEvent("STOP", "PERF-SESSION", "SESSION_STOPPED")));
            appendMs = appendTimer.elapsed();
        }
        MonitoringProfileStore restored(temporary.path());
        QElapsedTimer restoreTimer;
        restoreTimer.start();
        QCOMPARE(restored.historicalPendingAlarmCount(), 15);
        const qint64 restoreUs = restoreTimer.nsecsElapsed() / 1000;
        const auto metadata = restored.sessions().first().toObject();
        QCOMPARE(metadata.value("event_count").toInt(), 302);
        const QString source = QDir(metadata.value("archive_path").toString()).filePath("events.jsonl");
        const QString hidden = source + ".test-unavailable";
        QVERIFY(QFile::rename(source, hidden));
        QElapsedTimer cachedTimer;
        cachedTimer.start();
        for (int i = 0; i < 1000; ++i) {
            QCOMPARE(restored.activeAlarmCount(), 0);
            QCOMPARE(restored.historicalPendingAlarmCount(), 15);
        }
        const qint64 cachedUs = cachedTimer.nsecsElapsed() / 1000;
        QVERIFY(QFile::rename(hidden, source));
        qInfo().noquote() << QString("synthetic_monitor_archive_fixture events=302 append_ms=%1 startup_restore_us=%2 cached_1000_getter_pairs_us=%3")
            .arg(appendMs).arg(restoreUs).arg(cachedUs);
    }

    void sameMillisecondAppendOrderKeepsPostClearEventAcrossRestart()
    {
        QTemporaryDir temporary;
        QVERIFY(temporary.isValid());
        const QString sameUtc = QStringLiteral("2026-10-10T01:02:03.000Z");
        const auto oldEventId = [](int index) {
            return QStringLiteral("ZZ-old-%1").arg(index, 3, 10, QLatin1Char('0'));
        };

        {
            MonitoringProfileStore store(temporary.path());
            QString error;
            QVERIFY2(store.beginSession(profile(), QStringLiteral("SESSION-A"), sameUtc, &error), qPrintable(error));
            for (int i = 0; i < 105; ++i) {
                auto event = makeEvent(oldEventId(i), QStringLiteral("SESSION-A"),
                    QStringLiteral("TELEMETRY_STATE_CHANGED"));
                event.insert(QStringLiteral("occurred_at_utc"), sameUtc);
                QVERIFY2(store.appendEvent(QStringLiteral("PROFILE-A"), event, &error), qPrintable(error));
            }

            MonitoringWorkspaceEventFeed beforeClear;
            const auto recentBeforeClear = store.recentWorkspaceEvents(&error);
            QVERIFY2(error.isEmpty(), qPrintable(error));
            QCOMPARE(recentBeforeClear.size(), 100);
            for (const auto& value : recentBeforeClear) {
                const auto event = value.toObject();
                beforeClear.collect(event.value(QStringLiteral("profile_id")).toString(), event);
            }
            QCOMPARE(beforeClear.displayed(QStringLiteral("PROFILE-A"),
                MonitoringWorkspaceEventFeed::View::All).size(), 100);

            const QJsonObject clearTail = store.eventStreamTails(&error);
            QVERIFY2(error.isEmpty(), qPrintable(error));
            const auto boundary = beforeClear.boundaryAfterClear(clearTail);
            QVERIFY2(store.saveWorkspaceEventDisplayBoundary(boundary, &error), qPrintable(error));
            const auto streams = boundary.value(QStringLiteral("streams")).toObject();
            QCOMPARE(streams.size(), 1);
            const QString streamId = streams.constBegin().key();
            const qint64 clearSequence = streams.value(streamId).toObject()
                .value(QStringLiteral("sequence")).toString().toLongLong();
            QCOMPARE(clearSequence, 105);

            auto afterClear = makeEvent(QStringLiteral("00-after-clear"), QStringLiteral("SESSION-A"),
                QStringLiteral("TELEMETRY_STATE_CHANGED"));
            afterClear.insert(QStringLiteral("occurred_at_utc"), sameUtc);
            QVERIFY2(store.appendEvent(QStringLiteral("PROFILE-A"), afterClear, &error), qPrintable(error));
        }

        MonitoringProfileStore restarted(temporary.path());
        QString error;
        const auto boundary = restarted.workspaceEventDisplayBoundary(&error);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        MonitoringWorkspaceEventFeed restored;
        restored.setDisplayBoundary(boundary);
        const auto recentAfterRestart = restarted.recentWorkspaceEvents(&error);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        QCOMPARE(recentAfterRestart.size(), 1);
        QCOMPARE(recentAfterRestart.first().toObject().value(QStringLiteral("event_id")).toString(),
            QStringLiteral("00-after-clear"));
        bool foundNewest = false;
        for (const auto& value : recentAfterRestart) {
            const auto event = value.toObject();
            if (event.value(QStringLiteral("event_id")).toString() == QStringLiteral("00-after-clear")) {
                QCOMPARE(event.value(QStringLiteral("_workspace_archive_sequence")).toString(), QStringLiteral("106"));
                foundNewest = true;
            }
            restored.collect(event.value(QStringLiteral("profile_id")).toString(), event);
        }
        QVERIFY(foundNewest);
        const auto displayed = restored.displayed(QStringLiteral("PROFILE-A"),
            MonitoringWorkspaceEventFeed::View::All);
        QCOMPARE(displayed.size(), 1);
        QCOMPARE(displayed.first().toObject().value(QStringLiteral("event_id")).toString(),
            QStringLiteral("00-after-clear"));
        QCOMPARE(restarted.events(QStringLiteral("PROFILE-A"), &error).size(), 106);
        QVERIFY2(error.isEmpty(), qPrintable(error));
    }

    void postClearAppendWithOlderTimestampSurvivesGlobalRecentLimit()
    {
        QTemporaryDir temporary;
        QVERIFY(temporary.isValid());
        const QString earlier = QStringLiteral("2026-10-10T01:02:02.000Z");
        const QString later = QStringLiteral("2026-10-10T01:02:03.000Z");
        const auto event = [](const QString& profileId, const QString& id,
                              const QString& sessionId, const QString& time) {
            return QJsonObject{{QStringLiteral("event_id"), id},
                {QStringLiteral("profile_id"), profileId},
                {QStringLiteral("session_id"), sessionId},
                {QStringLiteral("kind"), QStringLiteral("TELEMETRY_STATE_CHANGED")},
                {QStringLiteral("occurred_at_utc"), time},
                {QStringLiteral("recorded_at_utc"), time}};
        };

        {
            MonitoringProfileStore store(temporary.path());
            QString error;
            QVERIFY2(store.beginSession(profile(QStringLiteral("PROFILE-A")),
                QStringLiteral("SESSION-A"), later, &error), qPrintable(error));
            QVERIFY2(store.beginSession(profile(QStringLiteral("PROFILE-B")),
                QStringLiteral("SESSION-B"), later, &error), qPrintable(error));
            for (int i = 0; i < 105; ++i) {
                QVERIFY2(store.appendEvent(QStringLiteral("PROFILE-A"),
                    event(QStringLiteral("PROFILE-A"), QStringLiteral("A-OLD-%1").arg(i, 3, 10, QLatin1Char('0')),
                          QStringLiteral("SESSION-A"), later), &error), qPrintable(error));
            }
            QVERIFY2(store.appendEvent(QStringLiteral("PROFILE-B"),
                event(QStringLiteral("PROFILE-B"), QStringLiteral("B-OLD"),
                      QStringLiteral("SESSION-B"), later), &error), qPrintable(error));

            MonitoringWorkspaceEventFeed beforeClear;
            const QJsonArray recentBeforeClear = store.recentWorkspaceEvents(&error);
            QVERIFY2(error.isEmpty(), qPrintable(error));
            // Keep up to 100 per profile/session so an older-timestamp event from
            // another stream can survive until the workspace applies filters.
            QCOMPARE(recentBeforeClear.size(), 101);
            for (const auto& value : recentBeforeClear) {
                const QJsonObject row = value.toObject();
                beforeClear.collect(row.value(QStringLiteral("profile_id")).toString(), row);
            }
            QCOMPARE(beforeClear.visibleSize(), 101);
            QCOMPARE(beforeClear.displayed(QStringLiteral("PROFILE-A"),
                MonitoringWorkspaceEventFeed::View::All).size(), 100);
            const QJsonObject clearBoundary = beforeClear.boundaryAfterClear(
                store.eventStreamTails(&error));
            QVERIFY2(error.isEmpty(), qPrintable(error));
            QVERIFY2(store.saveWorkspaceEventDisplayBoundary(clearBoundary, &error), qPrintable(error));
            beforeClear.clear(clearBoundary);
            QCOMPARE(beforeClear.visibleSize(), 0);

            QVERIFY2(store.appendEvent(QStringLiteral("PROFILE-B"),
                event(QStringLiteral("PROFILE-B"), QStringLiteral("B-C-AFTER-CLEAR"),
                    QStringLiteral("SESSION-B"), earlier),
                &error), qPrintable(error));
        }

        MonitoringProfileStore restarted(temporary.path());
        QString error;
        const QJsonArray archivedB = restarted.events(QStringLiteral("PROFILE-B"), &error);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        QCOMPARE(archivedB.size(), 2);
        MonitoringWorkspaceEventFeed restored;
        const QJsonObject persistedBoundary = restarted.workspaceEventDisplayBoundary(&error);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        restored.setDisplayBoundary(persistedBoundary);
        const QJsonArray recentAfterRestart = restarted.recentWorkspaceEvents(&error);
        QVERIFY2(error.isEmpty(), qPrintable(error));
        bool recentContainsC = false;
        for (const auto& value : recentAfterRestart) {
            const QJsonObject row = value.toObject();
            if (row.value(QStringLiteral("event_id")).toString() == QStringLiteral("B-C-AFTER-CLEAR"))
                recentContainsC = true;
            restored.collect(row.value(QStringLiteral("profile_id")).toString(), row);
        }
        QVERIFY2(recentContainsC,
            "A post-clear append from another stream was evicted by older wall-clock events before boundary filtering.");
        const QJsonArray visibleB = restored.displayed(QStringLiteral("PROFILE-B"),
            MonitoringWorkspaceEventFeed::View::All);
        QCOMPARE(visibleB.size(), 1);
        QCOMPARE(visibleB.first().toObject().value(QStringLiteral("event_id")).toString(),
            QStringLiteral("B-C-AFTER-CLEAR"));
    }

    void archiveGrowthDiagnostic10k50k100k()
    {
        if (qEnvironmentVariable("VTM_ARCHIVE_SCALE_DIAGNOSTIC") != QStringLiteral("1"))
            QSKIP("Set VTM_ARCHIVE_SCALE_DIAGNOSTIC=1 to run the offline 10k/50k/100k archive measurements.");

        bool scaleOk = false;
        const int requestedScale = qEnvironmentVariableIntValue("VTM_ARCHIVE_SCALE_EVENTS", &scaleOk);
        const QVector<int> scales = scaleOk ? QVector<int>{requestedScale}
                                             : QVector<int>{10000, 50000, 100000};
        for (const int eventCount : scales) {
            QVERIFY(eventCount == 10000 || eventCount == 50000 || eventCount == 100000);
            QTemporaryDir temporary;
            QVERIFY(temporary.isValid());
            const QString sessionDirectory = QDir(temporary.path()).filePath(
                QStringLiteral("events/PROFILE-A/session-bench"));
            QVERIFY(QDir().mkpath(sessionDirectory));
            const QString archiveFile = QDir(sessionDirectory).filePath(QStringLiteral("events.jsonl"));
            QFile events(archiveFile);
            QVERIFY(events.open(QIODevice::WriteOnly));
            QByteArray batch;
            batch.reserve(512 * 1024);
            for (int i = 0; i < eventCount; ++i) {
                const QString kind = i == eventCount - 1 ? QStringLiteral("SESSION_STOPPED")
                    : i % 20 == 0 ? QStringLiteral("RULE_FAILED")
                    : QStringLiteral("TELEMETRY_STATE_CHANGED");
                const auto event = makeEvent(QStringLiteral("EVENT-%1").arg(i), QStringLiteral("SESSION-A"), kind);
                batch += QJsonDocument(event).toJson(QJsonDocument::Compact) + '\n';
                if (batch.size() >= 512 * 1024) {
                    QCOMPARE(events.write(batch), qint64(batch.size()));
                    batch.clear();
                }
            }
            if (!batch.isEmpty()) QCOMPARE(events.write(batch), qint64(batch.size()));
            events.close();
            const QJsonObject metadata{{"session_id", "SESSION-A"}, {"profile_id", "PROFILE-A"},
                {"profile_name", "Archive benchmark"}, {"started_at", "2026-10-13T22:00:00.000Z"},
                {"ended_at", QJsonValue::Null}, {"state", "RUNNING"}, {"event_count", eventCount},
                {"alarm_count", 0}};
            QFile metadataFile(QDir(sessionDirectory).filePath(QStringLiteral("session.json")));
            QVERIFY(metadataFile.open(QIODevice::WriteOnly));
            metadataFile.write(QJsonDocument(metadata).toJson(QJsonDocument::Compact));
            metadataFile.close();

            const qint64 memoryBefore = processWorkingSetBytes();
            MonitoringProfileStore store(temporary.path());
            QElapsedTimer timer;timer.start();
            const auto recent = store.recentWorkspaceEvents();
            const qint64 coldRestoreMs = timer.elapsed();
            const qint64 memoryAfter = processWorkingSetBytes();
            QVERIFY(recent.size() <= 300);

            MonitoringWorkspaceEventFeed feed;
            timer.restart();
            for (const auto& value : recent) {
                const auto event = value.toObject();
                feed.collect(event.value("profile_id").toString(), event);
            }
            const auto displayed = feed.displayed("PROFILE-A", MonitoringWorkspaceEventFeed::View::All);
            const qint64 listRefreshMs = timer.elapsed();
            QCOMPARE(displayed.size(), 100);

            timer.restart();
            const auto page = store.sessionEvents("PROFILE-A", "SESSION-A", eventCount - 100, 100);
            const qint64 sessionQueryMs = timer.elapsed();
            QCOMPARE(page.size(), 100);

            MonitoringProfile liveProfile = profile("PROFILE-B");
            QVERIFY(store.beginSession(liveProfile, "LIVE-SESSION", "2026-10-13T23:00:00.000Z"));
            timer.restart();
            QVERIFY(store.appendEvent("PROFILE-B",
                makeEvent("LIVE-APPEND", "LIVE-SESSION", "JUDGEMENT_CYCLE_STARTED")));
            const qint64 appendMs = timer.elapsed();
            const QJsonObject measurement{{"events", eventCount},
                {"archive_bytes", QString::number(QFileInfo(archiveFile).size())},
                {"cold_restore_ms", coldRestoreMs}, {"list_refresh_ms", listRefreshMs},
                {"session_query_100_ms", sessionQueryMs}, {"append_ms", appendMs},
                {"working_set_before_bytes", memoryBefore >= 0 ? QString::number(memoryBefore) : QStringLiteral("unavailable")},
                {"working_set_after_bytes", memoryAfter >= 0 ? QString::number(memoryAfter) : QStringLiteral("unavailable")},
                {"working_set_delta_bytes", memoryBefore >= 0 && memoryAfter >= 0
                    ? QString::number(memoryAfter - memoryBefore) : QStringLiteral("unavailable")}};
            const QByteArray line = QJsonDocument(measurement).toJson(QJsonDocument::Compact) + '\n';
            const QString outputPath = qEnvironmentVariable("VTM_ARCHIVE_SCALE_OUTPUT");
            if (!outputPath.isEmpty()) {
                QFile output(outputPath);
                if (!output.open(QIODevice::WriteOnly | QIODevice::Append)
                    || output.write(line) != line.size() || !output.flush())
                    QFAIL(qPrintable(QStringLiteral("Unable to write archive scale evidence: %1").arg(outputPath)));
            } else qInfo().noquote() << QString::fromUtf8(line).trimmed();
        }
    }
};

QTEST_APPLESS_MAIN(MonitoringEventArchiveTest)
#include "test_monitoring_event_archive.moc"
