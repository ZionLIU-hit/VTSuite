#include "TcService.h"
#include "core/CommandCore.h"
#include "presentation/CommandParameterPresentation.h"
#include <QTest>
using namespace vtsuite;
using namespace vtc;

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
QByteArray wire(const CommandDefinition& command) {
  const auto preview = CommandEncoder().preview(command, {{"Mode", 1}, {"Gain", 2.5}}, AppConfig{});
  if (!preview.ok) return {};
  return preview.encoded;
}
}

class CommandPresentationTest final : public QObject {
  Q_OBJECT
private slots:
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
};
QTEST_GUILESS_MAIN(CommandPresentationTest)
#include "test_command_presentation.moc"
