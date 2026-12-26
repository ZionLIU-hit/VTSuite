#include "RpcServer.h"
#include "RpcTestConnection.h"
#include "TcService.h"
#include "RequestGuard.h"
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
    send("tm-long","tm.scheduler-occupancy",{{"modelId","model"},{"scope",QJsonObject{{"modelId","model"}}}});QTRY_VERIFY_WITH_TIMEOUT(entered.load(),1000);send("tc-list","tc.protocol.list",{{"modelId","model"},{"scope",QJsonObject{{"modelId","model"},{"rootPath",dir.path()},{"sources",QJsonArray{}}}}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("tc-list"),1000);QVERIFY(!replies["tc-list"].contains("error"));QCOMPARE(replies["tc-list"].value("result").toObject().value("status").toString(),QString("OK"));QVERIFY(!replies.contains("tm-long"));
    send("op-status","tm.operation.status",{{"modelId","model"},{"scope",QJsonObject{{"modelId","model"}}}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("op-status"),1000);const auto operation=replies["op-status"].value("result").toObject().value("operation").toObject();QCOMPARE(operation.value("state").toString(),QString("RUNNING"));QCOMPARE(operation.value("method").toString(),QString("tm.scheduler-occupancy"));QVERIFY(operation.value("cancellable").toBool());QVERIFY(!replies.contains("tm-long"));
    send("denied-status","tm.operation.status",{{"modelId","other"},{"scope",QJsonObject{{"modelId","model"}}}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("denied-status"),1000);QCOMPARE(replies["denied-status"].value("error").toObject().value("data").toObject().value("code").toString(),QString("MODEL_SCOPE_DENIED"));
    send("cancel","$/cancelRequest",{{"id","tm-long"}});QTRY_VERIFY_WITH_TIMEOUT(replies.contains("tm-long"),1000);QCOMPARE(replies["tm-long"].value("error").toObject().value("data").toObject().value("code").toString(),QString("REQUEST_CANCELLED"));QVERIFY(!QFileInfo::exists(marker));socket.disconnectFromServer();
  }
};
QTEST_GUILESS_MAIN(TmRpcSchedulerTest)
#include "test_tm_rpc_scheduler.moc"
