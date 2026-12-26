#include "TcService.h"
#include "testing/DispatchStop.h"
#include "TcUdpWriter.h"
#include <chrono>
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
namespace {
struct OfflineSocket {
  static inline int created = 0;
  static inline QList<int> used;
  static inline int failAt = -1;
  static inline QList<std::chrono::steady_clock::time_point> times;
  const int id = ++created;
  qint64 writeDatagram(const QByteArray& bytes, const QHostAddress&, quint16) {
    times.append(std::chrono::steady_clock::now());
    used.append(id);
    return used.size() == failAt ? -1 : bytes.size();
  }
  QString errorString() const { return QStringLiteral("offline error"); }
  static void reset() { used.clear(); times.clear(); created = 0; failAt = -1; }
};
}
class SendGateTest final : public QObject {
  Q_OBJECT
  static QJsonObject legacyEndpoint() {
    return {{"host","127.0.0.1"},{"port",50006},{"mode","simulation"},{"enabled",true},
            {"wrapStandard",true},{"standardEnvelope","zlq_eb90"}};
  }
private slots:
  void reuseSocketsByEndpointAndDiscardFailedSocket() {
    OfflineSocket::reset();
    auto write = makeTcUdpWriter<OfflineSocket>();
    QString error;
    QCOMPARE(write("a", "127.0.0.1", 1, &error), 1);
    QCOMPARE(write("b", "127.0.0.2", 1, &error), 1);
    QCOMPARE(write("c", "127.0.0.1", 2, &error), 1);
    OfflineSocket::failAt = 4;
    QCOMPARE(write("d", "127.0.0.1", 1, &error), -1);
    QCOMPARE(error, "offline error");
    QCOMPARE(write("e", "127.0.0.1", 1, &error), 1);
    QCOMPARE(write("f", "127.0.0.2", 1, &error), 1);
    QCOMPARE(OfflineSocket::used, (QList<int>{1,2,3,1,4,2}));
  }

  void savingExternalEndpointDoesNotDispatch() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore events(temp.path());
    int writes = 0;
    const QString secret(64, 'a');
    TcService tc(temp.path(), events, secret,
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
    QVERIFY(!tc.call("tc.interface.list", args).contains("realSendingAllowed"));
    QCOMPARE(writes, 0);
  }

  void mainControlRouteAndMultiFrameReview() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const QString folder = "VTC-SW-ABCDEF123456";
    const auto root = temp.filePath("library");
    const auto file = root + "/" + folder + "/control.bin";
    QVERIFY(QDir().mkpath(QFileInfo(file).absolutePath()));
    QVERIFY(QDir().mkpath(temp.filePath(".vtsuite")));
    const auto save = [](const QString& path, const QByteArray& bytes) {
      QFile output(path);
      QVERIFY(output.open(QIODevice::WriteOnly));
      QCOMPARE(output.write(bytes), bytes.size());
    };
    const QString secret(64, 'a');
    EventStore events(temp.filePath("state"));
    QByteArrayList writes;
    OfflineSocket::reset();
    auto write = makeTcUdpWriter<OfflineSocket>();
    TcService tc(temp.filePath("state"), events, secret,
      [&](const QByteArray& bytes, const QString& host, quint16 port, QString* error) {
        writes.append(bytes);
        return write(bytes, host, port, error);
      });
    const QJsonObject source{{"id","src"},{"modelId","m"},{"type","directory"},
                             {"resourceKind","command_library"},{"absolutePath",root}};
    const QString routeId = "35fd4d03-0de9-4be6-85a0-d63f03baedaa";
    QJsonObject route{{"targetType","standard"},{"interfaceId",routeId},{"interfaceName","VX"},
                      {"host","127.0.0.1"},{"mode","simulation"},{"port",51001},{"enabled",true},
                      {"wrapStandard",true},{"standardEnvelope","sunwise_control"},{"controlNode","VXWORK"}};
    auto direct = route;
    direct["interfaceId"] = "247b5c89-1a8d-43b0-be9f-391a967414a6";
    direct["interfaceName"] = "Direct";
    direct["wrapStandard"] = false;
    direct.remove("standardEnvelope");
    direct.remove("controlNode");
    const QJsonObject defaults{{"function_id",4660},{"interface_id",22136},{"unit_id",254},{"split_994",true}};
    auto manual = route;
    manual["interfaceId"] = "c63b0800-963d-45f5-a13f-07c1fdc425ee";
    manual["interfaceName"] = "Manual";
    manual["controlDefaults"] = defaults;
    const QJsonObject settings{{"schemaVersion",1},{"revision","v1"},{"standard",legacyEndpoint()},
                               {"routes",QJsonArray{route, direct, manual}}};
    save(temp.filePath(".vtsuite/communications.json"), QJsonDocument(settings).toJson());
    const QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{source}},
                            {"interfaceConfigurations",settings}};
    QJsonObject args{{"scope",scope},{"modelId","m"},{"interfaceId",routeId},
                     {"resourceId",ResourceScope::id("src",folder + "/control.bin")}};
    const auto approvedRoute = tc.call("tc.interface.review", {{"scope",scope},{"modelId","m"},
      {"configuration",route},{"externalStorage",true},{"targetType","standard"}});
    QCOMPARE(approvedRoute.value("configuration").toObject().value("controlNode"), "VXWORK");
    auto index = [&](const QString& node, int unit = 254, bool workbook = false, bool originalNumber = true) {
      const QJsonObject binding{{"node",node},{"function_id",0x1234},{"interface_id",0x5678},
                                {"unit_id",unit},{"split_994",true}};
      QJsonObject control{{"name","example"},{"sha256",fileVersion(file)},{"sunwise_control",binding}};
      if (workbook && originalNumber) control["b_number"] = "07";
      const QJsonObject entry{{"resource_id",workbook ? "SW_XLSX_MENU_0007" : "SW_SAMPLE"},{"target_type","standard"},
                              {"binary_payload_semantics","command_payload"},{"main_control_binding",control}};
      const QJsonObject data{{"schema_version","1.0"},{"bins",QJsonObject{{"control.bin",entry}}}};
      save(root + "/" + folder + "/bin-settings.json", QJsonDocument(data).toJson());
      tc.call("tc.bin.workset.openDirectory", {{"modelId","m"},{"scope",scope},
              {"resourceId",ResourceScope::id("src",folder)}});
    };
    const auto prepare = [&](const QString& requestId) {
      args["requestId"] = requestId;
      return tc.call("tc.send.prepare", args).value("request").toObject();
    };
    const auto confirm = [&](const QJsonObject& request) {
      auto params = args;
      params["requestId"] = request.value("requestId");
      const auto text = request.value("bindingMessage").toString();
      params["bindingMessage"] = text;
      params["decision"] = "approve";
      params["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(
        text.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
      return tc.call("tc.send.confirm", params);
    };
    save(file, QByteArray::fromHex("A5FF20"));
    index("VXWORKC");
    const auto rerouted = prepare("different-node");
    QCOMPARE(rerouted.value("target").toObject().value("controlNode"), "VXWORK");
    QCOMPARE(rerouted.value("vtcControl").toObject().value("node"), "VXWORK");
    QCOMPARE(tc.previewForTesting(args).value("dependency").toObject().value("bin_metadata").toObject().value("vtcNode"), "VXWORKC");
    args["interfaceId"] = direct.value("interfaceId");
    QCOMPARE(prepare("direct").value("hex"), rerouted.value("commandHex"));
    args.remove("interfaceId");
    const auto standard = prepare("standard");
    QCOMPARE(standard.value("target").toObject().value("standardEnvelope"), "zlq_eb90");
    QVERIFY(standard.value("hex") != rerouted.value("hex"));
    args["interfaceId"] = routeId;
    index("VXWORK");
    const auto single = prepare("single");
    const auto wire = QByteArray::fromHex("eb90eb901800000000000000010000000100000034127856fea5ff20e6060000");
    QCOMPARE(QByteArray::fromHex(single.value("hex").toString().toLatin1()), wire);
    QCOMPARE(single.value("hex"), rerouted.value("hex"));
    index("VXWORK", 0);
    try { confirm(single); QFAIL("stale control binding accepted"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, "BIN_METADATA_CHANGED"); }
    save(file, wire);
    index("VXWORK");
    try { prepare("double-wrap"); QFAIL("already framed payload accepted"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, "ALREADY_WRAPPED"); }
    QVERIFY(writes.isEmpty());
    const auto payload = QByteArray(994, char(0xaa)) + char(0xa5);
    save(file, payload);
    index("VXWORK");
    const auto multi = prepare("multi");
    QCOMPARE(multi.value("datagramCount").toInt(), 2);
    QCOMPARE(confirm(multi).value("status"), "LOCAL_UDP_WRITTEN");
    QCOMPARE(writes.size(), 2);
    QCOMPARE(writes.first().size(), 1023);
    QCOMPARE(QCryptographicHash::hash(writes.first(), QCryptographicHash::Sha256).toHex(),
             QByteArray("f4a3bc3d3755180145922e388e734c93e02692464370bbc7dc4233d58a0cbb1b"));
    QCOMPARE(writes.last(), QByteArray::fromHex("eb90eb901600000000000000020000000200000034127856fea5c7050000"));
    QCOMPARE(writes.join(), QByteArray::fromHex(multi.value("hex").toString().toLatin1()));
    auto frozen = tc.previewForTesting(args);
    frozen["physical_step_id"] = "single-step";
    QCOMPARE(frozen.value("datagram_count").toInt(), 2);
    const auto logged = tc.sendFrozenForTesting(ResourceScope(args), frozen, "run", "step");
    QCOMPARE(logged.value("commandId").toString(), "SW_SAMPLE");
    QCOMPARE(logged.value("commandName").toString(), "example");
    QVERIFY(logged.value("vtcNode").toBool());
    bool foundFrozenEvent = false;
    for (const auto& event : events.query("m", {}).value("events").toArray()) {
      const auto details = event.toObject().value("details").toObject();
      if (details.value("requestId") != logged.value("requestId")) continue;
      QCOMPARE(details.value("commandId"), frozen.value("command_id"));
      QCOMPARE(details.value("commandName"), frozen.value("command_name"));
      QVERIFY(details.value("vtcNode").toBool());
      foundFrozenEvent = true;
    }
    QVERIFY(foundFrozenEvent);
    const QJsonArray sizes{1023, 30};
    const auto layout = frozen.value("review_layout").toObject();
    QCOMPARE(layout.value("datagram_sizes").toArray(), sizes);
    const auto fields = layout.value("wire_field_map").toArray();
    int at = 0;
    QByteArray reviewedPayload;
    for (const auto& item : fields) {
      const auto field = item.toObject();
      QCOMPARE(field.value("offset").toInt(-1), at);
      const auto length = field.value("length").toInt();
      if (field.value("name") == "指令内容") reviewedPayload += QByteArray::fromHex(frozen.value("wire_hex").toString().toLatin1()).mid(at, length);
      at += length;
    }
    QCOMPARE(reviewedPayload, payload);
    QCOMPARE(at, 1023 + 30);
    QCOMPARE(multi.value("datagramSizes").toArray(), sizes);
    QCOMPARE(logged.value("datagramSizes").toArray(), sizes);
    QVERIFY(!logged.contains("bNumber"));
    QCOMPARE(writes.size(), 4);
    QCOMPARE(writes.at(0), writes.at(2));
    QCOMPARE(writes.at(1), writes.at(3));
    QCOMPARE(OfflineSocket::used, (QList<int>{1,1,1,1}));
    for (int i : {1,3})
      QVERIFY(OfflineSocket::times[i] - OfflineSocket::times[i-1] >= std::chrono::milliseconds(5));

    // A parameterized protocol and the BIN it generates must take the same
    // route and encode identically to the matching imported BIN above.
    const auto protocol = temp.filePath("example.json");
    save(protocol, R"({"commands":[{
      "command_id":"SAMPLE","name":"Example","target_type":"standard","generator_type":"normal",
      "packet_format":"sunwise_control","format":{"packet_id":"0000","packet_control":"0000","include_header":false},
      "metadata":{"sunwise_control":{"node":"VXWORK","function_id":4660,"interface_id":22136,"unit_id":254,"split_994":true}},
      "parameters":[{"name":"value","input_type":"uint8","required":true},
                    {"name":"tail","input_type":"hex","input_mode":"fixed","fixed_value":"FF20","required":true}]
    }]})");
    const QJsonObject protocolSource{{"id","proto"},{"modelId","m"},{"type","file"},
                                     {"resourceKind","tc_protocol"},{"absolutePath",protocol}};
    auto commandScope = scope;
    commandScope["sources"] = QJsonArray{source, protocolSource};
    args.remove("resourceId");
    args["scope"] = commandScope;
    args["protocolResourceId"] = ResourceScope::id("proto", "");
    args["commandId"] = "SAMPLE";
    args["parameters"] = QJsonObject{{"value",165}};
    tc.call("tc.protocol.open", args);
    const auto logical = prepare("logical");
    const auto summary = tc.call("tc.command.list", args).value("commands").toArray().first().toObject();
    QCOMPARE(summary.value("vtcControl").toObject().value("function_id").toInt(), 4660);
    const auto logicalLayout = tc.previewForTesting(args).value("review_layout").toObject();
    const auto sourceFields = logicalLayout.value("field_map").toArray();
    const auto wireFields = logicalLayout.value("wire_field_map").toArray();
    QCOMPARE(sourceFields.size(), 2);
    for (int i = 0; i < 2; ++i) {
      const auto sourceField = sourceFields[i].toObject();
      const auto wireField = wireFields[i + 8].toObject();
      QCOMPARE(wireField.value("fieldIndex"), sourceField.value("fieldIndex"));
      QCOMPARE(wireField.value("name"), sourceField.value("name"));
      QCOMPARE(wireField.value("offset").toInt(), sourceField.value("offset").toInt() + 25);
      QCOMPARE(wireField.value("length"), sourceField.value("length"));
    }
    QCOMPARE(logical.value("hex"), single.value("hex"));
    QCOMPARE(confirm(logical).value("status"), "LOCAL_UDP_WRITTEN");
    const auto outputs = tc.call("tc.command.generate", args).value("artifacts").toArray();
    QCOMPARE(outputs.size(), 1);
    args.remove("protocolResourceId");
    args.remove("parameters");
    args.remove("commandId");
    args["artifactId"] = outputs.first().toObject().value("artifact_id");
    const auto generated = prepare("generated");
    QCOMPARE(generated.value("hex"), single.value("hex"));
    QCOMPARE(confirm(generated).value("status"), "LOCAL_UDP_WRITTEN");
    QVERIFY(std::chrono::steady_clock::now() - OfflineSocket::times.last() >= std::chrono::milliseconds(5));
    QCOMPARE(writes.size(), 6);
    QCOMPARE(writes.at(4), wire);
    QCOMPARE(writes.at(5), wire);

    // A plain BIN has no indexed IDs. Only an explicitly configured set of
    // defaults can supply them, and a missing flag must not become false.
    args.remove("artifactId");
    save(root + "/plain.bin", QByteArray::fromHex("A5FF20"));
    args["resourceId"] = ResourceScope::id("src", "plain.bin");
    try { prepare("no-defaults"); QFAIL("missing defaults accepted"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, "VTC_CONTROL_REQUIRED"); }
    args["interfaceId"] = manual.value("interfaceId");
    const auto plain = prepare("plain");
    QCOMPARE(plain.value("target").toObject().value("controlDefaults"), defaults);
    QCOMPARE(plain.value("vtcControl"), rerouted.value("vtcControl"));
    QCOMPARE(plain.value("hex"), single.value("hex"));
    QCOMPARE(confirm(plain).value("status"), "LOCAL_UDP_WRITTEN");
    QCOMPARE(writes.size(), 7);
    QCOMPARE(writes.last(), wire);
    args["resourceId"] = ResourceScope::id("src",folder + "/control.bin");
    args["interfaceId"] = routeId;
    save(file, QByteArray::fromHex("001101AA"));
    index("VXWORK");
    QVERIFY(!prepare("same-prefix").contains("bNumber"));
    index("VXWORK", 0, true, false);
    QCOMPARE(prepare("legacy-sheet").value("bNumber").toString(), "0007");
    index("VXWORK", 0, true);
    const auto workbookRequest = prepare("sheet");
    QCOMPARE(workbookRequest.value("bNumber").toString(), "07");
    auto workbookStep = tc.previewForTesting(args);
    workbookStep["physical_step_id"] = "sheet-step";
    const auto sheetResult = tc.sendFrozenForTesting(ResourceScope(args), workbookStep, "run", "sheet");
    QCOMPARE(sheetResult.value("bNumber").toString(), "07");
    QCOMPARE(sheetResult.value("commandId").toString(), "07");
    QCOMPARE(sheetResult.value("commandName").toString(), "example");
    QCOMPARE(sheetResult.value("commandHex").toString(), "001101AA");
    QCOMPARE(sheetResult.value("semantics").toString(), "command_payload");
    // 2 full slices plus a partial tail. Use an inert synthetic payload.
    save(file, QByteArray(2208, char(0x35)));
    index("VXWORK");
    const auto first = OfflineSocket::used.size();
    const auto scene = prepare("three-frames");
    QCOMPARE(confirm(scene).value("status"), "LOCAL_UDP_WRITTEN");
    auto sceneStep = tc.previewForTesting(args);
    sceneStep["physical_step_id"] = "three-frame-step";
    const auto receipt = tc.sendFrozenForTesting(ResourceScope(args), sceneStep, "run", "three");
    QCOMPARE(receipt.value("datagramSizes").toArray(), (QJsonArray{1023,1023,249}));
    QCOMPARE(OfflineSocket::used.size(), first + 6);
    for (auto start : {first,first+3}) {
      QCOMPARE(OfflineSocket::used.mid(start,3), (QList<int>{1,1,1}));
      for (int j : {1,2}) {
        auto gap = OfflineSocket::times[start+j] - OfflineSocket::times[start+j-1];
        qInfo() << "Offline frame gap (us)" << std::chrono::duration_cast<std::chrono::microseconds>(gap).count();
        QVERIFY(gap >= std::chrono::milliseconds(5));
      }
      QCOMPARE(writes.mid(start,3).join(), QByteArray::fromHex(scene.value("hex").toString().toLatin1()));
    }
    const auto failure = prepare("second-frame-failure");
    OfflineSocket::failAt = int(OfflineSocket::used.size()) + 2;
    const auto failed = confirm(failure);
    QCOMPARE(failed.value("status"), "LOCAL_SEND_FAILED");
    QCOMPARE(OfflineSocket::used.size(), OfflineSocket::failAt);
    QCOMPARE(failed.value("request").toObject().value("bytesWritten").toInt(), 1023);
    for (const auto& key : defaults.keys()) {
      auto partial = defaults;
      partial.remove(key);
      auto invalid = manual;
      invalid["controlDefaults"] = partial;
      try {
        tc.call("tc.interface.review", {{"scope",scope},{"modelId","m"},
          {"configuration",invalid},{"externalStorage",true},{"targetType","standard"}});
        QFAIL("incomplete defaults accepted");
      } catch (const RuntimeError& error) { QCOMPARE(error.code, "INVALID_ENVELOPE"); }
    }
  }
  void controlRouteOwnsFramingAndCommandsOwnIds() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore events(temp.filePath("state"));
    int writes = 0;
    TcService tc(temp.filePath("state"), events, QString(64, 'a'),
      [&](const QByteArray&, const QString&, quint16, QString*) { ++writes; return qint64(-1); });
    const auto root = temp.filePath("commands");
    QVERIFY(QDir().mkpath(root));
    QFile file(root + "/test.bin");
    QVERIFY(file.open(QIODevice::WriteOnly));
    QCOMPARE(file.write(QByteArray(995, char(1))), 995);
    file.close();
    const QJsonObject source{{"modelId","m"},{"id","src"},{"resourceKind","command_library"},
                             {"absolutePath",root},{"type","directory"}};
    const auto rid = ResourceScope::id("src", "test.bin");
    const QString routeId = "35fd4d03-0de9-4be6-85a0-d63f03baedaa";
    QJsonObject route{{"targetType","standard"},{"interfaceId",routeId},{"interfaceName","VX"},
                      {"host","127.0.0.1"},{"mode","simulation"},{"port",51001},{"enabled",true},
                      {"wrapStandard",true},{"standardEnvelope","sunwise_control"},{"controlNode","VXWORK"},
                      {"controlDefaults",QJsonObject{{"function_id",1},{"interface_id",2},{"unit_id",3}}},
                      {"controlSplit994",true}};
    auto prepare = [&](const QString& requestId, bool selectRoute = true) {
      const QJsonObject settings{{"schemaVersion",1},{"revision",requestId},{"standard",legacyEndpoint()},
                                 {"routes",QJsonArray{route}}};
      const QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{source}},
                              {"interfaceConfigurations",settings}};
      QJsonObject input{{"modelId","m"},{"scope",scope},{"resourceId",rid},{"requestId",requestId}};
      if (selectRoute) input["interfaceId"] = routeId;
      return tc.call("tc.send.prepare", input).value("request").toObject();
    };
    auto store = [&](QJsonObject meta) {
      meta["catalogHash"] = fileVersion(file.fileName());
      meta["targetType"] = "standard";
      meta["payloadSemantics"] = "command_payload";
      QSqlQuery query(events.database());
      query.prepare("INSERT OR REPLACE INTO tc_state(modelId,key,body) VALUES('m',?,?)");
      query.addBindValue("bin-meta:" + rid);
      query.addBindValue(QString::fromUtf8(QJsonDocument(meta).toJson()));
      QVERIFY(query.exec());
    };
    auto ids = [](const QJsonObject& request) {
      return QByteArray::fromHex(request.value("hex").toString().toLatin1()).mid(20, 5).toHex();
    };
    store({});
    QCOMPARE(ids(prepare("interface-defaults")), QByteArray("0100020003"));
    const QJsonObject overrideIds{{"function_id",4},{"interface_id",5},{"unit_id",6}};
    store({{"vtcControl",overrideIds}});
    try { prepare("missing-route", false); QFAIL("control command silently used an unselected default"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, "INTERFACE_REQUIRED"); }
    const auto custom = prepare("command-defaults");
    QCOMPARE(ids(custom), QByteArray("0400050006"));
    QCOMPARE(custom.value("datagramSizes").toArray(), QJsonArray({1023, 30}));
    const QJsonObject indexed{{"node","VXWORKB"},{"function_id",7},{"interface_id",8},{"unit_id",9},{"split_994",false}};
    store({{"vtcNode","VXWORKB"},{"vtcControl",indexed}});
    const auto split = prepare("force-split");
    QCOMPARE(ids(split), QByteArray("0700080009"));
    QCOMPARE(split.value("datagramCount"), 2);
    store({{"vtcNode","VXWORKB"},{"vtcControl",indexed},{"vtcControlOverride",overrideIds}});
    QCOMPARE(ids(prepare("indexed-override")), QByteArray("0400050006"));
    route["controlSplit994"] = false;
    auto legacy = indexed;
    legacy["split_994"] = true;
    store({{"vtcNode","VXWORKB"},{"vtcControl",legacy}});
    QCOMPARE(prepare("force-single").value("datagramCount"), 1);
    route["controlSplit994"] = 1;
    try { prepare("bad-split"); QFAIL("numeric split flag accepted"); }
    catch (const RuntimeError& error) { QCOMPARE(error.code, "INVALID_ENVELOPE"); }
    QCOMPARE(writes, 0);
  }

  void catalogEditPreservesSourceAndInvalidatesOldReview() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const QString folder = "VTC-SW-ABCDEF123456";
    const QString leaf = "B令/0007.bin";
    const auto root = temp.filePath("library");
    const auto path = QDir(root).filePath(folder + "/" + leaf);
    QVERIFY(QDir().mkpath(QFileInfo(path).absolutePath()));
    QVERIFY(QDir().mkpath(temp.filePath(".vtsuite")));
    const auto write = [](const QString& file, const QByteArray& bytes) {
      QFile output(file);
      QVERIFY(output.open(QIODevice::WriteOnly));
      QCOMPARE(output.write(bytes), bytes.size());
    };
    write(path, QByteArray::fromHex("00110100AB"));
    const auto originalHash = fileVersion(path);
    const QJsonObject control{{"node","VXWORK"},{"function_id",2},{"interface_id",3},{"unit_id",0}};
    const QJsonObject binding{{"name","initial"},{"sha256",originalHash},{"sunwise_control",control}};
    const QJsonObject entry{{"resource_id","SW_XLSX_MENU_0007"},{"target_type","standard"},
                            {"binary_payload_semantics","command_payload"},{"main_control_binding",binding}};
    const QJsonObject manifest{{"schema_version","1.0"},{"b_commands",true},{"bins",QJsonObject{{leaf,entry}}}};
    const auto indexPath = QDir(root).filePath(folder + "/bin-settings.json");
    write(indexPath, QJsonDocument(manifest).toJson());
    const auto indexHash = fileVersion(indexPath);
    const QString routeId = "35fd4d03-0de9-4be6-85a0-d63f03baedaa";
    const QJsonObject route{{"targetType","standard"},{"interfaceId",routeId},{"interfaceName","Demo"},
                            {"host","127.0.0.1"},{"mode","simulation"},{"port",51001},{"enabled",true},
                            {"wrapStandard",true},{"standardEnvelope","sunwise_control"},{"controlNode","VXWORKB"}};
    const QJsonObject settings{{"schemaVersion",1},{"revision","v1"},{"standard",legacyEndpoint()},{"routes",QJsonArray{route}}};
    write(temp.filePath(".vtsuite/communications.json"), QJsonDocument(settings).toJson());
    const QJsonObject source{{"id","src"},{"modelId","m"},{"type","directory"},
                             {"resourceKind","command_library"},{"absolutePath",root}};
    const QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{source}},
                            {"actor",QJsonObject{{"kind","ui"}}},{"interfaceConfigurations",settings}};
    const auto rid = ResourceScope::id("src", folder + "/" + leaf);
    const QJsonObject args{{"scope",scope},{"modelId","m"},{"resourceId",rid}};
    const QJsonObject directory{{"scope",scope},{"modelId","m"},{"resourceId",ResourceScope::id("src",folder)},{"offset",0}};
    EventStore events(temp.filePath("state"));
    const QString secret(64, 't');
    int writes = 0;
    const TcService::DatagramWriter capture = [&](const QByteArray& bytes, const QString&, quint16, QString*) {
      ++writes;
      return qint64(bytes.size());
    };
    TcService tc(temp.filePath("state"), events, secret, capture);
    tc.call("tc.bin.workset.openDirectory", directory);
    const auto before = tc.call("tc.bin.edit.open", args);
    QVERIFY(before.value("isB").toBool());
    QCOMPARE(before.value("hex").toString(), "00AB");
    QVERIFY(!before.value("revision").toString().isEmpty());
    auto send = args;
    send["interfaceId"] = routeId;
    send["requestId"] = "old-review";
    const auto request = tc.call("tc.send.prepare", send).value("request").toObject();
    const auto frozen = tc.previewForTesting(send);
    tc.checkFrozenForTesting(ResourceScope(args), frozen, true);
    auto edit = args;
    edit["revision"] = before.value("revision");
    edit["node"] = "VXWORKB";
    edit["name"] = "updated";
    edit["hex"] = "00FE05";
    edit["defaultInterfaceId"] = routeId;
    edit["interfaceRevision"] = "v1";
    auto bad = edit;
    bad["hex"] = "A01";
    QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save", bad), RuntimeError);
    bad = edit;
    bad["interfaceRevision"] = "v0";
    QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save", bad), RuntimeError);
    QCOMPARE(tc.call("tc.bin.edit.save", edit).value("resourceId").toString(), rid);
    const auto brief = tc.call("tc.bin.list", {{"modelId","m"},{"scope",args.value("scope")},
      {"authoringSummary",true},{"openedOnly",true}}).value("items").toArray().first().toObject().value("metadata").toObject();
    QCOMPARE(brief.value("defaultInterfaceId").toString(), routeId);
    QCOMPARE(brief.value("payloadSemantics").toString(), "command_payload");
    QVERIFY(brief.value("vtcControl").isObject());
    edit["name"] = "stale";
    QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save", edit), RuntimeError);
    QCOMPARE(fileVersion(path), originalHash);
    QCOMPARE(fileVersion(indexPath), indexHash);
    const auto message = request.value("bindingMessage").toString();
    auto old = send;
    old["decision"] = "approve";
    old["bindingMessage"] = message;
    old["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(
      message.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
    QVERIFY_EXCEPTION_THROWN(tc.call("tc.send.confirm", old), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(tc.checkFrozenForTesting(ResourceScope(args), frozen, true), RuntimeError);

    TcService reopened(temp.filePath("state"), events, secret, capture);
    reopened.call("tc.bin.workset.openDirectory", directory);
    const auto after = reopened.call("tc.bin.edit.open", args);
    QCOMPARE(after.value("name").toString(), "updated");
    QCOMPARE(after.value("hex").toString(), "00FE05");
    QCOMPARE(after.value("node").toString(), "VXWORKB");
    QCOMPARE(after.value("defaultInterfaceId").toString(), routeId);
    QVERIFY(after.value("revision") != before.value("revision"));
    const auto bytes = QByteArray::fromHex("00110100FE05");
    const auto hash = QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
    const auto verified = reopened.call("tc.bin.verify", args);
    QCOMPARE(verified.value("payloadHash").toString(), hash);
    QCOMPARE(verified.value("file").toObject().value("size").toInt(), bytes.size());
    const auto read = reopened.call("tc.bin.read", args);
    QCOMPARE(QByteArray::fromHex(read.value("hex").toString().toLatin1()), bytes);
    send["requestId"] = "new-review";
    const auto current = reopened.call("tc.send.prepare", send).value("request").toObject();
    QCOMPARE(current.value("commandName").toString(), "updated");
    QCOMPARE(QByteArray::fromHex(current.value("commandHex").toString().toLatin1()), bytes);
    QCOMPARE(current.value("logicalPayloadHash").toString(), hash);
    const auto fresh = reopened.previewForTesting(send);
    reopened.checkFrozenForTesting(ResourceScope(args), fresh, true);
    const auto page = reopened.call("tc.bin.edit.changes", directory);
    const auto changes = page.value("items").toArray();
    QCOMPARE(changes.size(), 1);
    const auto row = changes.first().toObject();
    QCOMPARE(row.value("relativePath").toString(), leaf);
    QCOMPARE(row.value("originalHash").toString(), originalHash);
    QCOMPARE(row.value("name").toString(), "updated");
    QCOMPARE(row.value("hex").toString(), "00FE05");
    QCOMPARE(row.value("node").toString(), "VXWORKB");
    QVERIFY(!row.contains("defaultInterfaceId"));

    auto replace = directory;
    replace["replaceWorkbook"] = true;
    reopened.call("tc.bin.workset.openDirectory", replace);
    QCOMPARE(reopened.call("tc.bin.edit.open", args).value("hex").toString(), "00AB");
    QVERIFY(reopened.call("tc.bin.edit.changes", directory).value("items").toArray().isEmpty());
    QVERIFY_EXCEPTION_THROWN(reopened.checkFrozenForTesting(ResourceScope(args), fresh, true), RuntimeError);

    const auto plain = QDir(root).filePath("plain.bin");
    write(plain, QByteArray::fromHex("00AA"));
    auto ordinary = args;
    ordinary["resourceId"] = ResourceScope::id("src", "plain.bin");
    reopened.call("tc.bin.workset.openFile", ordinary);
    const auto open = reopened.call("tc.bin.edit.open", ordinary);
    QVERIFY(!open.value("isB").toBool());
    ordinary["revision"] = open.value("revision");
    ordinary["name"] = "plain updated";
    ordinary["hex"] = "0001BC";
    ordinary["defaultInterfaceId"] = "";
    reopened.call("tc.bin.edit.save", ordinary);
    ordinary["sourceId"] = "src";
    ordinary["relativePath"] = "edited.bin";
    reopened.call("tc.bin.export", ordinary);
    QFile output(QDir(root).filePath("edited.bin"));
    QVERIFY(output.open(QIODevice::ReadOnly));
    QCOMPARE(output.readAll(), QByteArray::fromHex("0001BC"));
    QCOMPARE(fileVersion(plain), QString::fromLatin1(QCryptographicHash::hash(
      QByteArray::fromHex("00AA"), QCryptographicHash::Sha256).toHex()));
    write(plain, QByteArray::fromHex("00BB"));
    QVERIFY_EXCEPTION_THROWN(reopened.call("tc.bin.read", ordinary), RuntimeError);
    QCOMPARE(writes, 0);
  }

  void namedRoutesIgnoreSourceTagAndKeepRevision() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto file = temp.filePath("route.bin");
    { QFile out(file); QVERIFY(out.open(QIODevice::WriteOnly)); QCOMPARE(out.write("abc"), 3); }
    EventStore events(temp.path());
    int writes = 0;
    TcService tc(temp.path(), events, QString(64, 'a'),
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
      scope["interfaceConfigurations"] = QJsonObject{{"revision","v1"},{"standard",builtin},{"routes",QJsonArray{route}}};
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
    custom["targetType"] = "dynamics";
    custom.remove("standardEnvelope");
    custom["wrapStandard"] = true; // historical flag ignored on a raw legacy endpoint
    useRoute(custom);
    args["scope"] = scope;
    const auto direct = tc.call("tc.send.prepare", args).value("request").toObject();
    QCOMPARE(direct.value("target").toObject().value("targetType"), "dynamics");
    QCOMPARE(direct.value("hex"), request.value("hex"));
    custom["targetType"] = "standard";
    custom["standardEnvelope"] = "zlq_eb90";
    useRoute(custom);
    args["scope"] = scope;
    args["requestId"] = "wrapped";
    const auto wrapped = tc.call("tc.send.prepare", args).value("request").toObject();
    QVERIFY(wrapped.value("hex") != direct.value("hex"));
    args["metadata"] = QJsonObject{{"targetType","dynamics"},{"payloadSemantics","command_payload"}};
    tc.call("tc.bin.metadata.update", args);
    args["requestId"] = "legacy";
    const auto legacy = tc.call("tc.send.prepare", args).value("request").toObject();
    QCOMPARE(legacy.value("hex"), wrapped.value("hex"));
    QCOMPARE(legacy.value("targetType"), "dynamics");
    QCOMPARE(legacy.value("target").toObject().value("targetType"), "standard");
    args["requestId"] = "disabled";
    custom["targetType"] = "standard"; custom["enabled"] = false; useRoute(custom); reject("INTERFACE_DISABLED");
    custom["enabled"] = true; custom["mode"] = "real"; custom["host"] = "192.0.2.1"; useRoute(custom);
    args["scope"] = scope;
    args["requestId"] = "external";
    const auto external = tc.call("tc.send.prepare", args).value("request").toObject();
    QCOMPARE(external.value("target").toObject().value("host").toString(), QStringLiteral("192.0.2.1"));
    QCOMPARE(external.value("target").toObject().value("port").toInt(), 50402);
    QCOMPARE(writes, 0);
  }
  void unboundBinNeedsExplicitRouteAndOldFileSnapshot() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    QVERIFY(QDir(temp.path()).mkdir(".vtsuite"));
    QFile bin(temp.filePath("DYN.bin"));
    QVERIFY(bin.open(QIODevice::WriteOnly));
    QCOMPARE(bin.write("abc"),3);
    bin.close();
    EventStore events(temp.path());
    TcService tc(temp.path(),events,QString(64,'a'),
      [](const QByteArray&,const QString&,quint16,QString*) -> qint64 { qFatal("Preview must not transmit"); });
    const QJsonObject source{{"id","raw"},{"modelId","m"},{"type","file"},{"resourceKind","command_library"},
                             {"absolutePath",bin.fileName()}};
    auto dynamic = legacyEndpoint();
    dynamic["port"] = 52304;
    dynamic.remove("standardEnvelope");
    dynamic["targetType"] = "dynamics";
    auto alias = dynamic;
    alias["interfaceId"] = "03f034e8-83df-4c24-87b6-c6566993582a";
    alias["interfaceName"] = "Direct";
    const auto bytes = QJsonDocument(QJsonObject{{"schemaVersion",2},{"revision","v2"},
      {"endpoints",QJsonArray{dynamic}}}).toJson();
    QFile file(temp.filePath(".vtsuite/communications.json"));
    QVERIFY(file.open(QIODevice::WriteOnly));
    QCOMPARE(file.write(bytes),bytes.size());
    file.close();
    const QJsonObject projection{{"revision","v2"},{"fileSha256",QString::fromLatin1(
      QCryptographicHash::hash(bytes,QCryptographicHash::Sha256).toHex())},
      {"standard",legacyEndpoint()},{"dynamics",dynamic},{"routes",QJsonArray{alias}}};
    const QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{source}},
      {"interfaceConfigurations",projection}};
    QJsonObject input{{"modelId","m"},{"scope",scope},{"resourceId",ResourceScope::id("raw","")}};
    const auto description = tc.call("tc.bin.metadata.get",input);
    QCOMPARE(description.value("metadata").toObject().value("targetType"),"standard");
    QVERIFY(!description.value("targetStored").toBool());
    try { tc.previewForTesting(input); QFAIL("File name must not determine a route"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code,"INTERFACE_REQUIRED"); }
    input["targetType"] = "dynamics";
    const auto old = tc.previewForTesting(input);
    QCOMPARE(old.value("interface_snapshot").toObject().value("port"),52304);
    QCOMPARE(old.value("wire_hex"),"616263");
    tc.checkFrozenForTesting(ResourceScope(input),old,true);
    input.remove("targetType");
    input["interfaceId"] = alias.value("interfaceId");
    const auto named = tc.previewForTesting(input);
    QCOMPARE(named.value("wire_hex"),old.value("wire_hex"));
    QCOMPARE(named.value("target_type"),"standard");
    tc.checkFrozenForTesting(ResourceScope(input),named,true);
    QVERIFY(file.open(QIODevice::Append));
    QCOMPARE(file.write(" "),1);
    file.close();
    try { tc.checkFrozenForTesting(ResourceScope(input),named,true); QFAIL("Changed bytes require reloading"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code,"INTERFACE_CHANGED"); }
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
    TcService tc(temp.path(), events, secret, [&](const QByteArray& bytes, const QString&, quint16, QString*) {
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
    const auto empty = tc.call("tc.interface.list", input);
    QVERIFY(empty.value("interfaces").toArray().isEmpty());
    QVERIFY(!empty.value("persisted").toBool());
    try { prepare("missing"); QFAIL("A new model has no implicit loopback endpoint"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code,"INTERFACE_CHANGED"); }
    input["configuration"] = legacyEndpoint();
    tc.call("tc.interface.update", input);
    const auto stored = tc.call("tc.interface.list", input);
    QVERIFY(stored.value("persisted").toBool());
    QCOMPARE(stored.value("interfaces").toArray().size(),1);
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
    QJsonObject endpoint{{"host", "192.0.2.1"}, {"port", 50006}, {"mode", "real"}, {"enabled", true},
        {"wrapStandard", true}, {"standardPrefixEncoding", "hex"}, {"standardPrefix", "AA77"}, {"standardEnvelope", "dms_eb90"}};
    QJsonObject config{{"schemaVersion", 1}, {"revision", "test-v1"}, {"standard", endpoint}};
    const auto settingsFile = temp.filePath(".vtsuite/communications.json");
    replace(settingsFile, QJsonDocument(config).toJson());
    const QJsonObject source{{"id", "source"}, {"modelId", "model"}, {"resourceKind", "command_library"}, {"type", "file"}, {"absolutePath", file}};
    const QJsonObject scope{{"modelId", "model"}, {"rootPath", temp.path()}, {"sources", QJsonArray{source}}, {"interfaceConfigurations", config}};
    QJsonObject input{{"modelId", "model"}, {"scope", scope}, {"resourceId", ResourceScope::id("source", "")}, {"targetType","standard"}};
    const ResourceScope runtimeScope(input);
    QList<QByteArray> writes;
    QString capturedHost;
    const auto capture = [&](const QByteArray& bytes, const QString& host, quint16, QString*) {
      capturedHost = host;
      writes.append(bytes); return qint64(bytes.size());
    };
    QJsonObject frozen;
    {
      EventStore events(temp.path());
      TcService tc(temp.path(), events, "test", capture);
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
    TcService reopened(temp.path(), events, "test", capture);
    const auto receipt = reopened.sendFrozenForTesting(runtimeScope, frozen, "run", "step");
    QVERIFY(!receipt.contains("vtcNode"));
    QCOMPARE(receipt.value("commandName"), frozen.value("command_name"));
    QCOMPARE(writes.size(), 1);
    QCOMPARE(writes.first(), dms);
    QCOMPARE(capturedHost, QStringLiteral("192.0.2.1"));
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
    TcService tc(temp.path(), events, secret, [&](const QByteArray& bytes, const QString& host, quint16, QString* error) { ++writes; attempted = bytes; attemptedHost = host; *error = "controlled native transport failure"; return qint64(-1); });
    const auto rid = ResourceScope::id("source", "");
    QJsonObject scope{{"modelId", "model"}, {"sources", QJsonArray{QJsonObject{{"id", "source"}, {"modelId", "model"}, {"resourceKind", "command_library"}, {"type", "file"}, {"absolutePath", file}}}}};
    scope["interfaceConfigurations"] = QJsonObject{{"revision","v1"},{"standard",legacyEndpoint()}};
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
  void independentProfilesCannotShareControl() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore first(temp.filePath("a")), second(temp.filePath("b"));
    TcService a(temp.filePath("a"), first, QString(64,'a')), b(temp.filePath("b"), second, QString(64,'b'));
    a.setControlDirectory(temp.filePath("local"));
    b.setControlDirectory(temp.filePath("local"));
    auto active = a.claimControl();
    QCOMPARE(a.claimControl().get(), active.get());
    QVERIFY_EXCEPTION_THROWN(b.claimControl(), RuntimeError);
    active.reset();
    QVERIFY(b.claimControl());
  }

  void postWriteFailureIsUncertainAndNeverReplayed_data() {
    QTest::addColumn<bool>("frozen");
    QTest::addColumn<QString>("fault");
    for (const bool frozen : {false, true}) {
      const QByteArray prefix = frozen ? "step-" : "manual-";
      for (const auto* fault : {"receipt", "event", "commit", "all-events", "writer", "before-write"}) {
        QTest::newRow((prefix + fault).constData()) << frozen << QString::fromLatin1(fault);
      }
    }
  }
  void postWriteFailureIsUncertainAndNeverReplayed() {
    QFETCH(bool, frozen);
    QFETCH(QString, fault);
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto file = temp.filePath("example.bin");
    { QFile out(file); QVERIFY(out.open(QIODevice::WriteOnly)); QCOMPARE(out.write("abc"), 3); }
    QVERIFY(QDir(temp.path()).mkpath(".vtsuite"));
    const QJsonObject config{{"schemaVersion", 1}, {"revision", "v1"}, {"standard", legacyEndpoint()}};
    { QFile out(temp.filePath(".vtsuite/communications.json"));
      QVERIFY(out.open(QIODevice::WriteOnly)); QVERIFY(out.write(QJsonDocument(config).toJson()) > 0); }
    const QJsonObject source{{"id","src"},{"modelId","m"},{"resourceKind","command_library"},
                             {"type","file"},{"absolutePath",file}};
    const QJsonObject scope{{"modelId","m"},{"rootPath",temp.path()},{"sources",QJsonArray{source}},
                            {"interfaceConfigurations",config},{"actor",QJsonObject{{"kind","ui"}}}};
    QJsonObject input{{"scope",scope},{"modelId","m"},{"resourceId",ResourceScope::id("src","")},
                      {"metadata",QJsonObject{{"targetType","standard"},{"payloadSemantics","command_payload"}}}};
    const QString secret(64, 'a');
    int writes = 0;
    const auto writer = [&](const QByteArray& bytes, const QString&, quint16, QString*) -> qint64 {
      ++writes;
      if (fault == "writer") throw std::runtime_error("injected after dispatch");
      return bytes.size();
    };
    QJsonObject command;
    QString requestId;
    const auto duplicate = [&](TcService& tc) {
      if (frozen) {
        QVERIFY_EXCEPTION_THROWN(tc.sendFrozenForTesting(ResourceScope(input), command, "run", "step"), RuntimeError);
      } else {
        const auto retry = tc.call("tc.send.confirm", input);
        QCOMPARE(retry.value("status"), "EXISTING_REQUEST");
        QCOMPARE(retry.value("request").toObject().value("state"), "STATE_UNCERTAIN");
      }
      QCOMPARE(writes, 1);
    };
    const auto checkEvent = [&](EventStore& events) {
      const auto alerts = events.query("m", {{"type","tc.send.uncertain"}}).value("events").toArray();
      QCOMPARE(alerts.size(), 1);
      const auto alert = alerts.first().toObject();
      QCOMPARE(alert.value("requestId").toString(), requestId);
      QCOMPARE(alert.value("status"), "STATE_UNCERTAIN");
      QCOMPARE(alert.value("severity"), "warning");
      const auto details = alert.value("details").toObject();
      QCOMPARE(details.value("deviceResult"), "UNKNOWN");
      QVERIFY(!details.value("payloadHash").toString().isEmpty());
      if (frozen) {
        QCOMPARE(details.value("runId"), "run");
        QCOMPARE(details.value("stepId"), "step");
      }
    };
    {
      EventStore events(temp.path());
      TcService tc(temp.path(), events, secret, writer);
      tc.call("tc.bin.metadata.update", input);
      if (frozen) {
        command = tc.previewForTesting(input);
        command["physical_step_id"] = "one";
      } else {
        input["requestId"] = "manual-one";
        const auto prepared = tc.call("tc.send.prepare", input).value("request").toObject();
        const auto binding = prepared.value("bindingMessage").toString();
        input["bindingMessage"] = binding;
        input["decision"] = "approve";
        input["operatorProof"] = QString::fromLatin1(QMessageAuthenticationCode::hash(
          binding.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex());
      }
      QCOMPARE(writes, 0);
      QSqlQuery q(events.database());
      if (fault == "before-write") {
        // SQLite can report a successful statement without inserting a row.
        QVERIFY(q.exec("CREATE TEMP TRIGGER ignore_intent BEFORE INSERT ON send_requests "
                       "WHEN NEW.state='LOCAL_SENDING' BEGIN SELECT RAISE(IGNORE); END"));
        if (frozen) {
          DispatchStop gate;
          gate.bind("m", "run");
          QVERIFY_EXCEPTION_THROWN(tc.sendFrozenForTesting(ResourceScope(input), command, "run", "step", {}, &gate), RuntimeError);
          QVERIFY(!gate.request("m", "run"));
        } else {
          QVERIFY_EXCEPTION_THROWN(tc.call("tc.send.confirm", input), RuntimeError);
        }
        QCOMPARE(writes, 0);
        return;
      } else if (fault == "receipt") {
        QVERIFY(q.exec("CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE ON send_requests "
                       "WHEN NEW.state='LOCAL_UDP_WRITTEN' BEGIN SELECT RAISE(ABORT,'receipt'); END"));
      } else if (fault == "commit") {
        // Both SQL writes succeed. The deferred constraint fails only at COMMIT.
        QVERIFY(q.exec("PRAGMA foreign_keys=ON"));
        QVERIFY(q.exec("CREATE TEMP TABLE known_receipts(id INTEGER PRIMARY KEY)"));
        QVERIFY(q.exec("CREATE TEMP TABLE check_receipt(id INTEGER REFERENCES known_receipts(id) "
                       "DEFERRABLE INITIALLY DEFERRED)"));
        QVERIFY(q.exec("CREATE TEMP TRIGGER reject_commit AFTER INSERT ON events "
                       "WHEN NEW.type='tc.send.udpWritten' BEGIN INSERT INTO check_receipt VALUES(1); END"));
      } else if (fault != "writer") {
        const auto condition = fault == "event" ? "NEW.type='tc.send.udpWritten'" : "NEW.type!='tc.send.authorization'";
        QVERIFY(q.exec(QStringLiteral("CREATE TEMP TRIGGER reject_event BEFORE INSERT ON events "
                                    "WHEN %1 BEGIN SELECT RAISE(ABORT,'event'); END").arg(condition)));
      }
      DispatchStop gate;
      gate.bind("m", "run");
      try {
        if (frozen) {
          tc.sendFrozenForTesting(ResourceScope(input), command, "run", "step", {}, &gate);
          QFAIL("runner must not advance after an uncertain write");
        }
        const auto response = tc.call("tc.send.confirm", input);
        QCOMPARE(response.value("status"), "STATE_UNCERTAIN");
        const auto receipt = response.value("request").toObject();
        QCOMPARE(receipt.value("state"), "STATE_UNCERTAIN");
        QCOMPARE(receipt.value("deviceResult"), "UNKNOWN");
        QVERIFY(!receipt.contains("payloadBase64"));
        requestId = receipt.value("requestId").toString();
      } catch (const RuntimeError& error) {
        QCOMPARE(error.code, QStringLiteral("STATE_UNCERTAIN"));
        QVERIFY(frozen);
        QVERIFY(!gate.request("m", "run"));
        requestId = error.detail.value("requestId").toString();
      } catch (...) { QFAIL("unclassified dispatch exception"); }
      QVERIFY(!requestId.isEmpty());
      QCOMPARE(writes, 1);
      QVERIFY(q.exec("SELECT state FROM send_requests"));
      QVERIFY(q.next());
      QCOMPARE(q.value(0).toString(), fault == "all-events" ? QStringLiteral("LOCAL_SENDING") : QStringLiteral("STATE_UNCERTAIN"));
      q.finish();
      if (fault != "all-events") checkEvent(events);
      duplicate(tc);
      QVERIFY(q.exec("SELECT COUNT(*) FROM events WHERE type IN ('tc.send.failed','tc.send.udpWritten')"));
      QVERIFY(q.next());
      QCOMPARE(q.value(0).toInt(), 0);
    }
    EventStore reopened(temp.path());
    TcService tc(temp.path(), reopened, secret, writer);
    checkEvent(reopened);
    duplicate(tc);
  }
  void incompleteDurableWriteBecomesUncertainAfterReopen() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    { EventStore events(temp.path()); QSqlQuery q(events.database()); QVERIFY(q.exec("INSERT INTO send_requests VALUES('uncertain-1','model','LOCAL_SENDING','{\"requestId\":\"uncertain-1\"}')")); }
    { EventStore reopened(temp.path()); QSqlQuery q(reopened.database()); QVERIFY(q.exec("SELECT state FROM send_requests WHERE requestId='uncertain-1'")); QVERIFY(q.next()); QCOMPARE(q.value(0).toString(), QStringLiteral("STATE_UNCERTAIN")); }
  }
};
QTEST_GUILESS_MAIN(SendGateTest)
#include "test_send_gate.moc"
