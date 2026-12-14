#pragma once

#include <QCache>
#include <QJsonArray>
#include <QJsonObject>
#include <QMutex>
#include <QString>
#include <QStringList>
#include <QHash>
#include <memory>
#include <atomic>
#include "history/HistoryServiceContext.h"
#include "history/HistoryQuery.h"
#include "history/HistoryReplayService.h"

class HistoryReplayCursor;
namespace VtmPlot { struct PlotDataSet; }

namespace vtsuite {

// Query handles pin immutable SQLite recording bounds and share them between
// table, plot, export and replay reads.
class HistoryService final {
public:
  QJsonObject call(const QString& method, const QJsonObject& parameters,
                   const std::shared_ptr<std::atomic_bool>& cancellation,
                   const HistoryCallContext& context = {});
  void clearScope(const QString& scopeId);

private:
  struct QueryHandle {
    QString id;
    QString scopeId;
    QString modelId;
    QString recordingDirectory;
    QString descriptorPath;
    QStringList variableIds;
    qint64 fromNs = 0;
    qint64 toNs = 0;
    qint64 toExclusiveNs = 0;
    qint64 totalRows = 0;
    bool totalRowsKnown = false;
    bool hasSamples = false;
    QString sampling = QStringLiteral("raw");
    QJsonArray sourceIds;
    QJsonArray frozenBounds;
    QJsonObject columns;
    QJsonObject manifest;
    HistoryQueryRequest request;
    std::shared_ptr<void> cacheOwner;
    qint64 openedAtMs = 0;
  };

  mutable QMutex mutex_;
  QHash<QString, QueryHandle> queries_;
  std::weak_ptr<HistoryCurrentProtocol> catalogProtocol_;
  quint64 catalogGeneration_ = 0;
  QList<qsizetype> catalogOrder_;
  QCache<QByteArray, QJsonObject> viewports_{16 * 1024 * 1024};
  HistoryReplayService replayService_;
  QJsonObject plot(const QueryHandle& handle, const QJsonObject& parameters,
                   const QString& queryId,
                   const std::shared_ptr<std::atomic_bool>& cancellation);
};

}
