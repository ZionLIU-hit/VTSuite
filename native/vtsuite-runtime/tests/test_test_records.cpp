#include "ResourceScope.h"
#include "TestService.h"
#include "EventStore.h"
#include "TcService.h"
#include "TmService.h"
#include <QMessageAuthenticationCode>
#include "RuntimeError.h"
#include "RequestGuard.h"
#include "testing/TestRecords.h"
#include "testing/TestingRunner.h"

#include <QDirIterator>
#include <QLockFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QTemporaryDir>
#include <QtTest>

namespace {
vtsuite::ResourceScope scopeFor(const QTemporaryDir& root, const QString& model = "model-one", const QString& actor = "ui") {
  return vtsuite::ResourceScope(QJsonObject{{"modelId", model},
      {"scope", QJsonObject{{"modelId", model}, {"rootPath", root.path()},
         {"actor", QJsonObject{{"kind", actor}, {"displayName", "Operator One"}}}}}});
}

QJsonObject examplePublication() {
  return {{"specification_id", "spec-1"}, {"publication_revision", 2},
          {"specification", QJsonObject{{"name", "Engineering check"}, {"steps", QJsonArray{
              QJsonObject{{"step_id", "step-1"}, {"step_name", "=2+2"}},
              QJsonObject{{"step_id", "step-2"}, {"step_name", "Inspect voltage"}}}}}},
          {"frozen_steps", QJsonArray{QJsonObject{{"step_id", "step-1"}, {"compiled_commands", QJsonArray{
              QJsonObject{{"command_id", "CMD-001"}, {"command_payload_hex", "0101"}, {"wire_hex", "AB0101"}}}}}}}};
}

QJsonObject exampleRun() {
  return {{"runId", "abc-run-1"}, {"mode", "JUDGE"}, {"status", "FAIL"},
      {"failureCode", "EXPECTATION_TIMEOUT"}, {"message", "Voltage did not stabilize"},
      {"startedAtUtc", "2026-12-08T03:04:05.001Z"}, {"finishedAtUtc", "2026-12-08T03:04:05.003Z"},
      {"steps", QJsonArray{QJsonObject{{"stepId", "step-1"}, {"status", "PASS"}},
          QJsonObject{{"stepId", "step-2"}, {"status", "FAIL"}, {"diagnostics", QJsonArray{
              QJsonObject{{"frame", "18446744073709551615"}, {"telemetryId", "BusVoltage"}}}}}}},
      {"abnormalities", QJsonArray{
          QJsonObject{{"abnormalId", "a1"}, {"stepId", "step-2"}, {"message", "unavailable"}, {"code", "UNAVAILABLE"}},
          QJsonObject{{"abnormalId", "a2"}, {"stepId", "step-2"}, {"acknowledgements", QJsonArray{
              QJsonObject{{"acknowledgementId", "preexisting-ack"}, {"reason", "seen while running"}, {"operator", "Operator Two"}}}}}}},
      {"monitorEvents", QJsonArray{QJsonObject{{"event_id", "monitor-event-1"}, {"kind", "ALARM_STARTED"},
        {"rule_name", "Voltage ceiling"}, {"event_class", "ALARM"}, {"occurred_at_utc", "2026-12-08T03:04:05.002Z"}}}}};
}

QString recordFile(const QTemporaryDir& root) {
  QDirIterator files(root.filePath(".vtsuite/testing/records"), {"run-abc-run-1.json"}, QDir::Files, QDirIterator::Subdirectories);
  return files.hasNext() ? files.next() : QString();
}

template<typename Action>
QString errorFrom(Action&& action) {
  try { action(); } catch (const vtsuite::RuntimeError& error) { return error.code; }
  return {};
}
}

class TestRecordsContract final : public QObject {
  Q_OBJECT
private slots:
  void landingPlotIsArchivedWithoutJudgement() {
    using namespace vtsuite;
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const QString secret(64,'x');
    EventStore events(root.path());
    int commands=0;
    auto tc=std::make_shared<TcService>(root.path(),events,secret,
      [&](const QByteArray&,const QString&,quint16,QString*) { ++commands; return -1; });
    auto tm=std::make_shared<TmService>(root.path());
    TestService service(tc,tm,events,secret);
    QFile protocol(root.filePath("landing.json"));
    QVERIFY(protocol.open(QIODevice::WriteOnly));
    protocol.write(R"({"schemaVersion":"2.0","protocolId":"landing","protocolName":"Landing","telemetry":[
      {"id":"H","name":"Height","dataType":"UInt8","streamPosition":0,"declaredLength":1},
      {"id":"F","name":"Phase","dataType":"UInt8","streamPosition":1,"declaredLength":1}]})");
    protocol.close();
    const QJsonObject source{{"id","tm-src"},{"modelId","model-one"},{"resourceKind","tm_protocol"},
        {"type","file"},{"absolutePath",protocol.fileName()}};
    auto call=[&](const QString& method,QJsonObject args) {
      args["modelId"]="model-one";
      args["scope"]=QJsonObject{{"modelId","model-one"},{"rootPath",root.path()},
        {"actor",QJsonObject{{"kind","ui"}}},{"sources",QJsonArray{source}}};
      return method.startsWith("tm.") ? tm->call(method,args) : service.call(method,args);
    };
    try {
      call("tm.protocol.open",{{"resourceId",ResourceScope::id("tm-src","")}});
      const QJsonObject report{{"plot","always"},{"plotLayout","separate"},{"stepIds",QJsonArray{"F"}}};
      QJsonArray variables;
      for (const auto& id:QStringList{"H","F"})
        variables.append(QJsonObject{{"criterion_id","c-"+id},{"content_type","PLOT_ONLY"},
          {"telemetry_id",id},{"value_source","ENGINEERING"}});
      const QJsonObject rule{{"rule_id","chart"},{"name","Landing"},{"enabled",true},{"report",report},
        {"judgement_interval",QJsonObject{{"requirement","PLOT_ONLY"},
          {"start",QJsonObject{{"type","IMMEDIATE"}}},{"end",QJsonObject{{"type","SESSION_END"}}}}},
        {"assertion",QJsonObject{{"logic","AND"},{"criteria",variables}}}};
      const QJsonObject profile{{"document_type","vtm.monitoring-profile"},{"schema_version","1.0"},
        {"profile_id","landing"},{"name","Landing"},{"version","1.0"},
        {"groups",QJsonArray{QJsonObject{{"group_id","g1"},{"name","Flight"},{"rules",QJsonArray{rule}}}}}};
      const QJsonObject group{{"id","landing"},{"name","Landing"}};
      const QJsonArray steps{QJsonObject{{"step_id","note"},{"step_kind","TEXT"},{"step_name","Observe"},
        {"step_group",group},{"sequence",1}}};
      const QJsonObject spec{{"specification_id","plot"},{"name","Landing"},{"steps",steps},
        {"monitoring_snapshot",QJsonObject{{"profile",profile},{"reportByRule",QJsonObject{{"chart",report}}}}}};
      auto draft=call("test.spec.saveDraft",{{"specification",spec}}).value("specification").toObject();
      QJsonObject args{{"specificationId","plot"},{"expectedRevision",draft.value("revision")}};
      draft=call("test.spec.submitReview",args).value("specification").toObject();
      args["expectedRevision"]=draft.value("revision");
      args["bindingMessage"]=call("test.publish.review",args).value("bindingMessage");
      args["operatorProof"]=QString::fromLatin1(QMessageAuthenticationCode::hash(
        args.value("bindingMessage").toString().toUtf8(),secret.toUtf8(),QCryptographicHash::Sha256).toHex());
      const auto pub=call("test.publish.approve",args).value("publication").toObject();
      QCOMPARE(pub.value("specification").toObject().value("steps").toArray().first().toObject().value("step_group").toObject(),group);
      const auto queued=call("test.queue.add",{{"specificationId","plot"},{"publicationRevision",1},
        {"sendCommands",false},{"endStrategy",QJsonObject{{"mode","MANUAL"}}}}).value("item").toObject();
      const auto id=call("test.judge.start",{{"queueItemId",queued.value("queueItemId")}}).value("run").toObject().value("runId");
      QVERIFY(!id.toString().isEmpty());
      const auto phase=[&](){return call("test.run.snapshot",{{"runId",id}}).value("run").toObject().value("activePhase").toString();};
      QTRY_COMPARE_WITH_TIMEOUT(phase(),QStringLiteral("POST_MONITOR"),3000);
      call("test.run.finishMonitoring",{{"runId",id}});
      QCOMPARE(commands,0);
      const auto record=call("test.record.get",{{"runId",id},{"section","monitorRules"}});
      QCOMPARE(record.value("reportByRule").toObject().value("chart").toObject(),report);
      const auto rules=record.value("monitorRules").toArray();
      QCOMPARE(rules.size(),1);
      QCOMPARE(rules.first().toObject().value("judgement_interval").toObject().value("requirement").toString(),QStringLiteral("PLOT_ONLY"));
      const auto archive=call("test.record.get",{{"runId",id},{"section","monitorEvents"}});
      QCOMPARE(archive.value("summary").toObject().value("status").toString(),QStringLiteral("PASS"));
      QStringList kinds;
      for (const auto& value:archive.value("monitorEvents").toArray()) {
        const auto event=value.toObject();
        if (event.value("rule_id")!="chart" && event.value("monitor_id")!="chart") continue;
        kinds.append(event.value("kind").toString());
        if (kinds.last()=="JUDGEMENT_CYCLE_ENDED") {
          const auto evidence=event.value("evidence").toObject();
          QCOMPARE(evidence.value("result").toString(),QStringLiteral("ENDED"));
          QCOMPARE(evidence.value("requirement").toString(),QStringLiteral("PLOT_ONLY"));
        }
      }
      QCOMPARE(kinds,(QStringList{"JUDGEMENT_CYCLE_STARTED","JUDGEMENT_CYCLE_ENDED"}));
    } catch (const RuntimeError& e) { QFAIL(qPrintable(e.code+" "+e.message)); }
  }
  void deleteOnlyUnusedOldPublicationsAndKeepEvidence() {
    try {
      using namespace vtsuite;
      QTemporaryDir root;
      QVERIFY(root.isValid());
      const QString secret(64, 'x');
      EventStore events(root.path());
      int sendAttempts = 0;
      auto tc = std::make_shared<TcService>(root.path(), events, secret,
        [&](const QByteArray&, const QString&, quint16, QString*) { ++sendAttempts; return -1; });
      auto tm = std::make_shared<TmService>(root.path());
      TestService service(tc, tm, events, secret);
      auto call = [&](const QString& method, QJsonObject args) {
        args["modelId"] = "model-one";
        args["scope"] = QJsonObject{{"modelId", "model-one"}, {"rootPath", root.path()},
          {"actor", QJsonObject{{"kind", "ui"}}}, {"sources", QJsonArray{}}};
        return service.call(method, args);
      };
      const QJsonObject ref{{"specificationId", "test-spec"}, {"publicationRevision", 1}};
      auto publish = [&](const QString& name, const QString& expected) {
        const QJsonObject step{{"step_kind", "TEXT"}, {"step_id", "s1"}, {"step_name", "Text step"}, {"sequence", 1}};
        const QJsonObject doc{{"specification_id", "test-spec"}, {"name", name}, {"steps", QJsonArray{step}}};
        auto draft = call("test.spec.saveDraft", {{"specification", doc}, {"expectedRevision", expected}}).value("specification").toObject();
        QJsonObject args{{"specificationId", "test-spec"}, {"expectedRevision", draft.value("revision")}};
        draft = call("test.spec.submitReview", args).value("specification").toObject();
        args["expectedRevision"] = draft.value("revision");
        args["bindingMessage"] = call("test.publish.review", args).value("bindingMessage");
        args["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(
          args.value("bindingMessage").toString().toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
        return call("test.publish.approve", args).value("publication").toObject();
      };
      const auto first = publish("First", {});
      const auto latest = publish("Second", first.value("specification").toObject().value("revision").toString());
      QCOMPARE(latest.value("publication_revision").toInt(), 2);
      auto request = ref;
      request["expectedSnapshotSha256"] = first.value("snapshot_sha256");
      const auto rejection = [&](QJsonObject args) -> QString {
        try { call("test.publish.delete", args); } catch (const RuntimeError& e) { return e.code; }
        return {};
      };
      QCOMPARE(rejection(ref), QStringLiteral("INVALID_ARGUMENT"));
      QCOMPARE(rejection({{"specificationId", "test-spec"}, {"publicationRevision", 1}, {"expectedSnapshotSha256", latest.value("snapshot_sha256")}}), QStringLiteral("VERSION_CONFLICT"));
      QCOMPARE(rejection({{"specificationId", "test-spec"}, {"publicationRevision", 2},
        {"expectedSnapshotSha256", latest.value("snapshot_sha256")}}), QStringLiteral("PUBLICATION_LATEST"));
      const QJsonObject payload{{"call_specification_id", "test-spec"}, {"target_publication_revision", 1}};
      const QJsonObject step{{"step_kind", "CALL"}, {"payload", payload}};
      const QJsonObject parent{{"specification_id", "caller"}, {"name", "Caller"}, {"steps", QJsonArray{step}}};
      const auto saved = call("test.spec.saveDraft", {{"specification", parent}}).value("specification").toObject();
      QCOMPARE(rejection(request), QStringLiteral("PUBLICATION_REFERENCED"));
      call("test.spec.delete", {{"specificationId", "caller"}, {"expectedRevision", saved.value("revision")}});
      call("test.queue.add", ref);
      QCOMPARE(rejection(request), QStringLiteral("PUBLICATION_QUEUED"));
      call("test.queue.clear", {});
      QLockFile queueLock(root.filePath(".vtsuite/testing/queue.json.lock"));
      QVERIFY(queueLock.tryLock(0));
      QCOMPARE(rejection(request), QStringLiteral("TEST_QUEUE_BUSY"));
      queueLock.unlock();
      const auto run = call("test.judge.start", ref).value("run").toObject();
      QCOMPARE(rejection(request), QStringLiteral("PUBLICATION_RUNNING"));
      call("test.judge.stop", {{"runId", run.value("runId")}});
      const QJsonObject read{{"runId", run.value("runId")}, {"includeStepPlans", true}};
      const auto original = call("test.record.get", read);
      QCOMPARE(original.value("steps").toArray().size(), 1);
      QVERIFY(call("test.publish.delete", request).value("deleted").toBool());
      QVERIFY(!QFile::exists(root.filePath(".vtsuite/testing/publications/test-spec/rev-1.json")));
      QCOMPARE(rejection(request), QStringLiteral("PUBLICATION_NOT_FOUND"));
      QCOMPARE(call("test.record.get", read), original);
      auto restore = ref;
      restore["runId"] = run.value("runId");
      const auto draft = call("test.record.draft", restore).value("draft").toObject();
      QCOMPARE(draft.value("name").toString(), QStringLiteral("First"));
      QCOMPARE(draft.value("review_status").toString(), QStringLiteral("DRAFT"));
      const auto rows = call("test.publish.list", {{"specificationId", "test-spec"}}).value("publications").toArray();
      QCOMPARE(rows.size(), 1);
      QCOMPARE(rows.first().toObject().value("snapshot_sha256"), latest.value("snapshot_sha256"));
      const auto third = publish("Third", latest.value("specification").toObject().value("revision").toString());
      QCOMPARE(third.value("publication_revision").toInt(), 3);
      QCOMPARE(sendAttempts, 0);
    } catch (const vtsuite::RuntimeError& e) { QFAIL(qPrintable(e.code + ": " + e.message)); }
  }
  void archiveMeasuredTelemetry() {
    using namespace vtsuite;
    QTemporaryDir directory;
    QVERIFY(directory.isValid());
    QFile tmFile(directory.filePath("tm.json"));
    QVERIFY(tmFile.open(QIODevice::WriteOnly));
    const QJsonObject tmProtocol{
      {"schemaVersion", "2.0"}, {"protocolId", "test-tm"}, {"protocolName", "Test TM"},
      {"telemetry", QJsonArray{QJsonObject{{"id", "A"}, {"name", "A"}, {"dataType", "UInt8"}, {"streamPosition", 0}, {"declaredLength", 1}}}}
    };
    const auto tmBytes = QJsonDocument(tmProtocol).toJson();
    QCOMPARE(tmFile.write(tmBytes), tmBytes.size());
    tmFile.close();
    const QJsonObject tmSource{{"id", "tm-src"}, {"modelId", "test-model"}, {"resourceKind", "tm_protocol"},
      {"type", "file"}, {"absolutePath", directory.filePath("tm.json")}};
    const QJsonObject scope{{"modelId", "test-model"}, {"rootPath", directory.path()},
        {"actor", QJsonObject{{"kind", "ui"}}}, {"sources", QJsonArray{tmSource}}};
    const QJsonObject args{{"modelId", "test-model"}, {"scope", scope}};
    const ResourceScope resources(args);
    const auto secret = QString(64, 'x');
    EventStore events(directory.path());
    TcService tc(directory.path(), events, secret, [](const QByteArray&, const QString&, quint16, QString*) { return -1; });
    TmService tm(directory.path());
    const TestRecords records;
    const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"op", "equal"}, {"value", 42}};
    const QJsonObject expectation{{"atoms", QJsonArray{atom}}, {"timeout_ms", 3000}, {"stable_for_ms", 200}, {"max_age_ms", 60000}};
    const QJsonObject step{{"step_id", "check"}, {"step_kind", "VERDICT"}, {"step_name", "Check"}, {"expectation", expectation}};
    const auto rule = [](const QString& id, int threshold) {
      const QJsonObject condition{{"criterion_id", "c-" + id}, {"telemetry_id", "A"}, {"op", "less_equal"},
                                   {"value", threshold}, {"value_source", "ENGINEERING"}};
      return QJsonObject{{"rule_id", id}, {"name", id}, {"enabled", true}, {"severity", "CRITICAL"},
        {"alarm_action", "ALARM"}, {"alarm_direction", "WHEN_FALSE"},
        {"judgement_interval", QJsonObject{{"requirement", "HOLD"}, {"start", QJsonObject{{"type", "IMMEDIATE"}}},
          {"end", QJsonObject{{"type", "SESSION_END"}}}}},
        {"assertion", QJsonObject{{"logic", "AND"}, {"criteria", QJsonArray{condition}}}}};
    };
    const QJsonObject group{{"group_id", "g"}, {"name", "Power"}, {"rules", QJsonArray{rule("quiet", 50), rule("alarm", 10)}}};
    const QJsonObject profile{{"document_type", "vtm.monitoring-profile"}, {"schema_version", "1.0"},
      {"profile_id", "test-profile"}, {"name", "Monitor"}, {"version", "1.0"}, {"groups", QJsonArray{group}}};
    const QJsonObject publication{{"specification_id", "test-spec"}, {"publication_revision", 1}, {"snapshot_sha256", "test-fixture-fixture"},
      {"monitoring_snapshot", QJsonObject{{"profile", profile}}},
      {"frozen_steps", QJsonArray{}}, {"specification", QJsonObject{{"name", "Runner fixture"}, {"steps", QJsonArray{step}}}}};
    QJsonObject summary;
    TestingRunner runner(tc, tm, events, secret,
      [&](const ResourceScope&, const QJsonObject&) { return publication; },
      [&](const ResourceScope& model, const QJsonObject& run, const QJsonObject& version) {
        return summary = records.archive(model, run, version);
      });
    auto sample = args;
    sample["resourceId"] = ResourceScope::id("tm-src", "");
    tm.call("tm.protocol.open", sample);
    sample["hex"] = "2A";
    sample["apply"] = true;
    tm.call("tm.decode", sample);
    auto request = args;
    request["specificationId"] = "test-spec";
    request["publicationRevision"] = 1;
    runner.call("test.judge.start", request, resources);
    tm.call("tm.decode", sample);
    QTRY_VERIFY_WITH_TIMEOUT(!summary.isEmpty(), 4000);
    const auto record = records.call("test.record.get", {{"runId", summary.value("runId")}}, resources);
    const auto judgement = record.value("steps").toArray().first().toObject().value("judgement").toObject();
    QCOMPARE(judgement.value("verdict").toString(), "PASS");
    const auto value = judgement.value("extrema").toArray().first().toObject();
    QCOMPARE(value.value("last").toInt(), 42);
    QVERIFY(value.value("lastNs").toVariant().toLongLong() > 0);
    QCOMPARE(record.value("monitorRuleTotal").toInt(), 2);
    const auto page = records.call("test.record.get", {{"runId", summary.value("runId")}, {"section", "monitorEvents"}}, resources);
    QStringList alarms, ended;
    for (const auto& entry : page.value("monitorEvents").toArray()) {
      const auto event = entry.toObject();
      if (event.value("kind") == "ALARM_STARTED") alarms.append(event.value("rule_id").toString());
      if (event.value("kind") != "JUDGEMENT_CYCLE_ENDED") continue;
      ended.append(event.value("rule_id").toString());
      const auto criteria = event.value("evidence").toObject().value("criteria").toArray();
      QCOMPARE(criteria.size(), 1);
      QCOMPARE(criteria.first().toObject().value("actual_value").toInt(), 42);
    }
    QCOMPARE(alarms, QStringList{"alarm"});
    ended.sort();
    QCOMPARE(ended, (QStringList{"alarm", "quiet"}));
  }
  void archivedMonitorRulesWithAndWithoutAlarm() {
    for (const auto alarm : {false, true}) {
      QTemporaryDir root;
      QVERIFY(root.isValid());
      const auto scope = scopeFor(root);
      const vtsuite::TestRecords records;
      auto run = exampleRun(), publication = examplePublication();
      const QJsonObject assertion{{"criteria", QJsonArray{QJsonObject{{"telemetry_id", "BusVoltage"}}}}};
      const QJsonArray rules{QJsonObject{{"rule_id", "a"}, {"name", "Ceiling"}, {"assertion", assertion}},
                             QJsonObject{{"rule_id", "b"}, {"name", "Backup"}, {"enabled", false}}};
      const QJsonObject group{{"name", "Voltage"}, {"rules", rules}};
      const QJsonObject profile{{"name", "Power"}, {"groups", QJsonArray{group}}};
      publication["monitoring_snapshot"] = QJsonObject{{"profile", profile}};
      auto specification = publication.value("specification").toObject();
      specification["monitoring_snapshot"] = QJsonObject{
          {"reportByRule", QJsonObject{{"a", QJsonObject{{"plot", "always"}}}}},
          {"sourceByRule", QJsonObject{{"a", QJsonObject{{"profileName", "Original"}}}}}};
      publication["specification"] = specification;
      QJsonArray events;
      if (alarm) events.append(QJsonObject{{"kind", "ALARM_STARTED"}, {"rule_id", "a"}});
      run["monitorEvents"] = events;
      run["abnormalities"] = QJsonArray{};
      run["status"] = alarm ? "FAIL" : "PASS";
      records.archive(scope, run, publication);
      QJsonObject query{{"runId", run.value("runId")}, {"limit", 1}};
      const auto first = records.call("test.record.get", query, scope);
      QCOMPARE(first.value("monitorRuleTotal").toInt(), 2);
      QCOMPARE(first.value("monitorEventTotal").toInt(), alarm ? 1 : 0);
      QCOMPARE(first.value("reportByRule").toObject().value("a").toObject().value("plot").toString(), "always");
      query["section"] = "monitorRules";
      const auto page = records.call("test.record.get", query, scope);
      QCOMPARE(page.value("evidenceSha256"), first.value("evidenceSha256"));
      QCOMPARE(page.value("nextOffset").toInt(), 1);
      const auto rule = page.value("monitorRules").toArray().first().toObject();
      QCOMPARE(rule.value("assertion").toObject(), assertion);
      QCOMPARE(rule.value("sourceName").toString(), "Original");
      QCOMPARE(rule.value("groupName").toString(), "Voltage");
      query["offset"] = 1;
      const auto last = records.call("test.record.get", query, scope);
      QVERIFY(last.value("nextOffset").isNull());
      QCOMPARE(last.value("monitorRules").toArray().first().toObject().value("rule_id").toString(), "b");
    }
  }
  void pendingArchiveRecoversOnceAfterRestart() {
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const auto scope = scopeFor(root);
    const auto run = exampleRun(), publication = examplePublication();
    QString digest;
    {
      const vtsuite::TestRecords records;
      auto seed = run;
      seed["runId"] = "seed";
      records.archive(scope, seed, publication);
      QDirIterator files(root.filePath(".vtsuite/testing/records"), {"run-seed.json"}, QDir::Files, QDirIterator::Subdirectories);
      QVERIFY(files.hasNext());
      QLockFile writer(QFileInfo(files.next()).dir().filePath(".write.lock"));
      QVERIFY(writer.tryLock(0));
      const auto pending = records.archive(scope, run, publication);
      QVERIFY(pending.value("archivePending").toBool());
      digest = pending.value("evidenceSha256").toString();
      QVERIFY(!digest.isEmpty());
      QCOMPARE(records.archive(scope, run, publication), pending);
      auto tampered = run;
      tampered["status"] = "PASS";
      QCOMPARE(errorFrom([&] { records.archive(scope, tampered, publication); }), "TEST_RECORD_EXISTS");
      QVERIFY(recordFile(root).isEmpty());
    }
    const vtsuite::TestRecords restarted;
    QCOMPARE(restarted.call("test.record.list", {}, scope).value("total").toInt(), 2);
    QVERIFY(!recordFile(root).isEmpty());
    QVERIFY(vtsuite::TestRecords::retryArchive(scope, "abc-run-1", digest));
    QCOMPARE(restarted.call("test.record.list", {}, scope).value("total").toInt(), 2);
    const auto record = restarted.call("test.record.get", {{"runId", "abc-run-1"}}, scope);
    QCOMPARE(record.value("evidenceSha256").toString(), digest);
  }

  void malformedPendingDoesNotBlockOtherRuns() {
    using namespace vtsuite;
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const auto scope = scopeFor(root);
    const TestRecords records;
    records.archive(scope, exampleRun(), examplePublication());
    const auto good = recordFile(root);
    QVERIFY(!good.isEmpty());
    const auto dir = QFileInfo(good).dir();
    QFile bad(dir.filePath("pending-bad.json"));
    QVERIFY(bad.open(QIODevice::NewOnly | QIODevice::WriteOnly));
    QCOMPARE(bad.write("{"), 1);
    bad.close();
    auto later = exampleRun();
    later["runId"] = "zvalid";
    const auto staged = dir.filePath("pending-zvalid.json");
    {
      QLockFile writer(dir.filePath(".write.lock"));
      QVERIFY(writer.tryLock(0));
      QVERIFY(records.archive(scope, later, examplePublication()).value("archivePending").toBool());
    }
    QLockFile claim(staged + ".lock");
    QVERIFY(claim.tryLock(0));
    const auto first = records.call("test.record.list", {}, scope);
    QCOMPARE(first.value("total").toInt(), 1);
    const auto warning = first.value("pendingWarning").toObject();
    QCOMPARE(warning.value("count").toInt(), 1);
    const auto sample = warning.value("files").toArray().first().toObject();
    QCOMPARE(sample.value("fileName").toString(), "pending-bad.json");
    QCOMPARE(sample.value("code").toString(), "TEST_RECORD_CORRUPT");
    QVERIFY(QFileInfo::exists(staged));
    const QJsonObject batch{{"runIds", QJsonArray{"abc-run-1", "zvalid"}}};
    QCOMPARE(errorFrom([&] { records.call("test.record.delete", batch, scope); }), "TEST_RECORD_BUSY");
    QVERIFY(QFileInfo::exists(good));
    claim.unlock();
    {
      RequestGuard cancelled(std::make_shared<std::atomic_bool>(true), 0);
      QCOMPARE(errorFrom([&] { records.call("test.record.list", {}, scope); }), "REQUEST_CANCELLED");
    }
    QVERIFY(QFileInfo::exists(staged));
    const TestRecords restarted;
    for (int i = 0; i < 2; ++i) {
      const auto page = restarted.call("test.record.list", {{"limit", 1}}, scope);
      QCOMPARE(page.value("total").toInt(), 2);
      QCOMPARE(page.value("nextOffset").toInt(), 1);
      QCOMPARE(page.value("pendingWarning").toObject(), warning);
      QVERIFY(!QFileInfo::exists(staged));
      QCOMPARE(restarted.call("test.record.get", {{"runId", "abc-run-1"}}, scope).value("status").toString(), "OK");
    }
    for (const auto& op : {"test.record.get", "test.record.delete"})
      QCOMPARE(errorFrom([&] { restarted.call(op, {{"runId", "bad"}}, scope); }), "TEST_RECORD_CORRUPT");
    QCOMPARE(restarted.call("test.record.delete", batch, scope).value("deleted").toArray(), batch.value("runIds").toArray());
    QCOMPARE(restarted.call("test.record.list", {}, scope).value("total").toInt(), 0);
    QCOMPARE(readBounded(bad.fileName(), 1024), QByteArray("{"));
    QVERIFY(bad.rename(dir.filePath("pending-bad.json.kept")));
    QVERIFY(!restarted.call("test.record.list", {}, scope).contains("pendingWarning"));
  }

  void targetedDeleteLeavesUnrelatedPendingUntouchedAndFinalErrorsPropagate() {
    using namespace vtsuite;
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const auto scope = scopeFor(root);
    const TestRecords records;
    records.archive(scope, exampleRun(), examplePublication());
    const auto good = recordFile(root);
    QVERIFY(!good.isEmpty());
    const auto dir = QFileInfo(good).dir();
    const auto pending = dir.filePath("pending-abc-run-1.json");
    QVERIFY(QFile::copy(good, pending));
    auto other = exampleRun();
    other["runId"] = "other";
    records.archive(scope, other, examplePublication());
    const QJsonObject target{{"runId", "other"}};
    QCOMPARE(errorFrom([&] { records.call("test.record.delete", target, scopeFor(root, "model-one", "agent")); }),
             "OPERATOR_REQUIRED");
    QCOMPARE(records.call("test.record.delete", target, scope).value("deleted").toArray(), QJsonArray{"other"});
    QVERIFY(QFileInfo::exists(pending));
    QFile broken(good);
    QVERIFY(broken.open(QIODevice::Truncate | QIODevice::WriteOnly));
    QCOMPARE(broken.write("{"), 1);
    broken.close();
    // Publishing a valid pending file must not hide damage in the existing final record.
    QCOMPARE(errorFrom([&] { records.call("test.record.list", {}, scope); }), "TEST_RECORD_CORRUPT");
    QVERIFY(QFileInfo::exists(pending));
    QCOMPARE(readBounded(good, 1024), QByteArray("{"));
  }

  void archivesOneImmutableRunAndSeparatesModels() {
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const auto scope = scopeFor(root);
    const vtsuite::TestRecords records;
    const auto run = exampleRun(), publication = examplePublication();
    const auto summary = records.archive(scope, run, publication);
    QCOMPARE(summary.value("runId").toString(), "abc-run-1");
    QCOMPARE(summary.value("publicationRevision").toInt(), 2);
    QCOMPARE(summary.value("name").toString(), "Engineering check");
    QCOMPARE(records.archive(scope, run, publication), summary);
    const auto path = recordFile(root);
    QVERIFY(!path.isEmpty());
    const auto bytes = vtsuite::readBounded(path, 1024 * 1024);
    auto tampered = run;
    tampered["status"] = "PASS";
    QCOMPARE(errorFrom([&] { records.archive(scope, tampered, publication); }), "TEST_RECORD_EXISTS");
    QCOMPARE(vtsuite::readBounded(path, 1024 * 1024), bytes);
    const auto listing = records.call("test.record.list", {}, scope);
    QCOMPARE(listing.value("status").toString(), "OK");
    QCOMPARE(listing.value("total").toInt(), 1);
    QCOMPARE(records.call("test.record.list", {}, scopeFor(root, "other-model")).value("total").toInt(), 0);
    QCOMPARE(errorFrom([&] { records.call("test.record.get", {{"runId", "../abc-run-1"}}, scope); }), "INVALID_ARGUMENT");

    QJsonObject get{{"runId", "abc-run-1"}, {"limit", 1}};
    const auto first = records.call("test.record.get", get, scope);
    QCOMPARE(first.value("status").toString(), "OK");
    QCOMPARE(first.value("steps").toArray().at(0).toObject().value("stepId").toString(), "step-1");
    QCOMPARE(first.value("nextOffset").toInt(), 1);
    get["offset"] = first.value("nextOffset");
    const auto last = records.call("test.record.get", get, scope);
    QCOMPARE(last.value("steps").toArray().at(0).toObject().value("stepId").toString(), "step-2");
    QVERIFY(last.value("nextOffset").isNull());

    auto edited = QJsonDocument::fromJson(bytes).object();
    edited["run"] = tampered;
    QFile file(path);
    QVERIFY(file.open(QIODevice::WriteOnly | QIODevice::Truncate));
    const auto altered = QJsonDocument(edited).toJson();
    QCOMPARE(file.write(altered), altered.size());
    file.close();
    QCOMPARE(errorFrom([&] { records.call("test.record.get", get, scope); }), "TEST_RECORD_CORRUPT");
  }

  void draftFromArchiveIsBoundToRunAndVersion() {
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const auto scope = scopeFor(root);
    const vtsuite::TestRecords records;
    auto publication = examplePublication();
    publication["source_specification"] = QJsonObject{{"specification_id", "spec-1"}, {"name", "source"}, {"model_id", "model-one"},
      {"revision", "stale"}, {"review_status", "APPROVED"}, {"steps", QJsonArray{}}};
    records.archive(scope, exampleRun(), publication);
    QJsonObject query{{"runId", "abc-run-1"}, {"specificationId", "spec-1"}, {"publicationRevision", 2}};
    const auto recovered = records.call("test.record.draft", query, scope);
    const auto draft = recovered.value("draft").toObject();
    QCOMPARE(draft.value("name").toString(), "source");
    QCOMPARE(draft.value("review_status").toString(), "DRAFT");
    QVERIFY(!draft.contains("revision"));
    QVERIFY(!recovered.contains("publication") && !recovered.contains("frozen_steps"));
    QVERIFY(!records.call("test.record.get", query, scope).contains("draft"));
    QCOMPARE(errorFrom([&] { records.call("test.record.draft", query, scopeFor(root, "model-one", "agent")); }), "OPERATOR_REQUIRED");
    query["publicationRevision"] = 1;
    QCOMPARE(errorFrom([&] { records.call("test.record.draft", query, scope); }), "TEST_RECORD_MISMATCH");
    query["runId"] = "../abc-run-1";
    QCOMPARE(errorFrom([&] { records.call("test.record.draft", query, scope); }), "INVALID_ARGUMENT");
  }

  void appendsDispositionWithoutChangingEvidence() {
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const vtsuite::TestRecords records;
    const auto scope = scopeFor(root);
    records.archive(scope, exampleRun(), examplePublication());
    const auto path = recordFile(root);
    const auto original = vtsuite::readBounded(path, 1024 * 1024);
    const QJsonObject input{{"runId", "abc-run-1"}, {"abnormalIds", QJsonArray{"a1"}}, {"reason", " checked after test "}};
    QCOMPARE(errorFrom([&] { records.acknowledge(scopeFor(root, "model-one", "agent"), input); }), "OPERATOR_REQUIRED");
    const auto added = records.call("test.record.ackAbnormal", input, scope);
    QCOMPARE(added.value("status").toString(), "OK");
    QCOMPARE(added.value("reason").toString(), "checked after test");
    QCOMPARE(added.value("operator").toObject().value("displayName").toString(), "Operator One");
    QCOMPARE(errorFrom([&] { records.acknowledge(scope, input); }), "TEST_ABNORMAL_ALREADY_ACKNOWLEDGED");
    auto old = input;
    old["abnormalIds"] = QJsonArray{"a2"};
    QCOMPARE(errorFrom([&] { records.acknowledge(scope, old); }), "TEST_ABNORMAL_ALREADY_ACKNOWLEDGED");
    QCOMPARE(vtsuite::readBounded(path, 1024 * 1024), original);

    const auto result = records.call("test.record.get", {{"runId", "abc-run-1"}, {"section", "acknowledgements"}}, scope);
    QCOMPARE(result.value("acknowledgements").toArray().size(), 2);
    QCOMPARE(result.value("run").toObject().value("status").toString(), "FAIL");
    const auto abnormal = result.value("abnormalities").toArray().at(0).toObject();
    QCOMPARE(abnormal.value("message").toString(), "unavailable");
    const auto visible = abnormal.value("acknowledgements").toArray().at(0).toObject();
    QCOMPARE(visible.value("actor").toString(), "Operator One");
    QVERIFY(!visible.value("timestampUtc").toString().isEmpty());
    const auto existing = result.value("abnormalities").toArray().at(1).toObject().value("acknowledgements").toArray();
    QCOMPARE(existing.at(0).toObject().value("actor").toString(), "Operator Two");
  }

  void exportsThreeFormatsFromPrivateRuntime() {
    const QDir application(QCoreApplication::applicationDirPath());
    if (!QFileInfo::exists(application.filePath("python/python.exe")) ||
        !QFileInfo::exists(application.filePath("tools/testing/document_renderer.py")))
      QSKIP("The offline document runtime is not installed next to this test binary.");
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const auto scope = scopeFor(root);
    const vtsuite::TestRecords records;
    records.archive(scope, exampleRun(), examplePublication());
    for (const auto& [suffix, magic] : {std::pair{QString("Csv"), QByteArray("\xef\xbb\xbf")},
                                       std::pair{QString("Xlsx"), QByteArray("PK\003\004")},
                                       std::pair{QString("Docx"), QByteArray("PK\003\004")}}) {
      QJsonObject artifact;
      try { artifact = records.call("test.record.export" + suffix, {{"runId", "abc-run-1"}}, scope); }
      catch (const vtsuite::RuntimeError& error) { QFAIL(qPrintable(suffix + ": " + error.code + " " + error.message)); }
      QCOMPARE(artifact.value("status").toString(), "OK");
      const auto bytes = vtsuite::readBounded(artifact.value("path").toString(), 10 * 1024 * 1024);
      QVERIFY(bytes.startsWith(magic));
      QCOMPARE(artifact.value("bytes").toInteger(), bytes.size());
      QCOMPARE(artifact.value("sha256").toString(), vtsuite::fileVersion(artifact.value("path").toString()));
      const QJsonObject input{{"downloadId", artifact.value("downloadId")}, {"limit", 8}};
      const auto chunk = records.call("test.record.exportChunk", input, scope);
      QCOMPARE(chunk.value("status").toString(), "OK");
      QCOMPARE(QByteArray::fromBase64(chunk.value("base64").toString().toLatin1()), bytes.left(8));
      QCOMPARE(chunk.value("nextOffset").toInt(), 8);
      QCOMPARE(errorFrom([&] { records.call("test.record.exportChunk", input, scopeFor(root, "other-model")); }),
               "TEST_EXPORT_NOT_FOUND");
      if (suffix == "Csv") {
        QVERIFY(bytes.contains("'=2+2"));
        QVERIFY(bytes.contains("18446744073709551615"));
        QVERIFY(bytes.contains("monitor-event-1,Voltage ceiling,ALARM_STARTED,ALARM,2026-12-08T03:04:05.002Z"));
        QVERIFY(bytes.contains("Voltage did not stabilize"));
      }
    }
  }
};

QTEST_GUILESS_MAIN(TestRecordsContract)
#include "test_test_records.moc"
