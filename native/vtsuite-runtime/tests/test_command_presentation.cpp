#include "TcService.h"
#include "core/CommandCore.h"
#include "core/CommandDecoder.h"
#include "presentation/CommandParameterPresentation.h"
#include <QTest>
#include <QCryptographicHash>
#include <QTemporaryDir>
#include <QFile>
#include <QDir>
using namespace vtsuite;
using namespace vtc;

namespace vtsuite {
QJsonObject withProtocolRemarks(QJsonObject decoded, const ProtocolDocument& document);
}

namespace {
FieldDefinition field(const QString& name, const QString& type) {
  FieldDefinition result; result.name = name; result.inputType = type; result.outputType = type; return result;
}
CommandDefinition presentationCommand() {
  CommandDefinition command; command.commandId = QStringLiteral("UNIT_CMD"); command.name = QStringLiteral("姿态设置"); command.includeHeader = false;
  auto header = field(QStringLiteral("SYNC"), QStringLiteral("uint08")); header.inputMode = QStringLiteral("fixed"); header.fixedValue = 0xA5; header.remark = QStringLiteral("帧同步字");
  auto mode = field(QStringLiteral("Mode"), QStringLiteral("uint08")); mode.inputOptions = QJsonArray{QJsonObject{{"value", 1}, {"label", QStringLiteral("开启")}}}; mode.remark = QStringLiteral("模式说明");
  auto gain = field(QStringLiteral("Gain"), QStringLiteral("uint16")); gain.scale = 10.0; gain.unit = QStringLiteral("dB"); gain.description = QStringLiteral("增益说明");
  command.fields = {header, mode, gain}; return command;
}
CommandDefinition zlqNormalCommand() {
  CommandDefinition command;
  command.commandId = QStringLiteral("ZLQ_NORMAL");
  command.name = QStringLiteral("ZLQ普通指令");
  command.packetFormat = QString::fromLatin1(CcsdsPusPacketFormat);
  command.fields = defaultCcsdsPusHeaderFields();
  const QHash<QString, quint64> fixed{
    {QString::fromLatin1(CcsdsPusPacketRole::PacketVersion), 5},
    {QString::fromLatin1(CcsdsPusPacketRole::PacketType), 1},
    {QString::fromLatin1(CcsdsPusPacketRole::SecondaryHeaderFlag), 1},
    {QString::fromLatin1(CcsdsPusPacketRole::PrimaryApid), 0x05a3},
    {QString::fromLatin1(CcsdsPusPacketRole::SequenceFlags), 2},
    {QString::fromLatin1(CcsdsPusPacketRole::SequenceCount), 0},
    {QString::fromLatin1(CcsdsPusPacketRole::PusVersion), 3},
    {QString::fromLatin1(CcsdsPusPacketRole::PusFlags), 0x0b},
    {QString::fromLatin1(CcsdsPusPacketRole::PacketCounter), 0},
    {QString::fromLatin1(CcsdsPusPacketRole::Spare), 0},
    {QString::fromLatin1(CcsdsPusPacketRole::SecondaryApid), 0},
    {QString::fromLatin1(CcsdsPusPacketRole::SourceAddress), 0},
  };
  for (auto& field : command.fields) {
    if (fixed.contains(field.packetRole)) {
      field.fixedValue = double(fixed.value(field.packetRole));
      field.packetFixedValueConfigured = true;
    }
    if (field.packetRole == QLatin1String(CcsdsPusPacketRole::ServiceType)
        || field.packetRole == QLatin1String(CcsdsPusPacketRole::ServiceSubtype)
        || field.packetRole == QLatin1String(CcsdsPusPacketRole::DestinationAddress)) {
      field.inputMode = QStringLiteral("parameter");
      field.required = true;
    }
    if (field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketChecksum)) {
      field.checksum.algorithm = QStringLiteral("sum");
      field.checksum.startField = QStringLiteral("packet[0]");
      field.checksum.endField = QStringLiteral("payload[last]");
      field.checksum.resultType = QStringLiteral("uint16");
      field.checksum.byteOrder = QStringLiteral("big");
    }
  }
  FieldDefinition business;
  business.name = QStringLiteral("PayloadWord");
  business.inputType = QStringLiteral("uint16");
  business.outputType = QStringLiteral("uint16");
  business.type = QStringLiteral("uint16");
  business.byteOrder = QStringLiteral("big");
  business.required = true;
  business.inputMode = QStringLiteral("parameter");
  command.fields.append(business);
  return command;
}
CommandDefinition zlqAlternative(const CommandDefinition& base, const QString& id,
                                 const QString& generatorType, const QString& name,
                                 const QString& firstType, const QString& firstRole) {
  auto command = base;
  command.commandId = id;
  command.name = name;
  command.generatorType = generatorType;
  command.fields.removeLast();
  FieldDefinition first;
  first.name = QStringLiteral("起始地址");
  first.inputType = firstType;
  first.outputType = firstType;
  first.type = firstType;
  first.memoryRole = firstRole;
  first.required = true;
  command.fields.append(first);
  if (generatorType == QStringLiteral("memory_write")) {
    FieldDefinition address = first;
    address.name = QStringLiteral("数据单元地址");
    address.inputType = QStringLiteral("uint32");
    address.outputType = QStringLiteral("uint32");
    address.type = QStringLiteral("uint32");
    address.memoryRole = QStringLiteral("write_address");
    FieldDefinition data = address;
    data.name = QStringLiteral("数据单元数据");
    data.memoryRole = QStringLiteral("write_data");
    command.fields.append(address);
    command.fields.append(data);
  }
  return command;
}
QByteArray wire(const CommandDefinition& command) {
  const auto preview = CommandEncoder().preview(command, {{"Mode", 1}, {"Gain", 2.5}}, AppConfig{});
  if (!preview.ok) return {};
  return preview.encoded;
}
}

class CommandPresentationTest final : public QObject {
  Q_OBJECT
private slots:
  void archivedBinRetainsIdentityOnlyForAnExactHashMatch() {
    QTemporaryDir root;
    QVERIFY(root.isValid());
    const QDir commands(root.filePath("指令"));
    QVERIFY(commands.mkpath("独立指令/2026-12-08"));
    QVERIFY(commands.mkpath("独立指令/2026-12-09"));
    BinaryResourceContext context;
    context.setModelCommands(commands.absolutePath());
    const QJsonObject meta = BinaryResourceContext::withPathBase({}, BinaryResourceContext::ModelCommandsBase);
    const auto file = QStringLiteral("测试.bin");
    auto write = [](QString name, QByteArray data) {
      QFile target(name);
      return target.open(QIODevice::WriteOnly | QIODevice::NewOnly) && target.write(data) == data.size();
    };
    const auto archived = commands.filePath("独立指令/2026-12-09/" + file);
    const auto legacy = commands.filePath(file);
    const auto hash = QString::fromLatin1(QCryptographicHash::hash("fixture", QCryptographicHash::Sha256).toHex());
    QVERIFY(write(commands.filePath("独立指令/2026-12-08/" + file), "changed"));
    QCOMPARE(context.resolveReadPath(file, meta, nullptr, hash), legacy);
    QVERIFY(write(archived, "fixture"));
    QCOMPARE(context.resolveReadPath(file, meta, nullptr, hash), archived);
    QCOMPARE(context.resolveReadPath(file, meta), legacy);
    QCOMPARE(context.resolveReadPath("独立指令/2026-12-09/" + file, meta), archived);
    QVERIFY(context.resolveReadPath("独立指令/2026-02-31/" + file, meta).isEmpty());
    QVERIFY(context.resolveReadPath("独立指令/../" + file, meta).isEmpty());
    QVERIFY(write(legacy, "restored"));
    QCOMPARE(context.resolveReadPath(file, meta, nullptr, hash), legacy);
  }
  void usesVtcBusinessRowsAndClipboardWithoutPacketHeaderFields() {
    const auto command = presentationCommand(); const auto bytes = wire(command); QVERIFY(!bytes.isEmpty());
    const auto core = CommandDecoder().decode(bytes, QList<CommandDefinition>{command}).toJson(); QCOMPARE(core.value("status").toString(), QStringLiteral("UNIQUE_MATCH"));
    ProtocolDocument document; document.commands = {command}; const auto presented = withProtocolRemarks(core, document);
    QCOMPARE(presented.value("status").toString(), QStringLiteral("UNIQUE_MATCH"));
    const auto match = presented.value("match").toObject(), candidate = presented.value("matches").toArray().first().toObject();
    QCOMPARE(match, candidate);
    const auto fields = match.value("fields").toArray(); QCOMPARE(fields.size(), 3);
    QCOMPARE(fields.at(0).toObject().value("is_parameter").toBool(), false);
    QCOMPARE(fields.at(0).toObject().value("raw_hex").toString(), QStringLiteral("0xA5"));
    QCOMPARE(fields.at(1).toObject().value("remark").toString(), QStringLiteral("模式说明"));
    QCOMPARE(fields.at(2).toObject().value("remark").toString(), QStringLiteral("增益说明"));
    const auto rows = match.value("businessRows").toArray(); QCOMPARE(rows.size(), 2);
    QCOMPARE(rows.at(0).toObject().value("name").toString(), QStringLiteral("Mode"));
    QCOMPARE(rows.at(0).toObject().value("value").toString(), QStringLiteral("开启 [1]"));
    QCOMPARE(rows.at(1).toObject().value("value").toString(), QStringLiteral("2.5 dB"));
    QCOMPARE(rows.at(1).toObject().value("remark").toString(), QStringLiteral("增益说明"));
    QCOMPARE(match.value("clipboardText").toString(), QStringLiteral("姿态设置 / UNIT_CMD\n\nMode = 开启 [1]\nGain = 2.5 dB"));
    QCOMPARE(match.value("parameters"), core.value("match").toObject().value("parameters"));
  }
  void doesNotDuplicateAnExistingUnitInTheBusinessValue() {
    const auto command = presentationCommand(); const auto bytes = wire(command); QVERIFY(!bytes.isEmpty());
    auto decoded = CommandDecoder().decode(bytes, QList<CommandDefinition>{command}).toJson();
    auto match = decoded.value("match").toObject(); auto fields = match.value("fields").toArray();
    auto gain = fields.at(2).toObject(); gain["business_value"] = QStringLiteral("2.5 dB"); gain["display_value"] = QStringLiteral("2.5 dB"); fields[2] = gain; match["fields"] = fields;
    decoded["match"] = match; decoded["matches"] = QJsonArray{match}; ProtocolDocument document; document.commands = {command};
    const auto result = withProtocolRemarks(decoded, document); const auto row = result.value("match").toObject().value("businessRows").toArray().at(1).toObject();
    QCOMPARE(row.value("value").toString(), QStringLiteral("2.5 dB"));
  }
  void keepsAmbiguousCoreValidationAndNeverAddsAUniqueMatch() {
    auto first = presentationCommand(), second = first; second.commandId = QStringLiteral("UNIT_CMD_COPY"); second.name = QStringLiteral("另一候选");
    const auto bytes = wire(first); QVERIFY(!bytes.isEmpty()); const auto decoded = CommandDecoder().decode(bytes, QList<CommandDefinition>{first, second}).toJson();
    QCOMPARE(decoded.value("status").toString(), QStringLiteral("AMBIGUOUS")); QCOMPARE(decoded.value("matches").toArray().size(), 2);
    ProtocolDocument document; document.commands = {first, second}; auto stale = decoded; stale["match"] = stale.value("matches").toArray().first();
    const auto presented = withProtocolRemarks(stale, document); QCOMPARE(presented.value("status").toString(), QStringLiteral("AMBIGUOUS"));
    QVERIFY(!presented.contains("match")); const auto candidates = presented.value("matches").toArray(); QCOMPARE(candidates.size(), 2);
    for (const auto& item : candidates) { const auto match = item.toObject(); QCOMPARE(match.value("businessRows").toArray().size(), 2); QVERIFY(!match.value("clipboardText").toString().isEmpty()); }
  }
  void zlqNormalBusinessPayloadSurvivesCompetingMemoryDefinitions() {
    const auto normal = zlqNormalCommand();
    const QJsonObject input{{"service_type", 0xa5}, {"service_subtype", 0x5a},
                            {"destination_address", 0x89ab}, {"PayloadWord", 0x1234}};
    const auto preview = CommandEncoder().preview(normal, input, AppConfig{});
    QVERIFY2(preview.ok, qPrintable(preview.errorCode + QStringLiteral(": ") + preview.errorMessage));
    QCOMPARE(QString::fromLatin1(preview.encoded.toHex()).toUpper(),
             QStringLiteral("BDA38000000D3BA55A000000000089AB123404A1"));
    const auto memoryWrite = zlqAlternative(normal, QStringLiteral("ZLQ_MW"),
        QStringLiteral("memory_write"), QStringLiteral("ZLQ内存修改"),
        QStringLiteral("uint08"), QStringLiteral("write_count"));
    const auto memoryDump = zlqAlternative(normal, QStringLiteral("ZLQ_MD"),
        QStringLiteral("memory_dump"), QStringLiteral("ZLQ内存下卸"),
        QStringLiteral("uint32"), QStringLiteral("dump_address"));
    const QList<CommandDefinition> definitions{normal, memoryWrite, memoryDump};
    const auto decoded = CommandDecoder().decode(preview.encoded, definitions).toJson();
    QCOMPARE(decoded.value("status").toString(), QStringLiteral("UNIQUE_MATCH"));
    QVERIFY2(decoded.value("diagnostics").toArray().isEmpty(),
             qPrintable(QJsonDocument(decoded.value("diagnostics").toArray()).toJson(QJsonDocument::Compact)));
    const auto match = decoded.value("match").toObject();
    QVERIFY(match.value("reencoded_exact").toBool());
    QVERIFY(match.value("checksum_known").toBool());
    QVERIFY(match.value("checksum_valid").toBool());
    QCOMPARE(match.value("parameters").toObject().value("PayloadWord").toInt(), 0x1234);
    const auto fields = match.value("fields").toArray();
    const auto businessField = std::find_if(fields.cbegin(), fields.cend(), [](const auto& value) {
      return value.toObject().value("name").toString() == QStringLiteral("PayloadWord");
    });
    QVERIFY(businessField != fields.cend());
    QCOMPARE(businessField->toObject().value("business_value").toInt(), 0x1234);
    QVERIFY(businessField->toObject().value("is_parameter").toBool());

    ProtocolDocument document;
    document.commands = definitions;
    const auto presented = withProtocolRemarks(decoded, document);
    QCOMPARE(presented.value("status").toString(), QStringLiteral("UNIQUE_MATCH"));
    QVERIFY(presented.value("diagnostics").toArray().isEmpty());
    const auto rows = presented.value("match").toObject().value("businessRows").toArray();
    QCOMPARE(rows.size(), 4);
    const auto businessRow = std::find_if(rows.cbegin(), rows.cend(), [](const auto& value) {
      return value.toObject().value("name").toString() == QStringLiteral("PayloadWord");
    });
    QVERIFY(businessRow != rows.cend());
    QCOMPARE(businessRow->toObject().value("value").toString(), QStringLiteral("4660"));
  }
};
QTEST_GUILESS_MAIN(CommandPresentationTest)
#include "test_command_presentation.moc"
