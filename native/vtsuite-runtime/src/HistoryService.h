#pragma once

#include <QJsonObject>
#include <QMutex>
#include <QString>
#include <QHash>
#include <memory>
#include <atomic>

namespace vtsuite {

// Oracle reads remain outside the live telemetry model. Query handles only pin
// frozen source bounds and metadata in memory. Oracle sample payloads stay in
// Oracle and credentials are supplied per request.
class HistoryService final {
public:
  QJsonObject call(const QString& method, const QJsonObject& parameters,
                   const std::shared_ptr<std::atomic_bool>& cancellation);
  void clearScope(const QString& scopeId);

private:
  struct QueryHandle {
    QString id;
    QString scopeId;
    QString connectionIdentity;
    QString sourceType;
    QStringList variableIds;
    qint64 fromNs = 0;
    qint64 toNs = 0;
    QJsonObject manifest;
    qint64 openedAtMs = 0;
  };

  mutable QMutex mutex_;
  QHash<QString, QueryHandle> queries_;
  QJsonObject plot(const QueryHandle& handle, const QJsonObject& parameters,
                   const QString& queryId,
                   const std::shared_ptr<std::atomic_bool>& cancellation);
};

}
