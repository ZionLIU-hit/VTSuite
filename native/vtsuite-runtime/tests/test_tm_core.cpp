#include "TmService.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "protocol/ProtocolJsonCodec.h"
#include "protocol/LegacyFrameDecoder.h"
#include "formula/FormulaEngine.h"
#include "core/TelemetryStore.h"
#include "history/simple/SimpleHistory.h"
#include "history/HistoryStore.h"
#include "history/RawPacketCodec.h"
#include "history/HistoryRecordReader.h"
#include <QSysInfo>
#include <QSqlDatabase>
#include <QSqlError>
#include <QSqlQuery>
#include <QtTest>
#include <QTemporaryDir>
#include <QUdpSocket>
#include <QJsonDocument>
#include <QSaveFile>
using namespace vtsuite;
class TmCoreTest : public QObject {
  Q_OBJECT
  QJsonObject field(QString id,int position,QString type="UInt8",int length=1) {return {{"id",id},{"name",id},{"dataType",type},{"streamPosition",position},{"declaredLength",length}};}
  QJsonObject protocol(QJsonArray fields) {return {{"schemaVersion","2.0"},{"protocolName","合成遥测协议"},{"protocolId","tm-test"},{"telemetry",fields}};}
  QJsonObject params(const QString& directory) {return {{"modelId","test-model"},{"scope",QJsonObject{{"modelId","test-model"},{"rootPath",directory},{"sources",QJsonArray{QJsonObject{{"id","protocols"},{"modelId","test-model"},{"type","directory"},{"absolutePath",directory},{"resourceKind","tm_protocol"}}}}}}};}
private slots:
  void exactUnsignedAndNoData() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-uint64-XXXXXX");QVERIFY(dir.isValid());TmService tm(dir.path());auto p=params(dir.path());p["protocol"]=protocol({field("U64",0,"UInt64",8)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};p["activate"]=true;
    auto created=tm.call("tm.protocol.create",p);p["resourceId"]=created.value("resourceId");p.remove("protocol");p.remove("saveTo");
    const auto before=tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject();QCOMPARE(before.value("quality").toString(),QString("NO_DATA"));QVERIFY(before.value("rawValue").isNull());
    p["hex"]="FFFFFFFFFFFFFFFF";auto decoded=tm.call("tm.decode",p).value("items").toArray();QCOMPARE(decoded.size(),1);QCOMPARE(decoded.first().toObject().value("rawValue").toString(),QString("18446744073709551615"));QCOMPARE(decoded.first().toObject().value("engineeringValue").toString(),QString("18446744073709551615"));QCOMPARE(decoded.first().toObject().value("displayValue").toString(),QString("18446744073709551615"));
    QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("quality").toString(),QString("NO_DATA"));
    p["apply"]=true;tm.call("tm.decode",p);QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("18446744073709551615"));
  }
  void patchPreservesUnseenFieldsAndRejectsStaleVersion() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-patch-XXXXXX");TmService tm(dir.path());auto p=params(dir.path());p["protocol"]=protocol({field("A",0),field("B",1),field("C",2)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};p["activate"]=true;auto created=tm.call("tm.protocol.create",p);p.remove("protocol");p.remove("saveTo");p["resourceId"]=created.value("resourceId");p["version"]=created.value("version");auto changed=field("B",1);changed["name"]="修改后的中文";p["changes"]=QJsonArray{QJsonObject{{"index",1},{"definition",changed}}};QVERIFY(tm.call("tm.protocol.validate",p).value("valid").toBool());auto result=tm.call("tm.protocol.patch",p);QCOMPARE(result.value("total").toInt(),3);auto defs=result.value("definitions").toArray();QCOMPARE(defs[0].toObject().value("id").toString(),QString("A"));QCOMPARE(defs[1].toObject().value("name").toString(),QString("修改后的中文"));QCOMPARE(defs[2].toObject().value("id").toString(),QString("C"));
    bool stale=false;try{tm.call("tm.protocol.patch",p);}catch(const RuntimeError& e){stale=e.code=="VERSION_CONFLICT";}QVERIFY(stale);
  }
  void embeddedProtocolSetSurvivesMissingOrigin() {
    auto child=protocol({field("A",0)});QJsonObject set{{"documentType","vtm.protocol-set"},{"schemaVersion","1.0"},{"protocolSetId","set"},{"protocolSetName","组合协议"},{"sources",QJsonArray{QJsonObject{{"sourceId","source-a"},{"groupName","来源一"},{"originalFilename","deleted-original.json"},{"channel","onboard"},{"protocol",child}}}}};QVector<TelemetryDefinition> defs;QJsonObject metadata;QString error;QVERIFY2(ProtocolJsonCodec::loadFromObject(set,&defs,&error,&metadata),qPrintable(error));QCOMPARE(defs.size(),1);QVERIFY(defs.first().sourceIds.contains("source-a"));LegacyFrameDecoder decoder;QVERIFY2(decoder.configure(defs,&error),qPrintable(error));TelemetryBatch batch;QVERIFY2(decoder.decodePacket(QByteArray::fromHex("2A"),123,&batch,&error),qPrintable(error));QCOMPARE(batch.updates.size(),1);QCOMPARE(batch.updates.first().rawInteger,QString("42"));
  }
  void protocolSetChannelsMatchExplicitDecodeAndLiveUdp() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-channels-XXXXXX");QVERIFY(dir.isValid());TmService tm(dir.path());auto p=params(dir.path());
    const QJsonObject set{{"documentType","vtm.protocol-set"},{"schemaVersion","1.0"},{"protocolSetId","channels"},{"protocolSetName","双通道协议集"},{"sources",QJsonArray{QJsonObject{{"sourceId","primary"},{"groupName","主遥测"},{"originalFilename","primary.json"},{"channel","onboard"},{"protocol",protocol({field("TM001",0),field("TM002",1)})}},QJsonObject{{"sourceId","secondary"},{"groupName","动力学"},{"originalFilename","secondary.json"},{"channel","dynamics"},{"protocol",protocol({field("DYN001",0)})}}}}};
    p["protocol"]=set;p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","set.json"}};p["activate"]=true;const auto created=tm.call("tm.protocol.create",p);p.remove("protocol");p.remove("saveTo");p["resourceId"]=created.value("resourceId");p["hex"]="6307";p["timestampNs"]="123000000";p["channel"]="telemetry";auto main=tm.call("tm.decode",p).value("items").toArray();QCOMPARE(main.size(),2);QCOMPARE(main[0].toObject().value("identity").toObject().value("sourceId").toString(),QString("primary"));QCOMPARE(main[0].toObject().value("rawValue").toString(),QString("99"));QCOMPARE(main[1].toObject().value("rawValue").toString(),QString("7"));p["channel"]="onboard";QCOMPARE(tm.call("tm.decode",p).value("items").toArray(),main);p["channel"]="dynamics";p["hex"]="05";auto dynamics=tm.call("tm.decode",p).value("items").toArray();QCOMPARE(dynamics.size(),1);QCOMPARE(dynamics.first().toObject().value("telemetryId").toString(),QString("DYN001"));QCOMPARE(dynamics.first().toObject().value("rawValue").toString(),QString("5"));QCOMPARE(dynamics.first().toObject().value("quality").toString(),QString("VALID"));p.remove("channel");p["hex"]="6307";QCOMPARE(tm.call("tm.decode",p).value("items").toArray().size(),3);p.remove("hex");
    QUdpSocket mainProbe,dynamicsProbe;QVERIFY(mainProbe.bind(QHostAddress::LocalHost,0));QVERIFY(dynamicsProbe.bind(QHostAddress::LocalHost,0));const auto mainPort=mainProbe.localPort(),dynamicsPort=dynamicsProbe.localPort();mainProbe.close();dynamicsProbe.close();auto scope=p.value("scope").toObject();scope["receiverConfigurations"]=QJsonObject{{"main",QJsonObject{{"id","main"},{"channel","telemetry"},{"bindAddress","127.0.0.1"},{"port",mainPort}}},{"dynamics",QJsonObject{{"id","dynamics"},{"channel","dynamics"},{"bindAddress","127.0.0.1"},{"port",dynamicsPort}}}};p["scope"]=scope;p["configurationId"]="main";tm.call("tm.source.start",p);p["configurationId"]="dynamics";tm.call("tm.source.start",p);QUdpSocket sender;QCOMPARE(sender.writeDatagram(QByteArray::fromHex("6307"),QHostAddress::LocalHost,mainPort),qint64(2));QTest::qWait(100);const auto before=tm.call("tm.telemetry.values",p).value("items").toArray();QCOMPARE(before[0].toObject().value("rawValue").toString(),QString("99"));QCOMPARE(before[1].toObject().value("rawValue").toString(),QString("7"));QVERIFY(!before[2].toObject().value("hasData").toBool());QCOMPARE(sender.writeDatagram(QByteArray::fromHex("05"),QHostAddress::LocalHost,dynamicsPort),qint64(1));QTest::qWait(100);const auto after=tm.call("tm.telemetry.values",p).value("items").toArray();QCOMPARE(after[0],before[0]);QCOMPARE(after[1],before[1]);QCOMPARE(after[2].toObject().value("rawValue").toString(),QString("5"));QCOMPARE(after[2].toObject().value("quality").toString(),QString("VALID"));p.remove("configurationId");tm.call("tm.source.stop",p);
    auto unboundSet=set;auto sources=unboundSet.value("sources").toArray();sources.append(QJsonObject{{"sourceId","common"},{"groupName","未绑定来源"},{"originalFilename","common.json"},{"channel","unbound"},{"protocol",protocol({field("COMMON",0)})}});unboundSet["sources"]=sources;auto q=params(dir.path());q["protocol"]=unboundSet;q["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","unbound.json"}};const auto unbound=tm.call("tm.protocol.create",q);q.remove("protocol");q.remove("saveTo");q["resourceId"]=unbound.value("resourceId");q["hex"]="6307";q["channel"]="telemetry";QCOMPARE(tm.call("tm.decode",q).value("items").toArray().size(),3);q["hex"]="05";q["channel"]="dynamics";QCOMPARE(tm.call("tm.decode",q).value("items").toArray().size(),2);q.remove("channel");QCOMPARE(tm.call("tm.decode",q).value("items").toArray().size(),4);
  }
  void udpUpdatesWithoutUiPolling() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-udp-XXXXXX");TmService tm(dir.path());auto p=params(dir.path());p["protocol"]=protocol({field("A",0)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};p["activate"]=true;tm.call("tm.protocol.create",p);p.remove("protocol");p.remove("saveTo");
    QUdpSocket portProbe;QVERIFY(portProbe.bind(QHostAddress::LocalHost,0));auto port=portProbe.localPort();portProbe.close();auto scope=p.value("scope").toObject();scope["receiverConfigurations"]=QJsonObject{{"rx",QJsonObject{{"id","rx"},{"channel","telemetry"},{"bindAddress","127.0.0.1"},{"port",port}}}};p["scope"]=scope;p["configurationId"]="rx";QVERIFY(tm.call("tm.source.start",p).value("running").toBool());QUdpSocket sender;QCOMPARE(sender.writeDatagram(QByteArray::fromHex("2A"),QHostAddress::LocalHost,port),qint64(1));
    QTest::qWait(100);auto status=tm.call("tm.source.status",p);QCOMPARE(status.value("receivedDatagrams").toInt(),1);QCOMPARE(status.value("decodedPackets").toInt(),1);auto value=tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject();QCOMPARE(value.value("rawValue").toString(),QString("42"));QVERIFY(value.value("hasData").toBool());
    QUdpSocket dynamicsProbe;QVERIFY(dynamicsProbe.bind(QHostAddress::LocalHost,0));const auto dynamicsPort=dynamicsProbe.localPort();dynamicsProbe.close();auto configs=scope.value("receiverConfigurations").toObject();configs["dyn"]=QJsonObject{{"id","dyn"},{"channel","dynamics"},{"bindAddress","127.0.0.1"},{"port",dynamicsPort}};scope["receiverConfigurations"]=configs;p["scope"]=scope;p["configurationId"]="dyn";auto both=tm.call("tm.source.start",p);QVERIFY(both.value("mainRunning").toBool());QVERIFY(both.value("dynamicsRunning").toBool());QCOMPARE(sender.writeDatagram(QByteArray::fromHex("2B"),QHostAddress::LocalHost,dynamicsPort),qint64(1));QTest::qWait(100);QCOMPARE(tm.call("tm.source.status",p).value("receivedDatagrams").toInt(),2);QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("43"));
    tm.call("tm.source.stop",p);auto onlyMain=tm.call("tm.source.status",p);QVERIFY(onlyMain.value("mainRunning").toBool());QVERIFY(!onlyMain.value("dynamicsRunning").toBool());p.remove("configurationId");tm.call("tm.source.stop",p);QVERIFY(!tm.call("tm.source.status",p).value("running").toBool());
  }
  void samePhysicalProtocolAliasesKeepLiveStateAndRecording() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-alias-XXXXXX");QVERIFY(dir.isValid());TmService tm(dir.path());auto p=params(dir.path());p["protocol"]=protocol({field("A",0)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};p["activate"]=true;const auto created=tm.call("tm.protocol.create",p);const auto directoryId=created.value("resourceId").toString();p.remove("protocol");p.remove("saveTo");p["resourceId"]=directoryId;
    auto scope=p.value("scope").toObject();auto sources=scope.value("sources").toArray();sources.append(QJsonObject{{"id","exact-file"},{"modelId","test-model"},{"type","file"},{"absolutePath",dir.filePath("test.json")},{"resourceKind","tm_protocol"}});scope["sources"]=sources;const auto fileId=ResourceScope::id("exact-file","");
    QUdpSocket probe;QVERIFY(probe.bind(QHostAddress::LocalHost,0));const auto port=probe.localPort();probe.close();scope["receiverConfigurations"]=QJsonObject{{"rx",QJsonObject{{"id","rx"},{"channel","telemetry"},{"bindAddress","127.0.0.1"},{"port",port}}}};p["scope"]=scope;p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","capture.sqlite"}};tm.call("tm.recording.start",p);p.remove("saveTo");p["configurationId"]="rx";tm.call("tm.source.start",p);QUdpSocket sender;QCOMPARE(sender.writeDatagram(QByteArray::fromHex("2A"),QHostAddress::LocalHost,port),qint64(1));QTest::qWait(100);
    const auto before=tm.call("tm.source.status",p);QCOMPARE(before.value("receivedDatagrams").toInt(),1);QVERIFY(before.value("recording").toObject().value("active").toBool());p["resourceId"]=fileId;QString openError;try{tm.call("tm.protocol.open",p);}catch(const RuntimeError& error){openError=error.code+": "+error.message;}QVERIFY2(openError.isEmpty(),qPrintable(openError));
    const auto after=tm.call("tm.source.status",p);QCOMPARE(after.value("activeResourceId").toString(),directoryId);QVERIFY(after.value("running").toBool());QCOMPARE(after.value("receivedDatagrams"),before.value("receivedDatagrams"));QCOMPARE(after.value("decodedPackets"),before.value("decodedPackets"));QCOMPARE(after.value("recording").toObject().value("path"),before.value("recording").toObject().value("path"));QVERIFY(after.value("recording").toObject().value("active").toBool());QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("42"));QVERIFY(tm.call("tm.source.start",p).value("running").toBool());
    tm.call("tm.source.stop",p);tm.call("tm.recording.stop",p);tm.call("tm.protocol.open",p);QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("42"));p["hex"]="2B";p["apply"]=true;tm.call("tm.decode",p);QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("43"));QCOMPARE(tm.call("tm.source.status",p).value("activeResourceId").toString(),directoryId);
    p["resourceId"]=directoryId;const auto version=created.value("version");p["configurationId"]="rx";p.remove("hex");p.remove("apply");tm.call("tm.source.start",p);auto replacement=protocol({field("A",0)});replacement["protocolName"]="不同磁盘版本";QSaveFile changed(dir.filePath("test.json"));QVERIFY(changed.open(QIODevice::WriteOnly));QVERIFY(changed.write(QJsonDocument(replacement).toJson())>0);QVERIFY(changed.commit());p["resourceId"]=fileId;bool runningGuard=false;try{tm.call("tm.protocol.open",p);}catch(const RuntimeError& error){runningGuard=error.code=="RECEIVER_RUNNING";}QVERIFY(runningGuard);QCOMPARE(tm.call("tm.source.status",p).value("protocolVersion"),version);QCOMPARE(tm.call("tm.telemetry.values",p).value("protocolVersion"),version);QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("43"));
    QSaveFile other(dir.filePath("other.json"));QVERIFY(other.open(QIODevice::WriteOnly));QVERIFY(other.write(QJsonDocument(protocol({field("A",0)})).toJson())>0);QVERIFY(other.commit());p["resourceId"]=ResourceScope::id("protocols","other.json");bool differentFileGuard=false;try{tm.call("tm.protocol.open",p);}catch(const RuntimeError& error){differentFileGuard=error.code=="RECEIVER_RUNNING";}QVERIFY(differentFileGuard);bool differentValuesGuard=false;try{tm.call("tm.telemetry.values",p);}catch(const RuntimeError& error){differentValuesGuard=error.code=="PROTOCOL_NOT_ACTIVE";}QVERIFY(differentValuesGuard);tm.call("tm.source.stop",p);p["resourceId"]=fileId;const auto reopened=tm.call("tm.protocol.open",p);QVERIFY(reopened.value("version")!=version);QVERIFY(!tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("hasData").toBool());p["resourceId"]=directoryId;QCOMPARE(tm.call("tm.telemetry.values",p).value("protocolVersion"),reopened.value("version"));QCOMPARE(tm.call("tm.source.status",p).value("activeResourceId").toString(),fileId);
  }
  void emptyAutomaticRecordingLifecycle_data() {
    QTest::addColumn<QString>("stopMode");
    QTest::newRow("last receiver stops") << QString("source");
    QTest::newRow("explicitly stop automatic recording") << QString("recording");
    QTest::newRow("normal shutdown") << QString("shutdown");
    QTest::newRow("manual recording is retained") << QString("manual");
    QTest::newRow("failed receiver startup") << QString("bind-failure");
  }

  void emptyAutomaticRecordingLifecycle() {
    QFETCH(QString, stopMode);
    QTemporaryDir dir;
    QVERIFY(dir.isValid());
    const QDir database(dir.filePath("database"));
    QVERIFY(QDir().mkpath(database.path()));
    QString session, path;
    const bool manual = stopMode == "manual";
    try {
      TmService tm(dir.path());
      auto request = params(dir.path());
      request["protocol"] = protocol({field("A", 0)});
      request["saveTo"] = QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};
      request["activate"] = true;
      const auto created = tm.call("tm.protocol.create",request);
      request["resourceId"] = created.value("resourceId");
      request.remove("protocol");
      request.remove("saveTo");
      auto scope = request.value("scope").toObject();
      auto sources = scope.value("sources").toArray();
      sources.append(QJsonObject{{"id","data"},{"modelId","test-model"},{"type","directory"},
        {"category","试验数据"},{"absolutePath",dir.path()}});
      scope["sources"] = sources;

      QUdpSocket first, second;
      QVERIFY(first.bind(QHostAddress::LocalHost, 0, QUdpSocket::DontShareAddress));
      QVERIFY(second.bind(QHostAddress::LocalHost, 0, QUdpSocket::DontShareAddress));
      const auto config = [](const QString& id, quint16 port) {
        return QJsonObject{{"id",id},{"channel","telemetry"},{"bindAddress","127.0.0.1"},
                           {"shareAddress",false},{"port",int(port)}};
      };
      scope["receiverConfigurations"] = QJsonObject{
        {"a",config("a",first.localPort())},{"b",config("b",second.localPort())}};
      if (stopMode != "bind-failure") first.close();
      second.close();
      request["scope"] = scope;
      request["configurationId"] = "a";
      const QJsonObject target{{"sourceId","data"},{"relativePath","database/capture.sqlite"}};
      request["automaticRecordingTo"] = target;
      if (manual) {
        request["saveTo"] = target;
        tm.call("tm.recording.start",request);
        request.remove("saveTo");
      }
      if (stopMode == "bind-failure") {
        bool rejected = false;
        try { tm.call("tm.source.start",request); }
        catch (const RuntimeError& error) { rejected = error.code == "RECEIVER_START_FAILED"; }
        QVERIFY(rejected);
        QVERIFY(database.entryList({"*.sqlite*", "*.protocol.json"},QDir::Files).isEmpty());
        QVERIFY(QDir(database.filePath(".observations-v2")).entryList({"*.sqlite*"},QDir::Files).isEmpty());
        return;
      }
      const auto initial = tm.call("tm.source.start",request).value("recording").toObject();
      QVERIFY(initial.value("active").toBool());
      path = initial.value("path").toString();
      session = initial.value("raw").toObject().value("session_id").toString();
      QVERIFY(!session.isEmpty());
      QVERIFY(QFileInfo::exists(path));
      QVERIFY(QFileInfo::exists(database.filePath(session + ".protocol.json")));
      if (stopMode == "source") {
        request["configurationId"] = "b";
        tm.call("tm.source.start",request);
        const auto partial = tm.call("tm.source.stop",request).value("recording").toObject();
        QVERIFY(partial.value("active").toBool());
        QCOMPARE(partial.value("path").toString(),path);
        QVERIFY(QFileInfo::exists(path));
        request["configurationId"] = "a";
      }
      if (manual) {
        const auto partial = tm.call("tm.source.stop",request).value("recording").toObject();
        QVERIFY(partial.value("active").toBool());
      }
      if (stopMode != "shutdown") {
        const auto final = tm.call(stopMode == "source" ? "tm.source.stop" : "tm.recording.stop",
                                   request).value("recording").toObject();
        QVERIFY(!final.value("active").toBool());
        QCOMPARE(final.value("path").toString(),manual ? path : QString{});
      }
    } catch (const RuntimeError& error) {
      QFAIL(qPrintable(error.code + ": " + error.message));
    }
    QCOMPARE(QFileInfo::exists(path),manual);
    QCOMPARE(QFileInfo::exists(database.filePath(session + ".protocol.json")),manual);
    const auto sidecar = VtmHistory::SimpleHistory::rowObservationFile(database.path(),session,{});
    QCOMPARE(QFileInfo::exists(sidecar),manual);
    QCOMPARE(QFileInfo::exists(sidecar+".parts"),manual);
    if (!manual) {
      for (const auto& file : {path,sidecar})
        for (const auto* suffix : {"-wal","-shm",".writer.lock"})
          QVERIFY(!QFileInfo::exists(file + suffix));
    }
    QVERIFY(QFileInfo::exists(dir.filePath("test.json")));
  }

  void staleRecordingRecovery() {
    QTemporaryDir dir;
    QVERIFY(dir.isValid());
    TmService tm(dir.path());
    auto request = params(dir.path());
    auto scope = request.value("scope").toObject();
    scope["actor"] = QJsonObject{{"kind","ui"}};
    scope["sources"] = QJsonArray{QJsonObject{{"id","data"},{"modelId","test-model"},{"type","directory"},
                                              {"category","试验数据"},{"absolutePath",dir.path()}}};
    request["scope"] = scope;
    const QDir database(dir.filePath("database"));
    QVERIFY(QDir().mkpath(database.path()));
    const auto host = QSysInfo::machineHostName().toUtf8();
    QVERIFY(!host.isEmpty());
    for (const QString scenario : {"empty", "packet", "manual", "active", "remote"}) {
      const bool empty = scenario == "empty", packet = scenario == "packet";
      const QDir root(empty ? dir.path() : database.path());
      QString session;
      {
        HistoryStore raw;
        QString error;
        QVERIFY2(raw.start(root.path(), &error, true, scenario == "manual" ? HistoryStore::Origin::Manual : HistoryStore::Origin::Automatic), qPrintable(error));
        session = raw.status().value("session_id").toString();
        QVERIFY(!session.isEmpty());
        if (packet) QVERIFY(raw.append(QByteArray(8, 'x'), "fixture", "test", 1760000000000000000LL));
        raw.stop();
        QCOMPARE(raw.status().value("committed").toString(), packet ? QString("1") : QString("0"));
      }
      const auto path = root.filePath(session + ".sqlite");
      const auto snapshot = root.filePath(session + ".protocol.json");
      const auto sidecar = VtmHistory::SimpleHistory::rowObservationFile(database.path(), session, {});
      const auto json = QJsonDocument(protocol({field("A",0)})).toJson();
      QFile file(snapshot);
      QVERIFY(file.open(QIODevice::WriteOnly));
      QCOMPARE(file.write(json), json.size());
      file.close();
      {
        auto db = QSqlDatabase::addDatabase("QSQLITE", session);
        db.setDatabaseName(path);
        QVERIFY(db.open());
        QSqlQuery query(db);
        QVERIFY(query.exec("UPDATE session SET state='RECORDING', ended_ns=NULL"));
        QCOMPARE(query.numRowsAffected(), 1);
      }
      QSqlDatabase::removeDatabase(session);
      if (empty) {
        // Older recordings can have the raw file and its derived store in different directories.
        QVERIFY(QDir().mkpath(QFileInfo(sidecar).absolutePath()));
        auto store = VtmHistory::createCompactObservationStore(sidecar);
        store->initialize(session, "test-fingerprint", {}, {});
        QVERIFY(QFileInfo::exists(sidecar));
      }
      const auto pid = scenario == "active" ? QCoreApplication::applicationPid() : 2147483646LL;
      const auto owner = QByteArray::number(pid) + "\nvtsuite-runtime\n" +
                         (scenario == "remote" ? host + "-remote" : host) + "\n";
      QStringList locks{path + ".writer.lock"};
      if (empty) locks.append(sidecar + ".writer.lock");
      for (const auto& lock : locks) {
        QFile fake(lock);
        QVERIFY(fake.open(QIODevice::WriteOnly | QIODevice::NewOnly));
        QCOMPARE(fake.write(owner), owner.size());
      }
      const auto result = tm.call("tm.recording.recover", request);
      QCOMPARE(result.value("removed").toInt(-1), empty ? 1 : 0);
      QCOMPARE(result.value("unlocked").toInt(-1), (packet || scenario == "manual") ? 1 : 0);
      QCOMPARE(QFileInfo::exists(path), !empty);
      QCOMPARE(QFileInfo::exists(snapshot), !empty);
      QVERIFY(!QFileInfo::exists(sidecar));
      for (const auto& lock : locks) QCOMPARE(QFileInfo::exists(lock), scenario == "active" || scenario == "remote");
    }
  }

  void recordsFormalRawAndTypedUInt64InRecordingFamily() {
    QTemporaryDir dir(QDir::currentPath() + "/tm-record-XXXXXX");
    QVERIFY(dir.isValid());
    TmService tm(dir.path());
    auto request = params(dir.path());
    request["protocol"] = protocol({field("U64", 0, "UInt64", 8)});
    request["saveTo"] = QJsonObject{{"sourceId", "protocols"}, {"relativePath", "test.json"}};
    request["activate"] = true;
    tm.call("tm.protocol.create", request);
    request.remove("protocol");
    request["saveTo"] = QJsonObject{{"sourceId", "protocols"}, {"relativePath", "capture.sqlite"}};
    const auto recording = tm.call("tm.recording.start", request).value("recording").toObject();
    QVERIFY(recording.value("active").toBool());
    const auto raw = recording.value("raw").toObject();
    QCOMPARE(raw.value("journal_mode").toString().toLower(), QString("wal"));
    const QString file = recording.value("path").toString();
    const QString session = raw.value("session_id").toString();
    QVERIFY(QFileInfo(file).isFile());
    request["hex"] = "FFFFFFFFFFFFFFFF";
    request["apply"] = true;
    tm.call("tm.decode", request);
    tm.call("tm.recording.stop", request);

    const auto sidecar = VtmHistory::SimpleHistory::rowObservationFile(dir.path(), session, {});
    QVERIFY(QFileInfo(sidecar).isFile());
    QVector<TelemetryDefinition> definitions;
    QJsonObject metadata;
    QString error;
    QVERIFY2(ProtocolJsonCodec::loadFromFile(dir.filePath(session + ".protocol.json"), &definitions, &error, &metadata),
             qPrintable(error));
    HistoryCurrentProtocol protocolSnapshot;
    protocolSnapshot.setCurrent(definitions, metadata);
    try {
      auto store = VtmHistory::SimpleHistory::openObservationFile(sidecar, false);
      store->initialize(session, protocolSnapshot.decodeFingerprint(protocolSnapshot.generation()), {}, {});
      const auto variables = store->variables();
      QCOMPARE(variables.size(), 1);
      VtmHistory::ReadRequest read;
      read.variables = {variables.first().key};
      read.fromNs = 0;
      read.toNs = std::numeric_limits<qint64>::max();
      read.upperSequence = 1;
      std::atomic_bool cancel{false};
      QVector<VtmHistory::Observation> samples;
      store->visit(read, cancel, [&](const auto& observation) { samples.append(observation); return true; });
      QCOMPARE(samples.size(), 1);
      QCOMPARE(samples.first().raw.exactText(), QString("18446744073709551615"));
      QCOMPARE(samples.first().engineering.exactText(), QString("18446744073709551615"));
    } catch (const std::exception& failure) {
      QFAIL(failure.what());
    }

    const QString connection("tm-test-raw");
    {
      auto db = QSqlDatabase::addDatabase("QSQLITE", connection);
      db.setDatabaseName(file);
      QVERIFY(db.open());
      QSqlQuery query(db);
      QVERIFY(query.exec("SELECT seq,raw_length,raw FROM packet"));
      QVERIFY(query.next());
      QCOMPARE(query.value(0).toLongLong(), qint64(1));
      QCOMPARE(query.value(1).toInt(), 8);
      QCOMPARE(query.value(2).toByteArray(), QByteArray::fromHex("FFFFFFFFFFFFFFFF"));
    }
    QSqlDatabase::removeDatabase(connection);
  }
  void readOriginalBytesAcrossSchemas_data() {
    QTest::addColumn<int>("schema");
    QTest::newRow("schema 1") << 1;
    QTest::newRow("schema 3") << 3;
    QTest::newRow("schema 4 compressed") << 4;
  }
  void readOriginalBytesAcrossSchemas() {
    QFETCH(int, schema);
    QTemporaryDir dir;
    QVERIFY(dir.isValid());
    const QString path = dir.filePath("legacy.sqlite");
    const QString connectionName = dir.path();
    const QByteArray raw(1024, char(0xA5));
    {
      auto db = QSqlDatabase::addDatabase("QSQLITE", connectionName);
      db.setDatabaseName(path);
      QVERIFY2(db.open(), qPrintable(db.lastError().text()));
      QSqlQuery query(db);
      QVERIFY(query.exec(QString("PRAGMA user_version=%1").arg(schema)));
      const bool compressed = schema == 4;
      QVERIFY(query.exec(QStringLiteral("CREATE TABLE packet(seq INTEGER PRIMARY KEY,receive_ns INTEGER,"
                         "monotonic_ns INTEGER,source TEXT,channel TEXT,raw BLOB%1)")
                         .arg(compressed ? ",raw_length INTEGER" : "")));
      QVERIFY(query.prepare(QStringLiteral("INSERT INTO packet VALUES(1,100,90,'device','main',?%1)")
                            .arg(compressed ? ",?" : "")));
      query.addBindValue(compressed ? RawPacketCodec::encode(raw) : raw);
      if (compressed) query.addBindValue(raw.size());
      QVERIFY2(query.exec(), qPrintable(query.lastError().text()));
      db.close();
    }
    QSqlDatabase::removeDatabase(connectionName);
    HistoryRecordReader reader(path);
    QCOMPARE(reader.schemaVersion(), schema);
    QCOMPARE(reader.rawPacket(1).raw, raw);
    const auto batch = reader.readBatch(0, 1);
    QCOMPARE(batch.size(), 1);
    QCOMPARE(batch.first().raw, raw);
    const auto descending = reader.readReceiveDescending(0, 200, 1, 1, "device", "main");
    QCOMPARE(descending.size(), 1);
    QCOMPARE(descending.first().raw, raw);
    const auto queryBatch = reader.readQueryBatch(0, 1);
    QCOMPARE(queryBatch.size(), 1);
    QCOMPARE(queryBatch.first().raw, raw);
  }
  void rawPacketCodecPreservesBytesAndRejectsInvalidLengths() {
    const QByteArray repeated(1024, char(0x83));
    const auto stored = RawPacketCodec::encode(repeated);
    QVERIFY(stored.size() < repeated.size());
    QCOMPARE(RawPacketCodec::decode(stored, repeated.size(), 4), repeated);
    // Old schemas must never interpret arbitrary bytes as a compressed packet.
    QVERIFY_EXCEPTION_THROWN(RawPacketCodec::decode(stored, repeated.size(), 3), std::runtime_error);
    QVERIFY_EXCEPTION_THROWN(RawPacketCodec::decode(stored, repeated.size() + 1, 4), std::runtime_error);
    QByteArray corrupt = stored;
    corrupt[corrupt.size() - 1] = char(corrupt.at(corrupt.size() - 1) ^ 0xff);
    QVERIFY_EXCEPTION_THROWN(RawPacketCodec::decode(corrupt, repeated.size(), 4), std::runtime_error);
    const auto small = QByteArray::fromHex("01020304");
    QCOMPARE(RawPacketCodec::encode(small), small);
    QCOMPARE(RawPacketCodec::decode(small, small.size(), 4), small);
    QByteArray entropy(1024, '\0');
    quint32 state = 0x31415926;
    for (auto& byte : entropy) {
      state ^= state << 13; state ^= state >> 17; state ^= state << 5;
      byte = char(state & 255);
    }
    QCOMPARE(RawPacketCodec::encode(entropy), entropy);
    QCOMPARE(RawPacketCodec::decode(entropy, entropy.size(), 4), entropy);
    QCOMPARE(RawPacketCodec::decode(stored, stored.size(), 3), stored);
  }
  void telemetryValuesReturnOnlyChangedValuesWhenSequencesMatch() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-values-delta-XXXXXX");QVERIFY(dir.isValid());
    TmService tm(dir.path());auto p=params(dir.path());
    p["protocol"]=protocol({field("A",0),field("B",1)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","delta.json"}};p["activate"]=true;
    const auto created=tm.call("tm.protocol.create",p);p.remove("protocol");p.remove("saveTo");p["resourceId"]=created.value("resourceId");
    const auto identities=tm.call("tm.protocol.snapshot",p).value("definitions").toArray();
    const auto ref=[&](int i){const auto d=identities.at(i).toObject();return QJsonObject{{"sourceId",d.value("sourceId")},{"packetId",d.value("packetId")},{"telemetryId",d.value("id")}};};
    const QJsonArray refs{ref(0),ref(1)};p["references"]=refs;p["limit"]=2;
    const auto initial=tm.call("tm.telemetry.values",p);QCOMPARE(initial.value("items").toArray().size(),2);QCOMPARE(initial.value("total").toInt(),2);QVERIFY(initial.value("nextOffset").isNull());
    QJsonArray known;
    for(const auto& item:initial.value("items").toArray()){const auto value=item.toObject();known.append(QJsonObject{{"identity",value.value("identity")},{"updateSequence",value.value("updateSequence")},{"quality",value.value("quality")},{"hasData",value.value("hasData")},{"streamEpoch",value.value("streamEpoch")}});}
    p["knownValues"]=known;const auto unchanged=tm.call("tm.telemetry.values",p);QCOMPARE(unchanged.value("items").toArray().size(),0);QCOMPARE(unchanged.value("total").toInt(),2);QVERIFY(unchanged.value("nextOffset").isNull());
    p["hex"]="2A";p["apply"]=true;tm.call("tm.decode",p);p.remove("hex");p.remove("apply");
    const auto changed=tm.call("tm.telemetry.values",p);const auto updates=changed.value("items").toArray();QVERIFY(!updates.isEmpty());bool foundA=false;for(const auto& update:updates){const auto value=update.toObject();const auto key=value.value("identity").toObject().value("telemetryId").toString();foundA=foundA||key=="A";const auto old=known.at(key=="A"?0:1).toObject();QVERIFY(value.value("updateSequence")!=old.value("updateSequence")||value.value("quality")!=old.value("quality")||value.value("hasData")!=old.value("hasData"));}QVERIFY(foundA);QCOMPARE(updates.first().toObject().value("rawValue").toString(),QString("42"));QCOMPARE(changed.value("total").toInt(),2);QVERIFY(changed.value("nextOffset").isNull());
    for(const auto& update:updates){const auto value=update.toObject();const auto key=value.value("identity").toObject().value("telemetryId").toString();const int index=key=="A"?0:1;known[index]=QJsonObject{{"identity",value.value("identity")},{"updateSequence",value.value("updateSequence")},{"quality",value.value("quality")},{"hasData",value.value("hasData")},{"streamEpoch",value.value("streamEpoch")}};}
    p["knownValues"]=known;QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().size(),0);
  }
  void importsLargeXmlAsCompletePagedDraftAndConfirmsFormalProtocol() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-import-XXXXXX");QVERIFY(dir.isValid());TmService tm(dir.path());auto p=params(dir.path());QJsonArray fields;for(int i=0;i<6000;++i)fields.append(field(QString("TM%1").arg(i,4,10,QLatin1Char('0')),i));p["protocol"]=protocol(fields);p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","source.json"}};auto created=tm.call("tm.protocol.create",p);p.remove("protocol");p["resourceId"]=created.value("resourceId");p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","source.xml"}};auto exported=tm.call("tm.protocol.export",p);p["resourceId"]=exported.value("resourceId");p.remove("saveTo");p["limit"]=150;auto imported=tm.call("tm.protocol.import",p);QCOMPARE(imported.value("total").toInt(),6000);QCOMPARE(imported.value("definitions").toArray().size(),150);QVERIFY(QJsonDocument(imported).toJson(QJsonDocument::Compact).size()<1024*1024);QVERIFY(!imported.value("draft").toObject().contains("tables"));auto complete=imported.value("protocol").toObject();auto definitions=imported.value("definitions").toArray();p["draftId"]=imported.value("draftId");
    while(definitions.size()<6000){p["offset"]=definitions.size();auto page=tm.call("tm.protocol.importPage",p);QVERIFY(!page.value("definitions").toArray().isEmpty());QVERIFY(QJsonDocument(page).toJson(QJsonDocument::Compact).size()<1024*1024);for(const auto& definition:page.value("definitions").toArray())definitions.append(definition);}
    QCOMPARE(definitions.last().toObject().value("id").toString(),QString("TM5999"));complete["telemetry"]=definitions;p["protocol"]=complete;p["offset"]=0;auto validated=tm.call("tm.protocol.importValidate",p);QVERIFY2(validated.value("valid").toBool(),qPrintable(QString::fromUtf8(QJsonDocument(validated).toJson())));p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","normalized.json"}};const auto saved=tm.call("tm.protocol.importConfirm",p);QCOMPARE(saved.value("total").toInt(),6000);QFile file(dir.filePath("normalized.json"));QVERIFY(file.open(QIODevice::ReadOnly));QCOMPARE(QJsonDocument::fromJson(file.readAll()).object().value("telemetry").toArray().size(),6000);
  }
};
QTEST_GUILESS_MAIN(TmCoreTest)
#include "test_tm_core.moc"
