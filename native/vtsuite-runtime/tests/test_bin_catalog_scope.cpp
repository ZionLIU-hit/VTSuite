#include "RuntimeError.h"
#include "ProtocolCommit.h"
#include <future>
#include "TcService.h"
#include "core/CommandSetService.h"
#include <QCoreApplication>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QTemporaryDir>
#include <QSqlQuery>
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
bool writeIndex(const QString& directory, const QString& relative, int function, const QString& node = "VXWORK") {
  const QJsonObject control{{"function_id", function}, {"interface_id", 2}, {"unit_id", 0}, {"node", node}};
  const QJsonObject binding{{"sunwise_control", control}, {"name", "example"},
                            {"sha256", fileVersion(directory + "/" + relative)}};
  const QJsonObject entry{{"main_control_binding", binding}, {"binary_payload_semantics", "command_payload"},
                          {"resource_id", "SW_TEST"}};
  const auto data = QJsonDocument(QJsonObject{{"schema_version", "1.0"},
                                              {"bins", QJsonObject{{relative, entry}}}}).toJson();
  QFile file(directory + "/bin-settings.json");
  return file.open(QIODevice::WriteOnly) && file.write(data) == data.size();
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
  void metadataInitialLoad() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    vtc::BinSettingsStore settings;
    vtc::BinWorksetStore workset;
    QString error = "stale";
    QVERIFY(settings.configure(temp.path(), &error));
    QVERIFY(error.isEmpty());
    error = "stale";
    QVERIFY(workset.configure(temp.filePath("bin-workset.json"), &error));
    QVERIFY(error.isEmpty());
    QVERIFY(!QFileInfo::exists(settings.filePath()));
    QVERIFY(!QFileInfo::exists(workset.filePath()));
    QVERIFY(settings.setTargetType("example.bin", "standard"));
    QVERIFY(settings.save());
    QVERIFY(workset.addSelection("file", "example.bin"));
    QVERIFY(workset.addExclusion("other"));
    QVERIFY(workset.save());
    QVERIFY(settings.load());
    QVERIFY(workset.load());
    QCOMPARE(settings.targetType("example.bin"), "standard");
    QVERIFY(workset.containsSelection("file", "example.bin"));
    QCOMPARE(workset.exclusions(), QStringList{"other"});
  }

  void metadataFailure_data() {
    QTest::addColumn<QByteArray>("bytes");
    QTest::addColumn<bool>("parseError");
    QTest::newRow("malformed") << QByteArray("{") << true;
    QTest::newRow("array") << QByteArray("[]") << true;
    QTest::newRow("old-schema") << QByteArray(R"({"schema_version":"0.9","bins":{},"selections":[],"exclusions":[]})") << false;
    QTest::newRow("invalid-fields") << QByteArray(R"({"schema_version":"1.0","bins":[],"selections":{},"exclusions":[]})") << false;
  }

  void metadataFailure() {
    QFETCH(QByteArray, bytes);
    QFETCH(bool, parseError);
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    vtc::BinSettingsStore settings;
    vtc::BinWorksetStore workset;
    QVERIFY(settings.configure(temp.path()));
    QVERIFY(workset.configure(temp.filePath("bin-workset.json")));
    auto check = [&](auto &store, const QString &expected) {
      QFile file(store.filePath());
      QVERIFY(file.open(QIODevice::WriteOnly));
      QCOMPARE(file.write(bytes), bytes.size());
      file.close();
      QString error;
      QVERIFY(!store.load(&error));
      QVERIFY2(error.startsWith(expected), qPrintable(error));
      QCOMPARE(store.loadError(), error);
      QString saveError;
      QVERIFY(!store.save(&saveError));
      QCOMPARE(saveError, error);
      QVERIFY(file.open(QIODevice::ReadOnly));
      QCOMPARE(file.readAll(), bytes);
    };
    check(settings, parseError ? "BIN 设置文件无效：" : "BIN 目标设置文件格式不受支持。");
    check(workset, parseError ? "BIN 工作集文件无效：" : "BIN 工作集文件格式不受支持。");
  }

  void metadataServiceRetryAfterRepair() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto workset = temp.filePath("bin-workset.json");
    const auto settings = temp.filePath("bin-settings.json");
    auto replace = [](const QString &path, const QByteArray &bytes) {
      QFile file(path);
      return file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size();
    };
    QVERIFY(replace(workset, "{"));
    QVERIFY(replace(settings, "[]"));
    const auto originalWorkset = fileVersion(workset), originalSettings = fileVersion(settings);
    vtc::CommandCatalog catalog;
    vtc::CommandSetService service;
    auto configure = [&] { service.configure(&catalog, temp.filePath("catalog.json"), temp.path(), temp.path()); };
    configure();
    QString code, error;
    QVERIFY(!service.clearCurrentManualBinWorkset(&code, &error));
    QCOMPARE(code, "BIN_WORKSET_INVALID");
    QVERIFY(!service.removeTargetSettings({"example.bin"}, &error));
    QCOMPARE(error, service.binSettingsError());
    QCOMPARE(fileVersion(workset), originalWorkset);
    QCOMPARE(fileVersion(settings), originalSettings);

    // Repair and reload one file at a time. Failed settings cannot block a workset reset.
    QVERIFY(replace(workset, R"({"schema_version":"1.0","selections":[{"type":"file","path":"example.bin"}],"exclusions":[]})"));
    QVERIFY(service.clearCurrentManualBinWorkset(&code, &error));
    QCOMPARE(fileVersion(settings), originalSettings);
    vtc::BinWorksetStore cleared;
    QVERIFY(cleared.configure(workset));
    QVERIFY(cleared.selections().isEmpty());
    QVERIFY(replace(settings, R"({"schema_version":"1.0","bins":{"example.bin":{"target_type":"standard"}}})"));
    configure();
    QVERIFY(service.binSettingsError().isEmpty());
    QVERIFY(service.removeTargetSettings({"example.bin"}, &error));
    vtc::BinSettingsStore repaired;
    QVERIFY(repaired.configure(temp.path()));
    QVERIFY(!repaired.contains("example.bin"));
  }

  void metadataPermissionDenied() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    vtc::BinSettingsStore settings;
    vtc::BinWorksetStore workset;
    QVERIFY(settings.configure(temp.path()));
    QVERIFY(workset.configure(temp.filePath("bin-workset.json")));
    auto check = [&](auto &store) {
      QFile file(store.filePath());
      QVERIFY(file.open(QIODevice::WriteOnly));
      QCOMPARE(file.write("original"), 8);
      file.close();
      // Deny reads while the parent directory still permits replacement via QSaveFile.
      QVERIFY(file.setPermissions(QFileDevice::WriteOwner));
      if (file.open(QIODevice::ReadOnly)) {
        file.close();
        QVERIFY(file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner));
        QSKIP("This filesystem or account cannot deny read access via mode bits");
      }
      const auto expected = file.errorString();
      QVERIFY(!store.load());
      QCOMPARE(store.loadError(), expected);
      QVERIFY(!store.save());
      QVERIFY(file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner));
      QVERIFY(file.open(QIODevice::ReadOnly));
      QCOMPARE(file.readAll(), QByteArray("original"));
    };
    check(settings);
    check(workset);
  }

  void fileListingPreservesConflictsAndSpecificOwners() {
    QTemporaryDir temp;
    const auto file = temp.filePath("file.bin");
    QVERIFY(writeBin(file));
    const auto first = source("first", file, "file");
    auto alias = source("alias", file, "file");
    const auto list = [&] {
      const QJsonObject scope{{"modelId","demo"},{"sources",QJsonArray{first,alias,source("folder",temp.path())}}};
      return ResourceScope(QJsonObject{{"modelId","demo"},{"scope",scope}}).enumerate({"bin"}, {}, 0, {}, "command_library");
    };
    QCOMPARE(list().size(), 1);
    QCOMPARE(list().first().toObject().value("sourceId").toString(), QString("first"));
    alias["resourceKind"] = "tm_protocol";
    QVERIFY(list().isEmpty());
  }
  void protocolCommitSerializesEditors() {
    QTemporaryDir temp;
    const auto file = temp.filePath("test.json");
    const auto version = commitProtocol(file, "{}");
    auto save = [&](const QByteArray& bytes) {
      try { return commitProtocol(file, bytes, version); }
      catch (const RuntimeError& e) { return e.code; }
    };
    auto tc = std::async(std::launch::async, save, QByteArray("{\"tc\":1}"));
    auto tm = std::async(std::launch::async, save, QByteArray("{\"tm\":1}"));
    const auto a = tc.get(), b = tm.get(), current = fileVersion(file);
    QVERIFY((a == current && b == "VERSION_CONFLICT") || (a == "VERSION_CONFLICT" && b == current));
    try { commitProtocol(file, "{}"); QFAIL("overwrote a save-as destination"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, "RESOURCE_EXISTS"); }
    {
      RequestGuard guard(std::make_shared<std::atomic_bool>(true), 0);
      QCOMPARE(save("{}"), "REQUEST_CANCELLED");
    }
    QCOMPARE(fileVersion(file), current);
  }

  void managedMetadataRecoversFromBothWriteFailures() {
    QTemporaryDir temp;
    const auto state = temp.filePath("state"), dir = state + "/models/demo";
    QVERIFY(QDir().mkpath(dir + "/generated"));
    vtc::CommandCatalog catalog;
    vtc::CommandDefinition command;
    command.commandId = "synthetic";
    command.name = "fixture";
    catalog.upsert(command);
    vtc::ArtifactService service(&catalog, dir + "/generated-catalog.json", dir + "/generated");
    QJsonObject created;
    QString error;
    QVERIFY2(service.createBinary("test", "command", "synthetic", "example", "fixture", &created, &error), qPrintable(error));
    const auto registry = catalog.binaryContext().registryPath();
    const auto original = fileVersion(registry);
    const auto file = created.value("path").toString();
    QVERIFY(QFileInfo(file).isFile());
    const QJsonArray sources{source("artifact", file, "file")};
    const auto id = ResourceScope::id("artifact", "");
    const auto noSend = [](const QByteArray&, const QString&, quint16, QString*) -> qint64 {
      qFatal("Unexpected datagram during metadata repair");
    };
    const auto read = [&](TcService& tc) {
      return query(tc, sources, "metadata.get", {{"resourceId", id}});
    };
    const auto write = [&](TcService& tc) {
      return query(tc, sources, "metadata.update", {{"resourceId", id},
        {"metadata", QJsonObject{{"targetType", "dynamics"}, {"payloadSemantics", "full_datagram"}}}});
    };
    {
      EventStore events(state);
      TcService tc(state, events, "offline", noSend);
      const auto before = read(tc);
      QVERIFY(before.value("managedArtifact").toBool());
      // A directory occupying the registry filename fails on Windows and
      // Linux alike, including elevated CI accounts.
      QVERIFY(QFile::rename(registry, registry + ".saved"));
      QVERIFY(QDir().mkdir(registry));
      try { write(tc); QFAIL("reported success despite a blocked registry"); }
      catch (const RuntimeError& e) { QCOMPARE(e.code, "ARTIFACT_METADATA_SAVE_FAILED"); }
      QVERIFY(QDir().rmdir(registry));
      QVERIFY(QFile::rename(registry + ".saved", registry));
      QCOMPARE(fileVersion(registry), original);
      QCOMPARE(read(tc).value("metadata"), before.value("metadata"));
      QSqlQuery q(events.database());
      QVERIFY(q.exec("CREATE TEMP TRIGGER fail_index BEFORE INSERT ON tc_state WHEN NEW.key LIKE 'bin-meta:%' "
                     "BEGIN SELECT RAISE(ABORT, 'index unavailable'); END"));
      try { write(tc); QFAIL("reported success despite a blocked index"); }
      catch (const RuntimeError& e) { QCOMPARE(e.code, "ARTIFACT_METADATA_PENDING"); }
      QVERIFY(fileVersion(registry) != original);
      QVERIFY(q.exec("DROP TRIGGER fail_index"));
    }
    EventStore events(state);
    TcService tc(state, events, "offline", noSend);
    const auto metadata = read(tc).value("metadata").toObject();
    QCOMPARE(metadata.value("targetType").toString(), "dynamics");
    QCOMPARE(metadata.value("payloadSemantics").toString(), "full_datagram");
    QSqlQuery q(events.database());
    QVERIFY(q.exec("SELECT body FROM tc_state WHERE modelId='demo' AND key='bin-metadata-intent'"));
    QVERIFY(q.next());
    QCOMPARE(q.value(0).toString(), "{}");
    QVERIFY(q.exec("SELECT COUNT(*) FROM tc_state WHERE modelId='demo' AND key LIKE 'bin-meta:%'"));
    QVERIFY(q.next());
    QCOMPARE(q.value(0).toInt(), 1);
  }

  void registrationResumesAfterFailure() {
    QTemporaryDir temp;
    const auto dir = temp.filePath("bins"), state = temp.filePath("state");
    const QJsonArray sources{source("src", dir)};
    const QString operationId(64, QChar('a'));
    const auto noSend = [](const QByteArray&, const QString&, quint16, QString*) -> qint64 {
      qFatal("Unexpected datagram during offline recovery");
    };
    QJsonArray rows;
    for (auto name : {"a.bin", "b.bin"}) {
      const auto file = dir + "/" + name;
      QVERIFY(writeBin(file));
      rows.append(QJsonObject{{"path", file}, {"sha256", fileVersion(file)}});
    }
    auto batch = [&](TcService& tc, int offset) {
      const auto id = ResourceScope::id("src", offset ? "b.bin" : "a.bin");
      const QJsonObject row{{"resourceId", id}, {"payloadSemantics", "command_payload"}};
      return query(tc, sources, "workset.openBatch", {{"rows", QJsonArray{row}},
        {"registrationId", operationId}, {"registrationOffset", offset}});
    };
    auto progress = [&](TcService& tc) {
      return tc.call("tc.operation.result", {{"operationId", operationId}, {"modelId", "demo"},
        {"scope", QJsonObject{{"modelId", "demo"}, {"sources", sources}}}}).value("registeredCount").toInt();
    };
    {
      EventStore events(state);
      TcService tc(state, events, "offline", noSend);
      QSqlQuery insert(events.database());
      QVERIFY(insert.prepare("INSERT INTO tc_state(modelId,key,body) VALUES('demo',?,?)"));
      insert.addBindValue("artifact-operation:" + operationId);
      insert.addBindValue(QString::fromUtf8(QJsonDocument(QJsonObject{{"state", "COMPLETE"},
        {"rows", rows}, {"listKey", "files"}}).toJson()));
      QVERIFY(insert.exec());
      QCOMPARE(batch(tc, 0).value("status").toString(), "OK");
      QFile changed(dir + "/b.bin");
      QVERIFY(changed.open(QIODevice::Append));
      QCOMPARE(changed.write("!"), qint64(1));
      changed.close();
      try { batch(tc, 1); QFAIL("registered a changed BIN"); }
      catch (const RuntimeError& e) { QCOMPARE(e.code, "RESOURCE_CHANGED"); }
      QCOMPARE(progress(tc), 1);
    }
    EventStore events(state);
    TcService tc(state, events, "offline", noSend);
    QCOMPARE(progress(tc), 1);
    QVERIFY(writeBin(dir + "/b.bin"));
    QCOMPARE(batch(tc, 1).value("status").toString(), "OK");
    QCOMPARE(batch(tc, 1).value("status").toString(), "OK");
    QCOMPARE(progress(tc), 2);
    QSqlQuery check(events.database());
    QVERIFY(check.exec("SELECT body FROM tc_state WHERE modelId='demo' AND key='bin-workset'"));
    QVERIFY(check.next());
    QCOMPARE(QJsonDocument::fromJson(check.value(0).toByteArray()).object().value("items").toArray().size(), 2);
  }

  void currentFirmwareReplacesAcrossSourcesAndSurvivesRestart() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto fixture = QDir::cleanPath(QCoreApplication::applicationDirPath() + "/../tests/fixtures/firmware_fixture.elf");
    const auto a = temp.filePath("A.out"), b = temp.filePath("other/B.out"), bad = temp.filePath("bad.out");
    QVERIFY(QDir().mkpath(temp.filePath("other")));
    QVERIFY(QFile::copy(fixture, a));
    QVERIFY(QFile::copy(fixture, b));
    QFile updated(b);
    QVERIFY(updated.open(QIODevice::Append));
    QCOMPARE(updated.write("next"), qint64(4)); // Distinct digest with unchanged ELF symbols.
    updated.close();
    QVERIFY(writeBin(bad));
    const auto first = ResourceScope::id("a", ""), second = ResourceScope::id("b", "");
    const auto firstHash = fileVersion(a), secondHash = fileVersion(b);
    QVERIFY(firstHash != secondHash);
    const auto state = temp.filePath("state");
    const QDir primary(state + "/models/one/symbol-cache"), other(state + "/models/two/symbol-cache");
    const QStringList current{"current.sqlite"};
    const auto noSend = [](const QByteArray&, const QString&, quint16, QString*) -> qint64 {
      qFatal("Unexpected datagram during firmware selection");
    };
    const auto call = [&](TcService& tc, const QString& model, const QString& method, const QString& rid = QString()) {
      const auto registration = [&](const QString& id, const QString& path) {
        return QJsonObject{{"modelId", model}, {"id", id}, {"type", "file"}, {"absolutePath", path}};
      };
      const QJsonArray sources{registration("a", a), registration("b", b), registration("bad", bad)};
      const QJsonObject scope{{"modelId", model}, {"sources", sources}, {"actor", QJsonObject{{"kind", "ui"}}}};
      QJsonObject args{{"modelId", model}, {"scope", scope}};
      if (!rid.isEmpty()) args["firmwareResourceId"] = rid;
      if (method == "tc.symbol.search") args["query"] = "NavSensorCalib.theta0_sum";
      return tc.call(method, args);
    };
    QString primaryDigest, otherDigest;
    {
      EventStore events(state);
      TcService tc(state, events, "offline", noSend);
      QCOMPARE(call(tc, "one", "tc.firmware.select", first).value("version").toString(), firstHash);
      QCOMPARE(call(tc, "two", "tc.firmware.select", first).value("version").toString(), firstHash);
      QCOMPARE(primary.entryList(QDir::Files | QDir::Hidden), current);
      const auto prior = fileVersion(primary.filePath(current.first()));
      otherDigest = fileVersion(other.filePath(current.first()));
      QCOMPARE(call(tc, "one", "tc.firmware.select", second).value("version").toString(), secondHash);
      QCOMPARE(primary.entryList(QDir::Files | QDir::Hidden), current);
      primaryDigest = fileVersion(primary.filePath(current.first()));
      QVERIFY(primaryDigest != prior);
      try {
        call(tc, "one", "tc.firmware.select", ResourceScope::id("bad", ""));
        QFAIL("Invalid ELF replaced the current firmware");
      } catch (const RuntimeError& e) { QCOMPARE(e.code, "FIRMWARE_PARSE_FAILED"); }
      const auto status = call(tc, "one", "tc.firmware.status");
      QCOMPARE(status.value("resourceId").toString(), second);
      QCOMPARE(status.value("version").toString(), secondHash);
      QCOMPARE(status.value("parseState").toString(), "PARSED");
      QCOMPARE(fileVersion(primary.filePath(current.first())), primaryDigest);
    }
    {
      EventStore events(state);
      TcService tc(state, events, "offline", noSend);
      QCOMPARE(call(tc, "one", "tc.firmware.status").value("resourceId").toString(), second);
      QCOMPARE(call(tc, "two", "tc.firmware.status").value("resourceId").toString(), first);
      try {
        call(tc, "one", "tc.symbol.search", first);
        QFAIL("An outdated UI query reactivated the prior firmware");
      } catch (const RuntimeError& e) { QCOMPARE(e.code, "FIRMWARE_CHANGED"); }
      const auto symbols = call(tc, "one", "tc.symbol.search");
      QCOMPARE(symbols.value("firmwareResourceId").toString(), second);
      QCOMPARE(symbols.value("firmwareVersion").toString(), secondHash);
      QVERIFY(symbols.value("total").toInt() > 0);
      QCOMPARE(call(tc, "two", "tc.symbol.search").value("firmwareVersion").toString(), firstHash);
      QCOMPARE(primary.entryList(QDir::Files | QDir::Hidden), current);
      QCOMPARE(other.entryList(QDir::Files | QDir::Hidden), current);
      QCOMPARE(fileVersion(primary.filePath(current.first())), primaryDigest);
      QCOMPARE(fileVersion(other.filePath(current.first())), otherDigest);
      QCOMPARE(fileVersion(a), firstHash);
      QCOMPARE(fileVersion(b), secondHash);
    }
  }

  void controlTemplatesStartFromAnEmptyLibrary() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("protocols"), state = temp.filePath("state");
    QVERIFY(QDir().mkpath(root));
    EventStore events(state);
    TcService service(state, events, "offline",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    auto protocols = source("protocols", root);
    protocols["resourceKind"] = "tc_protocol";
    const QJsonObject scope{{"modelId", "demo"}, {"rootPath", temp.path()},
                            {"sources", QJsonArray{protocols}}, {"actor", QJsonObject{{"kind", "ui"}}}};
    auto call = [&](const QString& method, QJsonObject args) {
      args["scope"] = scope;
      args["modelId"] = "demo";
      return service.call(method, args);
    };
    auto make = [&](QString layout, QJsonObject binding = {}) {
      QJsonObject args{{"packetFormat", "sunwise_control"}, {"controlLayout", layout}};
      if (!binding.isEmpty()) args["sunwiseControl"] = binding;
      return call("tc.protocol.template", args).value("definition").toObject();
    };
    QJsonObject binding{{"node", "VXWORKB"}, {"function_id", 65535}, {"interface_id", 0},
                        {"unit_id", 255}, {"split_994", false}};
    QVERIFY_EXCEPTION_THROWN(make("custom"), RuntimeError);
    for (const auto& key : {"node", "function_id", "interface_id", "unit_id"}) {
      auto invalid = binding;
      invalid.remove(key);
      QVERIFY_EXCEPTION_THROWN(make("custom", invalid), RuntimeError);
    }
    auto invalid = binding;
    invalid["function_id"] = 65536;
    QVERIFY_EXCEPTION_THROWN(make("custom", invalid), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(make("scene", binding), RuntimeError);
    const auto blank = call("tc.protocol.template", {{"packetFormat", "custom"}}).value("definition").toObject();
    QCOMPARE(blank.value("packet_format").toString(), QString("custom"));
    QVERIFY(blank.value("parameters").toArray().isEmpty());
    QVERIFY(!blank.value("metadata").toObject().contains("sunwise_control"));
    QCOMPARE(blank.value("format").toObject().value("checksum_bytes").toInt(-1), 0);
    auto simple = blank;
    simple["parameters"] = QJsonArray{QJsonObject{{"name","数据"},{"input_type","uint08"},{"output_type","uint08"}}};
    const auto simpleDoc = call("tc.protocol.create", {{"sourceId","protocols"},{"relativePath","simple.json"},{"commands",QJsonArray{simple}}});
    const auto simpleId = simpleDoc.value("resourceId");
    call("tc.protocol.open", {{"protocolResourceId",simpleId}});
    const auto simplePreview = call("tc.command.preview", {{"protocolResourceId",simpleId},{"commandId",simple.value("command_id")},
      {"parameters",QJsonObject{{"数据", 42}}}});
    QCOMPARE(simplePreview.value("hex").toString(), QString("2A"));
    QVERIFY(!simplePreview.contains("vtcControl"));
    for (const QString layout : {"custom", "scene", "scene_optional", "preset_scene", "preset_scene_optional"}) {
      const bool preset = layout.startsWith("preset_");
      const auto definition = preset ? call("tc.protocol.template", {{"packetFormat","custom"},{"controlLayout",layout.mid(7)}}).value("definition").toObject()
                                     : make(layout, layout == "custom" ? binding : QJsonObject{});
      if (preset) QCOMPARE(definition.value("packet_format").toString(), QString("custom"));
      const auto fields = definition.value("parameters").toArray();
      const auto created = call("tc.protocol.create", {{"sourceId", "protocols"}, {"relativePath", layout + ".json"},
                                                        {"commands", QJsonArray{definition}}});
      QJsonObject args{{"protocolResourceId", created.value("resourceId")}};
      const auto opened = call("tc.protocol.open", args);
      QCOMPARE(opened.value("commandCount").toInt(), 1);
      args["commandId"] = definition.value("command_id");
      if (layout == "custom") {
        args["parameters"] = QJsonObject{{"参数1", 42}};
        const auto result = call("tc.command.preview", args);
        QCOMPARE(result.value("hex").toString(), QString("2A"));
        QCOMPARE(result.value("vtcControl").toObject(), binding);
        continue;
      }
      QCOMPARE(fields.size(), 38);
      QCOMPARE(fields.at(2).toObject().value("input_options").toArray().size(), layout.endsWith("scene") ? 2 : 3);
      QJsonArray values;
      QJsonObject params;
      for (int i = 0; i < fields.size(); ++i) {
        const auto field = fields.at(i).toObject();
        const auto value = i == 0 ? QString("17") : i == 7 ? QString("1.25")
            : field.value("metadata").toObject().value("xlsx_initial_value").toString();
        values.append(value);
        params.insert(field.value("name").toString(), value);
      }
      auto input = args;
      input["parameters"] = params;
      const auto unit = QByteArray::fromHex(call("tc.command.preview", input).value("hex").toString().toLatin1());
      QCOMPARE(unit.size(), 276);
      QCOMPARE(unit.left(4).toHex(), QByteArray("11000000"));
      QCOMPARE(unit.mid(28, 8).toHex(), QByteArray("000000000000f43f"));
      args["expectedVersion"] = opened.value("version");
      args["slots"] = QJsonArray{values, QJsonValue::Null, values};
      const auto combined = call("tc.composition.preview", args);
      QCOMPARE(QByteArray::fromHex(combined.value("hex").toString().toLatin1()), unit + QByteArray(276, 0) + unit);
    }
  }

  void compositionLengthAndUnitRoundTrip() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("protocols"), library = temp.filePath("指令"), state = temp.filePath("state");
    QVERIFY(QDir().mkpath(root) && QDir().mkpath(library));
    EventStore events(state);
    TcService service(state, events, "offline",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    auto protocols = source("protocols", root);
    protocols["resourceKind"] = "tc_protocol";
    const QJsonObject scope{{"modelId", "demo"}, {"rootPath", temp.path()},
                            {"sources", QJsonArray{protocols, source("library", library)}},
                            {"actor", QJsonObject{{"kind", "ui"}}}};
    auto call = [&](const QString& method, QJsonObject args) {
      args["modelId"] = "demo";
      args["scope"] = scope;
      return service.call(method, args);
    };
    const auto def = call("tc.protocol.template", {{"packetFormat", "sunwise_control"},
                                                  {"controlLayout", "scene_optional"}}).value("definition").toObject();
    const auto doc = call("tc.protocol.create", {{"sourceId", "protocols"}, {"relativePath", "scene.json"},
                                                 {"commands", QJsonArray{def}}});
    QJsonObject args{{"protocolResourceId", doc.value("resourceId")}, {"commandId", def.value("command_id")}};
    args["expectedVersion"] = call("tc.protocol.open", args).value("version");
    QJsonArray values;
    for (auto field : def.value("parameters").toArray())
      values.append(field.toObject().value("metadata").toObject().value("xlsx_initial_value"));
    const QJsonArray sequence{values, values, values, values};
    args["slots"] = sequence;
    auto preview = [&](QJsonObject p) { return call("tc.composition.preview", p); };
    const auto raw = preview(args);
    const auto bytes = QByteArray::fromHex(raw.value("hex").toString().toLatin1());
    QCOMPARE(bytes.size(), 1104);
    QCOMPARE(raw.value("vtcControl").toObject().value("unit_id").toInt(), 4);
    for (auto invalid : QJsonArray{1103, 65536, 1104.5, -1, "1200", true, QJsonValue::Null}) {
      auto bad = args;
      bad["totalLength"] = invalid;
      QVERIFY_EXCEPTION_THROWN(preview(bad), RuntimeError);
    }
    for (auto invalid : QJsonArray{256, -1, 2.5, "2", false, QJsonValue::Null}) {
      auto bad = args;
      bad["unitId"] = invalid;
      QVERIFY_EXCEPTION_THROWN(preview(bad), RuntimeError);
    }
    args["unitId"] = 0;
    QCOMPARE(preview(args).value("vtcControl").toObject().value("unit_id").toInt(-1), 0);
    args["totalLength"] = 65535;
    QCOMPARE(preview(args).value("totalBytes").toInt(), 65535);
    args["totalLength"] = 2004;
    args["unitId"] = 17;
    const auto padded = preview(args);
    QCOMPARE(padded.value("vtcControl").toObject().value("unit_id").toInt(), 17);
    QCOMPARE(QByteArray::fromHex(padded.value("hex").toString().toLatin1()), bytes + QByteArray(900, 0));
    args["name"] = "padded";
    args["slotNames"] = QJsonArray{"a", "b", "c", "d"};
    args["expectedHash"] = padded.value("payloadHash");
    args["expectedUnitId"] = 4;
    QVERIFY_EXCEPTION_THROWN(call("tc.composition.save", args), RuntimeError);
    args["expectedUnitId"] = 17;
    const auto saved = call("tc.composition.save", args);
    QVERIFY(!saved.value("sent").toBool(true));
    const auto verified = call("tc.bin.verify", {{"resourceId", saved.value("resourceId")}});
    QCOMPARE(verified.value("metadata").toObject().value("vtcControl"), padded.value("vtcControl"));
    QJsonObject list{{"protocolResourceId", doc.value("resourceId")}, {"commandId", def.value("command_id")},
                     {"compositions", true}};
    const auto items = call("tc.composition.list", list).value("items").toArray();
    QCOMPARE(items.size(), 1);
    const auto restored = items.first().toObject();
    for (const auto key : {"slots", "slotNames", "unitId", "totalLength"}) {
      QCOMPARE(restored.value(key), args.value(key));
      list[key] = restored.value(key);
    }
    list.remove("compositions");
    list["expectedVersion"] = args.value("expectedVersion");
    QCOMPARE(preview(list).value("payloadHash"), padded.value("payloadHash"));
    QVERIFY(writeBin(saved.value("file").toObject().value("path").toString()));
    list["compositions"] = true;
    QCOMPARE(call("tc.composition.list", list).value("items").toArray().size(), 0);
  }

  void sceneCompositionIsOfflineAndRetainsOnlyVerifiedSingleSnapshots() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("protocols"), library = temp.filePath("指令"), state = temp.filePath("state");
    QVERIFY(QDir().mkpath(root) && QDir().mkpath(library));
    EventStore events(state);
    TcService service(state, events, "offline",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    auto protocols = source("protocols", root);
    protocols["resourceKind"] = "tc_protocol";
    const QJsonObject scope{{"modelId", "demo"}, {"rootPath", temp.path()},
                            {"sources", QJsonArray{protocols, source("library", library)}},
                            {"actor", QJsonObject{{"kind", "ui"}}}};
    const QJsonObject control{{"node", "VXWORK"}, {"function_id", 221}, {"interface_id", 91},
                               {"unit_id", 1}, {"split_994", true}};
    QJsonArray fields, values;
    QJsonObject parameters;
    for (int i = 0; i < 38; ++i) {
      const auto name = i == 0 ? QStringLiteral("场景编号")
          : i == 2 ? QStringLiteral("注入四元数坐标系选择")
          : i == 3 ? QStringLiteral("注入角速度坐标系选择") : QStringLiteral("参数 %1").arg(i);
      const auto type = i < 7 ? QStringLiteral("sint32") : QStringLiteral("float64");
      const auto value = i < 7 ? QStringLiteral("1") : QStringLiteral("-1.25");
      QJsonObject field{{"name", name}, {"input_type", type}, {"output_type", type + "Inv"},
                        {"byte_order", "little"}, {"required", true}, {"metadata", QJsonObject{{"xlsx_initial_value", value}}}};
      if (i == 2) field["input_options"] = QJsonArray{QJsonObject{{"label", "one"}, {"value", 1}}};
      fields.append(field);
      values.append(value);
      parameters[name] = value;
    }
    const QJsonObject definition{{"command_id", "base"}, {"name", "scene"}, {"packet_format", "sunwise_control"},
      {"target_type", "dynamics"}, {"generator_type", "normal"}, {"format", QJsonObject{{"packet_id", "0000"}, {"packet_control", "0000"}, {"include_header", false}}},
      {"metadata", QJsonObject{{"sunwise_control", control}, {"default_interface_id", "demo-route"}}}, {"parameters", fields}};
    QFile file(root + "/input.json");
    QVERIFY(file.open(QIODevice::WriteOnly));
    QVERIFY(file.write(QJsonDocument(QJsonObject{{"commands", QJsonArray{definition}}}).toJson()) > 0);
    file.close();
    const auto rid = ResourceScope::id("protocols", "input.json");
    auto call = [&](const QString& method, QJsonObject args = {}) {
      args["modelId"] = "demo"; args["scope"] = scope; args["protocolResourceId"] = rid;
      args["commandId"] = "base";
      return service.call(method, args);
    };
    const auto version = call("tc.protocol.open").value("version");
    auto preview = [&](QJsonArray sequence) {
      return call("tc.composition.preview", {{"expectedVersion", version}, {"slots", sequence}});
    };
    const auto baseline = call("tc.command.preview", {{"parameters", parameters}});
    const auto normal = preview({values});
    QCOMPARE(normal.value("payloadHash"), baseline.value("payloadHash"));
    const auto data = QByteArray::fromHex(normal.value("hex").toString().toLatin1());
    QCOMPARE(data.size(), 276);
    const QJsonArray seq{QJsonValue::Null, values, QJsonValue::Null, values, QJsonValue::Null};
    const auto combined = preview(seq);
    const QByteArray reserved(276, 0);
    QCOMPARE(QByteArray::fromHex(combined.value("hex").toString().toLatin1()), reserved + data + reserved + data + reserved);
    QCOMPARE(combined.value("vtcControl").toObject().value("unit_id").toInt(), 5);
    auto bad = values;
    bad[2] = "3";
    QVERIFY_EXCEPTION_THROWN(preview({bad}), RuntimeError);
    bad[2] = "1"; bad[12] = "NaN";
    QVERIFY_EXCEPTION_THROWN(preview({bad}), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(preview({QJsonValue::Null}), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(preview({QJsonArray{"1"}}), RuntimeError);
    QJsonArray tooLong{values};
    for (int i = 0; i < 237; ++i) tooLong.append(QJsonValue::Null);
    QVERIFY_EXCEPTION_THROWN(preview(tooLong), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(call("tc.composition.preview", {{"expectedVersion", "invalid"}, {"slots", seq}}), RuntimeError);
    auto save = [&](QString name, QJsonArray sequence, QJsonValue digest) {
      return call("tc.composition.save", {{"expectedVersion", version}, {"slots", sequence},
          {"expectedHash", digest}, {"name", name}});
    };
    QVERIFY_EXCEPTION_THROWN(save("../ab", seq, combined.value("payloadHash")), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(save("stale", seq, normal.value("payloadHash")), RuntimeError);
    const auto multi = save("multi", seq, combined.value("payloadHash"));
    QCOMPARE(multi.value("sent"), QJsonValue(false));
    QCOMPARE(call("tc.composition.list").value("items").toArray().size(), 0);
    auto verified = call("tc.bin.verify", {{"resourceId", multi.value("resourceId")}});
    auto meta = verified.value("metadata").toObject();
    QCOMPARE(meta.value("defaultInterfaceId").toString(), "demo-route");
    QCOMPARE(meta.value("vtcControl"), combined.value("vtcControl"));
    QCOMPARE(meta.value("catalogHash"), combined.value("payloadHash"));
    const auto saved = save("细节.bin", {values}, normal.value("payloadHash"));
    QVERIFY_EXCEPTION_THROWN(save("细节", {values}, normal.value("payloadHash")), RuntimeError);
    const auto snapshots = call("tc.composition.list").value("items").toArray();
    QCOMPARE(snapshots.size(), 1);
    QCOMPARE(snapshots.first().toObject().value("values").toArray(), values);
    QCOMPARE(snapshots.first().toObject().value("resourceId"), saved.value("resourceId"));
    QCOMPARE(call("tc.bin.list", {{"openedOnly", true}}).value("total").toInt(), 2);
    const auto path = saved.value("file").toObject().value("path").toString();
    QVERIFY(writeBin(path));
    QCOMPARE(call("tc.composition.list").value("items").toArray().size(), 0);

    // Both named saves and normal artifacts retain parameters on this build.
    const QJsonObject named{{"sourceId", "library"}, {"relativePath", "saved.bin"}, {"protocolVersion", version}};
    call("tc.command.generate", {{"parameters", parameters}, {"saveTo", named}});
    call("tc.command.generate", {{"parameters", parameters}});
    const auto copies = call("tc.composition.list").value("items").toArray();
    QCOMPARE(copies.size(), 2);
    for (const auto& item : copies) QCOMPARE(item.toObject().value("values").toArray(), values);
    // Simulate a legacy model. Only the artifact registry retains its original
    // parameter snapshot. Do not infer the other copy from matching bytes.
    QSqlQuery q(events.database());
    QVERIFY(q.exec("DELETE FROM tc_state WHERE modelId='demo' AND key GLOB 'scene-snapshot:*'"));
    const auto legacy = call("tc.composition.list").value("items").toArray();
    QCOMPARE(legacy.size(), 1);
    QCOMPARE(legacy.first().toObject().value("values").toArray(), values);
    QVERIFY(legacy.first().toObject().value("resourceId") != ResourceScope::id("library", "saved.bin"));
    const auto updated = call("tc.protocol.update", {{"expectedVersion", version},
           {"commandPatch", QJsonObject{{"description", "changed"}}}});
    QVERIFY(updated.value("version") != version);
    QCOMPARE(call("tc.composition.list").value("items").toArray().size(), 0);
  }

  void controlProtocolKeepsBindingsThroughEditingAndBinGeneration() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("protocols"), library = temp.filePath("bins"), dir = temp.filePath("state");
    QVERIFY(QDir().mkpath(root) && QDir().mkpath(library));
    EventStore events(dir);
    TcService service(dir, events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    auto protocols = source("protocols", root);
    protocols["resourceKind"] = "tc_protocol";
    const QJsonObject scope{{"modelId", "demo"}, {"sources", QJsonArray{protocols, source("library", library)}},
                            {"actor", QJsonObject{{"kind", "ui"}}}};
    auto rid = ResourceScope::id("protocols", "input.json");
    auto call = [&](const QString& method, QJsonObject args = {}) {
      args["modelId"] = "demo"; args["scope"] = scope; args["protocolResourceId"] = rid;
      return service.call(method, args);
    };
    const QJsonObject control{{"node", "VXWORK"}, {"function_id", 3}, {"interface_id", 8},
                              {"unit_id", 10}, {"split_994", true}};
    const QJsonObject field{{"name", "value"}, {"byte_order", "little"}, {"input_type", "uint32"},
      {"required", true}, {"metadata", QJsonObject{{"xlsx_initial_value", "31"}, {"sunwise_byte_offset", 1}}}};
    const QJsonObject fixed{{"name", "flag"}, {"input_type", "hex"}, {"input_mode", "fixed"},
      {"fixed_value", "FF"}, {"metadata", QJsonObject{{"sunwise_byte_offset", 2}}}};
    QJsonArray commands;
    for (const QString node : {"VXWORK", "VXWORKC"}) {
      auto binding = control; binding["node"] = node;
      commands.append(QJsonObject{{"command_id", node == "VXWORKC" ? "SW_123456789ABCDEF0" : node}, {"name", "sample"}, {"packet_format", "sunwise_control"},
        {"target_type", "standard"}, {"generator_type", "normal"}, {"format", QJsonObject{{"packet_id", "0000"}, {"packet_control", "0000"}, {"include_header", false}}},
        {"metadata", QJsonObject{{"sunwise_control", binding}, {"sunwise_payload_size", 5}, {"default_interface_id", "demo-route"}}},
        {"parameters", QJsonArray{field, fixed}}});
    }
    QFile file(root + "/input.json");
    QVERIFY(file.open(QIODevice::WriteOnly));
    QVERIFY(file.write(QJsonDocument(QJsonObject{{"commands", commands}}).toJson()) > 0);
    file.close();
    const auto version = call("tc.protocol.open").value("version");
    const auto edited = call("tc.protocol.update", {{"expectedVersion", version}, {"commandId", "VXWORK"},
        {"commandPatch", QJsonObject{{"description", "edited"}}}});
    rid = call("tc.protocol.saveAs", {{"sourceId", "protocols"}, {"relativePath", "copy.json"},
        {"expectedVersion", edited.value("version")}}).value("resourceId").toString();
    call("tc.protocol.open");
    const auto summary = call("tc.command.list").value("commands").toArray();
    QCOMPARE(summary.first().toObject().value("vtcNode").toString(), "VXWORK");
    QCOMPARE(summary.first().toObject().value("defaultInterfaceId").toString(), "demo-route");
    const auto byAlias = call("tc.command.list", {{"query", "zlq_9abcdef0 sample"}}).value("commands").toArray();
    QCOMPARE(byAlias.size(), 1);
    QCOMPARE(byAlias.first().toObject().value("command_id").toString(), "SW_123456789ABCDEF0");
    const auto page = call("tc.protocol.snapshot", {{"limit", 1}});
    QCOMPARE(page.value("nextOffset").toInt(), 1);
    const auto first = page.value("commands").toArray().first().toObject();
    QCOMPARE(first.value("description").toString(), "edited");
    QCOMPARE(first.value("metadata").toObject().value("sunwise_control").toObject(), control);
    const auto initial = call("tc.command.describe", {{"commandId", "VXWORK"}}).value("initialValues").toObject();
    QCOMPARE(initial.value("value").toString(), "31");
    QJsonObject request{{"commandId", "VXWORK"}, {"parameters", QJsonObject{{"value", "32"}}}};
    const auto preview = call("tc.command.preview", request);
    QVERIFY(preview.value("sendable").toBool() && preview.value("sendabilityKnown").toBool());
    QCOMPARE(QByteArray::fromHex(preview.value("hex").toString().toLatin1()), QByteArray::fromHex("0020FF0000"));
    request["saveTo"] = QJsonObject{{"sourceId", "library"}, {"relativePath", "result.bin"},
                                    {"protocolVersion", page.value("version")}};
    call("tc.command.generate", request);
    const auto verified = call("tc.bin.verify", {{"resourceId", ResourceScope::id("library", "result.bin")}});
    const auto meta = verified.value("metadata").toObject();
    QCOMPARE(meta.value("vtcControl").toObject(), control);
    QCOMPARE(meta.value("defaultInterfaceId").toString(), "demo-route");
    const auto entries = call("tc.bin.list").value("items").toArray();
    QCOMPARE(entries.size(), 1);
    QCOMPARE(entries.first().toObject().value("metadata").toObject().value("defaultInterfaceId").toString(), "demo-route");
    QCOMPARE(meta.value("catalogHash"), preview.value("payloadHash"));
    QCOMPARE(meta.value("sourceCommandId").toString(), "VXWORK");
    request.remove("saveTo");
    auto generate = [&] { return call("tc.command.generate", request).value("artifacts").toArray().first().toObject(); };
    auto a = generate();
    QCOMPARE(a.value("default_interface_id").toString(), "demo-route");
    request["commandId"] = "SW_123456789ABCDEF0";
    auto b = generate();
    QVERIFY(a.value("artifact_id") != b.value("artifact_id"));
    QVERIFY(a.value("path") != b.value("path"));
  }

  void sameBytesDifferentDefaultInterfaces() { try {
    QTemporaryDir temp;
    const auto dir = temp.filePath("state"), root = temp.filePath("library");
    QVERIFY(QDir().mkpath(root));
    EventStore events(dir);
    const auto protocolPath=temp.filePath("input.json");
    auto protocols = source("protocols", protocolPath, "file");
    protocols["resourceKind"] = "tc_protocol";
    const QJsonArray sources{protocols, source("library", root)};
    const QJsonObject scope{{"modelId", "demo"}, {"sources", sources}, {"actor", QJsonObject{{"kind","ui"}}}};
    QJsonArray commands;
    for (const QString id : {"A","B","C"}) {
      QJsonObject metadata;
      if (id != "C") metadata["default_interface_id"] = id;
      commands.append(QJsonObject{{"command_id",id},{"name","same"},{"target_type","standard"},
          {"format",QJsonObject{{"packet_id","1601"},{"packet_control","C000"},{"packet_type","20"}}},
          {"parameters",QJsonArray{QJsonObject{{"name","Value"},{"input_type","uint8"},{"output_type","uint8"}}}},
          {"metadata",metadata}});
    }
    QFile file(protocolPath);
    QVERIFY(file.open(QIODevice::WriteOnly));
    QVERIFY(file.write(QJsonDocument(QJsonObject{{"commands",commands}}).toJson())>0);
    file.close();
    auto noWrite=[](const QByteArray&,const QString&,quint16,QString*)->qint64 { qFatal("Unexpected datagram"); };
    {
      TcService tc(dir,events,"test",noWrite);
      QJsonObject args{{"modelId","demo"},{"scope",scope},{"protocolResourceId",ResourceScope::id("protocols","")}};
      const auto version=tc.call("tc.protocol.open",args).value("version");
      args["parameters"]=QJsonObject{{"Value",42}};
      QSet<QString> paths, hashes;
      for(const QString id : {"A","B","C"}) {
        args["commandId"]=id;
        const auto row=tc.call("tc.command.generate",args).value("artifacts").toArray().first().toObject();
        QCOMPARE(row.value("default_interface_id").toString(),id=="C"?QString():id);
        paths.insert(row.value("path").toString());
        hashes.insert(fileVersion(row.value("path").toString()));
      }
      QCOMPARE(paths.size(),3);
      QCOMPARE(hashes.size(),1);
      args["commandId"]="B";
      args["saveTo"]=QJsonObject{{"sourceId","library"},{"relativePath","out.bin"},{"protocolVersion",version}};
      const auto saved=tc.call("tc.command.generate",args).value("artifacts").toArray().first().toObject();
      QCOMPARE(saved.value("default_interface_id").toString(),"B");
      QVERIFY(hashes.contains(fileVersion(root+"/out.bin")));
      const QJsonObject numbers{{"function_id",10},{"interface_id",11},{"unit_id",12}};
      args["commandId"]="C";
      args["saveTo"]=QJsonObject{{"sourceId","library"},{"relativePath","numbers.bin"},{"protocolVersion",version},
                                 {"catalog",QJsonObject{{"vtcControl",numbers}}}};
      tc.call("tc.command.generate",args);
      const auto metadata=query(tc,sources,"verify",{{"resourceId",ResourceScope::id("library","numbers.bin")}}).value("metadata").toObject();
      QCOMPARE(metadata.value("vtcControl").toObject(),numbers);
      QVERIFY(!metadata.contains("vtcNode"));
      QVERIFY(hashes.contains(fileVersion(root+"/numbers.bin")));
    }
    TcService again(dir,events,"test",noWrite);
    const QJsonObject bin{{"resourceId",ResourceScope::id("library","out.bin")}};
    for (const QString op: {"verify","describe"}) {
      const auto metadata=query(again,sources,op,bin).value("metadata").toObject();
      QCOMPARE(metadata.value("defaultInterfaceId").toString(),"B");
      QVERIFY(!metadata.contains("vtcNode"));
    }
    QVERIFY(writeBin(root+"/out.bin"));
    QVERIFY_EXCEPTION_THROWN(query(again,sources,"verify",bin), RuntimeError);
  } catch(const RuntimeError& e) { QFAIL(qPrintable(e.code + ": " + e.message)); } }

  void commandEnvelopeNumbersAreEditableWithoutChangingFileOrIndex() { try {
    QTemporaryDir temp;
    const auto root = temp.filePath("bin"), dir = temp.filePath("state");
    const QJsonArray sources{source("library", root)};
    const QJsonObject scope{{"modelId","demo"},{"sources",sources},{"actor",QJsonObject{{"kind","ui"}}}};
    const QJsonObject numbers{{"function_id",0},{"interface_id",65535},{"unit_id",255}};
    const QJsonObject initial{{"function_id",12},{"interface_id",23},{"unit_id",1},{"node","VXWORK"},{"split_994",true}};
    const auto raw = root + "/ordinary.bin", indexed = root + "/import/indexed.bin";
    QVERIFY(writeBin(raw));
    QVERIFY(writeBin(indexed));
    const auto hash = fileVersion(raw);
    const QJsonObject binding{{"sunwise_control",initial},{"name","导入"},{"sha256",hash}};
    const QJsonObject entry{{"main_control_binding",binding},{"binary_payload_semantics","command_payload"},
                            {"resource_id","SW_TEST_01"},{"target_type","standard"}};
    const auto index = root + "/import/bin-settings.json";
    QFile settings(index);
    QVERIFY(settings.open(QIODevice::WriteOnly));
    settings.write(QJsonDocument(QJsonObject{{"schema_version","1.0"},
      {"bins",QJsonObject{{"indexed.bin",entry}}}}).toJson());
    settings.close();
    const auto originalHash = fileVersion(index);
    EventStore events(dir);
    auto noWrite=[](const QByteArray&,const QString&,quint16,QString*)->qint64 { qFatal("Unexpected datagram"); };
    for (const bool imported : {false,true}) {
      const auto rid = ResourceScope::id("library", imported ? "import/indexed.bin" : "ordinary.bin");
      const auto key = imported ? "vtcControlOverride" : "vtcControl";
      const auto folder = ResourceScope::id("library", imported ? "import" : "");
      {
        TcService tc(dir,events,"test",noWrite);
        query(tc,sources,"workset.openDirectory",{{"resourceId",folder}});
        const QJsonObject args{{"resourceId",rid},{"scope",scope},{"modelId","demo"}};
        auto edit = tc.call("tc.bin.edit.open",args);
        edit["scope"]=scope; edit["modelId"]="demo";
        auto wrong=numbers;
        wrong["unit_id"]=256;
        edit["vtcControl"]=wrong;
        QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save",edit),RuntimeError);
        wrong=numbers; wrong["split_994"]=false;
        edit["vtcControl"]=wrong;
        QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save",edit),RuntimeError);
        edit["vtcControl"]=numbers;
        tc.call("tc.bin.edit.save",edit);
        QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save",edit),RuntimeError);
      }
      TcService reopened(dir,events,"test",noWrite);
      query(reopened,sources,"workset.openDirectory",{{"resourceId",folder}});
      const auto meta=query(reopened,sources,"verify",{{"resourceId",rid}}).value("metadata").toObject();
      QCOMPARE(meta.value(key).toObject(),numbers);
      if (imported) QCOMPARE(meta.value("vtcControl").toObject(),initial);
      else QVERIFY(!meta.contains("vtcNode"));
      QVERIFY(!meta.contains("editRevision"));
      QCOMPARE(fileVersion(index),originalHash);
      QCOMPARE(fileVersion(imported ? indexed : raw),hash);
    }
  } catch(const RuntimeError& e) { QFAIL(qPrintable(e.code + ": " + e.message)); } }

  void sceneFramesAreVerifiedBeforeWorksetRegistration() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root=temp.filePath("library"), dir=temp.filePath("state");
    EventStore events(dir);
    TcService service(dir,events,"test",
      [](const QByteArray&,const QString&,quint16,QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library",root)};
    const QJsonObject scope{{"modelId","demo"},{"sources",sources},{"actor",QJsonObject{{"kind","ui"}}}};
    QJsonArray rows;
    for(int i=1;i<=52;++i){
      const auto leaf=QString::number(i)+".bin";
      QVERIFY(writeBin(root+"/"+leaf));
      rows.append(QJsonObject{{"resourceId",ResourceScope::id("library",leaf)},{"hash",fileVersion(root+"/"+leaf)},
          {"targetType","dynamics"},{"payloadSemantics","full_datagram"},{"size",4},{"name","场景 "+leaf}});
    }
    auto submit=[&](QJsonArray files){return service.call("tc.bin.workset.openBatch",QJsonObject{
          {"modelId","demo"},{"scope",scope},{"scene",true},{"rows",files}});};
    auto bad=rows; auto last=bad.last().toObject(); last["hash"]="wrong"; bad[51]=last;
    QVERIFY_EXCEPTION_THROWN(submit(bad),RuntimeError);
    QCOMPARE(query(service,sources,"workset.list").value("total").toInt(),0);
    QCOMPARE(submit(rows).value("count").toInt(),52);
    QJsonArray projected;
    for (const auto& value : rows) {
      auto row = value.toObject();
      row["targetType"] = "standard";
      projected.append(row);
    }
    QCOMPARE(service.call("tc.bin.workset.openBatch",QJsonObject{{"modelId","demo"},{"scope",scope},
      {"scene",true},{"sceneKind","dynamics"},{"rows",projected}}).value("count").toInt(),52);
    QCOMPARE(query(service,sources,"workset.list").value("total").toInt(),52);
    const auto meta=query(service,sources,"metadata.get",{{"resourceId",ResourceScope::id("library","52.bin")}}).value("metadata").toObject();
    const auto filtered = query(service,sources,"list",{{"openedOnly", true}, {"query", "none"}, {"limit", 1}});
    QCOMPARE(filtered.value("total").toInt(), 0);
    const QJsonArray expectedGroups{QJsonObject{{"targetType","dynamics"},{"payloadSemantics","full_datagram"},
                                                {"node",""},{"count",52}}};
    QCOMPARE(filtered.value("routeGroups").toArray(), expectedGroups);
    QCOMPARE(meta.value("sceneFrame").toObject().value("number").toInt(),52);
    QCOMPARE(meta.value("targetType").toString(),QString("dynamics"));
    QCOMPARE(meta.value("payloadSemantics").toString(),QString("full_datagram"));
  }
  void bWorkbookPreservesCodesAndReplacesOnlyBReferences() {
    QTemporaryDir temp;
    const auto root=temp.filePath("library"), dir=temp.filePath("state");
    EventStore events(dir);
    TcService service(dir,events,"test",
      [](const QByteArray&,const QString&,quint16,QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library",root)};
    const QString a="VTC-SW-0123456789AB",b="VTC-SW-0123456789CD";
    const QString original="组/下拉框指令/0001–0100/Z.bin";
    auto prepare=[&](const QString& batch,bool workbook){
      QJsonObject bins;
      auto add=[&](const QString& file,const QString& id){
        const auto path=root+"/"+batch+"/"+file;
        QVERIFY(writeBin(path));
        const QJsonObject control{{"function_id",1},{"interface_id",2},{"unit_id",0},{"node","VXWORKBB"}};
        QJsonObject binding{{"name","示例"},{"sha256",fileVersion(path)},{"sunwise_control",control}};
        if(workbook)binding["b_number"]="002";
        bins[file]=QJsonObject{{"resource_id",id},{"target_type","standard"},{"binary_payload_semantics","command_payload"},{"main_control_binding",binding}};
      };
      if(workbook)add("B令/0002.bin","SW_XLSX_MENU_0002");
      else{
        add(original,"SW_XLSX_MENU_0001");
        add("组/下拉框指令/0101–0200/A.bin","SW_XLSX_MENU_0102");
        add("普通.bin","SW_XLSX_2");
      }
      QFile f(root+"/"+batch+"/bin-settings.json");QVERIFY(f.open(QIODevice::WriteOnly));
      f.write(QJsonDocument(QJsonObject{{"bins",bins},{"schema_version","1.0"},{"b_commands",workbook}}).toJson());
    };
    prepare(a,false);prepare(b,true);
    auto open=[&](const QString& batch){return query(service,sources,"workset.openDirectory",{{"resourceId",ResourceScope::id("library",batch)}});};
    auto list=[&](const QString& folder){return query(service,sources,"list",{{"folder",folder},{"openedOnly",true}});};
    QCOMPARE(open(a).value("openedCount").toInt(),3);
    const auto page=list(root+"/"+a+"/组/B令");
    QCOMPARE(page.value("total").toInt(),2);
    QCOMPARE(page.value("folders").toArray().size(),2);
    const QJsonArray expectedGroups{QJsonObject{{"targetType","standard"},{"payloadSemantics","command_payload"},
                                                {"node","VXWORKBB"},{"count",3}}};
    QCOMPARE(page.value("routeGroups").toArray(), expectedGroups);
    QVERIFY(!query(service, sources, "list").contains("routeGroups"));
    auto code=[](const QJsonObject& page){return page.value("items").toArray().first().toObject().value("metadata").toObject().value("commandCode").toString();};
    QCOMPARE(code(page),"0001");
    QCOMPARE(query(service,sources,"list",{{"openedOnly",true},{"query","ZLQ_XLSX_MENU"}}).value("total").toInt(),0);
    QCOMPARE(open(b).value("openedCount").toInt(),1);
    QCOMPARE(list("").value("total").toInt(),2);
    QCOMPARE(code(list(root+"/"+b+"/B令")),"002");
    QCOMPARE(open(a).value("skippedB").toInt(),2);
    QCOMPARE(list("").value("total").toInt(),2);
    QVERIFY(QFileInfo::exists(root+"/"+a+"/"+original));
  }

  void replacingWorkbookDropsDeletedRowsEditsOnlyInThatBatch() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library"), dir = temp.filePath("state");
    EventStore events(dir);
    TcService service(dir, events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library", root)};
    const QJsonObject scope{{"modelId", "demo"}, {"rootPath", temp.path()}, {"sources", sources},
                            {"actor", QJsonObject{{"kind", "ui"}}}};
    const QString current = "VTC-SW-0123456789AB", other = "VTC-SW-0123456789AC";
    const auto call = [&](const QString& action, const QString& path, QJsonObject args = {}) {
      args["scope"] = scope;
      args["modelId"] = "demo";
      args["resourceId"] = ResourceScope::id("library", path);
      return service.call("tc.bin." + action, args);
    };
    auto install = [&](const QString& batch, const QString& serial) {
      const QString leaf = "B令/" + serial + ".bin";
      QFile bin(root + "/" + batch + "/" + leaf);
      QVERIFY(QDir().mkpath(QFileInfo(bin).absolutePath()));
      QVERIFY(bin.open(QIODevice::WriteOnly));
      QCOMPARE(bin.write(QByteArray::fromHex("001101AB")), 4);
      bin.close();
      const QJsonObject control{{"function_id", 1}, {"interface_id", 2}, {"unit_id", 0}, {"node", "VXWORKBB"}};
      const QJsonObject binding{{"name","sample"},{"sha256",fileVersion(bin.fileName())},{"sunwise_control",control}};
      const QJsonObject item{{"resource_id","SW_XLSX_MENU_" + serial},{"target_type","standard"},
                             {"binary_payload_semantics","command_payload"},{"main_control_binding",binding}};
      QFile index(root + "/" + batch + "/bin-settings.json");
      QVERIFY(index.open(QIODevice::WriteOnly));
      index.write(QJsonDocument(QJsonObject{{"schema_version","1.0"},{"b_commands",true},
        {"bins", QJsonObject{{leaf, item}}}}).toJson());
      index.close();
      QCOMPARE(call("workset.openDirectory", batch, {{"replaceWorkbook", true}}).value("openedCount").toInt(), 1);
    };
    QVERIFY(writeBin(root + "/other.bin"));
    call("workset.openFile", "other.bin");
    for (const auto& batch : {other, current}) {
      install(batch, "0001");
      const QString row = batch + "/B令/0001.bin";
      const auto before = call("edit.open", row);
      call("edit.save", row, {{"revision",before.value("revision")},{"name","changed"},{"hex","BB"},{"defaultInterfaceId",""}});
      QCOMPARE(call("edit.changes", batch).value("items").toArray().size(), 1);
    }
    QVERIFY(QFile::remove(root + "/" + current + "/B令/0001.bin"));
    install(current, "0002");
    QVERIFY(call("edit.changes", current).value("items").toArray().isEmpty());
    QCOMPARE(call("edit.changes", other).value("items").toArray().size(), 1);
    QCOMPARE(query(service,sources,"list",{{"openedOnly",true}}).value("total").toInt(), 2);
  }

  void bWorkbookDirectTargetOpensOnlyItsOwnFilesAndPreservesBindings() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library"), dir = temp.filePath("state");
    EventStore events(dir);
    TcService service(dir, events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library", root)};
    const QJsonObject scope{{"modelId", "demo"}, {"rootPath", temp.path()}, {"sources", sources},
                            {"actor", QJsonObject{{"kind", "ui"}}}};
    const auto call = [&](const QString& action, const QString& path, QJsonObject args = {}) {
      args["scope"] = scope;
      args["modelId"] = "demo";
      args["resourceId"] = ResourceScope::id("library", path);
      return service.call("tc.bin." + action, args);
    };
    const QString folder = "甲/乙/目标", file = folder + "/0007.bin";
    QVERIFY(writeBin(root + "/" + folder + "/unrelated.bin"));
    QVERIFY(writeBin(root + "/" + folder + "/nested/other.bin"));
    QFile bin(root + "/" + file);
    QVERIFY(bin.open(QIODevice::WriteOnly));
    QCOMPARE(bin.write(QByteArray::fromHex("001101AB")), 4);
    bin.close();
    const QJsonObject control{{"function_id", 1}, {"interface_id", 2}, {"unit_id", 0}, {"node", "VXWORKBB"}};
    const QJsonObject binding{{"name","BZ1234 校时"},{"sha256",fileVersion(bin.fileName())},{"sunwise_control",control}};
    const QJsonObject item{{"resource_id","SW_XLSX_MENU_0007"},{"target_type","standard"},
                           {"binary_payload_semantics","command_payload"},{"main_control_binding",binding}};
    const auto saveIndex = [&](const QString& name) {
      QFile index(root + "/" + folder + "/.vtc-b-workbook.json");
      QVERIFY(index.open(QIODevice::WriteOnly));
      index.write(QJsonDocument(QJsonObject{{"schema_version","1.0"},{"b_commands",true},
        {"bins", QJsonObject{{name, item}}}}).toJson());
    };
    const QJsonObject options{{"workbookOnly",true},{"replaceWorkbook",true}};
    saveIndex("0007.bin");
    QCOMPARE(call("workset.openDirectory",folder,options).value("openedCount").toInt(), 1);
    QCOMPARE(query(service,sources,"list",{{"openedOnly",true}}).value("total").toInt(), 1);
    call("workset.openFile", file);
    const auto meta = call("metadata.get",file).value("metadata").toObject();
    QVERIFY(meta.value("bWorkbook").toBool());
    QCOMPARE(meta.value("commandCode").toString(), QString("BZ1234"));
    QCOMPARE(meta.value("vtcControl").toObject(), control);
    const auto before = call("edit.open", file);
    call("edit.save",file,{{"revision",before.value("revision")},{"name","changed"},{"hex","BB"},{"defaultInterfaceId",""}});
    QCOMPARE(call("edit.changes",folder).value("items").toArray().first().toObject().value("relativePath").toString(),QString("0007.bin"));
    call("workset.openFile",folder + "/unrelated.bin");
    QCOMPARE(query(service,sources,"list",{{"openedOnly",true}}).value("total").toInt(), 2);
    // Reloading a mixed folder should retain its active workbook alongside ordinary BINs.
    QVERIFY(writeBin(root + "/VTC-SW-000000000001/前置站指令/test.bin"));
    QVERIFY(writeIndex(root + "/VTC-SW-000000000001", "前置站指令/test.bin", 1));
    QCOMPARE(call("workset.openDirectory", "").value("openedCount").toInt(), 4);
    QCOMPARE(query(service,sources,"list",{{"openedOnly",true}}).value("total").toInt(), 4);
    saveIndex("../0007.bin");
    QVERIFY_EXCEPTION_THROWN(call("workset.openDirectory",folder,options),RuntimeError);
  }

  void bWorkbookUsesRemarkCodesWithoutLosingSerialOrDuplicateRows() {
    QTemporaryDir temp;
    const auto root = temp.filePath("library"), dir = temp.filePath("state");
    EventStore events(dir);
    TcService service(dir, events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library", root)};
    const QString batch = "VTC-SW-0123456789AB";
    const QJsonObject control{{"function_id", 1}, {"interface_id", 2}, {"unit_id", 0}, {"node", "VXWORKBB"}};
    QJsonObject bins;
    auto add = [&](const QString& serial, const QString& remark) {
      const auto key = serial.rightJustified(4, '0');
      const auto file = "B令/" + key + ".bin";
      const auto path = root + "/" + batch + "/" + file;
      QVERIFY(writeBin(path));
      const QJsonObject binding{{"name", "示例"}, {"sha256", fileVersion(path)}, {"sunwise_control", control},
                                {"b_number", serial}, {"description", remark}};
      bins[file] = QJsonObject{{"resource_id", "SW_XLSX_MENU_" + key}, {"target_type", "standard"},
                               {"binary_payload_semantics", "command_payload"}, {"main_control_binding", binding}};
    };
    add("002", "纯说明");
    add("527", " bz3027 ");
    add("832", "SZ51223 备注");
    add("836", "备注 SZ51223");
    add("900", "MZ123 / PZ456");
    add("901", "BZ123_x");
    QFile manifest(root + "/" + batch + "/bin-settings.json");
    QVERIFY(manifest.open(QIODevice::WriteOnly));
    manifest.write(QJsonDocument(QJsonObject{{"bins", bins}, {"schema_version", "1.0"}, {"b_commands", true}}).toJson());
    manifest.close();
    QCOMPARE(query(service, sources, "workset.openDirectory", {{"resourceId", ResourceScope::id("library", batch)}})
        .value("openedCount").toInt(), 6);
    const auto rid = ResourceScope::id("library", batch + "/B令/0527.bin");
    // Simulate an installed workbook whose cached metadata still has the serial as code.
    auto old = query(service, sources, "metadata.get", {{"resourceId", rid}}).value("metadata").toObject();
    QCOMPARE(old.value("commandCode").toString(), QString("BZ3027"));
    old["commandCode"] = "527";
    QSqlQuery q(events.database());
    q.prepare("UPDATE tc_state SET body=? WHERE modelId='demo' AND key=?");
    q.addBindValue(QJsonDocument(old).toJson(QJsonDocument::Compact));
    q.addBindValue("bin-meta:" + rid);
    QVERIFY(q.exec());
    QCOMPARE(q.numRowsAffected(), 1);
    const auto list = [&](const QString& search) {
      return query(service, sources, "list", {{"openedOnly", true}, {"folder", root + "/" + batch + "/B令"},
                                             {"query", search}}).value("items").toArray();
    };
    const auto rows = list("");
    QCOMPARE(rows.size(), 6);
    const QStringList expected{"002", "BZ3027", "SZ51223", "SZ51223", "900", "901"};
    for (int i = 0; i < rows.size(); ++i)
      QCOMPARE(rows.at(i).toObject().value("metadata").toObject().value("commandCode").toString(), expected.at(i));
    const auto meta = query(service, sources, "metadata.get", {{"resourceId", rid}}).value("metadata").toObject();
    QCOMPARE(meta.value("commandCode").toString(), QString("BZ3027"));
    QCOMPARE(meta.value("bNumber").toString(), QString("527"));
    QCOMPARE(meta.value("sourceCommandId").toString(), QString("SW_XLSX_MENU_0527"));
    QCOMPARE(list("bz3027").size(), 1);
    QCOMPARE(list("527").size(), 1);
    const auto duplicates = list("sz51223");
    QCOMPARE(duplicates.size(), 2);
    QCOMPARE(duplicates.first().toObject().value("resourceId").toString(), ResourceScope::id("library", batch + "/B令/0832.bin"));
    QCOMPARE(duplicates.last().toObject().value("resourceId").toString(), ResourceScope::id("library", batch + "/B令/0836.bin"));
  }

  void masterBatchesShareBusinessFoldersWithoutMovingReferences() {
    QTemporaryDir temp;
    const auto root = temp.filePath("library"), state = temp.filePath("state");
    const QStringList batches{"VTC-SW-0123456789AB", "VTC-SW-0123456789CD", "VTC-SW-0123456789EF"};
    const QStringList files{"器上指令/总线令/A.bin", "器上指令/总线令/B.bin", "前置站指令/C.bin"};
    QSet<QString> ids;
    for (int i = 0; i < batches.size(); ++i) {
      const auto dir = root + "/" + batches[i];
      QVERIFY(writeBin(dir + "/" + files[i]));
      QVERIFY(writeIndex(dir, files[i], i + 1));
      ids.insert(ResourceScope::id("library", batches[i] + "/" + files[i]));
    }
    QVERIFY(writeBin(root + "/手动/D.bin"));
    EventStore events(state);
    TcService service(state, events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library", root)};
    query(service, sources, "workset.openDirectory", {{"resourceId", ResourceScope::id("library", "")}});
    const auto group = root + "/主控导出";
    const auto list = [&](const QString& folder) {
      return query(service, sources, "list", {{"folder", folder}, {"openedOnly", true}});
    };
    const auto page = list(group);
    QCOMPARE(page.value("total").toInt(), 3);
    QCOMPARE(page.value("folders").toArray().size(), 3);
    QCOMPARE(list(group + "/器上指令").value("total").toInt(), 2);
    QCOMPARE(list(root + "/" + batches[0]).value("total").toInt(), 1);
    bool merged = false;
    for (const auto& entry : page.value("folders").toArray()) {
      const auto folder = entry.toObject();
      if (folder.value("path").toString() == group + "/器上指令/总线令") {
        QCOMPARE(folder.value("sourceFolders").toArray().size(), 2);
        merged = true;
      }
    }
    QVERIFY(merged);
    const auto summary = query(service, sources, "list", {{"openedOnly", true}, {"authoringSummary", true}});
    for (const auto& entry : summary.value("items").toArray()) {
      const auto item = entry.toObject();
      if (!ids.remove(item.value("resourceId").toString())) continue;
      QVERIFY(item.value("displayFolder").toString().startsWith(group + "/"));
      QVERIFY(QFileInfo::exists(item.value("path").toString()));
    }
    QVERIFY(ids.isEmpty());
    query(service, sources, "workset.remove", {{"folder", group + "/器上指令"}, {"expectedCount", 2}});
    QCOMPARE(list(group).value("total").toInt(), 1);
    QCOMPARE(list("").value("total").toInt(), 2);
    QVERIFY(QFileInfo::exists(root + "/" + batches[0] + "/" + files[0]));
    const auto selected = ResourceScope::id("library", batches[0] + "/器上指令");
    query(service, sources, "workset.openDirectory", {{"resourceId", selected}});
    QCOMPARE(list(group + "/器上指令").value("total").toInt(), 1);
  }

  void mergedCommandIdsRoundTripOnlyListedFiles() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands"), group = root + "/主控导出";
    const QString first = "VTC-SW-0123456789AB", second = "VTC-SW-0123456789CD";
    const auto scopeFor = [&](const QString& kind) {
      auto registered = source("library", root);
      registered["resourceKind"] = kind;
      const QJsonObject scope{{"modelId", "demo"}, {"sources", QJsonArray{registered}}};
      return ResourceScope(QJsonObject{{"modelId", "demo"}, {"scope", scope}});
    };
    const auto id = [](const QString& key) { return ResourceScope::id("library", key); };
    QJsonObject origins{{"command_catalog.json", first}};
    QVERIFY(writeBin(group + "/command_catalog.json"));
    QJsonArray refs;
    for (int i = 0; i < 12; ++i) {
      const auto path = "器上指令/总线令/" + QString::number(i) + ".bin";
      const auto batch = i % 2 ? first : second;
      origins[path] = batch;
      QVERIFY(writeBin(group + "/" + path));
      refs.append(id(batch + "/" + path));
    }
    const auto writeMapping = [&](const QJsonObject& entries) {
      QFile file(group + "/.vtc-master.json");
      const auto bytes = QJsonDocument(QJsonObject{{"schemaVersion", 1}, {"origins", entries}}).toJson();
      return file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size();
    };
    QVERIFY(writeMapping(origins));
    const auto scope = scopeFor("command_library");
    const auto dense = scope.registeredFiles(refs, {"bin"}, {}, 0, "command_library");
    QCOMPARE(dense.size(), refs.size());
    QSet<QString> expected;
    for (int i = 0; i < refs.size(); ++i) {
      const auto legacy = refs.at(i).toString();
      const auto path = "主控导出/器上指令/总线令/" + QString::number(i) + ".bin";
      const auto physical = id(path);
      expected.insert(legacy);
      QCOMPARE(scope.stableCommandId(physical), legacy);
      QCOMPARE(scope.physicalCommandId(legacy), physical);
      QCOMPARE(scope.resolveKind(legacy, "command_library"), root + "/" + path);
      QCOMPARE(scope.resolve(physical), scope.resolve(legacy));
      QCOMPARE(dense.at(i).toObject().value("resourceId").toString(), legacy);
      QCOMPARE(dense.at(i).toObject().value("path").toString(), root + "/" + path);
    }
    const auto listed = scope.enumerate({"bin"}, "library", 0, "主控导出/器上指令", "command_library");
    QCOMPARE(listed.size(), refs.size());
    for (const auto& row : listed) QVERIFY(expected.remove(row.toObject().value("resourceId").toString()));
    QVERIFY(expected.isEmpty());
    QCOMPARE(scope.resolve(id(first + "/command_catalog.json")), group + "/command_catalog.json");
    QVERIFY_EXCEPTION_THROWN(scope.resolve(id(first), true), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(scope.resolve(id(first + "/器上指令/总线令/0.bin")), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(scopeFor("tc_protocol").resolve(refs.first().toString()), RuntimeError);
    QVERIFY(writeBin(group + "/manual.bin"));
    QCOMPARE(scope.stableCommandId(id("主控导出/manual.bin")), id("主控导出/manual.bin"));
    QVERIFY_EXCEPTION_THROWN(scope.resolve(id(first + "/manual.bin")), RuntimeError);
    // An independently restored directory wins for that batch only.
    QVERIFY(writeBin(root + "/" + second + "/器上指令/总线令/0.bin"));
    const auto restored = scopeFor("command_library");
    QCOMPARE(restored.resolve(refs.first().toString()), root + "/" + second + "/器上指令/总线令/0.bin");
    QCOMPARE(restored.resolve(refs.at(1).toString()), group + "/器上指令/总线令/1.bin");
    QVERIFY(writeMapping({{"../escape.bin", first}}));
    QVERIFY_EXCEPTION_THROWN(scopeFor("command_library").resolve(refs.at(1).toString()), RuntimeError);
    QVERIFY(writeMapping({{"manual.bin", "../another"}}));
    QVERIFY_EXCEPTION_THROWN(scopeFor("command_library").resolve(refs.at(1).toString()), RuntimeError);
  }

  void masterExportOfflineFixture() {
    const auto fixture = qEnvironmentVariable("VTSUITE_MASTER_COMMAND_FIXTURE");
    if (fixture.isEmpty()) QSKIP("Set VTSUITE_MASTER_COMMAND_FIXTURE to an unpacked command fixture.");
    const auto root = QFileInfo(fixture).canonicalFilePath();
    QVERIFY(!root.isEmpty());
    QTemporaryDir temp;
    const auto state = temp.filePath("state");
    EventStore events(state);
    TcService service(state, events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("library", root)};
    const QJsonObject context{{"modelId", "demo"}, {"sources", sources}};
    const ResourceScope scope(QJsonObject{{"modelId", "demo"}, {"scope", context}});
    const auto group = root + "/主控导出";
    QVERIFY(QFileInfo(group).isDir());
    const auto mapping = QJsonDocument::fromJson(readBounded(group + "/.vtc-master.json", 8 * 1024 * 1024)).object();
    const auto origins = mapping.value("origins").toObject();
    QSet<QString> legacyBatches, pending;
    for (auto it = origins.constBegin(); it != origins.constEnd(); ++it) {
      const auto batch = it.value().toString();
      QVERIFY(batch.startsWith("VTC-SW-"));
      legacyBatches.insert(batch);
      if (it.key().endsWith(".bin", Qt::CaseInsensitive)) pending.insert(it.key());
    }
    QCOMPARE(legacyBatches.size(), 4);
    for (const auto& batch : legacyBatches) QVERIFY(!QFileInfo::exists(root + "/" + batch));
    QCOMPARE(pending.size(), 3379);
    const auto opened = query(service, sources, "workset.openDirectory", {{"resourceId", ResourceScope::id("library", "")}});
    const auto page = query(service, sources, "list", {{"folder", group}, {"openedOnly", true}});
    QCOMPARE(page.value("total"), opened.value("openedCount"));
    int total = 0, offset = 0;
    for (;;) {
      const auto part = query(service, sources, "list",
        {{"openedOnly", true}, {"authoringSummary", true}, {"limit", 2000}, {"offset", offset}});
      for (const auto& entry : part.value("items").toArray()) {
        const auto item = entry.toObject();
        const auto actual = item.value("path").toString();
        QVERIFY(actual.startsWith(group + "/"));
        QVERIFY(QFileInfo(actual).isFile());
        const auto relative = actual.mid(group.size() + 1);
        QVERIFY(pending.remove(relative));
        const auto expected = ResourceScope::id("library", origins.value(relative).toString() + "/" + relative);
        QCOMPARE(item.value("resourceId").toString(), expected);
        QCOMPARE(scope.resolveKind(expected, "command_library"), actual);
        ++total;
      }
      if (part.value("nextOffset").isNull()) break;
      QVERIFY(part.value("nextOffset").toInt() > offset);
      offset = part.value("nextOffset").toInt();
    }
    QVERIFY(pending.isEmpty());
    QCOMPARE(total, page.value("total").toInt());
    QCOMPARE(total, 3379);
    qInfo() << "Master export commands" << total << "first page folders" << page.value("folders").toArray().size();
  }

  void originalCommandsUseLiveIndexWithoutChangingFiles() {
    QTemporaryDir temp;
    const auto root = temp.filePath("commands");
    const QString bin = "界面/下拉框指令/0001-0100/001.bin";
    const auto path = root + "/" + bin;
    const auto rid = ResourceScope::id("original", bin);
    const auto directoryId = ResourceScope::id("original", "");
    QVERIFY(writeBin(path));
    const auto hash = fileVersion(path);
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("original", root)};
    auto save = [&](const QJsonObject& bins) {
      QFile file(root + "/bin-settings.json");
      QVERIFY(file.open(QIODevice::WriteOnly));
      file.write(QJsonDocument(QJsonObject{{"schema_version", "1.0"}, {"bins", bins}}).toJson());
    };
    // A generic BIN store may have the same filename and ordinary entries.
    save({{bin, QJsonObject{{"target_type", "standard"}}}});
    query(service, sources, "workset.openDirectory", {{"resourceId", directoryId}});
    QVERIFY(!query(service, sources, "metadata.get", {{"resourceId", rid}}).value("metadata").toObject().contains("vtcNode"));
    const QJsonObject control{{"function_id", 1}, {"interface_id", 2}, {"unit_id", 0}, {"node", "VXWORK"}};
    const QJsonObject binding{{"sunwise_control", control}, {"name", "示例"}, {"sha256", hash}};
    const QJsonObject entry{{"main_control_binding", binding}, {"binary_payload_semantics", "command_payload"},
                            {"resource_id", "SW_XLSX_MENU_0001"}, {"target_type", "standard"}};
    save({{bin, entry}});
    const auto indexHash = fileVersion(root + "/bin-settings.json");
    // Existing worksets must be upgraded on read, even before re-opening.
    const auto page = query(service, sources, "list", {{"openedOnly", true}, {"folder", root + "/界面/B令"}});
    QCOMPARE(page.value("total").toInt(), 1);
    const auto metadata = page.value("items").toArray().first().toObject().value("metadata").toObject();
    QCOMPARE(metadata.value("commandCode").toString(), QString("0001"));
    QCOMPARE(metadata.value("vtcNode").toString(), QString("VXWORK"));
    QCOMPARE(metadata.value("catalogHash").toString(), hash);
    QCOMPARE(metadata.value("vtcControl").toObject(), control);
    QVERIFY(writeBin(root + "/extra.bin"));
    QVERIFY(writeBin(root + "/note.txt"));
    const auto opened = query(service, sources, "workset.openDirectory", {{"resourceId", directoryId}});
    QCOMPARE(opened.value("openedCount").toInt(), 1);
    QCOMPARE(opened.value("skippedUnindexed").toInt(), 1);
    QCOMPARE(opened.value("payloadsRead").toInt(), 0);
    const QJsonArray aliases{sources.first(), source("leaf", path, "file")};
    const QJsonObject args{{"resourceId", ResourceScope::id("leaf", "")}};
    QCOMPARE(query(service, aliases, "metadata.get", args).value("metadata").toObject(), metadata);
    QVERIFY_EXCEPTION_THROWN(query(service, aliases, "metadata.update", args), RuntimeError);
    QVERIFY_EXCEPTION_THROWN(query(service, aliases, "import", args), RuntimeError);
    QCOMPARE(query(service, aliases, "verify", args).value("payloadHash").toString(), hash);
    QCOMPARE(fileVersion(root + "/bin-settings.json"), indexHash);
    QCOMPARE(fileVersion(path), hash);
    auto named = entry;
    auto namedBinding = binding;
    named["resource_id"] = "SW_E732E6A09974424D827BAF0DABF118E2";
    for (auto text : {"BZ2001转太阳定向", "BZ2024GNC开始发送空空数据"}) {
      const auto label = QString::fromUtf8(text);
      namedBinding["name"] = label;
      named["main_control_binding"] = namedBinding;
      save({{bin, named}});
      const auto listed = query(service, sources, "list", {{"openedOnly",true},{"search",label.left(6)}});
      QCOMPARE(listed.value("total").toInt(), 1);
      const auto item = listed.value("items").toArray().first().toObject().value("metadata").toObject();
      QCOMPARE(item.value("commandCode").toString(), label.left(6));
      QCOMPARE(item.value("commandName").toString(), label.mid(6));
      QCOMPARE(item.value("sourceCommandId"), named.value("resource_id"));
      QCOMPARE(query(service, sources, "metadata.get", {{"resourceId",rid}}).value("metadata").toObject(), item);
      QCOMPARE(fileVersion(path),hash);
    }
    save({{bin,entry}});
    QFile changed(path);
    QVERIFY(changed.open(QIODevice::Append));
    changed.write("x");
    changed.close();
    QVERIFY_EXCEPTION_THROWN(query(service, sources, "verify", {{"resourceId", rid}}), RuntimeError);
  }

  void registeredIndexRequiresExactBytesAndScopedPaths() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands");
    const QString relative = "group/cmd.bin";
    const auto file = root + "/" + relative;
    QVERIFY(writeBin(file));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("original", root)};
    const QJsonObject args{{"resourceId", ResourceScope::id("original", relative)}};
    auto metadata = [&] { return query(service, sources, "metadata.get", args).value("metadata").toObject(); };
    auto function = [&] { return metadata().value("vtcControl").toObject().value("function_id").toInt(-1); };
    QVERIFY(writeIndex(root, relative, 1));
    const auto index = root + "/bin-settings.json";
    const auto size = QFileInfo(index).size();
    const auto stamp = QFileInfo(index).lastModified();
    QCOMPARE(function(), 1);
    QCOMPARE(function(), 1);
    QVERIFY(writeIndex(root, relative, 2));
    QFile sidecar(index);
    QVERIFY(sidecar.open(QIODevice::ReadWrite));
    QVERIFY(sidecar.setFileTime(stamp, QFileDevice::FileModificationTime));
    sidecar.close();
    QCOMPARE(QFileInfo(index).size(), size);
    QCOMPARE(QFileInfo(index).lastModified(), stamp);
    QCOMPARE(function(), 2);

    // Registering only the leaf file no longer authorizes reading its parent's index.
    const auto leaf = query(service, {source("leaf", file, "file")}, "metadata.get",
                            {{"resourceId", ResourceScope::id("leaf", "")}});
    QVERIFY(!leaf.value("metadata").toObject().contains("vtcNode"));
    QVERIFY_EXCEPTION_THROWN(query(service, {}, "metadata.get", args), RuntimeError);
    QVERIFY(writeIndex(root, relative, 2, "BADBAD"));
    QCOMPARE(QFileInfo(index).size(), size);
    try { metadata(); QFAIL("Invalid replacement reused an old control binding"); }
    catch (const RuntimeError& e) { QCOMPARE(e.code, "VTC_INDEX_INVALID"); }
    QVERIFY(QFile::remove(index));
    QVERIFY(!metadata().contains("vtcNode"));
  }

  void registeredIndexStillChecksNestedConflicts() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands");
    const auto child = root + "/group";
    QVERIFY(writeBin(child + "/cmd.bin"));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const QJsonArray sources{source("original", root)};
    const QJsonObject args{{"resourceId", ResourceScope::id("original", "group/cmd.bin")}};
    auto function = [&] {
      const auto result = query(service, sources, "metadata.get", args);
      return result.value("metadata").toObject().value("vtcControl").toObject().value("function_id").toInt(-1);
    };
    QVERIFY(writeIndex(root, "group/cmd.bin", 1));
    QCOMPARE(function(), 1);
    QVERIFY(writeIndex(child, "cmd.bin", 2));
    for (int attempt = 0; attempt < 2; ++attempt) {
      try { function(); QFAIL("Nested sidecars bound the same file twice"); }
      catch (const RuntimeError& e) { QCOMPARE(e.code, "VTC_INDEX_INVALID"); }
    }
    QVERIFY(QFile::remove(child + "/bin-settings.json"));
    QCOMPARE(function(), 1);
  }

  void vtcIndexedSourcesStayReadOnlyAcrossRegistrations() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library");
    const QString folder = "VTC-SW-0123456789AB";
    const QString child = "组/测试.bin";
    const auto path = root + "/" + folder + "/" + child;
    QVERIFY(writeBin(path));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 {
        qFatal("No datagram writer should be reached");
      });
    const auto library = source("library", root);
    const QJsonObject endpoint{{"host","127.0.0.1"},{"port",50006},{"mode","simulation"},{"enabled",true},
      {"wrapStandard",true},{"standardEnvelope","zlq_eb90"}};
    const QJsonObject settingsScope{{"modelId","demo"},{"rootPath",temp.path()},{"sources",QJsonArray{library}}};
    service.call("tc.interface.update",{{"modelId","demo"},{"scope",settingsScope},{"configuration",endpoint}});
    const auto folderId = ResourceScope::id("library", folder);
    const auto fileId = ResourceScope::id("library", folder + "/" + child);
    const QJsonObject control{{"function_id", 1}, {"unit_id", 0}, {"interface_id", 2}, {"node", "VXWORK"}};
    const QJsonObject binding{{"name", "示例"}, {"sha256", fileVersion(path)}, {"sunwise_control", control}};
    const QJsonObject entry{{"resource_id", "SW_123456789ABCDEF0"}, {"target_type", "standard"},
      {"binary_payload_semantics", "command_payload"}, {"main_control_binding", binding}};
    QFile settings(root + "/" + folder + "/bin-settings.json");
    const auto save = [&](const QString& relative) {
      const auto data = QJsonDocument(QJsonObject{{"schema_version", "1.0"},
        {"bins", QJsonObject{{relative, entry}}}}).toJson();
      QVERIFY(settings.open(QIODevice::WriteOnly));
      QCOMPARE(settings.write(data), data.size());
      settings.close();
    };
    const auto readOnly = [&](const QJsonObject& registration, const QString& id, bool indexed) {
      const QJsonObject args{{"resourceId", id}, {"metadata", QJsonObject{{"payloadSemantics", "full_datagram"}}}};
      for (const auto* method : {"metadata.update", "export", "import"}) {
        try { query(service, {registration}, method, args); QFAIL("Protected VTC BIN was writable"); }
        catch (const RuntimeError& e) { QCOMPARE(e.code, "VTC_CONTROL_UNSUPPORTED"); }
      }
      const QJsonObject scope{{"modelId", "demo"}, {"rootPath", temp.path()}, {"sources", QJsonArray{registration}}};
      const QJsonObject request{{"modelId", "demo"}, {"scope", scope}, {"resourceId", id}};
      if (indexed) {
        const auto preview = service.previewForTesting(request);
        QCOMPARE(preview.value("interface_snapshot").toObject().value("standardEnvelope"), "zlq_eb90");
        QCOMPARE(preview.value("dependency").toObject().value("bin_metadata").toObject().value("vtcControl"), control);
        return;
      }
      try {
        service.previewForTesting(request);
        QFAIL("Unindexed VTC source package accepted as normal BIN");
      } catch (const RuntimeError& e) { QCOMPARE(e.code, "VTC_CONTROL_UNSUPPORTED"); }
    };
    readOnly(library, fileId, false);
    save("missing.bin");
    try {
      query(service, {library}, "workset.openDirectory", {{"resourceId", folderId}});
      QFAIL("Broken sidecar accepted");
    } catch (const RuntimeError& e) { QCOMPARE(e.code, "VTC_INDEX_INVALID"); }
    QCOMPARE(query(service, {library}, "workset.list").value("total").toInt(), 0);
    save(child);
    const auto result = query(service, {library}, "workset.openDirectory", {{"resourceId", folderId}});
    QCOMPARE(result.value("openedCount").toInt(), 1);
    QCOMPARE(result.value("payloadsRead").toInt(), 0);
    const auto meta = query(service, {library}, "verify", {{"resourceId", fileId}}).value("metadata").toObject();
    QCOMPARE(meta.value("commandName").toString(), "示例");
    QCOMPARE(meta.value("category").toString(), "组");
    QCOMPARE(meta.value("sourceCommandId"), entry.value("resource_id"));
    QCOMPARE(meta.value("catalogHash"), binding.value("sha256"));
    QCOMPARE(meta.value("vtcNode").toString(), "VXWORK");
    QCOMPARE(meta.value("vtcControl").toObject(), control);
    QCOMPARE(meta.value("commandCode").toString(), "SW_9ABCDEF0");
    for (const auto* term : {"ZLQ_9ABCDEF0", "zlq_123456789abcdef0", "SW_9ABCDEF0", "SW_123456789ABCDEF0"}) {
      const auto matches = query(service, {library}, "list", {{"openedOnly", true}, {"query", term}});
      QCOMPARE(matches.value("total").toInt(), 1);
      QCOMPARE(matches.value("items").toArray().first().toObject().value("resourceId").toString(), fileId);
    }
    readOnly(library, fileId, true);
    readOnly(source("nested", path, "file"), ResourceScope::id("nested", ""), false);
  }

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

  void batchInjectionMatchesMainControllerAndGuardsTheSelectedScope() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands"), state = temp.filePath("state");
    const auto raw = QByteArray::fromHex("1601C0000005000300010105");
    // SunwiseSendFile, independent fixture from docs/zlq-parity.md.
    const auto wire = QByteArray::fromHex("EB90EB90240000000000000001000000010000005315200000001104"
                                         "1601C00000050003000101059F040000");
    auto write = [&](const QString& file, const QByteArray& data) {
      QVERIFY(writeBin(file));
      QFile out(file); QVERIFY(out.open(QIODevice::WriteOnly)); QCOMPARE(out.write(data), data.size());
    };
    write(root + "/A/first.bin",raw);
    write(root + "/A/sub/second.bin",raw);
    write(root + "/A/complete.bin",wire);
    write(root + "/A/large.bin",QByteArray(65536, 'x'));
    write(root + "/AB/other.bin",raw);
    EventStore events(state);
    TcService service(state,events,"offline",[](const QByteArray&,const QString&,quint16,QString*) -> qint64 {
      qFatal("Batch settings must never write a datagram");
    });
    auto id = [](const QString& path) { return ResourceScope::id("library",path); };
    const QJsonArray sources{source("library",root)};
    const QJsonObject legacyEndpoint{{"host","127.0.0.1"},{"port",50006},{"mode","simulation"},{"enabled",true},
      {"wrapStandard",true},{"standardEnvelope","zlq_eb90"}};
    const QJsonObject scope{{"modelId","demo"},{"rootPath",temp.path()},{"sources",sources},{"actor",QJsonObject{{"kind","ui"}}},
      {"interfaceConfigurations",QJsonObject{{"revision","initial"},{"standard",legacyEndpoint}}}};
    query(service,sources,"workset.openDirectory",{{"resourceId",id("")}});
    QJsonObject args{{"modelId","demo"},{"scope",scope},{"folder",root+"/A"},{"targetType","standard"},
      {"injection",true},{"defaultInterfaceId","standard"},{"interfaceRevision","initial"},{"replaceExisting",false}};
    auto preview = [&]() { return service.call("tc.bin.edit.routePreview",args); };
    auto apply = [&]() { return service.call("tc.bin.edit.routeApply",args); };
    auto meta = [&](const QString& path) {
      return query(service,sources,"metadata.get",{{"resourceId",id(path)}}).value("metadata").toObject();
    };
    const auto result = preview();
    QCOMPARE(result.value("matched").toInt(),4);
    QCOMPARE(result.value("count").toInt(),2);
    QCOMPARE(QByteArray::fromHex(result.value("sample").toObject().value("hex").toString().toLatin1()),wire);
    QVERIFY(!meta("A/first.bin").contains("defaultInterfaceId"));
    args["previewToken"] = result.value("previewToken");
    write(root+"/A/sub/second.bin","changed");
    QVERIFY_EXCEPTION_THROWN(apply(), RuntimeError);
    QVERIFY(!meta("A/first.bin").contains("defaultInterfaceId"));
    write(root+"/A/sub/second.bin",raw);
    args["interfaceRevision"]="stale";
    QVERIFY_EXCEPTION_THROWN(apply(), RuntimeError);
    args["interfaceRevision"]="initial";
    QCOMPARE(apply().value("count").toInt(),2);
    QCOMPARE(meta("A/first.bin").value("defaultInterfaceId"),"standard");
    QCOMPARE(meta("A/sub/second.bin").value("defaultInterfaceId"),"standard");
    QVERIFY(!meta("A/complete.bin").contains("defaultInterfaceId"));
    QVERIFY(!meta("AB/other.bin").contains("defaultInterfaceId"));
    QCOMPARE(preview().value("count").toInt(),0);
    // A named interface with a different layout must never impersonate closed-loop injection.
    QJsonObject custom{{"targetType","standard"},{"host","127.0.0.1"},{"port",50102},{"mode","simulation"},
      {"interfaceId","a47d479f-2a30-4b46-bf5b-267680117080"},{"interfaceName","Test route"},
      {"enabled",true},{"wrapStandard",true},{"standardEnvelope","dms_eb90"}};
    auto named = scope;
    auto configure = [&]() {
      named["interfaceConfigurations"] = QJsonObject{{"revision","r2"},{"routes",QJsonArray{custom}}};
      args["scope"] = named;
    };
    configure();
    args["defaultInterfaceId"] = custom.value("interfaceId");
    args["interfaceRevision"] = "r2";
    args["replaceExisting"] = true;
    QVERIFY_EXCEPTION_THROWN(preview(), RuntimeError);
    const auto legacy = custom;
    custom["standardEnvelope"] = "sunwise_control";
    custom["controlNode"] = "VXWORKBB";
    custom["controlDefaults"] = QJsonObject{{"function_id",5459},{"interface_id",32},{"unit_id",0}};
    custom["controlSplit994"] = false;
    custom["controlPrefixHex"] = "001104";
    configure();
    const auto preset = preview();
    QCOMPARE(preset.value("count").toInt(),2);
    QCOMPARE(QByteArray::fromHex(preset.value("sample").toObject().value("hex").toString().toLatin1()),wire);
    QJsonObject edit{{"modelId","demo"},{"scope",named},{"resourceId",id("AB/other.bin")}};
    const auto opened = service.call("tc.bin.edit.open",edit);
    QVERIFY(opened.value("editableMetadata").toBool());
    QVERIFY(!opened.value("file").toObject().isEmpty());
    for (const auto key : {"revision","name","hex"}) edit[key] = opened.value(key);
    edit["defaultInterfaceId"] = custom.value("interfaceId");
    edit["interfaceRevision"] = "r2";
    edit["commandCode"] = "tc_01";
    edit["category"] = "Injection";
    auto simulate = [&]() { return service.call("tc.bin.edit.preview",edit); };
    const auto report = simulate();
    QCOMPARE(report.value("datagramSizes").toArray(),QJsonArray{44});
    QCOMPARE(QByteArray::fromHex(report.value("hex").toString().toLatin1()),wire);
    QVERIFY(!meta("AB/other.bin").contains("category"));
    edit["commandCode"] = "bad code";
    QVERIFY_EXCEPTION_THROWN(simulate(),RuntimeError);
    edit["commandCode"] = "tc_01";
    edit["hex"] = QString::fromLatin1(wire.toHex());
    QVERIFY_EXCEPTION_THROWN(simulate(),RuntimeError);
    edit["hex"] = opened.value("hex");
    for (const auto& bad : {QString("001"),QString("XX"),QString(514,'A')}) {
      custom["controlPrefixHex"] = bad;
      configure();
      edit["scope"] = named;
      QVERIFY_EXCEPTION_THROWN(simulate(),RuntimeError);
    }
    custom["controlPrefixHex"] = "001104";
    custom["controlSuffixHex"] = "ABCD";
    configure();
    edit["scope"] = named;
    QVERIFY_EXCEPTION_THROWN(preview(),RuntimeError);
    QCOMPARE(QByteArray::fromHex(simulate().value("hex").toString().toLatin1()).mid(25,17),
             QByteArray::fromHex("001104") + raw + QByteArray::fromHex("ABCD"));
    custom = legacy;
    custom["standardEnvelope"] = "zlq_eb90";
    configure();
    args["replaceExisting"] = false;
    QCOMPARE(preview().value("count").toInt(),0);
    args["replaceExisting"] = true;
    args["previewToken"] = preview().value("previewToken");
    QCOMPARE(apply().value("count").toInt(),2);
    QCOMPARE(meta("A/first.bin").value("defaultInterfaceId"),custom.value("interfaceId"));
    args["scope"] = scope;
    args["interfaceRevision"] = "initial";
    args["defaultInterfaceId"] = "standard";
    args.remove("folder");
    args["resourceIds"]=QJsonArray{id("AB/other.bin")};
    args["previewToken"]=preview().value("previewToken");
    QCOMPARE(apply().value("count").toInt(),1);
    QCOMPARE(meta("AB/other.bin").value("defaultInterfaceId"),"standard");
    QVERIFY_EXCEPTION_THROWN(service.call("tc.bin.edit.save",edit), RuntimeError);
    const auto latest = service.call("tc.bin.edit.open",edit);
    edit["revision"] = latest.value("revision");
    edit["name"] = "Edited";
    edit["hex"] = "AABB";
    QCOMPARE(service.call("tc.bin.edit.save",edit).value("status"), "OK");
    const auto saved = service.call("tc.bin.edit.open",edit);
    QCOMPARE(saved.value("commandCode"),"TC_01");
    QCOMPARE(saved.value("category"),"Injection");
    QCOMPARE(saved.value("hex"),"AABB");
    QCOMPARE(saved.value("name"),"Edited");
    QCOMPARE(saved.value("defaultInterfaceId"),custom.value("interfaceId"));
    QFile original(root+"/AB/other.bin"); QVERIFY(original.open(QIODevice::ReadOnly));
    QCOMPARE(original.readAll(),raw);
    QFile unchanged(root+"/A/first.bin"); QVERIFY(unchanged.open(QIODevice::ReadOnly));
    QCOMPARE(unchanged.readAll(),raw);
  }

  void splitAssignmentResolvesCurrentBindingPerCommand() { try {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands"), state = temp.filePath("state");
    const QJsonArray sources{source("library",root)};
    auto id = [](const QString& path) { return ResourceScope::id("library",path); };
    const auto indexed = id("indexed/a.bin"), manual = id("manual.bin"), plain = id("plain.bin");
    QVERIFY(writeBin(root+"/indexed/a.bin"));
    QVERIFY(writeBin(root+"/manual.bin"));
    QVERIFY(writeBin(root+"/plain.bin"));
    const auto hash = fileVersion(root+"/indexed/a.bin");
    const QJsonObject control{{"node","VXWORKBB"},{"function_id",5459},{"interface_id",32},{"unit_id",0},{"split_994",false}};
    const QJsonObject binding{{"sunwise_control",control},{"name","示例"},{"sha256",hash}};
    const QJsonObject entry{{"main_control_binding",binding},{"binary_payload_semantics","command_payload"},
                            {"resource_id","SW_TEST_01"},{"target_type","standard"}};
    const auto index = root+"/indexed/bin-settings.json";
    QFile settings(index);
    QVERIFY(settings.open(QIODevice::WriteOnly));
    QVERIFY(settings.write(QJsonDocument(QJsonObject{{"schema_version","1.0"},
      {"bins",QJsonObject{{"a.bin",entry}}}}).toJson())>0);
    settings.close();
    const auto indexHash = fileVersion(index);
    const auto named = [](const QString& key, const QString& node) {
      return QJsonObject{{"targetType","standard"},{"host","127.0.0.1"},{"port",50102},{"mode","simulation"},
        {"interfaceId",key},{"interfaceName",key},{"controlNode",node},
        {"enabled",true},{"wrapStandard",true},{"standardEnvelope","sunwise_control"}};
    };
    const auto first = named("first","VXWORKBB"), other = named("other","VXWORK");
    auto alt = named("alt","VXWORKBB");
    alt["controlSplit994"] = true;
    auto prefixed = named("before","VXWORKBB");
    prefixed["controlPrefixHex"] = "001101";
    prefixed["controlDefaults"] = QJsonObject{{"function_id",5459},{"interface_id",32},{"unit_id",0}};
    prefixed["controlSplit994"] = false;
    auto after = prefixed;
    after["controlNode"] = "VXWORK";
    after["interfaceId"] = "after";
    after["interfaceName"] = "after";
    auto disabled = named("offline","VXWORK");
    disabled["enabled"] = false;
    auto configurations = [&](QJsonArray routes) {
      return QJsonObject{{"modelId","demo"},{"sources",sources},{"actor",QJsonObject{{"kind","ui"}}},
          {"interfaceConfigurations",QJsonObject{{"revision","r2"},{"routes",routes},{"standard",QJsonObject{
              {"host","127.0.0.1"},{"port",50006},{"mode","simulation"},{"enabled",true},
              {"wrapStandard",true},{"standardEnvelope","zlq_eb90"}}}}}};
    };
    const QJsonObject zlq{{"targetType","standard"},{"host","127.0.0.1"},{"port",50102},{"mode","simulation"},
        {"interfaceId","zlq"},{"interfaceName","zlq"},{"enabled",true},{"wrapStandard",true},{"standardEnvelope","zlq_eb90"}};
    auto dms = zlq;
    dms["interfaceId"] = "dms";
    dms["standardEnvelope"] = "dms_eb90";
    const QJsonArray routes{first,other,alt,prefixed,after,disabled,zlq,dms};
    const auto scope = configurations(routes);
    EventStore events(state);
    auto rejectSends = [](const QByteArray&,const QString&,quint16,QString*) -> qint64 {
      qFatal("Editing an interface or envelope must not send anything");
    };
    TcService tc(state,events,"offline",rejectSends);
    query(tc,sources,"workset.openDirectory",{{"resourceId",id("")}});
    auto meta = [&](const QString& rid) {
      return query(tc,sources,"metadata.get",{{"resourceId",rid}}).value("metadata").toObject();
    };
    const auto edit = [&](const QString& rid) {
      auto data = tc.call("tc.bin.edit.open",{{"modelId","demo"},{"scope",scope},{"resourceId",rid}});
      data["scope"] = scope;
      data["modelId"] = "demo";
      data["interfaceRevision"] = "r2";
      return data;
    };
    const QJsonObject numbers{{"function_id",17},{"interface_id",18},{"unit_id",19}};
    query(tc,sources,"metadata.update",{{"resourceId",manual},{"metadata",QJsonObject{{"targetType","dynamics"}}}});
    auto raw = edit(manual);
    QCOMPARE(raw.value("targetType"),"dynamics");
    raw["vtcControl"] = numbers;
    tc.call("tc.bin.edit.save",raw);
    const auto pair = [](const QString& from, const QString& to) { return QJsonObject{{"from",from},{"to",to}}; };
    QJsonObject args{{"modelId","demo"},{"scope",scope},{"folder",root},{"targetType","standard"},
        {"injection",false},{"interfaceRevision","r2"},{"replaceExisting",true},{"splitAssignment",true},
        {"defaultRouteIds",QJsonArray{"first","other"}},
        {"routeMap",QJsonArray{pair("first","other"),pair("standard","before")}}};
    const auto preview = [&]() { return tc.call("tc.bin.edit.routePreview",args); };
    const auto apply = [&]() { return tc.call("tc.bin.edit.routeApply",args); };
    auto noDefaults = scope;
    noDefaults["interfaceConfigurations"] = QJsonObject{{"revision","r2"},{"routes",routes}};
    args["scope"] = noDefaults;
    QCOMPARE(preview().value("count").toInt(),1); // No implicit route for the plain BIN.
    args["scope"] = scope;
    args.remove("targetType");
    const auto batch = preview();
    QCOMPARE(batch.value("matched").toInt(),3);
    QCOMPARE(batch.value("count").toInt(),2);
    QCOMPARE(batch.value("routeCounts").toObject().value("other"),1);
    QCOMPARE(batch.value("routeCounts").toObject().value("before"),1);
    QVERIFY(!meta(indexed).contains("defaultInterfaceId"));
    args["previewToken"] = batch.value("previewToken");
    const auto mapping = args.value("routeMap");
    args["routeMap"] = QJsonArray{pair("first","other"),pair("first","before")};
    QVERIFY_EXCEPTION_THROWN(preview(),RuntimeError);
    args["routeMap"] = QJsonArray{pair("first","alt"),pair("standard","before")};
    QVERIFY_EXCEPTION_THROWN(apply(),RuntimeError);
    args["routeMap"] = mapping;
    args["groupRules"] = QJsonArray{QJsonObject{{"node",""},{"payloadSemantics","command_payload"},
        {"hasControl",true},{"interfaceId","first"}}};
    QCOMPARE(preview().value("count").toInt(),3);
    QVERIFY_EXCEPTION_THROWN(apply(),RuntimeError);
    args.remove("groupRules");
    auto ambiguous = routes;
    ambiguous.append(named("another","VXWORKBB"));
    args["scope"] = configurations(ambiguous);
    args["defaultRouteIds"] = QJsonArray{"first","another"};
    QCOMPARE(preview().value("count").toInt(),1);
    QVERIFY_EXCEPTION_THROWN(apply(),RuntimeError);
    args["scope"] = scope;
    args["defaultRouteIds"] = QJsonArray{};
    QCOMPARE(preview().value("count").toInt(),1);
    args["defaultRouteIds"] = QJsonArray{"first","other"};
    QVERIFY(!meta(indexed).contains("defaultInterfaceId"));
    QCOMPARE(apply().value("count").toInt(),2);
    QCOMPARE(meta(indexed).value("defaultInterfaceId"),"other");
    QCOMPARE(meta(indexed).value("vtcControl").toObject(),control);
    QVERIFY(!meta(indexed).contains("editRevision"));
    QCOMPARE(meta(plain).value("defaultInterfaceId"),"before");
    QVERIFY(!meta(manual).contains("defaultInterfaceId"));

    // Change just the transport, retaining each command's effective envelope.
    args.remove("folder");
    args["resourceIds"] = QJsonArray{indexed,plain};
    args["routeMap"] = QJsonArray{pair("other","first"),pair("before","after")};
    args["replaceExisting"] = false;
    QCOMPARE(preview().value("count").toInt(),0);
    args["replaceExisting"] = true;
    args["previewToken"] = preview().value("previewToken");
    QCOMPARE(apply().value("count").toInt(),2);
    QCOMPARE(meta(indexed).value("defaultInterfaceId"),"first");
    QCOMPARE(meta(plain).value("defaultInterfaceId"),"after");
    args["routeMap"] = QJsonArray{pair("first","offline"),pair("after","missing")};
    QCOMPARE(preview().value("count").toInt(),0);

    // Prefixes are valid for plain data with manually assigned numbers.
    // Indexed data already has its own header and must stay untouched.
    args.remove("routeMap");
    args["defaultInterfaceId"] = "before";
    args["resourceIds"] = QJsonArray{indexed,manual};
    const auto single = preview();
    QCOMPARE(single.value("count").toInt(),1);
    QCOMPARE(single.value("sample").toObject().value("defaultInterfaceId"),"before");
    const auto hex = single.value("sample").toObject().value("hex").toString().remove(' ');
    QCOMPARE(hex.mid(40,16), "1100120013001101");
    args["previewToken"] = single.value("previewToken");
    QCOMPARE(apply().value("count").toInt(),1);
    QCOMPARE(meta(manual).value("vtcControl").toObject(),numbers);
    QCOMPARE(meta(manual).value("targetType"),"dynamics");
    QCOMPARE(meta(indexed).value("defaultInterfaceId"),"first");
    auto edited = edit(indexed);
    edited.remove("vtcControl");
    for (const auto route : {"before","dms","zlq"}) {
      edited["defaultInterfaceId"] = route;
      QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.preview",edited),RuntimeError);
      QVERIFY_EXCEPTION_THROWN(tc.call("tc.bin.edit.save",edited),RuntimeError);
    }
    edited["defaultInterfaceId"] = "other";
    tc.call("tc.bin.edit.save",edited);
    TcService reopened(state,events,"offline",rejectSends);
    query(reopened,sources,"workset.openDirectory",{{"resourceId",id("")}});
    const auto check = query(reopened,sources,"metadata.get",{{"resourceId",indexed}}).value("metadata").toObject();
    QCOMPARE(check.value("defaultInterfaceId"),"other");
    QCOMPARE(check.value("vtcControl").toObject(),control);
    QVERIFY(!check.contains("editRevision"));
    QCOMPARE(fileVersion(index),indexHash);
    for (const auto& leaf : {"/indexed/a.bin","/manual.bin","/plain.bin"}) QCOMPARE(fileVersion(root+leaf),hash);
  } catch (const RuntimeError& e) { QFAIL(qPrintable(e.code + ": " + e.message)); } }

  void splitAssignmentPreservesCompleteDatagramsOnlyOnUnwrappedRoutes() { try {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands"), state = temp.filePath("state");
    const QJsonArray sources{source("library",root)};
    const auto file = root+"/wire.bin", rid = ResourceScope::id("library","wire.bin");
    QVERIFY(writeBin(file));
    const auto hash = fileVersion(file);
    EventStore events(state);
    TcService tc(state,events,"offline",[](const QByteArray&,const QString&,quint16,QString*) -> qint64 {
      qFatal("Batch assignment must not write datagrams");
    });
    query(tc,sources,"workset.openDirectory",{{"resourceId",ResourceScope::id("library","")}});
    const QJsonObject route{{"targetType","standard"},{"host","127.0.0.1"},{"port",50102},{"mode","simulation"},
      {"interfaceId","complete"},{"interfaceName","Complete"},{"enabled",true},{"wrapStandard",false},
      {"completeDatagramOnly",true},{"standardEnvelope","eb65"}};
    auto wrapped = route;
    wrapped.remove("completeDatagramOnly");
    wrapped["interfaceId"]="wrapped";
    wrapped["wrapStandard"]=true;
    wrapped["standardEnvelope"]="zlq_eb90";
    const QJsonObject scope{{"modelId","demo"},{"sources",sources},{"actor",QJsonObject{{"kind","ui"}}},
        {"interfaceConfigurations",QJsonObject{{"revision","r2"},{"routes",QJsonArray{route,wrapped}}}}};
    QJsonObject args{{"modelId","demo"},{"scope",scope},{"folder",root},{"targetType","standard"},
        {"injection",false},{"interfaceRevision","r2"},{"replaceExisting",true},{"splitAssignment",true},
        {"defaultInterfaceId","complete"}};
    const auto preview = [&]() { return tc.call("tc.bin.edit.routePreview",args); };
    QCOMPARE(preview().value("count").toInt(),0); // Raw payload on a full-frame-only endpoint.
    query(tc,sources,"metadata.update",{{"resourceId",rid},{"metadata",QJsonObject{{"payloadSemantics","unknown"}}}});
    QCOMPARE(preview().value("count").toInt(),0);
    query(tc,sources,"metadata.update",{{"resourceId",rid},{"metadata",QJsonObject{{"payloadSemantics","full_datagram"}}}});
    args["splitAssignment"] = false;
    QCOMPARE(preview().value("count").toInt(),0); // Legacy behavior remains strict.
    args["splitAssignment"] = true;
    args["defaultInterfaceId"] = "wrapped";
    QCOMPARE(preview().value("count").toInt(),0);
    args["defaultInterfaceId"] = "complete";
    const auto verified = preview();
    QCOMPARE(verified.value("count").toInt(),1);
    QCOMPARE(verified.value("sample").toObject().value("hex"),"74 65 73 74");
    args["previewToken"] = verified.value("previewToken");
    QCOMPARE(tc.call("tc.bin.edit.routeApply",args).value("count").toInt(),1);
    const auto meta = query(tc,sources,"metadata.get",{{"resourceId",rid}}).value("metadata").toObject();
    QCOMPARE(meta.value("defaultInterfaceId"),"complete");
    QCOMPARE(meta.value("payloadSemantics"),"full_datagram");
    QCOMPARE(fileVersion(file),hash);
  } catch (const RuntimeError& e) { QFAIL(qPrintable(e.code + ": " + e.message)); } }

  void folderRemovalIncludesDescendantsAndPreservesSiblingPrefixesAndFiles() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands"), state = temp.filePath("state");
    const auto leaf = root + "/A/sub/deep/test.bin";
    QVERIFY(writeBin(leaf));
    QVERIFY(writeBin(root + "/A/sub/file.bin"));
    QVERIFY(writeBin(root + "/A/sub2/sibling.bin"));
    QVERIFY(writeBin(root + "/B/other.bin"));
    const auto library = source("library", root);
    EventStore events(state);
    TcService service(state, events, "offline",
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 { qFatal("Unexpected datagram"); });
    const auto load = [&](const QString& relative) {
      return query(service, {library}, "workset.openDirectory",
                   {{"resourceId", ResourceScope::id("library", relative)}}).value("openedCount").toInt();
    };
    QCOMPARE(load("A/sub"), 2);
    QCOMPARE(query(service, {library}, "list", {{"openedOnly", true}}).value("total").toInt(), 2);
    QCOMPARE(load("A/sub2"), 1);
    QCOMPARE(load("B"), 1);
    const auto alias = source("file", leaf, "file");
    const QJsonArray sources{library, alias};
    QJsonObject remove{{"folder", root + "/A/sub"}, {"expectedCount", 1}, {"selectedId", ResourceScope::id("file", "")}};
    QVERIFY_EXCEPTION_THROWN(query(service, sources, "workset.remove", remove), RuntimeError);
    QCOMPARE(query(service, sources, "list", {{"openedOnly", true}}).value("total").toInt(), 4);
    remove["expectedCount"] = 2;
    const auto result = query(service, sources, "workset.remove", remove);
    QCOMPARE(result.value("removedCount").toInt(), 2);
    QVERIFY(result.value("selectedRemoved").toBool());
    QVERIFY(!result.value("sourceFilesDeleted").toBool(true));
    QVERIFY(QFileInfo::exists(leaf));
    QVERIFY(QFileInfo::exists(root + "/A/sub/file.bin"));
    QCOMPARE(query(service, {library}, "list", {{"openedOnly", true}}).value("total").toInt(), 2);
    QCOMPARE(query(service, {library}, "list", {{"openedOnly", true}, {"folder", root + "/A/sub2"}}).value("total").toInt(), 1);
    QCOMPARE(load("A/sub/deep"), 1);
    QCOMPARE(query(service, {library}, "list", {{"openedOnly", true}}).value("total").toInt(), 3);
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
    const auto summary = query(service, {library}, "list", {{"openedOnly", true}, {"authoringSummary", true}, {"limit", 2000}});
    QCOMPARE(summary.value("total").toInt(), 2);
    QCOMPARE(summary.value("payloadsRead").toInt(-1), 0);
    QVERIFY(!summary.contains("folders"));
    const auto summaryPage = query(service, {library}, "list", {{"openedOnly", true}, {"authoringSummary", true}, {"offset", 1}, {"limit", 1}});
    QCOMPARE(summaryPage.value("items").toArray().first(), summary.value("items").toArray().last());
    QVERIFY(summaryPage.value("nextOffset").isNull());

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

  void listedMetadataMatchesCurrentFilesAndHonorsChangedRegistrations() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("library");
    const auto path = root + "/分组/一号.BIN";
    QVERIFY(writeBin(path));
    QVERIFY(writeBin(root + "/分组/二号.bin"));
    EventStore events(temp.filePath("state"));
    TcService service(temp.filePath("state"), events, "test");
    const auto library = source("library", root);
    const auto rootId = ResourceScope::id("library", "");
    const auto fileId = ResourceScope::id("library", "分组/一号.BIN");
    query(service, {library}, "workset.openDirectory", {{"resourceId",rootId}});
    auto check = [&]() {
      const auto listed = query(service, {library}, "list", {{"openedOnly",true},{"query","一号"}});
      QCOMPARE(listed.value("total").toInt(),1);
      const auto row = listed.value("items").toArray().first().toObject();
      QCOMPARE(row.value("resourceId").toString(),fileId);
      const auto actual = fileMetadata(QFileInfo(path).canonicalFilePath());
      for (const auto& key : actual.keys()) QCOMPARE(row.value(key),actual.value(key));
    };
    check();
    QFile file(path);
    QVERIFY(file.open(QIODevice::Append));
    QCOMPARE(file.write("changed"),7);
    file.close();
    check();
    auto other = source("other",root + "/分组");
    other["resourceKind"] = "tm_protocol";
    QCOMPARE(query(service,{library,other},"list",{{"openedOnly",true}}).value("total").toInt(),0);
    QVERIFY(file.remove());
    QCOMPARE(query(service,{library},"workset.list").value("total").toInt(),1);
  }

  void denseWorksetListsOnlyRequestedCurrentFilesInOrder() {
    QTemporaryDir temp;
    QVERIFY(temp.isValid());
    const auto root = temp.filePath("commands");
    const auto folder = root + "/group";
    const auto library = source("library", root);
    QJsonArray ids;
    for (int i = 20; i >= 0; --i) {
      const auto leaf = QString::number(i) + ".BIN";
      QVERIFY(writeBin(folder + "/" + leaf));
      if (i) ids.append(ResourceScope::id("library", "group/" + leaf));
    }
    ids.append(ids.first());
    ids.append(ResourceScope::id("library", "group/missing.bin"));
    const auto list = [&](QJsonArray sources) {
      const ResourceScope scope(QJsonObject{{"modelId","demo"}, {"scope",QJsonObject{
          {"modelId","demo"}, {"sources",sources}}}});
      return scope.registeredFiles(ids, {"bin"}, {}, 0, "command_library");
    };
    const auto before = list({library});
    QCOMPARE(before.size(), 20);
    for (int i = 0; i < before.size(); ++i)
      QCOMPARE(before.at(i).toObject().value("resourceId"), ids.at(i));
    auto named = source("named", folder + "/10.BIN", "file");
    const auto specific = list({library, named});
    QCOMPARE(specific.size(), 20);
    QCOMPARE(specific.at(10).toObject().value("resourceId").toString(), ResourceScope::id("named", ""));
    named["resourceKind"] = "tm_protocol";
    const auto filtered = list({library, named});
    QCOMPARE(filtered.size(), 19);
    for (const auto& row : filtered) QVERIFY(row.toObject().value("name") != "10.BIN");
    QFile changed(folder + "/20.BIN");
    QVERIFY(changed.open(QIODevice::Append));
    QCOMPARE(changed.write("extra"), 5);
    changed.close();
    QVERIFY(QFile::remove(folder + "/19.BIN"));
    const auto after = list({library});
    QCOMPARE(after.size(), 19);
    QCOMPARE(after.first().toObject().value("size").toInt(), 9);
    QCOMPARE(after.at(1).toObject().value("name").toString(), QStringLiteral("18.BIN"));
    auto reclassified = source("other", folder);
    reclassified["resourceKind"] = "tm_protocol";
    QCOMPARE(list({library, reclassified}).size(), 0);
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
