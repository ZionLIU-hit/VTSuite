#include "HistoryService.h"
#include "history/HistoryPlotJson.h"
#include "tm/history/simple/SimpleHistory.h"
#include <QtEndian>
#include "history/HistoryCurrentProtocol.h"
#include "tm/history/HistoryCacheCoordinator.h"
#include "tm/history/HistoryStore.h"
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
  void denseIsolatedViewportKeepsBothExtremaAndRestoresSamplesOnZoom() {
    using namespace VtmHistory;
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const QString file = SimpleHistory::rowObservationFile(temp.path(), "session", "fingerprint");
    QVERIFY(QDir().mkpath(QFileInfo(file).path()));
    constexpr qint64 base = 1700000000000000000LL, step = 10000000000LL;
    constexpr int count = 2400, width = 120;
    QVector<Domain> domains;
    QVector<Observation> rows;
    for (int i = 1; i <= count; ++i) {
      domains.append(Domain{i, "source", "channel", "clock", quint64(i)});
      Observation o;
      o.timeNs = o.receiveNs = base + (i - 1) * step;
      o.sequence = o.domain = i;
      o.variable = o.logical = 1;
      o.quality = DataQuality::Valid;
      o.applicability = TelemetryApplicability::Applicable;
      o.raw = Value::unsignedInteger((quint64(1) << 63) + (i == 3 ? 2 : i == 9 ? 0 : 1));
      o.engineering = Value::real(i == 5 ? 100 : i == 10 ? -100 : 0);
      rows.append(o);
    }
    Variable variable;
    variable.key = 1;
    variable.id = variable.name = "v";
    variable.bitWidth = 64;
    auto store = createCompactObservationStore(file);
    store->initialize("session", "fingerprint", {variable}, domains);
    store->append({rows.constData(), size_t(rows.size())}, count);
    store->sealOpenBlocks();
    store.reset();
    const QJsonObject source{{"file",file},{"compact_observations",true},{"session","session"},{"upper_sequence",count}};
    const QJsonObject manifest{{"sources",QJsonArray{source}},{"time_basis","receive"},{"decoder_fingerprint","fingerprint"}};
    std::atomic_bool cancel{false};
    const auto result = tryIsolatedHistoryViewport(manifest, {}, {"v"}, base, base + step * count, width, cancel);
    QVERIFY(result.has_value());
    const auto series = result->value("series").toArray().first().toObject();
    QCOMPARE(series.value("inputPointCount").toInt(), count);
    const auto viewport = series.value("viewport").toObject();
    const int size = viewport.value("recordCount").toInt();
    QVERIFY(size > 0 && size <= width * 6);
    QByteArray prefix(4, 0);
    qToBigEndian(quint32(68 * size), prefix.data());
    const auto data = qUncompress(prefix + QByteArray::fromBase64(viewport.value("records").toString().toLatin1()));
    QCOMPARE(data.size(), 68 * size);
    qint64 sequence = 0, time = 0;
    QVector<qint64> selected;
    for (int offset = 0; offset < data.size(); offset += 68) {
      const auto record = data.constData() + offset;
      sequence += qFromLittleEndian<qint64>(record + 16);
      time += qFromLittleEndian<qint64>(record);
      QCOMPARE(time, base + step * (sequence - 1));
      QVERIFY((record[60] & 3) == 3);
      if (sequence <= 20) selected.append(sequence);
    }
    QCOMPARE(selected, QVector<qint64>({1,3,5,9,10,20}));
    QCOMPARE(sequence, qint64(count));
    const auto zoom = tryIsolatedHistoryViewport(manifest, {}, {"v"}, base, base + step * 300, width, cancel);
    QVERIFY(zoom.has_value());
    QCOMPARE(zoom->value("series").toArray().first().toObject().value("viewport").toObject().value("recordCount").toInt(), 300);
  }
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

  void managedDatabaseIncludesOnlyRegisteredLegacySessions() {
    QTemporaryDir project;
    QVERIFY(project.isValid());
    HistoryCacheCoordinator::configureForTests(project.filePath(QStringLiteral("ledger")));
    const auto resetLedger = qScopeGuard([] { HistoryCacheCoordinator::configureForTests({}); });
    const auto data = project.filePath(QStringLiteral("数据"));
    const auto database = QDir(data).filePath(QStringLiteral("database"));
    QStringList sessions;
    for (const auto& directory : {data, database}) {
      HistoryStore store;
      QString error;
      QVERIFY2(store.start(directory, &error), qPrintable(error));
      QVERIFY(store.append(QByteArray(8, 'x'), "fixture", "test", 1760000000000000000LL));
      sessions.append(store.status().value("session_id").toString());
      store.stop();
    }
    HistoryService service;
    HistoryCallContext context;
    context.modelId = QStringLiteral("model");
    TelemetryDefinition variable;
    variable.id = variable.sourceSymbol = QStringLiteral("V");
    variable.name = QStringLiteral("母线电压");
    variable.dataType = TelemetryDataType::UInt64;
    variable.declaredLength = 8;
    variable.bitWidth = 64;
    auto packet = std::make_shared<TelemetryPacketRoute>();
    packet->id = QStringLiteral("packet_ab12");
    packet->name = QStringLiteral("平台状态");
    variable.packetBindings.append(TelemetryPacketBinding{packet->id, {}, packet});
    context.currentProtocol = std::make_shared<HistoryCurrentProtocol>();
    context.currentProtocol->setCurrent({variable}, {});
    context.protocolGeneration = context.currentProtocol->generation();
    QJsonObject args{{"modelId", context.modelId}, {"directory", database}};
    const auto list = [&]() { return service.call("tm.history.sources", args, {}, context).value("sources").toArray(); };
    QCOMPARE(list().size(), 1);
    args["scope"] = QJsonObject{{"rootPath", project.path()}, {"sources", QJsonArray{
      QJsonObject{{"type", "directory"}, {"absolutePath", data}}}}};
    const auto both = list();
    QCOMPARE(both.size(), 2);
    QCOMPARE(both.first().toObject().value("id").toString(), sessions.last());
    QCOMPARE(both.last().toObject().value("id").toString(), sessions.first());
    args["recordingId"] = sessions.first();
    QCOMPARE(service.call("tm.history.variables", args, {}, context).value("variables").toArray().size(), 1);
    args["keyword"] = QStringLiteral("  平台状态 电压  v  ");
    const auto match = service.call("tm.history.variables", args, {}, context).value("variables").toArray();
    QCOMPARE(match.size(), 1);
    QCOMPARE(match.first().toObject().value("packetId").toString(), packet->id);
    QCOMPARE(match.first().toObject().value("packetName").toString(), packet->name);
    args["keyword"] = QStringLiteral("  电压  v  ");
    QCOMPARE(service.call("tm.history.variables", args, {}, context).value("variables").toArray().size(), 1);
    args["keyword"] = QStringLiteral("电压 电流");
    QCOMPARE(service.call("tm.history.variables", args, {}, context).value("variables").toArray().size(), 0);
    args.remove("keyword");
    const auto oldName = sessions.first() + QStringLiteral(".sqlite");
    QVERIFY(QFile::copy(QDir(data).filePath(oldName), QDir(database).filePath(oldName)));
    QCOMPARE(list().size(), 2);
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
