#include "TmService.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "protocol/ProtocolJsonCodec.h"
#include "protocol/LegacyFrameDecoder.h"
#include "formula/FormulaEngine.h"
#include "core/TelemetryStore.h"
#include "history/simple/Observation.h"
#include <QSqlDatabase>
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
  void udpUpdatesWithoutUiPolling() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-udp-XXXXXX");TmService tm(dir.path());auto p=params(dir.path());p["protocol"]=protocol({field("A",0)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};p["activate"]=true;tm.call("tm.protocol.create",p);p.remove("protocol");p.remove("saveTo");
    QUdpSocket portProbe;QVERIFY(portProbe.bind(QHostAddress::LocalHost,0));auto port=portProbe.localPort();portProbe.close();auto scope=p.value("scope").toObject();scope["receiverConfigurations"]=QJsonObject{{"rx",QJsonObject{{"id","rx"},{"channel","telemetry"},{"bindAddress","127.0.0.1"},{"port",port}}}};p["scope"]=scope;p["configurationId"]="rx";QVERIFY(tm.call("tm.source.start",p).value("running").toBool());QUdpSocket sender;QCOMPARE(sender.writeDatagram(QByteArray::fromHex("2A"),QHostAddress::LocalHost,port),qint64(1));
    QTest::qWait(100);auto status=tm.call("tm.source.status",p);QCOMPARE(status.value("receivedDatagrams").toInt(),1);QCOMPARE(status.value("decodedPackets").toInt(),1);auto value=tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject();QCOMPARE(value.value("rawValue").toString(),QString("42"));QVERIFY(value.value("hasData").toBool());
    QUdpSocket dynamicsProbe;QVERIFY(dynamicsProbe.bind(QHostAddress::LocalHost,0));const auto dynamicsPort=dynamicsProbe.localPort();dynamicsProbe.close();auto configs=scope.value("receiverConfigurations").toObject();configs["dyn"]=QJsonObject{{"id","dyn"},{"channel","dynamics"},{"bindAddress","127.0.0.1"},{"port",dynamicsPort}};scope["receiverConfigurations"]=configs;p["scope"]=scope;p["configurationId"]="dyn";auto both=tm.call("tm.source.start",p);QVERIFY(both.value("mainRunning").toBool());QVERIFY(both.value("dynamicsRunning").toBool());QCOMPARE(sender.writeDatagram(QByteArray::fromHex("2B"),QHostAddress::LocalHost,dynamicsPort),qint64(1));QTest::qWait(100);QCOMPARE(tm.call("tm.source.status",p).value("receivedDatagrams").toInt(),2);QCOMPARE(tm.call("tm.telemetry.values",p).value("items").toArray().first().toObject().value("rawValue").toString(),QString("43"));
    tm.call("tm.source.stop",p);auto onlyMain=tm.call("tm.source.status",p);QVERIFY(onlyMain.value("mainRunning").toBool());QVERIFY(!onlyMain.value("dynamicsRunning").toBool());p.remove("configurationId");tm.call("tm.source.stop",p);QVERIFY(!tm.call("tm.source.status",p).value("running").toBool());
  }
  void recordsFormalRawAndTypedUInt64InSameSqlite() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-record-XXXXXX");QVERIFY(dir.isValid());TmService tm(dir.path());auto p=params(dir.path());p["protocol"]=protocol({field("U64",0,"UInt64",8)});p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","test.json"}};p["activate"]=true;tm.call("tm.protocol.create",p);p.remove("protocol");p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","capture.sqlite"}};
    auto started=tm.call("tm.recording.start",p);auto record=started.value("recording").toObject();QVERIFY(record.value("active").toBool());auto rawStatus=record.value("raw").toObject();QCOMPARE(rawStatus.value("journal_mode").toString().toLower(),QString("wal"));const auto file=record.value("path").toString();QVERIFY(QFileInfo::exists(file));p["hex"]="FFFFFFFFFFFFFFFF";p["apply"]=true;tm.call("tm.decode",p);tm.call("tm.recording.stop",p);
    auto store=VtmHistory::openSQLite(file,false);auto vars=store->variables();QCOMPARE(vars.size(),1);VtmHistory::ReadRequest read;read.variables={vars.first().key};read.fromNs=0;read.toNs=std::numeric_limits<qint64>::max();read.upperSequence=1;std::atomic_bool cancel=false;QVector<VtmHistory::Observation> samples;store->visit(read,cancel,[&](const auto& o){samples.append(o);return true;});QCOMPARE(samples.size(),1);QCOMPARE(samples.first().raw.exactText(),QString("18446744073709551615"));QCOMPARE(samples.first().engineering.exactText(),QString("18446744073709551615"));
    const auto connection=QString("tm-test-raw");{auto db=QSqlDatabase::addDatabase("QSQLITE",connection);db.setDatabaseName(file);QVERIFY(db.open());QSqlQuery query(db);QVERIFY(query.exec("SELECT seq,raw_length,raw FROM packet"));QVERIFY(query.next());QCOMPARE(query.value(0).toLongLong(),qint64(1));QCOMPARE(query.value(1).toInt(),8);QCOMPARE(query.value(2).toByteArray(),QByteArray::fromHex("FFFFFFFFFFFFFFFF"));query.finish();db.close();}QSqlDatabase::removeDatabase(connection);
  }
  void importsLargeXmlAsCompletePagedDraftAndConfirmsFormalProtocol() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-import-XXXXXX");QVERIFY(dir.isValid());TmService tm(dir.path());auto p=params(dir.path());QJsonArray fields;for(int i=0;i<6000;++i)fields.append(field(QString("TM%1").arg(i,4,10,QLatin1Char('0')),i));p["protocol"]=protocol(fields);p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","source.json"}};auto created=tm.call("tm.protocol.create",p);p.remove("protocol");p["resourceId"]=created.value("resourceId");p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","source.xml"}};auto exported=tm.call("tm.protocol.export",p);p["resourceId"]=exported.value("resourceId");p.remove("saveTo");p["limit"]=150;auto imported=tm.call("tm.protocol.import",p);QCOMPARE(imported.value("total").toInt(),6000);QCOMPARE(imported.value("definitions").toArray().size(),150);QVERIFY(QJsonDocument(imported).toJson(QJsonDocument::Compact).size()<1024*1024);QVERIFY(!imported.value("draft").toObject().contains("tables"));auto complete=imported.value("protocol").toObject();auto definitions=imported.value("definitions").toArray();p["draftId"]=imported.value("draftId");
    while(definitions.size()<6000){p["offset"]=definitions.size();auto page=tm.call("tm.protocol.importPage",p);QVERIFY(!page.value("definitions").toArray().isEmpty());QVERIFY(QJsonDocument(page).toJson(QJsonDocument::Compact).size()<1024*1024);for(const auto& definition:page.value("definitions").toArray())definitions.append(definition);}
    QCOMPARE(definitions.last().toObject().value("id").toString(),QString("TM5999"));complete["telemetry"]=definitions;p["protocol"]=complete;p["offset"]=0;auto validated=tm.call("tm.protocol.importValidate",p);QVERIFY2(validated.value("valid").toBool(),qPrintable(QString::fromUtf8(QJsonDocument(validated).toJson())));p["saveTo"]=QJsonObject{{"sourceId","protocols"},{"relativePath","normalized.json"}};const auto saved=tm.call("tm.protocol.importConfirm",p);QCOMPARE(saved.value("total").toInt(),6000);QFile file(dir.filePath("normalized.json"));QVERIFY(file.open(QIODevice::ReadOnly));QCOMPARE(QJsonDocument::fromJson(file.readAll()).object().value("telemetry").toArray().size(),6000);
  }
};
QTEST_GUILESS_MAIN(TmCoreTest)
#include "test_tm_core.moc"
