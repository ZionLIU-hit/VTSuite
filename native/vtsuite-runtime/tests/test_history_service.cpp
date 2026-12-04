#include "HistoryService.h"
#include "plot/PlotDsl.h"
#include <QTemporaryDir>
#include <QtTest>
#include <memory>

using namespace vtsuite;

class HistoryServiceTest final : public QObject {
  Q_OBJECT
private slots:
  void historyPlotScriptUsesVtmCompilerAndVariableCatalog() {
    const QStringList ids{QStringLiteral("A"), QStringLiteral("B")};
    auto initial = VtmPlot::preset(VtmPlot::Type::Time, ids);
    initial.title = QStringLiteral("历史曲线");
    const QString script = VtmPlot::equivalentDsl(initial);
    VtmPlot::DslEnvironment variables;
    variables.telemetryIds = {ids[0], ids[1]};
    const auto compiled = VtmPlot::compileDsl(script, variables);
    QVERIFY2(compiled.spec.has_value(), compiled.error ? qPrintable(compiled.error->message()) : "no compiled spec");
    QCOMPARE(compiled.spec->title, initial.title);
    QCOMPARE(compiled.spec->panels.first().series.size(), 2);
    variables.telemetryIds.remove(ids[1]);
    const auto invalid = VtmPlot::compileDsl(script, variables);
    QVERIFY(!invalid.spec);
    QVERIFY(invalid.error && invalid.error->line > 0);
  }
  void selectedEmptyDirectoryReturnsNoSources() {
    QTemporaryDir directory;
    QVERIFY(directory.isValid());
    HistoryService service;
    HistoryCallContext context;
    context.modelId = QStringLiteral("workstation");
    const auto result = service.call("tm.history.sources", {
      {"modelId", context.modelId}, {"directory", directory.path()},
    }, {}, context);
    QCOMPARE(result.value("status").toString(), QStringLiteral("OK"));
    QCOMPARE(result.value("directory").toString(), directory.path());
    QVERIFY(result.value("sources").toArray().isEmpty());
  }

  void emptyQueryWindowRejectedBeforeReadingRecordings() {
    QTemporaryDir directory;
    QVERIFY(directory.isValid());
    HistoryService service;
    HistoryCallContext context;
    context.modelId = QStringLiteral("workstation");
    const QJsonObject request{
      {"modelId", context.modelId}, {"directory", directory.path()},
      {"sourceIds", QJsonArray{"missing-recording"}}, {"variableIds", QJsonArray{"A"}},
      {"fromNs", "1760000000000000000"}, {"toNs", "1760000000000000000"},
    };
    try {
      service.call("tm.history.open", request, {}, context);
      QFAIL("An empty half-open query interval must be rejected.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("开始时间必须早于结束时间")));
    }
  }

  void modelContextMustMatchTheRequest() {
    QTemporaryDir directory;
    QVERIFY(directory.isValid());
    HistoryService service;
    HistoryCallContext context;
    context.modelId = QStringLiteral("model-a");
    try {
      service.call("tm.history.sources", {
        {"modelId", "model-b"}, {"directory", directory.path()},
      }, {}, context);
      QFAIL("A history request must remain in its captured model scope.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("不属于当前型号")));
    }
  }

  void unknownQueryHandleIsRejectedWithinTheCurrentScope() {
    QTemporaryDir directory;
    QVERIFY(directory.isValid());
    HistoryService service;
    HistoryCallContext context;
    context.modelId = QStringLiteral("workstation");
    try {
      service.call("tm.history.close", {
        {"modelId", context.modelId}, {"directory", directory.path()}, {"queryId", "missing-query"},
      }, {}, context);
      QFAIL("A query that does not exist must be rejected.");
    } catch (const std::exception& error) {
      const QString message = QString::fromUtf8(error.what());
      QVERIFY(message.contains(QStringLiteral("关闭")) || message.contains(QStringLiteral("过期")));
    }
  }

  void cancellationIsCheckedBeforeSourceEnumeration() {
    QTemporaryDir directory;
    QVERIFY(directory.isValid());
    HistoryService service;
    HistoryCallContext context;
    context.modelId = QStringLiteral("workstation");
    const auto cancellation = std::make_shared<std::atomic_bool>(true);
    try {
      service.call("tm.history.sources", {
        {"modelId", context.modelId}, {"directory", directory.path()},
      }, cancellation, context);
      QFAIL("A cancelled request must not enumerate sources.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("取消")));
    }
  }
};

QTEST_GUILESS_MAIN(HistoryServiceTest)
#include "test_history_service.moc"
