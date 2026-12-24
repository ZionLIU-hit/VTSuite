#include "EventStore.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include "testing/TestSpecifications.h"
#include "testing/TestingRunner.h"

#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QMessageAuthenticationCode>
#include <QTemporaryDir>
#include <QTest>

using namespace vtsuite;

namespace {
// No socket or external model. The injected writer records the exact bytes in memory.
struct Fixture {
  QTemporaryDir directory;
  QString secret = QString(64, 'x');
  int sentCount = 0;
  QByteArray lastWrite;
  QJsonObject scope;
  EventStore events{directory.path()};
  TcService tc{directory.path(), events, secret,
    [this](const QByteArray& bytes, const QString&, quint16, QString*) {
      ++sentCount;
      lastWrite = bytes;
      return bytes.size();
    }};
  TmService tm{directory.path()};

  bool setup() {
    if (!directory.isValid()) return false;
    scope = {{"modelId", "test-model"}, {"rootPath", directory.path()}, {"actor", QJsonObject{{"kind", "ui"}}}};
    const QJsonObject endpoint{{"host", "127.0.0.1"}, {"port", 50006}, {"enabled", true},
      {"mode", "simulation"}, {"wrapStandard", true}};
    auto other = endpoint;
    other["port"] = 50007;
    const QJsonObject profile{{"schemaVersion", 1}, {"revision", "test-legacy"},
      {"standard", endpoint}, {"dynamics", other}};
    scope["interfaceConfigurations"] = profile;
    if (!QDir().mkpath(directory.filePath(".vtsuite"))) return false;
    QFile settings(directory.filePath(".vtsuite/communications.json"));
    const auto settingsBytes = QJsonDocument(profile).toJson();
    if (!settings.open(QIODevice::WriteOnly) || settings.write(settingsBytes) != settingsBytes.size()) return false;
    settings.close();
    return true;
  }
  QJsonObject arguments(QJsonObject params = {}) const {
    params["modelId"] = "test-model";
    params["scope"] = scope;
    return params;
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
};
}

class CommandReviewTest : public QObject {
  Q_OBJECT
private slots:
  void firmwareBrowsingReusesOnlyTheVerifiedSelection() {
    Fixture f;
    QVERIFY(f.setup());
    const auto path = f.directory.filePath("working.out");
    const auto fixture = QFileInfo(__FILE__).dir().filePath("fixtures/firmware_fixture.elf");
    QVERIFY(QFile::copy(fixture, path));
    const auto rid = ResourceScope::id("fw", "");
    f.scope["sources"] = QJsonArray{QJsonObject{{"modelId", "test-model"}, {"id", "fw"},
      {"type", "file"}, {"absolutePath", path}}};
    const auto selection = f.tc.call("tc.firmware.select", f.arguments({{"firmwareResourceId", rid}}));
    const auto version = selection.value("version").toString();
    QVERIFY(!version.isEmpty());
    // A restarted runtime must warm its own table from the verified selection.
    TcService restarted(f.directory.path(), f.events, f.secret);
    const auto search = [&](const QString& query, int offset = 0, int limit = 100) {
      return restarted.call("tc.symbol.search", f.arguments({{"firmwareResourceId", rid},
          {"firmwareVersion", version}, {"query", query}, {"offset", offset}, {"limit", limit}}));
    };
    const auto status = [&] { return restarted.call("tc.firmware.status", f.arguments()).value("parseState").toString(); };
    QCOMPARE(status(), QStringLiteral("NOT_LOADED"));
    const auto first = search("Nav", 0, 1);
    QCOMPARE(status(), QStringLiteral("PARSED"));
    QVERIFY(first.value("total").toInt() > 1);
    QCOMPARE(first.value("nextOffset").toInt(), 1);
    const auto second = search("Nav", 1, 1);
    QCOMPARE(second.value("total"), first.value("total"));
    QVERIFY(first.value("symbols") != second.value("symbols"));
    const auto leaf = search(QStringLiteral("NavSensorCalib．theta0_sum［0］"));
    QCOMPARE(leaf.value("total").toInt(), 1);
    QCOMPARE(leaf.value("symbols").toArray().first().toObject().value("qualified_name").toString(),
        QStringLiteral("NavSensorCalib.theta0_sum[0]"));
    QCOMPARE(search("Nav").value("total"), first.value("total"));
    QCOMPARE(search("Nav missing_field").value("total").toInt(), 0);
    QCOMPARE(search("Nav").value("total"), first.value("total"));

    // An in-place edit with the same length and restored mtime cannot reuse old rows.
    QFile file(path);
    const auto mtime = QFileInfo(file).lastModified();
    QTest::qWait(20);
    QVERIFY(file.open(QIODevice::ReadWrite));
    QCOMPARE(file.write("X"), 1);
    QVERIFY(file.flush());
    QVERIFY(file.setFileTime(mtime, QFileDevice::FileModificationTime));
    file.close();
    for (auto method : {"tc.symbol.search", "tc.memory.write.preview", "tc.memory.dump.preview"}) {
      QString code;
      try { restarted.call(method, f.arguments({{"firmwareResourceId", rid}, {"query", "Nav"}})); }
      catch (const RuntimeError& error) { code = error.code; }
      QCOMPARE(code, QStringLiteral("FIRMWARE_CHANGED"));
    }
    QCOMPARE(f.sentCount, 0);
  }

  void localReviewRecordsOnlyConfirmedSendsWithTheReviewedFields() {
    Fixture fixture;
    QVERIFY(fixture.setup());
    const auto path = fixture.directory.filePath("protocol.json");
    QFile protocol(path);
    QVERIFY(protocol.open(QIODevice::WriteOnly));
    QVERIFY(protocol.write(R"json({"commands":[{"command_id":"TC-DEMO","name":"测试指令","category":"验证",
      "format":{"packet_id":"16 01","packet_control":"C0 00","packet_type":"20"},"target_type":"standard",
      "parameters":[{"name":"Mode","input_type":"uint8","output_type":"uint8","input_value":0},
                    {"name":"Value","input_type":"uint16","output_type":"uint16","byte_order":"little","input_value":0}]}]})json") > 0);
    protocol.close();
    auto sources = fixture.scope.value("sources").toArray();
    sources.append(QJsonObject{{"id","protocol"},{"modelId","test-model"},{"resourceKind","tc_protocol"},
                               {"type","file"},{"absolutePath",path}});
    fixture.scope["sources"] = sources;
    const auto call = [&](const QString& method, QJsonObject args) {
      return fixture.tc.call(method, fixture.arguments(args));
    };
    const auto page = [&] {
      return fixture.events.query("test-model", {{"category","send"}});
    };
    const auto rid = ResourceScope::id("protocol", "");
    call("tc.protocol.open", {{"protocolResourceId",rid}});
    const auto prepare = [&](const QString& id) {
      return call("tc.send.prepare", {{"requestId",id},{"protocolResourceId",rid},{"commandId","TC-DEMO"},
          {"parameters", QJsonObject{{"Mode",1},{"Value",513}}}}).value("request").toObject();
    };
    const auto confirm = [&](const QJsonObject& preview, const QString& decision) {
      return call("tc.send.confirm", fixture.signedArgs({{"requestId",preview.value("requestId")},
                   {"bindingMessage",preview.value("bindingMessage")},{"decision",decision}}));
    };
    const auto waiting = prepare("cancel");
    QCOMPARE(waiting.value("state").toString(), QStringLiteral("PENDING_AUTH"));
    QVERIFY(page().value("events").toArray().isEmpty());
    call("tc.command.abort", {{"requestId","cancel"}});
    QCOMPARE(page().value("cancelRevision").toInt(), 0);
    QCOMPARE(prepare("cancel").value("state").toString(), QStringLiteral("CANCELLED"));
    QCOMPARE(confirm(prepare("deny"), "deny").value("status").toString(), QStringLiteral("AUTH_REJECTED"));
    const auto preview = prepare("approve");
    const auto layout = preview.value("review_layout").toObject();
    const auto fields = layout.value("field_map").toArray();
    const auto wire = layout.value("wire_field_map").toArray();
    QVERIFY(!fields.isEmpty());
    QVERIFY(wire.size() > fields.size());
    QCOMPARE(wire.first().toObject().value("name").toString(), QStringLiteral("前缀"));
    QCOMPARE(wire.last().toObject().value("name").toString(), QStringLiteral("外层校验"));
    for (const auto& field : fields) {
      const auto value = field.toObject();
      bool found = false;
      for (const auto& part : wire) {
        const auto row = part.toObject();
        if (row.value("name") == value.value("name") && row.value("offset").toInt() == value.value("offset").toInt()+10
            && row.value("length") == value.value("length")) found = true;
      }
      QVERIFY(found);
    }
    QCOMPARE(fixture.sentCount, 0);
    QVERIFY(page().value("events").toArray().isEmpty());
    QCOMPARE(confirm(preview,"approve").value("status").toString(), QStringLiteral("LOCAL_UDP_WRITTEN"));
    QCOMPARE(confirm(preview,"approve").value("status").toString(), QStringLiteral("EXISTING_REQUEST"));
    QCOMPARE(fixture.sentCount, 1);
    QCOMPARE(fixture.lastWrite, QByteArray::fromHex(preview.value("hex").toString().toLatin1()));
    const auto rows = page().value("events").toArray();
    QCOMPARE(rows.size(), 2); // authorization and outcome for one confirmed request
    for (const auto& item : rows) {
      const auto row = item.toObject();
      QCOMPARE(row.value("requestId").toString(), QStringLiteral("approve"));
      QVERIFY(!row.value("details").toObject().contains("review_layout"));
      const auto details = fixture.events.describe("test-model",row.value("eventId").toString()).value("details").toObject();
      QCOMPARE(details.value("review_layout").toObject(), layout);
      QCOMPARE(details.value("hex"),preview.value("hex"));
    }
  }
  void unloadedMergedBinRemainsReviewableAndExecutable() {
    Fixture fixture; // Isolated model. Its TcService only writes into lastWrite.
    QVERIFY(fixture.setup());
    const auto library = fixture.directory.filePath("指令");
    const auto master = library + "/主控导出";
    const QString relative = "器上指令/sample.bin", batch = "VTC-SW-0123456789AB";
    const auto file = master + '/' + relative;
    const auto id = ResourceScope::id("library", batch + '/' + relative);
    const auto bytes = QByteArray::fromHex("001101ABCDEF");
    const auto write = [](const QString& path, const QByteArray& data) {
      QFile output(path);
      return output.open(QIODevice::WriteOnly) && output.write(data) == data.size();
    };
    QVERIFY(QDir().mkpath(QFileInfo(file).path()));
    QVERIFY(write(file, bytes));
    const QJsonObject control{{"function_id", 1}, {"interface_id", 2}, {"unit_id", 0}, {"node", "VXWORK"}};
    const QJsonObject binding{{"sunwise_control", control}, {"name", "样例"}, {"sha256", fileVersion(file)}};
    const QJsonObject entry{{"resource_id", "SW_XLSX_MENU_123"}, {"main_control_binding", binding},
                            {"binary_payload_semantics", "command_payload"}, {"target_type", "standard"}};
    const auto settings = master + "/bin-settings.json";
    QVERIFY(write(settings, QJsonDocument(QJsonObject{{"schema_version", "1.0"},
      {"bins", QJsonObject{{relative, entry}}}}).toJson()));
    QVERIFY(write(master + "/.vtc-master.json", QJsonDocument(QJsonObject{{"schemaVersion", 1},
      {"origins", QJsonObject{{relative, batch}}}, {"settingsSha256", fileVersion(settings)}}).toJson()));
    fixture.scope["sources"] = QJsonArray{QJsonObject{{"id", "library"}, {"modelId", "test-model"},
      {"resourceKind", "command_library"}, {"type", "directory"}, {"absolutePath", library}}};
    TestSpecifications specs(fixture.tc, fixture.tm, fixture.secret);
    TestingRunner runner(fixture.tc, fixture.tm, fixture.events, fixture.secret,
      [&](const ResourceScope& scope, const QJsonObject& args) { return specs.currentPublication(scope, args); });
    const auto call = [&](const QString& method, QJsonObject args = {}) {
      const auto params = fixture.arguments(args);
      if (method.startsWith("tc.")) return fixture.tc.call(method, params);
      if (method.startsWith("test.spec.") || method.startsWith("test.publish."))
        return specs.call(method, params, ResourceScope(params));
      return runner.call(method, params, ResourceScope(params));
    };

    const auto opened = call("tc.bin.workset.openFile", {{"resourceId", ResourceScope::id("library", "主控导出/" + relative)}});
    QCOMPARE(opened.value("resourceId").toString(), id);
    QCOMPARE(call("tc.bin.workset.list").value("total").toInt(), 1);
    const QJsonObject payload{{"command_source", "bin"}, {"bin_resource_id", id}};
    const QJsonObject step{{"step_id", "first"}, {"step_kind", "COMMAND"}, {"step_name", "Step"}, {"payload", payload}};
    const QJsonObject spec{{"specification_id", "test-spec"}, {"name", "Merged"}, {"steps", QJsonArray{step}}};
    const auto draft = call("test.spec.saveDraft", {{"specification", spec}}).value("specification").toObject();
    QVERIFY(!call("tc.bin.workset.clear").value("sourceFilesDeleted").toBool(true));
    QCOMPARE(call("tc.bin.workset.list").value("total").toInt(-1), 0);
    QCOMPARE(call("tc.bin.describe", {{"resourceId", id}}).value("state").toString(), QStringLiteral("REGISTERED"));
    QJsonObject args{{"specificationId", "test-spec"}, {"expectedRevision", draft.value("revision")}};
    const auto pending = call("test.spec.submitReview", args).value("specification").toObject();
    args["expectedRevision"] = pending.value("revision");
    const auto check = call("test.spec.preflight", args).value("preflight").toObject();
    QVERIFY2(check.value("errors").toArray().isEmpty(), QJsonDocument(check).toJson().constData());
    args["bindingMessage"] = call("test.publish.review", args).value("bindingMessage");
    const auto published = call("test.publish.approve", fixture.signedArgs(args)).value("publication").toObject();
    const auto frozen = published.value("frozen_steps").toArray().at(0).toObject();
    const auto command = frozen.value("compiled_commands").toArray().at(0).toObject();
    QCOMPARE(command.value("dependency").toObject().value("bin_resource_id").toString(), id);
    const auto grant = [&] {
      const auto review = call("test.execute.reviewGrant", fixture.pubArgs());
      return fixture.signedArgs({{"grantId", review.value("grantId")}, {"bindingMessage", review.value("bindingMessage")}});
    };
    const auto approval = grant();
    QCOMPARE(fixture.sentCount, 0);
    const auto run = call("test.execute.start", approval).value("run").toObject();
    const auto status = [&] {
      return call("test.run.snapshot", {{"runId", run.value("runId")}}).value("run").toObject().value("status").toString();
    };
    QTRY_COMPARE_WITH_TIMEOUT(status(), QStringLiteral("PASS"), 3000);
    QCOMPARE(fixture.sentCount, 1);
    QCOMPARE(fixture.lastWrite.mid(10, bytes.size()), bytes);
    const auto rows = fixture.events.query("test-model", {{"category","send"}}).value("events").toArray();
    QCOMPARE(rows.size(), 1);
    const auto details = fixture.events.describe("test-model", rows.first().toObject().value("eventId").toString())
                           .value("details").toObject();
    const auto layouts = published.value("review_layouts").toObject();
    const auto key = layouts.value("byCommand").toObject().value(command.value("physical_step_id").toString()).toString();
    const auto layout = details.value("review_layout").toObject();
    QVERIFY(!key.isEmpty());
    QCOMPARE(layout, layouts.value("maps").toObject().value(key).toObject());
    QCOMPARE(layout.value("field_map").toArray().size(), 2);
    QCOMPARE(layout.value("wire_field_map").toArray().at(4).toObject().value("name").toString(), QStringLiteral("B 令原码"));
    QCOMPARE(call("tc.bin.workset.list").value("total").toInt(-1), 0);

    // Unloading is allowed, but a real loss after operator review must block dispatch.
    const auto second = grant();
    QVERIFY(QFile::remove(file));
    QString error;
    try { call("test.execute.start", second); } catch (const RuntimeError& e) { error = e.code; }
    QCOMPARE(error, QStringLiteral("RESOURCE_NOT_FOUND"));
    QCOMPARE(fixture.sentCount, 1);
  }
};
QTEST_GUILESS_MAIN(CommandReviewTest)
#include "test_command_review.moc"
