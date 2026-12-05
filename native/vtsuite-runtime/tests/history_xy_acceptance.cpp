#include "ResourceScope.h"
#include "TmService.h"
#include "history/HistoryPairedReduction.h"
#include "tm/history/HistoryPlotDataReader.h"
#include "plot/PlotDataSet.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QSaveFile>
#include <QTextStream>

#include <atomic>
#include <stdexcept>

namespace {

using namespace vtsuite;

void require(bool condition, const QString& message)
{
  if (!condition) throw std::runtime_error(message.toUtf8().constData());
}

QJsonObject readJson(const QString& path)
{
  QFile file(path);
  require(file.open(QIODevice::ReadOnly), file.errorString());
  const auto document = QJsonDocument::fromJson(file.readAll());
  require(document.isObject(), QStringLiteral("Fixture manifest must be a JSON object."));
  return document.object();
}

void writeJson(const QString& path, const QJsonObject& object)
{
  QSaveFile file(path);
  require(file.open(QIODevice::WriteOnly), file.errorString());
  const auto bytes = QJsonDocument(object).toJson(QJsonDocument::Indented);
  require(file.write(bytes) == bytes.size() && file.commit(), file.errorString());
}

QJsonObject sampleIdentity(const TelemetryPlotSample& sample, const QString& id)
{
  const QString time = QString::number(sample.receiveTimestampNs);
  const QString sequence = QString::number(sample.physicalSequence);
  const QString segment = sample.timeSegment.section(QLatin1Char(':'), -1);
  return {{"recordingId", sample.recordingSessionId}, {"sessionId", sample.recordingSessionId},
    {"telemetryId", id}, {"source", sample.source}, {"channel", sample.channel},
    {"sequence", sequence}, {"logicalFrame", sample.logicalFrame},
    {"observationOrdinal", sample.observationOrdinal}, {"timeNs", time},
    {"segment", segment}, {"clockDomain", sample.clockDomain}};
}

QString precise(double value)
{
  return QString::number(value, 'g', 17);
}

TelemetryPlotSample syntheticSample(const QString& id, qint64 timeNs, double value,
    qint64 sequence, int logicalFrame, quint64 batchKey, const QString& domain = QStringLiteral("clock:A"),
    bool valid = true)
{
  TelemetryPlotSample sample;
  sample.telemetryId = id;
  sample.receiveTimestampNs = timeNs;
  sample.originalReceiveTimestampNs = timeNs;
  sample.engineeringValue = value;
  sample.valid = valid;
  sample.qualityCode = valid ? 1 : 3;
  sample.quality = valid ? QStringLiteral("VALID") : QStringLiteral("INVALID");
  sample.clockDomain = domain;
  sample.timeSegment = QStringLiteral("segment:0");
  sample.recordingSessionId = QStringLiteral("synthetic-session");
  sample.source = QStringLiteral("synthetic-source");
  sample.channel = QStringLiteral("synthetic-channel");
  sample.logicalFrame = logicalFrame;
  sample.observationOrdinal = logicalFrame;
  sample.physicalSequence = sequence;
  sample.batchKey = batchKey;
  return sample;
}

QJsonObject verifyPairingEdgeCases()
{
  VtmPlot::PlotDataSet data;
  data.samples.insert(QStringLiteral("x"), {
    syntheticSample("x", 1000, 0, 1, 1, 1, QStringLiteral("clock:A"), false),
    syntheticSample("x", 1000, 20, 1, 2, 2),
    syntheticSample("x", 1000, 30, 2, 1, 3),
    syntheticSample("x", 1995, 5, 3, 1, 0),
    syntheticSample("x", 2005, 9, 4, 1, 0),
    syntheticSample("x", 3000, 3, 5, 1, 0, QStringLiteral("clock:A")),
    syntheticSample("x", 4000, 4, 6, 1, 0),
    syntheticSample("x", 5000, 5, 7, 1, 0),
    syntheticSample("x", 6000, 6, 8, 1, 0),
    syntheticSample("x", 7000, 7, 9, 1, 0),
    syntheticSample("x", 7998, 8, 10, 1, 0),
    syntheticSample("x", 9000, 9, 11, 1, 0)});
  data.samples.insert(QStringLiteral("y"), {
    syntheticSample("y", 1000, 1, 1, 1, 1),
    syntheticSample("y", 1000, 2, 1, 2, 2),
    syntheticSample("y", 1000, 3, 2, 1, 3),
    syntheticSample("y", 2000, 2, 3, 1, 0),
    syntheticSample("y", 3000, 3, 4, 1, 0, QStringLiteral("clock:B")),
    syntheticSample("y", 4000, 0, 5, 1, 0, QStringLiteral("clock:A"), false),
    syntheticSample("y", 5000, 5, 6, 1, 0),
    syntheticSample("y", 6000, 6, 7, 1, 0),
    syntheticSample("y", 7000, 7, 8, 1, 0),
    syntheticSample("y", 8003, 8, 9, 1, 0),
    syntheticSample("y", 9000, 9, 10, 1, 0)});
  data.gaps.append({5999, 6001, QStringLiteral("clock:A"), QStringLiteral("segment:0"),
    QStringLiteral("synthetic-session"), QStringLiteral("synthetic-source"), QStringLiteral("synthetic-channel")});
  data.gaps.append({8000, 8001, QStringLiteral("clock:A"), QStringLiteral("segment:0"),
    QStringLiteral("synthetic-session"), QStringLiteral("synthetic-source"), QStringLiteral("synthetic-channel")});

  const auto pairs = VtmPlot::pairedXY(data, QStringLiteral("x"), QStringLiteral("y"), 5,
    {}, QStringLiteral("decoded"), QStringLiteral("decoded"));
  QStringList pairTimes;
  for (const auto& pair : pairs) pairTimes.append(QString::number(pair.timestampNs));
  require(pairs.size() == 7, QStringLiteral("Synthetic XY pair count was %1; times were [%2].")
    .arg(pairs.size()).arg(pairTimes.join(QLatin1Char(','))));
  const auto x = data.samples.value(QStringLiteral("x"));
  const auto y = data.samples.value(QStringLiteral("y"));
  require(x.at(pairs.at(0).xSampleIndex).logicalFrame == 2
      && x.at(pairs.at(0).xSampleIndex).valid,
    QStringLiteral("Same-nanosecond invalid X duplicate hid the valid frame."));
  require(x.at(pairs.at(1).xSampleIndex).logicalFrame == 2
      && x.at(pairs.at(2).xSampleIndex).physicalSequence == 2,
    QStringLiteral("Same-nanosecond frame tie did not prefer the matching logical frame."));
  require(pairs.at(3).timestampNs == 2000
      && x.at(pairs.at(3).xSampleIndex).receiveTimestampNs == 2005,
    QStringLiteral("Equal-distance tolerance tie did not select the forward sample."));
  require(pairs.at(4).timestampNs == 5000 && pairs.at(4).breakBefore,
    QStringLiteral("Invalid Y observation did not force a break before the next valid pair."));
  require(pairs.at(5).timestampNs == 7000 && pairs.at(5).breakBefore,
    QStringLiteral("An in-gap sample did not preserve the following continuity break."));
  require(pairs.at(6).timestampNs == 9000 && pairs.at(6).breakBefore,
    QStringLiteral("A missing cross-gap pair did not preserve the following continuity break."));
  for (const auto& pair : pairs) {
    const auto& anchor = y.at(pair.ySampleIndex);
    require(anchor.clockDomain == QStringLiteral("clock:A"),
      QStringLiteral("A cross-domain sample was paired."));
    require(pair.timestampNs != 6000 && pair.timestampNs != 8003,
      QStringLiteral("An in-gap or cross-gap sample was paired."));
  }
  const auto tighter = VtmPlot::pairedXY(data, QStringLiteral("x"), QStringLiteral("y"), 4,
    {}, QStringLiteral("decoded"), QStringLiteral("decoded"));
  for (const auto& pair : tighter)
    require(pair.timestampNs != 2000,
      QStringLiteral("A sample outside the tolerance was paired."));

  QVector<VtmPlot::PairedPlotPoint> extrema(128);
  for (int index = 0; index < extrema.size(); ++index) {
    extrema[index].x = index;
    extrema[index].y = (index == 23) ? 500.0 : (index == 87 ? -500.0 : index % 7);
  }
  std::atomic_bool cancel{false};
  const auto reduced = paired_plot::representativeIndices<2>(extrema, 8, cancel);
  require(reduced.size() <= 8 && reduced.contains(0) && reduced.contains(127)
      && reduced.contains(23) && reduced.contains(87),
    QStringLiteral("XY representative selection lost endpoints or extrema."));

  QVector<VtmPlot::PairedPlotPoint> runs(21);
  for (int index = 0; index < runs.size(); ++index) runs[index].x = runs[index].y = index;
  runs[10].breakBefore = true;
  runs[11].breakBefore = true;
  const auto runPoints = paired_plot::representativeIndices<2>(runs, 5, cancel);
  for (const int required : {0, 9, 10, 11, 20})
    require(runPoints.contains(required),
      QStringLiteral("Representative selection lost a run endpoint or singleton."));
  QJsonArray runIndices;
  for (const int index : runPoints) runIndices.append(index);
  return {{"sameNanosecondFrames", "PASS"}, {"validDuplicate", "PASS"},
    {"inclusiveTolerance", "PASS"}, {"outOfToleranceRejected", "PASS"},
    {"crossDomainRejected", "PASS"}, {"gapAndCrossGapBreaks", "PASS"},
    {"endpointsAndAxisExtrema", "PASS"}, {"singletonRuns", "PASS"},
    {"pairCount", pairs.size()}, {"extremaRepresentativeCount", reduced.size()},
    {"runRepresentativeIndices", runIndices}};
}

QJsonObject compareSmallWindowToVtmSlowPath(const QString& descriptorPath,
    const QJsonObject& response, const QStringList& variableIds,
    const QString& xId, const QStringList& yIds, qint64 fromNs,
    qint64 toExclusiveNs, const QString& outputPath)
{
  std::atomic_bool cancel{false};
  const auto handle = HistoryPlotDataReader::open(descriptorPath);
  require(bool(handle), QStringLiteral("VTM slow-path comparison query descriptor is missing."));
  HistoryPlotWindowRequest window;
  window.ids = variableIds;
  window.fromNs = fromNs;
  window.toNs = toExclusiveNs - 1;
  window.pixelWidth = 991;
  window.plotType = VtmPlot::Type::XY;
  const auto data = HistoryPlotDataReader::readWindow(handle, window, cancel);
  require(bool(data), QStringLiteral("Could not open Native plot data for the VTM slow-path comparison."));
  const auto xSamples = data->samples.value(xId);

  const auto actualSeries = response.value("pairedSeries").toArray();
  QJsonArray referenceSeries;
  for (qsizetype seriesIndex = 0; seriesIndex < yIds.size(); ++seriesIndex) {
    const QString yId = yIds.at(seriesIndex);
    const auto expected = VtmPlot::pairedXY(*data, xId, yId, 0,
      VtmPlot::View{fromNs, toExclusiveNs - 1}, QStringLiteral("decoded"), QStringLiteral("decoded"));
    const auto actual = actualSeries.at(seriesIndex).toObject().value("points").toArray();
    require(actual.size() == expected.size(),
      QStringLiteral("Native small-window pair count differs from direct VTM slow path for %1.").arg(yId));
    QJsonArray expectedPoints;
    for (qsizetype pointIndex = 0; pointIndex < expected.size(); ++pointIndex) {
      const auto& pair = expected.at(pointIndex);
      const auto ySamples = data->samples.value(yId);
      const auto& xSample = xSamples.at(pair.xSampleIndex);
      const auto& ySample = ySamples.at(pair.ySampleIndex);
      const auto actualPoint = actual.at(pointIndex).toObject();
      require(actualPoint.value("xSampleIdentity").toObject() == sampleIdentity(xSample, xId),
        QStringLiteral("Native X identity differs from direct VTM slow path for %1 at %2.").arg(yId).arg(pointIndex));
      require(actualPoint.value("ySampleIdentity").toObject() == sampleIdentity(ySample, yId),
        QStringLiteral("Native Y identity differs from direct VTM slow path for %1 at %2.").arg(yId).arg(pointIndex));
      require(actualPoint.value("timestampNs").toString() == QString::number(pair.timestampNs)
          && actualPoint.value("xTimeNs").toString() == QString::number(xSample.receiveTimestampNs)
          && actualPoint.value("yTimeNs").toString() == QString::number(ySample.receiveTimestampNs),
        QStringLiteral("Native pair times differ from direct VTM slow path for %1 at %2.").arg(yId).arg(pointIndex));
      require(actualPoint.value("xValue").toString() == precise(pair.x)
          && actualPoint.value("yValue").toString() == precise(pair.y)
          && actualPoint.value("breakBefore").toBool() == pair.breakBefore,
        QStringLiteral("Native pair values or continuity differ from direct VTM slow path for %1 at %2.").arg(yId).arg(pointIndex));
      expectedPoints.append(QJsonObject{{"timestampNs", QString::number(pair.timestampNs)},
        {"xValue", precise(pair.x)}, {"yValue", precise(pair.y)},
        {"xSampleIdentity", sampleIdentity(xSample, xId)},
        {"ySampleIdentity", sampleIdentity(ySample, yId)}, {"breakBefore", pair.breakBefore}});
    }
    referenceSeries.append(QJsonObject{{"variableId", yId},
      {"sourcePointCount", QString::number(expected.size())}, {"points", expectedPoints}});
  }
  QJsonObject comparison{{"status", "PASS"},
    {"reference", "direct VtmPlot::pairedXY full-window slow path; no representative selection"},
    {"toleranceNs", "0"}, {"fromNs", QString::number(fromNs)},
    {"toExclusiveNs", QString::number(toExclusiveNs)},
    {"comparedSeriesCount", yIds.size()}, {"comparedPointCount", response.value("inputPointCount")},
    {"series", referenceSeries}};
  writeJson(outputPath, comparison);
  return {{"status", "PASS"}, {"reference", comparison.value("reference")},
    {"comparedSeriesCount", yIds.size()}, {"comparedPointCount", response.value("inputPointCount")}};
}

QJsonObject scoped(const QString& modelId, const QString& sourceId,
                   const QString& scopeRoot, const QJsonObject& source,
                   const QString& directory)
{
  return {{"modelId", modelId}, {"directory", directory},
    {"scope", QJsonObject{{"modelId", modelId}, {"rootPath", scopeRoot},
      {"sources", QJsonArray{source}}}}};
}

QJsonObject plotRequest(const QJsonObject& base, const QString& queryId,
                        const QStringList& variableIds, const QString& fromNs,
                        const QString& toExclusiveNs, const QString& xId,
                        const QStringList& yIds)
{
  QJsonObject request = base;
  request.insert("queryId", queryId);
  request.insert("variableIds", QJsonArray::fromStringList(variableIds));
  request.insert("plotType", QStringLiteral("xy"));
  request.insert("xTelemetryId", xId);
  request.insert("yTelemetryIds", QJsonArray::fromStringList(yIds));
  request.insert("toleranceNs", QStringLiteral("0"));
  request.insert("valueMode", QStringLiteral("decoded"));
  request.insert("representation", QStringLiteral("viewport"));
  request.insert("fromNs", fromNs);
  request.insert("toNs", toExclusiveNs);
  request.insert("pixelWidth", 991);
  return request;
}

QJsonObject summarizePlot(const QJsonObject& response, const QString& xId,
                          const QStringList& yIds, bool expectLossless,
                          qint64 budget)
{
  const auto paired = response.value("pairedSeries").toArray();
  require(paired.size() == yIds.size(), QStringLiteral("Native XY response did not return every Y curve."));
  qint64 sourceCount = 0, returnedCount = 0;
  QJsonArray seriesCounts;
  for (qsizetype index = 0; index < paired.size(); ++index) {
    const auto series = paired.at(index).toObject();
    const auto points = series.value("points").toArray();
    const QString yId = yIds.at(index);
    const qint64 sourceSeriesCount = series.value("sourcePointCount").toInteger();
    const qint64 returnedSeriesCount = series.value("returnedPointCount").toInteger();
    require(series.value("variableId").toString() == yId,
            QStringLiteral("Native XY curve order or identity changed."));
    require(returnedSeriesCount == points.size(),
            QStringLiteral("Native XY returnedPointCount differs from its points array."));
    require(sourceSeriesCount >= returnedSeriesCount,
            QStringLiteral("Native XY representative count exceeds paired source count."));
    if (expectLossless)
      require(sourceSeriesCount == returnedSeriesCount,
              QStringLiteral("A small XY result lost paired points."));
    sourceCount += sourceSeriesCount;
    returnedCount += returnedSeriesCount;
    qint64 identityCount = 0;
    qint64 breaks = 0;
    for (const auto& value : points) {
      const auto point = value.toObject();
      const auto xIdentity = point.value("xSampleIdentity").toObject();
      const auto yIdentity = point.value("ySampleIdentity").toObject();
      require(!xIdentity.isEmpty() && !yIdentity.isEmpty(),
              QStringLiteral("Native XY representative lost a real axis identity."));
      require(xIdentity.value("telemetryId").toString() == xId
              && yIdentity.value("telemetryId").toString() == yId,
              QStringLiteral("Native XY representative identity does not match its X/Y variables."));
      ++identityCount;
      if (point.value("breakBefore").toBool()) ++breaks;
    }
    seriesCounts.append(QJsonObject{{"variableId", yId},
      {"sourcePointCount", QString::number(sourceSeriesCount)},
      {"returnedPointCount", returnedSeriesCount},
      {"identityCount", identityCount},{"breakCount", breaks}});
  }
  const qint64 reportedSourceCount = response.value("inputPointCount").toString().toLongLong();
  const qint64 reportedReturnedCount = response.value("returnedPointCount").toString().toLongLong();
  require(sourceCount == reportedSourceCount,
          QStringLiteral("Native XY inputPointCount differs from per-series source counts."));
  require(returnedCount == reportedReturnedCount,
          QStringLiteral("Native XY returnedPointCount differs from per-series point counts."));
  require(returnedCount <= budget,
          QStringLiteral("Native XY response exceeds the shared representative budget."));
  return {{"inputPointCount", QString::number(sourceCount)},
    {"returnedPointCount", QString::number(returnedCount)},
    {"representativeBudget", response.value("representativeBudget")},
    {"representation", response.value("representation")},
    {"series", seriesCounts}};
}

QJsonObject plotAndMeasure(TmService& service, const QJsonObject& base,
                           const QString& queryId, const QStringList& variableIds,
                           const QString& fromNs, const QString& toExclusiveNs,
                           const QString& xId, const QStringList& yIds,
                           bool expectLossless, qint64 budget,
                           const QString& responsePath, QJsonObject* responseOut = nullptr)
{
  const auto request = plotRequest(base, queryId, variableIds, fromNs, toExclusiveNs, xId, yIds);
  QElapsedTimer rpcTimer;
  rpcTimer.start();
  const auto response = service.call(QStringLiteral("tm.history.plot"), request);
  const qint64 rpcMs = rpcTimer.elapsed();
  require(response.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Native XY plot failed: %1")
            .arg(QString::fromUtf8(QJsonDocument(response).toJson(QJsonDocument::Compact))));
  if (responseOut) *responseOut = response;
  if (!responsePath.isEmpty()) writeJson(responsePath, response);

  QElapsedTimer serializationTimer;
  serializationTimer.start();
  const auto bytes = QJsonDocument(response).toJson(QJsonDocument::Compact);
  const qint64 serializationMs = serializationTimer.elapsed();
  QJsonParseError parseError;
  QElapsedTimer parseTimer;
  parseTimer.start();
  const auto parsed = QJsonDocument::fromJson(bytes, &parseError);
  const qint64 parseMs = parseTimer.elapsed();
  require(parseError.error == QJsonParseError::NoError && parsed.isObject(),
          QStringLiteral("Native XY response did not round-trip through JSON."));

  auto summary = summarizePlot(response, xId, yIds, expectLossless, budget);
  summary.insert("rpcMs", rpcMs);
  summary.insert("jsonSerializationMs", serializationMs);
  summary.insert("jsonParseMs", parseMs);
  summary.insert("responseBytes", bytes.size());
  summary.insert("fromNs", fromNs);
  summary.insert("toExclusiveNs", toExclusiveNs);
  return summary;
}

QJsonObject run(const QString& manifestPath, const QString& outputPath)
{
  const auto syntheticPairing = verifyPairingEdgeCases();
  const auto manifest = readJson(manifestPath);
  const QString fixtureRoot = QFileInfo(manifestPath).absolutePath();
  const QString recordingDirectory = QFileInfo(manifest.value("raw_file").toString()).absolutePath();
  const QString recordingId = manifest.value("session").toString();
  QStringList variableIds;
  for (const auto& value : manifest.value("ids").toArray()) variableIds.append(value.toString());
  require(!recordingId.isEmpty() && variableIds.size() == 10,
          QStringLiteral("Expected the real 10-variable mixed fixture."));
  const QString xId = QStringLiteral("numeric-f64");
  QStringList yIds;
  for (const auto& id : variableIds) if (id != xId) yIds.append(id);
  require(yIds.size() == 9, QStringLiteral("Expected nine Y curves for the full mixed fixture."));

  const QString modelId = QStringLiteral("history-xy-acceptance");
  const QString sourceId = QStringLiteral("mixed-protocol-source");
  const auto source = QJsonObject{{"id", sourceId}, {"modelId", modelId},
    {"type", QStringLiteral("directory")}, {"absolutePath", fixtureRoot},
    {"resourceKind", QStringLiteral("tm_protocol")}};
  const auto base = scoped(modelId, sourceId, fixtureRoot, source, recordingDirectory);

  TmService service(QDir(fixtureRoot).filePath(QStringLiteral("runtime-state-history-xy")));
  auto protocolRequest = base;
  protocolRequest.insert("resourceId", ResourceScope::id(sourceId, QStringLiteral("protocol.json")));
  const auto protocol = service.call(QStringLiteral("tm.protocol.open"), protocolRequest);
  require(protocol.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Could not open the mixed-fixture protocol: %1")
            .arg(QString::fromUtf8(QJsonDocument(protocol).toJson(QJsonDocument::Compact))));

  const auto sources = service.call(QStringLiteral("tm.history.sources"), base)
      .value("sources").toArray();
  bool sourceFound = false;
  for (const auto& value : sources)
    sourceFound |= value.toObject().value("recordingId").toString() == recordingId;
  require(sourceFound, QStringLiteral("Mixed recording was not listed by Native history sources."));

  const QString fromNs = manifest.value("from_ns").toString();
  const qint64 from = fromNs.toLongLong();
  const qint64 toExclusive = manifest.value("to_ns").toString().toLongLong()
      + manifest.value("period_ns").toString().toLongLong();
  QJsonObject openRequest = base;
  openRequest.insert("sourceIds", QJsonArray{recordingId});
  openRequest.insert("variableIds", QJsonArray::fromStringList(variableIds));
  openRequest.insert("fromNs", QString::number(from));
  openRequest.insert("toNs", QString::number(toExclusive));
  openRequest.insert("pixelWidth", 991);
  QElapsedTimer openTimer;
  openTimer.start();
  const auto opened = service.call(QStringLiteral("tm.history.open"), openRequest);
  const qint64 openMs = openTimer.elapsed();
  require(opened.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Native history open failed: %1")
            .arg(QString::fromUtf8(QJsonDocument(opened).toJson(QJsonDocument::Compact))));
  const QString queryId = opened.value("queryId").toString();
  require(!queryId.isEmpty(), QStringLiteral("Native history open returned no queryId."));

  const qint64 settledBudget = VtmPlot::xyzSettledBudget;
  const QString smallToExclusive = QString::number(from + 1000000000LL);
  QJsonObject smallXYResponse;
  const auto smallXY = plotAndMeasure(service, base, queryId, variableIds,
    QString::number(from), smallToExclusive, xId, yIds, true, settledBudget,
    outputPath + QStringLiteral(".small-window-native.json"), &smallXYResponse);
  const QString descriptorPath = QDir(fixtureRoot).filePath(QStringLiteral(
    "runtime-state-history-xy/history-cache/history-xy-acceptance/history/.history-index/results/%1.sqlite")
      .arg(queryId));
  const auto smallXYReference = compareSmallWindowToVtmSlowPath(descriptorPath,
    smallXYResponse, variableIds, xId, yIds, from, from + 1000000000LL,
    outputPath + QStringLiteral(".small-window-vtm-slow-reference.json"));
  const auto fullXY = plotAndMeasure(service, base, queryId, variableIds,
    QString::number(from), QString::number(toExclusive), xId, yIds, false, settledBudget,
    outputPath + QStringLiteral(".full-window-native.json"));
  const QJsonObject windowSummary{{"fromNs", QString::number(from)},
    {"toExclusiveNs", QString::number(toExclusive)},
    {"physicalPacketCount", manifest.value("physical_packets")},
    {"sampleCountPerVariable", "518400"}};
  const QJsonObject xyProgress{{"status", "XY_PASS"}, {"manifest", manifestPath},
    {"recordingId", recordingId}, {"variableCount", variableIds.size()},
    {"xTelemetryId", xId}, {"yTelemetryIds", QJsonArray::fromStringList(yIds)},
    {"window", windowSummary}, {"openMs", openMs}, {"smallXY", smallXY},
    {"smallXYSlowPathReference", smallXYReference}, {"fullWindowXY", fullXY}};
  writeJson(outputPath + QStringLiteral(".xy-progress.json"), xyProgress);

  QJsonObject xyzRequest = base;
  xyzRequest.insert("queryId", queryId);
  xyzRequest.insert("variableIds", QJsonArray::fromStringList(variableIds));
  xyzRequest.insert("plotType", QStringLiteral("xyz"));
  xyzRequest.insert("fromNs", QString::number(from));
  xyzRequest.insert("toNs", QString::number(toExclusive));
  xyzRequest.insert("pixelWidth", 991);
  xyzRequest.insert("trajectories", QJsonArray{QJsonObject{
    {"id", QStringLiteral("mixed-xyz")},
    {"xTelemetryId", QStringLiteral("numeric-f64")},
    {"yTelemetryId", QStringLiteral("numeric-u64")},
    {"zTelemetryId", QStringLiteral("numeric-counter")},
    {"toleranceNs", QStringLiteral("0")}}});
  QElapsedTimer xyzTimer;
  xyzTimer.start();
  const auto xyzResponse = service.call(QStringLiteral("tm.history.plot"), xyzRequest);
  const qint64 xyzRpcMs = xyzTimer.elapsed();
  require(xyzResponse.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Native mixed-fixture XYZ plot failed."));
  const auto xyzTrajectories = xyzResponse.value("trajectories").toArray();
  require(xyzTrajectories.size() == 1, QStringLiteral("Expected one full-window XYZ trajectory."));
  const auto xyzTrajectory = xyzTrajectories.first().toObject();
  require(xyzTrajectory.value("sourcePointCount").toInteger() > 0
          && xyzTrajectory.value("returnedPointCount").toInteger() <= settledBudget,
          QStringLiteral("Native mixed-fixture XYZ output was not bounded."));
  const auto xyzBytes = QJsonDocument(xyzResponse).toJson(QJsonDocument::Compact).size();

  QJsonObject closeRequest = base;
  closeRequest.insert("queryId", queryId);
  const auto closed = service.call(QStringLiteral("tm.history.close"), closeRequest);
  require(closed.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Native history close failed."));

  QJsonObject output{{"status", "PASS"}, {"manifest", manifestPath},
    {"recordingId", recordingId}, {"variableCount", variableIds.size()},
    {"syntheticPairing", syntheticPairing},
    {"xTelemetryId", xId}, {"yTelemetryIds", QJsonArray::fromStringList(yIds)},
    {"window", QJsonObject{{"fromNs", QString::number(from)},
      {"toExclusiveNs", QString::number(toExclusive)},
      {"physicalPacketCount", manifest.value("physical_packets")},
      {"sampleCountPerVariable", "518400"}}},
    {"openMs", openMs},
    {"smallXY", smallXY},
    {"smallXYSlowPathReference", smallXYReference},
    {"fullWindowXY", fullXY},
    {"fullWindowXYZ", QJsonObject{
      {"rpcMs", xyzRpcMs},
      {"inputPointCount", xyzResponse.value("inputPointCount")},
      {"returnedPointCount", xyzResponse.value("returnedPointCount")},
      {"representativeBudget", xyzResponse.value("representativeBudget")},
      {"responseBytes", xyzBytes}}},
    {"queryId", queryId}};
  writeJson(outputPath, output);
  return output;
}

}

int main(int argc, char** argv)
{
  QCoreApplication application(argc, argv);
  if (application.arguments().size() != 3) {
    QTextStream(stderr) << "Usage: history_xy_acceptance <native_fixture.json> <report.json>" << Qt::endl;
    return 2;
  }
  try {
    const auto result = run(application.arguments().at(1), application.arguments().at(2));
    QTextStream(stdout) << QJsonDocument(result).toJson(QJsonDocument::Indented) << Qt::endl;
    return 0;
  } catch (const std::exception& error) {
    QTextStream(stderr) << error.what() << Qt::endl;
    return 1;
  }
}
