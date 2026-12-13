#include "HistoryService.h"
#include "history/HistoryCurrentProtocol.h"
#include "history/HistoryIntervals.h"
#include "history/HistoryIntervals.h"
#include "tm/history/HistoryCacheCoordinator.h"
#include "tm/history/HistoryStore.h"
#include "tm/history/simple/Observation.h"
#include "tm/history/simple/ObservationRecorder.h"
#include "tm/history/simple/SimpleHistory.h"

#include <QDir>
#include <QJsonDocument>
#include <QScopeGuard>
#include <QTemporaryDir>
#include <QtTest>
#include <exception>

using namespace vtsuite;
using namespace VtmHistory;

namespace {

TelemetryDefinition numericDefinition()
{
  TelemetryDefinition definition;
  definition.id = QStringLiteral("u64");
  definition.name = QStringLiteral("UInt64");
  definition.dataType = TelemetryDataType::UInt64;
  definition.sourceSymbol = definition.id;
  definition.streamPosition = 0;
  definition.declaredLength = 8;
  definition.bitWidth = 64;
  return definition;
}

TelemetryDefinition stateDefinition()
{
  TelemetryDefinition definition;
  definition.id = QStringLiteral("mode");
  definition.name = QStringLiteral("Mode");
  definition.dataType = TelemetryDataType::Enum;
  definition.semanticType = TelemetrySemanticType::Enum;
  definition.sourceSymbol = definition.id;
  definition.streamPosition = 0;
  definition.declaredLength = 1;
  definition.bitWidth = 8;
  definition.enumMapping.insert(0, QStringLiteral("OFF"));
  definition.enumMapping.insert(1, QStringLiteral("ON"));
  return definition;
}

Observation sample(qint64 variable, const TelemetryRecordToken& token, qint64 timeNs,
                   int logical, Value value, DataQuality quality)
{
  Observation observation;
  observation.variable = variable;
  observation.timeNs = timeNs;
  observation.receiveNs = timeNs;
  observation.sequence = token.sequence;
  observation.logical = logical;
  observation.raw = value;
  observation.engineering = value;
  observation.quality = quality;
  observation.applicability = TelemetryApplicability::Applicable;
  return observation;
}

}

class HistoryIntervalsTests final : public QObject
{
  Q_OBJECT

private slots:
  void numericStateIntervalsRespectSameNsInvalidsSegmentsMinimumAndPaging()
  {
    QString phase = QStringLiteral("setup");
    try {
    QTemporaryDir temporary;
    QVERIFY(temporary.isValid());
    // The process-wide ledger is independent of HistoryCallContext::cacheDirectory.
    HistoryCacheCoordinator::configureForTests(temporary.filePath(QStringLiteral("ledger")));
    const auto resetLedger = qScopeGuard([] { HistoryCacheCoordinator::configureForTests({}); });
    const QString records = QDir(temporary.path()).filePath(QStringLiteral("records"));
    QVERIFY(QDir().mkpath(records));
    const auto definitions = QVector<TelemetryDefinition>{numericDefinition(), stateDefinition()};
    auto protocol = std::make_shared<HistoryCurrentProtocol>();
    protocol->setCurrent(definitions, {});
    const quint64 generation = protocol->generation();
    const auto variables = SimpleHistory::variables(definitions);
    qint64 numericKey = 0, stateKey = 0;
    for (const auto& variable : variables) {
      if (variable.id == QStringLiteral("u64")) numericKey = variable.key;
      if (variable.id == QStringLiteral("mode")) stateKey = variable.key;
    }
    QVERIFY(numericKey > 0);
    QVERIFY(stateKey > 0);

    HistoryStore raw;
    ObservationRecorder typed;
    QObject::connect(&raw, &HistoryStore::rawCommitted, &typed,
                     &ObservationRecorder::rawCommitted, Qt::DirectConnection);
    QString error;
    QVERIFY2(raw.start(records, &error, true), qPrintable(error));
    const QString session = raw.status().value(QStringLiteral("session_id")).toString();
    QVERIFY(!session.isEmpty());
    QVERIFY2(typed.start(records, session, protocol->decodeFingerprint(generation), definitions,
      generation, &error, raw.recordingFileGuard(), protocol), qPrintable(error));

    constexpr qint64 t0 = 1700000000000000000LL;
    const QVector<qint64> times{t0, t0, t0 + 10, t0 + 20, t0 + 30, t0 + 40, t0 + 50};
    const QVector<quint64> numericValues{
      9007199254740992ULL, 9007199254740993ULL, 9007199254740994ULL,
      9007199254740995ULL, 9007199254740996ULL, 0, 9007199254740997ULL};
    const QVector<int> states{0, 1, 1, 1, 1, 0, 1};
    for (int index = 0; index < times.size(); ++index) {
      const bool newEpoch = index >= 4;
      const auto token = raw.appendWithToken(QByteArray::fromHex("0102030405060708"),
        QStringLiteral("source"), QStringLiteral("main"), times[index],
        newEpoch ? QStringLiteral("epoch-b") : QStringLiteral("epoch-a"));
      QVERIFY(token.isValid());
      typed.packetStarted(token, generation, QStringLiteral("source"), QStringLiteral("main"),
        times[index], newEpoch ? QStringLiteral("epoch-b") : QStringLiteral("epoch-a"));
      const DataQuality quality = index == 3 ? DataQuality::Stale : DataQuality::Valid;
      typed.recordFrame(token, generation, index + 1, times[index], {
        sample(numericKey, token, times[index], index + 1,
          Value::unsignedInteger(numericValues[index]), quality),
        sample(stateKey, token, times[index], index + 1,
          Value::signedInteger(states[index]), DataQuality::Valid),
      });
      typed.packetProcessed(token, generation);
    }
    raw.stop();
    typed.stop();

    HistoryCallContext context;
    context.modelId = QStringLiteral("model-intervals");
    context.cacheDirectory = QDir(temporary.path()).filePath(QStringLiteral("cache"));
    context.currentProtocol = protocol;
    context.protocolGeneration = generation;
    HistoryService service;
    phase = QStringLiteral("query open");
    const auto opened = service.call(QStringLiteral("tm.history.open"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("sourceIds"), QJsonArray{session}},
      {QStringLiteral("variableIds"), QJsonArray{QStringLiteral("u64"), QStringLiteral("mode")}},
      {QStringLiteral("fromNs"), QString::number(t0)},
      {QStringLiteral("toNs"), QString::number(t0 + 51)},
    }, {}, context);
    QCOMPARE(opened.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    const QString queryId = opened.value(QStringLiteral("queryId")).toString();
    QVERIFY(!queryId.isEmpty());

    const QJsonObject numericRequest{
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), queryId}, {QStringLiteral("variableId"), QStringLiteral("u64")},
      {QStringLiteral("valueMode"), QStringLiteral("raw")},
      {QStringLiteral("condition"), QJsonObject{{QStringLiteral("kind"), QStringLiteral("numeric")},
        {QStringLiteral("operator"), QStringLiteral("gte")},
        {QStringLiteral("value"), QStringLiteral("9007199254740993")}}},
      {QStringLiteral("minDurationNs"), QStringLiteral("10")}, {QStringLiteral("limit"), 1},
    };
    phase = QStringLiteral("numeric intervals page 1");
    const auto first = service.call(QStringLiteral("tm.history.intervals"), numericRequest, {}, context);
    QCOMPARE(first.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    QCOMPARE(first.value(QStringLiteral("intervals")).toArray().size(), 1);
    QVERIFY2(first.value(QStringLiteral("hasMore")).toBool(),
      qPrintable(QString::fromUtf8(QJsonDocument(first).toJson(QJsonDocument::Compact))));
    const auto firstInterval = first.value(QStringLiteral("intervals")).toArray().first().toObject();
    QCOMPARE(firstInterval.value(QStringLiteral("startValue")).toString(), QStringLiteral("9007199254740993"));
    QCOMPARE(firstInterval.value(QStringLiteral("durationNs")).toString(), QStringLiteral("20"));
    QCOMPARE(firstInterval.value(QStringLiteral("endReason")).toString(), QStringLiteral("invalid"));
    QCOMPARE(firstInterval.value(QStringLiteral("endNs")).toString(), QString::number(t0 + 20));
    const auto firstIdentity = firstInterval.value(QStringLiteral("startSampleIdentity")).toObject();
    QCOMPARE(firstIdentity.value(QStringLiteral("sequence")).toString(), QStringLiteral("2"));
    QCOMPARE(firstIdentity.value(QStringLiteral("logicalFrame")).toInt(), 2);

    auto secondRequest = numericRequest;
    secondRequest.insert(QStringLiteral("afterCursor"), first.value(QStringLiteral("nextCursor")));
    phase = QStringLiteral("numeric intervals page 2");
    const auto second = service.call(QStringLiteral("tm.history.intervals"), secondRequest, {}, context);
    QCOMPARE(second.value(QStringLiteral("intervals")).toArray().size(), 1);
    QVERIFY(!second.value(QStringLiteral("hasMore")).toBool());
    const auto secondInterval = second.value(QStringLiteral("intervals")).toArray().first().toObject();
    QCOMPARE(secondInterval.value(QStringLiteral("startValue")).toString(), QStringLiteral("9007199254740996"));
    QCOMPARE(secondInterval.value(QStringLiteral("endReason")).toString(), QStringLiteral("condition"));
    QCOMPARE(secondInterval.value(QStringLiteral("durationNs")).toString(), QStringLiteral("10"));

    const QJsonObject stateRequest{
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), queryId}, {QStringLiteral("variableId"), QStringLiteral("mode")},
      {QStringLiteral("valueMode"), QStringLiteral("decoded")},
      {QStringLiteral("condition"), QJsonObject{{QStringLiteral("kind"), QStringLiteral("state")},
        {QStringLiteral("operator"), QStringLiteral("eq")}, {QStringLiteral("value"), QStringLiteral("ON")}}},
      {QStringLiteral("minDurationNs"), QStringLiteral("10")}, {QStringLiteral("limit"), 20},
    };
    phase = QStringLiteral("state intervals");
    const auto state = service.call(QStringLiteral("tm.history.intervals"), stateRequest, {}, context);
    const auto stateIntervals = state.value(QStringLiteral("intervals")).toArray();
    QCOMPARE(stateIntervals.size(), 2);
    QCOMPARE(stateIntervals[0].toObject().value(QStringLiteral("startValue")).toString(), QStringLiteral("ON"));
    QCOMPARE(stateIntervals[0].toObject().value(QStringLiteral("durationNs")).toString(), QStringLiteral("20"));
    QCOMPARE(stateIntervals[0].toObject().value(QStringLiteral("endReason")).toString(), QStringLiteral("segment"));
    QCOMPARE(stateIntervals[1].toObject().value(QStringLiteral("durationNs")).toString(), QStringLiteral("10"));

    auto tailStateRequest = stateRequest;
    tailStateRequest.insert(QStringLiteral("minDurationNs"), QStringLiteral("0"));
    const auto tailState = service.call(QStringLiteral("tm.history.intervals"), tailStateRequest, {}, context);
    const auto tailIntervals = tailState.value(QStringLiteral("intervals")).toArray();
    QCOMPARE(tailIntervals.size(), 3);
    QVERIFY(tailIntervals[2].toObject().value(QStringLiteral("rightCensored")).toBool());
    QCOMPARE(tailIntervals[2].toObject().value(QStringLiteral("endReason")).toString(), QStringLiteral("query_end"));
    QCOMPARE(tailIntervals[2].toObject().value(QStringLiteral("durationNs")).toString(), QStringLiteral("0"));

    const QJsonObject gap{ {QStringLiteral("from_ns"), QString::number(t0 + 10)},
      {QStringLiteral("to_ns"), QString::number(t0 + 20)}, {QStringLiteral("session"), session},
      {QStringLiteral("source"), QStringLiteral("source")}, {QStringLiteral("channel"), QStringLiteral("main")},
      {QStringLiteral("clock_domain"), QStringLiteral("source") + QChar(0x1f) + QStringLiteral("main")} };
    auto resultPath = QDir(context.cacheDirectory).filePath(QStringLiteral("history/.history-index/results/%1.sqlite").arg(queryId));
    auto manifest = SimpleHistory::manifest(resultPath);
    manifest.insert(QStringLiteral("gaps"), QJsonArray{gap});
    std::atomic_bool cancel{false};
    const QJsonObject columns{
      {QStringLiteral("u64"), QJsonObject{{QStringLiteral("isState"), false}}},
      {QStringLiteral("mode"), QJsonObject{{QStringLiteral("isState"), true}}},
    };
    phase = QStringLiteral("explicit manifest gap");
    const auto explicitGap = HistoryIntervals::find(manifest, columns,
      queryId, QStringLiteral("mode"), t0, t0 + 51, QStringLiteral("decoded"),
      QJsonObject{{QStringLiteral("kind"), QStringLiteral("state")}, {QStringLiteral("operator"), QStringLiteral("eq")},
        {QStringLiteral("value"), QStringLiteral("ON")}}, 0, 20, {}, cancel);
    const auto gapIntervals = explicitGap.value(QStringLiteral("intervals")).toArray();
    QVERIFY(gapIntervals.size() >= 2);
    for (const auto& interval : gapIntervals) {
      const auto object = interval.toObject();
      QVERIFY2(object.value(QStringLiteral("endNs")).toString().toLongLong() <= t0 + 10
        || object.value(QStringLiteral("startNs")).toString().toLongLong() >= t0 + 20,
        qPrintable(QString::fromUtf8(QJsonDocument(object).toJson(QJsonDocument::Compact))));
    }

    // Indexed plot manifests may carry the precise continuity evidence in plot_gaps.
    manifest.insert(QStringLiteral("plot_gaps"), manifest.take(QStringLiteral("gaps")));
    const auto indexedGaps = HistoryIntervals::find(manifest, columns, queryId, QStringLiteral("mode"),
      t0,t0+51,QStringLiteral("decoded"),explicitGap.value("condition").toObject(),0,20,{},cancel);
    QCOMPARE(indexedGaps.value("intervals").toArray(), gapIntervals);

    auto cancellation = std::make_shared<std::atomic_bool>(true);
    try {
      service.call(QStringLiteral("tm.history.intervals"), numericRequest, cancellation, context);
      QFAIL("Cancelled interval scans must not return partial results.");
    } catch (const std::exception& error) {
      QVERIFY(QString::fromUtf8(error.what()).contains(QStringLiteral("取消")));
    }

    phase = QStringLiteral("close");
    const auto close = service.call(QStringLiteral("tm.history.close"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), queryId},
    }, {}, context);
    QCOMPARE(close.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    } catch (const std::exception& error) {
      QFAIL(qPrintable(phase + QStringLiteral(": ") + QString::fromUtf8(error.what())));
    }
  }
};

QTEST_GUILESS_MAIN(HistoryIntervalsTests)
#include "test_history_intervals.moc"
