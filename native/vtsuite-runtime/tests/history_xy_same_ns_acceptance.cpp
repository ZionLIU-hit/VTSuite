#include "ResourceScope.h"
#include "TmService.h"
#include "tm/history/HistoryPlotDataReader.h"
#include "plot/PlotDataSet.h"

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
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
  require(document.isObject(), QStringLiteral("Expected JSON object: %1").arg(path));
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
                   const QString& rootPath, const QJsonObject& source,
                   const QString& recordingDirectory)
{
  return {{"modelId", modelId}, {"directory", recordingDirectory},
    {"scope", QJsonObject{{"modelId", modelId}, {"rootPath", rootPath},
      {"sources", QJsonArray{source}}}}};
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

QJsonObject run(const QString& protocolPath, const QString& recordingDirectory,
                const QString& outputPath)
{
  const QString rootPath = QFileInfo(outputPath).absolutePath();
  const QString protocolDirectory = QFileInfo(protocolPath).absolutePath();
  const QString protocolName = QFileInfo(protocolPath).fileName();
  const QString recordingRoot = QFileInfo(recordingDirectory).absoluteFilePath();

  QString discoveredRecordingId;
  const auto recordFiles = QDir(recordingRoot).entryInfoList({QStringLiteral("*.sqlite")}, QDir::Files);
  for (const auto& file : recordFiles) {
    if (file.fileName().endsWith(QStringLiteral(".protocol.json"))) continue;
    const QString candidate = file.completeBaseName();
    if (QFileInfo(QDir(recordingRoot).filePath(candidate + QStringLiteral(".protocol.json"))).exists()) {
      discoveredRecordingId = candidate;
      break;
    }
  }
  require(!discoveredRecordingId.isEmpty(), QStringLiteral("Could not find raw recording and protocol snapshot."));

  const QString modelId = QStringLiteral("history-same-ns-pairing");
  const QString sourceId = QStringLiteral("same-ns-protocol-source");
  const QJsonObject source{{"id", sourceId}, {"modelId", modelId},
    {"type", QStringLiteral("directory")}, {"absolutePath", protocolDirectory},
    {"resourceKind", QStringLiteral("tm_protocol")}};
  const auto base = scoped(modelId, sourceId, rootPath, source, recordingRoot);
  TmService service(QDir(rootPath).filePath(QStringLiteral("runtime-state")));

  auto protocolRequest = base;
  protocolRequest.insert("resourceId", ResourceScope::id(sourceId, protocolName));
  const auto openedProtocol = service.call(QStringLiteral("tm.protocol.open"), protocolRequest);
  require(openedProtocol.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Could not activate the same-ns protocol: %1")
      .arg(QString::fromUtf8(QJsonDocument(openedProtocol).toJson(QJsonDocument::Compact))));

  const auto sources = service.call(QStringLiteral("tm.history.sources"), base).value("sources").toArray();
  bool listed = false;
  for (const auto& value : sources)
    listed |= value.toObject().value("recordingId").toString() == discoveredRecordingId;
  require(listed, QStringLiteral("Same-ns recording is not listed by Native history sources."));

  constexpr qint64 timestampNs = 1700000000000000000LL;
  constexpr qint64 toExclusiveNs = timestampNs + 1;
  const QString telemetryId = QStringLiteral("VALUE");
  QJsonObject openRequest = base;
  openRequest.insert("sourceIds", QJsonArray{discoveredRecordingId});
  openRequest.insert("variableIds", QJsonArray{telemetryId});
  openRequest.insert("fromNs", QString::number(timestampNs));
  openRequest.insert("toNs", QString::number(toExclusiveNs));
  openRequest.insert("pixelWidth", 1200);
  const auto opened = service.call(QStringLiteral("tm.history.open"), openRequest);
  require(opened.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Same-ns history open failed: %1")
      .arg(QString::fromUtf8(QJsonDocument(opened).toJson(QJsonDocument::Compact))));
  const QString queryId = opened.value("queryId").toString();
  require(!queryId.isEmpty(), QStringLiteral("Same-ns history open returned no queryId."));

  QJsonObject plotRequest = base;
  plotRequest.insert("queryId", queryId);
  plotRequest.insert("variableIds", QJsonArray{telemetryId});
  plotRequest.insert("plotType", QStringLiteral("xy"));
  plotRequest.insert("xTelemetryId", telemetryId);
  plotRequest.insert("yTelemetryIds", QJsonArray{telemetryId});
  plotRequest.insert("toleranceNs", QStringLiteral("0"));
  plotRequest.insert("valueMode", QStringLiteral("decoded"));
  plotRequest.insert("representation", QStringLiteral("viewport"));
  plotRequest.insert("fromNs", QString::number(timestampNs));
  plotRequest.insert("toNs", QString::number(toExclusiveNs));
  plotRequest.insert("pixelWidth", 1200);
  const auto plotted = service.call(QStringLiteral("tm.history.plot"), plotRequest);
  require(plotted.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Same-ns Native XY plot failed: %1")
      .arg(QString::fromUtf8(QJsonDocument(plotted).toJson(QJsonDocument::Compact))));
  require(plotted.value("pairingPath").toString() == QStringLiteral("window"),
    QStringLiteral("Same-ns duplicates should use general VTM matching, not aligned-only pairing."));

  const auto pairedSeries = plotted.value("pairedSeries").toArray();
  require(pairedSeries.size() == 1, QStringLiteral("Expected one self-paired VALUE curve."));
  const auto points = pairedSeries.first().toObject().value("points").toArray();
  const QList<int> expectedFrames{1, 2, 1};
  const QList<int> expectedSequences{1, 1, 2};
  const QList<QString> expectedValues{QStringLiteral("10"), QStringLiteral("20"), QStringLiteral("30")};
  require(points.size() == expectedFrames.size(),
    QStringLiteral("Expected three self-pairs for two same-packet frames plus a later packet."));

  const QString descriptorPath = QDir(rootPath).filePath(QStringLiteral(
    "runtime-state/history-cache/%1/history/.history-index/results/%2.sqlite").arg(modelId, queryId));
  const auto handle = HistoryPlotDataReader::open(descriptorPath);
  require(bool(handle), QStringLiteral("Could not open frozen same-ns query descriptor."));
  std::atomic_bool cancel{false};
  HistoryPlotWindowRequest window;
  window.ids = {telemetryId};
  window.fromNs = timestampNs;
  window.toNs = timestampNs;
  window.pixelWidth = 1200;
  window.plotType = VtmPlot::Type::XY;
  const auto data = HistoryPlotDataReader::readWindow(handle, window, cancel);
  require(bool(data), QStringLiteral("Could not read same-ns values for direct VTM comparison."));
  const auto expected = VtmPlot::pairedXY(*data, telemetryId, telemetryId, 0,
    VtmPlot::View{timestampNs, timestampNs}, QStringLiteral("decoded"), QStringLiteral("decoded"));
  require(expected.size() == points.size(), QStringLiteral("Direct VTM slow path pair count differs from Native."));

  QJsonArray slowPathPoints;
  for (qsizetype index = 0; index < points.size(); ++index) {
    const auto point = points.at(index).toObject();
    const auto& pair = expected.at(index);
    const auto& xSample = data->samples.value(telemetryId).at(pair.xSampleIndex);
    const auto& ySample = data->samples.value(telemetryId).at(pair.ySampleIndex);
    const auto xIdentity = point.value("xSampleIdentity").toObject();
    const auto yIdentity = point.value("ySampleIdentity").toObject();
    require(xIdentity == sampleIdentity(xSample, telemetryId)
        && yIdentity == sampleIdentity(ySample, telemetryId),
      QStringLiteral("Same-ns Native per-axis identity differs from VTM slow path at pair %1.").arg(index));
    require(yIdentity.value("sequence").toString() == QString::number(expectedSequences.at(index))
        && yIdentity.value("logicalFrame").toInt() == expectedFrames.at(index),
      QStringLiteral("Same-ns Native anchor identity sequence/frame order changed at pair %1.").arg(index));
    require(point.value("xValue").toString() == precise(pair.x)
        && point.value("yValue").toString() == expectedValues.at(index)
        && point.value("timestampNs").toString() == QString::number(timestampNs)
        && point.value("xTimeNs").toString() == QString::number(timestampNs)
        && point.value("yTimeNs").toString() == QString::number(timestampNs)
        && point.value("breakBefore").toBool() == pair.breakBefore,
      QStringLiteral("Same-ns Native value/time/break differs from VTM slow path at pair %1.").arg(index));
    slowPathPoints.append(QJsonObject{{"xSampleIdentity", sampleIdentity(xSample, telemetryId)},
      {"ySampleIdentity", sampleIdentity(ySample, telemetryId)},
      {"timestampNs", QString::number(pair.timestampNs)},
      {"xValue", precise(pair.x)}, {"yValue", precise(pair.y)}, {"breakBefore", pair.breakBefore}});
  }

  QJsonObject toleranceRequest = plotRequest;
  toleranceRequest.insert("toleranceNs", QStringLiteral("5"));
  const auto tolerancePlot = service.call(QStringLiteral("tm.history.plot"), toleranceRequest);
  require(tolerancePlot.value("status").toString() == QStringLiteral("OK")
      && tolerancePlot.value("pairingPath").toString() == QStringLiteral("window"),
    QStringLiteral("Same-ns query with a nonzero tolerance did not use the VTM window matcher."));
  const auto toleranceSeries = tolerancePlot.value("pairedSeries").toArray();
  require(toleranceSeries.size() == 1, QStringLiteral("Nonzero-tolerance Native XY curve is missing."));
  const auto tolerancePoints = toleranceSeries.first().toObject().value("points").toArray();
  const auto toleranceExpected = VtmPlot::pairedXY(*data, telemetryId, telemetryId, 5,
    VtmPlot::View{timestampNs, timestampNs}, QStringLiteral("decoded"), QStringLiteral("decoded"));
  require(tolerancePoints.size() == toleranceExpected.size() && toleranceExpected.size() == expected.size(),
    QStringLiteral("Nonzero-tolerance Native pair count differs from VTM slow path."));
  for (qsizetype index = 0; index < tolerancePoints.size(); ++index) {
    const auto point = tolerancePoints.at(index).toObject();
    const auto& pair = toleranceExpected.at(index);
    const auto& xSample = data->samples.value(telemetryId).at(pair.xSampleIndex);
    const auto& ySample = data->samples.value(telemetryId).at(pair.ySampleIndex);
    require(point.value("xSampleIdentity").toObject() == sampleIdentity(xSample, telemetryId)
        && point.value("ySampleIdentity").toObject() == sampleIdentity(ySample, telemetryId)
        && point.value("xValue").toString() == precise(pair.x)
        && point.value("yValue").toString() == precise(pair.y)
        && point.value("breakBefore").toBool() == pair.breakBefore,
      QStringLiteral("Nonzero-tolerance Native identity/value differs from VTM slow path at pair %1.").arg(index));
  }

  QJsonObject closeRequest = base;
  closeRequest.insert("queryId", queryId);
  const auto closed = service.call(QStringLiteral("tm.history.close"), closeRequest);
  require(closed.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Could not close same-ns history query."));

  QJsonObject output{{"status", "PASS"}, {"recordingId", discoveredRecordingId},
    {"variableId", telemetryId}, {"queryId", queryId},
    {"window", QJsonObject{{"fromNs", QString::number(timestampNs)},
      {"toExclusiveNs", QString::number(toExclusiveNs)}}},
    {"pairingPath", plotted.value("pairingPath")},
    {"inputPointCount", plotted.value("inputPointCount")},
    {"returnedPointCount", plotted.value("returnedPointCount")},
    {"physicalSequences", QJsonArray{1, 1, 2}}, {"logicalFrames", QJsonArray{1, 2, 1}},
    {"axisIdentitiesMatchVtmSlowPath", true}, {"threeSameNanosecondPairsPreserved", true},
    {"nonzeroToleranceNs", "5"}, {"nonzeroTolerancePairCount", tolerancePlot.value("inputPointCount")},
    {"nonzeroToleranceMatchesVtmSlowPath", true},
    {"vtmSameTimeTieBehavior", "nearest frame with the same physical batch identity; X may anchor to frame 2"},
    {"nativeResponse", plotted}, {"vtmSlowPathReferencePoints", slowPathPoints}};
  writeJson(outputPath, output);
  return output;
}

}

int main(int argc, char** argv)
{
  QCoreApplication application(argc, argv);
  if (application.arguments().size() != 4) {
    QTextStream(stderr) << "Usage: history_xy_same_ns_acceptance <protocol.json> <recording-directory> <report.json>" << Qt::endl;
    return 2;
  }
  try {
    const auto result = run(application.arguments().at(1), application.arguments().at(2),
      application.arguments().at(3));
    QTextStream(stdout) << QJsonDocument(result).toJson(QJsonDocument::Indented) << Qt::endl;
    return 0;
  } catch (const std::exception& error) {
    QTextStream(stderr) << error.what() << Qt::endl;
    return 1;
  }
}
