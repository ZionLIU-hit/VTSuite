#include "EventStore.h"
#include "RequestGuard.h"
#include "RpcServer.h"
#include "RpcTestConnection.h"
#include <QLocalSocket>
#include <QSemaphore>
#include "TestService.h"
#include "tm/history/HistoryCacheCoordinator.h"
#include <QScopeGuard>
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include "testing/TestRecords.h"
#include "testing/TestSpecifications.h"
#include "testing/TestingRunner.h"
#include "testing/TelemetryHealth.h"

#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QHostAddress>
#include <QJsonDocument>
#include <QMessageAuthenticationCode>
#include <QTemporaryDir>
#include <QTest>
#include <QTimer>
#include <QUdpSocket>

using namespace vtsuite;

namespace {
QJsonObject equalsOneGroup() {
  const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"value_source", "ENGINEERING"},
    {"op", "equal"}, {"value", 1}};
  return {{"atoms", QJsonArray{atom}}};
}

QJsonObject monitoringRule(const QString& id, bool enabled = true, const QString& requirement = "HOLD",
                           const QString& action = "ALARM") {
  return {{"rule_id", id}, {"name", id}, {"enabled", enabled}, {"severity", "CRITICAL"},
    {"alarm_action", action}, {"alarm_direction", "WHEN_FALSE"},
    {"judgement_interval", QJsonObject{{"requirement", requirement},
      {"start", QJsonObject{{"type", "IMMEDIATE"}, {"logic", "AND"}, {"criteria", QJsonArray{}}}},
      {"end", QJsonObject{{"type", "SESSION_END"}, {"logic", "AND"}, {"criteria", QJsonArray{}}}}}},
    {"assertion", QJsonObject{{"logic", "AND"}, {"criteria", QJsonArray{QJsonObject{
      {"criterion_id", "c-" + id}, {"telemetry_id", "A"}, {"op", "less_equal"}, {"value", 10},
      {"value_source", "ENGINEERING"}}}}}}};
}

QJsonObject monitoringProfile(const QJsonArray& rules) {
  return {{"document_type", "vtm.monitoring-profile"}, {"schema_version", "1.0"},
    {"profile_id", "test-profile"}, {"name", "Reusable monitor rules"}, {"version", "1.0"},
    {"groups", QJsonArray{QJsonObject{{"group_id", "g1"}, {"name", "Test rules"}, {"rules", rules}}}}};
}

struct Fixture {
  explicit Fixture(bool allowTc = true, bool allowTm = true) : tcEnabled(allowTc), tmEnabled(allowTm) {}
  const bool tcEnabled, tmEnabled;
  QTemporaryDir directory;
  QString secret = QString(64, 'x');
  int sentCount = 0;
  std::function<void(int)> onWrite;
  QByteArray lastWrite;
  QJsonArray archives;
  QString failArchiveId;
  QJsonObject failedEvidence;
  QEventLoop archiveLoop;
  QJsonObject scope, publication;
  EventStore events{directory.path()};
  TcService tc{directory.path(), events, secret,
    [this](const QByteArray& bytes, const QString&, quint16, QString*) {
      ++sentCount;
      if (onWrite) onWrite(sentCount);
      lastWrite = bytes;
      return bytes.size();
    }, tcEnabled};
  TmService tm{directory.path(), {}, tmEnabled};
  TestingRunner runner{tc, tm, events, secret,
    [this](const ResourceScope& scope, const QJsonObject& params) {
      require(scope.modelId == "test-model" && params.value("specificationId") == "test-spec" && params.value("publicationRevision") == 1,
        "PUBLICATION_NOT_FOUND", "Unknown test publication");
      return publication;
    }, [this](const ResourceScope&, const QJsonObject& run, const QJsonObject&) {
      if (!failArchiveId.isEmpty() && run.value("runId") == failArchiveId) {
        failedEvidence = run;
        throw RuntimeError("TEST_RECORD_WRITE_FAILED", "synthetic disk failure");
      }
      archives.append(run);
      if (archiveLoop.isRunning()) archiveLoop.quit();
      return QJsonObject{};
    }};

  bool setup(bool manual = true, bool split = false) {
    if (!directory.isValid()) return false;
    const auto path = directory.filePath("payload.bin");
    QFile binary(path);
    const auto payload = split ? QByteArray(2004, 'x') : QByteArray::fromHex("010203");
    if (!binary.open(QIODevice::WriteOnly) || binary.write(payload) != payload.size()) return false;
    binary.close();
    QFile tmFile(directory.filePath("tm.json"));
    if (!tmFile.open(QIODevice::WriteOnly)) return false;
    const QJsonObject tmProtocol{
      {"schemaVersion", "2.0"}, {"protocolId", "test-tm"}, {"protocolName", "Test TM"},
      {"telemetry", QJsonArray{QJsonObject{{"id", "A"}, {"name", "A"}, {"dataType", "UInt8"}, {"streamPosition", 0}, {"declaredLength", 1}}}}
    };
    const auto tmBytes = QJsonDocument(tmProtocol).toJson();
    if (tmFile.write(tmBytes) != tmBytes.size()) return false;
    tmFile.close();
    const QJsonObject source{{"id", "bin"}, {"modelId", "test-model"}, {"resourceKind", "command_library"},
      {"type", "file"}, {"absolutePath", path}};
    const QJsonObject tmSource{{"id", "tm-src"}, {"modelId", "test-model"}, {"resourceKind", "tm_protocol"},
      {"type", "file"}, {"absolutePath", directory.filePath("tm.json")}};
    scope = {{"modelId", "test-model"}, {"rootPath", directory.path()}, {"actor", QJsonObject{{"kind", "ui"}}},
      {"sources", QJsonArray{source, tmSource}}};
    // Explicit legacy profile. No implicit loopback endpoints exist on a new model.
    const QJsonObject endpoint{{"host", "127.0.0.1"}, {"port", 50006}, {"enabled", true},
      {"mode", "simulation"}, {"wrapStandard", false}};
    auto other = endpoint;
    other["port"] = 50007;
    QJsonObject profile{{"schemaVersion", 1}, {"revision", "test-legacy"},
      {"standard", endpoint}, {"dynamics", other}};
    const auto routeId = QStringLiteral("35fd4d03-0de9-4be6-85a0-d63f03baedaa");
    if (split) {
      auto route = endpoint;
      route["interfaceId"] = routeId;
      route["interfaceName"] = "Offline split";
      route["targetType"] = "standard";
      route["wrapStandard"] = true;
      route["standardEnvelope"] = "sunwise_control";
      route["controlNode"] = "VXWORK";
      route["controlDefaults"] = QJsonObject{{"function_id", 1}, {"interface_id", 2}, {"unit_id", 3}, {"split_994", true}};
      profile["routes"] = QJsonArray{route};
    }
    scope["interfaceConfigurations"] = profile;
    if (!QDir().mkpath(directory.filePath(".vtsuite"))) return false;
    QFile settings(directory.filePath(".vtsuite/communications.json"));
    const auto settingsBytes = QJsonDocument(profile).toJson();
    if (!settings.open(QIODevice::WriteOnly) || settings.write(settingsBytes) != settingsBytes.size()) return false;
    settings.close();
    const auto resourceId = ResourceScope::id("bin", "");
    auto params = arguments({{"resourceId", resourceId}, {"metadata", QJsonObject{{"targetType", "standard"}, {"payloadSemantics", "command_payload"}}}});
    tc.call("tc.bin.metadata.update", params);
    if (split) params["interfaceId"] = routeId;
    auto command = tc.previewForTesting(params);
    command["physical_step_id"] = "dispatch#cmd-0";
    const QJsonObject send{{"step_id", "dispatch"}, {"step_kind", "COMMAND"}, {"step_name", "Send"},
      {"require_manual_confirm", manual}, {"establishes_anchor", "T0"}};
    const QJsonObject tail{{"step_id", "tail"}, {"step_kind", "TEXT"}, {"step_name", "After T0"},
      {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "ANCHOR_T0"}, {"delay_ms", 1}}}};
    QJsonArray commands{command};
    if (split) {
      command["physical_step_id"] = "dispatch#cmd-1";
      commands.append(command);
    }
    const QJsonObject frozen{{"step_id", "dispatch"}, {"compiled_commands", commands}};
    publication = {{"specification_id", "test-spec"}, {"publication_revision", 1}, {"snapshot_sha256", "test-fixture-fixture"},
      {"frozen_steps", QJsonArray{frozen}}, {"specification", QJsonObject{{"name", "Runner fixture"}, {"steps", QJsonArray{send, tail}}}}};
    return true;
  }
  QJsonObject arguments(QJsonObject params = {}) const {
    params["modelId"] = "test-model";
    params["scope"] = scope;
    return params;
  }
  QJsonObject call(const QString& method, QJsonObject params = {}) {
    params = arguments(params);
    return runner.call(method, params, ResourceScope(params));
  }
  QJsonObject signedArgs(QJsonObject params) const {
    const auto body = params.value("bindingMessage").toString().toUtf8();
    params["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(body, secret.toUtf8(), QCryptographicHash::Sha256).toHex());
    return params;
  }
  QJsonObject pubArgs(QJsonObject params = {}) const {
    params["specificationId"] = "test-spec";
    params["publicationRevision"] = 1;
    return params;
  }
  QJsonObject state(const QString& runId) {
    return call("test.run.snapshot", {{"runId", runId}}).value("run").toObject();
  }
  void setOfflineStep(const QJsonObject& step) {
    tm.call("tm.protocol.open", arguments({{"resourceId", ResourceScope::id("tm-src", "")}}));
    publication["specification"] = QJsonObject{{"name", "Timing"}, {"steps", QJsonArray{step}}};
    publication["frozen_steps"] = QJsonArray{};
  }
  int sample(const QString& hex) {
    return tm.call("tm.decode", arguments({{"resourceId", ResourceScope::id("tm-src", "")},
      {"apply", true}, {"hex", hex}})).value("decoded").toInt();
  }
  // The timing fixture has no interfaces, telemetry sources or frozen commands.
  QString startTextDelays(int delayMs, int count = 1) {
    scope = {{"modelId", "test-model"}, {"rootPath", directory.path()}, {"sources", QJsonArray{}},
      {"actor", QJsonObject{{"kind", "ui"}}}};
    QJsonArray steps;
    for (int i = 0; i < count; ++i) {
      steps.append(QJsonObject{{"step_id", QStringLiteral("delay-%1").arg(i)}, {"step_kind", "TEXT"},
        {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "PREVIOUS_STEP"}, {"delay_ms", delayMs}}}});
    }
    publication = {{"specification_id", "test-spec"}, {"publication_revision", 1}, {"snapshot_sha256", "timing-fixture"},
      {"frozen_steps", QJsonArray{}}, {"specification", QJsonObject{{"name", "Timing"}, {"steps", steps}}}};
    const auto grant = call("test.execute.reviewGrant", pubArgs());
    const auto args = signedArgs({{"grantId", grant.value("grantId")}, {"bindingMessage", grant.value("bindingMessage")}});
    return call("test.execute.start", args).value("run").toObject().value("runId").toString();
  }
  QJsonObject awaitArchive() {
    // Allow Qt to service precise timers directly, without the sleeps in QTRY_*.
    QTimer watchdog;
    watchdog.setSingleShot(true);
    QObject::connect(&watchdog, &QTimer::timeout, &archiveLoop, &QEventLoop::quit);
    watchdog.start(5000);
    if (archives.isEmpty()) archiveLoop.exec();
    return archives.isEmpty() ? QJsonObject{} : archives.first().toObject();
  }
  QString failure(const QString& method, const QJsonObject& params) {
    try { call(method, params); } catch (const RuntimeError& error) { return error.code; }
    return {};
  }
};
}

class TestingRunnerTest final : public QObject {
  Q_OBJECT
private slots:
  void communicationOffKeepsOfflineWork() {
    Fixture f(false, false);
    QVERIFY(f.setup(false)); // opens BIN metadata and prepares a frozen preview
    auto errorOf = [](auto operation) -> QString {
      try { operation(); } catch (const RuntimeError& e) { return e.code; }
      return {};
    };
    for (const auto method : {"tc.send.prepare", "tc.command.send", "tc.bin.send", "tc.artifact.send", "tc.send.confirm"})
      QCOMPARE(errorOf([&]{ f.tc.call(method, f.arguments({{"decision", "approve"}})); }), QString("CAPABILITY_DISABLED"));
    QCOMPARE(errorOf([&]{ f.tc.call("tc.send.confirm", f.arguments({{"decision", "deny"}})); }), QString("REQUEST_ID_REQUIRED"));
    QCOMPARE(errorOf([&]{ f.tc.sendFrozenForTesting(ResourceScope(f.arguments()), {}, "run", "step"); }), QString("CAPABILITY_DISABLED"));
    for (const auto method : {"tm.source.start", "tm.source.startAll"})
      QCOMPARE(errorOf([&]{ f.tm.call(method, f.arguments()); }), QString("CAPABILITY_DISABLED"));
    const auto queued = f.call("test.queue.add", f.pubArgs()).value("item").toObject();
    QCOMPARE(f.failure("test.execute.reviewGrant", {{"queueItemId", queued.value("queueItemId")}}), QString("CAPABILITY_DISABLED"));
    QCOMPARE(f.call("test.queue.list").value("queue").toArray().size(), 1);
    QCOMPARE(f.failure("test.judge.start", f.pubArgs({{"mirror", QJsonObject{{"port", 0}}}})), QString("CAPABILITY_DISABLED"));
    f.setOfflineStep({{"step_id", "note"}, {"step_kind", "TEXT"}, {"step_name", "No send"}});
    QCOMPARE(f.sample("01"), 1);
    const auto judge = f.call("test.judge.start", f.pubArgs({{"sendCommands", false}}));
    QVERIFY(!judge.value("run").toObject().value("runId").toString().isEmpty());
    QCOMPARE(f.awaitArchive().value("status").toString(), QString("PASS"));
    QCOMPARE(f.sentCount, 0);
  }
  void onlyCurrentRunCanStopTheTransfer() {
    DispatchStop gate;
    gate.bind("A","a");
    QVERIFY(!gate.request("B","a"));
    QVERIFY(!gate.request("A","old"));
    QVERIFY(!gate.requested());
    QVERIFY(gate.beginTransfer());
    QVERIFY(gate.request("A","a"));
    QVERIFY(gate.endTransfer());
    QVERIFY(!gate.beginTransfer());
    gate.bind("A","b");
    QVERIFY(!gate.request("A","a"));
    QVERIFY(!gate.requested());
    gate.shutdown();
    QVERIFY(!gate.beginTransfer());
  }

  void stopAcceptedDuringPhysicalTransfer_data() {
    QTest::addColumn<int>("holdAt");
    QTest::newRow("first-fragment") << 1;
    QTest::newRow("middle-fragment") << 2;
  }
  void stopAcceptedDuringPhysicalTransfer() {
    QFETCH(int, holdAt);
    QTemporaryDir dir;
    QVERIFY(dir.isValid());
    QSemaphore held, resume;
    std::atomic_int writes{0};
    const auto pipe = QStringLiteral("p0-") + QUuid::createUuid().toString(QUuid::WithoutBraces);
    RpcServer server({{"stateDirectory",dir.path()}, {"socketName",pipe},
                      {"profileId","test-profile"}, {"token",QString(64,'t')}});
    server.registerCapabilityProvider("test","1.0",[&](EventStore&) -> RpcHandler {
      auto f = std::make_shared<Fixture>();
      f->runner.setDispatchStop(server.dispatchStop());
      require(f->setup(false, true), "SETUP_FAILED", "split fixture");
      f->onWrite = [&](int i) {
        writes = i;
        if (i == holdAt) { held.release(); resume.tryAcquire(1, 5000); }
      };
      return [f](const QString& method, const QJsonObject& params) -> QJsonObject {
        if (method == "test.fixture.start") {
          auto grant = f->call("test.execute.reviewGrant", f->pubArgs());
          return f->call("test.execute.start", f->signedArgs({{"grantId",grant["grantId"]},
                                                             {"bindingMessage",grant["bindingMessage"]}}));
        }
        return f->runner.call(method, params, ResourceScope(params));
      };
    });
    QLocalSocket socket;
    QMap<QString,QJsonObject> replies;
    QObject::connect(&socket, &QLocalSocket::readyRead, &socket, [&] {
      while (socket.canReadLine()) {
        const auto response = QJsonDocument::fromJson(socket.readLine()).object();
        replies.insert(response.value("id").toString(), response);
      }
    });
    auto releaseWriter = qScopeGuard([&] { resume.release(); });
    QVERIFY(RpcTestConnection::open(server, socket));
    QTRY_COMPARE(socket.state(), QLocalSocket::ConnectedState);
    auto send = [&](QString id, QString method, QJsonObject args) {
      args["protocolVersion"] = 1;
      args["deadlineUtcMs"] = double(QDateTime::currentMSecsSinceEpoch()+10000);
      socket.write(QJsonDocument(QJsonObject{{"jsonrpc","2.0"},{"id",id},{"method",method},{"params",args}})
                   .toJson(QJsonDocument::Compact)+'\n');
      socket.flush();
    };
    send("hello","runtime.hello",{{"profileId","test-profile"},{"token",QString(64,'t')}});
    QTRY_VERIFY(replies.contains("hello"));
    send("caps","runtime.requireCapabilities",{{"capabilities",QJsonArray{"test"}}});
    QTRY_VERIFY(replies.contains("caps"));
    QVERIFY2(!replies["caps"].contains("error"), QJsonDocument(replies["caps"]).toJson().constData());
    send("start","test.fixture.start",{});
    QTRY_VERIFY(replies.contains("start"));
    const auto id = replies["start"]["result"].toObject().value("run").toObject().value("runId").toString();
    QVERIFY2(!id.isEmpty(), QJsonDocument(replies["start"]).toJson().constData());
    QTRY_VERIFY_WITH_TIMEOUT(held.available(), 2000);
    QJsonObject args{{"modelId","test-model"},{"runId",id},{"acceptPending",true},
                     {"scope",QJsonObject{{"modelId","test-model"},{"actor",QJsonObject{{"kind","ui"}}}}}};
    auto invalid = args;
    invalid["scope"] = QJsonObject{{"modelId", "test-model"}, {"actor", QJsonObject{{"kind", "agent"}}}};
    send("wrongActor","test.execute.stop",invalid);
    invalid = args;
    invalid["modelId"] = "another-model";
    send("wrongModel","test.execute.stop",invalid);
    send("stop","test.execute.stop",args);
    QTRY_VERIFY_WITH_TIMEOUT(replies.contains("stop"), 1200);
    QVERIFY(replies["wrongActor"].contains("error"));
    QVERIFY(replies["wrongModel"].contains("error"));
    QVERIFY(replies["stop"]["result"].toObject().value("stopPending").toBool());
    QCOMPARE(replies["stop"]["result"].toObject().value("runId").toString(), id);
    QCOMPARE(writes.load(), holdAt);
    resume.release();
    send("after","test.run.snapshot",args);
    QTRY_VERIFY(replies.contains("after"));
    const auto run = replies["after"]["result"].toObject().value("run").toObject();
    QCOMPARE(run.value("status").toString(), QString("STOPPED"));
    QCOMPARE(writes.load(), 3); // finish the approved transfer only, no second command
    const auto sent = run.value("steps").toArray().first().toObject().value("sentCommands").toArray();
    QCOMPARE(sent.size(), 1);
    const auto receipt = sent.first().toObject();
    QCOMPARE(receipt.value("datagramCount").toInt(), 3);
    QVERIFY(receipt.value("responseBoundaryNs").toString().toLongLong() >
            receipt.value("sentMonotonicNs").toString().toLongLong());
  }

  void reviewCancellationDoesNotCancelDueRun_data() {
    QTest::addColumn<bool>("cancel");
    QTest::newRow("review-cancelled") << true;
    QTest::newRow("review-expired") << false;
  }
  void reviewCancellationDoesNotCancelDueRun() {
    QFETCH(bool, cancel);
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto args = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto id = fixture.call("test.execute.start", args).value("run").toObject().value("runId").toString();
    {
      // This is the exact callback used when a long review yields on the TC worker.
      auto cancelled = std::make_shared<std::atomic_bool>(cancel);
      RequestGuard reviewGuard(cancelled, cancel ? 0 : QDateTime::currentMSecsSinceEpoch() - 1);
      for (int i = 0; i < 4 && !fixture.sentCount; ++i) {
        QThread::msleep(32);
        fixture.runner.serviceDue();
      }
      QVERIFY_EXCEPTION_THROWN(RequestGuard::checkpoint(), RuntimeError);
      QVERIFY(RequestGuard::cancellation() == cancelled);
    }
    const auto state = fixture.state(id);
    QVERIFY2(state.value("status") != "FAIL", qPrintable(state.value("failureCode").toString()));
    QCOMPARE(fixture.sentCount, 1);
    QCOMPARE(fixture.awaitArchive().value("status").toString(), QString("PASS"));
    QCOMPARE(fixture.sentCount, 1);
  }

  void reviewOnlyLocksTheExecutingSpecification() {
    try {
      QTemporaryDir root;
      QVERIFY(root.isValid());
      EventStore events(root.path());
      const QString secret(64, 'x');
      int attempts = 0;
      auto tc = std::make_shared<TcService>(root.path(), events, secret,
        [&](const QByteArray&, const QString&, quint16, QString*) { ++attempts; return -1; });
      TestService service(tc, std::make_shared<TmService>(root.path()), events, secret);
      const QJsonObject scope{{"modelId", "model"}, {"rootPath", root.path()}, {"sources", QJsonArray{}},
                              {"actor", QJsonObject{{"kind", "ui"}}}};
      auto call = [&](const QString& method, QJsonObject args) {
        args["modelId"] = "model";
        args["scope"] = scope;
        return service.call(method, args);
      };
      auto rejected = [&](const QString& method, const QJsonObject& args) -> QString {
        try { call(method, args); } catch (const RuntimeError& error) { return error.code; }
        return {};
      };
      auto sign = [&](QJsonObject args) {
        args["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(
          args.value("bindingMessage").toString().toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
        return args;
      };
      auto submit = [&](const QString& id) {
        const QJsonObject step{{"step_kind", "TEXT"}, {"step_id", "s1"}, {"step_name", id},
          {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "PREVIOUS_STEP"}, {"delay_ms", 60000}}}};
        const QJsonObject doc{{"specification_id", id}, {"name", id}, {"steps", QJsonArray{step}}};
        const auto draft = call("test.spec.saveDraft", {{"specification", doc}}).value("specification").toObject();
        QJsonObject args{{"specificationId", id}, {"expectedRevision", draft.value("revision")}};
        args["expectedRevision"] = call("test.spec.submitReview", args).value("specification").toObject().value("revision");
        args["bindingMessage"] = call("test.publish.review", args).value("bindingMessage");
        return args;
      };
      const auto first = submit("first");
      const auto publication = call("test.publish.approve", sign(first)).value("publication").toObject();
      const QJsonObject ref{{"specificationId", "first"}, {"publicationRevision", 1}};
      const auto grant = call("test.execute.reviewGrant", ref);
      const auto start = sign({{"grantId", grant.value("grantId")}, {"bindingMessage", grant.value("bindingMessage")}});
      const auto run = call("test.execute.start", start).value("run").toObject();
      QCOMPARE(run.value("status").toString(), "RUNNING");
      const QJsonObject runRef{{"runId", run.value("runId")}};
      const QJsonObject plan{{"runId", run.value("runId")}, {"planStepId", "s1"}};
      const auto original = call("test.run.snapshot", plan);
      for (const auto method : {"test.spec.submitReview", "test.spec.preflight", "test.spec.diff",
                                "test.publish.review", "test.publish.approve"})
        QCOMPARE(rejected(method, sign(first)), "TEST_EXECUTION_BUSY");
      QCOMPARE(rejected("test.import.preview", {}), "TEST_EXECUTION_BUSY");
      const auto second = submit("second");
      QVERIFY(call("test.spec.preflight", second).value("preflight").toObject().value("errors").toArray().isEmpty());
      QCOMPARE(call("test.spec.diff", second).value("previousRevision").toInt(), 0);
      QCOMPARE(rejected("test.publish.approve", second), "HUMAN_APPROVAL_REQUIRED");
      const auto other = call("test.publish.approve", sign(second)).value("publication").toObject();
      QCOMPARE(other.value("specification_id").toString(), "second");
      QCOMPARE(call("test.run.snapshot", plan), original);
      QCOMPARE(call("test.run.snapshot", runRef).value("run").toObject().value("status").toString(), "RUNNING");
      QCOMPARE(call("test.publish.get", ref).value("publication").toObject().value("snapshot_sha256"),
               publication.value("snapshot_sha256"));
      QCOMPARE(rejected("test.execute.reviewGrant", {{"specificationId", "second"}, {"publicationRevision", 1}}), "EXECUTE_BUSY");
      QCOMPARE(rejected("test.execute.start", start), "EXECUTE_BUSY");
      call("test.execute.pause", runRef);
      QCOMPARE(rejected("test.spec.preflight", first), "TEST_EXECUTION_BUSY");
      QCOMPARE(call("test.spec.preflight", second).value("status").toString(), "OK");
      call("test.execute.stop", runRef);
      QCOMPARE(call("test.spec.preflight", first).value("status").toString(), "OK");
      QCOMPARE(attempts, 0);
    } catch (const RuntimeError& error) { QFAIL(qPrintable(error.code + ": " + error.message)); }
  }
  void reportReceiptIsAnIndependentEvent() {
    QTemporaryDir dir;
    EventStore events(dir.path());
    const QString secret(64, 'x');
    auto tc = std::make_shared<TcService>(dir.path(), events, secret);
    auto tm = std::make_shared<TmService>(dir.path());
    TestService service(tc, tm, events, secret);
    const QJsonObject scope{{"modelId","test-model"},{"rootPath",dir.path()},{"sources",QJsonArray{}},
                            {"actor",QJsonObject{{"kind","ui"}}}};
    const auto file = dir.filePath("result.docx");
    QJsonObject request{{"scope",scope},{"modelId","test-model"},{"path",file},{"sha256",QString(64,'b')},
      {"runs",QJsonArray{QJsonObject{{"kind","monitoring"},{"runId","r1"}},QJsonObject{{"kind","testing"},{"runId","r2"}}}}};
    QCOMPARE(service.call("test.report.receipt",request).value("status").toString(),QStringLiteral("OK"));
    const auto rows = events.query("test-model",{{"type","report.exported"}}).value("events").toArray();
    QCOMPARE(rows.size(),2);
    QCOMPARE(rows.first().toObject().value("runId").toString(),QStringLiteral("r1"));
    QCOMPARE(rows.last().toObject().value("details").toObject().value("path").toString(),file);
  }
  void timelineEventsUseRunRecordingOnly() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    auto sources = fixture.scope.value("sources").toArray();
    sources.append(QJsonObject{{"id", "data"}, {"modelId", "test-model"}, {"type", "directory"},
      {"category", "试验数据"}, {"absolutePath", fixture.directory.path()}});
    fixture.scope["sources"] = sources;
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", ResourceScope::id("tm-src", "")}}));
    const auto record = [&] {
      return fixture.tm.call("tm.recording.start", fixture.arguments({
        {"saveTo", QJsonObject{{"sourceId", "data"}, {"relativePath", "run.sqlite"}}}})).value("recording").toObject();
    };
    const auto started = record();
    const auto session = started.value("raw").toObject().value("session_id").toString();
    QVERIFY(!session.isEmpty());
    const QJsonObject expected{{"databasePath", started.value("path")}, {"recordingId", session}};
    // This fixture's injected writer only saves the bytes in memory.
    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto grant = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto execute = fixture.call("test.execute.start", grant).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(execute).value("status").toString(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 1);
    const auto sends = fixture.events.query("test-model", {{"type", "tc.send.udpWritten"}}).value("events").toArray();
    QCOMPARE(sends.size(), 1);
    const auto sent = sends.first().toObject();
    QCOMPARE(sent.value("runId").toString(), execute);
    QCOMPARE(sent.value("details").toObject().value("recordingContext").toObject(), expected);
    const auto full = fixture.events.describe("test-model", sent.value("eventId").toString());
    QCOMPARE(full.value("details").toObject().value("recordingContext").toObject(), expected);

    const QJsonObject step{{"step_id", "check"}, {"step_kind", "VERDICT"}, {"expectation", equalsOneGroup()}};
    fixture.publication["specification"] = QJsonObject{{"name", "Timeline"}, {"steps", QJsonArray{step}}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    fixture.publication["monitoring_snapshot"] = QJsonObject{{"profile", monitoringProfile(QJsonArray{monitoringRule("height")})}};
    const auto judge = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(judge).value("activePhase").toString(), QStringLiteral("EXPECTATION"), 3000);
    QCOMPARE(fixture.sample("11"), 1);
    QTRY_VERIFY_WITH_TIMEOUT(fixture.state(judge).value("monitorFailed").toBool(), 3000);
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(judge).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.archives.last().toObject().value("recordingContext").toObject(), expected);
    fixture.tm.call("tm.recording.stop", fixture.arguments());

    // Neither an earlier recording nor a later one is a valid fallback.
    fixture.publication.remove("monitoring_snapshot");
    QCOMPARE(fixture.sample("00"), 1);
    const auto unrecorded = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(unrecorded).value("activePhase").toString(), QStringLiteral("EXPECTATION"), 3000);
    const auto later = record();
    QVERIFY(later.value("active").toBool());
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(unrecorded).value("status").toString(), QStringLiteral("PASS"), 3000);
    fixture.tm.call("tm.recording.stop", fixture.arguments());
    QVERIFY(!fixture.archives.last().toObject().contains("recordingContext"));
    bool stepSeen = false, alarmSeen = false, unrecordedSeen = false;
    for (const auto& value : fixture.events.query("test-model", {{"category", "verdict"}}).value("events").toArray()) {
      const auto event = value.toObject();
      const auto details = event.value("details").toObject();
      if (event.value("runId") == judge) {
        QCOMPARE(details.value("recordingContext").toObject(), expected);
        stepSeen |= event.value("status") == "STEP_PASSED";
        alarmSeen |= event.value("status") == "ALARM_STARTED";
      } else if (event.value("runId") == unrecorded) {
        QVERIFY(!details.contains("recordingContext"));
        unrecordedSeen |= event.value("status") == "STEP_PASSED";
      }
    }
    QVERIFY(stepSeen && alarmSeen && unrecordedSeen);
    QCOMPARE(fixture.sentCount, 1);
  }
  void reportEvidencePreservesJudgementAndRecordingOwnership() {
    Fixture fixture;
    HistoryCacheCoordinator::configureForTests(fixture.directory.filePath(QStringLiteral("ledger")));
    const auto resetLedger = qScopeGuard([] { HistoryCacheCoordinator::configureForTests({}); });
    QVERIFY(fixture.setup());
    auto sources = fixture.scope.value("sources").toArray();
    sources.append(QJsonObject{{"id", "data"}, {"modelId", "test-model"}, {"type", "directory"},
      {"category", "试验数据"}, {"absolutePath", fixture.directory.path()}});
    fixture.scope["sources"] = sources;
    const auto resource = ResourceScope::id("tm-src", "");
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", resource}}));
    const auto started = fixture.tm.call("tm.recording.start", fixture.arguments({
      {"saveTo", QJsonObject{{"sourceId", "data"}, {"relativePath", "run.sqlite"}}}}));
    const auto database = started.value("recording").toObject().value("path").toString();
    QVERIFY(!database.isEmpty());
    fixture.tm.call("tm.decode", fixture.arguments({{"resourceId", resource}, {"hex", "2A"}, {"apply", true}}));
    const QJsonObject report{{"plot", "always"}, {"beforeSec", 1}, {"afterSec", 2}};
    const auto check = [&](const QString& id, int value, int stable, int timeout) {
      const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"op", "equal"}, {"value", value}};
      const QJsonObject expectation{{"atoms", QJsonArray{atom}}, {"report", report},
        {"timeout_ms", timeout}, {"stable_for_ms", stable}, {"max_age_ms", 60000}};
      return QJsonObject{{"step_id", id}, {"step_name", id}, {"step_kind", "VERDICT"}, {"expectation", expectation}};
    };
    const QJsonArray steps{QJsonObject{{"step_id", "note"}, {"step_kind", "TEXT"}}, check("passed", 42, 50, 3000),
      check("unstable", 42, 200, 200), check("outside", 10, 0, 100), check("stop", 10, 0, 10000)};
    fixture.publication["specification"] = QJsonObject{{"name", "Report"}, {"steps", steps}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    fixture.publication["monitoring_snapshot"] = QJsonObject{{"reportByRule", QJsonObject{{"rule", report}}}};
    const auto request = fixture.pubArgs({{"selectedSteps", QJsonArray{"note", "passed", "unstable", "outside"}}});
    const auto run = fixture.call("test.judge.start", request).value("run").toObject();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.archives.size(), 1, 4000);
    const auto active = fixture.tm.call("tm.recording.status", fixture.arguments()).value("recording").toObject();
    QVERIFY(active.value("active").toBool());
    QCOMPARE(active.value("path").toString(), database);
    TestRecords records;
    const ResourceScope scope(fixture.arguments());
    records.archive(scope, fixture.archives.first().toObject(), fixture.publication);
    const auto record = records.call("test.record.get", {{"runId", run.value("runId")}}, scope);
    QCOMPARE(record.value("run").toObject().value("recordingContext").toObject().value("databasePath").toString(), database);
    const auto recordingId = record.value("run").toObject().value("recordingContext").toObject().value("recordingId").toString();
    QCOMPARE(recordingId, started.value("recording").toObject().value("raw").toObject().value("session_id").toString());
    QVERIFY(!recordingId.isEmpty());
    QCOMPARE(record.value("reportByRule").toObject().value("rule").toObject(), report);
    const auto rows = record.value("steps").toArray();
    QVERIFY(!rows.at(0).toObject().contains("judgement"));
    const auto pass = rows.at(1).toObject().value("judgement").toObject();
    QCOMPARE(pass.value("verdict").toString(), QStringLiteral("PASS"));
    QCOMPARE(pass.value("criteria").toObject().value("report").toObject(), report);
    const auto sample = pass.value("extrema").toArray().at(0).toObject();
    QCOMPARE(sample.value("max").toInt(), 42);
    QCOMPARE(sample.value("last").toInt(), 42);
    QVERIFY(!sample.value("lastNs").isUndefined());
    QVERIFY(pass.value("startNs").toString().toLongLong() > 0);
    QVERIFY(pass.value("startNs").toString() <= pass.value("firstMatchedNs").toString());
    QCOMPARE(pass.value("firstMatchedNs"), pass.value("stableStartNs"));
    QVERIFY(pass.value("stableStartNs").toString() <= pass.value("endNs").toString());
    const auto unstable = rows.at(2).toObject();
    QCOMPARE(unstable.value("verdict").toString(), QStringLiteral("TRUE"));
    QCOMPARE(unstable.value("judgement").toObject().value("verdict").toString(), QStringLiteral("FAIL"));
    QCOMPARE(unstable.value("judgement").toObject().value("reason").toString(), QStringLiteral("EXPECTATION_TIMEOUT"));
    const auto outside = rows.at(3).toObject().value("judgement").toObject();
    QVERIFY(outside.value("firstViolationNs").toString().toLongLong() > 0);
    QVERIFY(outside.value("firstViolationNs").toString() <= outside.value("lastViolationNs").toString());
    QVERIFY(!outside.contains("stableStartNs"));
    QVERIFY(!rows.at(4).toObject().contains("judgement"));
    QCOMPARE(rows.at(4).toObject().value("expectation").toObject().value("report").toObject(), report);

    fixture.tm.call("tm.recording.stop", fixture.arguments());
    try {
      // Exercise the exact file, protocol selection and half-open window consumed by the report plot.
      const QFileInfo info(database);
      auto query = fixture.arguments({{"directory",info.absolutePath()}, {"useRecordingProtocol",true},
        {"sourceIds",QJsonArray{recordingId}}, {"variableIds",QJsonArray{"A"}},
        {"fromNs",QString::number(pass.value("startNs").toString().toLongLong() - 5000000000LL)},
        {"toNs",pass.value("endNs")}});
      const auto result = fixture.tm.call("tm.history.open", query);
      query["queryId"] = result.value("queryId");
      const auto described = fixture.tm.call("tm.history.describe",query);
      QVERIFY(described.value("hasSamples").toBool());
      query["representation"] = "viewport";
      const auto chart = fixture.tm.call("tm.history.plot", query);
      QCOMPARE(chart.value("queryId"), query.value("queryId"));
      QCOMPARE(chart.value("toNs"), query.value("toNs"));
      fixture.tm.call("tm.history.close", query);
    } catch(const RuntimeError& e) {
      QFAIL(qPrintable(e.code + ": " + e.message));
    } catch(const std::exception& e) {
      QFAIL(e.what());
    }
    const auto onlyLast = fixture.pubArgs({{"selectedSteps", QJsonArray{"stop"}}});
    const auto id = fixture.call("test.judge.start", onlyLast).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("currentStep").toObject().value("phase").toString(), QStringLiteral("EXPECTATION"), 3000);
    fixture.call("test.judge.stop", {{"runId", id}});
    const auto interrupted = fixture.archives.last().toObject();
    QVERIFY(!interrupted.contains("recordingContext"));
    const auto stopped = interrupted.value("steps").toArray().last().toObject().value("judgement").toObject();
    QCOMPARE(stopped.value("verdict").toString(), QStringLiteral("INCOMPLETE"));
    QCOMPARE(stopped.value("reason").toString(), QStringLiteral("OPERATOR_STOPPED"));
    QVERIFY(!fixture.tm.call("tm.recording.status", fixture.arguments()).value("recording").toObject().value("active").toBool());
    QCOMPARE(fixture.sentCount, 0);
  }
  void approvalsAreBoundAndObserversNeverSend() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    QStringList judges;
    for (int i = 0; i < 3; ++i) judges.append(fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString());
    const auto queueItem = fixture.call("test.queue.add", fixture.pubArgs()).value("item").toObject();
    const auto review = fixture.call("test.execute.reviewGrant", {{"queueItemId", queueItem.value("queueItemId")}});
    QCOMPARE(review.value("status").toString(), QStringLiteral("REVIEW_REQUIRED"));
    QJsonObject start{{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}, {"approved", true}};
    QCOMPARE(fixture.failure("test.execute.start", start), QStringLiteral("HUMAN_APPROVAL_REQUIRED"));
    QCOMPARE(fixture.sentCount, 0);
    const auto runId = fixture.call("test.execute.start", fixture.signedArgs(start)).value("run").toObject().value("runId").toString();
    QVERIFY(!runId.isEmpty());
    QVERIFY(fixture.call("test.queue.list").value("queue").toArray().isEmpty());
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("WAITING_CONFIRMATION"), 3000);
    QCOMPARE(fixture.sentCount, 0);
    auto confirmation = fixture.state(runId).value("confirmation").toObject();
    confirmation["runId"] = runId;
    confirmation["approved"] = true;
    QCOMPARE(fixture.failure("test.execute.confirmStep", confirmation), QStringLiteral("HUMAN_APPROVAL_REQUIRED"));
    QCOMPARE(fixture.sentCount, 0);
    fixture.call("test.execute.confirmStep", fixture.signedArgs(confirmation));
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("PASS"), 3000);
    for (const auto& id : judges) QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 1);
    const auto reviewed = review.value("commands").toArray().first().toObject();
    QCOMPARE(reviewed.value("command_payload_hex").toString(), QStringLiteral("010203"));
    QCOMPARE(fixture.lastWrite, QByteArray::fromHex(reviewed.value("wire_hex").toString().toLatin1()));
    QCOMPARE(fixture.archives.size(), 4);
    QCOMPARE(fixture.failure("test.execute.start", fixture.signedArgs(start)), QStringLiteral("APPROVAL_EXPIRED"));
    QCOMPARE(fixture.failure("test.execute.confirmStep", fixture.signedArgs(confirmation)), QStringLiteral("APPROVAL_EXPIRED"));
    QCOMPARE(fixture.sentCount, 1);
  }
  void interfaceDriftWhileWaitingRevokesDispatch() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("WAITING_CONFIRMATION"), 3000);
    QVERIFY(QDir(fixture.directory.path()).mkpath(".vtsuite"));
    QFile communication(fixture.directory.filePath(".vtsuite/communications.json"));
    QVERIFY(communication.open(QIODevice::WriteOnly));
    const auto newConfig = QJsonDocument(QJsonObject{{"schemaVersion", 1}, {"revision", "replacement"},
      {"standard", QJsonObject{{"host", "127.0.0.1"}, {"port", 50677}, {"mode", "simulation"}, {"wrapStandard", false}, {"enabled", true}}}}).toJson();
    QCOMPARE(communication.write(newConfig), newConfig.size());
    communication.close();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(runId).value("failureCode").toString(), QStringLiteral("INTERFACE_CHANGED"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void pendingPlanIsReadOnlyAndBoundToTheRun() {
    Fixture fixture;
    const auto id = fixture.startTextDelays(20, 2);
    QVERIFY(!id.isEmpty());
    const auto published = fixture.publication;
    fixture.publication = {};
    const QJsonObject request{{"runId", id}, {"planStepId", "delay-1"}};
    const auto view = fixture.call("test.run.snapshot", request);
    QCOMPARE(view.value("runId").toString(), id);
    const auto plan = view.value("stepPlan").toObject();
    QCOMPARE(plan.value("step_id").toString(), "delay-1");
    QCOMPARE(plan.value("dispatch").toObject().value("delay_ms").toInt(), 20);
    QVERIFY(!view.contains("run"));
    QCOMPARE(fixture.failure("test.run.snapshot", {{"runId", id}, {"planStepId", "unknown"}}), "STEP_NOT_FOUND");
    const auto state = fixture.state(id);
    const auto pending = state.value("steps").toArray().at(1).toObject();
    QCOMPARE(pending.value("status").toString(), "PENDING");
    QVERIFY(!pending.contains("stepPlan"));
    const auto completed = fixture.awaitArchive();
    QCOMPARE(completed.value("status").toString(), "PASS");
    const ResourceScope scope(fixture.arguments());
    TestRecords records;
    records.archive(scope, completed, published);
    const auto record = records.call("test.record.get", {{"runId", id}, {"includeStepPlans", true}, {"offset", 1}}, scope);
    QCOMPARE(record.value("steps").toArray().first().toObject().value("stepPlan").toObject(), plan);
    QCOMPARE(fixture.sentCount, 0);
  }
  void threeSecondDispatchUsesTheMonotonicDeadline() {
    Fixture fixture;
    QVERIFY(!fixture.startTextDelays(3000).isEmpty());
    const auto archive = fixture.awaitArchive();
    QCOMPARE(archive.value("status").toString(), QStringLiteral("PASS"));
    const auto elapsed = archive.value("elapsedMs").toInteger();
    qInfo() << "3000 ms delay, archived active time (ms):" << elapsed;
    const auto wait = archive.value("steps").toArray().first().toObject().value("delayWaitMs").toInteger();
    QVERIFY(wait >= 3000 && wait <= elapsed);
    QVERIFY(elapsed >= 3000);
    QVERIFY(elapsed < 3100);
    QCOMPARE(fixture.sentCount, 0);
  }
  void shortDelaysDoNotAccumulateFullPollingIntervals() {
    Fixture fixture;
    QVERIFY(!fixture.startTextDelays(5, 10).isEmpty());
    const auto archive = fixture.awaitArchive();
    QCOMPARE(archive.value("status").toString(), QStringLiteral("PASS"));
    QCOMPARE(archive.value("steps").toArray().size(), 10);
    const auto elapsed = archive.value("elapsedMs").toInteger();
    qInfo() << "10 x 5 ms delays, archived active time (ms):" << elapsed;
    // The previous 25 ms fixed tick required at least 250 ms for this sequence.
    for (const auto& step : archive.value("steps").toArray())
      QVERIFY(step.toObject().value("delayWaitMs").toInteger() >= 5);
    QVERIFY(elapsed >= 50);
    QVERIFY(elapsed < 210);
    QCOMPARE(fixture.sentCount, 0);
  }
  void pausedDelayExcludesWallTimeAndResumes() {
    Fixture fixture;
    const auto id = fixture.startTextDelays(125);
    QVERIFY(!id.isEmpty());
    const QJsonObject args{{"runId", id}};
    QTest::qWait(40);
    const auto paused = fixture.call("test.execute.pause", args).value("run").toObject();
    QCOMPARE(paused.value("status").toString(), QStringLiteral("PAUSED"));
    const auto row = paused.value("steps").toArray().first().toObject();
    const auto wait = row.value("diagnostics").toArray().first().toObject();
    QCOMPARE(wait.value("deadlineElapsedMs").toInteger(), row.value("startedElapsedMs").toInteger() + 125);
    QCOMPARE(wait.value("remainingMs").toInteger() + paused.value("elapsedMs").toInteger(),
             wait.value("deadlineElapsedMs").toInteger());
    QCOMPARE(row.value("diagnostics"), paused.value("currentStep").toObject().value("diagnostics"));
    QTest::qWait(200);
    QVERIFY(fixture.archives.isEmpty());
    QCOMPARE(fixture.state(id).value("elapsedMs"), paused.value("elapsedMs"));
    fixture.call("test.execute.resume", args);
    const auto archive = fixture.awaitArchive();
    QCOMPARE(archive.value("status").toString(), QStringLiteral("PASS"));
    const auto elapsed = archive.value("elapsedMs").toInteger();
    QVERIFY(elapsed >= 125);
    QVERIFY(elapsed < 250);
    const auto done = archive.value("steps").toArray().first().toObject();
    const auto effective = done.value("finishedElapsedMs").toInteger() - done.value("startedElapsedMs").toInteger();
    QVERIFY(effective >= 125 && effective <= elapsed);
    QCOMPARE(fixture.sentCount, 0);
  }
  void manualConfirmationDoesNotRestartAnElapsedStepDelay() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto specification = fixture.publication.value("specification").toObject();
    auto steps = specification.value("steps").toArray();
    auto send = steps.first().toObject();
    send["dispatch"] = QJsonObject{{"mode", "DELAY"}, {"anchor", "STEP_STARTED"}, {"delay_ms", 1000}};
    steps.replace(0, send);
    specification["steps"] = steps;
    fixture.publication["specification"] = specification;

    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("WAITING_CONFIRMATION"), 3000);
    const auto waiting = fixture.state(runId);
    QTest::qWait(96);
    QCOMPARE(fixture.state(runId).value("elapsedMs"), waiting.value("elapsedMs"));
    QCOMPARE(fixture.sentCount, 0);

    auto confirmation = waiting.value("confirmation").toObject();
    confirmation["runId"] = runId;
    QElapsedTimer timer;
    timer.start();
    fixture.call("test.execute.confirmStep", fixture.signedArgs(confirmation));
    QTRY_COMPARE_WITH_TIMEOUT(fixture.sentCount, 1, 500);
    QVERIFY(timer.elapsed() < 1000);
  }
  void verifiesFrozenEnvelopeBeforeAnInjectedSend() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    auto frozen = fixture.publication.value("frozen_steps").toArray().first().toObject();
    auto command = frozen.value("compiled_commands").toArray().first().toObject();
    const auto wrongWire = QByteArray::fromHex("010204");
    command["wire_hex"] = QString::fromLatin1(wrongWire.toHex());
    command["wire_sha256"] = QString::fromLatin1(QCryptographicHash::hash(wrongWire, QCryptographicHash::Sha256).toHex());
    frozen["compiled_commands"] = QJsonArray{command};
    fixture.publication["frozen_steps"] = QJsonArray{frozen};

    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(runId).value("failureCode").toString(), QStringLiteral("PUBLICATION_INVALID"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void recognizesShortHandCriteriaAsTelemetryDependent() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    auto specification = fixture.publication.value("specification").toObject();
    auto steps = specification.value("steps").toArray();
    auto send = steps.first().toObject();
    send["expectation"] = QJsonObject{{"expression", "TM.Temperature.value < 10"}};
    steps.replace(0, send);
    specification["steps"] = steps;
    fixture.publication["specification"] = specification;

    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    QCOMPARE(fixture.failure("test.execute.start", start), QStringLiteral("TELEMETRY_NOT_LISTENING"));
    QCOMPARE(fixture.failure("test.judge.start", fixture.pubArgs()), QStringLiteral("PROTOCOL_REQUIRED"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void channelsExpireIndependently() {
    TelemetryHealth health;
    constexpr qint64 ms = 1000000;
    health.start("a", "A");
    health.start("b", "B");
    QJsonObject open;
    const auto alarms = [&](int now) {
      return TelemetryHealth::interruptions(health.snapshot({{1, "counter"}}).value("channels").toArray(),
                                           0, now * ms, 100, open);
    };
    health.raw("a", 10 * ms);
    health.sample("a", 1, 10 * ms, true);
    health.raw("b", 120 * ms);
    health.sample("b", 2, 120 * ms, true);
    QCOMPARE(alarms(125).size(), 1);
    QCOMPARE(open.value("a").toString(), QStringLiteral("NO_PACKETS"));
    QVERIFY(!open.contains("b"));
    health.raw("a", 130 * ms);
    health.sample("a", 1, 130 * ms, false);
    QCOMPARE(alarms(135).size(), 1);
    QCOMPARE(open.value("a").toString(), QStringLiteral("RAW_ONLY"));
    QVERIFY(alarms(145).isEmpty());
    QCOMPARE(health.snapshot().value("lastValidNs").toString(), QString::number(120 * ms));
    health.sample("a", 3, 150 * ms, true);
    QCOMPARE(alarms(155).first().toObject().value("reason").toString(), QStringLiteral("STALE_VARIABLES"));
    QCOMPARE(alarms(225).size(), 1);
    QCOMPARE(open.size(), 2);
    health.raw("a", 230 * ms);
    health.sample("a", 1, 230 * ms, true);
    QVERIFY(alarms(235).isEmpty());
    QCOMPARE(open.size(), 1);
    QVERIFY(open.contains("b"));
    health.start("b", "B");
    health.raw("b", 240 * ms);
    health.sample("b", 2, 240 * ms, true);
    QVERIFY(alarms(245).isEmpty());
    QVERIFY(open.isEmpty());
  }
  void commandOnlyJudgeCanWarnAboutMissingTelemetry() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    auto specification = fixture.publication.value("specification").toObject();
    specification["telemetry_interruption_warning"] = QJsonObject{{"enabled", true}, {"timeout_ms", 100}};
    fixture.publication["specification"] = specification;
    const auto runId = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("abnormals").toArray().size(), 1, 3000);
    QCOMPARE(fixture.state(runId).value("abnormals").toArray().first().toObject().value("code").toString(),
      QStringLiteral("TELEMETRY_INTERRUPTION"));
    QCOMPARE(fixture.state(runId).value("status").toString(), QStringLiteral("RUNNING"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void archiveDistinguishesUnselectedJumpedAndUnreachedSteps() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const QJsonArray steps{
      QJsonObject{{"step_id", "jump"}, {"step_kind", "JUMP"}, {"target_step_id", "wait"}},
      QJsonObject{{"step_id", "excluded"}, {"step_kind", "TEXT"}},
      QJsonObject{{"step_id", "bypassed"}, {"step_kind", "TEXT"}},
      QJsonObject{{"step_id", "wait"}, {"step_kind", "TEXT"},
        {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "PREVIOUS_STEP"}, {"delay_ms", 60000}}}},
      QJsonObject{{"step_id", "later"}, {"step_kind", "TEXT"}}};
    fixture.publication["specification"] = QJsonObject{{"name", "Selection"}, {"steps", steps}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    const auto args = fixture.pubArgs({{"selectedSteps", QJsonArray{"jump", "bypassed", "wait", "later"}}});
    const auto id = fixture.call("test.judge.start", args).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("stepId").toString(), QStringLiteral("wait"), 3000);
    fixture.call("test.judge.stop", {{"runId", id}});
    QCOMPARE(fixture.archives.size(), 1);
    const auto rows = fixture.archives.first().toObject().value("steps").toArray();
    QCOMPARE(rows, fixture.state(id).value("steps").toArray());
    QCOMPARE(rows.at(1).toObject().value("status").toString(), QStringLiteral("SKIPPED_BY_SELECTION"));
    QCOMPARE(rows.at(2).toObject().value("status").toString(), QStringLiteral("SKIPPED_BY_FLOW"));
    QCOMPARE(rows.at(4).toObject().value("status").toString(), QStringLiteral("NOT_RUN"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void queueValidatesT0BeforeWritingAndPreservesTheOriginalItemOnError() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto request = fixture.pubArgs({{"selectedSteps", QJsonArray{"tail"}}});
    QCOMPARE(fixture.failure("test.queue.add", request), QStringLiteral("T0_NOT_AVAILABLE"));
    QVERIFY(fixture.call("test.queue.list").value("queue").toArray().isEmpty());
    request["t0PresetSeconds"] = 0;
    const auto queued = fixture.call("test.queue.add", request);
    const auto id = queued.value("item").toObject().value("queueItemId");
    QCOMPARE(fixture.failure("test.queue.updateSelection", {{"queueItemId", id}, {"t0PresetSeconds", QJsonValue::Null}}),
      QStringLiteral("T0_NOT_AVAILABLE"));
    QCOMPARE(fixture.call("test.queue.list").value("queue"), queued.value("queue"));
    const auto updated = fixture.call("test.queue.updateSelection", {{"queueItemId", id}, {"t0PresetSeconds", QJsonValue::Null},
      {"selectedSteps", QJsonArray{"dispatch", "tail"}}});
    QVERIFY(!updated.value("item").toObject().contains("t0PresetSeconds"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void queueAndReviewCheckTheReachableAnchorPath() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto specification = fixture.publication.value("specification").toObject();
    auto steps = specification.value("steps").toArray();
    steps.prepend(QJsonObject{{"step_id", "jump"}, {"step_kind", "JUMP"}, {"target_step_id", "tail"}});
    specification["steps"] = steps;
    fixture.publication["specification"] = specification;
    const auto all = fixture.pubArgs();
    QCOMPARE(fixture.failure("test.queue.add", all), QStringLiteral("T0_NOT_AVAILABLE"));
    QCOMPARE(fixture.failure("test.execute.reviewGrant", all), QStringLiteral("T0_NOT_AVAILABLE"));
    const auto queued = fixture.call("test.queue.add", fixture.pubArgs({{"selectedSteps", QJsonArray{"dispatch", "tail"}}}));
    const auto id = queued.value("item").toObject().value("queueItemId");
    QCOMPARE(fixture.failure("test.queue.updateSelection", {{"queueItemId", id}, {"selectedSteps", QJsonArray{"jump"}}}),
      QStringLiteral("INVALID_STEP_SELECTION"));
    QCOMPARE(fixture.call("test.queue.list").value("queue"), queued.value("queue"));
    const auto updated = fixture.call("test.queue.updateSelection", {{"queueItemId", id}, {"selectedSteps", QJsonArray{"jump", "tail"}},
      {"t0PresetSeconds", 0}});
    QCOMPARE(updated.value("item").toObject().value("selectedSteps").toArray().size(), 2);
    QCOMPARE(fixture.sentCount, 0);
  }
  void subsetCannotBypassAnActiveProcessGuard() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    auto specification = fixture.publication.value("specification").toObject();
    auto steps = specification.value("steps").toArray();
    steps.append(QJsonObject{{"step_id", "guard-end"}, {"step_kind", "TEXT"}});
    specification["steps"] = steps;
    fixture.publication["specification"] = specification;
    fixture.publication["monitoring_snapshot"] = QJsonObject{{"step_scoped_guards", QJsonArray{QJsonObject{
      {"rule_id", "guard"}, {"start_step_id", "dispatch"}, {"end_step_id", "guard-end"}, {"violation_action", "ABORT_TEST"}}}}};
    const auto request = fixture.pubArgs({{"selectedSteps", QJsonArray{"tail"}}, {"t0PresetSeconds", 0}});
    QCOMPARE(fixture.failure("test.queue.add", request), QStringLiteral("INVALID_GUARD_SELECTION"));
    const auto queued = fixture.call("test.queue.add", fixture.pubArgs());
    const auto id = queued.value("item").toObject().value("queueItemId");
    QCOMPARE(fixture.failure("test.queue.updateSelection", {{"queueItemId", id}, {"selectedSteps", QJsonArray{"dispatch", "tail"}}}),
      QStringLiteral("INVALID_GUARD_SELECTION"));
    QCOMPARE(fixture.call("test.queue.list").value("queue"), queued.value("queue"));
    QCOMPARE(fixture.failure("test.execute.reviewGrant", request), QStringLiteral("INVALID_GUARD_SELECTION"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void referencedDraftCannotBeDeletedUntilCallerPinsPublication() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const QJsonObject child{{"specification_id", "child"}, {"name", "Child"}, {"steps", QJsonArray{}}};
    const auto saved = call("test.spec.saveDraft", {{"specification", child}}).value("specification").toObject();
    const QJsonObject remove{{"specificationId", "child"}, {"expectedRevision", saved.value("revision")}};
    QJsonObject payload{{"call_specification_id", "child"}};
    QJsonObject step{{"step_kind", "CALL"}, {"payload", payload}};
    QJsonObject parent{{"specification_id", "parent"}, {"name", "Parent"}, {"steps", QJsonArray{step}}};
    const auto caller = call("test.spec.saveDraft", {{"specification", parent}}).value("specification").toObject();
    try {
      call("test.spec.delete", remove);
      QFAIL("A live CALL must protect its target draft");
    } catch (const RuntimeError& error) {
      QCOMPARE(error.code, QStringLiteral("TEST_SPEC_IN_USE"));
    }
    QCOMPARE(call("test.spec.get", remove).value("specification").toObject(), saved);
    payload["publication_revision"] = 1;
    step["payload"] = payload;
    parent["steps"] = QJsonArray{step};
    call("test.spec.saveDraft", {{"specification", parent}, {"expectedRevision", caller.value("revision")}});
    QVERIFY(call("test.spec.delete", remove).value("deleted").toBool());
    QCOMPARE(fixture.sentCount, 0);
  }
  void datedDraftsReadBothLocationsAndMoveOnlyOnExplicitWrite() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const auto create = [&](const QString& id) {
      const QJsonObject step{{"step_id", "step"}, {"step_kind", "TEXT"}, {"step_name", id}};
      const QJsonObject spec{{"specification_id", id}, {"name", id}, {"steps", QJsonArray{step}}};
      return call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    };
    const QDir drafts(fixture.directory.filePath("测试细则"));
    const QDir old(fixture.directory.filePath(".vtsuite/testing/drafts"));
    const auto saved = create("first");
    const auto name = drafts.entryList({"*.vtspec.json"}, QDir::Files).value(0);
    QVERIFY(!name.isEmpty());
    QVERIFY(QDir().mkpath(old.path()));
    const auto legacy = old.filePath(name);
    QVERIFY(QFile::rename(drafts.filePath(name), legacy));
    QVERIFY(QDir().rmdir(drafts.path()));
    const QJsonObject args{{"specificationId", "first"}, {"expectedRevision", saved.value("revision")}};
    QCOMPARE(call("test.spec.get", args).value("specification").toObject(), saved);
    QCOMPARE(call("test.spec.list", {}).value("specifications").toArray().size(), 1);
    QVERIFY(!drafts.exists());
    create("second");
    QCOMPARE(call("test.spec.list", {}).value("specifications").toArray().size(), 2);
    QVERIFY(QFileInfo::exists(legacy));
    const auto pending = call("test.spec.submitReview", args).value("specification").toObject();
    QVERIFY(!QFileInfo::exists(legacy));
    QVERIFY(QFileInfo::exists(drafts.filePath(name)));
    QVERIFY(QFile::copy(drafts.filePath(name), legacy));
    const QJsonObject removeArgs{{"specificationId", "first"}, {"expectedRevision", pending.value("revision")}};
    try {
      call("test.spec.delete", removeArgs);
      QFAIL("Expected a cross-directory identity conflict");
    } catch (const RuntimeError& error) {
      QCOMPARE(error.code, QStringLiteral("TEST_STORAGE_CONFLICT"));
    }
    QVERIFY(QFileInfo::exists(legacy));
    QVERIFY(QFileInfo::exists(drafts.filePath(name)));
    QVERIFY(QFile::remove(legacy));
    QVERIFY(call("test.spec.delete", removeArgs).value("deleted").toBool());
    QCOMPARE(call("test.spec.list", {}).value("specifications").toArray().size(), 1);
    QVERIFY(!QFileInfo::exists(drafts.filePath(name)));
  }
  void legacyDraftKeepsInstanceIdsAfterTemplateMigration() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto protocol = ResourceScope::id("legacy-tc", "");
    const QJsonObject binding{{"node", "VXWORK"}, {"function_id", 1}, {"interface_id", 2},
                              {"unit_id", 3}, {"split_994", true}};
    QJsonArray definitions, steps;
    // Same name and structure. Only the original instance ID identifies the intended preset.
    for (int i = 1; i <= 2; ++i) {
      const auto id = QString("SW_XLSX_001_000%1").arg(i);
      const QJsonObject field{{"name", "value"}, {"input_type", "uint32"}, {"byte_order", "little"},
        {"required", true}, {"metadata", QJsonObject{{"xlsx_initial_value", QString::number(i)}}}};
      definitions.append(QJsonObject{{"command_id", id}, {"name", "Shared title"}, {"packet_format", "sunwise_control"},
        {"target_type", "standard"}, {"generator_type", "normal"},
        {"format", QJsonObject{{"packet_id", "0000"}, {"packet_control", "0000"}, {"include_header", false}}},
        {"metadata", QJsonObject{{"sunwise_control", binding}}}, {"parameters", QJsonArray{field}}});
      const QJsonObject payload{{"command_source", "protocol_command"}, {"protocol_resource_id", protocol},
        {"command_id", id}, {"parameters", QJsonObject{{"value", i + 10}}}};
      steps.append(QJsonObject{{"step_id", id}, {"step_kind", "COMMAND"}, {"step_name", id}, {"payload", payload}});
    }
    QFile file(fixture.directory.filePath("legacy.json"));
    QVERIFY(file.open(QIODevice::WriteOnly));
    QVERIFY(file.write(QJsonDocument(QJsonObject{{"commands", definitions}}).toJson()) > 0);
    file.close();
    auto sources = fixture.scope.value("sources").toArray();
    sources.append(QJsonObject{{"id", "legacy-tc"}, {"modelId", "test-model"}, {"resourceKind", "tc_protocol"},
      {"type", "file"}, {"absolutePath", file.fileName()}});
    fixture.scope["sources"] = sources;
    const auto request = fixture.arguments({{"protocolResourceId", protocol}});
    const auto opened = fixture.tc.call("tc.protocol.open", request);
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const QJsonObject spec{{"specification_id", "legacy-draft"}, {"name", "Legacy"}, {"steps", steps}};
    const auto draft = call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    const QJsonObject args{{"specificationId", "legacy-draft"}, {"expectedRevision", draft.value("revision")}};
    const auto before = call("test.spec.preflight", args).value("preflight").toObject();
    QVERIFY2(before.value("errors").toArray().isEmpty(), QJsonDocument(before).toJson().constData());
    auto update = request;
    update["expectedVersion"] = opened.value("version");
    update["commandChanges"] = QJsonArray{};
    fixture.tc.call("tc.protocol.update", update);
    fixture.tc.call("tc.protocol.close", request);
    QVERIFY(file.open(QIODevice::ReadOnly));
    const auto saved = QJsonDocument::fromJson(file.readAll()).object();
    file.close();
    QCOMPARE(saved.value("schema_version").toString(), QStringLiteral("1.2"));
    QCOMPARE(saved.value("templates").toObject().size(), 1);
    QCOMPARE(saved.value("instances").toArray().size(), 2);
    QVERIFY(!saved.contains("commands"));
    fixture.tc.call("tc.protocol.open", request);
    const auto after = call("test.spec.preflight", args).value("preflight").toObject();
    QVERIFY2(after.value("errors").toArray().isEmpty(), QJsonDocument(after).toJson().constData());
    const auto oldSteps = before.value("frozen_steps").toArray();
    const auto newSteps = after.value("frozen_steps").toArray();
    QCOMPARE(oldSteps.size(), steps.size());
    QCOMPARE(newSteps.size(), steps.size());
    for (int i = 0; i < steps.size(); ++i) {
      const auto original = oldSteps[i].toObject().value("compiled_commands").toArray().at(0).toObject();
      const auto restored = newSteps[i].toObject().value("compiled_commands").toArray().at(0).toObject();
      QCOMPARE(restored.value("command_id"), definitions[i].toObject().value("command_id"));
      QCOMPARE(restored.value("dependency").toObject().value("protocol_resource_id").toString(), protocol);
      QCOMPARE(restored.value("parameters"), original.value("parameters"));
      QCOMPARE(restored.value("payload_sha256"), original.value("payload_sha256"));
      QCOMPARE(restored.value("wire_sha256"), original.value("wire_sha256"));
    }
    QCOMPARE(fixture.sentCount, 0);
  }

  void specialCommandDraftPreflight() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const QStringList kinds{"parameter_injection", "telemetry_replacement"};
    const QStringList keys{"参数注入数据", "遥测替换数据"};
    const QStringList encoded{"0012FEFF", "E3010000AB12000000040000000C"};
    const auto protocolId = ResourceScope::id("tc-source", "");
    QJsonArray definitions, steps;
    for (int i = 0; i < 2; ++i) {
      const auto id = QString("TC-S%1").arg(i);
      const QJsonObject field{{"name", keys[i]}, {"type", "raw"}, {"input_type", "原码"},
        {"output_type", "值"}, {"input_mode", "raw"}, {"required", true}, {"byte_order", "big"}};
      definitions.append(QJsonObject{{"command_id", id}, {"name", id}, {"target_type", "standard"},
        {"format", QJsonObject{{"packet_id", "16 01"}, {"packet_control", "C0 00"}, {"packet_type", "20"}}},
        {"metadata", QJsonObject{{kinds[i], true}}}, {"parameters", QJsonArray{field}}});
      const QJsonObject entry = i == 0
        ? QJsonObject{{"field", QJsonObject{{"code", "0012"}, {"type", "int16"}, {"little", true}}}, {"value", "-2"}}
        : QJsonObject{{"address", "AB12"}, {"length", "4"}, {"offset", "12"}};
      const QJsonObject special{{"kind", kinds[i]}, {i == 0 ? "items" : "rows", QJsonArray{entry}}};
      const QJsonObject payload{{"command_source", "protocol_command"}, {"protocol_resource_id", protocolId},
        {"command_id", id}, {"parameters", QJsonObject{{keys[i], encoded[i]}}}, {"special_command", special}};
      steps.append(QJsonObject{{"step_id", id}, {"step_kind", "COMMAND"}, {"step_name", id}, {"payload", payload}});
    }
    QFile file(fixture.directory.filePath("special.json"));
    QVERIFY(file.open(QIODevice::WriteOnly));
    QVERIFY(file.write(QJsonDocument(QJsonObject{{"commands", definitions}}).toJson()) > 0);
    file.close();
    auto sources = fixture.scope.value("sources").toArray();
    sources.append(QJsonObject{{"id", "tc-source"}, {"modelId", "test-model"}, {"resourceKind", "tc_protocol"},
      {"type", "file"}, {"absolutePath", file.fileName()}});
    fixture.scope["sources"] = sources;
    const auto request = fixture.arguments({{"protocolResourceId", protocolId}});
    fixture.tc.call("tc.protocol.open", request);
    const auto list = fixture.tc.call("tc.command.list", request).value("commands").toArray();
    QCOMPARE(list.size(), 2);
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const QJsonObject spec{{"specification_id", "special-spec"}, {"name", "Special"}, {"steps", steps}};
    const auto draft = call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    QJsonObject args{{"specificationId", "special-spec"}, {"expectedRevision", draft.value("revision")}};
    const auto check = call("test.spec.preflight", args).value("preflight").toObject();
    QVERIFY2(check.value("errors").toArray().isEmpty(), QJsonDocument(check).toJson().constData());
    const auto frozen = check.value("frozen_steps").toArray();
    QCOMPARE(frozen.size(), 2);
    for (int i = 0; i < 2; ++i) {
      QCOMPARE(list[i].toObject().value("specialKind").toString(), kinds[i]);
      const auto payload = steps[i].toObject().value("payload").toObject();
      QCOMPARE(draft.value("steps").toArray()[i].toObject().value("payload").toObject().value("special_command"), payload.value("special_command"));
      auto query = request;
      query["commandId"] = payload.value("command_id");
      query["parameters"] = payload.value("parameters");
      auto expected = fixture.tc.call("tc.command.preview", query).value("hex").toString().remove(' ').toUpper();
      QVERIFY(expected.contains(encoded[i]));
      const auto compiled = frozen[i].toObject().value("compiled_commands").toArray();
      QCOMPARE(compiled.size(), 1);
      QCOMPARE(compiled.first().toObject().value("command_payload_hex").toString().toUpper(), expected);
      const auto layouts = check.value("review_layouts").toObject();
      const auto command = compiled.first().toObject();
      QVERIFY(!command.contains("review_layout"));
      const auto key = layouts.value("byCommand").toObject().value(command.value("physical_step_id").toString()).toString();
      const auto map = layouts.value("maps").toObject().value(key).toObject();
      QVERIFY(!map.value("field_map").toArray().isEmpty());
      QCOMPARE(map.value("datagram_sizes").toArray().size(), command.value("datagram_count").toInt());
    }
    QCOMPARE(fixture.sentCount, 0);
  }

  void sceneFramePreflightChecksImportedHashAndSemantics() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto rid = ResourceScope::id("bin", "");
    const auto setMetadata = [&](const QString& target, const QString& semantics) {
      const QJsonObject meta{{"targetType", target}, {"payloadSemantics", semantics}};
      fixture.tc.call("tc.bin.metadata.update", fixture.arguments({{"resourceId", rid}, {"metadata", meta}}));
    };
    setMetadata("dynamics", "full_datagram");
    const auto hash = fixture.tc.call("tc.bin.verify", fixture.arguments({{"resourceId", rid}})).value("payloadHash");
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const QJsonObject frame{{"number", 2}, {"total", 2}, {"sha256", hash}};
    const QJsonObject payload{{"command_source", "bin"}, {"bin_resource_id", rid},
                              {"target_type", "dynamics"}, {"scene_frame", frame}};
    const QJsonObject dispatch{{"mode", "DELAY"}, {"anchor", "PREVIOUS_STEP"}, {"delay_ms", 5}};
    const QJsonObject step{{"step_id", "scene"}, {"step_kind", "COMMAND"}, {"step_name", "Scenario 2/2"},
                           {"payload", payload}, {"dispatch", dispatch}};
    const QJsonObject spec{{"specification_id", "scene-spec"}, {"name", "Scene"}, {"steps", QJsonArray{step}}};
    const auto draft = call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    const auto preflight = [&]() {
      return call("test.spec.preflight", {{"specificationId", "scene-spec"}, {"expectedRevision", draft.value("revision")}})
        .value("preflight").toObject();
    };
    const auto check = preflight();
    QVERIFY2(check.value("errors").toArray().isEmpty(), QJsonDocument(check).toJson().constData());
    const auto commands = check.value("frozen_steps").toArray().first().toObject().value("compiled_commands").toArray();
    QCOMPARE(commands.size(), 1);
    QCOMPARE(commands.first().toObject().value("wire_sha256"), hash);
    QCOMPARE(commands.first().toObject().value("semantics").toString(), QString("full_datagram"));
    setMetadata("dynamics", "command_payload");
    QVERIFY(!preflight().value("errors").toArray().isEmpty());
    setMetadata("standard", "full_datagram");
    QVERIFY(!preflight().value("errors").toArray().isEmpty());
    setMetadata("dynamics", "full_datagram");
    QFile binary(fixture.directory.filePath("payload.bin"));
    QVERIFY(binary.open(QIODevice::WriteOnly));
    QCOMPARE(binary.write("abc"), qint64(3));
    binary.close();
    QVERIFY(!preflight().value("errors").toArray().isEmpty());
    QCOMPARE(fixture.sentCount, 0);
  }

  void namedRouteSurvivesDraftAndPreflight() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const QString id = "e57cebfe-fa55-4882-bb8d-664216e5558d";
    const QJsonObject standard{{"host", "127.0.0.1"}, {"port", 50006}, {"enabled", true},
      {"targetType", "standard"}, {"mode", "simulation"}, {"wrapStandard", false}, {"revision", "r1"}};
    auto route = standard;
    route["interfaceId"] = id;
    route["interfaceName"] = "Bench";
    route["port"] = 50401;
    QJsonObject configuration{{"schemaVersion", 1}, {"standard", standard}, {"revision", "r1"}, {"routes", QJsonArray{route}}};
    fixture.scope["interfaceConfigurations"] = configuration;
    QVERIFY(QDir().mkpath(fixture.directory.filePath(".vtsuite")));
    QFile file(fixture.directory.filePath(".vtsuite/communications.json"));
    QVERIFY(file.open(QIODevice::WriteOnly));
    file.write(QJsonDocument(configuration).toJson());
    file.close();
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const QJsonObject payload{{"command_source", "bin"}, {"bin_resource_id", ResourceScope::id("bin", "")},
      {"target_type", "standard"}, {"interface_id", id}, {"interface_name", "Bench"}};
    const QJsonObject step{{"step_id", "first"}, {"step_kind", "COMMAND"}, {"step_name", "First"}, {"payload", payload}};
    const QJsonObject spec{{"specification_id", "route-spec"}, {"name", "Route"}, {"steps", QJsonArray{step}}};
    const auto draft = call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    QJsonObject args{{"specificationId", "route-spec"}, {"expectedRevision", draft.value("revision")}};
    const auto check = call("test.spec.preflight", args).value("preflight").toObject();
    QVERIFY2(check.value("errors").toArray().isEmpty(), QJsonDocument(check).toJson().constData());
    const auto frozen = check.value("frozen_steps").toArray().first().toObject().value("compiled_commands").toArray();
    QCOMPARE(frozen.size(), 1);
    const auto endpoint = frozen.first().toObject().value("interface_snapshot").toObject();
    QCOMPARE(endpoint.value("interfaceId").toString(), id);
    QCOMPARE(endpoint.value("port").toInt(), 50401);
    fixture.tc.checkFrozenForTesting(ResourceScope(fixture.arguments()), frozen.first().toObject(), true);
    // Existing dynamics metadata identifies the input, not the new transport.
    const auto rid = ResourceScope::id("bin", "");
    const QJsonObject meta{{"targetType", "dynamics"}, {"payloadSemantics", "command_payload"}};
    fixture.tc.call("tc.bin.metadata.update", fixture.arguments({{"resourceId", rid}, {"metadata", meta}}));
    const auto command = fixture.tc.previewForTesting(fixture.arguments({{"resourceId", rid}, {"interfaceId", id}}));
    QCOMPARE(command.value("interface_snapshot").toObject(), endpoint);
    QCOMPARE(command.value("target_type").toString(), QString("dynamics"));
    QCOMPARE(command.value("wire_hex").toString(), QString("010203"));
    fixture.tc.checkFrozenForTesting(ResourceScope(fixture.arguments()), command, true);
    // Missing legacy dynamics binding must not silently bind to the available route.
    QVERIFY_EXCEPTION_THROWN(fixture.tc.previewForTesting(fixture.arguments({{"resourceId", rid}, {"targetType", "dynamics"}})), RuntimeError);
    configuration["routes"] = QJsonArray{};
    fixture.scope["interfaceConfigurations"] = configuration;
    QVERIFY(file.open(QIODevice::WriteOnly));
    file.write(QJsonDocument(configuration).toJson());
    file.close();
    QVERIFY_EXCEPTION_THROWN(fixture.tc.checkFrozenForTesting(ResourceScope(fixture.arguments()), command, true), RuntimeError);
    QVERIFY(!call("test.spec.preflight", args).value("preflight").toObject().value("errors").toArray().isEmpty());
    QCOMPARE(fixture.sentCount, 0);
  }

  void unassignedDraftAndSplitBindingNeverUseFallbacks() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, const QJsonObject& args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const auto save = [&](const QString& id, const QJsonObject& payload) {
      const QJsonObject step{{"step_id", "cmd"}, {"step_name", "Send"}, {"step_kind", "COMMAND"}, {"payload", payload}};
      const QJsonObject spec{{"specification_id", id}, {"name", id}, {"steps", QJsonArray{step}}};
      call("test.spec.saveDraft", {{"specification", spec}});
    };
    const auto check = [&](const QString& id) {
      return call("test.spec.preflight", {{"specificationId", id}}).value("preflight").toObject();
    };
    QJsonObject payload{{"command_source", "bin"}, {"bin_resource_id", ResourceScope::id("bin", "")},
      {"target_type", "standard"}};
    save("legacy", payload);
    const auto before = check("legacy");
    QVERIFY(before.value("errors").toArray().isEmpty());
    const auto old = before.value("frozen_steps").toArray().first().toObject().value("compiled_commands").toArray().first().toObject();
    payload["interface_id"] = "";
    save("unassigned", payload);
    QCOMPARE(check("unassigned").value("errors").toArray().first().toObject().value("code").toString(), QString("INVALID_INTERFACE"));

    const QString id = "e57cebfe-fa55-4882-bb8d-664216e5558d";
    const QJsonObject endpoint{{"host", "127.0.0.1"}, {"port", 50403}, {"enabled", true}, {"targetType", "standard"},
      {"interfaceId", id}, {"interfaceName", "Bench"}, {"mode", "simulation"}, {"wrapStandard", false}};
    const QJsonObject split{{"schemaVersion", 3}, {"revision", "r3"}, {"endpoints", QJsonArray{endpoint}}};
    const auto bytes = QJsonDocument(split).toJson();
    QFile file(fixture.directory.filePath(".vtsuite/communications.json"));
    QVERIFY(file.open(QIODevice::WriteOnly));
    QCOMPARE(file.write(bytes), bytes.size());
    file.close();
    const auto digest = QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
    fixture.scope["interfaceConfigurations"] = QJsonObject{{"routes", QJsonArray{endpoint}}, {"revision", "r3"}, {"fileSha256", digest}};
    QVERIFY(!check("legacy").value("errors").toArray().isEmpty());
    QVERIFY_EXCEPTION_THROWN(fixture.tc.checkFrozenForTesting(ResourceScope(fixture.arguments()), old, true), RuntimeError);
    payload["interface_id"] = id;
    save("named", payload);
    const auto after = check("named");
    QVERIFY2(after.value("errors").toArray().isEmpty(), QJsonDocument(after).toJson().constData());
    const auto current = after.value("frozen_steps").toArray().first().toObject().value("compiled_commands").toArray().first().toObject();
    QCOMPARE(current.value("wire_hex"), old.value("wire_hex"));
    QCOMPARE(current.value("interface_snapshot").toObject().value("interfaceId").toString(), id);
    fixture.tc.checkFrozenForTesting(ResourceScope(fixture.arguments()), current, true);
    QVERIFY(file.open(QIODevice::Append));
    QCOMPARE(file.write(" "), qint64(1));
    file.close();
    QCOMPARE(check("named").value("errors").toArray().first().toObject().value("code").toString(), QString("INTERFACE_CHANGED"));
    QVERIFY_EXCEPTION_THROWN(fixture.tc.checkFrozenForTesting(ResourceScope(fixture.arguments()), current, true), RuntimeError);
    QCOMPARE(fixture.sentCount, 0);
  }

  void approvalKeepsBinsInSnapshotOnly() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto call = [&](const QString& method, QJsonObject args) {
      const auto params = fixture.arguments(args);
      return specs.call(method, params, ResourceScope(params));
    };
    const QJsonObject payload{{"command_source", "bin"}, {"bin_resource_id", ResourceScope::id("bin", "")}};
    const QJsonObject step{{"step_id", "first"}, {"step_kind", "COMMAND"}, {"step_name", "First"}, {"payload", payload}};
    const QJsonObject spec{{"specification_id", "spec-old"}, {"name", "Example / test"}, {"steps", QJsonArray{step}}};
    const auto draft = call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    const QDir drafts(fixture.directory.filePath("测试细则"));
    const QDir old(fixture.directory.filePath(".vtsuite/testing/drafts"));
    QVERIFY(!old.exists());
    QVERIFY(QDir().mkpath(old.path()));
    const auto files = drafts.entryList({"*.vtspec.json"}, QDir::Files);
    QCOMPARE(files.size(), 1);
    QVERIFY(files.first().startsWith("Example _ test_"));
    const auto legacy = old.filePath("spec-old.vtspec.json");
    QVERIFY(QFile::rename(drafts.filePath(files.first()), legacy));
    QJsonObject args{{"specificationId", "spec-old"}, {"expectedRevision", draft.value("revision")}};
    QCOMPARE(call("test.spec.get", args).value("specification").toObject(), draft);
    const auto pending = call("test.spec.submitReview", args).value("specification").toObject();
    QVERIFY(!QFileInfo::exists(legacy));
    args["expectedRevision"] = pending.value("revision");
    const auto check = call("test.spec.preflight", args).value("preflight").toObject();
    QVERIFY2(check.value("errors").toArray().isEmpty(), QJsonDocument(check).toJson().constData());
    QVERIFY(!QFileInfo::exists(fixture.directory.filePath("指令")));
    const auto review = call("test.publish.review", args);
    args["bindingMessage"] = review.value("bindingMessage");
    const auto published = call("test.publish.approve", fixture.signedArgs(args)).value("publication").toObject();
    QVERIFY(check.value("review_layouts").isObject());
    QCOMPARE(published.value("review_layouts"), check.value("review_layouts"));
    QCOMPARE(published.value("frozen_steps"), check.value("frozen_steps"));
    QVERIFY(!published.contains("bin_directory"));
    QVERIFY(!QFileInfo::exists(fixture.directory.filePath("指令")));
    QCOMPARE(drafts.entryList({"*.vtspec.json"}, QDir::Files).size(), 1);
    const auto frozen = published.value("frozen_steps").toArray().first().toObject();
    QCOMPARE(frozen.value("compiled_commands").toArray().first().toObject()
      .value("command_payload_hex").toString(), QString("010203"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void storedProfileRunsGloballyAndInDisjointPhases() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto protocolId = ResourceScope::id("tm-src", "");
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", protocolId}}));
    const auto saved = fixture.tm.call("tm.monitor.save", fixture.arguments({{"profile", monitoringProfile(QJsonArray{
      monitoringRule("global"), monitoringRule("whole"), monitoringRule("disabled", false)})}}));
    const auto savedProfile = saved.value("profile").toObject();
    const auto profileId = savedProfile.value("profile_id").toString();
    QVERIFY(!profileId.isEmpty());

    const auto step = [](const QString& id, int delayMs) {
      return QJsonObject{{"step_id", id}, {"step_name", id}, {"step_kind", "TEXT"},
        {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "STEP_STARTED"}, {"delay_ms", delayMs}}}};
    };
    const QJsonArray steps{step("first", 100), step("first-end", 0), step("gap", 1200), step("second", 400)};
    const auto guard = [](const QString& start, const QString& end, const QString& rule = "whole") {
      return QJsonObject{{"start_step_id", start}, {"end_step_id", end}, {"rule_id", rule}, {"violation_action", "ALARM"}};
    };
    const auto preflight = [&](const QString& id, const QJsonArray& guards) {
      const auto draft = QJsonObject{{"specification_id", id}, {"name", id}, {"steps", steps},
        {"monitoring_snapshot", QJsonObject{{"profile_id", profileId}, {"step_scoped_guards", guards}}}};
      TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
      const auto save = fixture.arguments({{"specification", draft}});
      specs.call("test.spec.saveDraft", save, ResourceScope(save));
      const auto check = fixture.arguments({{"specificationId", id}});
      return specs.call("test.spec.preflight", check, ResourceScope(check)).value("preflight").toObject();
    };
    const auto scopeError = [](const QJsonObject& check) {
      return check.value("errors").toArray().first().toObject().value("code").toString();
    };
    QCOMPARE(scopeError(preflight("overlap", QJsonArray{guard("first", "first-end"), guard("first-end", "second")})),
      QStringLiteral("TEST_MONITORING_INTERVAL_OVERLAP"));
    QCOMPARE(scopeError(preflight("disabled-rule", QJsonArray{guard("first", "first-end", "disabled")})),
      QStringLiteral("TEST_MONITORING_RULE_INVALID"));

    const auto check = preflight("phase-draft", QJsonArray{guard("first", "first-end"), guard("second", "second")});
    QCOMPARE(check.value("errors").toArray(), QJsonArray{});
    const auto snapshot = check.value("monitoring_snapshot").toObject();
    QCOMPARE(snapshot.value("profile").toObject(), savedProfile);
    fixture.publication["monitoring_snapshot"] = snapshot;
    fixture.publication["specification"] = QJsonObject{{"name", "Phases"}, {"steps", steps}};
    const auto arguments = fixture.pubArgs({{"selectedSteps", QJsonArray{"first", "gap", "second"}}});
    const auto runId = fixture.call("test.judge.start", arguments).value("run").toObject().value("runId").toString();
    QVERIFY(!runId.isEmpty());
    const auto phaseEvents = [&](const QString& kind) {
      QStringList phases;
      for (const auto& value : fixture.state(runId).value("monitorEvents").toArray()) {
        const auto event = value.toObject();
        if (event.value("kind") == kind && event.value("test_monitor_scope") == "PHASE")
          phases.append(event.value("phase_start_step_id").toString());
      }
      return phases;
    };
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("stepId").toString(), QStringLiteral("gap"), 3000);
    QCOMPARE(phaseEvents("SESSION_COMPLETED"), QStringList{"first"});
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("stepId").toString(), QStringLiteral("second"), 3000);
    QCOMPARE(fixture.sample("02"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("PASS"), 3000);
    const QStringList expectedPhases{"first", "second"};
    QCOMPARE(phaseEvents("SESSION_STARTED"), expectedPhases);
    QCOMPARE(phaseEvents("SESSION_COMPLETED"), expectedPhases);
    int globalStarts = 0;
    for (const auto& value : fixture.archives.last().toObject().value("monitorEvents").toArray()) {
      const auto event = value.toObject();
      QVERIFY(event.value("rule_id") != "disabled");
      if (event.value("kind") == "SESSION_STARTED" && event.value("test_monitor_scope") == "GLOBAL")
        ++globalStarts;
    }
    QCOMPARE(globalStarts, 1);
    QCOMPARE(fixture.sentCount, 0);
  }
  void multipleJudgesReceiveSameLoopbackMirror() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    QUdpSocket reserve;
    QVERIFY(reserve.bind(QHostAddress(QHostAddress::LocalHost), 0));
    const auto port = reserve.localPort();
    QUdpSocket probe;
    QCOMPARE(probe.writeDatagram(QByteArray("probe"), QHostAddress::LocalHost, port), 5);
    if (!reserve.hasPendingDatagrams() && !reserve.waitForReadyRead(500))
      QSKIP("This environment could bind and send UDP on loopback but did not deliver a plain Qt UDP probe.");
    reserve.close();
    QStringList ids;
    const auto arguments = fixture.pubArgs({{"mirror", QJsonObject{{"address", "127.0.0.1"}, {"port", port}}}});
    for (int i = 0; i < 3; ++i) ids.append(fixture.call("test.judge.start", arguments).value("run").toObject().value("runId").toString());
    QUdpSocket writer;
    QCOMPARE(writer.writeDatagram(QByteArray::fromHex("010203"), QHostAddress::LocalHost, port), 3);
    for (const auto& id : ids) QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 0);
  }
  void f0AnchorDefaultsToZeroWithoutPreset() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    auto specification = fixture.publication.value("specification").toObject();
    auto steps = specification.value("steps").toArray();
    steps.replace(1, QJsonObject{{"step_id", "tail"}, {"step_kind", "TEXT"}, {"step_name", "After F0"},
      {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "ANCHOR_F0"}, {"delay_ms", 1}}}});
    specification["steps"] = steps;
    fixture.publication["specification"] = specification;
    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 1);
  }
  void missingBaselineBlocksCommandDispatch() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    QUdpSocket reserve;
    QVERIFY(reserve.bind(QHostAddress::LocalHost, 0));
    const quint16 tmPort = reserve.localPort();
    reserve.close();
    const auto tmResourceId = ResourceScope::id("tm-src", "");
    QJsonObject tmScope = fixture.scope;
    tmScope["receiverConfigurations"] = QJsonObject{{"rx1", QJsonObject{
      {"id", "rx1"}, {"name", "rx1"}, {"listenAddress", "127.0.0.1"}, {"port", int(tmPort)}, {"enabled", true}
    }}};
    auto tmOpen = QJsonObject{{"modelId", "test-model"}, {"scope", tmScope}, {"resourceId", tmResourceId}};
    fixture.tm.call("tm.protocol.open", tmOpen);
    fixture.tm.call("tm.source.start", QJsonObject{{"modelId", "test-model"}, {"scope", tmScope},
      {"resourceId", tmResourceId}, {"configurationId", "rx1"}});

    auto specification = fixture.publication.value("specification").toObject();
    auto steps = specification.value("steps").toArray();
    auto send = steps.first().toObject();
    send["expectation"] = QJsonObject{{"atoms", QJsonArray{QJsonObject{
      {"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"op", "counter_increment"}, {"increment", 1}
    }}}};
    steps.replace(0, send);
    specification["steps"] = steps;
    fixture.publication["specification"] = specification;

    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(runId).value("failureCode").toString(), QStringLiteral("BASELINE_MISSING"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void enumDiagnosticSurvivesArchive() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    QFile file(fixture.directory.filePath("tm.json"));
    QVERIFY(file.open(QIODevice::WriteOnly));
    const QJsonObject field{{"id", "A"}, {"name", "工作状态"}, {"dataType", "UInt8"}, {"streamPosition", 0},
      {"declaredLength", 1}, {"enumMapping", QJsonObject{{"1", "待机"}, {"2", "就绪"}}}};
    const QJsonObject protocol{{"schemaVersion", "2.0"}, {"protocolId", "test-tm"}, {"protocolName", "Test TM"},
      {"telemetry", QJsonArray{field}}};
    QVERIFY(file.write(QJsonDocument(protocol).toJson()) > 0);
    file.close();
    const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"op", "enum_equal"},
      {"value", 1}, {"enum_label", "待机"}};
    fixture.setOfflineStep({{"step_id", "check"}, {"step_kind", "VERDICT"},
      {"expectation", QJsonObject{{"atoms", QJsonArray{atom}}, {"timeout_ms", 150}}}});
    QCOMPARE(fixture.sample("02"), 1);
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("FAIL"), 3000);
    const auto evidence = [](const QJsonObject& run) {
      return run.value("steps").toArray().first().toObject().value("diagnostics").toArray().first().toObject();
    };
    const auto actual = evidence(fixture.state(id));
    QCOMPARE(actual.value("telemetryName").toString(), QStringLiteral("工作状态"));
    QCOMPARE(actual.value("actualDisplay").toString(), QStringLiteral("就绪（2）"));
    QCOMPARE(actual.value("criterionState").toString(), QStringLiteral("FALSE"));
    QCOMPARE(actual.value("target").toInt(), 1);
    TestRecords records;
    const ResourceScope scope(fixture.arguments());
    records.archive(scope, fixture.archives.first().toObject(), fixture.publication);
    QCOMPARE(evidence(records.call("test.record.get", {{"runId", id}}, scope)), actual);
    QCOMPARE(fixture.sentCount, 0);
  }
  void expectationTimingPreflight() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    const auto check = [&](const QString& id, QJsonValue timeout) {
      auto expectation = equalsOneGroup();
      expectation["stable_for_ms"] = 20000;
      expectation["timeout_ms"] = timeout;
      const QJsonObject step{{"step_id", "check"}, {"step_name", "Check"}, {"step_kind", "VERDICT"}, {"expectation", expectation}};
      fixture.setOfflineStep(step);
      auto draft = fixture.publication.value("specification").toObject();
      draft["specification_id"] = id;
      draft["name"] = id;
      const auto save = fixture.arguments({{"specification", draft}});
      specs.call("test.spec.saveDraft", save, ResourceScope(save));
      const auto params = fixture.arguments({{"specificationId", id}});
      return specs.call("test.spec.preflight", params, ResourceScope(params)).value("preflight").toObject().value("errors").toArray();
    };
    QCOMPARE(check("missing-limit", QJsonValue::Undefined), QJsonArray{});
    QCOMPARE(check("zero-limit", 0), QJsonArray{});
    QCOMPARE(check("finite-limit", 30000), QJsonArray{});
    for (const auto limit : {-1.0, 1.5, 15000.0}) {
      const auto errors = check(QString("invalid-%1").arg(int(limit + 2)), limit);
      QVERIFY(!errors.isEmpty());
      QCOMPARE(errors.first().toObject().value("code").toString(), QStringLiteral("TEST_EXPECTATION_TIME_INVALID"));
    }
  }
  void expectationWaitLimit_data() {
    QTest::addColumn<int>("limitMs");
    QTest::newRow("omitted") << -1;
    QTest::newRow("unlimited") << 0;
    QTest::newRow("finite") << 150;
  }
  void expectationWaitLimit() {
    QFETCH(int, limitMs);
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto expectation = equalsOneGroup();
    expectation["stable_for_ms"] = 100;
    if (limitMs >= 0) expectation["timeout_ms"] = limitMs;
    fixture.setOfflineStep({{"step_id", "check"}, {"step_kind", "VERDICT"}, {"expectation", expectation}});
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    if (limitMs > 0) {
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("FAIL"), 3000);
      QCOMPARE(fixture.state(id).value("abnormals").toArray().first().toObject().value("code").toString(),
        QStringLiteral("EXPECTATION_TIMEOUT"));
    } else {
      QTRY_VERIFY_WITH_TIMEOUT(fixture.state(id).value("elapsedMs").toInteger() >= 200, 3000);
      QCOMPARE(fixture.state(id).value("status").toString(), QStringLiteral("RUNNING"));
      QCOMPARE(fixture.sample("01"), 1);
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 3000);
      QVERIFY(fixture.state(id).value("steps").toArray().first().toObject().value("stableElapsedMs").toInteger() >= 100);
    }
    QCOMPARE(fixture.sentCount, 0);
  const auto rows = fixture.events.query("test-model", {{"category","verdict"}}).value("events").toArray();
    QCOMPARE(rows.size(), 1);
    const auto row = rows.first().toObject();
    QCOMPARE(row.value("runId").toString(), id);
    QCOMPARE(row.value("status").toString(), limitMs > 0 ? QStringLiteral("STEP_FAILED") : QStringLiteral("STEP_PASSED"));
    QCOMPARE(row.value("details").toObject().value("test_monitor_scope").toString(), QStringLiteral("STEP"));
    QCOMPARE(fixture.events.query("test-model", {{"category","alert"}}).value("events").toArray().size(), limitMs > 0 ? 1 : 0);
  }

  void continuousCriteriaObserveInterveningBatches_data() {
    QTest::addColumn<QString>("phase");
    QTest::newRow("expectation") << QStringLiteral("EXPECTATION");
    QTest::newRow("dispatch") << QStringLiteral("DISPATCH");
    QTest::newRow("post-monitor") << QStringLiteral("POST_MONITOR");
  }
  void continuousCriteriaObserveInterveningBatches() {
    QFETCH(QString, phase);
    Fixture fixture;
    QVERIFY(fixture.setup());
    const int stableMs = phase == "EXPECTATION" ? 3000 : 240;
    auto group = equalsOneGroup();
    group["stable_for_ms"] = stableMs;
    group["max_age_ms"] = 60000;
    QJsonObject step{{"step_id", "check"}, {"step_kind", "TEXT"}};
    auto args = fixture.pubArgs();
    if (phase == "EXPECTATION") {
      step["step_kind"] = "VERDICT";
      step["expectation"] = group;
    } else if (phase == "DISPATCH") {
      step["dispatch"] = QJsonObject{{"mode", "CONDITION"}, {"criteria_group", group}};
    } else {
      args["endStrategy"] = QJsonObject{{"mode", "UNTIL_CONDITION"},
        {"criteriaGroup", equalsOneGroup()}, {"stableForMs", stableMs}};
    }
    fixture.setOfflineStep(step);
    QCOMPARE(fixture.sample("01"), 1);
    const auto id = fixture.call("test.judge.start", args).value("run").toObject().value("runId").toString();
    const auto stabilizing = [&] {
      const auto run = fixture.state(id);
      if (phase == "POST_MONITOR") return run.value("postMonitorPhase") == "STABILIZING";
      const auto rows = run.value("currentStep").toObject().value("diagnostics").toArray();
      return !rows.isEmpty() && rows.last().toObject().value("reason") == "WAITING_STABILITY";
    };
    QTRY_VERIFY_WITH_TIMEOUT(stabilizing(), 3000);

    // Hold the runner thread across its original deadline. The TM worker
    // processes a one-frame violation and recovery between two runner ticks.
    QTest::qSleep(stableMs / 2);
    QCOMPARE(fixture.sample("00"), 1);
    QElapsedTimer recovery;
    recovery.start();
    QCOMPARE(fixture.sample("01"), 1);
    QTest::qSleep(stableMs / 2 + 10);
    fixture.runner.serviceDue();
    QCOMPARE(fixture.state(id).value("status").toString(), QStringLiteral("RUNNING"));
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 5000);
    QVERIFY(recovery.elapsed() >= stableMs);
    if (phase == "EXPECTATION") {
      const auto evidence = fixture.state(id).value("steps").toArray().first().toObject().value("judgement").toObject();
      QVERIFY(evidence.value("firstViolationNs").toString().toLongLong() > 0);
      const auto extrema = evidence.value("extrema").toArray().first().toObject();
      QCOMPARE(extrema.value("min").toInt(-1), 0);
      QCOMPARE(extrema.value("last").toInt(-1), 1);
    }
    QCOMPARE(fixture.sentCount, 0);
  }

  void continuousCriteriaDetectStaleGapBeforeRefresh() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto group = equalsOneGroup();
    // Allow the worker to start even on a busy CI host. The exact 150 ms
    // expiry boundary is covered with a controlled clock in the TM suite.
    group["stable_for_ms"] = 1200;
    group["max_age_ms"] = 1000;
    fixture.setOfflineStep({{"step_id", "check"}, {"step_kind", "VERDICT"}, {"expectation", group}});
    QCOMPARE(fixture.sample("01"), 1);
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    const auto row = [&] { return fixture.state(id).value("currentStep").toObject(); };
    QTRY_COMPARE_WITH_TIMEOUT(row().value("verdict").toString(), QStringLiteral("TRUE"), 3000);
    // The old value expired before the fresh one replaced it. Both are true.
    QTest::qSleep(1250);
    QCOMPARE(fixture.sample("01"), 1);
    fixture.runner.serviceDue();
    QCOMPARE(fixture.state(id).value("status").toString(), QStringLiteral("RUNNING"));
    QTRY_COMPARE_WITH_TIMEOUT(row().value("verdict").toString(), QStringLiteral("INDETERMINATE"), 3000);
    QCOMPARE(row().value("diagnostics").toArray().first().toObject().value("reason").toString(), QStringLiteral("STALE"));
    QCOMPARE(row().value("stableElapsedMs").toInt(-1), 0);
    fixture.call("test.judge.stop", {{"runId", id}});
  }

  void continuousCriteriaRejectProtocolGap() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto group = equalsOneGroup();
    group["stable_for_ms"] = 240;
    fixture.setOfflineStep({{"step_id", "check"}, {"step_kind", "VERDICT"}, {"expectation", group}});
    QCOMPARE(fixture.sample("01"), 1);
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("currentStep").toObject().value("verdict").toString(),
                              QStringLiteral("TRUE"), 3000);
    const auto args = fixture.arguments({{"resourceId", ResourceScope::id("tm-src", "")}});
    fixture.tm.call("tm.protocol.close", args);
    fixture.tm.call("tm.protocol.open", args);
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(id).value("failureCode").toString(), QStringLiteral("VERDICT_STREAM_GAP"));
  }

  void receiverRestartInvalidatesWaterlineAndContinuity() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto group = equalsOneGroup();
    group["stable_for_ms"] = 500;
    fixture.setOfflineStep({{"step_id", "check"}, {"step_kind", "VERDICT"}, {"expectation", group}});
    QCOMPARE(fixture.sample("01"), 1);
    // Bind only an ephemeral loopback port. No datagrams or commands are sent.
    QUdpSocket probe;
    QVERIFY(probe.bind(QHostAddress::LocalHost, 0));
    fixture.scope["receiverConfigurations"] = QJsonObject{{"rx", QJsonObject{
      {"id", "rx"}, {"listenAddress", "127.0.0.1"}, {"port", int(probe.localPort())}, {"enabled", true}}}};
    probe.close();
    const auto args = fixture.arguments({{"resourceId", ResourceScope::id("tm-src", "")}, {"configurationId", "rx"}});
    const auto checkpoint = [&] { return fixture.tm.call("tm.testing.checkpoint", args); };
    fixture.tm.call("tm.source.start", args);
    const auto initial = checkpoint();
    QVERIFY(initial.value("listening").toBool());
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("currentStep").toObject().value("verdict").toString(),
                              QStringLiteral("TRUE"), 3000);
    fixture.tm.call("tm.source.stop", args);
    const auto stopped = checkpoint();
    QVERIFY(!stopped.value("listening").toBool());
    fixture.tm.call("tm.source.stop", args);
    QCOMPARE(checkpoint().value("receiverEpoch"), stopped.value("receiverEpoch"));
    fixture.tm.call("tm.source.start", args);
    const auto restarted = checkpoint();
    QVERIFY(restarted.value("listening").toBool());
    QCOMPARE(restarted.value("generation"), initial.value("generation"));
    QVERIFY(initial.value("receiverEpoch") != stopped.value("receiverEpoch"));
    QVERIFY(restarted.value("receiverEpoch") != stopped.value("receiverEpoch"));
    QVERIFY(restarted.value("receiverEpoch") != initial.value("receiverEpoch"));
    const QJsonObject context{{"waterline_generation", initial.value("generation")},
                              {"waterline_receiver_epoch", initial.value("receiverEpoch")}};
    QString code;
    try {
      fixture.tm.call("tm.testing.evaluate", fixture.arguments({{"criteria", group.value("atoms")}, {"context", context}}));
    } catch (const RuntimeError& error) { code = error.code; }
    QCOMPARE(code, QStringLiteral("TELEMETRY_CHANGED"));
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(id).value("failureCode").toString(), QStringLiteral("VERDICT_STREAM_GAP"));
    QCOMPARE(fixture.sentCount, 0);
    fixture.tm.call("tm.source.stop", args);
  }

  void continuousCriteriaPreserveGroupAndPointSemantics() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto group = equalsOneGroup();
    auto zero = group.value("atoms").toArray().first().toObject();
    zero["value"] = 0;
    group["logic"] = "OR";
    group["atoms"] = QJsonArray{zero, group.value("atoms").toArray().first()};
    group["stable_for_ms"] = 200;
    fixture.setOfflineStep({{"step_id", "check"}, {"step_kind", "VERDICT"}, {"expectation", group}});
    QCOMPARE(fixture.sample("01"), 1);
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("currentStep").toObject().value("verdict").toString(),
                              QStringLiteral("TRUE"), 3000);
    QTest::qSleep(120);
    QCOMPARE(fixture.sample("00"), 1);
    QTest::qSleep(90);
    fixture.runner.serviceDue();
    QCOMPARE(fixture.state(id).value("status").toString(), QStringLiteral("PASS"));

    fixture.setOfflineStep({{"step_id", "point"}, {"step_kind", "VERDICT"}, {"expectation", equalsOneGroup()}});
    QCOMPARE(fixture.sample("00"), 1);
    const auto point = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(point).value("currentStep").toObject().value("verdict").toString(),
                              QStringLiteral("FALSE"), 3000);
    QCOMPARE(fixture.sample("01"), 1);
    QCOMPARE(fixture.sample("00"), 1);
    QTest::qSleep(40);
    fixture.runner.serviceDue();
    QCOMPARE(fixture.state(point).value("status").toString(), QStringLiteral("RUNNING"));
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(point).value("status").toString(), QStringLiteral("PASS"), 3000);
  }

  void expectationAndDispatchExtendedTiming() {
    QVERIFY(TestingRunner::validExpectationTiming({{"start_delay_ms", 100}, {"stable_for_ms", 100},
      {"after_condition_delay_ms", 50}, {"timeout_ms", 300}, {"max_age_ms", 5000}}));
    QVERIFY(!TestingRunner::validExpectationTiming({{"start_delay_ms", 150}, {"stable_for_ms", 100}, {"timeout_ms", 200}}));
    QVERIFY(!TestingRunner::validExpectationTiming({{"start_delay_ms", 100}, {"timeout_ms", 100}}));
    QVERIFY(!TestingRunner::validExpectationTiming({{"max_age_ms", 0}}));
    QVERIFY(!TestingRunner::validExpectationTiming({{"after_condition_delay_ms", -1}}));

    Fixture fixture;
    QVERIFY(fixture.setup());
    auto trigger = equalsOneGroup();
    trigger["stable_for_ms"] = 80;
    auto expectation = equalsOneGroup();
    expectation["start_delay_ms"] = 80;
    expectation["after_condition_delay_ms"] = 60;
    expectation["timeout_ms"] = 2000;
    fixture.setOfflineStep({
      {"step_id", "timed"},
      {"step_kind", "VERDICT"},
      {"dispatch", QJsonObject{{"mode", "CONDITION"}, {"anchor", "PREVIOUS_STEP"}, {"timeout_ms", 2000}, {"criteria_group", trigger}}},
      {"expectation", expectation},
    });
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 3000);
    QVERIFY(fixture.state(id).value("elapsedMs").toInteger() >= 180);
  }

  void repeatedAlarmsAreDistinctInTheRunTimeline() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", ResourceScope::id("tm-src", "")}}));
    fixture.publication["specification"] = QJsonObject{{"name","Monitor only"},{"steps", QJsonArray{}}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    fixture.publication["monitoring_snapshot"] = QJsonObject{{"profile", monitoringProfile(QJsonArray{monitoringRule("height")})}};
    const auto id = fixture.call("test.judge.start", fixture.pubArgs({{"endStrategy",QJsonObject{{"mode","MANUAL"}}}}))
      .value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("activePhase").toString(), QStringLiteral("POST_MONITOR"), 3000);
    for (const auto hex : {"01","11","12","01","11","01"}) QCOMPARE(fixture.sample(hex), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("abnormals").toArray().size(), 2, 3000);
    fixture.call("test.run.finishMonitoring", {{"runId", id}});
    for (const auto category : {"business","alert","verdict"}) {
      const auto events = fixture.events.query("test-model", {{"category",category}}).value("events").toArray();
      int alarms = 0, recoveries = 0;
      QSet<QString> identities;
      for (const auto& item : events) {
        const auto event = item.toObject();
        QVERIFY(event.value("type") != "test.run.abnormal");
        if (event.value("status") == "ALARM_STARTED") ++alarms;
        else if (event.value("status") == "ALARM_RECOVERED") ++recoveries;
        else continue;
        QCOMPARE(event.value("runId").toString(), id);
        const auto detail = event.value("details").toObject();
        QCOMPARE(detail.value("rule_name").toString(), QStringLiteral("height"));
        identities.insert(detail.value("event_id").toString());
      }
      QCOMPARE(alarms, 2);
      QCOMPARE(recoveries, 2);
      QCOMPARE(identities.size(), 4);
    }
    QCOMPARE(fixture.sentCount, 0);
  }

  void observedCommandWaitHasIndependentLimit() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    auto spec = fixture.publication.value("specification").toObject();
    auto command = spec.value("steps").toArray().first().toObject();
    command["expectation"] = QJsonObject{{"timeout_ms", 0}};
    spec["steps"] = QJsonArray{command};
    fixture.publication["specification"] = spec;
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_VERIFY_WITH_TIMEOUT(fixture.state(id).value("elapsedMs").toInteger() >= 100, 3000);
    QCOMPARE(fixture.state(id).value("activePhase").toString(), QStringLiteral("WAIT_COMMAND"));
    fixture.call("test.judge.stop", {{"runId", id}});
    QCOMPARE(fixture.sentCount, 0);
  }
  void endStrategyTimingAndQueue() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    fixture.setOfflineStep({{"step_id", "note"}, {"step_kind", "TEXT"}});
    QJsonObject strategy{{"mode", "UNTIL_CONDITION"}, {"criteriaGroup", equalsOneGroup()}};
    const auto item = fixture.call("test.queue.add", fixture.pubArgs({{"sendCommands", false},
      {"endStrategy", strategy}})).value("item").toObject();
    const auto queued = item.value("queueItemId");
    for (const auto* key : {"startDelayMs", "stableForMs", "afterConditionDelayMs"}) {
      QCOMPARE(item.value("endStrategy").toObject().value(key).toInteger(-1), 0);
      for (const auto invalid : {-1.0, 0.5, 604800001.0}) {
        auto bad = strategy;
        bad[key] = invalid;
        QCOMPARE(fixture.failure("test.queue.updateSelection", {{"queueItemId", queued}, {"endStrategy", bad}}),
          QStringLiteral("INVALID_END_STRATEGY"));
      }
    }
    strategy["startDelayMs"] = 200;
    strategy["timeoutMs"] = 200;
    QCOMPARE(fixture.failure("test.queue.updateSelection", {{"queueItemId", queued}, {"endStrategy", strategy}}),
      QStringLiteral("INVALID_END_STRATEGY"));
    strategy["stableForMs"] = 200;
    strategy["timeoutMs"] = 399;
    QCOMPARE(fixture.failure("test.queue.updateSelection", {{"queueItemId", queued}, {"endStrategy", strategy}}),
      QStringLiteral("INVALID_END_STRATEGY"));
    strategy["timeoutMs"] = 1000;
    strategy["afterConditionDelayMs"] = 900;
    fixture.call("test.queue.updateSelection", {{"queueItemId", queued}, {"endStrategy", strategy}});
    QCOMPARE(fixture.sample("01"), 1);
    const auto run = fixture.call("test.judge.start", {{"queueItemId", queued}}).value("run").toObject();
    const auto id = run.value("runId").toString();
    for (const auto* key : {"startDelayMs", "stableForMs", "afterConditionDelayMs", "timeoutMs"})
      QCOMPARE(run.value("endStrategy").toObject().value(key), strategy.value(key));
    const auto phase = [&] { return fixture.state(id).value("postMonitorPhase").toString(); };
    QTRY_COMPARE_WITH_TIMEOUT(phase(), QStringLiteral("START_DELAY"), 3000);
    QVERIFY(fixture.state(id).value("postMonitorRemainingMs").toInteger() > 0);
    QTRY_COMPARE_WITH_TIMEOUT(phase(), QStringLiteral("STABILIZING"), 3000);
    QVERIFY(fixture.state(id).value("postMonitorElapsedMs").toInteger() >= 200);
    QVERIFY(fixture.state(id).contains("postMonitorStableElapsedMs"));
    QCOMPARE(fixture.sample("00"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(phase(), QStringLiteral("WAITING_CONDITION"), 3000);
    QVERIFY(!fixture.state(id).contains("postMonitorStableElapsedMs"));
    const auto retryAt = fixture.state(id).value("postMonitorElapsedMs").toInteger();
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(phase(), QStringLiteral("AFTER_CONDITION_DELAY"), 3000);
    QVERIFY(fixture.state(id).value("postMonitorElapsedMs").toInteger() >= retryAt + 199);
    QVERIFY(fixture.state(id).value("postMonitorRemainingMs").toInteger() > 0);
    QCOMPARE(fixture.sample("00"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 3000);
    QVERIFY(fixture.state(id).value("postMonitorElapsedMs").toInteger() >= retryAt + 1099);
    QCOMPARE(fixture.state(id).value("postMonitorRemainingMs").toInteger(-1), 0);
    const auto verdicts = fixture.events.query("test-model", {{"category","verdict"}}).value("events").toArray();
    QCOMPARE(verdicts.size(), 1);
    QCOMPARE(verdicts.first().toObject().value("status").toString(), QStringLiteral("END_TRIGGERED"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void endStrategyRejectsLateMatch() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    fixture.setOfflineStep({{"step_id", "note"}, {"step_kind", "TEXT"}});
    const QJsonObject strategy{{"mode", "UNTIL_CONDITION"}, {"criteriaGroup", equalsOneGroup()}, {"timeoutMs", 150}};
    const auto run = fixture.call("test.judge.start", fixture.pubArgs({{"endStrategy", strategy}})).value("run").toObject();
    const auto id = run.value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("postMonitorPhase").toString(), QStringLiteral("WAITING_CONDITION"), 3000);
    // Simulate the scheduler returning after the deadline with a newly true value.
    QTest::qSleep(180);
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(id).value("failureCode").toString(), QStringLiteral("POST_MONITOR_TIMEOUT"));
    const auto alarms = fixture.events.query("test-model", {{"category","alert"}}).value("events").toArray();
    QCOMPARE(alarms.size(), 1);
    QCOMPARE(alarms.first().toObject().value("status").toString(), QStringLiteral("STEP_FAILED"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void endDelayKeepsMonitoring() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    fixture.setOfflineStep({{"step_id", "note"}, {"step_kind", "TEXT"}});
    fixture.publication["monitoring_snapshot"] = QJsonObject{
      {"profile", monitoringProfile(QJsonArray{monitoringRule("global")})}};
    const QJsonObject strategy{{"mode", "UNTIL_CONDITION"}, {"criteriaGroup", equalsOneGroup()},
      {"timeoutMs", 0}, {"afterConditionDelayMs", 500}};
    const auto run = fixture.call("test.judge.start", fixture.pubArgs({{"endStrategy", strategy}})).value("run").toObject();
    const auto id = run.value("runId").toString();
    QCOMPARE(fixture.sample("01"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("postMonitorPhase").toString(), QStringLiteral("AFTER_CONDITION_DELAY"), 3000);
    QCOMPARE(fixture.sample("64"), 1);
    QTRY_VERIFY_WITH_TIMEOUT(fixture.state(id).value("monitorFailed").toBool(), 3000);
    QCOMPARE(fixture.state(id).value("status").toString(), QStringLiteral("RUNNING"));
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(id).value("failureCode").toString(), QStringLiteral("PROCESS_MONITOR_FAILED"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void triggerWaitLimit_data() {
    QTest::addColumn<int>("limitMs");
    QTest::newRow("omitted") << -1;
    QTest::newRow("unlimited") << 0;
    QTest::newRow("finite") << 50;
  }
  void triggerWaitLimit() {
    QFETCH(int, limitMs);
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto resource = ResourceScope::id("tm-src", "");
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", resource}}));
    const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"value_source", "ENGINEERING"},
      {"op", "equal"}, {"value", 1}};
    QJsonObject dispatch{{"mode", "CONDITION"}, {"criteria_group", QJsonObject{{"atoms", QJsonArray{atom}}}}};
    if (limitMs >= 0) dispatch["timeout_ms"] = limitMs;
    const QJsonObject step{{"step_id", "wait"}, {"step_name", "Wait"}, {"step_kind", "TEXT"}, {"dispatch", dispatch}};
    fixture.publication["specification"] = QJsonObject{{"name", "Trigger wait"}, {"steps", QJsonArray{step}}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    const auto runId = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    if (limitMs > 0) {
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
      QCOMPARE(fixture.state(runId).value("abnormals").toArray().first().toObject().value("code").toString(),
               QStringLiteral("DISPATCH_TIMEOUT"));
    } else {
      QTRY_VERIFY_WITH_TIMEOUT(fixture.state(runId).value("elapsedMs").toInteger() >= 100, 3000);
      QCOMPARE(fixture.state(runId).value("currentStep").toObject().value("phase").toString(), QStringLiteral("DISPATCH"));
      fixture.tm.call("tm.decode", fixture.arguments({{"resourceId", resource}, {"apply", true}, {"hex", "01"}}));
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("PASS"), 3000);
    }
    QCOMPARE(fixture.sentCount, 0);
  }
  void unpersistedEvidenceSurvivesCachePressure() {
    Fixture fixture;
    QVERIFY(fixture.setup(false));
    const auto start = [&] {
      return fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    };
    const auto id = start();
    fixture.failArchiveId = id;
    fixture.call("test.judge.stop", {{"runId", id}});
    const auto frozen = fixture.failedEvidence;
    QVERIFY(!frozen.isEmpty());
    QCOMPARE(fixture.state(id).value("archiveStatus").toString(), QStringLiteral("UNPERSISTED"));
    QVERIFY(fixture.state(id).value("archiveMessage").toString().contains("未持久化"));
    for (int i = 0; i < 66; ++i) {
      const auto next = start();
      fixture.call("test.judge.stop", {{"runId", next}});
    }
    QCOMPARE(fixture.state(id).value("archiveStatus").toString(), QStringLiteral("UNPERSISTED"));
    fixture.failArchiveId.clear();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("archiveStatus").toString(), QStringLiteral("ARCHIVED"), 8000);
    QCOMPARE(fixture.archives.size(), 67);
    QCOMPARE(fixture.archives.last().toObject(), frozen);
  }

  void missingTriggerBaselineUsesFirstFreshSample_data() {
    QTest::addColumn<bool>("stale");
    QTest::addColumn<bool>("burst");
    QTest::newRow("no-initial") << false << false;
    QTest::newRow("expired-group") << true << false;
    QTest::newRow("two-samples-between-polls") << false << true;
  }
  void missingTriggerBaselineUsesFirstFreshSample() {
    QFETCH(bool, stale);
    QFETCH(bool, burst);
    Fixture fixture;
    QVERIFY(fixture.setup());
    const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"op", "counter_increment"},
      {"value_source", "RAW"}, {"increment", 1}};
    const QJsonObject group{{"atoms", QJsonArray{atom}}, {"max_age_ms", 2000}};
    fixture.setOfflineStep({{"step_id", "count"}, {"step_kind", "TEXT"},
      {"dispatch", QJsonObject{{"mode", "CONDITION"}, {"timeout_ms", 0}, {"criteria_group", group}}}});
    if (stale) {
      fixture.tm.call("tm.decode", fixture.arguments({{"resourceId", ResourceScope::id("tm-src", "")},
        {"apply", true}, {"hex", "09"}, {"timestampNs", QString::number((QDateTime::currentMSecsSinceEpoch()-5000)*1000000LL)}}));
    }
    const auto id = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("currentStep").toObject().value("phase").toString(), QStringLiteral("DISPATCH"), 3000);
    QCOMPARE(fixture.sample("0A"), 1);
    if (!burst) {
      QTest::qWait(100);
      QCOMPARE(fixture.state(id).value("status").toString(), QStringLiteral("RUNNING"));
    }
    QCOMPARE(fixture.sample("0B"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(id).value("status").toString(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 0);
  }

  void counterTriggerRequiresANewSample() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto resource = ResourceScope::id("tm-src", "");
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", resource}}));
    const auto sample = [&](const QString& hex) {
      return fixture.tm.call("tm.decode", fixture.arguments({{"resourceId", resource}, {"apply", true}, {"hex", hex}})).value("decoded").toInt();
    };
    const auto step = [](const QString& mode) {
      const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"op", "counter_increment"},
        {"value_source", "RAW"}, {"increment_mode", mode}};
      return QJsonObject{{"step_id", mode}, {"step_name", mode}, {"step_kind", "TEXT"},
        {"dispatch", QJsonObject{{"mode", "CONDITION"}, {"timeout_ms", 0},
          {"criteria_group", QJsonObject{{"atoms", QJsonArray{atom}}}}}}};
    };
    fixture.publication["specification"] = QJsonObject{{"name", "Counter triggers"},
      {"steps", QJsonArray{step("none"), step("any")}}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    QCOMPARE(sample("FF"), 1);
    const auto runId = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    QTRY_VERIFY_WITH_TIMEOUT(fixture.state(runId).value("elapsedMs").toInteger() >= 100, 3000);
    QCOMPARE(fixture.state(runId).value("stepId").toString(), QStringLiteral("none"));
    QCOMPARE(sample("FF"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("stepId").toString(), QStringLiteral("any"), 3000);
    QCOMPARE(sample("02"), 1);
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 0);
  }
  void phaseBoundConditionClosesBeforePhaseExit() {
    Fixture f(false,false);
    QVERIFY(f.setup(false));
    auto wait = equalsOneGroup();
    f.setOfflineStep({{"step_id","wait"},{"phase_id","p"},{"step_kind","TEXT"},
      {"dispatch",QJsonObject{{"mode","CONDITION"},{"timeout_ms",4000},{"criteria_group",wait}}}});
    auto spec = f.publication.value("specification").toObject();
    spec["phases"] = QJsonArray{QJsonObject{{"phase_id","p"},{"name","Preparation"},
      {"enter",QJsonObject{{"mode","AFTER_PREVIOUS"}}},{"exit",QJsonObject{{"mode","STEPS_COMPLETED"}}}}};
    f.publication["specification"] = spec;
    auto rule = monitoringRule("watch");
    auto interval = rule.value("judgement_interval").toObject();
    interval["end"] = QJsonObject{{"type","CONDITION"},{"logic","AND"},{"criteria",QJsonArray{QJsonObject{
      {"criterion_id","end"},{"telemetry_id","A"},{"op","equal"},{"value",2},{"value_source","ENGINEERING"}}}}};
    rule["judgement_interval"] = interval;
    f.publication["monitoring_snapshot"] = QJsonObject{
      {"profile",monitoringProfile(QJsonArray{rule})},
      {"phaseBindings",QJsonObject{{"watch",QJsonObject{{"phase_id","p"},{"end_mode","CONDITION"}}}}}};
    const auto id=f.call("test.judge.start",f.pubArgs({{"sendCommands",false}})).value("run").toObject().value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(f.state(id).value("stepId").toString(),QString("wait"),1500);
    QCOMPARE(f.sample("03"),1);
    QCOMPARE(f.sample("02"),1);
    const auto ended = [&] {
      for (const auto& item : f.state(id).value("monitorEvents").toArray()) {
        const auto e = item.toObject();
        if (e.value("rule_id")=="watch" && e.value("kind")=="JUDGEMENT_CYCLE_ENDED"
            && e.value("evidence").toObject().value("cycle_end_reason")=="END_CONDITION_REACHED") return true;
      }
      return false;
    };
    QTRY_VERIFY_WITH_TIMEOUT(ended(),1500);
    QCOMPARE(f.state(id).value("phases").toArray().at(0).toObject().value("status").toString(),QString("ACTIVE"));
    QCOMPARE(f.sample("01"),1);
    QCOMPARE(f.awaitArchive().value("status").toString(),QString("PASS"));
    QCOMPARE(f.sentCount,0);
  }
  void phaseTimelineKeepsOneCrossPhaseCycle() {
    Fixture f(false,false);
    QVERIFY(f.setup(false));
    f.tm.call("tm.protocol.open", f.arguments({{"resourceId", ResourceScope::id("tm-src","")}}));
    const auto waitFor = [](int value) {
      auto group = equalsOneGroup();
      auto atom = group.value("atoms").toArray().first().toObject();
      atom["value"] = value;
      group["atoms"] = QJsonArray{atom};
      group["mode"] = "CONDITION";
      group["timeout_ms"] = 2500;
      return group;
    };
    QJsonArray phases, steps;
    for (int n=1;n<=3;++n) {
      const auto id = QString::number(n);
      phases.append(QJsonObject{{"phase_id",id},{"name",n==2?"B":"A"},{"enter",waitFor(n)},
                                {"exit",QJsonObject{{"mode","NEXT_PHASE"}}}});
      steps.append(QJsonObject{{"step_id",id},{"phase_id",id},{"step_kind","TEXT"},
        {"dispatch",QJsonObject{{"mode","CONDITION"},{"delay_ms",60},{"anchor","ANCHOR_PHASE"},{"criteria_group",waitFor(n+3)}}}});
    }
    f.publication["specification"] = QJsonObject{{"name","Timeline"},{"phases",phases},{"steps",steps}};
    f.publication["frozen_steps"] = QJsonArray{};
    f.publication["monitoring_snapshot"] = QJsonObject{
      {"profile",monitoringProfile(QJsonArray{monitoringRule("across")})},
      {"phaseBindings",QJsonObject{{"across",QJsonObject{{"phase_id","1"},{"end_mode","UNTIL_PHASE_END"},{"until_phase_id","3"}}}}}};
    const auto id=f.call("test.judge.start",f.pubArgs({{"sendCommands",false}})).value("run").toObject().value("runId").toString();
    auto state=[&](int n){return f.state(id).value("phases").toArray().at(n).toObject().value("status").toString();};
    QTRY_COMPARE_WITH_TIMEOUT(state(0),QString("WAITING_ENTER"),1500);
    QCOMPARE(f.sample("02"),1);
    QTest::qWait(30);
    QCOMPARE(state(1),QString("PENDING"));
    for(int i=0;i<3;i++){
      QTRY_COMPARE_WITH_TIMEOUT(state(i),QString("WAITING_ENTER"),1500);
      QCOMPARE(f.sample(QString("0%1").arg(i+1)),1);
      QTRY_COMPARE_WITH_TIMEOUT(state(i),QString("ACTIVE"),1000);
      // A distinct sample releases each step, so a slow test host cannot miss the active state.
      QCOMPARE(f.sample(QString("0%1").arg(i+4)),1);
    }
    const auto run=f.awaitArchive();
    QCOMPARE(run.value("status").toString(),QString("PASS"));
    const auto executed = run.value("steps").toArray();
    QCOMPARE(executed.size(), 3);
    for (int i = 0; i < 3; ++i)
      QCOMPARE(executed.at(i).toObject().value("phaseId").toString(), QString::number(i+1));
    int starts=0, ends=0;
    for(const auto& row:run.value("monitorEvents").toArray()){
      const auto e=row.toObject();
      if(e.value("rule_id")!="across") continue;
      QCOMPARE(e.value("phase_id").toString(),QString("1"));
      QCOMPARE(e.value("until_phase_id").toString(),QString("3"));
      if(e.value("kind")=="JUDGEMENT_CYCLE_STARTED") ++starts;
      if(e.value("kind")=="JUDGEMENT_CYCLE_ENDED") {
        ++ends;
        const auto evidence=e.value("evidence").toObject();
        QCOMPARE(evidence.value("result").toString(),QString("PASS"));
        QCOMPARE(evidence.value("cycle_end_reason").toString(),QString("TEST_COMPLETED"));
      }
    }
    QCOMPARE(starts,1); QCOMPARE(ends,1); QCOMPARE(f.sentCount,0);
  }
  void holdCompletion_data() {
    QTest::addColumn<QString>("scenario");
    QTest::addColumn<QString>("status");
    QTest::addColumn<QString>("result");
    QTest::addColumn<QString>("reason");
    QTest::newRow("normal") << QString("normal") << QString("PASS") << QString("PASS") << QString("TEST_COMPLETED");
    QTest::newRow("alarm") << QString("alarm") << QString("FAIL") << QString("FAIL") << QString("TEST_COMPLETED");
    QTest::newRow("recovered") << QString("recovered") << QString("FAIL") << QString("FAIL") << QString("TEST_COMPLETED");
    QTest::newRow("empty") << QString("empty") << QString("INCOMPLETE") << QString("INDETERMINATE") << QString("TEST_COMPLETED");
    QTest::newRow("stop") << QString("stop") << QString("STOPPED") << QString("STOPPED") << QString("OPERATOR_STOPPED");
    QTest::newRow("timeout") << QString("timeout") << QString("FAIL") << QString("INTERRUPTED") << QString("TEST_INTERRUPTED");
  }
  void holdCompletion() {
    QFETCH(QString,scenario);
    QFETCH(QString,status);
    QFETCH(QString,result);
    QFETCH(QString,reason);
    Fixture f(false,false);
    QVERIFY(f.setup(false));
    f.setOfflineStep({{"step_id","note"},{"step_kind","TEXT"}});
    f.publication["monitoring_snapshot"] = QJsonObject{
      {"profile",monitoringProfile(QJsonArray{monitoringRule("watch")})}};
    const QJsonObject end = scenario == "timeout"
      ? QJsonObject{{"mode","UNTIL_CONDITION"},{"criteriaGroup",equalsOneGroup()},{"timeoutMs",350}}
      : QJsonObject{{"mode","MANUAL"}};
    const auto run = f.call("test.judge.start",f.pubArgs({{"sendCommands",false},{"endStrategy",end}})).value("run").toObject();
    const auto id = run.value("runId").toString();
    QTRY_COMPARE_WITH_TIMEOUT(f.state(id).value("activePhase").toString(),QString("POST_MONITOR"),1500);
    if (scenario != "empty") QCOMPARE(f.sample("02"),1);
    if (scenario == "alarm" || scenario == "recovered") {
      QCOMPARE(f.sample("20"),1);
      QTRY_VERIFY_WITH_TIMEOUT(f.state(id).value("monitorFailed").toBool(),1500);
      if (scenario == "recovered") QCOMPARE(f.sample("02"),1);
    }
    if (scenario != "timeout")
      f.call(scenario == "stop" ? "test.judge.stop" : "test.run.finishMonitoring",{{"runId",id}});
    const auto archived = f.awaitArchive();
    QCOMPARE(archived.value("status").toString(),status);
    QCOMPARE(f.state(id).value("status").toString(),status);
    int ends = 0;
    for (const auto& value : archived.value("monitorEvents").toArray()) {
      const auto event = value.toObject();
      if (event.value("kind") != "JUDGEMENT_CYCLE_ENDED") continue;
      const auto evidence = event.value("evidence").toObject();
      QCOMPARE(evidence.value("result").toString(),result);
      QCOMPARE(evidence.value("cycle_end_reason").toString(),reason);
      ++ends;
    }
    QCOMPARE(ends,1);
    QCOMPARE(f.sentCount,0);
  }
  void phaseExitTimeoutAndEarlyCutoff() {
    for(bool timeout:{false,true}){
      Fixture f(false,false);
      QVERIFY(f.setup(false));
      f.tm.call("tm.protocol.open", f.arguments({{"resourceId", ResourceScope::id("tm-src","")}}));
      auto exit=equalsOneGroup();
      exit["mode"]="CONDITION"; exit["timeout_ms"]=90;
      if(!timeout) exit=QJsonObject{{"mode","DURATION"},{"duration_ms",80}};
      const QJsonObject ph{{"phase_id","A"},{"name","A"},{"exit",exit}};
      const QJsonObject step{{"phase_id","A"},{"step_id","s"},{"step_kind","TEXT"},
        {"dispatch",QJsonObject{{"mode","DELAY"},{"delay_ms",400}}}};
      f.publication["specification"]=QJsonObject{{"name","Test"},{"phases",QJsonArray{ph}},{"steps",QJsonArray{step}}};
      f.publication["frozen_steps"]=QJsonArray{};
      f.call("test.judge.start",f.pubArgs({{"sendCommands",false}}));
      const auto run=f.awaitArchive();
      QCOMPARE(run.value("status").toString(),QString("FAIL"));
      QCOMPARE(run.value("failureCode").toString(),timeout?QString("PHASE_EXIT_TIMEOUT"):QString("PHASE_ENDED_EARLY"));
      QCOMPARE(f.sentCount,0);
    }
  }
  void offlineSamplesFollowPhaseBoundaries() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto resource = ResourceScope::id("tm-src", "");
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", resource}}));
    // Each step waits for a unique telemetry value. No sleep or network delivery
    // is needed to ensure the sample reaches the intended monitoring interval.
    const auto step = [](const QString& id, int value) {
      const QJsonObject atom{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"}, {"value_source", "ENGINEERING"},
        {"op", "equal"}, {"value", value}};
      return QJsonObject{{"step_id", id}, {"step_name", id}, {"step_kind", "TEXT"},
        {"dispatch", QJsonObject{{"mode", "CONDITION"}, {"criteria_group", QJsonObject{{"atoms", QJsonArray{atom}}}}}}};
    };
    const auto guard = [](const QString& id) {
      return QJsonObject{{"start_step_id", id}, {"end_step_id", id}, {"rule_id", "phase"}, {"violation_action", "ABORT_TEST"}};
    };
    fixture.publication["specification"] = QJsonObject{{"name", "Phase boundaries"},
      {"steps", QJsonArray{step("first", 1), step("gap", 2), step("last", 3)}}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    fixture.publication["monitoring_snapshot"] = QJsonObject{
      {"profile", monitoringProfile(QJsonArray{monitoringRule("global"), monitoringRule("phase"), monitoringRule("disabled", false)})},
      {"step_scoped_guards", QJsonArray{guard("first"), guard("last")}}};
    const auto runId = fixture.call("test.judge.start", fixture.pubArgs()).value("run").toObject().value("runId").toString();
    const auto inject = [&](const QString& hex) {
      return fixture.tm.call("tm.decode", fixture.arguments({{"resourceId", resource}, {"apply", true}, {"hex", hex}})).value("decoded").toInt();
    };
    const auto alarms = [&](const QString& ruleId) {
      QStringList result;
      for (const auto& value : fixture.state(runId).value("monitorEvents").toArray()) {
        const auto event = value.toObject();
        if (event.value("kind") != "ALARM_STARTED" || event.value("rule_id") != ruleId) continue;
        result.append(event.value("test_monitor_scope").toString() + "/" + event.value("phase_start_step_id").toString());
      }
      return result;
    };
    const QStringList ids{"first", "gap", "last"};
    for (int i = 0; i < ids.size(); ++i) {
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("stepId").toString(), ids.at(i), 3000);
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("currentStep").toObject().value("phase").toString(), QStringLiteral("DISPATCH"), 3000);
      QCOMPARE(inject("64"), 1);
      QTRY_COMPARE_WITH_TIMEOUT(alarms("global").size(), i + 1, 3000);
      QCOMPARE(alarms("phase").size(), i == 2 ? 2 : 1);
      QCOMPARE(inject(QString("0%1").arg(i + 1)), 1);
    }
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
    QCOMPARE(fixture.state(runId).value("failureCode").toString(), QStringLiteral("PROCESS_MONITOR_FAILED"));
    QCOMPARE(alarms("global"), (QStringList{"GLOBAL/", "GLOBAL/", "GLOBAL/"}));
    QCOMPARE(alarms("phase"), (QStringList{"PHASE/first", "PHASE/last"}));
    QVERIFY(alarms("disabled").isEmpty());
    QCOMPARE(fixture.sentCount, 0);
  }
  void cachedViolationAbortsExecution_data() {
    QTest::addColumn<QString>("requirement");
    QTest::addColumn<bool>("violation");
    QTest::newRow("HOLD aborts during execution") << QStringLiteral("HOLD") << true;
    QTest::newRow("HOLD at limit passes") << QStringLiteral("HOLD") << false;
    QTest::newRow("REACH aborts at session end") << QStringLiteral("REACH") << true;
    QTest::newRow("REACH at limit passes") << QStringLiteral("REACH") << false;
  }
  void cachedViolationAbortsExecution() {
    QFETCH(QString, requirement);
    QFETCH(bool, violation);
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto resource = ResourceScope::id("tm-src", "");
    fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", resource}}));
    const auto sample = fixture.tm.call("tm.decode", fixture.arguments({
      {"resourceId", resource}, {"apply", true}, {"hex", violation ? "64" : "0a"}}));
    QCOMPARE(sample.value("decoded").toInt(), 1);
    // Active runs require a live listener. Seed the current value before binding
    // that listener, so no datagram ever needs to be sent or delivered.
    QUdpSocket reserve;
    QVERIFY(reserve.bind(QHostAddress::LocalHost, 0));
    const int port = reserve.localPort();
    reserve.close();
    auto receiverScope = fixture.scope;
    receiverScope["receiverConfigurations"] = QJsonObject{{"rx", QJsonObject{
      {"id", "rx"}, {"name", "rx"}, {"listenAddress", "127.0.0.1"}, {"port", port}, {"enabled", true}}}};
    fixture.tm.call("tm.source.start", QJsonObject{{"modelId", "test-model"}, {"scope", receiverScope},
      {"resourceId", resource}, {"configurationId", "rx"}});
    fixture.publication["monitoring_snapshot"] = QJsonObject{
      {"profile", monitoringProfile(QJsonArray{monitoringRule("global-abort", true, requirement, "ABORT_TEST")})}};
    const QJsonObject step{{"step_id", "check"}, {"step_kind", "TEXT"}, {"step_name", "Check"},
      {"require_manual_confirm", violation && requirement == "HOLD"}};
    fixture.publication["specification"] = QJsonObject{{"name", "Initial telemetry"}, {"steps", QJsonArray{step}}};
    fixture.publication["frozen_steps"] = QJsonArray{};
    const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
    const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
    const auto expected = violation ? QStringLiteral("FAIL") : QStringLiteral("PASS");
    QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), expected, 3000);
    const auto state = fixture.state(runId);
    QCOMPARE(state.value("failureCode").toString(), violation ? QStringLiteral("PROCESS_MONITOR_ABORT") : QString{});
    if (requirement == "REACH")
      QCOMPARE(state.value("steps").toArray().first().toObject().value("status").toString(), QStringLiteral("PASS"));
    QCOMPARE(fixture.sentCount, 0);
  }
  void wholeProfileAbortRuleAbortsExecution_data() {
    QTest::addColumn<bool>("atSessionEnd");
    QTest::newRow("holds during execution") << false;
    QTest::newRow("reach fails at finish") << true;
  }
  void wholeProfileAbortRuleAbortsExecution() {
    QFETCH(bool, atSessionEnd);
    try {
      Fixture fixture;
      QVERIFY(fixture.setup(true));
      QUdpSocket reserve;
      QVERIFY(reserve.bind(QHostAddress::LocalHost, 0));
      const quint16 tmPort = reserve.localPort();
      reserve.close();
      const auto tmResourceId = ResourceScope::id("tm-src", "");
      QJsonObject tmScope = fixture.scope;
      tmScope["receiverConfigurations"] = QJsonObject{{"rx1", QJsonObject{
        {"id", "rx1"}, {"name", "rx1"}, {"listenAddress", "127.0.0.1"}, {"port", int(tmPort)}, {"enabled", true}
      }}};
      fixture.tm.call("tm.protocol.open", QJsonObject{{"modelId", "test-model"}, {"scope", tmScope}, {"resourceId", tmResourceId}});
      fixture.tm.call("tm.source.start", QJsonObject{{"modelId", "test-model"}, {"scope", tmScope},
        {"resourceId", tmResourceId}, {"configurationId", "rx1"}});

      fixture.publication["monitoring_snapshot"] = QJsonObject{
        {"profile", monitoringProfile(QJsonArray{monitoringRule("r-abort", true, atSessionEnd ? "REACH" : "HOLD", "ABORT_TEST")})}
      };
      if (atSessionEnd) {
        const QJsonObject step{{"step_id", "end-check"}, {"step_kind", "TEXT"}, {"step_name", "End check"},
          {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "STEP_STARTED"}, {"delay_ms", 700}}}};
        fixture.publication["specification"] = QJsonObject{{"name", "Reach during run"}, {"steps", QJsonArray{step}}};
        fixture.publication["frozen_steps"] = QJsonArray{};
      }
      const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
      const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
      const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
      if (atSessionEnd)
        QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("currentStep").toObject().value("phase").toString(), QStringLiteral("DISPATCH"), 3000);
      else
        QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("WAITING_CONFIRMATION"), 3000);
      QUdpSocket writer;
      QCOMPARE(writer.writeDatagram(QByteArray::fromHex("64"), QHostAddress::LocalHost, tmPort), 1);
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
      QCOMPARE(fixture.state(runId).value("failureCode").toString(), QStringLiteral("PROCESS_MONITOR_ABORT"));
      if (atSessionEnd) {
        const auto rows = fixture.state(runId).value("steps").toArray();
        QCOMPARE(rows.first().toObject().value("status").toString(), QStringLiteral("PASS"));
      }
      QCOMPARE(fixture.sentCount, 0);
    } catch (const RuntimeError& e) {
      QFAIL(qPrintable(e.code + ": " + e.message));
    }
  }
  void zeroSendModeAndPostMonitorStrategies() {
    try {
      Fixture fixture;
      QVERIFY(fixture.setup(false));
      // 1) Zero-send queue item skips pure COMMAND step, never sends, and runs FIXED_DURATION post-monitor.
      const QJsonObject pureCmd{{"step_id", "pure-cmd"}, {"step_kind", "COMMAND"}, {"step_name", "Pure command"},
        {"dispatch", QJsonObject{{"mode", "IMMEDIATE"}}}};
      const QJsonObject noteStep{{"step_id", "note"}, {"step_kind", "TEXT"}, {"step_name", "After command"},
        {"dispatch", QJsonObject{{"mode", "IMMEDIATE"}}}};
      fixture.publication["specification"] = QJsonObject{{"name", "Zero-send flow"}, {"steps", QJsonArray{pureCmd, noteStep}}};
      fixture.publication["frozen_steps"] = QJsonArray{
        QJsonObject{{"step_id", "pure-cmd"}, {"compiled_commands", QJsonArray{
          QJsonObject{{"physical_step_id", "p1"}, {"command_id", "CMD1"}, {"wire_hex", "aa55"}, {"command_payload_hex", "aa55"}, {"semantics", "command_payload"}}
        }}}
      };
      const auto added = fixture.call("test.queue.add", fixture.pubArgs({
        {"sendCommands", false},
        {"endStrategy", QJsonObject{{"mode", "FIXED_DURATION"}, {"durationSeconds", 0.25}}}
      }));
      const auto queueItemId = added.value("item").toObject().value("queueItemId").toString();
      QVERIFY(!queueItemId.isEmpty());
      QCOMPARE(added.value("item").toObject().value("sendCommands").toBool(), false);
      QCOMPARE(fixture.call("test.queue.list").value("queue").toArray().size(), 1);

      const auto started = fixture.call("test.judge.start", {{"queueItemId", queueItemId}});
      const auto runId = started.value("run").toObject().value("runId").toString();
      QCOMPARE(fixture.call("test.queue.list").value("queue").toArray().size(), 0);
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("activePhase").toString(), QStringLiteral("POST_MONITOR"), 3000);
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("PASS"), 3000);
      const auto rows = fixture.state(runId).value("steps").toArray();
      QCOMPARE(rows.at(0).toObject().value("status").toString(), QStringLiteral("SKIPPED"));
      QCOMPARE(rows.at(1).toObject().value("status").toString(), QStringLiteral("PASS"));
      QCOMPARE(fixture.sentCount, 0);

      // 2) Monitor-only (0 steps) spec enters POST_MONITOR (MANUAL) and finishes via test.run.finishMonitoring.
      const auto tmResourceId = ResourceScope::id("tm-src", "");
      fixture.tm.call("tm.protocol.open", fixture.arguments({{"resourceId", tmResourceId}}));
      fixture.publication["specification"] = QJsonObject{{"name", "Monitor only"}, {"steps", QJsonArray{}}};
      fixture.publication["frozen_steps"] = QJsonArray{};
      fixture.publication["monitoring_snapshot"] = QJsonObject{
        {"profile", monitoringProfile(QJsonArray{monitoringRule("m-only", true, "HOLD", "ALARM")})}
      };
      const auto monAdded = fixture.call("test.queue.add", fixture.pubArgs({
        {"sendCommands", false},
        {"endStrategy", QJsonObject{{"mode", "MANUAL"}}}
      }));
      const auto monRun = fixture.call("test.judge.start", {
        {"queueItemId", monAdded.value("item").toObject().value("queueItemId")}
      }).value("run").toObject();
      const auto monRunId = monRun.value("runId").toString();
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(monRunId).value("activePhase").toString(), QStringLiteral("POST_MONITOR"), 3000);
      QCOMPARE(fixture.state(monRunId).value("status").toString(), QStringLiteral("RUNNING"));
      QCOMPARE(fixture.sample("01"), 1);
      const auto finished = fixture.call("test.run.finishMonitoring", {{"runId", monRunId}}).value("run").toObject();
      QCOMPARE(finished.value("status").toString(), QStringLiteral("PASS"));
      QCOMPARE(fixture.sentCount, 0);

      // 3) Queue clear removes all pending items.
      fixture.call("test.queue.add", fixture.pubArgs({{"sendCommands", false}}));
      QCOMPARE(fixture.call("test.queue.list").value("queue").toArray().size(), 1);
      QCOMPARE(fixture.call("test.queue.clear").value("queue").toArray().size(), 0);
    } catch (const RuntimeError& e) {
      QFAIL(qPrintable(e.code + ": " + e.message));
    }
  }
  void foldersMoveDuplicatePreservePublications() {
    try {
      Fixture fixture;
      QVERIFY(fixture.setup(false));
      TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
      auto callSpec = [&](const QString& method, QJsonObject params = {}) {
        params = fixture.arguments(params);
        return specs.call(method, params, ResourceScope(params));
      };
      // Create folder and save draft into it.
      const auto created = callSpec("test.spec.folder.create", {{"folder", "单机开关"}});
      QVERIFY(created.value("folders").toArray().contains(QStringLiteral("单机开关")));
      const QJsonObject draftInput{
        {"schema_version", "2.0"}, {"specification_id", "spec-folder-1"}, {"name", "仅A开"},
        {"model_id", "test-model"}, {"version", "1.0"}, {"folder", "单机开关"},
        {"steps", QJsonArray{QJsonObject{{"step_id", "s1"}, {"sequence", 1}, {"step_kind", "TEXT"}, {"step_name", "步骤1"}}}}
      };
      const auto saved = callSpec("test.spec.saveDraft", {{"specification", draftInput}}).value("specification").toObject();
      QCOMPARE(saved.value("folder").toString(), QStringLiteral("单机开关"));

      // Submit, review, and publish while inside folder.
      const auto submitted = callSpec("test.spec.submitReview", {
        {"specificationId", "spec-folder-1"}, {"expectedRevision", saved.value("revision")}
      }).value("specification").toObject();
      QCOMPARE(submitted.value("folder").toString(), QStringLiteral("单机开关"));
      const auto reviewed = callSpec("test.publish.review", {
        {"specificationId", "spec-folder-1"}, {"expectedRevision", submitted.value("revision")}
      });
      const auto approved = callSpec("test.publish.approve", fixture.signedArgs({
        {"specificationId", "spec-folder-1"}, {"expectedRevision", submitted.value("revision")},
        {"bindingMessage", reviewed.value("bindingMessage")}
      })).value("publication").toObject();
      QCOMPARE(approved.value("publication_revision").toInt(), 1);

      // Duplicate draft into another folder.
      callSpec("test.spec.folder.create", {{"folder", "单机开关/备选"}});
      const auto dup = callSpec("test.spec.duplicate", {
        {"specificationId", "spec-folder-1"}, {"name", "仅B开"}, {"folder", "单机开关/备选"}
      }).value("specification").toObject();
      QVERIFY(dup.value("specification_id").toString() != "spec-folder-1");
      QCOMPARE(dup.value("name").toString(), QStringLiteral("仅B开"));
      QCOMPARE(dup.value("folder").toString(), QStringLiteral("单机开关/备选"));

      // Move original spec to a new folder and verify frozen publication is completely unaffected.
      callSpec("test.spec.folder.create", {{"folder", "已归档"}});
      const auto moved = callSpec("test.spec.move", {{"specificationId", "spec-folder-1"}, {"folder", "已归档"}});
      QCOMPARE(moved.value("folder").toString(), QStringLiteral("已归档"));
      const auto pubAgain = callSpec("test.publish.get", {{"specificationId", "spec-folder-1"}, {"publicationRevision", 1}}).value("publication").toObject();
      QCOMPARE(pubAgain.value("snapshot_sha256"), approved.value("snapshot_sha256"));

      // Empty folder can be removed, non-empty folder is rejected.
      bool blocked = false;
      try { callSpec("test.spec.folder.remove", {{"folder", "已归档"}}); }
      catch (const RuntimeError& e) { blocked = (e.code == "TEST_FOLDER_NOT_EMPTY"); }
      QVERIFY(blocked);
      callSpec("test.spec.folder.create", {{"folder", "空分类"}});
      QCOMPARE(callSpec("test.spec.folder.remove", {{"folder", "空分类"}}).value("deleted").toBool(), true);
    } catch (const RuntimeError& e) {
      QFAIL(qPrintable(e.code + ": " + e.message));
    }
  }
};
QTEST_GUILESS_MAIN(TestingRunnerTest)
#include "test_testing_runner.moc"
