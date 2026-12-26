#include "RpcServer.h"
#include "RpcTestConnection.h"
#include "TcService.h"
#include "RequestGuard.h"
#include "SourceRegistry.h"
#include "ProtocolVersionSnapshot.h"
#include "RuntimeError.h"
#include <QtTest>
#include <QLocalSocket>
#include <QTemporaryDir>
#include <QJsonDocument>
#include <QFile>
#include <QUuid>
#include <atomic>
using namespace vtsuite;
class TmRpcSchedulerTest final : public QObject {
  Q_OBJECT
private slots:
  void versionSnapshotUsesPublishedVersionAndRefreshesOffThread() {
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const auto path = tmp.filePath("protocol.json");
    QFile file(path);
    QVERIFY(file.open(QIODevice::WriteOnly));
    file.write("first");
    file.close();
    ProtocolVersionSnapshot cache;
    const auto initial = fileVersion(path);
    cache.publish(path,initial);
    QCOMPARE(cache.read(path,initial),initial);
    QVERIFY(cache.refreshing());
    QTRY_VERIFY((cache.read(path,initial), !cache.refreshing()));
    QVERIFY(file.open(QIODevice::Append));
    file.write("second");
    file.close();
    const auto newer = fileVersion(path);
    QVERIFY(newer != initial);
    QTRY_COMPARE(cache.read(path,initial),newer);
    cache.publish(path,"pending");
    QCOMPARE(cache.read(path,initial),QString("pending"));
  }
  void sourceReferencesRequireCommittedRowsMatchingActorAndConnection() {
    SourceRegistry registry, other;
    const QJsonObject row{{"modelId","m"},{"id","s"},{"type","file"},{"absolutePath","/example"}};
    QJsonObject chunk{{"modelId","m"},{"actor",QJsonObject{{"kind","ui"}}},{"revision",QString(64,'a')},{"offset",0},{"rows",QJsonArray{row}},{"last",false}};
    QVERIFY(registry.add(chunk).value("sourceRef").toString().isEmpty());
    chunk["offset"]=2;
    QVERIFY_EXCEPTION_THROWN(registry.add(chunk), RuntimeError);
    chunk["offset"]=1;
    chunk["rows"]=QJsonArray{};
    chunk["last"]=true;
    const auto registration=registry.add(chunk);
    QJsonObject scope{{"modelId","m"},{"actor",chunk["actor"]},{"sourceRevision",chunk["revision"]},{"sourceRef",registration["sourceRef"]}};
    QJsonObject p{{"modelId","m"},{"scope",scope}};
    QVERIFY_EXCEPTION_THROWN(other.expand(p), RuntimeError);
    auto valid=p;
    registry.expand(valid);
    QCOMPARE(valid.value("scope").toObject().value("sources").toArray(),QJsonArray{row});
    scope["actor"]=QJsonObject{{"kind","agent"}};
    QJsonObject changed{{"modelId","m"},{"scope",scope}};
    QVERIFY_EXCEPTION_THROWN(registry.expand(changed), RuntimeError);
    chunk["offset"]=0;
    chunk["revision"]=QString(64,'b');
    registry.add(chunk);
    QVERIFY_EXCEPTION_THROWN(registry.expand(p), RuntimeError);
  }

  // Controlled TM handler occupancy tests the transport scheduler. TC uses the
  // production service; the occupancy callback is never part of the product.
  void tcQueryCompletesWhileTmIsOccupiedAndCancellationPreventsCommit() {
    QTemporaryDir dir(QDir::currentPath()+"/tm-rpc-XXXXXX");QVERIFY(dir.isValid());const auto pipe="tm-test-"+QUuid::createUuid().toString(QUuid::WithoutBraces);const auto marker=dir.filePath("unexpected-write.txt");std::atomic_bool entered=false;
    RpcServer server({{"stateDirectory",dir.path()},{"socketName",pipe},{"profileId","test-profile"},{"token",QString(64,'t')}});
    server.registerCapabilityProvider("tc","1.0",[&](EventStore& events)->RpcHandler {auto tc=std::make_shared<TcService>(dir.path(),events,QString(64,'s'));return [tc](const QString& method,const QJsonObject& p){return tc->call(method,p);};});
    server.registerCapabilityProvider("tm","1.0",[&](EventStore&)->RpcHandler{return [&](const QString&,const QJsonObject&)->QJsonObject {entered=true;QElapsedTimer timer;timer.start();while(timer.elapsed()<3000){RequestGuard::checkpoint();QThread::msleep(5);}RequestGuard::checkpoint();QFile file(marker);if(file.open(QIODevice::WriteOnly))file.write("unexpected");return {{"status","OK"}};};});
    QLocalSocket socket;QByteArray buffer;QMap<QString,QJsonObject> replies;QObject::connect(&socket,&QLocalSocket::readyRead,[&]{buffer+=socket.readAll();while(buffer.contains('\n')){const int end=buffer.indexOf('\n');const auto message=QJsonDocument::fromJson(buffer.left(end)).object();buffer.remove(0,end+1);replies[message.value("id").toString()]=message;}});QVERIFY(RpcTestConnection::open(server, socket));QTRY_COMPARE_WITH_TIMEOUT(socket.state(),QLocalSocket::ConnectedState,1000);
    const auto send=[&](QString id,QString method,QJsonObject p={}) {p["protocolVersion"]=1;p["deadlineUtcMs"]=double(QDateTime::currentMSecsSinceEpoch()+5000);socket.write(QJsonDocument(QJsonObject{{"jsonrpc","2.0"},{"id",id},{"method",method},{"params",p}}).toJson(QJsonDocument::Compact)+'\n');socket.flush();};
    send("hello","runtime.hello",{{"profileId","test-profile"},{"token",QString(64,'t')}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("hello"),1000);QVERIFY(!replies["hello"].contains("error"));send("caps","runtime.requireCapabilities",{{"capabilities",QJsonArray{"tc","tm"}}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("caps"),1000);QVERIFY(!replies["caps"].contains("error"));
    const auto hello = replies["hello"].value("result").toObject();
    QCOMPARE(hello.value("sourceRegistry").toInt(), 1);
    const auto caps = hello.value("available").toObject();
    QVERIFY(caps.contains("tm") && caps.contains("tc") && !caps.contains("test"));
    const auto actor = QJsonObject{{"kind","ui"}};
    const auto revision = QString(64,'b');
    for (int page = 0; page < 5; ++page) {
      QJsonArray rows;
      for (int i = 0; i < 1000; ++i) {
        const auto id = QString::number(page * 1000 + i);
        rows.append(QJsonObject{{"modelId","model"},{"id",id},{"type","file"},{"absolutePath",dir.filePath(QString(180,'x')+id)}});
      }
      const auto id = QString("register-%1").arg(page);
      send(id,"runtime.scope.register",{{"modelId","model"},{"rootPath",dir.path()},{"actor",actor},
        {"revision",revision},{"offset",page*1000},{"rows",rows},{"last",page==4}});
      QTRY_VERIFY_WITH_TIMEOUT(replies.contains(id),5000);
      QCOMPARE(replies[id].value("result").toObject().value("count").toInt(),(page+1)*1000);
    }
    const auto ref = replies["register-4"].value("result").toObject().value("sourceRef").toString();
    QVERIFY(!ref.isEmpty());
    const QJsonObject scope{{"modelId","model"},{"rootPath",dir.path()},{"actor",actor},{"sourceRevision",revision},{"sourceRef",ref}};
    const QJsonObject compact{{"modelId","model"},{"scope",scope}};
    send("events","event.query",compact);
    QTRY_VERIFY_WITH_TIMEOUT(replies.contains("events"),3000);
    QVERIFY(replies["events"].value("result").toObject().contains("events"));
    send("tm-long","tm.scheduler-occupancy",{{"modelId","model"},{"scope",QJsonObject{{"modelId","model"}}}});QTRY_VERIFY_WITH_TIMEOUT(entered.load(),1000);send("tc-list","tc.protocol.list",compact);QTRY_VERIFY_WITH_TIMEOUT(replies.contains("tc-list"),1000);QVERIFY2(!replies["tc-list"].contains("error"),qPrintable(QString::fromUtf8(QJsonDocument(replies["tc-list"]).toJson(QJsonDocument::Compact))));QCOMPARE(replies["tc-list"].value("result").toObject().value("status").toString(),QString("OK"));QVERIFY(!replies.contains("tm-long"));
    send("op-status","tm.operation.status",{{"modelId","model"},{"scope",QJsonObject{{"modelId","model"}}}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("op-status"),1000);const auto operation=replies["op-status"].value("result").toObject().value("operation").toObject();QCOMPARE(operation.value("state").toString(),QString("RUNNING"));QCOMPARE(operation.value("method").toString(),QString("tm.scheduler-occupancy"));QVERIFY(operation.value("cancellable").toBool());QVERIFY(!replies.contains("tm-long"));
    send("denied-status","tm.operation.status",{{"modelId","other"},{"scope",QJsonObject{{"modelId","model"}}}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("denied-status"),1000);QCOMPARE(replies["denied-status"].value("error").toObject().value("data").toObject().value("code").toString(),QString("MODEL_SCOPE_DENIED"));
    send("cancel","$/cancelRequest",{{"id","tm-long"}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("tm-long"),1000);QCOMPARE(replies["tm-long"].value("error").toObject().value("data").toObject().value("code").toString(),QString("REQUEST_CANCELLED"));QVERIFY(!QFileInfo::exists(marker));socket.disconnectFromServer();
  }
};
QTEST_GUILESS_MAIN(TmRpcSchedulerTest)
#include "test_tm_rpc_scheduler.moc"
