#pragma once
#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QSqlDatabase>
#include <functional>
namespace vtsuite {
class EventStore final {
public:
  enum class Access { Writer, Snapshot };
  explicit EventStore(const QString& directory, Access access = Access::Writer);
  bool rememberExport(const QJsonObject& result);
  ~EventStore();
  QJsonObject append(QJsonObject event);
  void finishSend(const QString& modelId, const QString& requestId, const QString& state,
                  const QJsonObject& record, const std::function<void()>& appendEvent);
  void markSendUncertain(const QString& modelId, const QString& requestId, QJsonObject& record,
                         const QString& message, const QString& source, const QJsonObject& recordingContext = {});
  QJsonObject query(const QString& modelId, const QJsonObject& filter) const;
  QJsonObject clearDisplay(const QString& modelId, bool sendOnly = false);
  QJsonObject describe(const QString& modelId, const QString& eventId) const;
  QJsonObject exportOptions(const QString& modelId, const QJsonObject& scope) const;
  QJsonObject exportEvents(const QString& modelId, const QJsonObject& filter, const QJsonObject& scope);
  // Omitted cancellations cannot advance an event subscriber's append cursor.
  void invalidatePendingSend(const QString& modelId) { ++cancelRevisions_[modelId]; }
  QSqlDatabase& database() { return db_; }
private:
  QHash<QString, qint64> cancelRevisions_;
  QSqlDatabase db_;
  QString connection_;
  QString directory_;
  Access access_;
};
}
