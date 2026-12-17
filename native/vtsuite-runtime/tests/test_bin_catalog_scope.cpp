#include "RuntimeError.h"
#include "TcService.h"
#include <QDir>
#include <QFile>
#include <QJsonDocument>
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
    QCOMPARE(submit(rows).value("count").toInt(),52);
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
    QFile changed(path);
    QVERIFY(changed.open(QIODevice::Append));
    changed.write("x");
    changed.close();
    QVERIFY_EXCEPTION_THROWN(query(service, sources, "verify", {{"resourceId", rid}}), RuntimeError);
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
