#include "EventStore.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QSaveFile>
#include <QDebug>
#include <QJsonDocument>
#include <QSqlError>
#include <QSqlQuery>
#include <QUuid>
namespace vtsuite {
static void execute(QSqlQuery& q) {
  if (!q.exec()) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
}
EventStore::EventStore(const QString& directory) : directory_(directory) {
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
  QList<QPair<QString, QString>> uncertain;
  if (!q.exec("SELECT requestId,modelId FROM send_requests WHERE state='LOCAL_SENDING'")) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
  while (q.next()) uncertain.append({q.value(0).toString(), q.value(1).toString()}); q.finish();
  // A process may have died between durable intent and the UDP result. Never replay it.
  if (!q.exec("UPDATE send_requests SET state='STATE_UNCERTAIN' WHERE state='LOCAL_SENDING'"))
    throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
  for (const auto& item : uncertain) append({{"modelId", item.second}, {"source", "runtime"}, {"type", "tc.send.uncertain"}, {"status", "STATE_UNCERTAIN"}, {"severity", "warning"}, {"requestId", item.first}, {"summary", "上次运行在物理发送窗口中断，状态待确认，不会自动重发。"}});
  QFile previous(QDir(directory_).filePath("run-state.json"));
  if (previous.open(QIODevice::ReadOnly) && !QJsonDocument::fromJson(previous.readAll()).object().value("cleanShutdown").toBool()) {
    QStringList models; require(q.exec("SELECT DISTINCT modelId FROM events UNION SELECT DISTINCT modelId FROM send_requests"), "EVENT_STORE_ERROR", q.lastError().text()); while (q.next()) models << q.value(0).toString(); q.finish();
    for (const auto& id : models) append({{"modelId", id}, {"source", "runtime"}, {"type", "runtime.recovered"}, {"status", "RECOVERED"}, {"severity", "warning"}, {"summary", "检测到上次 Runtime 未正常退出；历史记录已恢复，未执行自动重发。"}});
  }
  previous.close();
  QSaveFile marker(QDir(directory_).filePath("run-state.json")); require(marker.open(QIODevice::WriteOnly), "STATE_DIRECTORY_ERROR", marker.errorString()); const auto mark = QJsonDocument(QJsonObject{{"cleanShutdown", false}, {"startedUtc", QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)}}).toJson(QJsonDocument::Compact); require(marker.write(mark) == mark.size() && marker.commit(), "STATE_DIRECTORY_ERROR", "无法保存 Runtime 运行状态。");
}
EventStore::~EventStore() {
  if (db_.isOpen()) { QSqlQuery q(db_); if (!q.exec("PRAGMA wal_checkpoint(FULL)")) qCritical() << "Event Store checkpoint failed:" << q.lastError().text(); db_.close(); }
  db_ = {}; QSqlDatabase::removeDatabase(connection_);
  QSaveFile marker(QDir(directory_).filePath("run-state.json")); const auto data = QJsonDocument(QJsonObject{{"cleanShutdown", true}, {"stoppedUtc", QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)}}).toJson(QJsonDocument::Compact); if (!marker.open(QIODevice::WriteOnly) || marker.write(data) != data.size() || !marker.commit()) qCritical() << "Runtime clean shutdown marker could not be saved.";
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
  if (f.value("before").toDouble() > 0) { sql += " AND seq<?"; args << qint64(f.value("before").toDouble()); }
  for (const auto& key : {"type", "status"}) if (!f.value(key).toString().isEmpty()) { sql += QString(" AND %1=?").arg(key); args << f.value(key).toString(); }
  const auto category = f.value("category").toString();
  if (category == "send") sql += " AND type LIKE 'tc.send.%'";
  else if (category == "business") sql += " AND (type LIKE 'tc.send.%' OR type LIKE 'tm.verdict.%' OR json_extract(body,'$.severity') IN ('warning','error'))";
  else if (category == "diagnostic") sql += " AND type NOT LIKE 'tc.send.%' AND type NOT LIKE 'tm.verdict.%' AND json_extract(body,'$.severity') NOT IN ('warning','error')";
  else if (category == "alert") sql += " AND json_extract(body,'$.severity') IN ('warning','error')";
  else if (category == "verdict") sql += " AND type LIKE 'tm.verdict.%'";
  else require(category.isEmpty() || category == "all", "INVALID_ARGUMENT", "事件分类无效。");
  if (!f.value("from").toString().isEmpty()) { sql += " AND timestampUtc>=?"; args << f.value("from").toString(); }
  if (!f.value("to").toString().isEmpty()) { sql += " AND timestampUtc<=?"; args << f.value("to").toString(); }
  const bool latest = f.value("latest").toBool(); sql += latest ? " ORDER BY seq DESC LIMIT ?" : " ORDER BY seq LIMIT ?"; args << limit;
  QSqlQuery q(db_); q.prepare(sql); for (const auto& a : args) q.addBindValue(a); execute(q);
  QJsonArray result; double cursor = f.value("after").toDouble(0);
  while (q.next()) { RequestGuard::checkpoint(); auto row = QJsonDocument::fromJson(q.value(1).toByteArray()).object(); const auto seq = q.value(0).toDouble(); cursor = qMax(cursor, seq); row["seq"] = seq; auto details = row.value("details").toObject(); if (details.contains("hex") || details.contains("commandHex")) { details.remove("hex"); details.remove("commandHex"); details.remove("parameters"); row["details"] = details; row["detailsDeferred"] = true; } if (latest) result.prepend(row); else result.append(row); }
  return {{"status", "OK"}, {"events", result}, {"cursor", cursor}, {"firstCursor", result.isEmpty() ? QJsonValue(QJsonValue::Null) : result.first().toObject().value("seq")}, {"hasMore", result.size() == limit}};
}
QJsonObject EventStore::describe(const QString& modelId, const QString& eventId) const {
  QSqlQuery q(db_); q.prepare("SELECT seq,body FROM events WHERE modelId=? AND eventId=?"); q.addBindValue(modelId); q.addBindValue(eventId); execute(q);
  require(q.next(), "EVENT_NOT_FOUND", "未找到当前型号中的事件。");
  auto e = QJsonDocument::fromJson(q.value(1).toByteArray()).object(); e["seq"] = q.value(0).toDouble(); return e;
}
QJsonObject EventStore::exportEvents(const QString& modelId, const QJsonObject& filter) const {
  const auto directory = QDir(directory_).filePath("exports"); require(QDir().mkpath(directory), "EXPORT_FAILED", "无法创建事件导出目录。");
  const auto file = QDir(directory).filePath(QUuid::createUuid().toString(QUuid::WithoutBraces) + ".jsonl"); QSaveFile output(file); require(output.open(QIODevice::WriteOnly), "EXPORT_FAILED", output.errorString());
  auto request = filter; request["limit"] = 500; request["after"] = 0; request["latest"] = false; int count = 0;
  for (;;) {
    RequestGuard::checkpoint(); const auto page = query(modelId, request);
    for (const auto& item : page.value("events").toArray()) { const auto listed = item.toObject(); const auto full = listed.value("detailsDeferred").toBool() ? describe(modelId, listed.value("eventId").toString()) : listed; const auto line = QJsonDocument(full).toJson(QJsonDocument::Compact) + '\n'; require(output.write(line) == line.size(), "EXPORT_FAILED", output.errorString()); ++count; }
    request["after"] = page.value("cursor"); if (!page.value("hasMore").toBool()) break;
  }
  RequestGuard::checkpoint(); require(output.commit(), "EXPORT_FAILED", output.errorString()); return {{"status", "OK"}, {"modelId", modelId}, {"path", file}, {"format", "jsonl"}, {"count", count}};
}
}
