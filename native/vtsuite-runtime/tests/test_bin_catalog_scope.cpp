#include "RuntimeError.h"
#include "TcService.h"
#include <QDir>
#include <QFile>
#include <QTemporaryDir>
#include <QTest>

using namespace vtsuite;

namespace {
QJsonObject source(const QString& id, const QString& path, const QString& type = "directory") {
  return {{"modelId", "demo"}, {"id", id}, {"absolutePath", path},
          {"type", type}, {"resourceKind", "command_library"}};
}
QJsonObject query(TcService& service, const QJsonArray& sources, const QString& method,
                  QJsonObject args = {}) {
  args["modelId"] = "demo";
  args["scope"] = QJsonObject{{"modelId", "demo"}, {"sources", sources}};
  return service.call("tc.bin." + method, args);
}
bool writeBin(const QString& path) {
  QFile file(path);
  return QDir().mkpath(QFileInfo(path).path()) && file.open(QIODevice::WriteOnly)
      && file.write("test") == 4;
}
}

class BinCatalogScopeTest : public QObject {
  Q_OBJECT
private slots:
  void staleIdsAreNotActionable() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library");
    const auto removed = temp.filePath("removed.bin");
    QVERIFY(writeBin(removed));
    QVERIFY(writeBin(root + "/a/first.bin"));
    QVERIFY(writeBin(root + "/a/child/second.bin"));
    QVERIFY(writeBin(root + "/ab/third.bin"));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test");
    const auto library = source("library", root);
    const auto old = source("old", removed, "file");
    const auto oldId = ResourceScope::id("old", "");
    const auto id = ResourceScope::id("library", "a/first.bin");
    query(service, {old, library}, "workset.openFile", {{"resourceId", oldId}});
    query(service, {old, library}, "workset.openFile", {{"resourceId", id}});
    // A removed registration must never turn into a selectable dummy folder.
    for (const auto& method : {"workset.list", "workset.refresh"}) {
      const auto opened = query(service, {library}, method, {{"limit", 1}});
      QCOMPARE(opened.value("total").toInt(), 1);
      QCOMPARE(opened.value("items").toArray().at(0).toObject().value("resourceId").toString(), id);
      QVERIFY(opened.value("nextOffset").isNull());
    }
    try {
      query(service, {library}, "describe", {{"resourceId", oldId}});
      QFAIL("Cross-scope resource accepted");
    } catch (const RuntimeError& error) {
      QCOMPARE(error.code, QStringLiteral("MODEL_SCOPE_DENIED"));
    }
    const auto page = query(service, {library}, "list",
        {{"folder", QString(root + "/a/").replace('/', '\\')}, {"limit", 1}});
    QCOMPARE(page.value("total").toInt(), 2);
    QCOMPARE(page.value("nextOffset").toInt(), 1);
    QCOMPARE(page.value("openedTotal").toInt(), 1);
    QCOMPARE(page.value("catalogTotal").toInt(), 3);
    QCOMPARE(page.value("folders").toArray().size(), 3);
    QCOMPARE(page.value("payloadsRead").toInt(-1), 0);
    QCOMPARE(query(service, {library}, "list", {{"folder", temp.filePath("unregistered")}})
      .value("total").toInt(-1), 0);
    const auto filtered = query(service, {library}, "list",
        {{"query", "third"}, {"openedOnly", true}});
    QCOMPARE(filtered.value("total").toInt(-1), 0);
    QCOMPARE(filtered.value("folders").toArray().size(), 1);
    QCOMPARE(filtered.value("openedTotal").toInt(), 1);
    QCOMPARE(filtered.value("catalogTotal").toInt(), 1);
    // Switching to a more specific registration must not duplicate the file.
    const auto named = source("named", root + "/a/first.bin", "file");
    const auto alias = ResourceScope::id("named", "");
    const auto precise = query(service, {library, named}, "list", {{"openedOnly", true}});
    QCOMPARE(precise.value("total").toInt(), 1);
    QCOMPARE(precise.value("items").toArray().at(0).toObject().value("resourceId").toString(), alias);
    query(service, {library, named}, "workset.remove", {{"resourceId", alias}});
    QCOMPARE(query(service, {library, named}, "list").value("openedTotal").toInt(-1), 0);
    QCOMPARE(query(service, {old, library}, "list").value("openedTotal").toInt(-1), 1);
    QVERIFY(QFileInfo::exists(removed));
  }

  void worksetDoesNotEnumerateUnloadedFiles() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library");
    QVERIFY(writeBin(root + "/a/one.bin"));
    QVERIFY(writeBin(root + "/a/two.bin"));
    QVERIFY(writeBin(root + "/ab/third.bin"));
    // A full crawl would exceed the directory depth limit of 12.
    QVERIFY(writeBin(root + QStringLiteral("/d").repeated(14) + "/unrelated.bin"));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test");
    const auto library = source("library", root);
    QJsonObject args{{"openedOnly", true}, {"limit", 1}};
    QCOMPARE(query(service, {library}, "list", args).value("total").toInt(-1), 0);
    query(service, {library}, "workset.openDirectory", {{"resourceId", ResourceScope::id("library", "a")}});
    const auto first = query(service, {library}, "list", args);
    QCOMPARE(first.value("total").toInt(), 2);
    QCOMPARE(first.value("folders").toArray().size(), 1);
    QCOMPARE(first.value("folders").toArray().first().toObject().value("count").toInt(), 2);
    QCOMPARE(first.value("nextOffset").toInt(), 1);
    QCOMPARE(first.value("payloadsRead").toInt(-1), 0);
    args["query"] = "two";
    const auto second = query(service, {library}, "list", args);
    QCOMPARE(second.value("total").toInt(), 1);
    QCOMPARE(second.value("items").toArray().first().toObject().value("name").toString(), QString("two.bin"));
    args["folder"] = root + "/ab";
    QCOMPARE(query(service, {library}, "list", args).value("total").toInt(-1), 0);
    query(service, {library}, "workset.clear");
    QVERIFY(query(service, {library}, "list", args).value("folders").toArray().isEmpty());
    QVERIFY(QFileInfo::exists(root + "/a/one.bin"));
  }

  void multiWordSearchCountsRowsBeforePaging() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library");
    const auto library = source("library", root);
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test");
    for (int i = 0; i < 3; ++i) {
      const auto name = QStringLiteral("demo%1.bin").arg(i);
      QVERIFY(writeBin(root + "/" + name));
      const auto id = ResourceScope::id("library", name);
      const auto hash = query(service, {library}, "verify", {{"resourceId", id}}).value("payloadHash");
      const QJsonObject metadata{{"commandCode", QStringLiteral("TC%1").arg(i)}, {"category", "A组"},
                                 {"commandName", i == 1 ? "状态" : "温度"}, {"reviewedHash", hash}};
      query(service, {library}, "metadata.update", {{"resourceId", id}, {"metadata", metadata}});
      query(service, {library}, "workset.openFile", {{"resourceId", id}});
    }
    for (const auto& method : {"list", "workset.list", "workset.refresh"}) {
      QJsonObject args{{"openedOnly", true}, {"limit", 1}, {"query", "  温度　tc   a组\tBIN "}};
      const auto first = query(service, {library}, method, args);
      QCOMPARE(first.value("total").toInt(), 2);
      QCOMPARE(first.value("items").toArray().size(), 1);
      QCOMPARE(first.value("nextOffset").toInt(), 1);
      args["offset"] = 1;
      const auto last = query(service, {library}, method, args);
      QCOMPARE(last.value("total").toInt(), 2);
      QVERIFY(last.value("nextOffset").isNull());
      QCOMPARE(last.value("items").toArray().size(), 1);
      QVERIFY(last.value("items") != first.value("items"));
      args["query"] = "温度 TC1";
      QCOMPARE(query(service, {library}, method, args).value("total").toInt(-1), 0);
    }
  }

  void directorySummariesHaveIndependentPages() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library");
    for (int i = 0; i < 201; ++i)
      QVERIFY(writeBin(root + "/" + QString::number(i) + "/command.bin"));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test");
    const auto library = source("library", root);
    const auto first = query(service, {library}, "list", {{"limit", 1}});
    QCOMPARE(first.value("folders").toArray().size(), 200);
    QCOMPARE(first.value("folderNextOffset").toInt(), 200);
    const auto last = query(service, {library}, "list", {{"folderOffset", 200}, {"limit", 1}});
    QVERIFY(last.value("folderNextOffset").isNull());
    QCOMPARE(last.value("folders").toArray().size(), 1);
    QCOMPARE(last.value("folders").toArray().at(0).toObject().value("count").toInt(), 1);
    QCOMPARE(last.value("items"), first.value("items"));
  }
};
QTEST_GUILESS_MAIN(BinCatalogScopeTest)
#include "test_bin_catalog_scope.moc"
