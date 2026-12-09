#include "EventStore.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include "testing/TestingRunner.h"

#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QHostAddress>
#include <QJsonDocument>
#include <QMessageAuthenticationCode>
#include <QTemporaryDir>
#include <QTest>
#include <QUdpSocket>

using namespace vtsuite;

namespace {
struct Fixture {
  QTemporaryDir directory;
  QString secret = QString(64, 'x');
  int sentCount = 0;
  QByteArray lastWrite;
  QJsonArray archives;
  QJsonObject scope, publication;
  EventStore events{directory.path()};
  TcService tc{directory.path(), events, secret, false,
    [this](const QByteArray& bytes, const QString&, quint16, QString*) {
      ++sentCount;
      lastWrite = bytes;
      return bytes.size();
    }};
  TmService tm{directory.path()};
  TestingRunner runner{tc, tm, events, secret,
    [this](const ResourceScope& scope, const QJsonObject& params) {
      require(scope.modelId == "test-model" && params.value("specificationId") == "test-spec" && params.value("publicationRevision") == 1,
        "PUBLICATION_NOT_FOUND", "Unknown test publication");
      return publication;
    }, [this](const ResourceScope&, const QJsonObject& run, const QJsonObject&) { archives.append(run); return QJsonObject{}; }};

  bool setup(bool manual = true) {
    if (!directory.isValid()) return false;
    const auto path = directory.filePath("payload.bin");
    QFile binary(path);
    if (!binary.open(QIODevice::WriteOnly) || binary.write(QByteArray::fromHex("010203")) != 3) return false;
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
    const auto resourceId = ResourceScope::id("bin", "");
    auto params = arguments({{"resourceId", resourceId}, {"metadata", QJsonObject{{"targetType", "standard"}, {"payloadSemantics", "command_payload"}}}});
    tc.call("tc.bin.metadata.update", params);
    auto command = tc.previewForTesting(params);
    command["physical_step_id"] = "dispatch#cmd-0";
    const QJsonObject send{{"step_id", "dispatch"}, {"step_kind", "COMMAND"}, {"step_name", "Send"},
      {"require_manual_confirm", manual}, {"establishes_anchor", "T0"}};
    const QJsonObject tail{{"step_id", "tail"}, {"step_kind", "TEXT"}, {"step_name", "After T0"},
      {"dispatch", QJsonObject{{"mode", "DELAY"}, {"anchor", "ANCHOR_T0"}, {"delay_ms", 1}}}};
    const QJsonObject frozen{{"step_id", "dispatch"}, {"compiled_commands", QJsonArray{command}}};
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
  QString failure(const QString& method, const QJsonObject& params) {
    try { call(method, params); } catch (const RuntimeError& error) { return error.code; }
    return {};
  }
};
}

class TestingRunnerTest final : public QObject {
  Q_OBJECT
private slots:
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
    QCOMPARE(fixture.lastWrite.toHex(), QByteArray("010203"));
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
    QCOMPARE(fixture.failure("test.execute.reviewGrant", request), QStringLiteral("INVALID_GUARD_SELECTION"));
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
  void wholeProfileAbortRuleAbortsExecution() {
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
        {"profile", QJsonObject{
          {"document_type", "vtm.monitoring-profile"}, {"schema_version", "1.0"},
          {"profile_id", "whole-abort"}, {"name", "全程急停"}, {"version", "1.0"},
          {"groups", QJsonArray{QJsonObject{{"group_id", "g1"}, {"name", "常规"}, {"rules", QJsonArray{QJsonObject{
            {"rule_id", "r-abort"}, {"name", "过压急停"}, {"enabled", true}, {"severity", "CRITICAL"},
            {"alarm_action", "ABORT_TEST"}, {"alarm_direction", "WHEN_FALSE"},
            {"judgement_interval", QJsonObject{{"requirement", "HOLD"}, {"start", QJsonObject{{"type", "IMMEDIATE"}, {"logic", "AND"}, {"criteria", QJsonArray{}}}}, {"end", QJsonObject{{"type", "SESSION_END"}, {"logic", "AND"}, {"criteria", QJsonArray{}}}}}},
            {"assertion", QJsonObject{{"logic", "AND"}, {"criteria", QJsonArray{QJsonObject{
              {"criterion_id", "c1"}, {"telemetry_id", "A"}, {"op", "less_equal"}, {"value", 10}, {"value_source", "ENGINEERING"}
            }}}}}
          }}}}}}
        }}
      };
      const auto review = fixture.call("test.execute.reviewGrant", fixture.pubArgs());
      const auto start = fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
      const auto runId = fixture.call("test.execute.start", start).value("run").toObject().value("runId").toString();
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("WAITING_CONFIRMATION"), 3000);
      QUdpSocket writer;
      QCOMPARE(writer.writeDatagram(QByteArray::fromHex("64"), QHostAddress::LocalHost, tmPort), 1);
      QTRY_COMPARE_WITH_TIMEOUT(fixture.state(runId).value("status").toString(), QStringLiteral("FAIL"), 3000);
      QCOMPARE(fixture.state(runId).value("failureCode").toString(), QStringLiteral("PROCESS_MONITOR_ABORT"));
      QCOMPARE(fixture.sentCount, 0);
    } catch (const RuntimeError& e) {
      QFAIL(qPrintable(e.code + ": " + e.message));
    }
  }
};
QTEST_GUILESS_MAIN(TestingRunnerTest)
#include "test_testing_runner.moc"
