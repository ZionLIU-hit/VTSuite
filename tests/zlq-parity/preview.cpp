// Offline oracle consumer. Link the production core without duplicating any framing code.
#include "RuntimeError.h"
#include "TcService.h"
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QTemporaryDir>
#include <QUuid>
#include <iostream>

using namespace vtsuite;

static void writeFile(const QString& path, const QByteArray& bytes) {
  QFile file(path);
  if (!file.open(QIODevice::WriteOnly) || file.write(bytes) != bytes.size() || !file.flush())
    throw std::runtime_error("Could not write temporary fixture");
}

int main(int argc, char** argv) {
  QCoreApplication app(argc, argv);
  int index = 0;
  try {
    QTemporaryDir temp;
    if (!temp.isValid() || !QDir(temp.path()).mkdir(".vtsuite"))
      throw std::runtime_error("Could not create temporary model");
    EventStore events(temp.path());
    TcService tc(temp.path(), events, QString(64, 'a'),
      [](const QByteArray&, const QString&, quint16, QString*) -> qint64 {
        qFatal("No datagram writer should be reached");
      });
    const auto path = temp.filePath("source.bin");
    const QJsonObject source{{"id", "file"}, {"modelId", "m"}, {"resourceKind", "command_library"},
                             {"type", "file"}, {"absolutePath", path}};
    const QJsonObject endpoint{{"host","127.0.0.1"}, {"port",50006}, {"mode","simulation"},
                               {"enabled",true}, {"targetType","standard"}, {"wrapStandard",true}};
    auto zlq = endpoint, dms = endpoint;
    zlq["standardEnvelope"] = "zlq_eb90";
    dms["standardEnvelope"] = "dms_eb90";
    dms["interfaceId"] = "37326d80-e26e-46c2-ba52-f470eda9276a";
    dms["interfaceName"] = "DMS";
    const bool indexed = argc == 5 && app.arguments().at(3) == "--library";
    const bool legacyDynamics = argc == 4 && app.arguments().at(3) == "--legacy-dynamics";
    const bool projected = legacyDynamics || (argc == 4 && app.arguments().at(3) == "--projected");
    const bool extended = (argc == 3 || indexed || projected) && app.arguments().at(1) == "--settings";
    if (!extended && argc != 1)
      throw std::runtime_error("Usage: vtsuite_wire_preview [--settings FILE [--library DIR | --projected | --legacy-dynamics]]");
    QJsonArray routes{dms};
    QJsonObject model;
    if (extended) {
      QFile file(app.arguments().at(2));
      if (!file.open(QIODevice::ReadOnly)) throw std::runtime_error("Cannot open interface presets");
      model = QJsonDocument::fromJson(file.readAll()).object();
      const auto presets = model.value("controlRoutes").toArray();
      if (presets.isEmpty()) throw std::runtime_error("Missing controlRoutes");
      for (const auto& preset : presets) {
        auto route = preset.toObject();
        if (route.value("mode") != "simulation" || route.value("host") != "127.0.0.1")
          throw std::runtime_error("Only loopback simulation fixtures are supported");
        if (!route.contains("interfaceId")) route["interfaceId"] = QUuid::createUuid().toString(QUuid::WithoutBraces);
        route["standardEnvelope"] = "sunwise_control";
        route["targetType"] = "standard";
        route["wrapStandard"] = true;
        routes.append(route);
      }
    }
    const QJsonObject settings{{"schemaVersion",1}, {"revision","v1"}, {"standard",zlq}, {"routes",routes}};
    writeFile(temp.filePath(".vtsuite/communications.json"), QJsonDocument(settings).toJson());
    const QJsonObject scope{{"modelId","m"}, {"rootPath",temp.path()}, {"sources",QJsonArray{source}},
                            {"actor",QJsonObject{{"kind","ui"}}},
                            {"interfaceConfigurations",settings}};
    QJsonObject input{{"modelId","m"}, {"scope",scope}, {"resourceId",ResourceScope::id("file","")},
                      {"metadata",QJsonObject{{"targetType","standard"},{"payloadSemantics","command_payload"}}}};
    // Verify the route policies on the same service used for production previews.
    {
      auto exclusive = dms;
      exclusive.remove("standardEnvelope");
      exclusive["wrapStandard"] = false;
      exclusive["completeDatagramOnly"] = true;
      auto policy = settings;
      policy["routes"] = QJsonArray{exclusive};
      auto params = input;
      params["interfaceId"] = exclusive.value("interfaceId");
      params["interfaceRevision"] = "v1";
      auto install = [&]() {
        auto updated = scope;
        updated["interfaceConfigurations"] = policy;
        params["scope"] = updated;
        writeFile(temp.filePath(".vtsuite/communications.json"), QJsonDocument(policy).toJson());
      };
      auto reject = [&](const QString& code) {
        try { tc.previewForTesting(params); }
        catch (const RuntimeError& error) { if (error.code == code) return; throw; }
        throw std::runtime_error("Unusable interface accepted");
      };
      install();
      writeFile(path, QByteArray::fromHex("1234"));
      tc.call("tc.bin.metadata.update", params);
      reject("FULL_DATAGRAM_REQUIRED");
      params["metadata"] = QJsonObject{{"targetType","standard"},{"payloadSemantics","full_datagram"}};
      tc.call("tc.bin.metadata.update", params);
      if (tc.previewForTesting(params).value("wire_hex").toString() != "1234")
        throw std::runtime_error("Complete datagram was wrapped twice");
      policy["routes"] = QJsonArray{};
      install();
      reject("INTERFACE_CHANGED");
      params.remove("interfaceId");
      auto removed = zlq;
      removed["deleted"] = true;
      removed["enabled"] = false;
      policy["standard"] = removed;
      install();
      reject("INTERFACE_CHANGED");
      policy = settings;
      install();
    }
    // Use the imported model and its runtime projection together for v3 samples.
    QString revision = "v1";
    if (projected && !model.contains("modelBytes")) throw std::runtime_error("Missing projected model");
    if (legacyDynamics) {
      input["metadata"] = QJsonObject{{"targetType","dynamics"},{"payloadSemantics","command_payload"}};
    }
    if ((indexed || projected) && model.contains("modelBytes")) {
      const auto snapshot = model.value("interfaceConfigurations").toObject();
      revision = snapshot.value("revision").toString();
      if (revision.isEmpty()) throw std::runtime_error("Missing projected revision");
      writeFile(temp.filePath(".vtsuite/communications.json"), model.value("modelBytes").toString().toUtf8());
    }
    int opened = 0;
    if (indexed) {
      const auto root = QDir::fromNativeSeparators(app.arguments().at(4));
      QJsonObject library{{"id","library"}, {"modelId","m"}, {"type","directory"},
                          {"resourceKind","command_library"}, {"absolutePath",root}};
      auto current = scope;
      current["sources"] = QJsonArray{library};
      if (model.contains("modelBytes")) current["interfaceConfigurations"] = model.value("interfaceConfigurations");
      input = QJsonObject{{"modelId","m"}, {"scope",current}, {"resourceId",ResourceScope::id("library","")}};
      const auto loaded = tc.call("tc.bin.workset.openDirectory", input);
      opened = loaded.value("openedCount").toInt();
      if (!opened || loaded.value("skippedUnindexed").toInt() || loaded.value("skippedB").toInt())
        throw std::runtime_error("Incomplete library registration");
    }
    std::string line;
    while (std::getline(std::cin, line)) {
      ++index;
      auto sourceHex = QByteArray::fromStdString(line).trimmed().toLower();
      // Optional numeric route selector for large, mixed controller fixtures.
      int selected = -1;
      if (extended && sourceHex.contains(':')) {
        bool valid = false;
        selected = sourceHex.left(sourceHex.indexOf(':')).toInt(&valid);
        if (!valid || selected < 0 || selected > routes.size()) throw std::runtime_error("Unknown route");
        sourceHex.remove(0, sourceHex.indexOf(':') + 1);
      }
      const auto raw = QByteArray::fromHex(sourceHex);
      if (raw.isEmpty() || raw.toHex() != sourceHex) throw std::runtime_error("Invalid input HEX");
      // Separate sample files keep saved command overrides local to this sample.
      if (indexed) {
        if (selected < 2) throw std::runtime_error("Missing indexed route selector");
        input["resourceId"] = ResourceScope::id("library", QString::number(index) + ".bin");
        const auto metadata = tc.call("tc.bin.metadata.get", input).value("metadata").toObject();
        if (!metadata.contains("vtcControl") ||
            metadata.value("vtcNode") != routes.at(selected - 1).toObject().value("controlNode"))
          throw std::runtime_error("Unexpected indexed command routing");
      } else if (extended) {
        auto file = source;
        const auto id = QString("sample%1").arg(index);
        file["id"] = id;
        file["absolutePath"] = temp.filePath(id + ".bin");
        auto current = scope;
        current["sources"] = QJsonArray{file};
        if (projected) {
          if (selected < 2) throw std::runtime_error("Expected an explicit named interface");
          current["interfaceConfigurations"] = model.value("interfaceConfigurations");
        }
        input["scope"] = current;
        input["resourceId"] = ResourceScope::id(id, "");
        writeFile(file.value("absolutePath").toString(), raw);
      } else writeFile(path, raw);
      if (!indexed) tc.call("tc.bin.metadata.update", input);
      if (legacyDynamics && tc.call("tc.bin.metadata.get", input).value("metadata").toObject().value("targetType") != "dynamics")
        throw std::runtime_error("Legacy BIN metadata was not retained");
      QJsonArray outputs;
      bool bound = false;
      for (int i = 0; i <= routes.size(); ++i) {
        if (selected >= 0 && i != selected) continue;
        const auto route = i ? routes.at(i - 1).toObject() : zlq;
        const bool useBinding = route.contains("controlNode") && !route.contains("controlDefaults");
        if (!indexed && useBinding != bound) {
          auto edit = input;
          tc.call("tc.bin.workset.openFile", input);
          const auto current = tc.call("tc.bin.edit.open", input);
          for (const auto key : {"revision", "name", "hex", "defaultInterfaceId"}) edit[key] = current.value(key);
          edit["vtcControl"] = useBinding
            ? QJsonValue(QJsonObject{{"function_id",0x1234},{"interface_id",0x5678},{"unit_id",0x9a}})
            : QJsonValue(QJsonValue::Null);
          tc.call("tc.bin.edit.save", edit);
          bound = useBinding;
        }
        auto params = input;
        if (i) params["interfaceId"] = route.value("interfaceId");
        params["interfaceRevision"] = revision;
        params["requestId"] = QString("%1-%2").arg(index).arg(i);
        const auto req = tc.call("tc.send.prepare", params).value("request").toObject();
        const auto preview = tc.previewForTesting(params);
        const auto wire = QByteArray::fromHex(req.value("hex").toString().toLatin1());
        if (wire.isEmpty() || req.value("state") != "PENDING_AUTH"
            || QByteArray::fromHex(req.value("commandHex").toString().toLatin1()) != raw
            || QByteArray::fromHex(preview.value("command_payload_hex").toString().toLatin1()) != raw
            || QByteArray::fromHex(preview.value("wire_hex").toString().toLatin1()) != wire)
          throw std::runtime_error("BIN, preparation or frozen preview mismatch");
        if (!extended) {
          std::cout << wire.toHex().constData() << (i ? '\n' : ' ');
          continue;
        }
        const auto sizes = req.value("datagramSizes").toArray();
        QJsonArray frames;
        int offset = 0;
        for (const auto& size : sizes) {
          if (size.toInt() <= 0) throw std::runtime_error("Invalid datagram size");
          frames.append(QString::fromLatin1(wire.mid(offset, size.toInt()).toHex()));
          offset += size.toInt();
        }
        if (offset != wire.size() || preview.value("datagram_count").toInt() != sizes.size())
          throw std::runtime_error("Datagram boundary mismatch");
        outputs.append(frames);
      }
      if (extended) std::cout << QJsonDocument(outputs).toJson(QJsonDocument::Compact).constData() << '\n';
    }
    if (indexed && opened != index) throw std::runtime_error("Not all registered BINs were exercised");
    return index ? 0 : 1;
  } catch (const std::exception& error) {
    std::cerr << "Sample " << index << ": " << error.what() << '\n';
    return 1;
  }
}
