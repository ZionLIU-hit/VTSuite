#include "ResourceScope.h"
#include "TmService.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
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

QJsonObject scoped(const QString& modelId, const QString& scopeId,
                   const QString& scopeRoot, const QJsonObject& source,
                   const QString& directory)
{
  return {{"modelId", modelId}, {"directory", directory},
    {"scope", QJsonObject{{"modelId", modelId}, {"rootPath", scopeRoot},
      {"sources", QJsonArray{source}}}}};
}

QJsonObject acceptanceEntry(TmService& service, const QJsonObject& base,
                            const QString& recordingId, const QStringList& variableIds,
                            const QJsonObject& prefix, const QString& responsePath = {})
{
  QJsonObject openRequest = base;
  openRequest.insert("sourceIds", QJsonArray{recordingId});
  openRequest.insert("variableIds", QJsonArray::fromStringList(variableIds));
  openRequest.insert("fromNs", prefix.value("fromNs"));
  openRequest.insert("toNs", prefix.value("toExclusiveNs"));
  openRequest.insert("pixelWidth", 1200);
  QElapsedTimer openTimer;
  openTimer.start();
  const auto opened = service.call(QStringLiteral("tm.history.open"), openRequest);
  const qint64 openMs = openTimer.elapsed();
  require(opened.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("History open failed: %1").arg(QString::fromUtf8(QJsonDocument(opened).toJson())));
  const QString queryId = opened.value("queryId").toString();

  QJsonObject trajectory{{"id", QStringLiteral("xyz-fixture")},
    {"xTelemetryId", variableIds.value(0)}, {"yTelemetryId", variableIds.value(1)},
    {"zTelemetryId", variableIds.value(2)},
    {"xValueMode", QStringLiteral("decoded")}, {"yValueMode", QStringLiteral("decoded")},
    {"zValueMode", QStringLiteral("decoded")}, {"toleranceNs", QStringLiteral("0")}};
  QJsonObject plotRequest = base;
  plotRequest.insert("queryId", queryId);
  plotRequest.insert("variableIds", QJsonArray::fromStringList(variableIds));
  plotRequest.insert("plotType", QStringLiteral("xyz"));
  plotRequest.insert("trajectories", QJsonArray{trajectory});
  plotRequest.insert("fromNs", prefix.value("fromNs"));
  plotRequest.insert("toNs", prefix.value("toExclusiveNs"));
  plotRequest.insert("pixelWidth", 1200);
  QElapsedTimer plotTimer;
  plotTimer.start();
  const auto plotted = service.call(QStringLiteral("tm.history.plot"), plotRequest);
  const qint64 plotMs = plotTimer.elapsed();
  require(plotted.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("History plot failed: %1").arg(QString::fromUtf8(QJsonDocument(plotted).toJson())));
  if (!responsePath.isEmpty()) writeJson(responsePath, plotted);

  const auto trajectories = plotted.value("trajectories").toArray();
  require(trajectories.size() == 1, QStringLiteral("Expected one XYZ trajectory."));
  const auto trajectoryResult = trajectories.first().toObject();
  const auto points = trajectoryResult.value("points").toArray();
  const qint64 expectedFrames = prefix.value("frames").toInt();
  require(trajectoryResult.value("sourcePointCount").toInteger() == expectedFrames,
          QStringLiteral("Paired source point count differs from the requested prefix."));
  require(points.size() <= 24000, QStringLiteral("XYZ response exceeded the VTM settled point budget."));

  QSet<qint64> returnedSequences;
  bool axisIdentitiesMatch = true;
  qint64 breaks = 0;
  for (const auto& value : points) {
    const auto point = value.toObject();
    const auto x = point.value("xSampleIdentity").toObject();
    const auto y = point.value("ySampleIdentity").toObject();
    const auto z = point.value("zSampleIdentity").toObject();
    if (x.isEmpty() || y.isEmpty() || z.isEmpty()) {
      axisIdentitiesMatch = false;
      continue;
    }
    const auto xSequence = x.value("sequence").toString();
    const auto ySequence = y.value("sequence").toString();
    const auto zSequence = z.value("sequence").toString();
    axisIdentitiesMatch &= xSequence == ySequence && ySequence == zSequence;
    returnedSequences.insert(zSequence.toLongLong());
    if (point.value("breakBefore").toBool()) ++breaks;
  }
  require(axisIdentitiesMatch, QStringLiteral("XYZ pair lost an axis sample identity."));

  QJsonArray isolatedReturned;
  for (const int sequence : {250001, 500001, 750001})
    if (sequence <= expectedFrames && returnedSequences.contains(sequence)) isolatedReturned.append(sequence);
  QJsonArray runStartsReturned;
  for (const int sequence : {1, 250001, 250002, 500001, 500002, 750001, 750002})
    if (sequence <= expectedFrames && returnedSequences.contains(sequence)) runStartsReturned.append(sequence);

  QJsonObject closeRequest = base;
  closeRequest.insert("queryId", queryId);
  const auto closed = service.call(QStringLiteral("tm.history.close"), closeRequest);
  require(closed.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("History close failed."));
  return {{"frames", expectedFrames}, {"rawUpperSequence", prefix.value("frozenRecordingUpperSequence")},
    {"openMs", openMs}, {"plotMs", plotMs}, {"sourcePointCount", trajectoryResult.value("sourcePointCount")},
    {"returnedPointCount", points.size()}, {"representativeBudget", plotted.value("representativeBudget")},
    {"pairingToleranceNs", plotted.value("pairingToleranceNs")}, {"breakCount", breaks},
    {"axisIdentitiesMatch", axisIdentitiesMatch}, {"isolatedFramesReturned", isolatedReturned},
    {"runStartsReturned", runStartsReturned}, {"allPairCount", plotted.value("inputPointCount")}};
}

QJsonObject run(const QString& manifestPath)
{
  const auto manifest = readJson(manifestPath);
  const QString outputRoot = QFileInfo(manifestPath).absolutePath();
  const QString recordingDirectory = manifest.value("directory").toString();
  const QString modelId = QStringLiteral("xyz-fixture-acceptance");
  const QString sourceId = QStringLiteral("xyz-protocol-source");
  const auto source = QJsonObject{{"id", sourceId}, {"modelId", modelId},
    {"type", QStringLiteral("directory")}, {"absolutePath", outputRoot},
    {"resourceKind", QStringLiteral("tm_protocol")}};
  const auto base = scoped(modelId, sourceId, outputRoot, source, recordingDirectory);
  const auto protocolResourceId = ResourceScope::id(sourceId, QStringLiteral("xyz-protocol.json"));

  TmService service(QDir(outputRoot).filePath(QStringLiteral("runtime-state")));
  auto protocolRequest = base;
  protocolRequest.insert("resourceId", protocolResourceId);
  const auto protocol = service.call(QStringLiteral("tm.protocol.open"), protocolRequest);
  require(protocol.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Could not activate the fixture protocol."));

  const auto sources = service.call(QStringLiteral("tm.history.sources"), base)
      .value("sources").toArray();
  const QString recordingId = manifest.value("recordingId").toString();
  bool sourceFound = false;
  for (const auto& value : sources)
    sourceFound |= value.toObject().value("recordingId").toString() == recordingId;
  require(sourceFound, QStringLiteral("Fixture recording was not listed by Native history sources."));

  const QStringList variableIds = {QStringLiteral("xyz-x"), QStringLiteral("xyz-y"), QStringLiteral("xyz-z")};
  QJsonObject variableRequest = base;
  variableRequest.insert("recordingId", recordingId);
  const auto variableResult = service.call(QStringLiteral("tm.history.variables"), variableRequest);
  require(variableResult.value("status").toString() == QStringLiteral("OK"),
          QStringLiteral("Could not read fixture variable catalog."));
  QSet<QString> catalogIds;
  for (const auto& value : variableResult.value("variables").toArray())
    catalogIds.insert(value.toObject().value("id").toString());
  for (const auto& id : variableIds)
    require(catalogIds.contains(id), QStringLiteral("Fixture variable %1 was not listed.").arg(id));

  QJsonArray results;
  const auto prefixes = manifest.value("prefixes").toArray();
  for (const auto& value : prefixes) {
    const auto prefix = value.toObject();
    const QString responsePath = prefix.value("frames").toInt() == manifest.value("frameCount").toInt()
      ? QDir(outputRoot).filePath(QStringLiteral("xyz-one-million-native-response.json")) : QString{};
    results.append(acceptanceEntry(service, base, recordingId, variableIds, prefix, responsePath));
  }
  QJsonObject output{{"status", "PASS"}, {"manifest", manifestPath},
    {"recordingId", recordingId}, {"results", results}};
  writeJson(QDir(outputRoot).filePath(QStringLiteral("xyz-native-acceptance.json")), output);
  return output;
}

}

int main(int argc, char** argv)
{
  QCoreApplication application(argc, argv);
  if (application.arguments().size() != 2) {
    QTextStream(stderr) << "Usage: history_xyz_acceptance <xyz-fixture.json>" << Qt::endl;
    return 2;
  }
  try {
    const auto result = run(application.arguments().at(1));
    QTextStream(stdout) << QJsonDocument(result).toJson(QJsonDocument::Indented) << Qt::endl;
    return 0;
  } catch (const std::exception& error) {
    QTextStream(stderr) << error.what() << Qt::endl;
    return 1;
  }
}
