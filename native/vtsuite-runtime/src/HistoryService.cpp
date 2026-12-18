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
#include "history/HistoryStatistics.h"
#include "history/HistoryIntervals.h"
#include "history/HistoryCacheCoordinator.h"
#include "history/simple/SimpleHistory.h"
#include "protocol/ProtocolJsonCodec.h"

#include <QDateTime>
#include <QCryptographicHash>
#include <QMap>
#include <QSet>
#include <utility>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QMutexLocker>
#include <QTemporaryFile>
#include <QThreadPool>
#include <future>
#include <vector>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <initializer_list>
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

QString signedDeltaText(qint64 value, qint64 anchor) {
  constexpr quint64 sign = quint64(1) << 63;
  const quint64 orderedValue = static_cast<quint64>(value) ^ sign;
  const quint64 orderedAnchor = static_cast<quint64>(anchor) ^ sign;
  if (value >= anchor) return QString::number(orderedValue - orderedAnchor);
  return QStringLiteral("-") + QString::number(orderedAnchor - orderedValue);
}

quint64 segmentNumber(const QJsonValue& value) {
  bool ok = false;
  const quint64 result = value.toVariant().toString().toULongLong(&ok);
  if (!ok) fail(QStringLiteral("样本断段编号必须是无符号十进制整数。"));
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

// Preserve the sorted, last-definition-wins ordering of the original JSON
// catalog without constructing a JSON object for every variable on each page.
QList<qsizetype> catalogOrder(const QVector<TelemetryDefinition>& definitions) {
  QMap<QString,qsizetype> byId;
  for (qsizetype index=0;index<definitions.size();++index)
    byId.insert(definitions[index].id,index);
  return byId.values();
}

struct ProtocolSnapshot {
  QVector<TelemetryDefinition> definitions;
  QJsonObject protocolMetadata;
  QString protocolFingerprint;
  QList<qsizetype> order;
};

struct Recording : ProtocolSnapshot {
  QString id;
  QString databasePath;
  QString protocolSnapshotPath;
  HistoryRecordingMetadata metadata;
};

QString protocolSnapshotPath(const QString& databasePath) {
  QFileInfo info(databasePath);
  return info.dir().filePath(info.completeBaseName() + QStringLiteral(".protocol.json"));
}

ProtocolSnapshot parsedSnapshot(const QString& path) {
  // Recordings may be copied or their protocols replaced in place. Hash the
  // actual bytes, including display-only changes omitted by decodeFingerprint.
  // Recording state, provenance and sequence bounds are never cached.
  QFile file(path);
  if (!file.open(QIODevice::ReadOnly)) fail(file.errorString());
  const auto bytes = file.readAll();
  if (file.error() != QFile::NoError) fail(file.errorString());
  const auto key = QCryptographicHash::hash(bytes,QCryptographicHash::Sha256);
  static QMutex cacheMutex;
  static QCache<QByteArray,ProtocolSnapshot> cache(64*1024*1024);
  {
    QMutexLocker lock(&cacheMutex);
    if (const auto* cached=cache.object(key)) return *cached;
  }
  QJsonParseError parseError;
  const auto document=QJsonDocument::fromJson(bytes,&parseError);
  if (parseError.error!=QJsonParseError::NoError)
    fail(QStringLiteral("协议加载失败：文件不是合法 JSON（%1，偏移 %2）。")
         .arg(parseError.errorString()).arg(parseError.offset));
  if (!document.isObject()) fail(QStringLiteral("协议加载失败：根节点必须是 JSON 对象。"));
  ProtocolSnapshot result;
  QString error;
  if (!ProtocolJsonCodec::loadFromObject(document.object(),&result.definitions,&error,&result.protocolMetadata))
    fail(error);
  HistoryCurrentProtocol protocol;
  protocol.setCurrent(result.definitions,result.protocolMetadata);
  result.protocolFingerprint=protocol.decodeFingerprint(protocol.generation());
  result.order=catalogOrder(result.definitions);
  const auto cost=2*bytes.size()+result.definitions.size()*qsizetype(sizeof(TelemetryDefinition));
  QMutexLocker lock(&cacheMutex);
  cache.insert(key,new ProtocolSnapshot(result),cost);
  return result;
}

// A managed database may coexist with old, still-open sessions. Resolve each
// session once against its real folder; never borrow snapshots from another root.
struct RecordingRoots {
  QString primary;
  QString legacy;

  bool legacySession(const QString& id) const {
    if (legacy.isEmpty() || QUuid(id).isNull()) return false;
    const QFileInfo file(QDir(legacy).filePath(id + QStringLiteral(".sqlite")));
    const QFileInfo snapshot(protocolSnapshotPath(file.filePath()));
    return file.isFile() && !file.isSymLink() && !snapshot.isSymLink()
      && !QFileInfo::exists(QDir(primary).filePath(file.fileName()));
  }
};

RecordingRoots recordingRoots(const QString& directory, const QJsonObject& scope) {
  RecordingRoots roots{directory, {}};
  const auto project = scope.value("rootPath").toString();
  if (!QDir::isAbsolutePath(project)) return roots;
  const QFileInfo data(QDir(project).filePath(QStringLiteral("数据")));
  const QFileInfo database(QDir(data.filePath()).filePath(QStringLiteral("database")));
  if (data.isSymLink() || data.isJunction() || database.isSymLink() || database.isJunction()
      || database != QFileInfo(directory)) return roots;
  for (const auto& item : scope.value("sources").toArray()) {
    const auto source = item.toObject();
    if (source.value("type") == QStringLiteral("directory")
        && QFileInfo(source.value("absolutePath").toString()) == data) {
      roots.legacy = data.absoluteFilePath();
      break;
    }
  }
  return roots;
}

Recording readRecording(const RecordingRoots& roots, const QString& id, bool requireProtocol) {
  if (id.isEmpty() || id.contains(QLatin1Char('/')) || id.contains(QLatin1Char('\\')))
    fail(QStringLiteral("录制会话 ID 无效。"));
  Recording recording;
  recording.id = id;
  const auto& root = roots.legacySession(id) ? roots.legacy : roots.primary;
  recording.databasePath = QDir(root).filePath(id + QStringLiteral(".sqlite"));
  if (!QFileInfo::exists(recording.databasePath))
    fail(QStringLiteral("找不到录制 %1.sqlite。").arg(id));

  HistoryRecordReader reader(recording.databasePath);
  recording.metadata = reader.recordingMetadata();
  if (recording.metadata.sessionId != id)
    fail(QStringLiteral("录制文件名与内部 session 不一致。"));

  recording.protocolSnapshotPath = protocolSnapshotPath(recording.databasePath);
  if (QFileInfo::exists(recording.protocolSnapshotPath)) {
    static_cast<ProtocolSnapshot&>(recording) = parsedSnapshot(recording.protocolSnapshotPath);
  } else if (requireProtocol) {
    fail(QStringLiteral("录制缺少同名 .protocol.json 协议快照。"));
  }
  return recording;
}

QJsonObject definitionIdentity(const TelemetryDefinition& definition, const QString& recordingId) {
  QString referenceSourceId;
  QString packetId, packetName;
  if (!definition.packetBindings.isEmpty()) {
    const auto& packet = definition.packetBindings.first().resolvedPacket;
    if (packet) packetName = packet->name;
    referenceSourceId = definition.packetBindings.first().sourceId;
    packetId = definition.packetBindings.first().packetId;
  }
  if (referenceSourceId.isEmpty() && !definition.sourceIds.isEmpty())
    referenceSourceId = definition.sourceIds.first();
  const QString telemetryId = definition.originalId.isEmpty() ? definition.id : definition.originalId;
  return {{"id", definition.id}, {"telemetryId", telemetryId}, {"recordingId", recordingId},
          {"sourceId", recordingId}, {"referenceSourceId", referenceSourceId},
          {"packetId", packetId}, {"packetName", packetName}, {"name", definition.name}, {"variableName", definition.sourceSymbol},
          {"unit", definition.unit}, {"group", definition.subsystem}, {"type", int(definition.dataType)},
          {"bitWidth", definition.bitWidth}, {"isState", definition.semanticType != TelemetrySemanticType::Numeric}};
}

QStringList matchingKeywordFields(const QJsonObject& value, const QStringList& terms,
                                  std::initializer_list<const char*> fields) {
  QStringList matched;
  for (const auto& term : terms) {
    bool found = false;
    for (const auto* field : fields) {
      const auto key = QLatin1String(field);
      if (!value.value(key).toString().contains(term, Qt::CaseInsensitive)) continue;
      if (!matched.contains(key)) matched.append(key);
      found = true;
    }
    if (!found) return {};
  }
  return matched;
}

QJsonArray publicFrozenBounds(const QJsonArray& bounds) {
  QJsonArray result;
  for (const auto& item : bounds) {
    const auto bound = item.toObject();
    result.append(QJsonObject{
      {"recordingId", bound.value("session")},
      {"upperSequence", bound.value("upper_sequence")},
      {"fromNs", bound.value("min_receive_ns")},
      {"lastSampleNs", bound.value("max_receive_ns")}
    });
  }
  return result;
}

QJsonObject publicSampleIdentity(const HistoryStateChangeSearch::Cursor& cursor,
                                const QString& variableId) {
  QJsonObject result{{"recordingId", cursor.session}, {"sessionId", cursor.session},
    {"telemetryId", variableId}, {"source", cursor.source}, {"channel", cursor.channel},
    {"clockDomain", cursor.clockDomain}, {"segment", QString::number(cursor.segment)},
    {"sequence", QString::number(cursor.sequence)}, {"logicalFrame", cursor.logicalFrame},
    {"timeNs", QString::number(cursor.timeNs)}};
  if (cursor.observationOrdinal) result.insert("observationOrdinal", *cursor.observationOrdinal);
  return result;
}

QJsonArray listRecordings(const RecordingRoots& roots, const HistoryCallContext& context,
                          const std::shared_ptr<std::atomic_bool>& cancellation) {
  QString currentFingerprint;
  if (context.currentProtocol && context.currentProtocol->isLoaded())
    currentFingerprint = context.currentProtocol->decodeFingerprint(context.protocolGeneration);
  QJsonArray sources;
  auto files = QDir(roots.primary).entryInfoList({QStringLiteral("*.sqlite")}, QDir::Files, QDir::Name);
  if (!roots.legacy.isEmpty()) {
    for (const auto& file : QDir(roots.legacy).entryInfoList({QStringLiteral("*.sqlite")}, QDir::Files, QDir::Name)) {
      checkpoint(cancellation);
      if (roots.legacySession(file.completeBaseName())) files.append(file);
    }
  }
  for (const auto& file : files) {
    checkpoint(cancellation);
    const QString id = file.completeBaseName();
    auto recording = readRecording(roots, id, false);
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
    const HistoryCallContext& context, const RecordingRoots& roots, const QStringList& recordingIds,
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
  auto recording = readRecording(roots, recordingIds.first(), true);
  for (qsizetype index = 1; index < recordingIds.size(); ++index) {
    checkpoint(cancellation);
    const auto candidate = readRecording(roots, recordingIds[index], true);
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

QJsonArray frozenBounds(const RecordingRoots& roots, const QStringList& ids,
                        qint64 fromNs, qint64 toNs,
                        const std::shared_ptr<std::atomic_bool>& cancellation) {
  QJsonArray result;
  for (const auto& id : ids) {
    checkpoint(cancellation);
    const auto recording = readRecording(roots, id, false);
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
  viewports_.clear();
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
    auto pairedRequest = historyPairedPlotRequest(parameters, query.variableIds, requestedIds,
      fromNs, toExclusiveNs, query.fromNs, query.toExclusiveNs, pixelWidth,
      query.request.protocolGeneration);
    pairedRequest.summaryOnly = parameters.value("summaryOnly").toBool();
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
  const bool summaryOnly = parameters.value("summaryOnly").toBool();
  const auto valueModes = parameters.value("valueModes").toObject();
  // Each query id pins its recording boundaries and protocol. Reuse compact
  // viewports across panel switches, keeping full point and summary reads fresh.
  QByteArray viewportKey;
  if (compactViewport && !summaryOnly) {
    query.request.currentProtocol->ensureCurrent(query.request.protocolGeneration);
    viewportKey = QJsonDocument(QJsonArray{queryId, QJsonArray::fromStringList(ids), plotType,
      QString::number(fromNs), QString::number(toExclusiveNs), pixelWidth,
      parameters.value("valueMode").toString(QStringLiteral("decoded")),
      parameters.value("preserveContinuity").toBool(true),
      parameters.value("preserveTransitions").toBool(false), valueModes}).toJson(QJsonDocument::Compact);
    QMutexLocker lock(&mutex_);
    checkpoint(token);
    if (const auto* cached = viewports_.object(viewportKey)) return *cached;
  }
  const auto finish = [&](QJsonObject result) {
    result.insert("queryId", queryId);
    if (!viewportKey.isEmpty()) {
      query.request.currentProtocol->ensureCurrent(query.request.protocolGeneration);
      checkpoint(token);
      // Include sparse precision overrides and dense state activity in the budget.
      const auto cost = viewportKey.size() + 2 * QJsonDocument(result).toJson(QJsonDocument::Compact).size();
      QMutexLocker lock(&mutex_);
      if (queries_.contains(queryId) && cost <= viewports_.maxCost())
        viewports_.insert(viewportKey, new QJsonObject(result), cost);
    }
    return result;
  };
  if ((compactViewport || summaryOnly) && plotType == QStringLiteral("time")) {
    if (auto isolated = tryIsolatedHistoryViewport(query.manifest, query.columns, ids,
        fromNs, toExclusiveNs, pixelWidth, *token, summaryOnly)) {
      return finish(std::move(*isolated));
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
  // Use the displayed value for each curve's extrema. Keep the same panel
  // boundaries and variable subset when the read is split across workers.
  const auto bindModes = [&valueModes](HistoryPlotWindowRequest& part) {
    if (valueModes.isEmpty()) return;
    HistoryPlotPanelWindowRequest panel;
    for (const auto& id : part.ids) {
      const auto mode = valueModes.value(id).toString();
      if ((mode == "raw" || mode == "decoded") && mode != part.valueMode)
        panel.valueModes.insert(id, mode);
    }
    if (panel.valueModes.isEmpty()) return;
    panel.ids = part.ids;
    panel.fromNs = part.fromNs;
    panel.toNs = part.toNs;
    panel.hasTimeRange = true;
    panel.pixelWidth = part.pixelWidth;
    panel.plotType = part.plotType;
    panel.preserveContinuity = part.preserveContinuity;
    panel.preserveTransitions = part.preserveTransitions;
    part.panels.append(std::move(panel));
  };
  // Compact stores reduce each curve independently. Each worker opens its own
  // read connection against the same immutable descriptor and upper sequences.
  // Keep raw fallbacks, paired plots and exact/statistical reads on their own paths.
  const auto sources = query.manifest.value("sources").toArray();
  const int workers = std::min({4, QThread::idealThreadCount() - 1, int(ids.size())});
  if (compactViewport && !summaryOnly && workers >= 2 &&
      toExclusiveNs - static_cast<long double>(fromNs) >= 1800.0e9L &&
      !sources.isEmpty() && std::all_of(sources.cbegin(), sources.cend(), [](const QJsonValue& entry) {
        const auto source = entry.toObject();
        return source.value("compact_observations").toBool() && !source.value("raw_candidate").toBool()
          && source.contains("upper_sequence");
      })) {
    const auto deadline = RequestGuard::deadline();
    std::vector<std::future<QJsonObject>> parts;
    QThreadPool pool; // joins outstanding reads even when a future throws
    pool.setMaxThreadCount(workers);
    for (int i = 0; i < workers; ++i) {
      checkpoint(token);
      const auto start = ids.size() * i / workers;
      auto part = window;
      part.ids = ids.mid(start, ids.size() * (i + 1) / workers - start);
      bindModes(part);
      auto task = std::make_shared<std::packaged_task<QJsonObject()>>(
        [handle, part, token, deadline, columns = query.columns, fromNs, toExclusiveNs, pixelWidth] {
          RequestGuard guard(token, deadline);
          checkpoint(token);
          const auto data = HistoryPlotDataReader::readWindow(handle, part, *token);
          checkpoint(token);
          return historyPlotJson(*data, columns, part.ids, fromNs, toExclusiveNs, pixelWidth, true);
        });
      parts.push_back(task->get_future());
      pool.start([task] { (*task)(); });
    }
    // Keep request order, even when a later curve completes first. Each part
    // includes the same global gap count. Cache only the complete response.
    QJsonObject result;
    QJsonArray series;
    for (auto& part : parts) {
      auto chunk = part.get();
      checkpoint(token);
      for (const auto& item : chunk.value("series").toArray()) series.append(item);
      if (result.isEmpty()) result = std::move(chunk);
    }
    result.insert("series", series);
    return finish(result);
  }
  bindModes(window);
  HistoryPlotReadTimings timings;
  const auto data = HistoryPlotDataReader::readWindow(handle, window, *token, summaryOnly ? &timings : nullptr);
  checkpoint(token);
  auto result = summaryOnly
    ? historyTimePlotSummary(*data, query.columns, ids, fromNs, toExclusiveNs, pixelWidth, plotType, timings.sourceInputSamples)
    : historyPlotJson(*data, query.columns, ids, fromNs, toExclusiveNs, pixelWidth, compactViewport);
  return finish(result);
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
          viewports_.clear();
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

    auto roots = recordingRoots(directory, parameters.value("scope").toObject());
    // Reproducing a test uses only the original file and its recorded protocol.
    const bool recorded = parameters.value("useRecordingProtocol").toBool();
    if (recorded) roots.legacy.clear();
    if (method == QStringLiteral("tm.history.sources")) {
      const int offset = qMax(0, int(integerField(parameters, "offset", 0)));
      const int limit = qBound(1, int(integerField(parameters, "limit", 500)), 500);
      const auto all = listRecordings(roots, context, token);
      const auto keyword = parameters.value("keyword").toString().simplified().split(' ', Qt::SkipEmptyParts);
      const bool hasFrom = parameters.contains("fromNs");
      const bool hasTo = parameters.contains("toNs");
      const qint64 fromNs = hasFrom ? integerField(parameters, "fromNs") : std::numeric_limits<qint64>::min();
      const qint64 toNs = hasTo ? integerField(parameters, "toNs") : std::numeric_limits<qint64>::max();
      if (fromNs >= toNs) fail(QStringLiteral("录制筛选时间必须为有效的左闭右开区间。"));
      QJsonArray filtered;
      for (const auto& item : all) {
        checkpoint(token);
        const auto source = item.toObject();
        const qint64 sourceFrom = integerField(source, "minReceiveNs");
        const qint64 sourceLast = integerField(source, "maxReceiveNs");
        const bool sourceHasSamples = integerField(source, "upperSequence") > 0;
        // Recording samples include their final timestamp; the requested end is exclusive.
        if ((hasFrom || hasTo) && !sourceHasSamples) continue;
        if (hasFrom && sourceLast < fromNs) continue;
        if (hasTo && sourceFrom >= toNs) continue;
        const auto matchedFields = matchingKeywordFields(source, keyword,
          {"id", "recordingId", "sessionId", "displayName", "recordingState", "protocolHash"});
        if (!keyword.isEmpty() && matchedFields.isEmpty()) continue;
        QJsonObject result = source;
        if (!keyword.isEmpty() || hasFrom || hasTo) {
          QJsonArray matchFields;
          for (const auto& field : matchedFields) matchFields.append(field);
          QJsonObject matchedRange;
          if (hasFrom || hasTo) {
            matchFields.append(QStringLiteral("timeRange"));
            const qint64 clippedFrom = qMax(sourceFrom, fromNs);
            const qint64 sourceTo = sourceLast == std::numeric_limits<qint64>::max()
              ? sourceLast : sourceLast + 1;
            const qint64 clippedTo = qMin(sourceTo, toNs);
            matchedRange = {{"fromNs", QString::number(clippedFrom)},
              {"toNs", QString::number(clippedTo)}};
          }
          result.insert("matchFields", matchFields);
          if (!matchedRange.isEmpty()) result.insert("matchedRange", matchedRange);
        }
        filtered.append(result);
      }
      QJsonArray items;
      for (int index = offset; index < filtered.size() && items.size() < limit; ++index) items.append(filtered[index]);
      const bool more = offset + items.size() < filtered.size();
      return {{"status", "OK"}, {"directory", directory}, {"sources", items}, {"items", items},
        {"offset", offset}, {"limit", limit}, {"total", filtered.size()},
        {"nextOffset", more ? QJsonValue(offset + items.size()) : QJsonValue(QJsonValue::Null)}};
    }

    if (method == QStringLiteral("tm.history.variables")) {
      const QString recordingId = parameters.value("recordingId").toString().trimmed();
      QVector<TelemetryDefinition> definitions;
      QList<qsizetype> order;
      if (!recordingId.isEmpty()) {
        const auto recording = readRecording(roots, recordingId, false);
        definitions = recording.definitions;
        order = recording.order;
      }
      if (!recorded && definitions.isEmpty() && context.currentProtocol && context.currentProtocol->isLoaded()) {
        const auto generation = context.protocolGeneration ? context.protocolGeneration : context.currentProtocol->generation();
        context.currentProtocol->configure(generation, [&](const auto& values, const auto&) {
          definitions = values;
        });
        QMutexLocker lock(&mutex_);
        if (catalogProtocol_.lock()!=context.currentProtocol || catalogGeneration_!=generation) {
          catalogProtocol_=context.currentProtocol;
          catalogGeneration_=generation;
          catalogOrder_=catalogOrder(definitions);
        }
        order=catalogOrder_;
      }
      if (definitions.isEmpty()) {
        fail(recordingId.isEmpty()
          ? QStringLiteral("请先加载遥测协议或选择包含协议快照的本地录制。")
          : QStringLiteral("录制没有协议快照，请先选择已加载的遥测协议。"));
      }
      const int offset = qMax(0, int(integerField(parameters, "offset", 0)));
      const int limit = qBound(1, int(integerField(parameters, "limit", 500)), 500);
      const auto keyword = parameters.value("keyword").toString().simplified().split(' ', Qt::SkipEmptyParts);
      QJsonArray variables;
      int total = 0;
      if (keyword.isEmpty()) {
        total=int(order.size());
        for (int index=offset; index<total && variables.size()<limit; ++index) {
          checkpoint(token);
          variables.append(definitionIdentity(definitions.at(order.at(index)),recordingId));
        }
      } else {
        for (const auto index:std::as_const(order)) {
          checkpoint(token);
          auto variable=definitionIdentity(definitions.at(index),recordingId);
          const auto fields=matchingKeywordFields(variable,keyword,
            {"id", "telemetryId", "name", "variableName", "unit", "group", "referenceSourceId", "packetId", "packetName"});
          if (fields.isEmpty()) continue;
          if (total++ < offset || variables.size()>=limit) continue;
          variable.insert("matchFields",QJsonArray::fromStringList(fields));
          variables.append(variable);
        }
      }
      const bool more = offset + variables.size() < total;
      return {{"status", "OK"}, {"recordingId", recordingId}, {"sourceId", recordingId},
        {"variables", variables}, {"items", variables}, {"offset", offset}, {"limit", limit},
        {"total", total}, {"nextOffset", more ? QJsonValue(offset + variables.size()) : QJsonValue(QJsonValue::Null)}};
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
      auto queryContext = context;
      if (recorded) queryContext.currentProtocol.reset();
      auto protocol = protocolFor(queryContext, roots, sourceIds, &generation,
        &definitions, &protocolMetadata, token);
      const QSet<QString> requested(ids.cbegin(), ids.cend());
      QJsonObject selectedColumns;
      for (const auto& definition : std::as_const(definitions))
        if (requested.contains(definition.id))
          selectedColumns.insert(definition.id, definitionIdentity(definition, sourceIds.first()));
      for (const auto& id : ids) if (!selectedColumns.contains(id))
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
      // Opening a frozen API query promises presence; exact totals are requested separately.
      request.requireSampleCount = false;
      request.plotPixelWidth = qBound(120, int(integerField(parameters, "pixelWidth", 1200)), 10000);
      request.useFixedBounds = true;
      request.fixedBounds = frozenBounds(roots, sourceIds, fromNs, toNs, token);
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
      handle.hasSamples = metadata.value("has_samples").toBool();
      handle.sourceIds = QJsonArray::fromStringList(sourceIds);
      handle.frozenBounds = request.fixedBounds;
      handle.columns = selectedColumns;
      if (sourceIds.size() > 1) {
        const QJsonArray recordings = QJsonArray::fromStringList(sourceIds);
        for (const auto& id : ids) {
          auto column = handle.columns.value(id).toObject();
          column.insert("recordingIds", recordings);
          handle.columns.insert(id, column);
        }
      }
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

    if (method == QStringLiteral("tm.history.describe")) {
      QJsonArray columns;
      QJsonArray valueModes;
      for (const auto& id : query.variableIds) {
        const auto column = query.columns.value(id).toObject();
        if (column.isEmpty()) fail(QStringLiteral("冻结查询缺少变量元数据 %1。").arg(id));
        columns.append(column);
        valueModes.append(QJsonObject{{"variableId", id}, {"default", "engineering"},
          {"supported", QJsonArray{"raw", "engineering", "both"}}});
      }
      return {{"status", "OK"}, {"queryId", query.id}, {"modelId", query.modelId},
        {"sourceIds", query.sourceIds}, {"variableIds", QJsonArray::fromStringList(query.variableIds)},
        {"columns", columns}, {"fromNs", QString::number(query.fromNs)},
        {"toNs", QString::number(query.toExclusiveNs)}, {"toExclusiveNs", QString::number(query.toExclusiveNs)},
        {"lastIncludedNs", QString::number(query.toNs)}, {"timeBasis", query.request.timeBasis},
        {"sampling", query.sampling}, {"totalRowsKnown", query.totalRowsKnown},
        {"totalRows", query.totalRowsKnown ? QJsonValue(QString::number(query.totalRows)) : QJsonValue(QJsonValue::Null)},
        {"hasSamples", query.hasSamples}, {"frozenBounds", publicFrozenBounds(query.frozenBounds)},
        {"valueModes", valueModes}, {"state", query.manifest.value("state")},
        {"warnings", query.manifest.value("warnings")}};
    }

    if (method == QStringLiteral("tm.history.close")) {
      replayService_.closeForQuery(queryId, modelId);
      QMutexLocker lock(&mutex_);
      queries_.remove(queryId);
      viewports_.clear();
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
      return replayService_.close(stringField(parameters, "replayId"), modelId, queryId);
    }
    if (method == QStringLiteral("tm.history.replay.prepare")) {
      return replayService_.prepare(stringField(parameters, "replayId"), modelId, queryId, *token);
    }

    if (method == QStringLiteral("tm.history.sample")) {
      const QString variableId = stringField(parameters, "variableId");
      if (!query.variableIds.contains(variableId)) fail(QStringLiteral("变量不属于当前历史查询。"));
      QJsonObject sample;
      const bool exactIdentity = parameters.value("sampleIdentity").isObject();
      if (exactIdentity == parameters.contains("targetNs"))
        fail(QStringLiteral("样本定位必须且只能提供 sampleIdentity 或 targetNs 之一。"));
      const qint64 targetNs = exactIdentity ? integerField(parameters.value("sampleIdentity").toObject(), "timeNs")
        : integerField(parameters, "targetNs");
      if (targetNs < query.fromNs || targetNs >= query.toExclusiveNs)
        fail(QStringLiteral("目标时间超出当前冻结查询范围。"));
      if (exactIdentity) {
        const auto identity = parameters.value("sampleIdentity").toObject();
        const QString identityVariable = identity.value("telemetryId").toString(identity.value("variableId").toString());
        if (!identityVariable.isEmpty() && identityVariable != variableId)
          fail(QStringLiteral("精确样本身份与请求变量不一致。"));
        const QString session = identity.value("sessionId").toString(identity.value("recordingId").toString());
        if (session.isEmpty() || !identity.value("source").isString()
            || !identity.value("channel").isString() || !identity.value("clockDomain").isString()
            || !identity.contains("timeNs") || !identity.contains("logicalFrame")
            || !identity.contains("observationOrdinal"))
          fail(QStringLiteral("精确样本身份缺少录制、纳秒、帧、观测位置或来源字段。"));
        const qint64 timeNs = integerField(identity, "timeNs");
        if (timeNs < query.fromNs || timeNs > query.toNs)
          fail(QStringLiteral("样本不属于当前冻结查询的时间范围。"));
        const qint64 sequence = integerField(identity, "sequence");
        const int logicalFrame = int(integerField(identity, "logicalFrame"));
        const int ordinal = int(integerField(identity, "observationOrdinal"));
        if (sequence <= 0 || logicalFrame < 0 || ordinal < 0)
          fail(QStringLiteral("精确样本身份中的帧或物理序号无效。"));
        const QString expectedSource = identity.value("source").toString();
        const QString expectedChannel = identity.value("channel").toString();
        const QString expectedClock = identity.value("clockDomain").toString();
        const quint64 expectedSegment = segmentNumber(identity.value("segment"));
        VtmHistory::SimpleHistory::visit(query.manifest, {variableId}, *token,
          [&](const Observation& observation, const Variable& variable, const Domain& domain, const QJsonObject& source) {
            checkpoint(token);
            if (observation.timeNs != timeNs || observation.sequence != sequence
                || observation.logical != logicalFrame || observation.ordinal != ordinal
                || source.value("session").toString() != session
                || domain.source != expectedSource || domain.channel != expectedChannel
                || domain.clock != expectedClock || domain.segment != expectedSegment) return true;
            sample = VtmHistory::SimpleHistory::sampleJson(observation, variable, domain, source);
            sample.insert("sampleIdentity", HistoryStatistics::makeSampleIdentity(
              observation, domain, source, variableId));
            return false;
          }, timeNs, timeNs);
      } else {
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
      if (sample.isEmpty()) {
        return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId},
          {"matchKind", "none"}, {"targetNs", QString::number(targetNs)}, {"matchedNs", QJsonValue::Null},
          {"deltaNs", QJsonValue::Null}, {"sample", QJsonValue(QJsonValue::Null)}};
      }
      const qint64 matchedNs = integerField(sample, "time_ns");
      const QString matchKind = exactIdentity ? QStringLiteral("exact_identity")
        : matchedNs == targetNs ? QStringLiteral("exact_time") : QStringLiteral("nearest");
      const auto delta = signedDeltaText(matchedNs, targetNs);
      sample.insert("matchKind", matchKind);
      sample.insert("deltaNs", delta);
      return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId},
        {"matchKind", matchKind}, {"targetNs", QString::number(targetNs)}, {"matchedNs", QString::number(matchedNs)},
        {"deltaNs", delta}, {"sample", sample}};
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
        const auto thresholdValue = parameters.value("threshold");
        double threshold = 0;
        if (thresholdValue.isDouble()) {
          threshold = thresholdValue.toDouble();
          ok = true;
        } else threshold = thresholdValue.toString().toDouble(&ok);
        if (!ok || !std::isfinite(threshold) || threshold < 0) fail(QStringLiteral("变化阈值无效。"));
        request.threshold = threshold;
      }
      QJsonObject anchor;
      if (parameters.value("nextAnchor").isObject()) anchor = parameters.value("nextAnchor").toObject();
      else if (parameters.value("anchorSample").isObject()) anchor = parameters.value("anchorSample").toObject();
      if (!anchor.isEmpty()) {
        const QString anchorVariable = anchor.value("telemetryId").toString(anchor.value("variableId").toString());
        if (!anchorVariable.isEmpty() && anchorVariable != variableId)
          fail(QStringLiteral("变化锚点与请求变量不一致。"));
        const QJsonValue anchorTime = anchor.value("timeNs").isUndefined()
          ? anchor.value("time_ns") : anchor.value("timeNs");
        if (!parameters.contains("anchorNs") && !anchorTime.isUndefined()) {
          bool ok = false;
          const qint64 value = anchorTime.toString().toLongLong(&ok);
          if (!ok) fail(QStringLiteral("变化锚点时间无效。"));
          request.cursor.timeNs = value;
        }
        request.cursor.timeNs = parameters.contains("anchorNs")
          ? integerField(parameters, "anchorNs") : request.cursor.timeNs;
        const auto getAlias = [&anchor](const char* camel, const char* snake) {
          const auto camelValue = anchor.value(QLatin1String(camel));
          return camelValue.isUndefined() ? anchor.value(QLatin1String(snake)) : camelValue;
        };
        const auto sessionValue = !anchor.value("sessionId").isUndefined() ? anchor.value("sessionId")
          : !anchor.value("recordingId").isUndefined() ? anchor.value("recordingId") : anchor.value("session");
        request.cursor.session = sessionValue.toString();
        if (request.cursor.session.isEmpty()) fail(QStringLiteral("变化锚点缺少录制会话 ID。"));
        request.cursor.recordFile.clear();
        for (const auto& frozen : query.frozenBounds) {
          const auto bound = frozen.toObject();
          if (bound.value("session").toString() == request.cursor.session) {
            request.cursor.recordFile = bound.value("record_file").toString();
            break;
          }
        }
        if (request.cursor.recordFile.isEmpty())
          fail(QStringLiteral("变化锚点不属于当前冻结查询的录制。"));
        request.cursor.sequence = integerField(QJsonObject{{"value", getAlias("sequence", "sequence")}}, "value");
        request.cursor.logicalFrame = int(integerField(QJsonObject{{"value", getAlias("logicalFrame", "logical_frame")}}, "value"));
        const auto ordinal = getAlias("observationOrdinal", "observation_ordinal");
        if (!ordinal.isUndefined()) {
          request.cursor.observationOrdinal = int(integerField(QJsonObject{{"value", ordinal}}, "value"));
        } else if (anchor.contains("ordinal")) {
          request.cursor.observationOrdinal = int(integerField(anchor, "ordinal"));
        }
        request.cursor.source = anchor.value("source").toString();
        request.cursor.channel = anchor.value("channel").toString();
        const auto clock = getAlias("clockDomain", "clock_domain");
        request.cursor.clockDomain = clock.toString();
        const auto timeSegment = getAlias("timeSegment", "time_segment");
        if (anchor.contains("segment"))
          request.cursor.segment = segmentNumber(anchor.value("segment"));
        else if (!timeSegment.toString().isEmpty())
          request.cursor.segment = segmentNumber(timeSegment.toString().section(QLatin1Char(':'), -1));
        request.cursor.timeSegment = timeSegment.isUndefined() || timeSegment.toString().isEmpty()
          ? request.cursor.session + QLatin1Char(':') + QString::number(request.cursor.segment)
          : timeSegment.toString();
        if (request.cursor.timeNs < query.fromNs || request.cursor.timeNs >= query.toExclusiveNs)
          fail(QStringLiteral("变化锚点超出已冻结的历史查询。"));
        if (request.cursor.sequence <= 0 || request.cursor.source.isEmpty()
            || request.cursor.channel.isEmpty() || request.cursor.clockDomain.isEmpty())
          fail(QStringLiteral("变化锚点缺少稳定样本身份字段。"));
        request.cursor.valid = true;
        request.cursorIsStateChange = true;
      } else {
        request.anchorNs = integerField(parameters, "anchorNs", query.fromNs);
      }
      if (request.anchorNs && (*request.anchorNs < query.fromNs || *request.anchorNs >= query.toExclusiveNs))
        fail(QStringLiteral("变化定位时间超出已冻结的历史查询。"));
      HistoryStateChangeSearch::Result found;
      std::shared_ptr<HistoryStateChangeSearch::Continuation> continuation;
      do {
        checkpoint(token);
        found = HistoryStateChangeSearch::advance(request, std::move(continuation));
        continuation = found.continuation;
      } while (found.status == HistoryStateChangeSearch::Status::Continue);
      checkpoint(token);
      if (found.status == HistoryStateChangeSearch::Status::Error)
        fail(found.error.isEmpty() ? QStringLiteral("历史变化定位失败。") : found.error);
      if (found.status != HistoryStateChangeSearch::Status::Found) {
        const QString status = found.status == HistoryStateChangeSearch::Status::Boundary
          ? QStringLiteral("boundary") : found.status == HistoryStateChangeSearch::Status::Exhausted
          ? QStringLiteral("exhausted") : QStringLiteral("not_found");
        return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId},
          {"direction", direction}, {"searchStatus", status}, {"change", QJsonValue(QJsonValue::Null)},
          {"nextAnchor", QJsonValue(QJsonValue::Null)}};
      }
      const auto afterIdentity = publicSampleIdentity(found.cursor, variableId);
      const QString valueMode = request.valueMode == HistoryStateChangeSearch::ValueMode::Raw
        ? QStringLiteral("raw") : QStringLiteral("decoded");
      QJsonObject before{{"engineering_value", found.oldValueText}, {"value", found.oldValueText},
        {"valueMode", valueMode}};
      QJsonObject after{{"time_ns", QString::number(found.cursor.timeNs)},
        {"sequence", QString::number(found.cursor.sequence)}, {"logical_frame", found.cursor.logicalFrame},
        {"session", found.cursor.session}, {"record_file", found.cursor.recordFile},
        {"source", found.cursor.source}, {"channel", found.cursor.channel},
        {"clock_domain", found.cursor.clockDomain}, {"time_segment", found.cursor.timeSegment},
        {"old_value", found.oldValueText}, {"new_value", found.newValueText},
        {"value", found.newValueText}, {"valueMode", valueMode},
        {"sampleIdentity", afterIdentity}};
      if (found.cursor.observationOrdinal) after.insert("observation_ordinal", *found.cursor.observationOrdinal);
      if (found.plotValue) {
        after.insert("plot_value", preciseText(*found.plotValue));
        after.insert("plotValue", preciseText(*found.plotValue));
      }
      QJsonObject change{{"before", before}, {"after", after}, {"nextAnchor", afterIdentity}};
      return {{"status", "OK"}, {"queryId", queryId}, {"variableId", variableId},
        {"direction", direction}, {"searchStatus", "found"},
        {"change", change}, {"nextAnchor", afterIdentity}};
    }

    if (method == QStringLiteral("tm.history.plot")) return plot(query, parameters, queryId, token);

    if (method == QStringLiteral("tm.history.statistics")) {
      QStringList variableIds = query.variableIds;
      if (parameters.contains("variableIds")) {
        variableIds = stringArray(parameters.value("variableIds"), QStringLiteral("统计变量"), 100);
        for (const auto& variableId : variableIds)
          if (!query.variableIds.contains(variableId))
            fail(QStringLiteral("统计变量不属于当前冻结历史查询：%1").arg(variableId));
      }
      const QString valueMode = parameters.value("valueMode").toString(QStringLiteral("decoded"));
      if (valueMode != QStringLiteral("raw") && valueMode != QStringLiteral("decoded"))
        fail(QStringLiteral("历史统计值模式只支持 raw 或 decoded。"));
      return HistoryStatistics::summarize(query.manifest, query.columns, queryId, query.fromNs,
        query.toExclusiveNs, variableIds, valueMode, *token);
    }

    if (method == QStringLiteral("tm.history.intervals")) {
      const QString variableId = stringField(parameters, "variableId");
      if (!query.variableIds.contains(variableId))
        fail(QStringLiteral("区间变量不属于当前冻结历史查询。"));
      const QString valueMode = parameters.value("valueMode").toString(QStringLiteral("decoded"));
      const QJsonValue conditionValue = parameters.value("condition");
      if (!conditionValue.isObject()) fail(QStringLiteral("历史区间条件必须为对象。"));
      const qint64 minimumDurationNs = integerField(parameters, "minDurationNs", 0);
      const qint64 requestedLimit = integerField(parameters, "limit", 100);
      if (requestedLimit < 1 || requestedLimit > 200)
        fail(QStringLiteral("历史区间 limit 必须在 1 到 200 之间。"));
      QJsonObject afterCursor;
      if (parameters.contains("afterCursor")) {
        if (!parameters.value("afterCursor").isObject())
          fail(QStringLiteral("历史区间分页游标必须是样本身份对象。"));
        afterCursor = parameters.value("afterCursor").toObject();
      }
      return HistoryIntervals::find(query.manifest, query.columns, queryId, variableId,
        query.fromNs, query.toExclusiveNs, valueMode, conditionValue.toObject(),
        minimumDurationNs, int(requestedLimit), afterCursor, *token);
    }

    if (method == QStringLiteral("tm.history.page")) {
      const int limit = qBound(1, int(integerField(parameters, "limit", 100)), 1000);
      const QString sampling = parameters.value("sampling").toString(QStringLiteral("raw"));
      if (sampling != QStringLiteral("raw") && sampling != QStringLiteral("second"))
        fail(QStringLiteral("历史采样模式只支持原始采样或每秒末次。"));
      const QString afterCursor = parameters.value("afterCursor").toString();
      const bool explicitWindow = parameters.contains("fromNs") || parameters.contains("toNs");
      // The interactive table only needs the look-ahead row. Preserve exact
      // counts and legacy numeric cursors for callers that did not opt in.
      const bool deferred = parameters.value("deferTotal").toBool() && !explicitWindow
        && !parameters.contains("variableIds");
      const bool scopedSecond = sampling == QStringLiteral("second") && (deferred || explicitWindow
        || parameters.contains("variableIds") || afterCursor.startsWith(QStringLiteral("s:")));
      QJsonArray rows;
      bool hasMore = false;
      QString nextCursor;
      if (afterCursor.startsWith(QStringLiteral("v:")) && sampling != QStringLiteral("raw"))
        fail(QStringLiteral("原始采样游标不能用于每秒末次。"));
      if (sampling == QStringLiteral("raw") && afterCursor.startsWith(QStringLiteral("s:")))
        fail(QStringLiteral("每秒末次游标不能用于原始采样。"));
      if (scopedSecond) {
        const qint64 from = integerField(parameters, "fromNs", query.fromNs);
        const qint64 end = integerField(parameters, "toNs", query.toExclusiveNs);
        if (from >= end || from < query.fromNs || end > query.toExclusiveNs)
          fail(QStringLiteral("每秒末次分页范围须在已冻结的查询范围内。"));
        const auto ids = parameters.contains("variableIds")
          ? stringArray(parameters.value("variableIds"), QStringLiteral("视窗变量"), 100) : query.variableIds;
        for (const auto& id : ids) if (!query.variableIds.contains(id))
          fail(QStringLiteral("视窗变量不属于当前历史查询。"));
        const auto page = VtmHistory::SimpleHistory::secondWindowPage(query.manifest, ids,
          from, end - 1, afterCursor, limit, *token);
        for (const auto& value : page.rows) {
          const auto row = value.toObject();
          auto result = publicRow(row);
          // The table shows the beginning of each second. Explicit viewport
          // reads additionally expose the timestamp of the last actual sample.
          if (!deferred) {
            result.insert("bucketStartNs", row.value("time_ns"));
            result.insert("timeNs", row.value("frame_context").toObject().value("time_ns"));
          }
          rows.append(result);
        }
        return {{"status","OK"},{"queryId",queryId},{"rows",rows},{"hasMore",!page.nextCursor.isEmpty()},
          {"nextCursor",page.nextCursor.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(page.nextCursor)},
          {"totalRows",QJsonValue::Null},{"columns",publicColumns(ids,query.columns)}};
      }
      qint64 totalRows = query.totalRows;
      bool totalRowsKnown = query.totalRowsKnown;
      if (!deferred && !explicitWindow && (!totalRowsKnown || sampling != query.sampling)) {
        totalRows = VtmHistory::SimpleHistory::setSampling(query.descriptorPath, sampling, *token);
        totalRowsKnown = true;
        QMutexLocker lock(&mutex_);
        if (queries_.contains(queryId)) {
          queries_[queryId].sampling = sampling;
          queries_[queryId].totalRows = totalRows;
          queries_[queryId].totalRowsKnown = true;
        }
      }
      QJsonValue totalRowsValue = explicitWindow || !totalRowsKnown || (deferred && sampling != query.sampling)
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
