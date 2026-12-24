#include "monitoring/MonitoringProfileCodec.h"
#include "monitoring/MonitoringProfileStore.h"
#include "monitoring/MonitoringRuntime.h"
#include "monitoring/MonitoringSessionManager.h"
#include "core/TelemetryStore.h"
#include "testverdict/VerdictEngine.h"
#include <QDateTime>
#include <QTemporaryDir>
#include <QtTest>

namespace {
MonitoringProfile makeProfile(const QString& mode = "HOLD", const QString& id = "PROFILE_TEST")
{
    MonitoringProfile p; p.profileId=id; p.name=QStringLiteral("模式与计数");
    MonitoringGroup g; g.groupId=id+"-GROUP"; g.name=QStringLiteral("条件");
    MonitoringRule r; r.ruleId=id+"-RULE"; r.name=QStringLiteral("测试值");
    r.requirement=mode; r.intervalEntryWindowMs=0;
    MonitoringCriterion c; c.criterionId=id+"-CRITERION"; c.telemetryId="VALUE"; c.op="equal"; c.value=0;
    r.assertionCriteria.append(c); g.rules.append(r); p.groups.append(g); return p;
}
MonitoringProfile plotProfile()
{
    auto p = makeProfile("PLOT_ONLY", "PROFILE_PLOT");
    auto& r = p.groups[0].rules[0];
    r.alarmAction = "ABORT_TEST"; // Even a stale action must not produce a verdict.
    auto& c = r.assertionCriteria[0];
    c.op.clear();
    c.contentType = "PLOT_ONLY";
    c.targetConfigured = false;
    return p;
}
void initialize(TelemetryStore* store)
{
    TelemetryDefinition d; d.id="VALUE"; d.name=QStringLiteral("测试值"); d.dataType=TelemetryDataType::Float64;
    QString error; QVERIFY2(store->initialize({d},&error),qPrintable(error));
}
void sample(TelemetryStore* store, double value, const QString& source="SOURCE", qint64 timestamp=0,
            DataQuality quality=DataQuality::Valid)
{
    const qint64 ns=timestamp?timestamp:QDateTime::currentMSecsSinceEpoch()*1000000LL;
    TelemetryBatch b; b.timestampNs=ns; b.observation={source,"EPOCH","GROUND_RECEIVE_UTC",1};
    TelemetryUpdate u; u.telemetryIndex=0; u.rawValue=value; u.timestampNs=ns; u.quality=quality; b.updates.append(u); store->applyBatch(b);
}
int count(const QJsonArray& events,const QString& kind)
{
    int n=0;for(const auto& e:events)if(e.toObject().value("kind").toString()==kind)++n;return n;
}
QJsonObject lastEvent(const QJsonArray& events,const QString& kind)
{
    for(int i=events.size()-1;i>=0;--i)if(events[i].toObject().value("kind").toString()==kind)return events[i].toObject();return {};
}
void counter(MonitoringProfile* p,const QString& op="less_equal",double target=0,const QString& direction="WHEN_FALSE")
{
    auto& r=p->groups[0].rules[0];r.alarmDirection=direction;auto& c=r.assertionCriteria[0];c.op="counter_delta";c.deltaOperator=op;c.value=target;
}
}

class MonitoringModesCounterTest:public QObject
{
    Q_OBJECT
private slots:
    void incrementModes_data()
    {
        QTest::addColumn<QString>("mode");
        QTest::addColumn<int>("latest");
        QTest::addColumn<bool>("pass");
        QTest::newRow("same") << QString("none") << 255 << true;
        QTest::newRow("changed") << QString("none") << 2 << false;
        QTest::newRow("no-change") << QString("any") << 255 << false;
        QTest::newRow("wrap") << QString("any") << 2 << true;
    }
    void incrementModes()
    {
        QFETCH(QString, mode);
        QFETCH(int, latest);
        QFETCH(bool, pass);
        QString error;
        TelemetryStore store;
        TelemetryDefinition field;
        field.id = "VALUE";
        field.dataType = TelemetryDataType::UInt8;
        QVERIFY(store.initialize({field}, &error));
        auto profile = makeProfile("CHECK_ONCE");
        auto& c = profile.groups[0].rules[0].assertionCriteria[0];
        c.op = "counter_increment";
        c.valueSource = "RAW";
        c.incrementMode = mode;
        c.targetConfigured = false;
        c.value = 999;
        MonitoringProfile decoded;
        QVERIFY2(MonitoringProfileCodec::fromJsonObject(MonitoringProfileCodec::toJsonObject(profile), &decoded, &error), qPrintable(error));
        const auto expr = decoded.groups[0].rules[0].assertionCriteria[0].expression();
        QCOMPARE(expr.value("increment_mode").toString(), mode);
        QVERIFY(!expr.contains("increment") && !expr.contains("value"));
        MonitoringRuntime runtime(&store, nullptr);
        QVERIFY2(runtime.start(decoded, &error), qPrintable(error));
        sample(&store, 255);
        runtime.evaluateNow();
        runtime.evaluateNow();
        QVERIFY(!runtime.allRulesCompleted());
        QCOMPARE(runtime.snapshots()[0].assertionTruth, QString("INDETERMINATE"));
        sample(&store, latest);
        runtime.evaluateNow();
        QCOMPARE(runtime.snapshots()[0].state, pass ? MonitoringRuleState::Passed : MonitoringRuleState::Failed);
        const auto row = runtime.snapshots()[0].latestEvidence.value("criteria").toArray().first().toObject();
        QCOMPARE(row.value("increment_mode").toString(), mode);
        QCOMPARE(row.value("actual_display").toString(), latest == 255 ? QString("0") : QString("3"));
        c.incrementMode = "invalid";
        QVERIFY(!MonitoringProfileCodec::validate(profile, &error));
    }
    void incrementWaitsForFreshRawSampleAndWraps()
    {
        QString error;
        TelemetryStore t;
        TelemetryDefinition d;
        d.id="VALUE"; d.dataType=TelemetryDataType::UInt8; d.scale=2.0; d.bias=5;
        QVERIFY2(t.initialize({d}, &error), qPrintable(error));
        auto p=makeProfile("CHECK_ONCE");
        auto& c=p.groups[0].rules[0].assertionCriteria[0];
        c.op="counter_increment"; c.valueSource="RAW"; c.value=2;
        MonitoringProfile decoded;
        QVERIFY2(MonitoringProfileCodec::fromJsonObject(MonitoringProfileCodec::toJsonObject(p), &decoded, &error), qPrintable(error));
        QCOMPARE(decoded.groups.first().rules.first().assertionCriteria.first().value, 2.0);
        MonitoringRuntime runtime(&t,nullptr);
        sample(&t,254);
        QVERIFY2(runtime.start(decoded,&error),qPrintable(error));
        sample(&t,255); runtime.evaluateNow(); runtime.evaluateNow();
        QVERIFY(!runtime.allRulesCompleted());
        QCOMPARE(runtime.snapshots()[0].assertionTruth, QString("INDETERMINATE"));
        sample(&t,1); runtime.evaluateNow();
        QCOMPARE(runtime.snapshots()[0].state,MonitoringRuleState::Passed);
        const auto row=runtime.snapshots()[0].latestEvidence.value("criteria").toArray().first().toObject();
        QCOMPARE(row.value("baseline_raw").toString(),QString("255"));
        QCOMPARE(row.value("actual_display").toString(),QString("2"));
        runtime.stop();
        c.value=256;
        QVERIFY(!runtime.start(p,&error));
        c.value=0;
        QVERIFY(!MonitoringProfileCodec::validate(p,&error));
        c.value=1.5;
        QVERIFY(!MonitoringProfileCodec::validate(p,&error));
    }

    void incrementComparedWithFixedBaselineNotPreviousObservation()
    {
        QString error;
        TelemetryStore t;
        TelemetryDefinition d;
        d.id="VALUE"; d.dataType=TelemetryDataType::UInt16;
        QVERIFY2(t.initialize({d}, &error), qPrintable(error));
        auto p=makeProfile("REACH");
        auto& c=p.groups[0].rules[0].assertionCriteria[0];
        c.op="counter_increment"; c.valueSource="RAW"; c.value=2;
        MonitoringRuntime runtime(&t,nullptr);
        QVERIFY2(runtime.start(p,&error),qPrintable(error));
        sample(&t,5);runtime.evaluateNow();
        sample(&t,7,"SECOND");runtime.evaluateNow();
        QVERIFY(!runtime.allRulesCompleted());
        sample(&t,8,"SECOND");runtime.evaluateNow();
        QCOMPARE(runtime.snapshots()[0].assertionTruth,QString("WAITING"));
        sample(&t,9,"SECOND");runtime.evaluateNow();
        QCOMPARE(runtime.snapshots()[0].state,MonitoringRuleState::Passed);
    }

    void incrementSupportsStartEndAndAssertionWithIndependentBaselines()
    {
        QString error;
        TelemetryStore t;
        TelemetryDefinition d;
        d.id="VALUE"; d.dataType=TelemetryDataType::UInt8;
        QVERIFY2(t.initialize({d}, &error), qPrintable(error));
        auto p=makeProfile("HOLD");
        auto& rule=p.groups[0].rules[0];
        auto& c=rule.assertionCriteria[0];
        c.op="counter_increment"; c.valueSource="RAW"; c.value=1;
        auto start=c; start.criterionId="START"; start.value=2;
        auto end=c; end.criterionId="END"; end.value=3;
        rule.intervalStartType="CONDITION"; rule.intervalStartCriteria={start};
        rule.intervalEndType="CONDITION"; rule.intervalEndCriteria={end};
        MonitoringRuntime runtime(&t,nullptr);
        QVERIFY2(runtime.start(p,&error),qPrintable(error));
        sample(&t,254); runtime.evaluateNow();
        sample(&t,255); runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"JUDGEMENT_CYCLE_STARTED"),0);
        sample(&t,0); runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"JUDGEMENT_CYCLE_STARTED"),1);
        sample(&t,1); runtime.evaluateNow();
        QCOMPARE(runtime.snapshots()[0].assertionTruth,QString("TRUE"));
        QCOMPARE(count(runtime.events(),"JUDGEMENT_CYCLE_ENDED"),0);
        sample(&t,3); runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"JUDGEMENT_CYCLE_ENDED"),1);
    }
    void onceFailsImmediatelyAndFreezesResult_data()
    {
        QTest::addColumn<QString>("action");QTest::addColumn<QString>("kind");
        QTest::newRow("alarm")<<QString("ALARM")<<QString("ALARM_OCCURRED");
        QTest::newRow("prompt")<<QString("PROMPT")<<QString("PROMPT_OCCURRED");
        QTest::newRow("log")<<QString("LOG")<<QString("VIOLATION_LOGGED");
    }
    void onceFailsImmediatelyAndFreezesResult()
    {
        QFETCH(QString,action);QFETCH(QString,kind);QTemporaryDir dir;TelemetryStore t;initialize(&t);
        MonitoringProfileStore store(dir.path());auto p=makeProfile("CHECK_ONCE");p.groups[0].rules[0].alarmAction=action;
        MonitoringRuntime r(&t,&store);QString error;
        sample(&t,3);QVERIFY2(r.start(p,&error),qPrintable(error));
        QCOMPARE(count(r.events(),kind),0); // A pre-session value cannot decide this check.
        sample(&t,3);r.evaluateNow();QCOMPARE(r.snapshots()[0].state,MonitoringRuleState::Failed);
        QCOMPARE(count(r.events(),kind),1);QCOMPARE(r.activeAlarmCount(),0);
        const auto e=lastEvent(r.events(),kind);QVERIFY(!e.value("active").toBool());
        QCOMPARE(lastEvent(r.events(),"RULE_FAILED").value("related_event_id"),e.value("event_id"));
        sample(&t,0);r.evaluateNow();r.evaluateNow();QCOMPARE(r.snapshots()[0].state,MonitoringRuleState::Failed);QCOMPARE(count(r.events(),kind),1);
        if(action=="ALARM"){QCOMPARE(store.historicalPendingAlarmCount(),1);QVERIFY(r.acknowledge(e.value("event_id").toString(),&error));QCOMPARE(store.historicalPendingAlarmCount(),0);}
    }
    void oncePassesAndMissingDataDoesNotBecomeFailure()
    {
        TelemetryStore t;initialize(&t);QString error;auto p=makeProfile("CHECK_ONCE");MonitoringRuntime r(&t,nullptr);
        QVERIFY(r.start(p,&error));sample(&t,0);r.evaluateNow();QCOMPARE(r.snapshots()[0].state,MonitoringRuleState::Passed);
        sample(&t,3);r.evaluateNow();QCOMPARE(r.snapshots()[0].state,MonitoringRuleState::Passed);QVERIFY(r.stop(&error));
        TelemetryStore missing;initialize(&missing);MonitoringRuntime waiting(&missing,nullptr);p.groups[0].rules[0].intervalEndType="DURATION";p.groups[0].rules[0].intervalDurationMs=10;
        QVERIFY(waiting.start(p,&error));QTest::qWait(15);waiting.evaluateNow();
        QCOMPARE(waiting.snapshots()[0].state,MonitoringRuleState::Indeterminate);QVERIFY(waiting.allRulesCompleted());QCOMPARE(count(waiting.events(),"ALARM_OCCURRED"),0);
        QCOMPARE(lastEvent(waiting.events(),"JUDGEMENT_CYCLE_ENDED").value("evidence").toObject().value("result").toString(),QString("INDETERMINATE"));
    }
    void reachWaitsThenPassesOrEndsOnceWithoutAbortingAsFailure()
    {
        TelemetryStore t;initialize(&t);QString error;auto p=makeProfile("REACH");p.groups[0].rules[0].intervalEndType="DURATION";p.groups[0].rules[0].intervalDurationMs=20;
        MonitoringRuntime r(&t,nullptr);QVERIFY(r.start(p,&error));sample(&t,3);r.evaluateNow();QCOMPARE(count(r.events(),"ALARM_OCCURRED"),0);sample(&t,0);r.evaluateNow();QCOMPARE(r.snapshots()[0].state,MonitoringRuleState::Passed);r.stop();
        sample(&t,3);QVERIFY(r.start(p,&error));QTest::qWait(25);r.evaluateNow();QCOMPARE(r.snapshots()[0].state,MonitoringRuleState::Failed);QCOMPARE(count(r.events(),"ALARM_OCCURRED"),1);r.stop();
        TelemetryStore missing;initialize(&missing);MonitoringRuntime noData(&missing,nullptr);QVERIFY(noData.start(p,&error));QTest::qWait(25);noData.evaluateNow();QCOMPARE(noData.snapshots()[0].state,MonitoringRuleState::Indeterminate);QCOMPARE(count(noData.events(),"ALARM_OCCURRED"),0);
        p.groups[0].rules[0].intervalEndType="SESSION_END";MonitoringRuntime aborted(&t,nullptr);QVERIFY(aborted.start(p,&error));QVERIFY(aborted.stop(&error));QCOMPARE(count(aborted.events(),"ALARM_OCCURRED"),0);
        QCOMPARE(lastEvent(aborted.events(),"JUDGEMENT_CYCLE_ENDED").value("evidence").toObject().value("cycle_end_reason").toString(),QString("USER_ABORTED"));
    }
    void holdLifecycleAndStoppedAcknowledgementRemainDistinct()
    {
        QTemporaryDir dir;TelemetryStore t;initialize(&t);MonitoringProfileStore store(dir.path());auto p=makeProfile();QString error;QVERIFY(store.save(p,&error));
        MonitoringRuntime primary(&t,&store);MonitoringSessionManager m(&t,&store,&primary);QVERIFY(m.start(p.profileId,&error));
        sample(&t,3);m.evaluateNow();QCOMPARE(m.activeAlarmCount(),1);QString first=m.activeAlarms()[0].toObject().value("event_id").toString();
        QVERIFY(m.acknowledge(p.profileId,first,&error));QCOMPARE(m.activeAlarmCount(),1);QCOMPARE(m.historicalPendingAlarmCount(),0);
        sample(&t,0);m.evaluateNow();QCOMPARE(m.activeAlarmCount(),0);sample(&t,3);m.evaluateNow();QCOMPARE(m.activeAlarmCount(),1);
        QVERIFY(m.stop(p.profileId,&error));QCOMPARE(primary.activeAlarmCount(),0);QCOMPARE(m.activeAlarmCount(),0);QCOMPARE(m.historicalPendingAlarmCount(),1);
        const QString second=m.historicalPendingAlarms()[0].toObject().value("event_id").toString();QVERIFY(first!=second);
        QVERIFY(m.acknowledge(p.profileId,second,&error));QCOMPARE(m.historicalPendingAlarmCount(),0);
        const int acknowledgements=count(store.events(p.profileId),"ALARM_ACKNOWLEDGED");QVERIFY(m.acknowledge(p.profileId,second,&error));QCOMPARE(count(store.events(p.profileId),"ALARM_ACKNOWLEDGED"),acknowledgements);
        MonitoringProfileStore reopened(dir.path());QCOMPARE(reopened.historicalPendingAlarmCount(),0);QCOMPARE(reopened.activeAlarmCount(),0);
    }
    void counterSixOperatorsUseTheSameScalarComparator_data()
    {
        QTest::addColumn<QString>("op");QTest::addColumn<double>("target");QTest::addColumn<bool>("matched");
        QTest::newRow("eq")<<QString("equal")<<1.0<<true;QTest::newRow("ne")<<QString("not_equal")<<1.0<<false;
        QTest::newRow("gt")<<QString("greater")<<1.0<<false;QTest::newRow("ge")<<QString("greater_equal")<<1.0<<true;
        QTest::newRow("lt")<<QString("less")<<2.0<<true;QTest::newRow("le")<<QString("less_equal")<<0.0<<false;
    }
    void counterSixOperatorsUseTheSameScalarComparator()
    {
        QFETCH(QString,op);QFETCH(double,target);QFETCH(bool,matched);TelemetryStore t;initialize(&t);auto p=makeProfile();counter(&p,op,target,"WHEN_TRUE");QString error;MonitoringRuntime r(&t,nullptr);QVERIFY(r.start(p,&error));
        sample(&t,5);r.evaluateNow();QCOMPARE(count(r.events(),"ALARM_OCCURRED"),0);sample(&t,6);r.evaluateNow();QCOMPARE(r.snapshots()[0].assertionTruth,matched?QString("TRUE"):QString("FALSE"));QCOMPARE(count(r.events(),"ALARM_OCCURRED"),matched?1:0);
        for(int i=0;i<8;++i)r.evaluateNow();QCOMPARE(count(r.events(),"ALARM_OCCURRED"),matched?1:0);QCOMPARE(r.activeAlarmCount(),0);
        QCOMPARE(VerdictEngine::evaluateExpressionForStore(&t,p.groups[0].rules[0].assertionCriteria[0].expression()).value("state").toString(),QString("INDETERMINATE"));
    }
    void counterIndependentEventsPreserveEvidenceAndCanBeAcknowledged()
    {
        QTemporaryDir dir;TelemetryStore t;initialize(&t);MonitoringProfileStore store(dir.path());auto p=makeProfile();counter(&p);QString error;QVERIFY(store.save(p,&error));MonitoringRuntime primary(&t,&store);MonitoringSessionManager m(&t,&store,&primary);QVERIFY(m.start(p.profileId,&error));
        for(double v:{5.0,6.0,6.0,7.0}){sample(&t,v);m.evaluateNow();}
        QCOMPARE(m.activeAlarmCount(),0);QCOMPARE(m.historicalPendingAlarmCount(),2);const auto alarms=m.historicalPendingAlarms();QVERIFY(alarms[0].toObject().value("event_id")!=alarms[1].toObject().value("event_id"));
        const auto evidence=alarms[0].toObject().value("evidence").toObject();QCOMPARE(evidence.value("delta").toDouble(),1.0);QCOMPARE(evidence.value("delta_operator").toString(),QString("less_equal"));QCOMPARE(evidence.value("target").toDouble(),0.0);QVERIFY(evidence.contains("previous_timestamp_ns"));QVERIFY(evidence.contains("current_timestamp_ns"));QCOMPARE(evidence.value("source_id").toString(),QString("SOURCE"));
        QVERIFY(m.stop(p.profileId,&error));QVERIFY(m.acknowledge(p.profileId,alarms[0].toObject().value("event_id").toString(),&error));QCOMPARE(m.historicalPendingAlarmCount(),1);
    }
    void counterResetWrapInvalidSourceTimeAndMissingSampleRebase()
    {
        TelemetryStore t;initialize(&t);auto p=makeProfile();counter(&p);QString error;MonitoringRuntime r(&t,nullptr);QVERIFY(r.start(p,&error));
        auto observe=[&](double value,const QString& source="SOURCE",qint64 ns=0,DataQuality quality=DataQuality::Valid){sample(&t,value,source,ns,quality);r.evaluateNow();};
        observe(5);observe(6);QCOMPARE(count(r.events(),"ALARM_OCCURRED"),1);observe(0);QCOMPARE(r.snapshots()[0].assertionTruth,QString("INDETERMINATE"));observe(1);QCOMPARE(count(r.events(),"ALARM_OCCURRED"),2);
        observe(7,"NEW");QCOMPARE(count(r.events(),"ALARM_OCCURRED"),2);observe(8,"NEW");QCOMPARE(count(r.events(),"ALARM_OCCURRED"),3);
        observe(9,"NEW",QDateTime::currentMSecsSinceEpoch()*1000000LL-2000000000LL);QCOMPARE(r.snapshots()[0].assertionTruth,QString("INDETERMINATE"));
        observe(10,"NEW",0,DataQuality::ParseError);observe(11,"NEW");QCOMPARE(count(r.events(),"ALARM_OCCURRED"),3);observe(12,"NEW");QCOMPARE(count(r.events(),"ALARM_OCCURRED"),4);
        r.stop();p.groups[0].rules[0].assertionCriteria[0].counterWrapBits=4;QVERIFY(r.start(p,&error));const int before=count(r.events(),"ALARM_OCCURRED");observe(15);observe(1);QCOMPARE(count(r.events(),"ALARM_OCCURRED"),before+1);QCOMPARE(lastEvent(r.events(),"ALARM_OCCURRED").value("evidence").toObject().value("delta").toDouble(),2.0);
        observe(17);observe(0);QCOMPARE(r.snapshots()[0].assertionTruth,QString("INDETERMINATE"));
    }
    void counterNotEqualZeroUsesExactDeltaForLargeCountersAndSmallChanges()
    {
        TelemetryStore t;initialize(&t);auto p=makeProfile();counter(&p,"not_equal",0,"WHEN_TRUE");
        QString error;MonitoringRuntime r(&t,nullptr);QVERIFY2(r.start(p,&error),qPrintable(error));
        const auto observe=[&](double value){sample(&t,value);r.evaluateNow();};
        observe(217340000.0);QCOMPARE(r.snapshots()[0].assertionTruth,QString("INDETERMINATE"));
        observe(217340001.0);QCOMPARE(r.snapshots()[0].assertionTruth,QString("TRUE"));
        QCOMPARE(count(r.events(),"ALARM_OCCURRED"),1);
        QCOMPARE(lastEvent(r.events(),"ALARM_OCCURRED").value("evidence").toObject().value("delta").toDouble(),1.0);
        observe(217340001.0);QCOMPARE(r.snapshots()[0].assertionTruth,QString("FALSE"));
        QCOMPARE(count(r.events(),"ALARM_OCCURRED"),1);
        observe(217340004.0);QCOMPARE(r.snapshots()[0].assertionTruth,QString("TRUE"));
        QCOMPARE(count(r.events(),"ALARM_OCCURRED"),2);
        r.stop();

        counter(&p,"not_equal",0,"WHEN_TRUE");
        MonitoringRuntime smallDelta(&t,nullptr);QVERIFY2(smallDelta.start(p,&error),qPrintable(error));
        sample(&t,0.0);smallDelta.evaluateNow();
        sample(&t,1.0e-10);smallDelta.evaluateNow();
        QCOMPARE(smallDelta.snapshots()[0].assertionTruth,QString("TRUE"));
        QCOMPARE(lastEvent(smallDelta.events(),"ALARM_OCCURRED").value("evidence").toObject()
            .value("delta").toDouble(),1.0e-10);
    }
    void plotOnlyRoundTripsMultipleBindingsAndArchivesNeutralCycles()
    {
        QTemporaryDir dir;
        MonitoringProfileStore store(dir.path());
        QString error;
        TelemetryStore t;
        TelemetryDefinition a; a.id = "VALUE"; a.dataType = TelemetryDataType::Float64;
        auto b = a; b.id = "OTHER";
        QVERIFY2(t.initialize({a, b}, &error), qPrintable(error));
        auto p = plotProfile();
        auto& rule = p.groups[0].rules[0];
        auto second = rule.assertionCriteria.first();
        second.telemetryId = "OTHER";
        second.criterionId = "SECOND";
        second.telemetryName = "Other";
        second.telemetryDefinitionSnapshot = {{"id", "OTHER"}};
        rule.assertionCriteria.append(second);
        rule.report = {{"enabled", true}};
        p.updateReminder.enabled = true;
        p.updateReminder.thresholdSeconds = 0.01;
        QVERIFY2(store.save(p, &error), qPrintable(error));
        MonitoringProfile loaded;
        QVERIFY2(store.load(p.profileId, &loaded, &error), qPrintable(error));
        const auto& decoded = loaded.groups.first().rules.first();
        QVERIFY(decoded.plotOnly());
        QVERIFY(!monitoringRuleRecordsChanges(decoded));
        QCOMPARE(decoded.assertionCriteria.size(), 2);
        QCOMPARE(decoded.assertionCriteria.last().telemetryDefinitionSnapshot, second.telemetryDefinitionSnapshot);

        MonitoringRuntime runtime(&t, &store);
        runtime.setEmbeddedTestSession(true);
        QVERIFY2(runtime.start(loaded, &error), qPrintable(error));
        QCOMPARE(runtime.snapshots().first().mode, QString("PLOT_ONLY"));
        QVERIFY(runtime.updateReminderTelemetryIndices().isEmpty());
        sample(&t, 1); runtime.evaluateNow();
        sample(&t, 2); runtime.evaluateNow();
        QVERIFY(runtime.stop(&error));
        QVERIFY(runtime.allRulesCompleted());
        QCOMPARE(runtime.activeAlarmCount(), 0);
        QCOMPARE(runtime.snapshots().first().cycleResult, QString("ENDED"));
        MonitoringProfileStore reopened(dir.path());
        QCOMPARE(reopened.historicalPendingAlarmCount(), 0);
        const auto events = reopened.events(p.profileId);
        QCOMPARE(events.size(), 4); // session and cycle boundaries only
        const auto start = lastEvent(events, "JUDGEMENT_CYCLE_STARTED");
        const auto end = lastEvent(events, "JUDGEMENT_CYCLE_ENDED");
        QVERIFY(!start.value("cycle_id").toString().isEmpty());
        QCOMPARE(end.value("cycle_id"), start.value("cycle_id"));
        QCOMPARE(end.value("related_event_id"), start.value("event_id"));
        QCOMPARE(end.value("report").toObject(), rule.report);
        QVERIFY(!monitoringEventIsNewAlarm(end));
        const auto evidence = end.value("evidence").toObject();
        QCOMPARE(evidence.value("requirement").toString(), QString("PLOT_ONLY"));
        QCOMPARE(evidence.value("result").toString(), QString("ENDED"));
        QCOMPARE(evidence.value("abnormal_truth").toString(), QString("NOT_APPLICABLE"));
        QVERIFY(!evidence.contains("record_mode"));
        const auto bindings = evidence.value("criteria").toArray();
        QCOMPARE(bindings.size(), 2);
        QCOMPARE(bindings.last().toObject().value("telemetry_id").toString(), QString("OTHER"));
        for (const auto& binding : bindings) {
            const auto ref = binding.toObject();
            QVERIFY(!ref.contains("op") && !ref.contains("value"));
            QVERIFY(!ref.contains("actual_value") && !ref.contains("child_truth"));
        }
    }

    void plotOnlyValidatesReferencesAndRejectsJudgements()
    {
        QString error;
        auto p = plotProfile();
        auto& r = p.groups[0].rules[0];
        auto& c = r.assertionCriteria[0];
        c.minimumDelta = 1;
        QVERIFY(!MonitoringProfileCodec::validate(p, &error));
        c.minimumDelta.reset();
        c.op = "equal";
        QVERIFY(!MonitoringProfileCodec::validate(p, &error));
        c.op.clear();
        c.contentType = "CHANGE_EVENT";
        QVERIFY(!MonitoringProfileCodec::validate(p, &error));
        c.contentType = "PLOT_ONLY";
        r.requirement = "HOLD";
        QVERIFY(!MonitoringProfileCodec::validate(p, &error));
        r.requirement = "PLOT_ONLY";
        auto duplicate = c;
        duplicate.criterionId = "SECOND";
        c.telemetryId = "MISSING";
        TelemetryStore t; initialize(&t);
        MonitoringRuntime runtime(&t, nullptr);
        QVERIFY(!runtime.start(p, &error));
        c.telemetryId = "VALUE";
        r.assertionCriteria.append(duplicate);
        QVERIFY(!MonitoringProfileCodec::validate(p, &error));
        r.assertionCriteria.clear();
        QVERIFY(!MonitoringProfileCodec::validate(p, &error));
    }

    void plotOnlyConditionalIntervalsCanRepeatInTest()
    {
        TelemetryStore t; initialize(&t);
        QString error;
        auto p = plotProfile();
        auto& r = p.groups[0].rules[0];
        r.intervalStartType = "CONDITION";
        r.intervalStartCriteria = makeProfile().groups.first().rules.first().assertionCriteria;
        r.intervalEndType = "START_FALSE";
        MonitoringRuntime runtime(&t, nullptr);
        runtime.setEmbeddedTestSession(true);
        QVERIFY2(runtime.start(p, &error), qPrintable(error));
        QCOMPARE(count(runtime.events(), "JUDGEMENT_CYCLE_STARTED"), 0);
        for (int i = 1; i <= 2; ++i) {
            sample(&t, 0); runtime.evaluateNow();
            QCOMPARE(count(runtime.events(), "JUDGEMENT_CYCLE_STARTED"), i);
            sample(&t, 1); runtime.evaluateNow();
            QCOMPARE(count(runtime.events(), "JUDGEMENT_CYCLE_ENDED"), i);
            QCOMPARE(runtime.snapshots().first().cycleResult, QString("ENDED"));
        }
        QVERIFY(runtime.stop(&error));
        QCOMPARE(count(runtime.events(), "JUDGEMENT_CYCLE_ENDED"), 2);
        QCOMPARE(runtime.events().size(), 6);
    }

    void plotOnlyDurationAndNormalCompletionNeedNoSamples()
    {
        TelemetryStore t; initialize(&t);
        QString error;
        auto p = plotProfile();
        auto& r = p.groups[0].rules[0];
        r.intervalEndType = "DURATION";
        r.intervalDurationMs = 10;
        MonitoringRuntime runtime(&t, nullptr);
        runtime.setEmbeddedTestSession(true);
        QVERIFY2(runtime.start(p, &error), qPrintable(error));
        QTest::qWait(20);
        runtime.evaluateNow();
        QCOMPARE(runtime.snapshots().first().cycleEndReason, QString("DURATION_EXPIRED"));
        QVERIFY(runtime.stop(&error));
        QCOMPARE(count(runtime.events(), "JUDGEMENT_CYCLE_ENDED"), 1);
        r.intervalEndType = "SESSION_END";
        QVERIFY2(runtime.start(p, &error, {{"mode", "MANUAL"}}), qPrintable(error));
        QVERIFY(runtime.signalStepsCompleted(&error));
        QVERIFY(runtime.complete("MANUAL", &error));
        QVERIFY(runtime.allRulesCompleted());
        QCOMPARE(runtime.snapshots().first().cycleResult, QString("ENDED"));
        QCOMPARE(count(runtime.events(), "JUDGEMENT_CYCLE_ENDED"), 1);
        QCOMPARE(lastEvent(runtime.events(), "SESSION_COMPLETED").value("evidence").toObject()
            .value("unresolved_rule_count").toInt(-1), 0);
    }

    void ruleLevelRecordChangesRoundTripsAndNeverCreatesVerdictOrAcknowledgement()
    {
        QTemporaryDir dir;TelemetryStore t;initialize(&t);MonitoringProfileStore store(dir.path());
        auto p=makeProfile("RECORD_CHANGES","PROFILE_RECORD");
        auto& rule=p.groups[0].rules[0];rule.alarmAction="ALARM";
        auto& criterion=rule.assertionCriteria[0];criterion.op.clear();criterion.targetConfigured=false;
        criterion.valueSource="ENGINEERING";criterion.contentType="STANDARD";
        QString error;QVERIFY2(MonitoringProfileCodec::validate(p,&error),qPrintable(error));
        const QJsonObject encoded=MonitoringProfileCodec::toJsonObject(p);
        const auto encodedRule=encoded.value("groups").toArray()[0].toObject().value("rules").toArray()[0].toObject();
        QCOMPARE(encodedRule.value("judgement_interval").toObject().value("requirement").toString(),QString("RECORD_CHANGES"));
        const auto encodedCriterion=encodedRule.value("assertion").toObject().value("criteria").toArray()[0].toObject();
        QVERIFY(!encodedCriterion.contains("op"));QVERIFY(!encodedCriterion.contains("value"));
        MonitoringProfile decoded;QVERIFY2(MonitoringProfileCodec::fromJsonObject(encoded,&decoded,&error),qPrintable(error));
        QCOMPARE(decoded.groups[0].rules[0].requirement,QString("RECORD_CHANGES"));
        QVERIFY(decoded.groups[0].rules[0].assertionCriteria[0].op.isEmpty());
        QVERIFY(store.save(p,&error));
        MonitoringRuntime runtime(&t,&store);QVERIFY2(runtime.start(p,&error),qPrintable(error));
        QCOMPARE(runtime.snapshots()[0].mode,QString("RECORD_CHANGES"));
        QCOMPARE(runtime.snapshots()[0].latestEvidence.value("recording_state").toString(),QString("RECORDING"));
        QCOMPARE(runtime.snapshots()[0].latestEvidence.value("record_result").toString(),QString("NOT_APPLICABLE"));
        QVERIFY(!runtime.allRulesCompleted());
        sample(&t,0.0);runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"TELEMETRY_VALUE_CHANGED"),0);
        sample(&t,1.0);runtime.evaluateNow();runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"TELEMETRY_VALUE_CHANGED"),1);
        const auto changed=lastEvent(runtime.events(),"TELEMETRY_VALUE_CHANGED");
        QCOMPARE(changed.value("event_class").toString(),QString("EVENT"));
        QCOMPARE(changed.value("occurred_at_utc").toString(),changed.value("observed_at_utc").toString());
        QCOMPARE(changed.value("evidence").toObject().value("record_mode").toString(),QString("RECORD_CHANGES"));
        QCOMPARE(runtime.activeAlarmCount(),0);QCOMPARE(store.historicalPendingAlarmCount(),0);
        sample(&t,1.0);runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"TELEMETRY_VALUE_CHANGED"),1);
        sample(&t,2.0);runtime.evaluateNow();
        QCOMPARE(count(runtime.events(),"TELEMETRY_VALUE_CHANGED"),2);
        QCOMPARE(count(runtime.events(),"RULE_PASSED"),0);QCOMPARE(count(runtime.events(),"RULE_FAILED"),0);
        QVERIFY(runtime.stop(&error));
        QCOMPARE(count(runtime.events(),"EVENT_STARTED"),1);QCOMPARE(count(runtime.events(),"EVENT_ENDED"),1);
        QVERIFY(runtime.allRulesCompleted());
        QCOMPARE(runtime.snapshots()[0].latestEvidence.value("recording_state").toString(),QString("ENDED"));
        QCOMPARE(runtime.snapshots()[0].latestEvidence.value("record_result").toString(),QString("RECORDED"));

        auto legacy=makeProfile("HOLD","PROFILE_LEGACY_CHANGE");
        auto& legacyRule=legacy.groups[0].rules[0];
        legacyRule.assertionCriteria[0].contentType="CHANGE_EVENT";
        legacyRule.assertionCriteria[0].targetConfigured=false;
        const auto legacyJson=MonitoringProfileCodec::toJsonObject(legacy);
        MonitoringProfile legacyDecoded;
        QVERIFY2(MonitoringProfileCodec::fromJsonObject(legacyJson,&legacyDecoded,&error),qPrintable(error));
        QCOMPARE(legacyDecoded.groups[0].rules[0].requirement,QString("HOLD"));
        QVERIFY(monitoringRuleRecordsChanges(legacyDecoded.groups[0].rules[0]));
        QCOMPARE(monitoringRuleMode(legacyDecoded.groups[0].rules[0]),QString("CONTINUOUS"));
        QCOMPARE(monitoringRuleUsage(legacyDecoded.groups[0].rules[0]),QString("CHECK"));
        const auto legacyReencoded=MonitoringProfileCodec::toJsonObject(legacyDecoded)
            .value("groups").toArray()[0].toObject().value("rules").toArray()[0].toObject();
        QCOMPARE(legacyReencoded.value("judgement_interval").toObject().value("requirement").toString(),QString("HOLD"));
        QCOMPARE(legacyReencoded.value("assertion").toObject().value("criteria").toArray()[0]
            .toObject().value("content_type").toString(),QString("CHANGE_EVENT"));

        legacyRule.assertionCriteria[0].contentType="CHANGE_EVENT";
        MonitoringCriterion ordinary=legacyRule.assertionCriteria[0];ordinary.criterionId="ORDINARY";
        ordinary.telemetryId="VALUE";ordinary.contentType="STANDARD";ordinary.op="greater_equal";
        ordinary.value=0;ordinary.targetConfigured=true;legacyRule.assertionCriteria.append(ordinary);
        QVERIFY(!MonitoringProfileCodec::validate(legacy,&error));
        QVERIFY(!monitoringRuleRecordsChanges(legacyRule));
        MonitoringProfile mixedDecoded;QVERIFY2(!MonitoringProfileCodec::fromJsonObject(
            MonitoringProfileCodec::toJsonObject(legacy),&mixedDecoded,&error),qPrintable(error));
    }
    void codecRejectsRemovedOperatorAndUnsupportedCounterModes()
    {
        QString error;auto p=makeProfile();counter(&p);QVERIFY2(MonitoringProfileCodec::validate(p,&error),qPrintable(error));MonitoringProfile restored;QVERIFY(MonitoringProfileCodec::fromJsonObject(MonitoringProfileCodec::toJsonObject(p),&restored,&error));QCOMPARE(restored.groups[0].rules[0].assertionCriteria[0].deltaOperator,QString("less_equal"));
        for(const QString& mode:{QString("CHECK_ONCE"),QString("REACH")}){p.groups[0].rules[0].requirement=mode;QVERIFY(!MonitoringProfileCodec::validate(p,&error));}
        p.groups[0].rules[0].requirement="HOLD";p.groups[0].rules[0].assertionCriteria[0].op="increased_by";QVERIFY(!MonitoringProfileCodec::validate(p,&error));QVERIFY(error.contains("increased_by"));
    }
};
QTEST_MAIN(MonitoringModesCounterTest)
#include "test_monitoring_modes_counter.moc"
