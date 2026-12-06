#include "HistoryReplayService.h"

#include "tm/history/HistorySql.h"

#include <QDateTime>
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QMutexLocker>
#include <QTemporaryDir>
#include <QUuid>

#include <algorithm>
#include <limits>
#include <stdexcept>

namespace vtsuite {
namespace {

using namespace VtmHistory;

[[noreturn]] void fail(const QString& message) {
  throw std::runtime_error(message.toUtf8().constData());
}

void checkpoint(const std::atomic_bool& cancellation) {
  if (cancellation.load(std::memory_order_relaxed))
    fail(QStringLiteral("历史回放已取消。"));
}

QString qualityName(DataQuality quality) {
  switch (quality) {
    case DataQuality::Valid: return QStringLiteral("VALID");
    case DataQuality::Stale: return QStringLiteral("STALE");
    case DataQuality::ParseError: return QStringLiteral("PARSE_ERROR");
    default: return QStringLiteral("INVALID");
  }
}

qint64 nsField(const QJsonObject& object, const QString& name, qint64 fallback = 0) {
  const auto value = object.value(name);
  if (value.isString()) {
    bool ok = false;
    const qint64 result = value.toString().toLongLong(&ok);
    if (ok) return result;
  }
  if (value.isDouble()) return qint64(value.toDouble());
  return fallback;
}

void appendUnique(QJsonArray* target, const QJsonArray& values) {
  if (!target) return;
  for (const auto& value : values) {
    bool found = false;
    for (const auto& existing : *target) {
      if (existing == value) {
        found = true;
        break;
      }
    }
    if (!found) target->append(value);
  }
}

QJsonArray recordingGaps(const QJsonArray& bounds) {
  QVector<QJsonObject> ordered;
  ordered.reserve(bounds.size());
  for (const auto& value : bounds) {
    const auto bound = value.toObject();
    if (bound.contains(QStringLiteral("min_receive_ns"))
        && bound.contains(QStringLiteral("max_receive_ns")))
      ordered.append(bound);
  }
  std::sort(ordered.begin(), ordered.end(), [](const QJsonObject& left, const QJsonObject& right) {
    const qint64 leftFrom = nsField(left, QStringLiteral("min_receive_ns"));
    const qint64 rightFrom = nsField(right, QStringLiteral("min_receive_ns"));
    if (leftFrom != rightFrom) return leftFrom < rightFrom;
    return nsField(left, QStringLiteral("max_receive_ns")) < nsField(right, QStringLiteral("max_receive_ns"));
  });

  QJsonArray gaps;
  if (ordered.isEmpty()) return gaps;
  qint64 coveredThrough = nsField(ordered.first(), QStringLiteral("max_receive_ns"));
  for (qsizetype index = 1; index < ordered.size(); ++index) {
    const qint64 nextStart = nsField(ordered[index], QStringLiteral("min_receive_ns"));
    if (coveredThrough < nextStart) {
      gaps.append(QJsonObject{{QStringLiteral("from_ns"), QString::number(coveredThrough)},
        {QStringLiteral("to_ns"), QString::number(nextStart)},
        {QStringLiteral("kind"), QStringLiteral("record_gap")},
        {QStringLiteral("time_basis"), QStringLiteral("receive")}});
    }
    coveredThrough = qMax(coveredThrough, nsField(ordered[index], QStringLiteral("max_receive_ns")));
  }
  return gaps;
}

QJsonArray publicTimelines(const QJsonArray& timelines) {
  QJsonArray result;
  for (const auto& value : timelines) {
    const auto timeline = value.toObject();
    const QString id = timeline.value(QStringLiteral("id")).toString();
    if (id.isEmpty()) continue;
    result.append(QJsonObject{{QStringLiteral("id"), id},
      {QStringLiteral("label"), id},
      {QStringLiteral("fromNs"), timeline.value(QStringLiteral("first_ns"))},
      {QStringLiteral("toNs"), timeline.value(QStringLiteral("last_ns"))},
      {QStringLiteral("gaps"), timeline.value(QStringLiteral("gaps"))}});
  }
  return result;
}

QJsonObject provenanceFor(const HistoryReplayPosition& position) {
  QJsonObject provenance;
  qint64 latestTime = std::numeric_limits<qint64>::min();
  for (const auto& value : position.samples) {
    const auto sample = value.toObject();
    const qint64 time = nsField(sample, QStringLiteral("_replay_time_ns"),
        nsField(sample, QStringLiteral("receive_ns")));
    if (time > position.timeNs || time < latestTime) continue;
    latestTime = time;
    provenance = {{QStringLiteral("sessionId"), sample.value(QStringLiteral("session"))},
      {QStringLiteral("source"), sample.value(QStringLiteral("source"))},
      {QStringLiteral("channel"), sample.value(QStringLiteral("channel"))},
      {QStringLiteral("sequence"), sample.value(QStringLiteral("sequence"))},
      {QStringLiteral("logicalFrame"), sample.value(QStringLiteral("logical_frame"))},
      {QStringLiteral("segment"), sample.value(QStringLiteral("time_segment"))},
      {QStringLiteral("clockDomain"), sample.value(QStringLiteral("clock_domain"))}};
  }
  provenance.insert(QStringLiteral("sampleTimeNs"),
      latestTime == std::numeric_limits<qint64>::min() ? QJsonValue(QJsonValue::Null)
                                                        : QJsonValue(QString::number(latestTime)));
  return provenance;
}

}  // namespace

struct HistoryReplayService::ReplayHandle {
  QString replayId;
  QString queryId;
  QString modelId;
  qint64 fromNs = 0;
  qint64 toNs = 0;
  QString timelineId = QStringLiteral("接收时间");
  QJsonArray timelines;
  QJsonArray gaps;
  QJsonObject columns;
  HistoryQueryRequest request;
  std::shared_ptr<HistoryReplayCursor> cursor;
  std::shared_ptr<VtmHistory::ReplayDecodeState> initialState;
  ReplayTelemetryStore displayStore;
  QMutex mutex;
  bool closed = false;
  // Members are destroyed in reverse declaration order. The cursor must close
  // before QTemporaryDir removes its SQLite descriptors.
  std::unique_ptr<QTemporaryDir> cache;
  QString samplesFile;
  QString replayFile;
};

QJsonObject HistoryReplayService::open(const QString& queryId, const QString& modelId,
                                       const HistoryQueryRequest& fixedRequest,
                                       const QJsonObject& queryManifest,
                                       const QJsonObject& columns,
                                       const QString& cacheRoot,
                                       const std::atomic_bool& cancellation,
                                       const QJsonArray& recordedGaps) {
  checkpoint(cancellation);
  if (queryId.trimmed().isEmpty() || modelId.trimmed().isEmpty())
    fail(QStringLiteral("历史回放缺少查询或型号身份。"));
  if (!fixedRequest.currentProtocol || !fixedRequest.currentProtocol->isLoaded())
    fail(QStringLiteral("请先加载与录制相同的遥测协议。"));
  fixedRequest.currentProtocol->ensureCurrent(fixedRequest.protocolGeneration);
  if (fixedRequest.timeBasis != QStringLiteral("receive"))
    fail(QStringLiteral("当前历史回放只支持接收时间。"));
  if (fixedRequest.fromNs > fixedRequest.toNs)
    fail(QStringLiteral("历史回放时间范围无效。"));
  if (cacheRoot.trimmed().isEmpty() || !QFileInfo(cacheRoot).isAbsolute())
    fail(QStringLiteral("历史查询缓存目录不可用。"));
  if (!QDir().mkpath(cacheRoot)) fail(QStringLiteral("无法创建历史回放缓存目录。"));

  auto handle = std::make_shared<ReplayHandle>();
  handle->queryId = queryId;
  handle->modelId = modelId;
  handle->fromNs = fixedRequest.fromNs;
  handle->toNs = fixedRequest.toNs;
  handle->columns = columns;
  handle->replayId = QUuid::createUuid().toString(QUuid::WithoutBraces);
  handle->cache = std::make_unique<QTemporaryDir>(QDir(cacheRoot).filePath(QStringLiteral(".replay-XXXXXX")));
  if (!handle->cache->isValid()) fail(QStringLiteral("无法创建历史回放工作目录。"));
  handle->samplesFile = handle->cache->filePath(QStringLiteral("samples.sqlite"));
  handle->replayFile = handle->cache->filePath(QStringLiteral("replay.sqlite"));

  HistoryQueryRequest replayRequest = fixedRequest;
  replayRequest.root = cacheRoot;
  replayRequest.observationRoot = cacheRoot;
  replayRequest.ids.clear();
  replayRequest.stateIds.clear();
  replayRequest.allTelemetry = true;
  replayRequest.samplesOnly = true;
  replayRequest.prepareOnly = false;
  replayRequest.requireRuntimePayload = true;
  replayRequest.maxSamples = std::numeric_limits<qint64>::max();
  replayRequest.indexProjection = HistoryIndexProjection::RawSamples;
  replayRequest.useFixedBounds = true;
  if (replayRequest.fixedBounds.isEmpty())
    replayRequest.fixedBounds = queryManifest.value(QStringLiteral("fixed_bounds")).toArray();
  if (replayRequest.fixedBounds.isEmpty())
    fail(QStringLiteral("冻结查询没有录制上界，无法开始历史回放。"));
  replayRequest.replayPlanCache = std::make_shared<HistoryQueryPlanCache>();
  handle->request = replayRequest;

  QJsonObject initialMetadata;
  handle->initialState = std::make_shared<VtmHistory::ReplayDecodeState>();
  initialMetadata = HistoryReplay::prepareInitial(replayRequest, handle->samplesFile,
      cancellation, &handle->initialState);
  checkpoint(cancellation);
  replayRequest.fixedBounds = initialMetadata.value(QStringLiteral("_fixed_bounds")).toArray();
  handle->request.fixedBounds = replayRequest.fixedBounds;

  QJsonArray gaps;
  appendUnique(&gaps, queryManifest.value(QStringLiteral("gaps")).toArray());
  appendUnique(&gaps, initialMetadata.value(QStringLiteral("gaps")).toArray());
  appendUnique(&gaps, recordedGaps);
  appendUnique(&gaps, recordingGaps(replayRequest.fixedBounds));
  const auto index = HistoryReplay::build(handle->samplesFile, handle->replayFile,
      replayRequest.timeBasis, cancellation, gaps, fixedRequest.fromNs,
      fixedRequest.toNs, replayRequest.fixedBounds);
  checkpoint(cancellation);
  replayRequest.currentProtocol->ensureCurrent(replayRequest.protocolGeneration);
  handle->timelines = publicTimelines(index.value(QStringLiteral("timelines")).toArray());
  if (handle->timelines.isEmpty()) fail(QStringLiteral("历史回放没有可用时间线。"));
  handle->timelineId = handle->timelines.first().toObject().value(QStringLiteral("id")).toString();
  handle->gaps = gaps;
  handle->cursor = std::make_shared<HistoryReplayCursor>(replayRequest,
      handle->samplesFile, handle->replayFile, handle->initialState);
  handle->displayStore.setProtocol(replayRequest.currentProtocol, replayRequest.protocolGeneration);

  const auto first = handle->cursor->seek(handle->timelineId, handle->fromNs, cancellation);
  checkpoint(cancellation);
  QJsonObject result = positionJson(*handle, first, true);
  result.insert(QStringLiteral("status"), QStringLiteral("OK"));
  result.insert(QStringLiteral("replayId"), handle->replayId);
  result.insert(QStringLiteral("queryId"), queryId);
  {
    QMutexLocker lock(&mutex_);
    handles_.insert(handle->replayId, handle);
  }
  return result;
}

QJsonObject HistoryReplayService::seek(const QString& replayId, const QString& modelId,
                                       const QString& queryId, qint64 targetNs,
                                       const QString& timelineId, const QString& mode,
                                       const std::atomic_bool& cancellation) {
  checkpoint(cancellation);
  const auto handle = find(replayId);
  if (!handle) fail(QStringLiteral("回放已关闭或已过期。"));
  QMutexLocker replayLock(&handle->mutex);
  if (handle->closed) fail(QStringLiteral("回放已关闭或已过期。"));
  if (handle->modelId != modelId || handle->queryId != queryId)
    fail(QStringLiteral("历史回放不属于当前型号或冻结查询。"));
  if (targetNs < handle->fromNs || targetNs > handle->toNs)
    fail(QStringLiteral("定位时间超出冻结查询范围。"));
  const QString selectedTimeline = timelineId.isEmpty() ? handle->timelineId : timelineId;
  if (selectedTimeline != handle->timelineId)
    fail(QStringLiteral("当前回放不支持所选时间线。"));

  HistoryReplayMoveIntent intent = HistoryReplayMoveIntent::Jump;
  if (mode == QStringLiteral("forward")) intent = HistoryReplayMoveIntent::Playback;
  else if (mode == QStringLiteral("backward")) intent = HistoryReplayMoveIntent::StepBackward;
  else if (mode != QStringLiteral("jump")) fail(QStringLiteral("历史回放移动方式无效。"));

  handle->request.currentProtocol->ensureCurrent(handle->request.protocolGeneration);
  const auto position = handle->cursor->move(selectedTimeline, targetNs, intent, cancellation);
  checkpoint(cancellation);
  handle->request.currentProtocol->ensureCurrent(handle->request.protocolGeneration);
  auto result = positionJson(*handle, position, false);
  result.insert(QStringLiteral("status"), QStringLiteral("OK"));
  result.insert(QStringLiteral("replayId"), replayId);
  result.insert(QStringLiteral("queryId"), queryId);
  return result;
}

QJsonObject HistoryReplayService::prepare(const QString& replayId, const QString& modelId,
                                          const QString& queryId, const std::atomic_bool& cancellation) {
  checkpoint(cancellation);
  const auto handle = find(replayId);
  if (!handle) fail(QStringLiteral("回放已关闭或已过期。"));
  QMutexLocker replayLock(&handle->mutex);
  checkpoint(cancellation);
  if (handle->closed) fail(QStringLiteral("回放已关闭或已过期。"));
  if (handle->modelId != modelId || handle->queryId != queryId)
    fail(QStringLiteral("历史回放不属于当前型号或冻结查询。"));
  const auto result = HistoryReplay::prepareInterval(handle->request, handle->samplesFile, handle->replayFile,
      cancellation, {}, handle->request.replayPlanCache.get());
  return {{QStringLiteral("status"), QStringLiteral("OK")},
    {QStringLiteral("queryId"), queryId}, {QStringLiteral("replayId"), replayId},
    {QStringLiteral("intervalReady"), result.value(QStringLiteral("interval_state_ready"))}};
}

QJsonObject HistoryReplayService::close(const QString& replayId, const QString& modelId,
                                       const QString& queryId) {
  std::shared_ptr<ReplayHandle> handle;
  {
    QMutexLocker lock(&mutex_);
    const auto found = handles_.find(replayId);
    if (found == handles_.end()) return {{QStringLiteral("status"), QStringLiteral("OK")},
      {QStringLiteral("queryId"), queryId}, {QStringLiteral("replayId"), replayId}, {QStringLiteral("closed"), false}};
    if (found.value()->modelId != modelId || found.value()->queryId != queryId)
      fail(QStringLiteral("历史回放不属于当前型号或冻结查询。"));
    handle = found.value();
    handles_.erase(found);
  }
  release(handle);
  return {{QStringLiteral("status"), QStringLiteral("OK")},
    {QStringLiteral("queryId"), queryId}, {QStringLiteral("replayId"), replayId}, {QStringLiteral("closed"), true}};
}

void HistoryReplayService::closeForQuery(const QString& queryId, const QString& modelId) {
  QVector<std::shared_ptr<ReplayHandle>> removed;
  {
    QMutexLocker lock(&mutex_);
    for (auto it = handles_.begin(); it != handles_.end();) {
      if (it.value()->queryId == queryId && it.value()->modelId == modelId) {
        removed.append(it.value());
        it = handles_.erase(it);
      } else {
        ++it;
      }
    }
  }
  for (const auto& handle : removed) release(handle);
}

void HistoryReplayService::clearScope(const QString& modelId) {
  QVector<std::shared_ptr<ReplayHandle>> removed;
  {
    QMutexLocker lock(&mutex_);
    for (auto it = handles_.begin(); it != handles_.end();) {
      if (it.value()->modelId == modelId) {
        removed.append(it.value());
        it = handles_.erase(it);
      } else {
        ++it;
      }
    }
  }
  for (const auto& handle : removed) release(handle);
}

std::shared_ptr<HistoryReplayService::ReplayHandle> HistoryReplayService::find(const QString& replayId) const {
  QMutexLocker lock(&mutex_);
  const auto found = handles_.constFind(replayId);
  return found == handles_.cend() ? std::shared_ptr<ReplayHandle>{} : found.value();
}

QJsonObject HistoryReplayService::positionJson(ReplayHandle& handle,
                                               const HistoryReplayPosition& position,
                                               bool includeTimelines) {
  if (position.incremental) handle.displayStore.apply(position);
  else handle.displayStore.restore(position);

  QJsonArray values;
  const auto samples = handle.displayStore.samples();
  const auto* telemetry = handle.displayStore.telemetry();
  if (samples.size() != telemetry->size())
    fail(QStringLiteral("回放全态与当前协议定义数量不一致。"));

  for (int index = 0; index < telemetry->size(); ++index) {
    const auto& definition = telemetry->definition(index);
    const auto sample = samples.at(index).toObject();
    const auto runtime = telemetry->runtimeValue(index);
    const auto identity = handle.columns.value(definition.id).toObject();
    const QString telemetryId = identity.value(QStringLiteral("telemetryId")).toString(
        definition.originalId.isEmpty() ? definition.id : definition.originalId);
    const QString quality = qualityName(runtime.quality);
    const QString enumText = sample.value(QStringLiteral("enum_text")).toString();
    const QString display = !enumText.isEmpty() ? enumText
        : sample.value(QStringLiteral("display_value")).toString(
            sample.value(QStringLiteral("engineering_value")).toString());
    values.append(QJsonObject{{QStringLiteral("variableId"), definition.id},
      {QStringLiteral("telemetryId"), telemetryId},
      {QStringLiteral("sourceId"), sample.value(QStringLiteral("session"))},
      {QStringLiteral("referenceSourceId"), identity.value(QStringLiteral("referenceSourceId"))},
      {QStringLiteral("packetId"), identity.value(QStringLiteral("packetId"))},
      {QStringLiteral("name"), identity.value(QStringLiteral("name")).toString(definition.name)},
      {QStringLiteral("unit"), identity.value(QStringLiteral("unit")).toString(definition.unit)},
      {QStringLiteral("timeNs"), sample.value(QStringLiteral("receive_ns")).isString()
          ? sample.value(QStringLiteral("receive_ns")) : QJsonValue(QString::number(position.timeNs))},
      {QStringLiteral("rawValue"), sample.value(QStringLiteral("raw_value"))},
      {QStringLiteral("engineeringValue"), sample.value(QStringLiteral("engineering_value"))},
      {QStringLiteral("displayValue"), display},
      {QStringLiteral("quality"), quality},
      {QStringLiteral("stale"), runtime.quality == DataQuality::Stale},
      {QStringLiteral("hasData"), sample.value(QStringLiteral("has_sample")).toBool()}});
  }

  QJsonObject result{{QStringLiteral("timeNs"), QString::number(position.timeNs)},
    {QStringLiteral("currentNs"), QString::number(position.timeNs)},
    {QStringLiteral("timelineId"), handle.timelineId},
    {QStringLiteral("values"), values},
    {QStringLiteral("gaps"), handle.gaps},
    {QStringLiteral("traversedGaps"), position.traversedGaps},
    {QStringLiteral("gap"), position.gap},
    {QStringLiteral("incremental"), position.incremental},
    {QStringLiteral("moveIntent"), position.moveIntent},
    {QStringLiteral("provenance"), provenanceFor(position)},
    {QStringLiteral("diagnostics"), position.diagnostics}};
  if (includeTimelines) {
    result.insert(QStringLiteral("replayId"), handle.replayId);
    result.insert(QStringLiteral("queryId"), handle.queryId);
    result.insert(QStringLiteral("fromNs"), QString::number(handle.fromNs));
    result.insert(QStringLiteral("toNs"), QString::number(handle.toNs));
    result.insert(QStringLiteral("timelines"), handle.timelines);
  }
  return result;
}

void HistoryReplayService::release(const std::shared_ptr<ReplayHandle>& handle) {
  if (!handle) return;
  QMutexLocker lock(&handle->mutex);
  if (handle->closed) return;
  handle->closed = true;
  handle->cursor.reset();
  handle->initialState.reset();
  handle->displayStore.clear();
  handle->cache.reset();
}

}  // namespace vtsuite
