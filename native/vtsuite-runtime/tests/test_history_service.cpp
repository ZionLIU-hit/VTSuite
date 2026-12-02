#include "HistoryService.h"
#include "history/oracle/OracleHistory.h"
#include <QJsonArray>
#include <QtTest>
#include <memory>

using namespace vtsuite;

class HistoryServiceTest final : public QObject {
  Q_OBJECT
private slots:
  void sameTelemetryIdInDifferentArchivesHasDistinctIdentity() {
    const auto first = VtmOracle::History::archiveVariableId(QStringLiteral("录制一"), QStringLiteral("A"));
    const auto other = VtmOracle::History::archiveVariableId(QStringLiteral("录制二"), QStringLiteral("A"));
    QVERIFY(first != other);
    QCOMPARE(first, VtmOracle::History::archiveVariableId(QStringLiteral("录制一"), QStringLiteral("A")));
  }

  void eachSecondKeepsTheLastValidSampleAndItsPacket() {
    const QJsonObject valid{{"quality", int(DataQuality::Valid)}, {"sequence", "1001"}};
    const QJsonObject laterInvalid{{"quality", int(DataQuality::Invalid)}, {"sequence", "1002"}};
    const QJsonObject laterValid{{"quality", int(DataQuality::Valid)}, {"sequence", "1003"}};
    QVERIFY(VtmOracle::History::replaceSecondValue({}, laterInvalid));
    QVERIFY(!VtmOracle::History::replaceSecondValue(valid, laterInvalid));
    QVERIFY(VtmOracle::History::replaceSecondValue(valid, laterValid));
  }

  void driverProbeWithoutDsnDoesNotConnect() {
    HistoryService service;
    const auto result = service.call("tm.history.diagnose", {
      {"scopeId", "workstation"},
      {"connection", QJsonObject{{"dsn", ""}, {"user", ""}, {"password", ""}, {"timeZone", "UTC"}}},
    }, {});
    QCOMPARE(result.value("status").toString(), QStringLiteral("OK"));
    QCOMPARE(result.value("connected").toBool(), false);
    QVERIFY(!result.value("steps").toArray().isEmpty());
  }

  void emptyQueryWindowRejectedBeforeOpeningOracle() {
    HistoryService service;
    try {
      service.call("tm.history.open", {
        {"scopeId", "workstation"},
        {"connection", QJsonObject{{"dsn", "not-a-real-oracle-dsn"}, {"user", "readonly"}, {"password", ""}}},
        {"sourceType", "native"}, {"fromNs", "1760000000000000000"}, {"toNs", "1760000000000000000"},
        {"variableIds", QJsonArray{"A"}},
      }, {});
      QFAIL("An empty half-open query interval cannot be passed to Oracle.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("开始时间必须早于结束时间")));
    }
  }

  void rejectsMissingScopeBeforeOpeningOracle() {
    HistoryService service;
    const auto cancellation = std::make_shared<std::atomic_bool>(false);
    try {
      service.call("tm.history.sources", {
        {"connection", QJsonObject{{"dsn", "not-a-real-oracle-dsn"},
          {"user", "readonly"}, {"password", "secret-for-unit-test"}}},
        {"sourceType", "native"}
      }, cancellation);
      QFAIL("Missing scopeId must be rejected.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("scopeId")));
      QVERIFY(!QString::fromUtf8(error.what()).contains(QStringLiteral("secret-for-unit-test")));
    }
  }

  void validatesSourceTypeWithoutConnecting() {
    HistoryService service;
    const auto cancellation = std::make_shared<std::atomic_bool>(false);
    try {
      service.call("tm.history.sources", {
        {"scopeId", "model-test"},
        {"connection", QJsonObject{{"dsn", "not-a-real-oracle-dsn"},
          {"user", "readonly"}, {"password", "secret-for-unit-test"}}},
        {"sourceType", "unsupported"}
      }, cancellation);
      QFAIL("An unsupported source type must be rejected before a database query.");
    } catch (const std::exception& error) {
      const QString message = QString::fromUtf8(error.what());
      QVERIFY(message.contains(QStringLiteral("source")) || message.contains(QStringLiteral("来源")));
      QVERIFY(!message.contains(QStringLiteral("secret-for-unit-test")));
    }
  }

  void rejectsUnknownQueryHandlesWithoutConnecting() {
    HistoryService service;
    const auto cancellation = std::make_shared<std::atomic_bool>(false);
    auto request = QJsonObject{
      {"scopeId", "model-test"},
      {"connection", QJsonObject{{"dsn", "not-a-real-oracle-dsn"},
        {"user", "readonly"}, {"password", "secret-for-unit-test"}}},
      {"queryId", "missing-query"}
    };
    try {
      service.call("tm.history.close", request, cancellation);
      QFAIL("A query that does not exist must be rejected.");
    } catch (const std::exception& error) {
      const QString message = QString::fromUtf8(error.what());
      QVERIFY(message.contains(QStringLiteral("关闭")) || message.contains(QStringLiteral("过期")));
      QVERIFY(!message.contains(QStringLiteral("secret-for-unit-test")));
    }
  }

  void cancellationIsCheckedBeforeOracleOperations() {
    HistoryService service;
    const auto cancellation = std::make_shared<std::atomic_bool>(true);
    try {
      service.call("tm.history.sources", {
        {"scopeId", "model-test"},
        {"connection", QJsonObject{{"dsn", "not-a-real-oracle-dsn"},
          {"user", "readonly"}, {"password", "secret-for-unit-test"}}},
        {"sourceType", "native"}
      }, cancellation);
      QFAIL("A cancelled request must not enumerate sources.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("取消")));
    }
  }
};

QTEST_GUILESS_MAIN(HistoryServiceTest)
#include "test_history_service.moc"
