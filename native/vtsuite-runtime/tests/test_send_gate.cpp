#include "TcService.h"
#include "RuntimeError.h"
#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QMessageAuthenticationCode>
#include <QSqlQuery>
#include <QTemporaryDir>
#include <QTest>
using namespace vtsuite;
class SendGateTest final : public QObject {
  Q_OBJECT
private slots:
  void offlineTargetSettingsDoNotEnableNetworkSending() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore events(temp.path());
    int writes = 0;
    const QString secret(64, 'a');
    TcService tc(temp.path(), events, secret, false,
      [&](const QByteArray&, const QString&, quint16, QString*) { ++writes; return qint64(-1); });
    const QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{}}};
    const QJsonObject config{{"host","192.0.2.1"},{"port",31000},{"mode","real"},{"enabled",true}};
    QJsonObject args{{"modelId","m"},{"scope",scope},{"targetType","standard"},
                     {"externalStorage",true},{"configuration",config}};
    const auto review = tc.call("tc.interface.review", args);
    QCOMPARE(review.value("status").toString(), QStringLiteral("REVIEW_REQUIRED"));
    const auto binding = review.value("bindingMessage").toString();
    QVERIFY(!binding.isEmpty());
    args["bindingMessage"] = binding;
    try { tc.call("tc.interface.update", args); QFAIL("a review is required"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, QStringLiteral("HUMAN_APPROVAL_REQUIRED")); }
    args["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(
      binding.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
    const auto saved = tc.call("tc.interface.update", args);
    QCOMPARE(saved.value("configuration").toObject().value("host").toString(), QStringLiteral("192.0.2.1"));
    QCOMPARE(tc.call("tc.interface.list", args).value("realSendingAllowed").toBool(true), false);
    QCOMPARE(writes, 0);
  }

  void namedRoutesStayBoundToFamilyAndRevision() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto file = temp.filePath("route.bin");
    { QFile out(file); QVERIFY(out.open(QIODevice::WriteOnly)); QCOMPARE(out.write("abc"), 3); }
    EventStore events(temp.path());
    int writes = 0;
    TcService tc(temp.path(), events, QString(64, 'a'), false,
      [&](const QByteArray& data, const QString&, quint16, QString*) { ++writes; return qint64(data.size()); });
    QJsonObject builtin{{"host","127.0.0.1"},{"port",50006},{"mode","simulation"},{"enabled",true},
      {"targetType","standard"},{"wrapStandard",true},{"standardEnvelope","zlq_eb90"},{"revision","v1"}};
    auto custom = builtin;
    custom["interfaceId"] = "e57cebfe-fa55-4882-bb8d-664216e5558d";
    custom["interfaceName"] = "Port B"; custom["port"] = 50402;
    custom["wrapStandard"] = false; custom.remove("revision");
    const QJsonObject source{{"id","src"},{"modelId","m"},{"resourceKind","command_library"},{"type","file"},{"absolutePath",file}};
    QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{source}}};
    auto useRoute = [&](const QJsonObject& route) {
      scope["interfaceConfigurations"] = QJsonObject{{"standard",builtin},{"routes",QJsonArray{route}}};
    };
    useRoute(custom);
    QJsonObject args{{"modelId","m"},{"scope",scope},{"resourceId",ResourceScope::id("src","")},
      {"metadata",QJsonObject{{"targetType","standard"},{"payloadSemantics","command_payload"}}}};
    tc.call("tc.bin.metadata.update", args);
    args["interfaceId"] = custom.value("interfaceId"); args["interfaceRevision"] = "v1";
    args["requestId"] = "route";
    const auto request = tc.call("tc.send.prepare", args).value("request").toObject();
    QCOMPARE(request.value("target").toObject().value("port").toInt(), 50402);
    QCOMPARE(request.value("target").toObject().value("revision").toString(), QStringLiteral("v1"));
    QCOMPARE(QByteArray::fromHex(request.value("hex").toString().toLatin1()), QByteArray("abc"));
    QVERIFY(QDir(temp.path()).mkdir(".vtsuite"));
    { QFile saved(temp.filePath(".vtsuite/communications.json")); QVERIFY(saved.open(QIODevice::WriteOnly));
      saved.write(QJsonDocument(QJsonObject{{"schemaVersion",1},{"revision","v1"},{"standard",builtin},
                                            {"routes",QJsonArray{custom}}}).toJson()); }
    QCOMPARE(tc.previewForTesting(args).value("interface_snapshot"), request.value("target"));
    auto reject = [&](const QString& expected) {
      args["scope"] = scope;
      try { tc.call("tc.send.prepare", args); QFAIL("Unexpected fallback to a default interface"); }
      catch (const RuntimeError& e) { QCOMPARE(e.code,expected); }
    };
    args["interfaceId"] = "missing"; reject("REQUEST_ID_CONFLICT");
    args["requestId"] = "unknown"; reject("INTERFACE_CHANGED");
    args["interfaceId"] = custom.value("interfaceId");
    args["interfaceRevision"] = "v0"; reject("INTERFACE_CHANGED");
    args["interfaceRevision"] = "v1";
    custom["targetType"] = "dynamics"; useRoute(custom); reject("INTERFACE_CHANGED");
    custom["targetType"] = "standard"; custom["enabled"] = false; useRoute(custom); reject("INTERFACE_DISABLED");
    custom["enabled"] = true; custom["mode"] = "real"; custom["host"] = "192.0.2.1"; useRoute(custom); reject("REAL_SENDING_DISABLED");
    QCOMPARE(writes, 0);
  }
  void envelopeLayoutsAreBoundToTheReviewedRequest() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto file = temp.filePath("physical.bin");
    const auto content = QByteArray::fromHex("010203");
    { QFile output(file); QVERIFY(output.open(QIODevice::WriteOnly)); QCOMPARE(output.write(content), content.size()); }
    const QString secret(64, 'a');
    EventStore events(temp.path());
    QList<QByteArray> writes;
    // No network socket: record precisely what would have been handed to UDP.
    TcService tc(temp.path(), events, secret, false, [&](const QByteArray& bytes, const QString&, quint16, QString*) {
      writes.append(bytes); return qint64(bytes.size());
    });
    const QJsonObject source{{"id", "source"}, {"modelId", "model"}, {"resourceKind", "command_library"}, {"type", "file"}, {"absolutePath", file}};
    const QJsonObject scope{{"modelId", "model"}, {"rootPath", temp.path()}, {"sources", QJsonArray{source}}};
    QJsonObject input{{"modelId", "model"}, {"scope", scope}, {"resourceId", ResourceScope::id("source", "")}, {"targetType", "standard"}};
    auto metadata = [&](const QString& semantics) {
      input["metadata"] = QJsonObject{{"targetType", "standard"}, {"payloadSemantics", semantics}};
      tc.call("tc.bin.metadata.update", input);
    };
    auto layout = [&](const QString& name, bool enabled = true) {
      QJsonObject config{{"wrapStandard", enabled}, {"standardPrefix", "AA77"}};
      if (!name.isEmpty()) config["standardEnvelope"] = name;
      input["configuration"] = config;
      return tc.call("tc.interface.update", input);
    };
    auto prepare = [&](const QString& id) {
      input["requestId"] = id;
      return tc.call("tc.send.prepare", input).value("request").toObject();
    };
    auto confirm = [&](const QJsonObject& request) {
      const auto binding = request.value("bindingMessage").toString();
      input["requestId"] = request.value("requestId");
      input["bindingMessage"] = binding;
      input["decision"] = "approve";
      input["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
      return tc.call("tc.send.confirm", input);
    };
    auto wire = [](const QJsonObject& record) { return QByteArray::fromHex(record.value("hex").toString().toLatin1()); };
    const auto zlq = QByteArray::fromHex("EB90EB901B0000000000000001000000010000005315200000001104010203B6030000");
    const auto dms = QByteArray::fromHex("EB90EB901B000000AA0001000000010000000000531520000000110401020360040000");
    metadata("command_payload");
    QCOMPARE(wire(prepare("fresh")), zlq);
    layout("eb65");
    QCOMPARE(wire(prepare("legacy")), QByteArray::fromHex("AA770000000B01010102030129"));
    layout("zlq_eb90");
    const auto before = prepare("before");
    QCOMPARE(wire(before), zlq);
    QCOMPARE(QByteArray::fromHex(before.value("commandHex").toString().toLatin1()), content);
    QCOMPARE(QByteArray::fromHex(tc.previewForTesting(input).value("wire_hex").toString().toLatin1()), zlq);
    layout("dms_eb90");
    try { confirm(before); QFAIL("layout change must invalidate the old authorization"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("INTERFACE_CHANGED")); }
    const auto after = prepare("after");
    QCOMPARE(wire(after), dms);
    QCOMPARE(writes.size(), 0);
    QCOMPARE(confirm(after).value("status").toString(), QStringLiteral("LOCAL_UDP_WRITTEN"));
    QCOMPARE(writes.size(), 1);
    QCOMPARE(writes.first(), dms);
    metadata("full_datagram");
    QCOMPARE(wire(prepare("complete")), content);
    metadata("command_payload");
    layout("zlq_eb90", false);
    QCOMPARE(wire(prepare("off")), content);
    try { layout("eb90"); QFAIL("ambiguous EB90 layout must be rejected"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("INVALID_ENVELOPE")); }
    layout("dms_eb90");
    { QFile output(file); QVERIFY(output.open(QIODevice::WriteOnly)); QCOMPARE(output.write(QByteArray(65476, char(0xFF))), 65476); }
    try { prepare("oversize"); QFAIL("do not split or truncate a single DMS injection"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("DATAGRAM_TOO_LARGE")); }
    { QFile output(file); QVERIFY(output.open(QIODevice::WriteOnly)); QCOMPARE(output.write(content), content.size()); }
    QJsonObject catalog{{"commandCode", "SAMPLE001"}, {"commandName", "Example"}, {"category", "A"},
      {"reviewedHash", fileVersion(file)}};
    input["metadata"] = catalog;
    tc.call("tc.bin.metadata.update", input);
    const auto reviewed = prepare("catalog");
    QCOMPARE(reviewed.value("commandId").toString(), QStringLiteral("SAMPLE001"));
    QCOMPARE(reviewed.value("commandName").toString(), QStringLiteral("Example"));
    catalog["commandName"] = "Updated";
    input["metadata"] = catalog;
    tc.call("tc.bin.metadata.update", input);
    try { confirm(reviewed); QFAIL("edited catalog metadata must invalidate old approval"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("BIN_METADATA_CHANGED")); }
    { QFile output(file); QVERIFY(output.open(QIODevice::WriteOnly)); QCOMPARE(output.write("abc"), 3); }
    try { prepare("catalog-changed"); QFAIL("catalog entry must be re-reviewed after BIN edits"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("RESOURCE_CHANGED")); }
    QCOMPARE(writes.size(), 1);
  }
  void framedBinsAndFrozenReopen() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto file = temp.filePath("command.bin");
    const auto zlq = QByteArray::fromHex("EB90EB901B0000000000000001000000010000005315200000001104010203B6030000");
    const auto dms = QByteArray::fromHex("EB90EB901B000000AA0001000000010000000000531520000000110401020360040000");
    const auto custom = QByteArray::fromHex("AA770000000B01010102030129");
    const auto standard = QByteArray::fromHex("EB65EB650000000B010101020302A8");
    const auto content = QByteArray::fromHex("010203");
    const auto replace = [](const QString& name, const QByteArray& data) {
      QFile output(name); QVERIFY(output.open(QIODevice::WriteOnly)); QCOMPARE(output.write(data), data.size());
    };
    QVERIFY(QDir(temp.path()).mkpath(".vtsuite"));
    QJsonObject endpoint{{"host", "127.0.0.1"}, {"port", 50006}, {"mode", "simulation"}, {"enabled", true},
        {"wrapStandard", true}, {"standardPrefixEncoding", "hex"}, {"standardPrefix", "AA77"}, {"standardEnvelope", "dms_eb90"}};
    QJsonObject config{{"schemaVersion", 1}, {"revision", "test-v1"}, {"standard", endpoint}};
    const auto settingsFile = temp.filePath(".vtsuite/communications.json");
    replace(settingsFile, QJsonDocument(config).toJson());
    const QJsonObject source{{"id", "source"}, {"modelId", "model"}, {"resourceKind", "command_library"}, {"type", "file"}, {"absolutePath", file}};
    const QJsonObject scope{{"modelId", "model"}, {"rootPath", temp.path()}, {"sources", QJsonArray{source}}, {"interfaceConfigurations", config}};
    QJsonObject input{{"modelId", "model"}, {"scope", scope}, {"resourceId", ResourceScope::id("source", "")}};
    const ResourceScope runtimeScope(input);
    QList<QByteArray> writes;
    const auto capture = [&](const QByteArray& bytes, const QString&, quint16, QString*) {
      writes.append(bytes); return qint64(bytes.size());
    };
    QJsonObject frozen;
    {
      EventStore events(temp.path());
      TcService tc(temp.path(), events, "test", false, capture);
      int index = 0;
      for (const auto& bytes : {zlq, dms, custom, standard}) {
        replace(file, bytes);
        input["requestId"] = QStringLiteral("duplicate-%1").arg(++index);
        try { tc.call("tc.send.prepare", input); QFAIL("default BIN semantics must not cause nested envelopes"); }
        catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("ALREADY_WRAPPED")); }
        try { tc.previewForTesting(input); QFAIL("testing must use the same envelope guard"); }
        catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("ALREADY_WRAPPED")); }
      }
      replace(file, dms);
      input["metadata"] = QJsonObject{{"payloadSemantics", "full_datagram"}};
      tc.call("tc.bin.metadata.update", input);
      QCOMPARE(QByteArray::fromHex(tc.previewForTesting(input).value("wire_hex").toString().toLatin1()), dms);
      input["metadata"] = QJsonObject{{"payloadSemantics", "command_payload"}};
      tc.call("tc.bin.metadata.update", input);
      auto sameMagicOnly = dms;
      sameMagicOnly[28] = char(0x42);
      replace(file, sameMagicOnly);
      QCOMPARE(QByteArray::fromHex(tc.previewForTesting(input).value("wire_hex").toString().toLatin1()).mid(28, sameMagicOnly.size()), sameMagicOnly);
      replace(file, content);
      frozen = tc.previewForTesting(input);
      frozen["physical_step_id"] = "physical-id";
      QCOMPARE(writes.size(), 0);
    }
    EventStore events(temp.path());
    TcService reopened(temp.path(), events, "test", false, capture);
    reopened.sendFrozenForTesting(runtimeScope, frozen, "run", "step");
    QCOMPARE(writes.size(), 1);
    QCOMPARE(writes.first(), dms);
    // Even if a model file was hand-edited without a revision bump, the
    // reviewed layout must still match in order to dispatch a frozen packet.
    endpoint["standardEnvelope"] = "zlq_eb90";
    config["standard"] = endpoint;
    replace(settingsFile, QJsonDocument(config).toJson());
    try { reopened.sendFrozenForTesting(runtimeScope, frozen, "new-run", "step"); QFAIL("changed layout must invalidate frozen bytes"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, QStringLiteral("INTERFACE_CHANGED")); }
    QCOMPARE(writes.size(), 1);
  }
  void injectedTransportFailureIsDurableAndNeverReplayed() {
    QTemporaryDir temp; QVERIFY(temp.isValid()); const auto file = temp.filePath("physical.bin");
    { QFile output(file); QVERIFY(output.open(QIODevice::WriteOnly)); QCOMPARE(output.write(QByteArray::fromHex("010203")), 3); }
    const QString secret(64, 'a'); int writes = 0; QByteArray attempted; QString attemptedHost;
    EventStore events(temp.path());
    TcService tc(temp.path(), events, secret, false, [&](const QByteArray& bytes, const QString& host, quint16, QString* error) { ++writes; attempted = bytes; attemptedHost = host; *error = "controlled native transport failure"; return qint64(-1); });
    const auto rid = ResourceScope::id("source", "");
    QJsonObject scope{{"modelId", "model"}, {"sources", QJsonArray{QJsonObject{{"id", "source"}, {"modelId", "model"}, {"resourceKind", "command_library"}, {"type", "file"}, {"absolutePath", file}}}}};
    QJsonObject input{{"modelId", "model"}, {"scope", scope}, {"resourceId", rid}, {"requestId", "failure-1"}, {"metadata", QJsonObject{{"targetType", "standard"}, {"payloadSemantics", "command_payload"}}}};
    tc.call("tc.bin.metadata.update", input); const auto prepared = tc.call("tc.send.prepare", input).value("request").toObject(); QCOMPARE(writes, 0);
    const auto binding = prepared.value("bindingMessage").toString(); input["bindingMessage"] = binding; input["decision"] = "approve"; input["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
    const auto result = tc.call("tc.send.confirm", input); QCOMPARE(result.value("status").toString(), QStringLiteral("LOCAL_SEND_FAILED")); QCOMPARE(writes, 1); QCOMPARE(result.value("request").toObject().value("deviceResult").toString(), QStringLiteral("UNKNOWN"));
    QCOMPARE(QByteArray::fromHex(prepared.value("commandHex").toString().toLatin1()), QByteArray::fromHex("010203"));
    QCOMPARE(attempted, QByteArray::fromHex("EB90EB901B0000000000000001000000010000005315200000001104010203B6030000"));
    QCOMPARE(attempted, QByteArray::fromHex(prepared.value("hex").toString().toLatin1()));
    QCOMPARE(attemptedHost, QStringLiteral("127.0.0.1"));
    tc.call("tc.send.confirm", input); QCOMPARE(writes, 1);
    const auto list = events.query("model", {}); bool found = false; for (const auto& event : list.value("events").toArray()) if (event.toObject().value("type") == "tc.send.failed") found = true; QVERIFY(found);
  }
  void incompleteDurableWriteBecomesUncertainAfterReopen() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    { EventStore events(temp.path()); QSqlQuery q(events.database()); QVERIFY(q.exec("INSERT INTO send_requests VALUES('uncertain-1','model','LOCAL_SENDING','{\"requestId\":\"uncertain-1\"}')")); }
    { EventStore reopened(temp.path()); QSqlQuery q(reopened.database()); QVERIFY(q.exec("SELECT state FROM send_requests WHERE requestId='uncertain-1'")); QVERIFY(q.next()); QCOMPARE(q.value(0).toString(), QStringLiteral("STATE_UNCERTAIN")); }
  }
};
QTEST_GUILESS_MAIN(SendGateTest)
#include "test_send_gate.moc"
