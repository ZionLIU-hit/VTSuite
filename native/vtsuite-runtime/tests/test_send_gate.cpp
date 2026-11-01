#include "TcService.h"
#include "RuntimeError.h"
#include <QCryptographicHash>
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
    QCOMPARE(attempted, QByteArray::fromHex("010203")); QCOMPARE(attemptedHost, QStringLiteral("127.0.0.1"));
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
