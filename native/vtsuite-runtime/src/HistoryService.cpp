#include "HistoryService.h"
#include "plot/PlotDsl.h"

#include "RequestGuard.h"
#include "history/HistoryPlotDataReader.h"
#include "history/HistoryQuery.h"
#include "history/HistoryRecordReader.h"
#include "history/HistoryResult.h"
#include "history/HistoryReplay.h"
#include "history/HistoryStateChangeSearch.h"
#include "history/HistoryIndexedResult.h"
#include "history/HistoryPlotJson.h"
#include "history/HistoryPairedPlotJson.h"
#include "history/HistoryCacheCoordinator.h"
#include "history/simple/SimpleHistory.h"
#include "protocol/ProtocolJsonCodec.h"

#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QMutexLocker>
#include <QTemporaryFile>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <tuple>

namespace vtsuite {
namespace {

using namespace VtmHistory;

[[noreturn]] void fail(const QString& message) {
  throw std::runtime_error(message.toUtf8().constData());
}

void checkpoint(const std::shared_ptr<std::atomic_bool>& cancellation) {
  RequestGuard::checkpoint();
  if (cancellation && cancellation->load(std::memory_order_relaxed))
    fail(QStringLiteral("查询已取消。"));
}

QString stringField(const QJsonObject& value, const char* key, bool required = true) {
  const auto field = value.value(QLatin1String(key));
  if (!field.isString() || (required && field.toString().trimmed().isEmpty()))
    fail(QStringLiteral("历史查询参数 %1 无效。").arg(QLatin1String(key)));
  return field.toString().trimmed();
}

qint64 integerField(const QJsonObject& value, const char* key, qint64 fallback = 0) {
  if (!value.contains(QLatin1String(key))) return fallback;
  const auto field = value.value(QLatin1String(key));
  bool ok = false;
  qint64 result = 0;
  if (field.isString()) result = field.toString().toLongLong(&ok);
  else if (field.isDouble()) {
    const double numeric = field.toDouble();
    if (std::isfinite(numeric) && std::trunc(numeric) == numeric
        && numeric >= static_cast<double>(std::numeric_limits<qint64>::min())
        && numeric < static_cast<double>(std::numeric_limits<qint64>::max())) {
      result = qint64(numeric);
      ok = true;
    }
  }
  if (!ok) fail(QStringLiteral("历史查询参数 %1 必须是十进制整数。").arg(QLatin1String(key)));
  return result;
}

QStringList stringArray(const QJsonValue& value, const QString& name, int maximum) {
  if (!value.isArray()) fail(QStringLiteral("%1 必须是数组。").arg(name));
  QStringList items;
  for (const auto& entry : value.toArray()) {
    if (!entry.isString() || entry.toString().trimmed().isEmpty())
      fail(QStringLiteral("%1 含有空项或无效项。").arg(name));
    const auto item = entry.toString().trimmed();
    if (!items.contains(item)) items.append(item);
  }
  if (items.isEmpty() || items.size() > maximum)
    fail(QStringLiteral("%1 数量无效，最多为 %2 项。").arg(name).arg(maximum));
  return items;
}

QString qualityName(int code) {
  switch (static_cast<DataQuality>(code)) {
    case DataQuality::Valid: return QStringLiteral("VALID");
    case DataQuality::Stale: return QStringLiteral("STALE");
    case DataQuality::ParseError: return QStringLiteral("PARSE_ERROR");
    default: return QStringLiteral("INVALID");
  }
}

QString preciseText(double value) {
  return std::isfinite(value) ? QString::number(value, 'g', 17) : QString{};
}

QStringList splitIds(const QJsonArray& values) {
  QStringList ids;
  for (const auto& value : values) if (value.isString()) ids.append(value.toString());
  ids.removeDuplicates();
  return ids;
}

struct Recording {
  QString id;
  QString databasePath;
  QString protocolSnapshotPath;
  HistoryRecordingMetadata metadata;
  QVector<TelemetryDefinition> definitions;
  QJsonObject protocolMetadata;
  QString protocolFingerprint;
};

QString protocolSnapshotPath(const QString& databasePath) {
  QFileInfo info(databasePath);
  return info.dir().filePath(info.completeBaseName() + QStringLiteral(".protocol.json"));
}

bool loadProtocol(const QString& path, QVector<TelemetryDefinition>* definitions,
                  QJsonObject* metadata, QString* error) {
  if (!QFileInfo::exists(path)) {
    if (error) *error = QStringLiteral("录制缺少同名 .protocol.json 协议快照。%1").arg(QFileInfo(path).fileName());
    return false;
  }
  return ProtocolJsonCodec::loadFromFile(path, definitions, error, metadata);
}

Recording readRecording(const QString& directory, const QString& id, bool requireProtocol) {
  if (id.isEmpty() || id.contains(QLatin1Char('/')) || id.contains(QLatin1Char('\\')))
    fail(QStringLiteral("录制会话 ID 无效。"));
  Recording recording;
  recording.id = id;
  recording.databasePath = QDir(directory).filePath(id + QStringLiteral(".sqlite"));
  if (!QFileInfo::exists(recording.databasePath))
    fail(QStringLiteral("找不到录制 %1.sqlite。").arg(id));

  HistoryRecordReader reader(recording.databasePath);
  recording.metadata = reader.recordingMetadata();
  if (recording.metadata.sessionId != id)
    fail(QStringLiteral("录制文件名与内部 session 不一致。"));

  recording.protocolSnapshotPath = protocolSnapshotPath(recording.databasePath);
  if (QFileInfo::exists(recording.protocolSnapshotPath)) {
    QString error;
    if (!loadProtocol(recording.protocolSnapshotPath, &recording.definitions,
                      &recording.protocolMetadata, &error)) fail(error);
    auto protocol = std::make_shared<HistoryCurrentProtocol>();
    protocol->setCurrent(recording.definitions, recording.protocolMetadata);
    recording.protocolFingerprint = protocol->decodeFingerprint(protocol->generation());
  } else if (requireProtocol) {
    fail(QStringLiteral("录制缺少同名 .protocol.json 协议快照。"));
  }
  return recording;
}

QJsonObject definitionIdentity(const TelemetryDefinition& definition, const QString& recordingId) {
  QString referenceSourceId;
  QString packetId;
  if (!definition.packetBindings.isEmpty()) {
    referenceSourceId = definition.packetBindings.first().sourceId;
    packetId = definition.packetBindings.first().packetId;
  }
  if (referenceSourceId.isEmpty() && !definition.sourceIds.isEmpty())
    referenceSourceId = definition.sourceIds.first();
  const QString telemetryId = definition.originalId.isEmpty() ? definition.id : definition.originalId;
  return {{"id", definition.id}, {"telemetryId", telemetryId}, {"recordingId", recordingId},
          {"sourceId", recordingId}, {"referenceSourceId", referenceSourceId},
          {"packetId", packetId}, {"name", definition.name}, {"unit", definition.unit},
          {"group", definition.subsystem}, {"type", int(definition.dataType)},
          {"bitWidth", definition.bitWidth}, {"isState", definition.semanticType != TelemetrySemanticType::Numeric}};
}

QJsonObject definitionsFor(const QVector<TelemetryDefinition>& definitions, const QString& recordingId) {
  QJsonObject columns;
  for (const auto& definition : definitions) columns.insert(definition.id, definitionIdentity(definition, recordingId));
  return columns;
}

QJsonArray listRecordings(const QString& directory, const HistoryCallContext& context,
                          const std::shared_ptr<std::atomic_bool>& cancellation) {
  const QFileInfo root(directory);
  if (!root.isAbsolute() || !root.isDir()) fail(QStringLiteral("所选录制目录不可用。"));
  QString currentFingerprint;
  if (context.currentProtocol && context.currentProtocol->isLoaded())
    currentFingerprint = context.currentProtocol->decodeFingerprint(context.protocolGeneration);
  QJsonArray sources;
  const auto files = QDir(directory).entryInfoList({QStringLiteral("*.sqlite")}, QDir::Files, QDir::Name);
  for (const auto& file : files) {
    checkpoint(cancellation);
    const QString id = file.completeBaseName();
    auto recording = readRecording(directory, id, false);
    if (recording.definitions.isEmpty() && currentFingerprint.isEmpty()) continue;
    if (recording.protocolFingerprint.isEmpty()) recording.protocolFingerprint = currentFingerprint;
    const qint64 toExclusiveNs = recording.metadata.maxReceiveNs == std::numeric_limits<qint64>::max()
      ? recording.metadata.maxReceiveNs : recording.metadata.maxReceiveNs + 1;
    sources.append(QJsonObject{
      {"id", recording.id}, {"recordingId", recording.id}, {"sessionId", recording.id},
      {"displayName", file.fileName()}, {"name", file.fileName()}, {"sourceType", "sqlite"},
      {"databasePath", recording.databasePath}, {"protocolSnapshotPath", recording.protocolSnapshotPath},
      {"protocolHash", recording.protocolFingerprint},
      {"recordingState", recording.metadata.state},
      {"fromNs", QString::number(recording.metadata.minReceiveNs)},
      {"minReceiveNs", QString::number(recording.metadata.minReceiveNs)},
      {"toExclusiveNs", QString::number(toExclusiveNs)},
      {"maxReceiveNs", QString::number(recording.metadata.maxReceiveNs)},
      {"startedNs", QString::number(recording.metadata.minReceiveNs)},
      {"recordingStartedNs", QString::number(recording.metadata.startedNs)},
      {"endedNs", QString::number(recording.metadata.maxReceiveNs)},
      {"upperSequence", QString::number(recording.metadata.upperSequence)},
    });
  }
  return sources;
}

std::shared_ptr<HistoryCurrentProtocol> protocolFor(
    const HistoryCallContext& context, const QString& directory, const QStringList& recordingIds,
    quint64* generation, QVector<TelemetryDefinition>* definitions, QJsonObject* metadata,
    const std::shared_ptr<std::atomic_bool>& cancellation) {
  if (context.currentProtocol && context.currentProtocol->isLoaded()) {
    *generation = context.protocolGeneration ? context.protocolGeneration : context.currentProtocol->generation();
    context.currentProtocol->configure(*generation, [&](const auto& values, const auto& protocolMetadata) {
      *definitions = values;
      *metadata = protocolMetadata;
    });
    return context.currentProtocol;
  }
  if (recordingIds.isEmpty()) fail(QStringLiteral("查询需要至少一个录制来源。"));
  auto recording = readRecording(directory, recordingIds.first(), true);
  for (qsizetype index = 1; index < recordingIds.size(); ++index) {
    checkpoint(cancellation);
    const auto candidate = readRecording(directory, recordingIds[index], true);
    if (candidate.protocolFingerprint != recording.protocolFingerprint)
      fail(QStringLiteral("所选录制使用不同的协议快照，请分别查询或先选择匹配的当前协议。"));
  }
  auto protocol = std::make_shared<HistoryCurrentProtocol>();
  protocol->setCurrent(recording.definitions, recording.protocolMetadata);
  *generation = protocol->generation();
  *definitions = recording.definitions;
  *metadata = recording.protocolMetadata;
  return protocol;
}

QJsonArray frozenBounds(const QString& directory, const QStringList& ids,
                        qint64 fromNs, qint64 toNs,
                        const std::shared_ptr<std::atomic_bool>& cancellation) {
  QJsonArray result;
  for (const auto& id : ids) {
    checkpoint(cancellation);
    const auto recording = readRecording(directory, id, false);
    const auto& metadata = recording.metadata;
    if (metadata.upperSequence <= 0 || metadata.maxReceiveNs < fromNs || metadata.minReceiveNs > toNs) continue;
    result.append(QJsonObject{
      {"file", recording.databasePath}, {"record_file", recording.databasePath},
      {"session", recording.id}, {"upper_sequence", QString::number(metadata.upperSequence)},
      {"min_receive_ns", QString::number(metadata.minReceiveNs)},
      {"max_receive_ns", QString::number(metadata.maxReceiveNs)},
    });
  }
  return result;
}

QJsonArray publicColumns(const QStringList& ids, const QJsonObject& definitions) {
  QJsonArray result;
  for (const auto& id : ids) {
    const auto column = definitions.value(id).toObject();
    if (column.isEmpty()) fail(QStringLiteral("当前协议缺少遥测 %1。").arg(id));
    result.append(column);
  }
  return result;
}

QJsonObject normalizeCell(const QJsonObject& input, const QJsonObject& frame) {
  QJsonObject cell;
  cell["raw"] = input.value("raw_value");
  cell["engineering"] = input.value("engineering_value");
  cell["display"] = input.value("display_value").isUndefined()
    ? input.value("enum_text").toString().isEmpty() ? input.value("engineering_value") : input.value("enum_text")
    : input.value("display_value");
  cell["rawHex"] = input.value("raw_hex");
  cell["quality"] = qualityName(input.value("quality").toInt());
  cell["quality_text"] = cell.value("quality");
  cell["session"] = input.value("session").isUndefined() ? frame.value("session") : input.value("session");
  cell["sessionId"] = cell.value("session");
  cell["recordingId"] = cell.value("session");
  cell["sequence"] = input.value("sequence").isUndefined() ? frame.value("sequence") : input.value("sequence");
  cell["logicalFrame"] = input.value("logical_frame").isUndefined() ? frame.value("logical_frame") : input.value("logical_frame");
  cell["ordinal"] = input.value("observation_ordinal");
  cell["source"] = input.value("source").isUndefined() ? frame.value("source") : input.value("source");
  cell["channel"] = input.value("channel").isUndefined() ? frame.value("channel") : input.value("channel");
  return cell;
}

QJsonObject publicRow(const QJsonObject& input) {
  const auto frame = input.value("frame_context").toObject();
  const auto samples = input.value("cells").toObject();
  QJsonObject values;
  for (auto it = samples.begin(); it != samples.end(); ++it)
    values.insert(it.key(), normalizeCell(it.value().toObject(), frame));
  return {{"rowId", input.value("row_id")}, {"timeNs", input.value("time_ns")},
          {"source", frame.value("source")}, {"channel", frame.value("channel")},
          {"session", frame.value("session")}, {"sessionId", frame.value("session")},
          {"recordingId", frame.value("session")}, {"sequence", frame.value("sequence")},
          {"frame", frame.value("logical_frame")}, {"frameId", input.value("frame_id")},
          {"values", values}};
}

QString cursorToken(const HistoryIndexedResult::ViewportFrameCursor& cursor) {
  QJsonObject value{{"timeNs", QString::number(cursor.timeNs)}, {"recordFile", cursor.recordFile},
    {"session", cursor.session}, {"sequence", QString::number(cursor.sequence)},
    {"logicalFrame", cursor.logicalFrame}, {"source", cursor.source}, {"channel", cursor.channel},
    {"clockDomain", cursor.clockDomain}, {"segment", QString::number(cursor.segment)}};
  return QStringLiteral("v:") + QString::fromLatin1(
    QJsonDocument(value).toJson(QJsonDocument::Compact).toBase64(QByteArray::Base64UrlEncoding | QByteArray::OmitTrailingEquals));
}

HistoryIndexedResult::ViewportFrameCursor parseCursor(const QString& token) {
  HistoryIndexedResult::ViewportFrameCursor cursor;
  if (!token.startsWith(QStringLiteral("v:"))) return cursor;
  const auto bytes = QByteArray::fromBase64(token.mid(2).toLatin1(), QByteArray::Base64UrlEncoding);
  const auto value = QJsonDocument::fromJson(bytes).object();
  if (value.isEmpty()) fail(QStringLiteral("历史分页游标无效。"));
  cursor.timeNs = value.value("timeNs").toString().toLongLong();
  cursor.recordFile = value.value("recordFile").toString();
  cursor.session = value.value("session").toString();
  cursor.sequence = value.value("sequence").toString().toLongLong();
  cursor.logicalFrame = value.value("logicalFrame").toInt();
  cursor.source = value.value("source").toString();
  cursor.channel = value.value("channel").toString();
  cursor.clockDomain = value.value("clockDomain").toString();
  cursor.segment = value.value("segment").toString().toLongLong();
  cursor.valid = true;
  return cursor;
}

QJsonObject viewportRow(const HistoryIndexedResult::ViewportFrame& frame,
                        const QJsonObject& manifest) {
  QJsonObject values;
  for (const auto& sample : frame.samples) {
    const auto raw = HistoryIndexedResult::resultSample(sample, manifest);
    values.insert(sample.telemetryId, normalizeCell(raw, raw));
  }
  const auto& cursor = frame.cursor;
  const QString rowId = cursor.recordFile + QLatin1Char('|') + cursor.session + QLatin1Char('|')
    + QString::number(cursor.sequence) + QLatin1Char('|') + QString::number(cursor.logicalFrame);
  return {{"rowId", rowId}, {"timeNs", QString::number(cursor.timeNs)}, {"source", cursor.source},
    {"channel", cursor.channel}, {"session", cursor.session},
    {"sessionId", cursor.session}, {"recordingId", cursor.session},
    {"sequence", QString::number(cursor.sequence)}, {"frame", cursor.logicalFrame},
    {"values", values}};
}

}  // namespace

void HistoryService::clearScope(const QString& modelId) {
  QMutexLocker lock(&mutex_);
  for (auto it = queries_.begin(); it != queries_.end();) {
    if (it->modelId == modelId) it = queries_.erase(it);
    else ++it;
  }
  replayService_.clearScope(modelId);
}

QJsonObject HistoryService::plot(const QueryHandle& query, const QJsonObject& parameters,
                                 const QString& queryId,
                                 const std::shared_ptr<std::atomic_bool>& cancellation) {
  auto token = cancellation ? cancellation : std::make_shared<std::atomic_bool>(false);
  const QStringList requestedIds = parameters.contains("variableIds")
    ? stringArray(parameters.value("variableIds"), QStringLiteral("绘图变量"), 100)
    : query.variableIds;
  const qint64 fromNs = integerField(parameters, "fromNs", query.fromNs);
  const qint64 toExclusiveNs = integerField(parameters, "toNs", query.toExclusiveNs);
  if (fromNs >= toExclusiveNs) fail(QStringLiteral("绘图时间范围无效。"));
  if (fromNs < query.fromNs || toExclusiveNs > query.toExclusiveNs)
    fail(QStringLiteral("绘图时间范围超出已冻结的历史查询。"));
  const qint64 toNs = toExclusiveNs - 1;
  const int pixelWidth = qBound(120, int(integerField(parameters, "pixelWidth", 1200)), 10000);
  const QString plotType = parameters.value("plotType").toString(QStringLiteral("time"));
  if (plotType == QStringLiteral("xy") || plotType == QStringLiteral("xyz")) {
    const auto pairedRequest = historyPairedPlotRequest(parameters, query.variableIds, requestedIds,
      fromNs, toExclusiveNs, query.fromNs, query.toExclusiveNs, pixelWidth,
      query.request.protocolGeneration);
    const auto handle = HistoryPlotDataReader::open(query.descriptorPath, {},
      query.request.protocolGeneration, false, query.request.root);
    query.request.currentProtocol->ensureCurrent(query.request.protocolGeneration);
    auto result = historyPairedPlotJson(handle, query.columns, pairedRequest, *token);
    query.request.currentProtocol->ensureCurrent(query.request.protocolGeneration);
    result.insert("queryId", queryId);
    return result;
  }

  if (plotType != QStringLiteral("time") && plotType != QStringLiteral("step"))
    fail(QStringLiteral("未知历史绘图类型。"));
  const QStringList& ids = requestedIds;
  for (const auto& id : ids) if (!query.variableIds.contains(id))
    fail(QStringLiteral("绘图变量不属于当前历史查询。"));

  const bool compactViewport = parameters.value("representation").toString() == QStringLiteral("viewport");
  if (compactViewport && plotType == QStringLiteral("time")) {
    if (auto isolated = tryIsolatedHistoryViewport(query.manifest, query.columns, ids,
        fromNs, toExclusiveNs, pixelWidth, *token)) {
      isolated->insert("queryId", queryId);
      return *isolated;
    }
  }

  const auto handle = HistoryPlotDataReader::open(query.descriptorPath, {},
    query.request.protocolGeneration, false, query.request.root);
  HistoryPlotWindowRequest window;
  window.ids = ids;
  window.fromNs = fromNs;
  window.toNs = toNs;
  window.pixelWidth = pixelWidth;
  window.requestGeneration = query.request.protocolGeneration;
  window.valueMode = parameters.value("valueMode").toString(QStringLiteral("decoded"));
  window.preserveContinuity = parameters.value("preserveContinuity").toBool(true);
  window.preserveTransitions = parameters.value("preserveTransitions").toBool(false);
  if (plotType == QStringLiteral("step")) window.plotType = VtmPlot::Type::State;
  const auto data = HistoryPlotDataReader::readWindow(handle, window, *token);
  checkpoint(token);
  auto result = historyPlotJson(*data, query.columns, ids, fromNs, toExclusiveNs, pixelWidth, compactViewport);
  result.insert("queryId", queryId);
  return result;
}

QJsonObject HistoryService::call(const QString& method, const QJsonObject& parameters,
                                 const std::shared_ptr<std::atomic_bool>& cancellation,
                                 const HistoryCallContext& context) {
  auto token = cancellation ? cancellation : std::make_shared<std::atomic_bool>(false);
  checkpoint(token);
  const QString modelId = stringField(parameters, "modelId");
  if (context.modelId != modelId)
    fail(QStringLiteral("历史查询请求不属于当前型号工作区。"));

  try {
    QVector<QPair<QString, QString>> expiredQueries;
    {
      const qint64 now = QDateTime::currentMSecsSinceEpoch();
      QMutexLocker lock(&mutex_);
      for (auto it = queries_.begin(); it != queries_.end();) {
        if (now - it->openedAtMs > 30 * 60 * 1000) {
          expiredQueries.append({it.key(), it->modelId});
          it = queries_.erase(it);
        }
        else ++it;
      }
    }
    for (const auto& expired : expiredQueries)
      replayService_.closeForQuery(expired.first, expired.second);
    checkpoint(token);
    const QString directory = stringField(parameters, "directory");
    if (!QFileInfo(directory).isAbsolute() || !QFileInfo(directory).isDir())
      fail(QStringLiteral("所选录制目录不可用。"));

    if (method == QStringLiteral("tm.history.sources")) {
      const int offset = qMax(0, int(integerField(parameters, "offset", 0)));
      const int limit = qBound(1, int(integerField(parameters, "limit", 500)), 500);
      const auto all = listRecordings(directory, context, token);
      QJsonArray items;
      for (int index = offset; index < all.size() && items.size() < limit; ++index) items.append(all[index]);
      const bool more = offset + items.size() < all.size();
      return {{"status", "OK"}, {"directory", directory}, {"sources", items}, {"items", items},
        {"offset", offset}, {"limit", limit}, {"total", all.size()},
        {"nextOffset", more ? QJsonValue(offset + items.size()) : QJsonValue(QJsonValue::Null)}};
    }

    if (method == QStringLiteral("tm.history.variables")) {
      const QString recordingId = stringField(parameters, "recordingId");
      const auto recording = readRecording(directory, recordingId, false);
      QVector<TelemetryDefinition> definitions = recording.definitions;
      if (definitions.isEmpty() && context.currentProtocol && context.currentProtocol->isLoaded()) {
        context.currentProtocol->configure(context.protocolGeneration, [&](const auto& values, const auto&) {
          definitions = values;
        });
      }
      if (definitions.isEmpty()) fail(QStringLiteral("录制没有协议快照，请先选择已加载的遥测协议。"));
      const auto all = definitionsFor(definitions, recording.id);
      QJsonArray variables;
      const auto ids = all.keys();
      const int offset = qMax(0, int(integerField(parameters, "offset", 0)));
      const int limit = qBound(1, int(integerField(parameters, "limit", 500)), 500);
      for (int index = offset; index < ids.size() && variables.size() < limit; ++index) {
        checkpoint(token);
        variables.append(all.value(ids[index]));
      }
      const bool more = offset + variables.size() < ids.size();
      return {{"status", "OK"}, {"recordingId", recording.id}, {"sourceId", recording.id},
        {"variables", variables}, {"items", variables}, {"offset", offset}, {"limit", limit},
        {"total", ids.size()}, {"nextOffset", more ? QJsonValue(offset + variables.size()) : QJsonValue(QJsonValue::Null)}};
    }

    if (method == QStringLiteral("tm.history.open")) {
      const QStringList sourceIds = stringArray(parameters.value("sourceIds"), QStringLiteral("录制来源"), 100);
      const QStringList ids = stringArray(parameters.value("variableIds"), QStringLiteral("历史变量"), 100);
      const qint64 fromNs = integerField(parameters, "fromNs");
      const qint64 toExclusiveNs = integerField(parameters, "toNs");
      if (fromNs >= toExclusiveNs || toExclusiveNs == std::numeric_limits<qint64>::min())
        fail(QStringLiteral("开始时间必须早于结束时间。"));
      const qint64 toNs = toExclusiveNs - 1;

      quint64 generation = 0;
      QVector<TelemetryDefinition> definitions;
      QJsonObject protocolMetadata;
      auto protocol = protocolFor(context, directory, sourceIds, &generation,
        &definitions, &protocolMetadata, token);
      QHash<QString, TelemetryDefinition> definitionsById;
      for (const auto& definition : definitions) definitionsById.insert(definition.id, definition);
      for (const auto& id : ids) if (!definitionsById.contains(id))
        fail(QStringLiteral("当前协议缺少遥测 %1。").arg(id));

      HistoryQueryRequest request;
      if (context.cacheDirectory.isEmpty()) fail(QStringLiteral("历史查询缓存目录不可用。"));
      const QString queryCacheRoot = QDir(context.cacheDirectory).filePath(QStringLiteral("history"));
      request.root = queryCacheRoot;
      request.observationRoot = queryCacheRoot;
      request.currentProtocol = protocol;
      request.protocolGeneration = generation;
      request.ids = ids;
      request.fromNs = fromNs;
      request.toNs = toNs;
      request.timeBasis = QStringLiteral("receive");
      request.samplesOnly = true;
      request.plotPixelWidth = qBound(120, int(integerField(parameters, "pixelWidth", 1200)), 10000);
      request.useFixedBounds = true;
      request.fixedBounds = frozenBounds(directory, sourceIds, fromNs, toNs, token);
      if (parameters.contains("maxSamples")) request.maxSamples = qMax<qint64>(1, integerField(parameters, "maxSamples"));

      const QString queryId = QUuid::createUuid().toString(QUuid::WithoutBraces);
      const QString resultDirectory = QDir(queryCacheRoot).filePath(QStringLiteral(".history-index/results"));
      if (!QDir().mkpath(resultDirectory)) fail(QStringLiteral("无法创建历史查询索引目录。"));
      const QString descriptor = QDir(resultDirectory).filePath(queryId + QStringLiteral(".sqlite"));
      const auto metadata = HistoryQuery::run(request, descriptor, *token, {}, {}, {}, nullptr, {}, {});
      checkpoint(token);

      QueryHandle handle;
      handle.id = queryId;
      handle.modelId = modelId;
      handle.recordingDirectory = directory;
      handle.descriptorPath = descriptor;
      handle.variableIds = ids;
      handle.fromNs = fromNs;
      handle.toNs = toNs;
      handle.toExclusiveNs = toExclusiveNs;
      handle.hasSamples = metadata.value("samples").toString().toLongLong() > 0;
      handle.sourceIds = QJsonArray::fromStringList(sourceIds);
      handle.frozenBounds = request.fixedBounds;
      handle.columns = definitionsFor(definitions, sourceIds.first());
      handle.manifest = VtmHistory::SimpleHistory::manifest(descriptor);
      handle.request = request;
      const auto cacheLease = std::make_shared<HistoryCacheCoordinator::Lease>(
        HistoryCacheCoordinator::acquireResult(descriptor));
      handle.cacheOwner = std::shared_ptr<void>(new QString(descriptor), [descriptor, cacheLease](void* value) {
        delete static_cast<QString*>(value);
        cacheLease->reset();
        QString error;
        HistoryCacheCoordinator::retire(descriptor, &error);
      });
      handle.openedAtMs = QDateTime::currentMSecsSinceEpoch();

      QJsonArray columns;
      for (const auto& id : ids) columns.append(handle.columns.value(id));
      QMutexLocker lock(&mutex_);
      queries_.insert(queryId, handle);
      return {{"status", "OK"}, {"queryId", queryId}, {"sourceIds", handle.sourceIds},
        {"columns", columns}, {"fromNs", QString::number(fromNs)},
        {"toNs", QString::number(toExclusiveNs)}, {"totalRows", QJsonValue(QJsonValue::Null)},
        {"hasMore", handle.hasSamples}, {"sampling", "raw"},
        {"state", metadata.value("state")}, {"warnings", metadata.value("warnings")}};
    }

    const QString queryId = stringField(parameters, "queryId");
    QueryHandle query;
    {
      QMutexLocker lock(&mutex_);
      auto it = queries_.find(queryId);
      if (it == queries_.end()) fail(QStringLiteral("历史查询已关闭或已过期，请重新查询。"));
      if (it->modelId != modelId) fail(QStringLiteral("历史查询不属于当前型号工作区。"));
      query = *it;
      it->openedAtMs = QDateTime::currentMSecsSinceEpoch();
    }
    if (directory != query.recordingDirectory)
      fail(QStringLiteral("历史查询来源目录已改变，请重新查询。"));
    checkpoint(token);

    if (method == QStringLiteral("tm.history.close")) {
      replayService_.closeForQuery(queryId, modelId);
      QMutexLocker lock(&mutex_);
      queries_.remove(queryId);
      return {{"status", "OK"}, {"closed", true}, {"queryId", queryId}};
    }

    if (method == QStringLiteral("tm.history.plotScript")) {
      VtmPlot::PlotSpec spec;
      if (parameters.contains("script")) {
        VtmPlot::DslEnvironment environment;
        QHash<QString, int> aliasCounts;
        for (const QString& id : query.variableIds) {
          environment.telemetryIds.insert(id);
          const auto column = query.columns.value(id).toObject();
          const auto alias = column.value("telemetryId").toString();
          if (!alias.isEmpty()) ++aliasCounts[alias];
          const auto group = column.value("group").toString();
          if (!group.isEmpty()) environment.groups[group].append(id);
        }
        for (auto alias = aliasCounts.cbegin(); alias != aliasCounts.cend(); ++alias)
          if (alias.value() == 1) environment.telemetryIds.insert(alias.key());
        const auto compiled = VtmPlot::compileDsl(parameters.value("script").toString(), environment);
        if (compiled.error) return {{"status", "SCRIPT_INVALID"}, {"line", compiled.error->line},
          {"column", compiled.error->column}, {"message", compiled.error->message()}};
        if (!compiled.spec) fail(QStringLiteral("绘图脚本未生成图形。"));
        spec = *compiled.spec;
      } else {
        QString error;
        if (!VtmPlot::fromJson(parameters.value("compiledSpec").toObject(), &spec, &error)) fail(error);
      }
      return {{"status","OK"}, {"compiledSpec", VtmPlot::toJson(spec)}, {"script", VtmPlot::equivalentDsl(spec)}};
    }

    if (method == QStringLiteral("tm.history.replay.open")) {
      return replayService_.open(queryId, modelId, query.request, query.manifest,
        query.columns, query.request.root, *token, query.manifest.value("gaps").toArray());
    }

    if (method == QStringLiteral("tm.history.replay.seek")) {
      return replayService_.seek(stringField(parameters, "replayId"), modelId, queryId,
        integerField(parameters, "targetNs"), parameters.value("timelineId").toString(QStringLiteral("接收时间")),
        parameters.value("mode").toString(QStringLiteral("jump")), *token);
    }

    if (method == QStringLiteral("tm.history.replay.close")) {
      return replayService_.close(stringField(parameters, "replayId"), modelId);
    }

    if (method == QStringLiteral("tm.history.sample")) {
      const QString variableId = stringField(parameters, "variableId");
      if (!query.variableIds.contains(variableId)) fail(QStringLiteral("变量不属于当前历史查询。"));
      QJsonObject sample;
      if (parameters.value("sampleIdentity").isObject()) {
        const auto identity = parameters.value("sampleIdentity").toObject();
        const QString session = identity.value("sessionId").toString(identity.value("recordingId").toString());
        const qint64 timeNs = integerField(identity, "timeNs");
        if (timeNs < query.fromNs || timeNs > query.toNs)
          fail(QStringLiteral("样本不属于当前冻结查询的时间范围。"));
        const qint64 sequence = integerField(identity, "sequence");
        const int logicalFrame = int(integerField(identity, "logicalFrame"));
        const int ordinal = int(integerField(identity, "observationOrdinal"));
        const QString expectedSource = identity.value("source").toString();
        const QString expectedChannel = identity.value("channel").toString();
        const QString expectedClock = identity.value("clockDomain").toString();
        const qint64 expectedSegment = integerField(identity, "segment", 0);
        bool found = false;
        VtmHistory::SimpleHistory::visit(query.manifest, {variableId}, *token,
          [&](const Observation& observation, const Variable& variable, const Domain& domain, const QJsonObject& source) {
            checkpoint(token);
            if (observation.timeNs != timeNs || observation.sequence != sequence
                || observation.logical != logicalFrame || observation.ordinal != ordinal
                || source.value("session").toString() != session
                || domain.source != expectedSource || domain.channel != expectedChannel
                || domain.clock != expectedClock || qint64(domain.segment) != expectedSegment) return true;
            sample = VtmHistory::SimpleHistory::sampleJson(observation, variable, domain, source);
            sample.insert("sampleIdentity", identity);
            found = true;
            return false;
          }, timeNs, timeNs);
        if (!found) return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId}, {"sample", QJsonValue(QJsonValue::Null)}};
      } else {
        const qint64 targetNs = integerField(parameters, "targetNs");
        if (targetNs < query.fromNs || targetNs > query.toNs)
          fail(QStringLiteral("目标时间超出当前冻结查询范围。"));
        const auto handle = HistoryPlotDataReader::open(query.descriptorPath, {},
          query.request.protocolGeneration, false, query.request.root);
        const auto nearby = HistoryPlotDataReader::readNearestWindow(handle, {variableId}, targetNs,
          query.request.protocolGeneration, {}, *token);
        const auto samples = nearby->samples.value(variableId);
        if (!samples.isEmpty()) {
          const auto closest = std::min_element(samples.cbegin(), samples.cend(), [targetNs](const auto& left, const auto& right) {
            const auto leftDistance = std::abs(static_cast<long double>(left.receiveTimestampNs) - targetNs);
            const auto rightDistance = std::abs(static_cast<long double>(right.receiveTimestampNs) - targetNs);
            return leftDistance < rightDistance;
          });
          sample = historyPlotPoint(*closest, variableId);
          sample.insert("sampleIdentity", sample.value("sample_identity"));
        }
      }
      return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId},
        {"targetNs", parameters.value("targetNs")}, {"sample", sample}};
    }

    if (method == QStringLiteral("tm.history.change")) {
      const QString variableId = stringField(parameters, "variableId");
      if (!query.variableIds.contains(variableId)) fail(QStringLiteral("变化定位变量不属于当前历史查询。"));
      const QString direction = parameters.value("direction").toString(QStringLiteral("next"));
      if (direction != QStringLiteral("next") && direction != QStringLiteral("previous"))
        fail(QStringLiteral("变化定位方向无效。"));
      const auto handle = HistoryPlotDataReader::open(query.descriptorPath, {},
        query.request.protocolGeneration, false, query.request.root);
      HistoryStateChangeSearch::Request request;
      request.handle = handle;
      request.seriesId = variableId;
      request.telemetryId = variableId;
      request.valueMode = parameters.value("valueMode").toString(QStringLiteral("decoded")) == QStringLiteral("raw")
        ? HistoryStateChangeSearch::ValueMode::Raw : HistoryStateChangeSearch::ValueMode::Decoded;
      request.direction = direction == QStringLiteral("next")
        ? HistoryStateChangeSearch::Direction::Next : HistoryStateChangeSearch::Direction::Previous;
      request.fromNs = query.fromNs;
      request.toNs = query.toNs;
      request.generation = query.request.protocolGeneration;
      request.cancel = token.get();
      if (parameters.contains("threshold")) {
        bool ok = false;
        const double threshold = parameters.value("threshold").toString().toDouble(&ok);
        if (!ok || !std::isfinite(threshold) || threshold < 0) fail(QStringLiteral("变化阈值无效。"));
        request.threshold = threshold;
      }
      if (parameters.value("anchorSample").isObject()) {
        const auto anchor = parameters.value("anchorSample").toObject();
        request.cursor.valid = true;
        request.cursor.timeNs = integerField(parameters, "anchorNs");
        request.cursor.sequence = integerField(anchor, "sequence");
        request.cursor.logicalFrame = int(integerField(anchor, "logical_frame"));
        if (anchor.contains("observation_ordinal")) request.cursor.observationOrdinal = int(integerField(anchor, "observation_ordinal"));
        else if (anchor.contains("ordinal")) request.cursor.observationOrdinal = int(integerField(anchor, "ordinal"));
        request.cursor.session = anchor.value("session").toString();
        request.cursor.recordFile = anchor.value("record_file").toString();
        request.cursor.source = anchor.value("source").toString();
        request.cursor.channel = anchor.value("channel").toString();
        request.cursor.clockDomain = anchor.value("clock_domain").toString();
        request.cursor.timeSegment = anchor.value("time_segment").toString();
        request.cursor.segment = request.cursor.timeSegment.section(QLatin1Char(':'), -1).toULongLong();
        request.cursorIsStateChange = true;
      } else {
        request.anchorNs = integerField(parameters, "anchorNs", query.fromNs);
      }
      if (request.anchorNs && (*request.anchorNs < query.fromNs || *request.anchorNs > query.toExclusiveNs))
        fail(QStringLiteral("变化定位时间超出已冻结的历史查询。"));
      const auto found = HistoryStateChangeSearch::advance(request);
      if (found.status != HistoryStateChangeSearch::Status::Found)
        return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId}, {"change", QJsonValue(QJsonValue::Null)}};
      QJsonObject after{{"time_ns", QString::number(found.cursor.timeNs)},
        {"sequence", QString::number(found.cursor.sequence)},
        {"logical_frame", found.cursor.logicalFrame},
        {"session", found.cursor.session}, {"record_file", found.cursor.recordFile},
        {"source", found.cursor.source}, {"channel", found.cursor.channel},
        {"clock_domain", found.cursor.clockDomain}, {"time_segment", found.cursor.timeSegment},
        {"old_value", found.oldValueText}, {"new_value", found.newValueText}};
      if (found.cursor.observationOrdinal) after.insert("observation_ordinal", *found.cursor.observationOrdinal);
      if (found.plotValue) after.insert("plot_value", preciseText(*found.plotValue));
      QJsonObject before{{"time_ns", QString::number(integerField(parameters, "anchorNs", query.fromNs))},
        {"engineering_value", found.oldValueText}};
      return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId},
        {"change", QJsonObject{{"before", before}, {"after", after}}}};
    }

    if (method == QStringLiteral("tm.history.plot")) return plot(query, parameters, queryId, token);

    if (method == QStringLiteral("tm.history.page")) {
      const int limit = qBound(1, int(integerField(parameters, "limit", 100)), 1000);
      const QString sampling = parameters.value("sampling").toString(QStringLiteral("raw"));
      if (sampling != QStringLiteral("raw") && sampling != QStringLiteral("second"))
        fail(QStringLiteral("历史采样模式只支持原始采样或每秒末次。"));
      const QString afterCursor = parameters.value("afterCursor").toString();
      const bool explicitWindow = parameters.contains("fromNs") || parameters.contains("toNs");
      const bool windowPage = parameters.contains("fromNs") || parameters.contains("toNs")
        || afterCursor.startsWith(QStringLiteral("v:"));
      QJsonArray rows;
      bool hasMore = false;
      QString nextCursor;
      if (windowPage && sampling != QStringLiteral("raw"))
        fail(QStringLiteral("当前视窗数据只支持原始采样。"));
      qint64 totalRows = query.totalRows;
      bool totalRowsKnown = query.totalRowsKnown;
      if (!explicitWindow && (!totalRowsKnown || sampling != query.sampling)) {
        totalRows = VtmHistory::SimpleHistory::setSampling(query.descriptorPath, sampling, *token);
        totalRowsKnown = true;
        QMutexLocker lock(&mutex_);
        if (queries_.contains(queryId)) {
          queries_[queryId].sampling = sampling;
          queries_[queryId].totalRows = totalRows;
          queries_[queryId].totalRowsKnown = true;
        }
      }
      QJsonValue totalRowsValue = explicitWindow || !totalRowsKnown
        ? QJsonValue(QJsonValue::Null) : QJsonValue(QString::number(totalRows));
      if (sampling == QStringLiteral("raw")) {
        const qint64 fromNs = integerField(parameters, "fromNs", query.fromNs);
        const qint64 toExclusiveNs = integerField(parameters, "toNs", query.toExclusiveNs);
        if (fromNs >= toExclusiveNs) fail(QStringLiteral("历史分页时间范围无效。"));
        if (fromNs < query.fromNs || toExclusiveNs > query.toExclusiveNs)
          fail(QStringLiteral("分页范围超出已冻结的历史查询。"));
        const auto after = parseCursor(afterCursor);
        QStringList ids = parameters.contains("variableIds")
          ? stringArray(parameters.value("variableIds"), QStringLiteral("视窗变量"), 100)
          : query.variableIds;
        for (const auto& id : ids) if (!query.variableIds.contains(id))
          fail(QStringLiteral("视窗变量不属于当前历史查询。"));
        const auto page = VtmHistory::SimpleHistory::viewportPage(query.manifest, {}, ids,
          fromNs, toExclusiveNs - 1, after, limit, *token);
        for (const auto& frame : page.frames) rows.append(viewportRow(frame, query.manifest));
        hasMore = page.hasMore;
        if (hasMore) nextCursor = cursorToken(page.nextCursor);
      } else {
        bool afterOk = false;
        const qint64 after = afterCursor.isEmpty() ? 0 : afterCursor.toLongLong(&afterOk);
        if (!afterCursor.isEmpty() && !afterOk) fail(QStringLiteral("历史分页游标无效。"));
        rows = HistoryResult::page(query.descriptorPath, after, limit);
        if (!rows.isEmpty()) nextCursor = rows.last().toObject().value("row_id").toString();
        hasMore = !rows.isEmpty() && nextCursor.toLongLong() < totalRows;
        for (qsizetype index = 0; index < rows.size(); ++index) rows[index] = publicRow(rows[index].toObject());
      }
      return {{"status", "OK"}, {"queryId", queryId}, {"rows", rows}, {"hasMore", hasMore},
        {"nextCursor", nextCursor.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(nextCursor)},
        {"totalRows", totalRowsValue}, {"columns", publicColumns(query.variableIds, query.columns)}};
    }

    if (method == QStringLiteral("tm.history.packet")) {
      const QString session = parameters.contains("sessionId")
        ? stringField(parameters, "sessionId") : stringField(parameters, "recordingId");
      const qint64 sequence = integerField(parameters, "sequence");
      QString recordFile;
      qint64 upperSequence = 0;
      for (const auto& value : query.frozenBounds) {
        const auto bound = value.toObject();
        if (bound.value("session").toString() == session) {
          recordFile = bound.value("record_file").toString();
          upperSequence = bound.value("upper_sequence").toString().toLongLong();
          break;
        }
      }
      if (recordFile.isEmpty()) fail(QStringLiteral("原始报文不属于当前冻结查询。"));
      if (sequence <= 0 || sequence > upperSequence)
        fail(QStringLiteral("原始报文超出冻结录制上界。"));
      auto packet = HistoryQuery::rawPacket(query.recordingDirectory, session, sequence, recordFile);
      const qint64 receiveNs = packet.value("receive_ns").toString().toLongLong();
      if (receiveNs < query.fromNs || receiveNs > query.toNs)
        fail(QStringLiteral("原始报文不属于当前冻结时间范围。"));
      packet.insert("recordingId", session);
      packet.insert("sessionId", session);
      return {{"status", "OK"}, {"queryId", queryId},
        {"packet", packet}};
    }

    fail(QStringLiteral("未知历史查询 Native 方法。"));
  } catch (const std::exception& error) {
    checkpoint(token);
    throw std::runtime_error(error.what());
  }
}

}  // namespace vtsuite
