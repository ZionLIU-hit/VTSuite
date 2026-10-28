#pragma once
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
  QJsonObject describe(const QString& modelId, const QString& eventId) const;
  QJsonObject exportEvents(const QString& modelId, const QJsonObject& filter) const;
  QSqlDatabase& database() { return db_; }
private:
  QSqlDatabase db_;
  QString connection_;
  QString directory_;
};
}
