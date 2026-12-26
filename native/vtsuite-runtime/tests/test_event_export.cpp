#include "EventStore.h"
#include "RequestGuard.h"
#include "RuntimeError.h"
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QMap>
#include <QTemporaryDir>
#include <QTest>
#include <QSqlQuery>
#include <atomic>
#include <memory>
using namespace vtsuite;
class EventExportTest final : public QObject {
  Q_OBJECT
  static QJsonObject makeScope(const QString& model, const QString& root, const QString& data, const QString& outside) {
    return {{"modelId", model}, {"rootPath", root}, {"sources", QJsonArray{
      QJsonObject{{"id", "data-source"}, {"modelId", model}, {"resourceKind", "unspecified"}, {"type", "directory"}, {"category", "试验数据"}, {"displayName", "数据"}, {"absolutePath", data}},
      QJsonObject{{"id", "outside-source"}, {"modelId", model}, {"resourceKind", "unspecified"}, {"type", "directory"}, {"category", "试验数据"}, {"displayName", "外部数据"}, {"absolutePath", outside}},
      QJsonObject{{"id", "protocol-source"}, {"modelId", model}, {"resourceKind", "tc_protocol"}, {"type", "directory"}, {"category", "协议与配置"}, {"displayName", "协议"}, {"absolutePath", root}}
    }}};
  }
private slots:
  void snapshotDoesNotRecoverLiveSendsOrBlockWrites() {
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const auto root = tmp.filePath("model"), data = tmp.filePath("model/data"), dir = tmp.filePath("runtime");
    QVERIFY(QDir().mkpath(data));
    const auto scope = makeScope("m", root, data, tmp.path());
    EventStore writer(dir);
    QSqlQuery q(writer.database());
    QVERIFY(q.exec("INSERT INTO send_requests VALUES('pending','m','LOCAL_SENDING','{}')"));
    EventStore reader(dir, EventStore::Access::Snapshot);
    QVERIFY(q.exec("SELECT state FROM send_requests WHERE requestId='pending'"));
    QVERIFY(q.next());
    QCOMPARE(q.value(0).toString(), QString("LOCAL_SENDING"));
    q.finish();
    const auto count = [&] {
      QSqlQuery rows(reader.database());
      return rows.exec("SELECT count(*) FROM events") && rows.next() ? rows.value(0).toInt() : -1;
    };
    QVERIFY(reader.database().transaction());
    const int before = count();
    QVERIFY(before >= 0);
    writer.append({{"modelId","m"},{"type","tc.send.written"},{"status","LOCAL_UDP_WRITTEN"}});
    QCOMPARE(count(), before);
    QVERIFY(reader.database().commit());
    QCOMPARE(count(), before + 1);
    const auto result = reader.exportEvents("m", {{"category","send"},{"destination",QJsonObject{{"sourceId","data-source"}}},{"fileName","snapshot.jsonl"}}, scope);
    QCOMPARE(result.value("count").toInt(), 1);
    QVERIFY(!result.value("destinationRemembered").toBool());
    QVERIFY(writer.rememberExport(result));
  }

  void writtenCommandsBySendTimeBeforePaging() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore store(temp.filePath("runtime"));
    const qint64 start = 1700000000123456789LL;
    const auto add = [&](qint64 ns, QString model="m", QString status="LOCAL_UDP_WRITTEN") {
      QJsonObject details{{"commandName","测试指令"}};
      if (ns) details["sentAtNs"] = QString::number(ns);
      return store.append({{"modelId",model},{"type","tc.send.udpWritten"},{"status",status},{"details",details}});
    };
    add(start-1);
    const auto last = add(start+2);
    add(start, "other");
    add(start, "m", "LOCAL_SEND_FAILED");
    const auto first = add(start);
    const auto middle = add(start+1);
    add(start+3);
    store.clearDisplay("m", false);
    QJsonObject filter{{"sentFromNs",QString::number(start)},{"sentToNs",QString::number(start+2)},
      {"includeCleared",true},{"category","send"},{"limit",2}};
    const auto page = store.query("m",filter);
    const auto rows = page["events"].toArray();
    QCOMPARE(rows.size(),2);
    QCOMPARE(rows.first().toObject()["eventId"],last["eventId"]);
    QCOMPARE(rows.last().toObject()["eventId"],first["eventId"]);
    filter["after"] = page["cursor"];
    const auto rest = store.query("m",filter)["events"].toArray();
    QCOMPARE(rest.size(),1);
    QCOMPARE(rest.first().toObject()["eventId"],middle["eventId"]);
    const auto old = add(0);
    const auto legacyNs = QString::number(QDateTime::fromString(old["timestampUtc"].toString(),Qt::ISODateWithMs).toMSecsSinceEpoch()*1000000LL);
    const auto legacy = store.query("m",{{"sentFromNs",legacyNs},{"sentToNs",legacyNs}})["events"].toArray();
    QCOMPARE(legacy.size(),1);
    QCOMPARE(legacy.first().toObject()["eventId"],old["eventId"]);
    const auto malformed = add(42, "legacy");
    const auto fallback = QString::number(QDateTime::fromString(malformed["timestampUtc"].toString(),Qt::ISODateWithMs).toMSecsSinceEpoch()*1000000LL);
    QCOMPARE(store.query("legacy",{{"sentFromNs",fallback},{"sentToNs",fallback}})["events"].toArray().size(),1);
    filter["sentToNs"] = QString::number(start-1);
    QVERIFY_EXCEPTION_THROWN(store.query("m",filter),RuntimeError);
  }
  void testVerdictTimelineFiltersBeforePagingAndKeepsDiagnosticMirrors() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore events(temp.filePath("runtime"));
    const auto add = [&](const QString& type, const QString& status, QJsonObject details) {
      return events.append({{"modelId","m"},{"source","testing"},{"runId","r"},{"type",type},
        {"status",status},{"severity","info"},{"details",details}});
    };
    const QJsonObject evidence{{"criteria", QJsonArray{QJsonObject{{"telemetry_id","A"},{"actual_value",0}}}}};
    const QJsonObject alarm{{"rule_name","电压"},{"event_id","edge-1"},{"evidence",evidence}};
    add("tm.verdict.alarm_started", "ALARM_STARTED", alarm);
    const auto mirror = add("test.run.abnormal", "ALARM", {{"code","PROCESS_MONITOR_ALARM"},{"verdict_event_id","edge-1"}});
    add("tm.verdict.alarm_recovered", "ALARM_RECOVERED", {{"rule_name","电压"},{"related_event_id","edge-1"}});
    add("tm.verdict.alarm_started", "ALARM_STARTED", {{"rule_name","电压"},{"event_id","edge-2"}});
    add("tm.verdict.step_passed", "STEP_PASSED", {{"test_monitor_scope","STEP"},{"evidence",evidence}});
    add("tm.verdict.step_failed", "STEP_FAILED", {{"test_monitor_scope","STEP"}});
    add("test.run.abnormal", "ALARM", {{"code","PROCESS_MONITOR_ALARM"}});
    add("test.run.abnormal", "ALARM", {{"code","TELEMETRY_INTERRUPTION"}});
    const auto rows = [&](const QString& category, int limit = 100, int after = 0) {
      return events.query("m", {{"category",category},{"limit",limit},{"after",after}}).value("events").toArray();
    };
    QCOMPARE(rows("business").size(), 7);
    QCOMPARE(rows("diagnostic").size(), 1);
    QCOMPARE(rows("diagnostic").first().toObject()["eventId"], mirror["eventId"]);
    const auto verdicts = rows("verdict");
    QCOMPARE(verdicts.size(), 6);
    QCOMPARE(verdicts.at(0).toObject().value("details").toObject(), alarm);
    QCOMPARE(verdicts.at(3).toObject().value("details").toObject().value("evidence").toObject(), evidence);
    QCOMPARE(rows("send").size(), 0);
    QCOMPARE(rows("alert").size(), 6);
    const auto page = rows("alert", 2);
    QCOMPARE(page.last().toObject().value("status").toString(), QString("ALARM_RECOVERED"));
    QCOMPARE(rows("alert", 1, page.last().toObject().value("seq").toInt()).first().toObject()
      .value("details").toObject().value("event_id").toString(), QString("edge-2"));
  }
  void cancelledBeforeAuthorizationIsNotASend() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore events(temp.filePath("runtime"));
    const QJsonObject requested{{"modelId","m"},{"requestId","first"},{"type","tc.send.requested"},{"status","PENDING_AUTH"}};
    events.append(requested);
    QCOMPARE(events.query("m", {}).value("events").toArray().size(), 1);
    QSqlQuery q(events.database());
    QVERIFY(q.exec("INSERT INTO send_requests VALUES('first','m','CANCELLED','{}')"));
    events.invalidatePendingSend("m");
    const auto empty = events.query("m", {});
    QCOMPARE(empty.value("cancelRevision").toInt(), 1);
    QCOMPARE(empty.value("events").toArray().size(), 0);
    events.append({{"modelId","m"},{"requestId","first"},{"type","tc.send.cancelled"},{"status","CANCELLED"}});
    events.append({{"modelId","m"},{"requestId","second"},{"type","tc.send.failed"},{"status","LOCAL_SEND_FAILED"}});
    events.append({{"modelId","m"},{"requestId","third"},{"type","tc.send.authorization"},{"status","AUTH_REJECTED"}});
    const auto page = events.query("m", {{"category","send"},{"limit",1}}).value("events").toArray();
    QCOMPARE(page.size(), 1);
    QCOMPARE(page.first().toObject().value("requestId").toString(), QString("second"));
    const auto scope = makeScope("m", temp.path(), temp.path(), temp.path());
    const auto result = events.exportEvents("m", {{"category","send"}, {"destination", QJsonObject{{"sourceId","data-source"}}},
                                               {"fileName","commands.jsonl"}}, scope);
    QCOMPARE(result.value("count").toInt(), 2);
    QFile file(result.value("path").toString());
    QVERIFY(file.open(QIODevice::ReadOnly));
    QVERIFY(!file.readAll().contains("first"));
  }

  void separateDisplayBoundariesDoNotEraseEvents() {
    QTemporaryDir temp;
    EventStore events(temp.filePath("runtime"));
    const QJsonObject sends{{"category","send"},{"sendOnly",true}};
    const QJsonObject all{{"category","business"}};
    const auto count = [&](QJsonObject filter) { return events.query("m", filter).value("events").toArray().size(); };
    const QJsonObject sent{{"modelId","m"},{"type","tc.send.udpWritten"},{"status","LOCAL_UDP_WRITTEN"}};
    events.append(sent);
    events.clearDisplay("m");
    QCOMPARE(count(sends), 1);
    QCOMPARE(count(all), 0);
    events.append(sent);
    events.clearDisplay("m", true);
    QCOMPARE(count(sends), 0);
    QCOMPARE(count(all), 1);
    events.append(sent);
    QCOMPARE(count(sends), 1);
    QCOMPARE(count(all), 2);
    QCOMPARE(count({{"category","send"},{"includeCleared",true}}), 3);
  }

  void sendListShowsBoundedCommandPreviewWithOriginalDetail() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    EventStore events(temp.filePath("runtime"));
    const auto code = QStringLiteral("AF ").repeated(32) + "01";
    const QJsonObject details{{"commandId", "C1"}, {"commandName", "Test"}, {"hex", "11 " + code}, {"commandHex", code}};
    const auto original = events.append({{"modelId", "model-a"}, {"type", "tc.send.udpWritten"},
      {"status", "LOCAL_UDP_WRITTEN"}, {"details", details}});
    const auto page = events.query("model-a", {{"category", "send"}});
    const auto row = page.value("events").toArray().first().toObject();
    const auto preview = row.value("details").toObject();
    QVERIFY(row.value("detailsDeferred").toBool());
    QCOMPARE(preview.value("commandHexPreview").toString(), code.left(95));
    QVERIFY(preview.value("commandHexTruncated").toBool());
    QVERIFY(!preview.contains("commandHex") && !preview.contains("hex"));
    QCOMPARE(events.describe("model-a",original.value("eventId").toString()).value("details").toObject(), details);
  }
  void classifiesLegacyRowsByEventTypeInPagesAndExport() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto scope = makeScope("model-a", temp.path(), temp.path(), temp.path());
    EventStore events(temp.filePath("runtime"));
    const auto add = [&events](const QString& type, const QString& severity, const QString& status = "OK") {
      events.append({{"modelId", "model-a"}, {"type", type}, {"severity", severity}, {"status", status}});
    };
    add("runtime.recovered", "warning", "RECOVERED");
    add("tc.send.requested", "info");
    add("runtime.started", "info");
    add("tc.send.uncertain", "info", "STATE_UNCERTAIN");
    add("ipc.reconnected", "error");
    add("tm.verdict.alarm_started", "warning");
    add("plugin.loaded", "warning");
    add("tm.source.interrupted", "info", "FAILED");
    add("runtime.stopped", "error");
    add("tm.recording.failed", "error");
    add("tc.protocol.loaded", "warning");
    add("test.run.started", "info", "EXECUTE");
    add("test.run.abnormal", "warning", "ALARM");
    add("test.run.finished", "warning", "FAIL");
    const QStringList business{"tc.send.requested","tc.send.uncertain","tm.verdict.alarm_started","tm.source.interrupted","tm.recording.failed","test.run.abnormal"};
    const QMap<QString, QStringList> expected = {
      {"all", business}, {"business", business},
      {"send", {"tc.send.requested","tc.send.uncertain"}},
      {"verdict", {"tm.verdict.alarm_started"}},
      {"alert", {"tc.send.uncertain","tm.verdict.alarm_started","tm.source.interrupted","tm.recording.failed","test.run.abnormal"}},
      {"diagnostic", {"runtime.recovered","runtime.started","ipc.reconnected","plugin.loaded","runtime.stopped","tc.protocol.loaded","test.run.started","test.run.finished"}}
    };
    const auto types = [](const QJsonArray& rows) {
      QStringList result;
      for (const auto& row : rows) result << row.toObject().value("type").toString();
      return result;
    };
    QCOMPARE(types(events.query("model-a", {}).value("events").toArray()), business);
    for (auto it = expected.cbegin(); it != expected.cend(); ++it) {
      const auto category = it.key();
      const auto latest = events.query("model-a", {{"category", category}, {"latest", true}, {"limit", 1}});
      QCOMPARE(types(latest.value("events").toArray()), QStringList{it.value().last()});
      const auto history = events.query("model-a", {{"category", category}, {"latest", true}, {"before", latest.value("firstCursor")}});
      QCOMPARE(types(history.value("events").toArray()), it.value().mid(0, it.value().size() - 1));
      const auto exported = events.exportEvents("model-a", {{"category", category},
        {"destination", QJsonObject{{"sourceId", "data-source"}}}, {"fileName", category + ".jsonl"}}, scope);
      QFile file(exported.value("path").toString());
      QVERIFY(file.open(QIODevice::ReadOnly));
      QJsonArray rows;
      while (!file.atEnd()) rows.append(QJsonDocument::fromJson(file.readLine()).object());
      QCOMPARE(types(rows), it.value());
    }
  }
  void exportsAllFilteredPagesAndFullEventDetailsToSelectedModelDataSource() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto root = temp.filePath("model"), data = QDir(root).filePath("数据"), outside = temp.filePath("external-data");
    QVERIFY(QDir().mkpath(data)); QVERIFY(QDir().mkpath(outside));
    const auto scope = makeScope("model-a", root, data, outside);
    EventStore events(temp.filePath("runtime"));
    for (int i = 0; i < 505; ++i) events.append({{"modelId", "model-a"}, {"source", "runtime"}, {"type", "tc.send.written"}, {"status", "LOCAL_UDP_WRITTEN"}, {"summary", QString("发送事件 %1").arg(i)}, {"details", QJsonObject{{"commandHex", QString("AABB%1").arg(i)}, {"parameters", QJsonObject{{"input", i}}}}}});
    events.append({{"modelId", "model-b"}, {"source", "runtime"}, {"type", "tc.send.written"}, {"status", "LOCAL_UDP_WRITTEN"}, {"summary", "其他型号事件"}});
    const auto choices = events.exportOptions("model-a", scope);
    QCOMPARE(choices.value("destinations").toArray().size(), 2);
    QCOMPARE(choices.value("default").toObject().value("sourceId").toString(), QStringLiteral("data-source"));
    auto token = std::make_shared<std::atomic_bool>(false); RequestGuard guard(token, 0);
    const auto exported = events.exportEvents("model-a", {{"category", "send"}, {"destination", QJsonObject{{"sourceId", "outside-source"}, {"relativePath", "事件记录"}}}, {"fileName", "型号A_事件记录_20261029_120000.jsonl"}}, scope);
    QCOMPARE(exported.value("status").toString(), QStringLiteral("OK")); QCOMPARE(exported.value("count").toInt(), 505);
    const auto path = exported.value("path").toString(); QVERIFY(path.startsWith(outside));
    QFile file(path); QVERIFY(file.open(QIODevice::ReadOnly)); const auto lines = file.readAll().split('\n'); QCOMPARE(lines.size(), 506); QVERIFY(lines.last().isEmpty());
    const auto last = QJsonDocument::fromJson(lines.at(504)).object(); QCOMPARE(last.value("modelId").toString(), QStringLiteral("model-a")); QCOMPARE(last.value("details").toObject().value("commandHex").toString(), QStringLiteral("AABB504"));
    const auto remembered = events.exportOptions("model-a", scope).value("default").toObject(); QCOMPARE(remembered.value("sourceId").toString(), QStringLiteral("outside-source")); QCOMPARE(remembered.value("relativePath").toString(), QStringLiteral("事件记录"));
  }
  void rejectsWrongModelCategoryTraversalAndExistingFilesWithoutFallbackOrOverwrite() {
    QTemporaryDir temp; QVERIFY(temp.isValid());
    const auto root = temp.filePath("model"), data = QDir(root).filePath("数据"), outside = temp.filePath("external-data");
    QVERIFY(QDir().mkpath(data)); QVERIFY(QDir().mkpath(outside)); EventStore events(temp.filePath("runtime"));
    auto token = std::make_shared<std::atomic_bool>(false); RequestGuard guard(token, 0);
    const auto scope = makeScope("model-a", root, data, outside);
    const auto rejects = [&](const QJsonObject& destination, const QString& name, const QString& code) {
      try { events.exportEvents("model-a", {{"category", "send"}, {"destination", destination}, {"fileName", name}}, scope); QFAIL("Invalid event export destination unexpectedly succeeded."); }
      catch (const RuntimeError& e) { QCOMPARE(e.code, code); }
    };
    rejects({{"sourceId", "protocol-source"}, {"relativePath", ""}}, "bad.jsonl", "EXPORT_SOURCE_UNAVAILABLE");
    rejects({{"sourceId", "removed-source"}, {"relativePath", ""}}, "bad.jsonl", "EXPORT_SOURCE_UNAVAILABLE");
    rejects({{"sourceId", "data-source"}, {"relativePath", "..\\escape"}}, "bad.jsonl", "INVALID_EXPORT_PATH");
    auto wrongScope = makeScope("model-b", temp.filePath("model-b"), data, outside);
    try { events.exportEvents("model-a", {{"category", "send"}, {"destination", QJsonObject{{"sourceId", "data-source"}}}, {"fileName", "bad.jsonl"}}, wrongScope); QFAIL("Wrong model scope unexpectedly succeeded."); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, QStringLiteral("MODEL_SCOPE_DENIED")); }
    const auto existing = QDir(data).filePath("already.jsonl"); { QFile file(existing); QVERIFY(file.open(QIODevice::WriteOnly)); QCOMPARE(file.write("keep"), qint64(4)); }
    rejects({{"sourceId", "data-source"}, {"relativePath", ""}}, "already.jsonl", "EXPORT_FILE_EXISTS");
    QFile file(existing); QVERIFY(file.open(QIODevice::ReadOnly)); QCOMPARE(file.readAll(), QByteArray("keep"));
    QCOMPARE(QDir(temp.path()).entryList(QDir::Dirs | QDir::NoDotAndDotDot).size(), 3);
  }
};
QTEST_GUILESS_MAIN(EventExportTest)
#include "test_event_export.moc"
