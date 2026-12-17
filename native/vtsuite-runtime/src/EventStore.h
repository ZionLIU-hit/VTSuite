#pragma once
#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QSqlDatabase>
namespace vtsuite {
class EventStore final {
public:
  explicit EventStore(const QString& directory);
  ~EventStore();
  QJsonObject append(QJsonObject event);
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
};
}
