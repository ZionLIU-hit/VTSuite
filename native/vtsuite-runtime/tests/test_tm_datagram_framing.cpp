#include "DatagramRouting.h"
#include "ProtocolJsonCodec.h"
#include "TelemetryProtocolModel.h"
#include "datasource/UdpTelemetrySource.h"

#include <QtTest>
#include <QJsonDocument>
#include <QUdpSocket>
#include <QSignalSpy>
#include <algorithm>
namespace {
QJsonObject primary() {
 return QJsonDocument::fromJson(R"({"schemaVersion":"1.0","offsetBase":"payload_start",
 "templates":[{"id":"p","fields":[
 {"id":"id","startBit":0,"width":16,"role":"packet_identifier","byteOrder":"BigEndian"},
 {"id":"seq","startBit":16,"width":16,"role":"sequence_counter"},
 {"id":"len","startBit":32,"width":16,"role":"packet_length","byteOrder":"BigEndian"}],
 "payload":{"offsetBit":48}}],
 "packets":[{"id":"packet","name":"packet","templateId":"p","match":[{"fieldId":"id","value":1552}]}]})").object();
}
QByteArray packet(int size,int value=7) {
 QByteArray b(size,'\0');b[0]=6;b[1]=0x10;b[4]=char((size-7)>>8);b[5]=char(size-7);if(size>6)b[6]=char(value);return b;
}
QByteArray aggregate(const QList<QByteArray>& packets) {
 QByteArray body;for(const auto& b:packets)body+=b;
 QByteArray prefix;prefix.append(char(body.size()>>8));prefix.append(char(body.size()));return prefix+body;
}
}
class DatagramFramingTest:public QObject {
 Q_OBJECT
private slots:
 void rawStreamsWithoutLengthRulesAreNotSliced() {
  ProtocolDatagramFraming framing;framing.configure({});
  for(const auto& prefix:{QByteArray::fromHex("0618"),QByteArray::fromHex("FEFEFEFE")}) {
   QByteArray raw(1024,'x');raw.replace(0,prefix.size(),prefix);QVector<QByteArray> frames;
   routeTelemetryDatagram(raw,false,framing,[&](const QByteArray& frame,bool,bool,bool){frames.append(frame);return true;});
   QCOMPARE(frames,QVector<QByteArray>{raw});
  }
 }
 void standaloneAndMixedAggregate() {
  ProtocolDatagramFraming framing;framing.configure(primary());
  for(int size:{86,182,204,1024}) {
   const auto b=packet(size);QVector<QByteArray> frames;
   routeTelemetryDatagram(b,false,framing,[&](const QByteArray& f,bool,bool,bool){frames.append(f);return true;});
   QCOMPARE(frames,QVector<QByteArray>{b});
  }
  const QList<QByteArray> expected{packet(182),packet(204),packet(86)};const auto raw=aggregate(expected);
  QVector<QByteArray> frames;QVector<int> offsets;DatagramRoutingSlice slice;
  routeTelemetryDatagram(raw,false,framing,[&](const QByteArray& f,bool,bool,bool){frames.append(f);offsets.append(slice.offset);return true;},nullptr,&slice);
  QCOMPARE(frames,expected);QCOMPARE(offsets,QVector<int>({2,184,388}));
 }
 void concatenatedFramesAndDeclaredZeroPadding() {
  ProtocolDatagramFraming framing;framing.configure(primary());
  const auto a=packet(182,3),b=packet(204,8);const auto raw=a+b+QByteArray(2,'\0');
  QVector<QByteArray> frames;routeTelemetryDatagram(raw,false,framing,[&](const QByteArray& f,bool,bool,bool){frames.append(f);return true;});
  QCOMPARE(frames,QVector<QByteArray>({a,b}));
  auto bad=raw;bad[bad.size()-1]=1;frames.clear();routeTelemetryDatagram(bad,false,framing,[&](const QByteArray& f,bool,bool,bool){frames.append(f);return false;});
  QCOMPARE(frames,QVector<QByteArray>{bad});
 }
 void dynamicsLengthsAndNoSilentStatusDrop() {
  auto model=primary();ProtocolDatagramFraming framing;framing.configure(model);
  for(int n:{24,84,163,268,524,904,3338}) {
   QByteArray b=QByteArray::fromHex("FEFEFEFE");quint32 size=n+8;
   for(int i=0;i<4;++i)b.append(char(size>>(8*i)));b+=QByteArray(n,'x');
   int calls=0;bool correct=true;routeTelemetryDatagram(b,true,framing,[&](const QByteArray& f,bool dyn,bool,bool){++calls;correct &= dyn && f==b.mid(8);return true;});QCOMPARE(calls,1);QVERIFY(correct);
  }
 }
 void markerEnvelopePreservesPhysicalIngressAndReportsMalformedEnvelope() {
  auto model=primary();ProtocolDatagramFraming framing;framing.configure(model);
  QByteArray enveloped=QByteArray::fromHex("FEFEFEFE0B000000")+QByteArray::fromHex("0610AA");
  bool called=false;bool logicalDynamics=true;bool innerMatches=false;DatagramRoutingSummary summary;
  routeTelemetryDatagram(enveloped,false,framing,[&](const QByteArray& inner,bool dynamics,bool,bool){
   called=true;logicalDynamics=dynamics;innerMatches=inner==QByteArray::fromHex("0610AA");return true;
  },nullptr,nullptr,&summary);
  QVERIFY(called);QVERIFY(innerMatches);QVERIFY(!logicalDynamics);QCOMPARE(summary.logicalFrames,1);
  QCOMPARE(summary.outerEnvelope,QStringLiteral("FEFEFEFE"));QVERIFY(!summary.malformedEnvelope);

  for(const QByteArray& malformed:{QByteArray::fromHex("FEFEFEFE"),
                                    QByteArray::fromHex("FEFEFEFE0C0000000610AA")}) {
   called=false;summary={};
   routeTelemetryDatagram(malformed,false,framing,[&](const QByteArray&,bool,bool,bool){called=true;return true;},
                          nullptr,nullptr,&summary);
   QVERIFY(!called);QVERIFY(summary.malformedEnvelope);QCOMPARE(summary.logicalFrames,0);
   QCOMPARE(summary.outerEnvelope,QStringLiteral("FEFEFEFE"));QVERIFY(summary.failureOffset>=0);
  }
 }
 void malformedAggregateDoesNotPublishPartialFrames() {
  ProtocolDatagramFraming framing;framing.configure(primary());
  auto broken=aggregate({packet(182),packet(204)});broken.chop(1);broken[0]=char((broken.size()-2)>>8);broken[1]=char(broken.size()-2);
  bool rejected=true;QVector<QByteArray> frames;routeTelemetryDatagram(broken,false,framing,[&](const QByteArray& f,bool,bool canonical,bool report){rejected &= canonical && report;frames.append(f);return false;});QVERIFY(rejected);
  QCOMPARE(frames,QVector<QByteArray>{broken});
 }
 void explicitDynamicByteOrderIsPreserved() {
  auto model=primary();auto templates=model["templates"].toArray();auto t=templates[0].toObject();
  t["name"]="custom";auto fields=t["fields"].toArray();auto id=fields[0].toObject();id["startBit"]=32;id["width"]=32;fields[0]=id;
  auto length=fields[2].toObject();length["startBit"]=64;length["width"]=32;length["lengthInterpretation"]="frame_bytes";length["byteOrder"]="BigEndian";fields[2]=length;
  t["fields"]=fields;t["payload"]=QJsonObject{{"offsetBit",96}};templates[0]=t;model["templates"]=templates;
  const auto normalized=ProtocolDatagramFraming::normalizedModel(model);
  QCOMPARE(normalized["templates"].toArray()[0].toObject()["fields"].toArray()[2].toObject()["byteOrder"].toString(),QString("BigEndian"));
 }
 void framingDisabledAndExplicitLengthSemantics() {
  auto model=primary();model.insert("datagramFraming",QJsonObject{{"lengthPrefix16",false},{"markerLength32",false}});
  ProtocolDatagramFraming framing;framing.configure(model);const auto raw=aggregate({packet(182),packet(182)});
  QVector<QByteArray> frames;routeTelemetryDatagram(raw,false,framing,[&](const QByteArray& f,bool,bool,bool){frames.append(f);return true;});QCOMPARE(frames,QVector<QByteArray>{raw});
  auto ts=model["templates"].toArray();auto t=ts[0].toObject();auto fs=t["fields"].toArray();auto len=fs[2].toObject();len.insert("lengthInterpretation","frame_bytes");fs[2]=len;t["fields"]=fs;ts[0]=t;model["templates"]=ts;
  framing.configure(model);auto b=packet(182);b[4]=0;b[5]=char(182);QCOMPARE(framing.packetLength(b),182);
  len.insert("lengthInterpretation","wrong");fs[2]=len;t["fields"]=fs;ts[0]=t;model["templates"]=ts;QString error;QVERIFY(!TelemetryProtocolModel::validate({{"telemetryModel",model}},&error));
 }
 void legacyDynamicLengthModelCompletesAndRoundTrips() {
  auto model=primary();auto templates=model["templates"].toArray();auto t=templates[0].toObject();t["name"]=QString::fromUtf8("旧协议兼容模板");auto fields=t["fields"].toArray();auto id=fields[0].toObject();id["startBit"]=32;id["width"]=32;fields[0]=id;auto length=fields[2].toObject();length["startBit"]=64;length["width"]=32;length["lengthInterpretation"]="pending_real_packet_validation";length["byteOrder"]="BigEndian";fields[2]=length;t["fields"]=fields;t["payload"]=QJsonObject{{"offsetBit",96}};templates[0]=t;model["templates"]=templates;auto packets=model["packets"].toArray();auto p=packets[0].toObject();p["match"]=QJsonArray{QJsonObject{{"fieldId","id"},{"value","0x44594E31"}}};packets[0]=p;model["packets"]=packets;
  QJsonObject root{{"schemaVersion","2.0"},{"protocolName","old-formal-model"},{"telemetryModel",model},{"telemetry",QJsonArray{QJsonObject{{"id","VALUE"},{"name","value"},{"dataType","UInt8"},{"streamPosition",0},{"declaredLength",1},{"packetBindings",QJsonArray{QJsonObject{{"packetId","packet"}}}}}}}};QVector<TelemetryDefinition> defs;QJsonObject metadata;QString error;QVERIFY2(ProtocolJsonCodec::loadFromObject(root,&defs,&error,&metadata),qPrintable(error));auto normalized=metadata["telemetryModel"].toObject();const auto normalizedLength=normalized["templates"].toArray()[0].toObject()["fields"].toArray()[2].toObject();QCOMPARE(normalizedLength["lengthInterpretation"].toString(),QString("frame_bytes"));QCOMPARE(normalizedLength["byteOrder"].toString(),QString("LittleEndian"));QVERIFY(normalized["datagramFraming"].toObject()["markerLength32"].toBool());QCOMPARE(normalized["datagramFraming"].toObject()["trailingZeroPaddingBytes"].toInt(),2);
  const auto stored=ProtocolJsonCodec::storageObject(root);QCOMPARE(stored["telemetryModel"].toObject()["templates"].toArray()[0].toObject()["fields"].toArray()[2].toObject()["lengthInterpretation"].toString(),QString("frame_bytes"));const auto formal=ProtocolJsonCodec::toJsonObject(defs,metadata,&error);QVector<TelemetryDefinition> loaded;QJsonObject reloaded;QVERIFY2(ProtocolJsonCodec::loadFromObject(formal,&loaded,&error,&reloaded),qPrintable(error));QCOMPARE(reloaded["telemetryModel"],metadata["telemetryModel"]);
  LegacyFrameDecoder decoder;QVERIFY2(decoder.configure(loaded,{0},reloaded["telemetryModel"].toObject(),&error),qPrintable(error));QByteArray frame(24,'\0');frame.replace(4,4,"DYN1");frame[8]=24;frame[12]=37;TelemetryBatch batch;QVERIFY2(decoder.decodePacket(frame,1,&batch,&error),qPrintable(error));QCOMPARE(batch.updates.first().rawInteger,QString("37"));frame[8]=0;QVERIFY2(!decoder.decodePacket(frame,1,&batch,&error),"A matched frame_bytes header declaring zero must reject before publishing values.");
 }
 void burstLetsQueuedControlRunBeforeTheBacklogIsEmpty() {
  QJsonObject configJson{{"schemaVersion","2.0"},{"protocolName","burst"},{"protocolId","burst"},{"telemetryModel",primary()},
   {"telemetry",QJsonArray{QJsonObject{{"id","VALUE"},{"name","value"},{"dataType","UInt8"},{"streamPosition",0},{"declaredLength",1},
    {"packetBindings",QJsonArray{QJsonObject{{"packetId","packet"}}}}}}}};
  QVector<TelemetryDefinition> defs;
  QJsonObject metadata;
  QString error;
  QVERIFY2(ProtocolJsonCodec::loadFromObject(configJson,&defs,&error,&metadata),qPrintable(error));
  UdpTelemetrySource source;
  UdpTelemetrySource::Config config;
  config.listenAddress = QHostAddress::LocalHost;
  config.multicastGroup = {};
  config.port = 0;
  config.dynamicsEnabled = false;
  QVERIFY2(source.configure(config,defs,&error,primary()),qPrintable(error));
  source.start();
  QVERIFY(source.isRunning());
  int observed = -1;
  connect(&source, &UdpTelemetrySource::batchReady, &source, [&] {
    if (source.decodedPacketCount() == 1)
      QMetaObject::invokeMethod(&source, [&] { observed = int(source.decodedPacketCount()); }, Qt::QueuedConnection);
  });
  QUdpSocket sender;
  constexpr int count = 192;
  for (int i = 0; i < count; ++i)
    QCOMPARE(sender.writeDatagram(packet(64,i), QHostAddress::LocalHost, source.localPort()), qint64(64));
  QTRY_COMPARE(source.decodedPacketCount(), quint64(count));
  QVERIFY(observed > 0 && observed < count);
  source.stop();
 }
 void liveAndOfflineUseSameProtocolAndRoundTrip() {
  auto model=primary();QJsonObject root{{"schemaVersion","2.0"},{"protocolName","framing"},{"protocolId","framing"},{"telemetryModel",model},
   {"telemetry",QJsonArray{QJsonObject{{"id","VALUE"},{"name","value"},{"dataType","UInt8"},{"streamPosition",0},{"declaredLength",1},
    {"packetBindings",QJsonArray{QJsonObject{{"packetId","packet"}}}}}}}};
  QVector<TelemetryDefinition> defs;QJsonObject metadata;QString error;
  QVERIFY2(ProtocolJsonCodec::loadFromObject(root,&defs,&error,&metadata),qPrintable(error));
  const auto saved=ProtocolJsonCodec::toJsonObject(defs,metadata,&error);QVector<TelemetryDefinition> reloaded;QJsonObject savedMetadata;
  QVERIFY2(ProtocolJsonCodec::loadFromObject(saved,&reloaded,&error,&savedMetadata),qPrintable(error));
  QCOMPARE(savedMetadata["telemetryModel"],metadata["telemetryModel"]);
  LegacyFrameDecoder offline;QVector<int> indices;for(int i=0;i<reloaded.size();++i)indices.append(i);
  QVERIFY2(offline.configure(reloaded,indices,savedMetadata["telemetryModel"].toObject(),&error),qPrintable(error));const auto raw=aggregate({packet(182,3),packet(204,8)});
  QVector<double> offlineValues;routeTelemetryDatagram(raw,false,offline.datagramFraming(),[&](const QByteArray& f,bool,bool canonical,bool){TelemetryBatch batch;bool ok=offline.decodePacket(f,1,&batch,&error,canonical);if(ok)for(const auto& v:batch.updates)offlineValues.append(v.rawValue);return ok;});
  QCOMPARE(offlineValues,QVector<double>({3,8}));
  UdpTelemetrySource source;UdpTelemetrySource::Config config;config.listenAddress=QHostAddress::LocalHost;config.multicastGroup={};config.port=0;config.dynamicsPort=0;config.dynamicsEnabled=false;
  QVERIFY2(source.configure(config,defs,&error,metadata["telemetryModel"].toObject()),qPrintable(error));QSignalSpy batches(&source,&UdpTelemetrySource::batchReady);source.start();QVERIFY(source.isRunning());
  QUdpSocket sender;QCOMPARE(sender.writeDatagram(raw,QHostAddress::LocalHost,source.localPort()),qint64(raw.size()));QTRY_COMPARE(batches.size(),2);
  QVector<double> live;for(const auto& args:batches)for(const auto& u:qvariant_cast<TelemetryBatch>(args[0]).updates)live.append(u.rawValue);QCOMPARE(live,offlineValues);source.stop();
  auto truncated=packet(182);truncated.chop(1);TelemetryBatch batch;QVERIFY(!offline.decodePacket(truncated,1,&batch,&error));QVERIFY(error.contains(QStringLiteral("长度")));
 }
};
QTEST_GUILESS_MAIN(DatagramFramingTest)
#include "test_tm_datagram_framing.moc"
