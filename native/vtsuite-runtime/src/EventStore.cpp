#include "EventStore.h"
#include "RuntimeError.h"
#include <QDateTime>
#include <QDir>
#include <QJsonDocument>
#include <QSqlError>
#include <QSqlQuery>
#include <QUuid>
namespace vtsuite {
static void execute(QSqlQuery& q) {
  if (!q.exec()) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
}
EventStore::EventStore(const QString& directory) {
  require(QDir().mkpath(directory), "STATE_DIRECTORY_ERROR", "无法创建 Runtime 状态目录。");
  connection_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
  db_ = QSqlDatabase::addDatabase("QSQLITE", connection_);
  db_.setDatabaseName(QDir(directory).filePath("events.sqlite"));
  require(db_.open(), "EVENT_STORE_ERROR", db_.lastError().text());
  QSqlQuery q(db_);
  for (const auto& sql : {
      "PRAGMA journal_mode=WAL", "PRAGMA synchronous=FULL", "PRAGMA busy_timeout=5000",
      "CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,eventId TEXT NOT NULL UNIQUE,modelId TEXT NOT NULL,timestampUtc TEXT NOT NULL,type TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS events_model_cursor ON events(modelId,seq)",
      "CREATE TABLE IF NOT EXISTS send_requests(requestId TEXT PRIMARY KEY,modelId TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL)"}) {
    if (!q.exec(sql)) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
  }
  // A process may have died between durable intent and the UDP result. Never replay it.
  if (!q.exec("UPDATE send_requests SET state='STATE_UNCERTAIN' WHERE state='LOCAL_SENDING'"))
    throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
}
EventStore::~EventStore() {
  if (db_.isOpen()) { QSqlQuery q(db_); q.exec("PRAGMA wal_checkpoint(FULL)"); db_.close(); }
  db_ = {}; QSqlDatabase::removeDatabase(connection_);
}
QJsonObject EventStore::append(QJsonObject e) {
  require(!e.value("modelId").toString().isEmpty(), "MODEL_REQUIRED", "事件必须关联型号。");
  e["eventId"] = QUuid::createUuid().toString(QUuid::WithoutBraces);
  e["timestampUtc"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
  if (!e.contains("severity")) e["severity"] = "info";
  QSqlQuery q(db_);
  q.prepare("INSERT INTO events(eventId,modelId,timestampUtc,type,status,body) VALUES(?,?,?,?,?,?)");
  for (const auto& key : {"eventId", "modelId", "timestampUtc", "type", "status"}) q.addBindValue(e.value(key).toString());
  q.addBindValue(QString::fromUtf8(QJsonDocument(e).toJson(QJsonDocument::Compact))); execute(q);
  e["seq"] = q.lastInsertId().toDouble(); return e;
}
QJsonObject EventStore::query(const QString& modelId, const QJsonObject& f) const {
  require(!modelId.isEmpty(), "MODEL_REQUIRED", "查询事件必须指定型号。");
  const int limit = f.value("limit").toInt(100);
  require(limit > 0 && limit <= 500, "INVALID_ARGUMENT", "事件分页 limit 必须为 1–500。");
  QString sql = "SELECT seq,body FROM events WHERE modelId=? AND seq>?";
  QList<QVariant> args{modelId, qint64(f.value("after").toDouble(0))};
  for (const auto& key : {"type", "status"}) if (!f.value(key).toString().isEmpty()) { sql += QString(" AND %1=?").arg(key); args << f.value(key).toString(); }
  if (!f.value("from").toString().isEmpty()) { sql += " AND timestampUtc>=?"; args << f.value("from").toString(); }
  if (!f.value("to").toString().isEmpty()) { sql += " AND timestampUtc<=?"; args << f.value("to").toString(); }
  sql += " ORDER BY seq LIMIT ?"; args << limit;
  QSqlQuery q(db_); q.prepare(sql); for (const auto& a : args) q.addBindValue(a); execute(q);
  QJsonArray result; double cursor = f.value("after").toDouble(0);
  while (q.next()) { auto row = QJsonDocument::fromJson(q.value(1).toByteArray()).object(); cursor = q.value(0).toDouble(); row["seq"] = cursor; result.append(row); }
  return {{"status", "OK"}, {"events", result}, {"cursor", cursor}, {"hasMore", result.size() == limit}};
}
QJsonObject EventStore::describe(const QString& modelId, const QString& eventId) const {
  QSqlQuery q(db_); q.prepare("SELECT seq,body FROM events WHERE modelId=? AND eventId=?"); q.addBindValue(modelId); q.addBindValue(eventId); execute(q);
  require(q.next(), "EVENT_NOT_FOUND", "未找到当前型号中的事件。");
  auto e = QJsonDocument::fromJson(q.value(1).toByteArray()).object(); e["seq"] = q.value(0).toDouble(); return e;
}
}
