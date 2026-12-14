#include "HistoryService.h"
#include "history/HistoryCurrentProtocol.h"
#include "tm/history/HistoryCacheCoordinator.h"
#include "tm/history/HistoryStore.h"
#include "tm/history/simple/Observation.h"
#include "tm/history/simple/ObservationRecorder.h"
#include "tm/history/simple/SimpleHistory.h"

#include <QDir>
#include <QScopeGuard>
#include <QTemporaryDir>
#include <QtTest>
#include <exception>

using namespace vtsuite;
using namespace VtmHistory;

namespace {

TelemetryDefinition definition(QString id, TelemetryDataType type, int bits,
                               QString unit = {})
{
  TelemetryDefinition result;
  result.id = id;
  result.name = id.toUpper();
  result.unit = unit;
  result.dataType = type;
  result.sourceSymbol = id;
  result.streamPosition = 0;
  result.declaredLength = 8;
  result.bitWidth = bits;
  if (type == TelemetryDataType::Enum) {
    result.enumMapping.insert(0, QStringLiteral("OFF"));
    result.enumMapping.insert(1, QStringLiteral("ON"));
  }
  return result;
}

Observation observation(qint64 key, qint64 sequence, qint64 timeNs, int logical,
                        Value raw, Value engineering, DataQuality quality)
{
  Observation result;
  result.variable = key;
  result.timeNs = timeNs;
  result.receiveNs = timeNs;
  result.sequence = sequence;
  result.logical = logical;
  result.domain = 1;
  result.raw = std::move(raw);
  result.engineering = std::move(engineering);
  result.quality = quality;
  result.applicability = TelemetryApplicability::Applicable;
  return result;
}

}

class HistoryStatisticsTests final : public QObject
{
  Q_OBJECT

private slots:
  void statisticsPreserveFrozenWindowTypedValuesAndExtremeIdentity()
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

    const QVector<TelemetryDefinition> definitions{
      definition(QStringLiteral("u64"), TelemetryDataType::UInt64, 64, QStringLiteral("count")),
      definition(QStringLiteral("u64same"), TelemetryDataType::UInt64, 64, QStringLiteral("count")),
      definition(QStringLiteral("u64mean120"), TelemetryDataType::UInt64, 64, QStringLiteral("count")),
      definition(QStringLiteral("voltage"), TelemetryDataType::Float64, 64, QStringLiteral("V")),
      definition(QStringLiteral("thirds"), TelemetryDataType::UInt8, 8),
      definition(QStringLiteral("mode"), TelemetryDataType::Enum, 8),
    };
    auto protocol = std::make_shared<HistoryCurrentProtocol>();
    protocol->setCurrent(definitions, {});
    const quint64 generation = protocol->generation();
    const auto variables = SimpleHistory::variables(definitions);
    QHash<QString, qint64> keys;
    for (const auto& variable : variables) keys.insert(variable.id, variable.key);

    HistoryStore raw;
    ObservationRecorder typed;
    QObject::connect(&raw, &HistoryStore::rawCommitted, &typed,
                     &ObservationRecorder::rawCommitted, Qt::DirectConnection);
    QString error;
    QVERIFY2(raw.start(records, &error, true), qPrintable(error));
    const QString session = raw.status().value(QStringLiteral("session_id")).toString();
    QVERIFY(!session.isEmpty());
    QVERIFY2(typed.start(records, session, protocol->decodeFingerprint(generation),
      definitions, generation, &error, raw.recordingFileGuard(), protocol), qPrintable(error));

    constexpr qint64 firstTime = 1700000000000000000LL;
    constexpr qint64 secondTime = firstTime + 1000000000LL;
    const quint64 integerOne = 9007199254740993ULL;
    const quint64 integerTwo = 9007199254740994ULL;
    const auto appendFrame = [&](int frame, qint64 timeNs, quint64 integer, double engineering,
                                 double voltage, int state, DataQuality quality) {
      const auto token = raw.appendWithToken(QByteArray::fromHex("0102030405060708"),
        QStringLiteral("source"), QStringLiteral("main"), timeNs);
      if (!token.isValid()) return false;
      typed.packetStarted(token, generation, QStringLiteral("source"), QStringLiteral("main"), timeNs, {});
      QVector<Observation> rows;
      rows.append(observation(keys.value(QStringLiteral("u64")), token.sequence, timeNs, frame,
        Value::unsignedInteger(integer), Value::real(engineering), quality));
      rows.append(observation(keys.value(QStringLiteral("u64same")), token.sequence, timeNs, frame,
        Value::unsignedInteger(integerOne), Value::unsignedInteger(integerOne), quality));
      rows.append(observation(keys.value(QStringLiteral("voltage")), token.sequence, timeNs, frame,
        Value::real(voltage), Value::real(voltage), quality));
      rows.append(observation(keys.value(QStringLiteral("thirds")), token.sequence, timeNs, frame,
        Value::unsignedInteger(frame == 3 ? 1 : 0), Value::unsignedInteger(frame == 3 ? 1 : 0),
        DataQuality::Valid));
      rows.append(observation(keys.value(QStringLiteral("mode")), token.sequence, timeNs, frame,
        Value::signedInteger(state), Value::signedInteger(state), DataQuality::Valid));
      typed.recordFrame(token, generation, frame, timeNs, rows);
      typed.packetProcessed(token, generation);
      return true;
    };

    QVERIFY(appendFrame(1, firstTime, integerOne, 5.0, -1.5, 0, DataQuality::Valid));
    QVERIFY(appendFrame(2, firstTime, integerTwo, 2.0, 2.5, 1, DataQuality::Valid));
    // This late sample is inside the pinned window and must affect neither
    // valid extrema nor state counts for the two earlier logical frames.
    QVERIFY(appendFrame(3, secondTime, integerTwo + 20, 100.0, 100.0, 1, DataQuality::Stale));
    constexpr quint64 u64Mean120Start = 9007199254741962ULL;
    qint64 lastTime = secondTime;
    for (int index = 0; index < 120; ++index) {
      const qint64 timeNs = secondTime + 1 + index;
      const auto token = raw.appendWithToken(QByteArray::fromHex("0102030405060708"),
        QStringLiteral("source"), QStringLiteral("main"), timeNs);
      QVERIFY(token.isValid());
      typed.packetStarted(token, generation, QStringLiteral("source"), QStringLiteral("main"), timeNs, {});
      const auto value = Value::unsignedInteger(u64Mean120Start + quint64(index));
      typed.recordFrame(token, generation, 1, timeNs, {
        observation(keys.value(QStringLiteral("u64mean120")), token.sequence, timeNs, 1,
          value, value, DataQuality::Valid)});
      typed.packetProcessed(token, generation);
      lastTime = timeNs;
    }
    raw.stop();
    typed.stop();

    HistoryCallContext context;
    context.modelId = QStringLiteral("model-statistics");
    context.cacheDirectory = QDir(temporary.path()).filePath(QStringLiteral("cache"));
    context.currentProtocol = protocol;
    context.protocolGeneration = generation;
    HistoryService service;
    phase = QStringLiteral("query open");
    const auto opened = service.call(QStringLiteral("tm.history.open"), {
      {QStringLiteral("modelId"), context.modelId},
      {QStringLiteral("directory"), records},
      {QStringLiteral("sourceIds"), QJsonArray{session}},
      {QStringLiteral("variableIds"), QJsonArray{
        QStringLiteral("u64"), QStringLiteral("u64same"), QStringLiteral("u64mean120"),
        QStringLiteral("voltage"), QStringLiteral("thirds"), QStringLiteral("mode")}},
      {QStringLiteral("fromNs"), QString::number(firstTime)},
      {QStringLiteral("toNs"), QString::number(lastTime + 1)},
    }, {}, context);
    QCOMPARE(opened.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    const QString queryId = opened.value(QStringLiteral("queryId")).toString();
    QVERIFY(!queryId.isEmpty());

    phase = QStringLiteral("decoded statistics");
    const auto decoded = service.call(QStringLiteral("tm.history.statistics"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), queryId},
    }, {}, context);
    QCOMPARE(decoded.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    QCOMPARE(decoded.value(QStringLiteral("toNs")).toString(), QString::number(lastTime + 1));
    const auto values = decoded.value(QStringLiteral("variables")).toArray();
    QCOMPARE(values.size(), 6);

    const auto u64 = values[0].toObject();
    QCOMPARE(u64.value(QStringLiteral("variableId")).toString(), QStringLiteral("u64"));
    QCOMPARE(u64.value(QStringLiteral("valueMode")).toString(), QStringLiteral("decoded"));
    QCOMPARE(u64.value(QStringLiteral("sampleCount")).toString(), QStringLiteral("3"));
    QCOMPARE(u64.value(QStringLiteral("validCount")).toString(), QStringLiteral("2"));
    QCOMPARE(u64.value(QStringLiteral("invalidCount")).toString(), QStringLiteral("1"));
    QCOMPARE(u64.value(QStringLiteral("qualityCounts")).toObject().value(QStringLiteral("STALE")).toString(),
      QStringLiteral("1"));
    QCOMPARE(u64.value(QStringLiteral("mean")).toString(), QStringLiteral("3.5"));
    QCOMPARE(u64.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("value")).toString(), QStringLiteral("2"));
    QCOMPARE(u64.value(QStringLiteral("maximum")).toObject().value(QStringLiteral("value")).toString(), QStringLiteral("5"));
    QCOMPARE(u64.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("sampleIdentity")).toObject()
      .value(QStringLiteral("logicalFrame")).toInt(), 2);
    QCOMPARE(u64.value(QStringLiteral("maximum")).toObject().value(QStringLiteral("sampleIdentity")).toObject()
      .value(QStringLiteral("logicalFrame")).toInt(), 1);

    const auto sameInteger = values[1].toObject();
    QCOMPARE(sameInteger.value(QStringLiteral("mean")).toString(), QStringLiteral("9007199254740993"));
    QVERIFY(sameInteger.value(QStringLiteral("meanIsExact")).toBool());
    QCOMPARE(sameInteger.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("value")).toString(),
      QStringLiteral("9007199254740993"));

    const auto mean120 = values[2].toObject();
    QCOMPARE(mean120.value(QStringLiteral("numericCount")).toString(), QStringLiteral("120"));
    QCOMPARE(mean120.value(QStringLiteral("mean")).toString(), QStringLiteral("9007199254742021.5"));
    QVERIFY(mean120.value(QStringLiteral("meanIsExact")).toBool());
    QCOMPARE(mean120.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("value")).toString(),
      QStringLiteral("9007199254741962"));
    QCOMPARE(mean120.value(QStringLiteral("maximum")).toObject().value(QStringLiteral("value")).toString(),
      QStringLiteral("9007199254742081"));

    const auto voltage = values[3].toObject();
    QCOMPARE(voltage.value(QStringLiteral("sampleCount")).toString(), QStringLiteral("3"));
    QCOMPARE(voltage.value(QStringLiteral("mean")).toString(), QStringLiteral("0.5"));
    QCOMPARE(voltage.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("value")).toString(), QStringLiteral("-1.5"));
    QCOMPARE(voltage.value(QStringLiteral("maximum")).toObject().value(QStringLiteral("value")).toString(), QStringLiteral("2.5"));

    const auto thirds = values[4].toObject();
    QCOMPARE(thirds.value(QStringLiteral("numericCount")).toString(), QStringLiteral("3"));
    QCOMPARE(thirds.value(QStringLiteral("mean")).toString(), QStringLiteral("0.333333333333333333"));
    QVERIFY(!thirds.value(QStringLiteral("meanIsExact")).toBool());
    QCOMPARE(thirds.value(QStringLiteral("meanFractionLimit")).toInt(), 18);

    const auto mode = values[5].toObject();
    QVERIFY(mode.value(QStringLiteral("state")).toBool());
    QVERIFY(mode.value(QStringLiteral("mean")).isNull());
    QCOMPARE(mode.value(QStringLiteral("stateCounts")).toArray().size(), 2);
    QCOMPARE(mode.value(QStringLiteral("stateCounts")).toArray()[0].toObject().value(QStringLiteral("label")).toString(),
      QStringLiteral("OFF"));
    QCOMPARE(mode.value(QStringLiteral("stateCounts")).toArray()[1].toObject().value(QStringLiteral("count")).toString(),
      QStringLiteral("2"));

    phase = QStringLiteral("empty-window numeric statistics use null extrema");
    const auto emptyOpened = service.call(QStringLiteral("tm.history.open"), {
      {QStringLiteral("modelId"), context.modelId},
      {QStringLiteral("directory"), records},
      {QStringLiteral("sourceIds"), QJsonArray{session}},
      {QStringLiteral("variableIds"), QJsonArray{QStringLiteral("u64")}},
      {QStringLiteral("fromNs"), QString::number(firstTime + 1)},
      {QStringLiteral("toNs"), QString::number(secondTime)},
    }, {}, context);
    QCOMPARE(emptyOpened.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    QVERIFY(!emptyOpened.value(QStringLiteral("hasSamples")).toBool());
    const QString emptyQueryId = emptyOpened.value(QStringLiteral("queryId")).toString();
    QVERIFY(!emptyQueryId.isEmpty());
    const auto emptyStatistics = service.call(QStringLiteral("tm.history.statistics"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), emptyQueryId},
    }, {}, context);
    QCOMPARE(emptyStatistics.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));
    const auto emptyU64 = emptyStatistics.value(QStringLiteral("variables")).toArray().first().toObject();
    QCOMPARE(emptyU64.value(QStringLiteral("sampleCount")).toString(), QStringLiteral("0"));
    QCOMPARE(emptyU64.value(QStringLiteral("numericCount")).toString(), QStringLiteral("0"));
    QVERIFY(emptyU64.value(QStringLiteral("mean")).isNull());
    QVERIFY(emptyU64.value(QStringLiteral("minimum")).isNull());
    QVERIFY(emptyU64.value(QStringLiteral("maximum")).isNull());
    const auto emptyClose = service.call(QStringLiteral("tm.history.close"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), emptyQueryId},
    }, {}, context);
    QCOMPARE(emptyClose.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));

    phase = QStringLiteral("raw statistics");
    const auto rawMode = service.call(QStringLiteral("tm.history.statistics"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), queryId},
      {QStringLiteral("variableIds"), QJsonArray{QStringLiteral("u64")}},
      {QStringLiteral("valueMode"), QStringLiteral("raw")},
    }, {}, context);
    const auto rawU64 = rawMode.value(QStringLiteral("variables")).toArray().first().toObject();
    QCOMPARE(rawU64.value(QStringLiteral("mean")).toString(), QStringLiteral("9007199254740993.5"));
    QVERIFY(rawU64.value(QStringLiteral("meanIsExact")).toBool());
    QCOMPARE(rawU64.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("value")).toString(),
      QStringLiteral("9007199254740993"));
    QCOMPARE(rawU64.value(QStringLiteral("maximum")).toObject().value(QStringLiteral("value")).toString(),
      QStringLiteral("9007199254740994"));
    QCOMPARE(rawU64.value(QStringLiteral("minimum")).toObject().value(QStringLiteral("sampleIdentity")).toObject()
      .value(QStringLiteral("sequence")).toString(), QStringLiteral("1"));

    phase = QStringLiteral("resolve extremum identity");
    auto identity = rawU64.value("maximum").toObject().value("sampleIdentity").toObject();
    QJsonObject lookup{{"modelId", context.modelId}, {"directory", records}, {"queryId", queryId},
                       {"variableId", "u64"}, {"sampleIdentity", identity}};
    const auto exact = service.call("tm.history.sample", lookup, {}, context);
    QCOMPARE(exact.value("matchKind").toString(), QStringLiteral("exact_identity"));
    QCOMPARE(exact.value("sample").toObject().value("sampleIdentity").toObject(), identity);
    QCOMPARE(exact.value("sample").toObject().value("raw_value").toString(), QStringLiteral("9007199254740994"));
    // A full-width segment is a valid identity component even if this recording has no such segment.
    identity["segment"] = QStringLiteral("18446744073709551615");
    lookup["sampleIdentity"] = identity;
    const auto absent = service.call("tm.history.sample", lookup, {}, context);
    QVERIFY(absent.value("sample").isNull());
    QCOMPARE(absent.value("matchKind").toString(), QStringLiteral("none"));
    QVERIFY(absent.value("deltaNs").isNull());

    phase = QStringLiteral("bounded plot summary on the original frozen query");
    QJsonObject plotArgs{{"modelId",context.modelId},{"directory",records},{"queryId",queryId},
      {"variableIds",QJsonArray{"voltage"}},{"plotType","time"},{"summaryOnly",true}};
    auto summary = service.call("tm.history.plot",plotArgs,{},context);
    QCOMPARE(summary.value("queryId").toString(),queryId);
    QCOMPARE(summary.value("representation").toString(),QStringLiteral("summary"));
    auto firstSeries = summary.value("series").toArray().first().toObject();
    QVERIFY(firstSeries.value("returnedPointCount").toInteger()>0);
    QVERIFY(!firstSeries.contains("points") && !firstSeries.contains("viewport"));
    auto viewportArgs=plotArgs;
    viewportArgs.remove("summaryOnly");
    viewportArgs["representation"]="viewport";
    viewportArgs["pixelWidth"]=800;
    const auto viewport=service.call("tm.history.plot",viewportArgs,{},context);
    QCOMPARE(viewport.value("representation").toString(),QStringLiteral("viewport"));
    QCOMPARE(service.call("tm.history.plot",viewportArgs,{},context),viewport);
    viewportArgs["pixelWidth"]=400;
    QCOMPARE(service.call("tm.history.plot",viewportArgs,{},context).value("pixelWidth").toInt(),400);
    plotArgs["plotType"]="xyz";
    plotArgs["variableIds"]=QJsonArray{"voltage","u64","u64same"};
    plotArgs["trajectories"]=QJsonArray{QJsonObject{{"id","test"},{"xTelemetryId","voltage"},
      {"yTelemetryId","u64"},{"zTelemetryId","u64same"}}};
    summary=service.call("tm.history.plot",plotArgs,{},context);
    const auto track=summary.value("trajectories").toArray().first().toObject();
    QCOMPARE(track.value("zVariableId").toString(),QStringLiteral("u64same"));
    QVERIFY(track.value("returnedPointCount").toInteger()>0);
    QVERIFY(track.contains("breakCount") && track.contains("isolatedCount"));
    QVERIFY(!track.contains("points") && !track.contains("packedPoints"));

    phase = QStringLiteral("per-second export cursor on the original frozen query");
    QJsonObject windowPage{{"modelId",context.modelId},{"directory",records},{"queryId",queryId},
      {"variableIds",QJsonArray{"voltage"}},{"fromNs",QString::number(firstTime)},
      {"toNs",QString::number(secondTime+1)},{"sampling","second"},{"limit",1}};
    const auto firstSecond = service.call("tm.history.page",windowPage,{},context);
    QVERIFY(firstSecond.value("hasMore").toBool());
    const auto row = firstSecond.value("rows").toArray().first().toObject();
    QCOMPARE(row.value("values").toObject().keys(), QStringList{"voltage"});
    QCOMPARE(row.value("sequence").toString(),QStringLiteral("2"));
    windowPage["afterCursor"] = firstSecond.value("nextCursor");
    const auto secondSecond = service.call("tm.history.page",windowPage,{},context);
    QVERIFY(!secondSecond.value("hasMore").toBool());
    const auto stale = secondSecond.value("rows").toArray().first().toObject();
    QCOMPARE(stale.value("values").toObject().value("voltage").toObject().value("quality").toString(),
             QStringLiteral("STALE"));
    windowPage.remove("afterCursor");
    windowPage["fromNs"] = QString::number(secondTime+1);
    windowPage["toNs"] = QString::number(secondTime+3);
    windowPage["variableIds"] = QJsonArray{"u64mean120"};
    const auto partial = service.call("tm.history.page",windowPage,{},context)
      .value("rows").toArray().first().toObject();
    QCOMPARE(partial.value("bucketStartNs").toString(),QString::number(secondTime));
    QCOMPARE(partial.value("timeNs").toString(),QString::number(secondTime+2));
    QCOMPARE(partial.value("values").toObject().value("u64mean120").toObject().value("raw").toString(),
             QString::number(u64Mean120Start+1));
    QCOMPARE(service.call("tm.history.describe",windowPage,{},context).value("sampling").toString(),QStringLiteral("raw"));

    phase = QStringLiteral("interactive pages match counted pages");
    for (const QString& sampling : QStringList{"raw", "second"}) {
      QJsonObject pageArgs{{"modelId",context.modelId},{"directory",records},{"queryId",queryId},
        {"sampling",sampling},{"limit",sampling == "raw" ? 31 : 1},{"deferTotal",true}};
      QJsonArray rows;
      for (int page = 0; page < 125; ++page) {
        const auto part = service.call("tm.history.page",pageArgs,{},context);
        QCOMPARE(part.value("status").toString(),QStringLiteral("OK"));
        QVERIFY(part.value("totalRows").isNull());
        for (const auto& row : part.value("rows").toArray()) rows.append(row);
        if (!part.value("hasMore").toBool()) break;
        QVERIFY(!part.value("nextCursor").toString().isEmpty());
        pageArgs.insert("afterCursor",part.value("nextCursor"));
      }
      pageArgs.remove("deferTotal");
      pageArgs.remove("afterCursor");
      pageArgs.insert("limit",1000);
      const auto counted = service.call("tm.history.page",pageArgs,{},context);
      QCOMPARE(counted.value("status").toString(),QStringLiteral("OK"));
      QCOMPARE(rows,counted.value("rows").toArray());
      QCOMPARE(QString::number(rows.size()),counted.value("totalRows").toString());
    }

    phase = QStringLiteral("close");
    const auto close = service.call(QStringLiteral("tm.history.close"), {
      {QStringLiteral("modelId"), context.modelId}, {QStringLiteral("directory"), records},
      {QStringLiteral("queryId"), queryId},
    }, {}, context);
    QCOMPARE(close.value(QStringLiteral("status")).toString(), QStringLiteral("OK"));

    phase = QStringLiteral("catalog order follows active protocol generation");
    QJsonObject catalogArgs{{"modelId",context.modelId},{"directory",records},{"limit",1}};
    const auto catalog = service.call("tm.history.variables",catalogArgs,{},context);
    QCOMPARE(catalog.value("total").toInt(),6);
    QCOMPARE(catalog.value("variables").toArray().first().toObject().value("id").toString(),QStringLiteral("mode"));
    catalogArgs.insert("offset",1);
    const auto next = service.call("tm.history.variables",catalogArgs,{},context);
    QCOMPARE(next.value("variables").toArray().first().toObject().value("id").toString(),QStringLiteral("thirds"));
    protocol->setCurrent({definitions.first()}, {});
    context.protocolGeneration = protocol->generation();
    catalogArgs.remove("offset");
    const auto refreshed = service.call("tm.history.variables",catalogArgs,{},context);
    QCOMPARE(refreshed.value("total").toInt(),1);
    QCOMPARE(refreshed.value("variables").toArray().first().toObject().value("id").toString(),QStringLiteral("u64"));
    } catch (const std::exception& error) {
      QFAIL(qPrintable(phase + QStringLiteral(": ") + QString::fromUtf8(error.what())));
    }
  }
};

QTEST_GUILESS_MAIN(HistoryStatisticsTests)
#include "test_history_statistics.moc"
