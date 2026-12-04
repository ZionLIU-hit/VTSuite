#include "ResourceScope.h"
#include "TmService.h"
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
                           bool expectLossless, qint64 budget)
{
  const auto request = plotRequest(base, queryId, variableIds, fromNs, toExclusiveNs, xId, yIds);
  QElapsedTimer rpcTimer;
  rpcTimer.start();
  const auto response = service.call(QStringLiteral("tm.history.plot"), request);
  const qint64 rpcMs = rpcTimer.elapsed();
  require(response.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Native XY plot failed: %1")
            .arg(QString::fromUtf8(QJsonDocument(response).toJson(QJsonDocument::Compact))));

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
  const auto smallXY = plotAndMeasure(service, base, queryId, variableIds,
    QString::number(from), smallToExclusive, xId, yIds, true, settledBudget);
  const auto fullXY = plotAndMeasure(service, base, queryId, variableIds,
    QString::number(from), QString::number(toExclusive), xId, yIds, false, settledBudget);
  const QJsonObject windowSummary{{"fromNs", QString::number(from)},
    {"toExclusiveNs", QString::number(toExclusive)},
    {"physicalPacketCount", manifest.value("physical_packets")},
    {"sampleCountPerVariable", "518400"}};
  const QJsonObject xyProgress{{"status", "XY_PASS"}, {"manifest", manifestPath},
    {"recordingId", recordingId}, {"variableCount", variableIds.size()},
    {"xTelemetryId", xId}, {"yTelemetryIds", QJsonArray::fromStringList(yIds)},
    {"window", windowSummary}, {"openMs", openMs}, {"smallXY", smallXY},
    {"fullWindowXY", fullXY}};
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
    {"xTelemetryId", xId}, {"yTelemetryIds", QJsonArray::fromStringList(yIds)},
    {"window", QJsonObject{{"fromNs", QString::number(from)},
      {"toExclusiveNs", QString::number(toExclusive)},
      {"physicalPacketCount", manifest.value("physical_packets")},
      {"sampleCountPerVariable", "518400"}}},
    {"openMs", openMs},
    {"smallXY", smallXY},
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
