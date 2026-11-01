#include "EventStore.h"
#include "RequestGuard.h"
#include "RuntimeError.h"
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QTemporaryDir>
#include <QTest>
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
