#include "EventStore.h"
#include <QScopeGuard>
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
#include <QRegularExpression>
namespace vtsuite {
static void execute(QSqlQuery& q) {
  if (!q.exec()) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
}
static bool invalidWindowsFileName(const QString& name) {
  const QString invalid = QStringLiteral("<>:\"|?*");
  for (const auto character : name) if (character.unicode() < 0x20 || invalid.contains(character)) return true;
  return false;
}
EventStore::EventStore(const QString& directory, Access access) : directory_(directory), access_(access) {
  require(QDir().mkpath(directory), "STATE_DIRECTORY_ERROR", "无法创建 Runtime 状态目录。");
  connection_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
  db_ = QSqlDatabase::addDatabase("QSQLITE", connection_);
  db_.setDatabaseName(QDir(directory).filePath("events.sqlite"));
  if (access_ == Access::Snapshot) db_.setConnectOptions("QSQLITE_OPEN_READONLY;QSQLITE_BUSY_TIMEOUT=1000");
  if (!db_.open()) {
    const auto error = db_.lastError().text();
    db_ = {}; QSqlDatabase::removeDatabase(connection_);
    throw RuntimeError("EVENT_STORE_ERROR", error);
  }
  // Opening a reader must never run crash recovery, checkpoint WAL or mark the runtime clean.
  if (access_ == Access::Snapshot) return;
  QSqlQuery q(db_);
  require(q.exec("CREATE TABLE IF NOT EXISTS event_display_boundary(modelId TEXT PRIMARY KEY, seq INTEGER NOT NULL)"), "EVENT_STORE_ERROR", q.lastError().text());
  require(q.exec("CREATE TABLE IF NOT EXISTS send_display_boundary(modelId TEXT PRIMARY KEY, seq INTEGER NOT NULL)"), "EVENT_STORE_ERROR", q.lastError().text());
  for (const auto& sql : {
      "PRAGMA journal_mode=WAL", "PRAGMA synchronous=FULL", "PRAGMA busy_timeout=5000",
      "CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,eventId TEXT NOT NULL UNIQUE,modelId TEXT NOT NULL,timestampUtc TEXT NOT NULL,type TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS events_model_cursor ON events(modelId,seq)",
      "CREATE TABLE IF NOT EXISTS event_export_destinations(modelId TEXT PRIMARY KEY,sourceId TEXT NOT NULL,relativePath TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS send_requests(requestId TEXT PRIMARY KEY,modelId TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL)"}) {
    if (!q.exec(sql)) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
  }
  QList<QPair<QString, QString>> uncertain;
  if (!q.exec("SELECT requestId,modelId FROM send_requests WHERE state='LOCAL_SENDING'")) throw RuntimeError("EVENT_STORE_ERROR", q.lastError().text());
  while (q.next()) uncertain.append({q.value(0).toString(), q.value(1).toString()}); q.finish();
  for (const auto& [requestId, modelId] : uncertain) {
    q.prepare("SELECT body FROM send_requests WHERE requestId=? AND state='LOCAL_SENDING'");
    q.addBindValue(requestId);
    execute(q);
    if (!q.next()) continue;
    auto record = QJsonDocument::fromJson(q.value(0).toByteArray()).object();
    q.finish();
    markSendUncertain(modelId, requestId, record,
      QStringLiteral("上次运行在物理发送窗口中断，状态待确认，不会自动重发。"), QStringLiteral("runtime"));
  }
  QFile previous(QDir(directory_).filePath("run-state.json"));
  QJsonValue cleanShutdown;
  if (previous.open(QIODevice::ReadOnly)) {
    cleanShutdown = QJsonDocument::fromJson(previous.readAll()).object().value("cleanShutdown");
    previous.close();
  }
  if (cleanShutdown.isBool() && !cleanShutdown.toBool()) {
    QStringList models; require(q.exec("SELECT DISTINCT modelId FROM events UNION SELECT DISTINCT modelId FROM send_requests"), "EVENT_STORE_ERROR", q.lastError().text()); while (q.next()) models << q.value(0).toString(); q.finish();
    for (const auto& id : models) append({{"modelId", id}, {"source", "runtime"}, {"type", "runtime.recovered"}, {"status", "RECOVERED"}, {"severity", "warning"}, {"summary", "检测到上次 Runtime 未正常退出；历史记录已恢复，未执行自动重发。"}});
  }
  QSaveFile marker(QDir(directory_).filePath("run-state.json")); require(marker.open(QIODevice::WriteOnly), "STATE_DIRECTORY_ERROR", marker.errorString()); const auto mark = QJsonDocument(QJsonObject{{"cleanShutdown", false}, {"startedUtc", QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)}}).toJson(QJsonDocument::Compact); require(marker.write(mark) == mark.size() && marker.commit(), "STATE_DIRECTORY_ERROR", "无法保存 Runtime 运行状态。");
}
EventStore::~EventStore() {
  if (access_ == Access::Snapshot) {
    db_.close();
    db_ = {}; QSqlDatabase::removeDatabase(connection_);
    return;
  }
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
  require(q.numRowsAffected() == 1, "EVENT_STORE_ERROR", "事件未能写入。");
  e["seq"] = q.lastInsertId().toDouble(); return e;
}
void EventStore::finishSend(const QString& modelId, const QString& requestId, const QString& state,
                            const QJsonObject& record, const std::function<void()>& appendEvent) {
  // The pre-write journal is already durable. Only the result and its matching
  // audit event belong in this transaction. Never replace a terminal receipt.
  require(db_.transaction(), "STATE_STORE_ERROR", "无法持久化发送结果。");
  try {
    QSqlQuery q(db_);
    q.prepare("UPDATE send_requests SET state=?,body=? WHERE requestId=? AND modelId=? AND state='LOCAL_SENDING'");
    q.addBindValue(state);
    q.addBindValue(QString::fromUtf8(QJsonDocument(record).toJson(QJsonDocument::Compact)));
    q.addBindValue(requestId);
    q.addBindValue(modelId);
    require(q.exec() && q.numRowsAffected() == 1, "STATE_STORE_ERROR", "发送状态未能写入。");
    appendEvent();
    require(db_.commit(), "STATE_STORE_ERROR", "发送结果提交失败。");
  } catch (...) {
    db_.rollback();
    throw;
  }
}
void EventStore::markSendUncertain(const QString& modelId, const QString& requestId, QJsonObject& record,
                                   const QString& message, const QString& source, const QJsonObject& recordingContext) {
  record["state"] = "STATE_UNCERTAIN";
  record["errorCode"] = "STATE_UNCERTAIN";
  record["error"] = message;
  record["deviceResult"] = "UNKNOWN";
  // Never publish the private approval binding or the original dispatch input.
  QJsonObject details{{"requestId", requestId}};
  for (const auto* key : {"commandName", "commandId", "target", "targetType", "payloadHash", "semantics",
                          "hex", "commandHex", "review_layout", "parameters", "vtcControl", "vtcNode", "bNumber",
                          "datagramCount", "datagramSizes", "bytesWritten", "sentAtNs", "sentMonotonicNs",
                          "error", "errorCode", "causeCode", "deviceResult"})
    if (record.contains(key)) details[key] = record.value(key);
  if (!recordingContext.isEmpty()) details["recordingContext"] = recordingContext;
  QJsonObject alert{{"modelId", modelId}, {"source", source}, {"type", "tc.send.uncertain"},
                    {"status", "STATE_UNCERTAIN"}, {"severity", "warning"}, {"requestId", requestId},
                    {"summary", message}};
  const auto correlation = record.value("correlation").toObject();
  for (const auto* key : {"runId", "stepId"}) {
    const auto id = record.contains(key) ? record.value(key) : correlation.value(key);
    if (id.isString()) { alert[key] = id; details[key] = id; }
  }
  alert["details"] = details;
  finishSend(modelId, requestId, QStringLiteral("STATE_UNCERTAIN"), record, [&] { append(alert); });
}
QJsonObject EventStore::clearDisplay(const QString& modelId, bool sendOnly) {
  require(!modelId.isEmpty(), "MODEL_REQUIRED", "清空显示必须指定型号。");
  QSqlQuery q(db_);
  if (!sendOnly) {
    // Preserve the pre-upgrade cutoff for the independent command log.
    q.prepare("INSERT OR IGNORE INTO send_display_boundary(modelId,seq) SELECT ?,COALESCE((SELECT seq FROM event_display_boundary WHERE modelId=?),0)");
    q.addBindValue(modelId); q.addBindValue(modelId); execute(q);
  }
  q.prepare(sendOnly
    ? "INSERT OR REPLACE INTO send_display_boundary(modelId,seq) SELECT ?,COALESCE(MAX(seq),0) FROM events WHERE modelId=?"
    : "INSERT OR REPLACE INTO event_display_boundary(modelId,seq) SELECT ?,COALESCE(MAX(seq),0) FROM events WHERE modelId=?");
  q.addBindValue(modelId); q.addBindValue(modelId); execute(q);
  return {{"status","OK"}};
}
static QString categoryCondition(const QString& category) {
  // Classify stored event types at read time, including rows from older builds.
  const auto send = QStringLiteral("type LIKE 'tc.send.%'");
  // A runner abnormality can be a diagnostic mirror of a published verdict.
  // Keep it in diagnostics, without merging distinct alarm/recovery cycles.
  const auto testingAbnormal = QStringLiteral(
    "(type='test.run.abnormal' AND COALESCE(json_extract(body,'$.details.verdict_event_id'),'')='')");
  const auto verdict = QStringLiteral(
    "(type LIKE 'tm.verdict.%' OR (%1 AND json_extract(body,'$.details.code') "
    "IN ('PROCESS_MONITOR_ALARM','EXPECTATION_TIMEOUT','POST_MONITOR_TIMEOUT')))").arg(testingAbnormal);
  const auto receptionOrRecordingFault = QStringLiteral(
    "type IN ('tm.source.startFailed','tm.source.interrupted','tm.recording.failed')");
  const auto business = QStringLiteral("(%1 OR %2 OR %3 OR %4 OR type='report.exported')").arg(send, verdict, receptionOrRecordingFault, testingAbnormal);
  if (category.isEmpty() || category == "all" || category == "business") return business;
  if (category == "send") return send;
  if (category == "verdict") return verdict;
  if (category == "diagnostic") return QStringLiteral("NOT ") + business;
  if (category == "alert") return QStringLiteral(
    "(%1 OR %4 OR ((%2 OR %3) AND (json_extract(body,'$.severity') IN ('warning','error') "
    "OR status IN ('STATE_UNCERTAIN','LOCAL_SEND_FAILED','RULE_FAILED','STEP_FAILED') "
    "OR type IN ('tc.send.uncertain','tc.send.failed') OR type LIKE 'tm.verdict.alarm%' "
    "OR json_extract(body,'$.details.event_class')='ALARM')))")
    .arg(receptionOrRecordingFault, send, verdict, testingAbnormal);
  throw RuntimeError("INVALID_ARGUMENT", "事件分类无效。");
}
QJsonObject EventStore::query(const QString& modelId, const QJsonObject& f) const {
  require(!modelId.isEmpty(), "MODEL_REQUIRED", "查询事件必须指定型号。");
  const int limit = f.value("limit").toInt(100);
  require(limit > 0 && limit <= 500, "INVALID_ARGUMENT", "事件分页 limit 必须为 1–500。");
  QString sql = "SELECT seq,body FROM events WHERE modelId=? AND seq>?";
  QList<QVariant> args{modelId, qint64(f.value("after").toDouble(0))};
  qint64 boundary = 0;
  if (!f.value("includeCleared").toBool()) {
    QSqlQuery cleared(db_);
    if (f.value("sendOnly").toBool() && f.value("category").toString() == "send") {
      cleared.prepare("SELECT COALESCE((SELECT seq FROM send_display_boundary WHERE modelId=?),(SELECT seq FROM event_display_boundary WHERE modelId=?),0)");
      cleared.addBindValue(modelId);
    } else {
      cleared.prepare("SELECT seq FROM event_display_boundary WHERE modelId=?");
    }
    cleared.addBindValue(modelId); execute(cleared);
    if (cleared.next()) boundary = cleared.value(0).toLongLong();
    sql += " AND seq>?"; args << boundary;
  }
  if (f.value("before").toDouble() > 0) { sql += " AND seq<?"; args << qint64(f.value("before").toDouble()); }
  for (const auto& key : {"type", "status"}) if (!f.value(key).toString().isEmpty()) { sql += QString(" AND %1=?").arg(key); args << f.value(key).toString(); }
  sql += QStringLiteral(" AND ") + categoryCondition(f.value("category").toString());
  // A cancelled, never-authorized request is not a send. Apply before pagination
  // so query, subscribe and JSONL agree, including requests from earlier releases.
  sql += QStringLiteral(
    " AND NOT (type='tc.send.cancelled' AND status='CANCELLED')"
    " AND NOT (type='tc.send.requested' AND status='PENDING_AUTH' AND EXISTS ("
    "SELECT 1 FROM send_requests sr WHERE sr.requestId=json_extract(events.body,'$.requestId') "
    "AND sr.modelId=events.modelId AND sr.state='CANCELLED'))");
  if (f.contains("sentFromNs") || f.contains("sentToNs")) {
    bool fromOk = false, toOk = false;
    const auto from = f.value("sentFromNs").toString().toLongLong(&fromOk);
    const auto to = f.value("sentToNs").toString().toLongLong(&toOk);
    require(fromOk && toOk && from >= 0 && from <= to, "INVALID_ARGUMENT", "请提供有效的发令时间区间。");
    // Filter before paging, even when persistence was delayed. Legacy event timestamps
    // are UTC ISODateWithMs. Keep the conversion integral to preserve both endpoints.
    sql += QStringLiteral(
      " AND type LIKE 'tc.send.%' AND status='LOCAL_UDP_WRITTEN'"
      " AND (CASE WHEN length(json_extract(body,'$.details.sentAtNs')) BETWEEN 16 AND 19"
      " AND json_extract(body,'$.details.sentAtNs') NOT GLOB '*[^0-9]*'"
      " THEN CAST(json_extract(body,'$.details.sentAtNs') AS INTEGER)"
      " ELSE CAST(strftime('%s',timestampUtc) AS INTEGER)*1000000000"
      " + CAST(substr(timestampUtc,21,3) AS INTEGER)*1000000 END) BETWEEN ? AND ?");
    args << from << to;
  }
  if (!f.value("from").toString().isEmpty()) { sql += " AND timestampUtc>=?"; args << f.value("from").toString(); }
  if (!f.value("to").toString().isEmpty()) { sql += " AND timestampUtc<=?"; args << f.value("to").toString(); }
  const bool latest = f.value("latest").toBool(); sql += latest ? " ORDER BY seq DESC LIMIT ?" : " ORDER BY seq LIMIT ?"; args << limit;
  QSqlQuery q(db_); q.prepare(sql); for (const auto& a : args) q.addBindValue(a); execute(q);
  QJsonArray result; double cursor = f.value("after").toDouble(0);
  while (q.next()) {
    RequestGuard::checkpoint();
    auto row = QJsonDocument::fromJson(q.value(1).toByteArray()).object();
    const auto seq = q.value(0).toDouble();
    cursor = qMax(cursor, seq);
    row["seq"] = seq;
    auto details = row.value("details").toObject();
    if (details.contains("hex") || details.contains("commandHex")) {
      // Bound the list payload even for large datagrams. describe/export
      // always retain the complete immutable send-time record.
      const auto code = details.value("commandHex").toString().simplified().remove(' ');
      if (!code.isEmpty()) {
        details["commandHexPreview"] = QString::fromLatin1(QByteArray::fromHex(code.left(64).toLatin1()).toHex(' ')).toUpper();
        details["commandHexTruncated"] = code.size() > 64;
      }
      details.remove("hex");
      details.remove("commandHex");
      details.remove("parameters");
      details.remove("review_layout");
      row["details"] = details;
      row["detailsDeferred"] = true;
    }
    if (latest) result.prepend(row);
    else result.append(row);
  }
  return {{"status", "OK"}, {"events", result}, {"cancelRevision", double(cancelRevisions_.value(modelId))}, {"cursor", cursor}, {"firstCursor", result.isEmpty() ? QJsonValue(QJsonValue::Null) : result.first().toObject().value("seq")}, {"hasMore", result.size() == limit}, {"displayBoundary", double(boundary)}};
}
QJsonObject EventStore::describe(const QString& modelId, const QString& eventId) const {
  QSqlQuery q(db_); q.prepare("SELECT seq,body FROM events WHERE modelId=? AND eventId=?"); q.addBindValue(modelId); q.addBindValue(eventId); execute(q);
  require(q.next(), "EVENT_NOT_FOUND", "未找到当前型号中的事件。");
  auto e = QJsonDocument::fromJson(q.value(1).toByteArray()).object(); e["seq"] = q.value(0).toDouble(); return e;
}
static QJsonArray dataDestinations(const QString& modelId, const QJsonObject& scope) {
  require(scope.value("modelId").toString() == modelId, "MODEL_SCOPE_DENIED", "事件不属于当前授权型号。");
  QJsonArray result;
  for (const auto& value : scope.value("sources").toArray()) {
    const auto source = value.toObject();
    if (source.value("type").toString() != "directory" || source.value("category").toString() != QStringLiteral("试验数据")) continue;
    const auto absolutePath = source.value("absolutePath").toString();
    if (source.value("modelId").toString() != modelId || source.value("id").toString().isEmpty() || absolutePath.isEmpty() || !QDir(absolutePath).exists()) continue;
    result.append(QJsonObject{{"sourceId", source.value("id")}, {"path", absolutePath}, {"displayName", source.value("displayName")}});
  }
  return result;
}
QJsonObject EventStore::exportOptions(const QString& modelId, const QJsonObject& scope) const {
  const auto choices = dataDestinations(modelId, scope);
  QJsonObject preferred;
  QSqlQuery q(db_); q.prepare("SELECT sourceId,relativePath FROM event_export_destinations WHERE modelId=?"); q.addBindValue(modelId); execute(q);
  if (q.next()) {
    const auto sourceId = q.value(0).toString();
    for (const auto& row : choices) if (row.toObject().value("sourceId").toString() == sourceId) { preferred = row.toObject(); preferred["relativePath"] = q.value(1).toString(); break; }
  }
  QJsonObject standard;
  const auto rootPath = scope.value("rootPath").toString();
  if (!rootPath.isEmpty()) {
    const auto dataPath = QDir(rootPath).filePath(QStringLiteral("数据"));
    for (const auto& row : choices) if (QDir::cleanPath(row.toObject().value("path").toString()).compare(QDir::cleanPath(dataPath), Qt::CaseInsensitive) == 0) { standard = row.toObject(); break; }
  }
  QJsonObject defaultDestination = !preferred.isEmpty() ? preferred : !standard.isEmpty() ? standard : choices.size() == 1 ? choices.first().toObject() : QJsonObject{};
  return {{"status", "OK"}, {"destinations", choices}, {"default", defaultDestination.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(defaultDestination)}};
}
QJsonObject EventStore::exportEvents(const QString& modelId, const QJsonObject& filter, const QJsonObject& scope) {
  const auto destination = filter.value("destination").toObject();
  const auto sourceId = destination.value("sourceId").toString(), relativeDirectory = destination.value("relativePath").toString();
  const auto fileName = filter.value("fileName").toString();
  const auto choices = dataDestinations(modelId, scope);
  QJsonObject source;
  for (const auto& row : choices) if (row.toObject().value("sourceId").toString() == sourceId) { source = row.toObject(); break; }
  require(!source.isEmpty(), "EXPORT_SOURCE_UNAVAILABLE", "目标目录不是当前型号有效的“试验数据”来源，或已取消登记。");
  require(!fileName.isEmpty() && QFileInfo(fileName).fileName() == fileName && !fileName.contains(QLatin1Char('/')) && !fileName.contains(QLatin1Char('\\')) && fileName.endsWith(QStringLiteral(".jsonl"), Qt::CaseInsensitive), "INVALID_EXPORT_FILENAME", "请输入有效的 JSONL 文件名。");
  require(!relativeDirectory.startsWith(QLatin1Char('/')) && !relativeDirectory.startsWith(QLatin1Char('\\')) && !QFileInfo(relativeDirectory).isAbsolute(), "INVALID_EXPORT_PATH", "导出子目录必须相对于已登记的数据来源。");
  const auto cleanRelative = QDir::cleanPath(relativeDirectory);
  const auto savedRelative = cleanRelative == QStringLiteral(".") || cleanRelative.isEmpty() ? QStringLiteral("") : cleanRelative;
  require(!QRegularExpression(QStringLiteral("(^|[/\\\\])\\.\\.?([/\\\\]|$)")).match(relativeDirectory).hasMatch(), "INVALID_EXPORT_PATH", "导出位置只能使用已登记来源内的相对目录。");
  require(!invalidWindowsFileName(fileName) && !fileName.endsWith(QLatin1Char('.')) && !fileName.endsWith(QLatin1Char(' ')), "INVALID_EXPORT_FILENAME", "文件名含有系统不支持的字符。");
  const auto base = source.value("path").toString();
  const auto directory = cleanRelative == QStringLiteral(".") || cleanRelative.isEmpty() ? base : QDir(base).filePath(cleanRelative);
  require(QDir().mkpath(directory), "EXPORT_FAILED", "无法创建已选择的数据目录；没有改用其他位置。");
  const auto file = QDir(directory).filePath(fileName);
  require(!QFileInfo::exists(file), "EXPORT_FILE_EXISTS", "目标文件已存在，不会覆盖。");
  QSaveFile output(file); output.setDirectWriteFallback(false); require(output.open(QIODevice::WriteOnly), "EXPORT_FAILED", output.errorString());
  // Hold a consistent SQLite read snapshot for all pages including deferred details.
  require(db_.transaction(), "EVENT_STORE_ERROR", db_.lastError().text());
  auto rollback = qScopeGuard([&] { db_.rollback(); });
  auto request = filter; request["includeCleared"] = true; request["limit"] = 500; request["after"] = 0; request["latest"] = false; int count = 0;
  for (;;) {
    RequestGuard::checkpoint(); const auto page = query(modelId, request);
    for (const auto& item : page.value("events").toArray()) { const auto listed = item.toObject(); const auto full = listed.value("detailsDeferred").toBool() ? describe(modelId, listed.value("eventId").toString()) : listed; const auto line = QJsonDocument(full).toJson(QJsonDocument::Compact) + '\n'; require(output.write(line) == line.size(), "EXPORT_FAILED", output.errorString()); ++count; }
    request["after"] = page.value("cursor"); if (!page.value("hasMore").toBool()) break;
  }
  require(db_.commit(), "EVENT_STORE_ERROR", db_.lastError().text());
  rollback.dismiss();
  RequestGuard::checkpoint();
  require(output.commit(), "EXPORT_FAILED", output.errorString());
  QJsonObject result{{"status", "OK"}, {"modelId", modelId}, {"sourceId", sourceId}, {"relativePath", savedRelative},
                     {"path", file}, {"format", "jsonl"}, {"count", count}};
  if (access_ == Access::Writer) result["destinationRemembered"] = rememberExport(result);
  return result;
}

bool EventStore::rememberExport(const QJsonObject& result) {
  QSqlQuery remember(db_);
  remember.prepare("INSERT INTO event_export_destinations(modelId,sourceId,relativePath) VALUES(?,?,?) "
                   "ON CONFLICT(modelId) DO UPDATE SET sourceId=excluded.sourceId,relativePath=excluded.relativePath");
  for (const auto* key : {"modelId", "sourceId", "relativePath"}) remember.addBindValue(result.value(key).toString());
  return remember.exec();
}
}
