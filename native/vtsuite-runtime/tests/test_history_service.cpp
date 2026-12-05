#include "HistoryService.h"
#include "history/HistoryPairedReduction.h"
#include <QScopeGuard>
#include "plot/PlotDsl.h"
#include <QTemporaryDir>
#include <QtTest>
#include <memory>

using namespace vtsuite;

class HistoryServiceTest final : public QObject {
  Q_OBJECT
private slots:
#if defined(__GNUC__) && (defined(__i386__) || defined(__x86_64__)) && LDBL_MANT_DIG == 64
  void pairedU64RepresentativesDoNotDependOnWorkerPrecision() {
    struct Point { double x,y; bool breakBefore; };
    QVector<Point> points;
    for(int i=0;i<12000;++i)
      points.append({std::sin(i*0.011),double(9007199254740992ULL+2*((i/37)%5)),i==0});
    const auto readControl=[](){ unsigned short cw; asm volatile("fnstcw %0":"=m"(cw)); return cw; };
    const auto writeControl=[](unsigned short cw){ asm volatile("fldcw %0"::"m"(cw):"memory"); };
    const auto original=readControl();
    const auto restore=qScopeGuard([&]{writeControl(original);});
    const unsigned short extended=original|0x0300, doublePrecision=(original&~0x0300)|0x0200;
    std::atomic_bool cancel{false};
    writeControl(extended);
    const auto reference=paired_plot::representativeIndices<2>(points,240,cancel);
    writeControl(doublePrecision);
    QCOMPARE(paired_plot::representativeIndices<2>(points,240,cancel),reference);
    QCOMPARE(readControl(),doublePrecision);
  }
#endif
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
