#include "ResourceScope.h"
#include "TmService.h"
#include "history/HistoryCurrentProtocol.h"
#include "history/HistoryStore.h"
#include "history/simple/Observation.h"
#include "history/simple/ObservationRecorder.h"
#include "history/simple/SimpleHistory.h"
#include "protocol/ProtocolJsonCodec.h"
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

using namespace VtmHistory;
using namespace vtsuite;

constexpr qint64 startNs = 1700000000000000000LL;
const QString sourceName = QStringLiteral("async-fallback-source");
const QString channelName = QStringLiteral("main");

void require(bool condition, const QString& message)
{
  if (!condition) throw std::runtime_error(message.toUtf8().constData());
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

QVector<TelemetryDefinition> definitions()
{
  QVector<TelemetryDefinition> result;
  const QStringList ids{QStringLiteral("X"), QStringLiteral("Y"),
    QStringLiteral("X2"), QStringLiteral("Y2")};
  for (int index = 0; index < ids.size(); ++index) {
    TelemetryDefinition definition;
    definition.id = ids.at(index);
    definition.name = definition.id;
    definition.unit = QStringLiteral("unit");
    definition.dataType = TelemetryDataType::Float64;
    definition.sourceSymbol = definition.id;
    definition.scale = 1.0;
    definition.streamPosition = index * 8;
    definition.declaredLength = 8;
    definition.elementLength = 8;
    definition.bitWidth = 64;
    result.append(std::move(definition));
  }
  return result;
}

QJsonObject run(const QString& rootPath)
{
  const QDir root(rootPath);
  const QString protocolDirectory = root.filePath(QStringLiteral("protocols"));
  const QString recordingDirectory = root.filePath(QStringLiteral("recordings"));
  require(QDir().mkpath(protocolDirectory) && QDir().mkpath(recordingDirectory),
    QStringLiteral("Could not create async fallback fixture directories."));

  QString error;
  const QString protocolPath = QDir(protocolDirectory).filePath(QStringLiteral("async-protocol.json"));
  auto sourceDefinitions = definitions();
  require(ProtocolJsonCodec::saveToFile(protocolPath, sourceDefinitions, &error), error);
  QJsonObject protocolMetadata;
  require(ProtocolJsonCodec::loadFromFile(protocolPath, &sourceDefinitions, &error, &protocolMetadata), error);
  auto currentProtocol = std::make_shared<HistoryCurrentProtocol>();
  currentProtocol->setCurrent(sourceDefinitions, protocolMetadata);
  const quint64 generation = currentProtocol->generation();
  const QString fingerprint = currentProtocol->decodeFingerprint(generation);
  const auto protocolVariables = SimpleHistory::variables(sourceDefinitions);
  require(protocolVariables.size() == 4, QStringLiteral("Async fixture protocol must have four variables."));
  QHash<QString, qint64> variableKeys;
  for (const auto& variable : protocolVariables) variableKeys.insert(variable.id, variable.key);

  HistoryStore raw;
  ObservationRecorder typed;
  QObject::connect(&raw, &HistoryStore::rawCommitted, &typed, &ObservationRecorder::rawCommitted,
    Qt::DirectConnection);
  require(raw.start(recordingDirectory, &error, true), error);
  const QString recordingId = raw.status().value(QStringLiteral("session_id")).toString();
  require(!recordingId.isEmpty(), QStringLiteral("Async fixture recorder did not create a session."));
  require(typed.start(recordingDirectory, recordingId, fingerprint, sourceDefinitions, generation, &error,
    raw.recordingFileGuard(), currentProtocol), error);
  require(QFile::copy(protocolPath, QDir(recordingDirectory).filePath(recordingId + QStringLiteral(".protocol.json"))),
    QStringLiteral("Could not copy async fixture protocol snapshot."));

  const auto appendPacket = [&](qint64 sequence, const QString& source,
      qint64 timeNs, const QVector<QPair<QString, double>>& updates) {
    QByteArray rawBytes(1, char(sequence));
    const auto token = raw.appendWithToken(rawBytes, source, channelName, timeNs, QStringLiteral("epoch-a"));
    require(token.isValid() && token.sequence == sequence,
      QStringLiteral("Async fixture raw packet %1 was rejected or reordered.").arg(sequence));
    typed.packetStarted(token, generation, source, channelName, timeNs, QStringLiteral("epoch-a"));
    QVector<Observation> rows;
    rows.reserve(updates.size());
    for (const auto& [id, value] : updates) {
      Observation observation;
      observation.variable = variableKeys.value(id);
      observation.timeNs = timeNs;
      observation.receiveNs = timeNs;
      observation.sequence = sequence;
      observation.logical = 1;
      observation.ordinal = 0;
      observation.raw = Value::real(value);
      observation.engineering = observation.raw;
      observation.quality = DataQuality::Valid;
      observation.applicability = TelemetryApplicability::Applicable;
      rows.append(std::move(observation));
    }
    typed.recordFrame(token, generation, 1, timeNs, std::move(rows));
    typed.packetProcessed(token, generation);
  };

  appendPacket(1, sourceName, startNs,
    {{QStringLiteral("X"), 10.0}, {QStringLiteral("X2"), 30.0}});
  appendPacket(2, sourceName, startNs + 5, {{QStringLiteral("Y"), 20.0}});
  appendPacket(3, QStringLiteral("async-other-source"), startNs + 5,
    {{QStringLiteral("Y2"), 40.0}});
  raw.stop();
  typed.stop();
  const auto rawStatus = raw.status();
  const auto typedStatus = typed.status();
  require(rawStatus.value(QStringLiteral("committed")).toString().toLongLong() == 3
      && typedStatus.value(QStringLiteral("coverage_upper")).toString().toLongLong() == 3
      && typedStatus.value(QStringLiteral("stored_rows")).toString().toLongLong() == 4,
    QStringLiteral("Async fixture writers did not commit all observations."));

  const QString modelId = QStringLiteral("history-async-fallback");
  const QString sourceId = QStringLiteral("async-protocol-source");
  const QJsonObject source{{"id", sourceId}, {"modelId", modelId},
    {"type", QStringLiteral("directory")}, {"absolutePath", protocolDirectory},
    {"resourceKind", QStringLiteral("tm_protocol")}};
  const auto base = scoped(modelId, sourceId, rootPath, source, recordingDirectory);
  TmService service(root.filePath(QStringLiteral("runtime-state")));
  auto protocolRequest = base;
  protocolRequest.insert("resourceId", ResourceScope::id(sourceId, QStringLiteral("async-protocol.json")));
  const auto openedProtocol = service.call(QStringLiteral("tm.protocol.open"), protocolRequest);
  require(openedProtocol.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Could not activate async fixture protocol: %1")
      .arg(QString::fromUtf8(QJsonDocument(openedProtocol).toJson(QJsonDocument::Compact))));

  QJsonObject openRequest = base;
  openRequest.insert("sourceIds", QJsonArray{recordingId});
  const QStringList queryVariables{QStringLiteral("X"), QStringLiteral("Y"),
    QStringLiteral("X2"), QStringLiteral("Y2")};
  openRequest.insert("variableIds", QJsonArray::fromStringList(queryVariables));
  openRequest.insert("fromNs", QString::number(startNs));
  openRequest.insert("toNs", QString::number(startNs + 6));
  openRequest.insert("pixelWidth", 1200);
  const auto opened = service.call(QStringLiteral("tm.history.open"), openRequest);
  require(opened.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Async history open failed: %1")
      .arg(QString::fromUtf8(QJsonDocument(opened).toJson(QJsonDocument::Compact))));
  const QString queryId = opened.value("queryId").toString();
  require(!queryId.isEmpty(), QStringLiteral("Async history open returned no queryId."));

  std::atomic_bool cancel{false};
  const QString descriptorPath = root.filePath(QStringLiteral(
    "runtime-state/history-cache/%1/history/.history-index/results/%2.sqlite").arg(modelId, queryId));
  const auto handle = HistoryPlotDataReader::open(descriptorPath);
  require(bool(handle), QStringLiteral("Could not open async query descriptor."));
  HistoryPlotWindowRequest window;
  window.ids = queryVariables;
  window.fromNs = startNs;
  window.toNs = startNs + 5;
  window.pixelWidth = 1200;
  window.plotType = VtmPlot::Type::XY;
  const auto data = HistoryPlotDataReader::readWindow(handle, window, cancel);
  require(bool(data), QStringLiteral("Could not read async samples for direct VTM reference."));

  const auto requestForTolerance = [&](const QString& xId, const QString& yId, qint64 toleranceNs) {
    QJsonObject request = base;
    request.insert("queryId", queryId);
    request.insert("variableIds", QJsonArray::fromStringList(queryVariables));
    request.insert("plotType", QStringLiteral("xy"));
    request.insert("xTelemetryId", xId);
    request.insert("yTelemetryIds", QJsonArray{yId});
    request.insert("toleranceNs", QString::number(toleranceNs));
    request.insert("valueMode", QStringLiteral("decoded"));
    request.insert("representation", QStringLiteral("viewport"));
    request.insert("fromNs", QString::number(startNs + 5));
    request.insert("toNs", QString::number(startNs + 6));
    request.insert("pixelWidth", 1200);
    return request;
  };

  QJsonArray results;
  const auto verifyPair = [&](const QString& xId, const QString& yId, qint64 toleranceNs,
                              qint64 expectedCount) {
    const auto plotted = service.call(QStringLiteral("tm.history.plot"),
      requestForTolerance(xId, yId, toleranceNs));
    require(plotted.value("status").toString() == QStringLiteral("OK"),
      QStringLiteral("Async XY plot failed at tolerance %1: %2").arg(toleranceNs)
        .arg(QString::fromUtf8(QJsonDocument(plotted).toJson(QJsonDocument::Compact))));
    require(plotted.value("pairingPath").toString() == QStringLiteral("window"),
      QStringLiteral("Asynchronous axes at tolerance %1 should use the VTM window matcher.").arg(toleranceNs));
    const auto curves = plotted.value("pairedSeries").toArray();
    require(curves.size() == 1, QStringLiteral("Async XY response must contain one Y curve."));
    const auto points = curves.first().toObject().value("points").toArray();
    const auto expected = VtmPlot::pairedXY(*data, xId, yId, toleranceNs,
      VtmPlot::View{startNs + 5, startNs + 5}, QStringLiteral("decoded"), QStringLiteral("decoded"));
    require(points.size() == expected.size() && points.size() == expectedCount,
      QStringLiteral("Async Native pair count differs from direct VTM at tolerance %1.").arg(toleranceNs));
    QJsonArray referencePoints;
    for (qsizetype index = 0; index < points.size(); ++index) {
      const auto point = points.at(index).toObject();
      const auto& pair = expected.at(index);
      const auto& xSample = data->samples.value(xId).at(pair.xSampleIndex);
      const auto& ySample = data->samples.value(yId).at(pair.ySampleIndex);
      require(point.value("xSampleIdentity").toObject() == sampleIdentity(xSample, xId)
          && point.value("ySampleIdentity").toObject() == sampleIdentity(ySample, yId),
        QStringLiteral("Async Native axis identity differs from direct VTM at tolerance %1.").arg(toleranceNs));
      require(point.value("xValue").toString() == precise(pair.x)
          && point.value("yValue").toString() == precise(pair.y)
          && point.value("xTimeNs").toString() == QString::number(xSample.receiveTimestampNs)
          && point.value("yTimeNs").toString() == QString::number(ySample.receiveTimestampNs)
          && point.value("breakBefore").toBool() == pair.breakBefore,
        QStringLiteral("Async Native value/time/break differs from direct VTM at tolerance %1.").arg(toleranceNs));
      referencePoints.append(QJsonObject{{"xSampleIdentity", sampleIdentity(xSample, xId)},
        {"ySampleIdentity", sampleIdentity(ySample, yId)},
        {"xValue", precise(pair.x)}, {"yValue", precise(pair.y)},
        {"xTimeNs", QString::number(xSample.receiveTimestampNs)},
        {"yTimeNs", QString::number(ySample.receiveTimestampNs)},
        {"breakBefore", pair.breakBefore}});
    }
    if (xId == QStringLiteral("X") && yId == QStringLiteral("Y") && toleranceNs == 5) {
      require(points.size() == 1 && points.first().toObject().value("xValue").toString() == QStringLiteral("10")
          && points.first().toObject().value("yValue").toString() == QStringLiteral("20"),
        QStringLiteral("Inclusive asynchronous tolerance should pair X@t with Y@(t+5): %1")
          .arg(QString::fromUtf8(QJsonDocument(plotted).toJson(QJsonDocument::Compact))));
    } else {
      require(points.isEmpty(), QStringLiteral("Asynchronous pair outside tolerance must be rejected."));
    }
    results.append(QJsonObject{{"toleranceNs", QString::number(toleranceNs)},
      {"pairingPath", plotted.value("pairingPath")},
      {"inputPointCount", plotted.value("inputPointCount")},
      {"returnedPointCount", plotted.value("returnedPointCount")},
      {"nativeResponse", plotted}, {"vtmSlowPathReferencePoints", referencePoints},
      {"matchesVtmSlowPath", true}, {"xTelemetryId", xId}, {"yTelemetryId", yId}});
  };
  verifyPair(QStringLiteral("X"), QStringLiteral("Y"), 5, 1);
  verifyPair(QStringLiteral("X"), QStringLiteral("Y"), 4, 0);
  verifyPair(QStringLiteral("X2"), QStringLiteral("Y2"), 5, 0);

  QJsonObject closeRequest = base;
  closeRequest.insert("queryId", queryId);
  const auto closed = service.call(QStringLiteral("tm.history.close"), closeRequest);
  require(closed.value("status").toString() == QStringLiteral("OK"),
    QStringLiteral("Could not close async history query."));
  QJsonObject report{{"status", "PASS"}, {"recordingId", recordingId},
    {"queryId", queryId}, {"fromNs", QString::number(startNs)},
    {"xReceiveNs", QString::number(startNs)}, {"yReceiveNs", QString::number(startNs + 5)},
    {"asynchronousDeltaNs", "5"}, {"multiDomainPairingRejected", true}, {"results", results}};
  writeJson(root.filePath(QStringLiteral("async-fallback-pairing.json")), report);
  return report;
}

}

int main(int argc, char** argv)
{
  QCoreApplication application(argc, argv);
  if (application.arguments().size() != 2) {
    QTextStream(stderr) << "Usage: history_xy_async_fallback_acceptance <new-qa-directory>" << Qt::endl;
    return 2;
  }
  try {
    const auto root = QFileInfo(application.arguments().at(1)).absoluteFilePath();
    const auto result = run(root);
    QTextStream(stdout) << QJsonDocument(result).toJson(QJsonDocument::Indented) << Qt::endl;
    return 0;
  } catch (const std::exception& error) {
    QTextStream(stderr) << error.what() << Qt::endl;
    return 1;
  }
}
