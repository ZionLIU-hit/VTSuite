// Offline oracle consumer. Link the production core without duplicating any framing code.
#include "RuntimeError.h"
#include "TcService.h"
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QTemporaryDir>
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
    TcService tc(temp.path(), events, QString(64, 'a'), false,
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
    const QJsonObject settings{{"schemaVersion",1}, {"revision","v1"}, {"standard",zlq}, {"routes",QJsonArray{dms}}};
    writeFile(temp.filePath(".vtsuite/communications.json"), QJsonDocument(settings).toJson());
    const QJsonObject scope{{"modelId","m"}, {"rootPath",temp.path()}, {"sources",QJsonArray{source}},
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
    std::string line;
    while (std::getline(std::cin, line)) {
      ++index;
      const auto sourceHex = QByteArray::fromStdString(line).trimmed().toLower();
      const auto raw = QByteArray::fromHex(sourceHex);
      if (raw.isEmpty() || raw.toHex() != sourceHex) throw std::runtime_error("Invalid input HEX");
      writeFile(path, raw);
      tc.call("tc.bin.metadata.update", input);
      for (const bool useDms : {false,true}) {
        auto params = input;
        if (useDms) params["interfaceId"] = dms.value("interfaceId");
        params["interfaceRevision"] = "v1";
        params["requestId"] = QString::number(index) + (useDms ? "-dms" : "-zlq");
        const auto req = tc.call("tc.send.prepare", params).value("request").toObject();
        const auto preview = tc.previewForTesting(params);
        const auto wire = QByteArray::fromHex(req.value("hex").toString().toLatin1());
        if (wire.isEmpty() || req.value("state") != "PENDING_AUTH"
            || QByteArray::fromHex(req.value("commandHex").toString().toLatin1()) != raw
            || QByteArray::fromHex(preview.value("command_payload_hex").toString().toLatin1()) != raw
            || QByteArray::fromHex(preview.value("wire_hex").toString().toLatin1()) != wire)
          throw std::runtime_error("BIN, preparation or frozen preview mismatch");
        std::cout << wire.toHex().constData() << (useDms ? '\n' : ' ');
      }
    }
    return index ? 0 : 1;
  } catch (const std::exception& error) {
    std::cerr << "Sample " << index << ": " << error.what() << '\n';
    return 1;
  }
}
