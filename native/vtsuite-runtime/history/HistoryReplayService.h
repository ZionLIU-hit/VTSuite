#pragma once

#include "tm/history/HistoryQuery.h"
#include "tm/history/HistoryReplay.h"

#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QMutex>
#include <QString>

#include <atomic>
#include <memory>

namespace vtsuite {

class HistoryReplayService final {
public:
  QJsonObject open(const QString& queryId, const QString& modelId,
                   const HistoryQueryRequest& request,
                   const QJsonObject& queryManifest,
                   const QJsonObject& columns,
                   const QString& cacheRoot,
                   const std::atomic_bool& cancellation,
                   const QJsonArray& recordedGaps = {});

  QJsonObject seek(const QString& replayId, const QString& modelId,
                   const QString& queryId, qint64 targetNs,
                   const QString& timelineId, const QString& mode,
                   const std::atomic_bool& cancellation);
  QJsonObject prepare(const QString& replayId, const QString& modelId,
                      const QString& queryId, const std::atomic_bool& cancellation);

  QJsonObject close(const QString& replayId, const QString& modelId, const QString& queryId);
  void closeForQuery(const QString& queryId, const QString& modelId);
  void clearScope(const QString& modelId);

private:
  struct ReplayHandle;

  std::shared_ptr<ReplayHandle> find(const QString& replayId) const;
  static QJsonObject positionJson(ReplayHandle& handle,
                                  const HistoryReplayPosition& position,
                                  bool includeTimelines);
  static void release(const std::shared_ptr<ReplayHandle>& handle);

  mutable QMutex mutex_;
  QHash<QString, std::shared_ptr<ReplayHandle>> handles_;
};

}  // namespace vtsuite
