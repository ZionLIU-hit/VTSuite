#include <QtTest>

#include "core/CommandDecoder.h"
#include "core/ProtocolService.h"

using namespace vtc;

namespace {

FieldDefinition numericField(const QString &name, const QString &type,
                             const QString &order = QStringLiteral("big")) {
    FieldDefinition field;
    field.name = name;
    field.inputType = type;
    field.outputType = type;
    field.byteOrder = order;
    return field;
}

CommandDefinition standardCommand(const QString &id = QStringLiteral("TCKR20")) {
    CommandDefinition command;
    command.commandId = id;
    command.name = QStringLiteral("姿态设置");
    command.version = QStringLiteral("3.1");
    command.packetType = 0x20;
    auto mode = numericField(QStringLiteral("Mode"), QStringLiteral("uint08"));
    mode.inputOptions = QJsonArray{
        QJsonObject{{QStringLiteral("value"), 0}, {QStringLiteral("label"), QStringLiteral("关闭") }},
        QJsonObject{{QStringLiteral("value"), 1}, {QStringLiteral("label"), QStringLiteral("开启") }},
    };
    auto gain = numericField(QStringLiteral("Gain"), QStringLiteral("uint16"), QStringLiteral("little"));
    gain.scale = 10.0;
    gain.unit = QStringLiteral("dB");
    command.fields = {mode, gain};
    return command;
}

CommandDefinition headerlessCommand() {
    auto command = standardCommand(QStringLiteral("DYN-01"));
    command.name = QStringLiteral("动力学指令");
    command.includeHeader = false;
    command.fields = {numericField(QStringLiteral("Value"), QStringLiteral("sint16"))};
    return command;
}

CommandDefinition dynamicMemoryCommand() {
    CommandDefinition command;
    command.commandId = QStringLiteral("TCKR16");
    command.name = QStringLiteral("内存修改");
    command.version = QStringLiteral("1.3");
    command.generatorType = QStringLiteral("memory_write");
    command.packetType = 0x16;
    auto count = numericField(QStringLiteral("参数个数"), QStringLiteral("uint08"));
    count.memoryRole = QStringLiteral("write_count");
    auto address = numericField(QStringLiteral("写入地址"), QStringLiteral("uint32"));
    address.memoryRole = QStringLiteral("write_address");
    auto data = numericField(QStringLiteral("写入数据"), QStringLiteral("uint32"));
    data.memoryRole = QStringLiteral("write_data");
    command.fields = {count, address, data};
    return command;
}

QByteArray encode(const CommandDefinition &command, const QJsonObject &parameters) {
    const auto preview = CommandEncoder().preview(command, parameters, AppConfig{});
    Q_ASSERT(preview.ok);
    return preview.encoded;
}

} // namespace

class CommandDecoderTest final : public QObject {
    Q_OBJECT
private slots:
    void decodesStandardEnvelopeLookupScaleUnit();
    void lookupStringCodesPreserveLabelsAndLegacyOrder();
    void lookupStringCodesRequireExactCandidates();
    void decodesHeaderlessPacket();
    void customPayloadRoundTripsWithoutAnImplicitTrailer();
    void validatesFieldChecksumsAcrossSerializationAndDecode();
    void decodesDynamicMemoryCellsWithoutGuessingSymbols();
    void usesVerifiedProvenanceWithoutFirstMatchGuessing();
    void reportsNoMatchAmbiguousAndDecodeError();
    void excludesArtifactsAndPreservesInputBytes();
};

void CommandDecoderTest::lookupStringCodesPreserveLabelsAndLegacyOrder() {
    auto command = headerlessCommand();
    command.packetFormat = "custom";
    command.checksumBytes = 0;
    command.autoReserve = false;
    auto definition = CommandCatalog::toJson(command);
    auto field = QJsonObject{{"name", "Mode"}, {"input_type", "对查值"}, {"output_type", "uint16Inv"},
        {"input_options", QJsonArray{QJsonObject{{"label", "打开"}, {"value", "0x102"}},
                                     QJsonObject{{"label", "258"}, {"value", 3}}}}};
    QString error;
    CommandDefinition loaded;
    for (const auto &order : {QString(), QString("little"), QString("big")}) {
        if (!order.isEmpty()) field["byte_order"] = order;
        field["definition_default"] = "0x102";
        definition["parameters"] = QJsonArray{field};
        QVERIFY2(CommandCatalog::fromJson(definition, &loaded, &error), qPrintable(error));
        QVERIFY2(CommandCatalog::fromJson(CommandCatalog::toJson(loaded), &loaded, &error), qPrintable(error));
        // Even an old, contradictory explicit big + Inv retains its prior wire layout.
        QCOMPARE(encode(loaded, {{"Mode", "0x102"}}).toHex(), QByteArray("0201"));
        QCOMPARE(encode(loaded, {{"Mode", "打开"}}).toHex(), QByteArray("0201"));
        QCOMPARE(encode(loaded, {{"Mode", 258}}).toHex(), QByteArray("0201"));
        QCOMPARE(encode(loaded, {{"Mode", "258"}}).toHex(), QByteArray("0300"));
    }
    field["output_type"] = "uint16";
    field["definition_default"] = "0258";
    definition["parameters"] = QJsonArray{field};
    QVERIFY2(CommandCatalog::fromJson(definition, &loaded, &error), qPrintable(error));
    const auto bytes = encode(loaded, {{"Mode", "0258"}});
    QCOMPARE(bytes.toHex(), QByteArray("0102"));
    const auto decoded = CommandDecoder().decode(bytes, {loaded});
    QCOMPARE(decoded.status, CommandDecodeStatus::UniqueMatch);
    QCOMPARE(decoded.candidates.first().fields.first().lookupLabels, QStringList{"打开"});
}

void CommandDecoderTest::lookupStringCodesRequireExactCandidates() {
    auto field = numericField("Mode", "uint64");
    field.inputType = "对查值";
    const auto encodeValue = [&](const QJsonValue &option, const QJsonValue &input) {
        field.inputOptions = QJsonArray{QJsonObject{{"label", "selected"}, {"value", option}}};
        QByteArray bytes;
        QString error;
        return CommandEncoder::encodeField(field, input, &bytes, &error) ? bytes.toHex() : QByteArray{};
    };
    const qint64 large = 9007199254740993LL;
    QVERIFY(encodeValue(large, "9007199254740992").isEmpty());
    QCOMPARE(encodeValue(large, "0x20000000000001"), QByteArray("0020000000000001"));
    QCOMPARE(encodeValue("0xFFFFFFFFFFFFFFFF", "18446744073709551615"), QByteArray("ffffffffffffffff"));
    QVERIFY(encodeValue("0xFFFFFFFFFFFFFFFF", "18446744073709551614").isEmpty());
    QVERIFY(encodeValue(258, "0x103").isEmpty());
    QVERIFY(encodeValue(258, "unlisted").isEmpty());
    field.outputType = "uint08";
    QVERIFY(encodeValue(258, "258").isEmpty());
    field.outputType = "sint16";
    QCOMPARE(encodeValue(-258, "-0x102"), QByteArray("fefe"));
    field.outputType = "float32";
    QCOMPARE(encodeValue(1.5, "1.5"), QByteArray("3fc00000"));
    QVERIFY(encodeValue(1.5, "1.5000000000000001").isEmpty());
    field.outputType = "值";
    QVERIFY(encodeValue("0001", "1").isEmpty());
    field.inputType = "指令组合";
    QCOMPARE(encodeValue("0001", "0001"), QByteArray("0001"));
    QVERIFY(encodeValue("0001", "01").isEmpty());
}

void CommandDecoderTest::decodesStandardEnvelopeLookupScaleUnit() {
    const auto command = standardCommand();
    const QByteArray bytes = encode(command, {{QStringLiteral("Mode"), 1},
                                               {QStringLiteral("Gain"), 2.5}});
    const QByteArray original = bytes;
    const auto result = CommandDecoder().decode(bytes, QList<CommandDefinition>{command});
    QCOMPARE(commandDecodeStatusName(result.status), QStringLiteral("UNIQUE_MATCH"));
    QCOMPARE(result.candidates.size(), 1);
    const auto &match = result.candidates.first();
    QCOMPARE(match.commandId, QStringLiteral("TCKR20"));
    QVERIFY(match.reencodedExact);
    QCOMPARE(match.fields.at(0).rawValue.toInt(), 1);
    QCOMPARE(match.fields.at(0).businessValue.toInt(), 1);
    QCOMPARE(match.fields.at(0).lookupLabels, QStringList{QStringLiteral("开启")});
    QCOMPARE(match.fields.at(1).rawValue.toInt(), 25);
    QCOMPARE(match.fields.at(1).businessValue.toDouble(), 2.5);
    QCOMPARE(match.fields.at(1).unit, QStringLiteral("dB"));
    QCOMPARE(bytes, original);
}

void CommandDecoderTest::customPayloadRoundTripsWithoutAnImplicitTrailer() {
    auto command = headerlessCommand();
    command.packetFormat = "custom";
    command.checksumBytes = 0;
    command.autoReserve = false;
    const QJsonObject params{{"Value", 0x0102}};
    const auto raw = encode(command, params);
    QCOMPARE(raw.toHex(), QByteArray("0102"));
    const auto plain = CommandDecoder().decode(raw, {command});
    QCOMPARE(plain.status, CommandDecodeStatus::UniqueMatch);
    QVERIFY(plain.candidates.first().reencodedExact);
    QVERIFY(!plain.candidates.first().checksumKnown);

    FieldDefinition check;
    check.name = "Check";
    check.inputType = QStringLiteral("校验和");
    check.outputType = "uint16";
    check.required = false;
    check.checksum = {"sum", "Value", "Value", "uint16", "big"};
    command.fields.append(check);
    command.fixedLength = true;
    command.fixedLengthBytes = 6;
    command.fillByte = 0xAA;
    QTemporaryDir dir;
    QVERIFY(dir.isValid());
    const auto path = dir.filePath("custom.xml");
    ProtocolService service;
    QString error;
    QByteArray content;
    QVERIFY(!service.exportCatalog({command}, "legacy_xml", path, &content, &error));
    QVERIFY(!QFile::exists(path));
    QVERIFY2(service.exportCatalog({command}, "xml", path, &content, &error), qPrintable(error));
    QList<CommandDefinition> parsed;
    QStringList warnings;
    QVERIFY2(service.parse({{"path", path}}, &parsed, &warnings, &error), qPrintable(error));
    QCOMPARE(parsed.size(), 1);
    QCOMPARE(parsed.first().packetFormat, QStringLiteral("custom"));
    QCOMPARE(parsed.first().checksumBytes, 0);
    QVERIFY(!parsed.first().fields.last().required);
    auto bytes = encode(parsed.first(), params);
    QCOMPARE(bytes.toHex(), QByteArray("01020003aaaa"));
    const auto result = CommandDecoder().decode(bytes, parsed);
    QCOMPARE(result.status, CommandDecodeStatus::UniqueMatch);
    QVERIFY(result.candidates.first().reencodedExact);
    QVERIFY(result.candidates.first().checksumValid);
    bytes[3] = 4;
    QVERIFY(CommandDecoder().decode(bytes, parsed).candidates.isEmpty());
    bytes[3] = 3;
    bytes[5] = 0;
    QVERIFY(CommandDecoder().decode(bytes, parsed).candidates.isEmpty());
}

void CommandDecoderTest::validatesFieldChecksumsAcrossSerializationAndDecode() {
    auto command = standardCommand();
    FieldDefinition checksum;
    checksum.name = "Check";
    checksum.inputType = QStringLiteral("校验和");
    checksum.outputType = "uint16";
    checksum.required = false;
    checksum.checksum = {"sum", "High", "Low", "uint16", "big"};
    command.fields = {numericField("High", "uint08"), numericField("Low", "uint08"), checksum};
    const QJsonObject input{{"High", 0xab}, {"Low", 0xcd}};
    struct Case { QString algorithm; QString resultType; QString order; QByteArray expected; };
    const QList<Case> cases{
        {"sum", "uint16", "big", "0178"},
        {"sum_not", "uint8", "big", "87"},
        {"word_sum_be", "uint8", "big", "cd"},
        {"word_sum_be_not", "uint8", "big", "32"},
        {"word_sum_be_not", "uint16", "little", "3254"},
        {"ck1_ck2", "uint16", "big", "6125"},
        {"ck1_ck2_not", "uint16", "big", "9eda"},
    };
    for (const auto &sample : cases) {
        auto &rule = command.fields.last().checksum;
        rule.algorithm = sample.algorithm;
        rule.resultType = sample.resultType;
        rule.byteOrder = sample.order;
        CommandDefinition reopened;
        QString error;
        QVERIFY2(CommandCatalog::fromJson(CommandCatalog::toJson(command), &reopened, &error), qPrintable(error));
        QCOMPARE(reopened.fields.last().checksum.algorithm, sample.algorithm);
        const auto preview = CommandEncoder().preview(reopened, input, AppConfig{});
        QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
        QCOMPARE(preview.fieldChecksums.size(), 1);
        QCOMPARE(preview.fieldChecksums.first().bytes.toHex(), sample.expected);
        const auto decoded = CommandDecoder().decode(preview.encoded, {reopened});
        QCOMPARE(commandDecodeStatusName(decoded.status), QStringLiteral("UNIQUE_MATCH"));
        QVERIFY(decoded.candidates.first().reencodedExact);
        auto mismatched = reopened;
        mismatched.fields.last().checksum.algorithm = sample.algorithm.endsWith("_not")
            ? sample.algorithm.chopped(4) : sample.algorithm + "_not";
        const auto wrong = CommandDecoder().decode(preview.encoded, {mismatched});
        QVERIFY(commandDecodeStatusName(wrong.status) != QStringLiteral("UNIQUE_MATCH"));
    }
    auto &rule = command.fields.last().checksum;
    rule.algorithm = "word_sum_be";
    rule.startField = "Low";
    const auto odd = CommandEncoder().preview(command, input, AppConfig{});
    QVERIFY(!odd.ok);
    QVERIFY(odd.errorMessage.contains(QStringLiteral("偶数")));
    rule.algorithm = "sum_not_not";
    QVERIFY(!CommandEncoder().preview(command, input, AppConfig{}).ok);
    rule.startField = "High";
    rule.algorithm = "ck1_ck2";
    const auto zero = CommandEncoder().preview(command, {{"High", 0}, {"Low", 0}}, AppConfig{});
    QVERIFY2(zero.ok, qPrintable(zero.errorMessage));
    QCOMPARE(zero.fieldChecksums.first().bytes.toHex(), QByteArray("ffff"));
    rule.algorithm = "word_sum_be";
    command.fields[0] = numericField("High", "uint16");
    command.fields[1] = numericField("Low", "uint16");
    const auto wrap = CommandEncoder().preview(command, {{"High", 65535}, {"Low", 2}}, AppConfig{});
    QVERIFY2(wrap.ok, qPrintable(wrap.errorMessage));
    QCOMPARE(wrap.fieldChecksums.first().bytes.toHex(), QByteArray("0001"));
}

void CommandDecoderTest::decodesHeaderlessPacket() {
    const auto command = headerlessCommand();
    const QByteArray bytes = encode(command, {{QStringLiteral("Value"), -7}});
    const auto result = CommandDecoder().decode(bytes, QList<CommandDefinition>{command});
    QCOMPARE(commandDecodeStatusName(result.status), QStringLiteral("UNIQUE_MATCH"));
    QCOMPARE(result.candidates.first().fields.first().businessValue.toInt(), -7);
    QVERIFY(result.candidates.first().fields.first().businessParameter);
}

void CommandDecoderTest::decodesDynamicMemoryCellsWithoutGuessingSymbols() {
    const auto command = dynamicMemoryCommand();
    const QJsonArray cells{
        QJsonObject{{QStringLiteral("address"), QStringLiteral("0x1000")},
                    {QStringLiteral("data"), QStringLiteral("0x00000000")}},
        QJsonObject{{QStringLiteral("address"), QStringLiteral("0x1004")},
                    {QStringLiteral("data"), QStringLiteral("0x40240000")}},
    };
    const QByteArray bytes = encode(command, {{QStringLiteral("参数个数"), 2},
                                               {QStringLiteral("__vtc_memory_cells"), cells}});
    const auto result = CommandDecoder().decode(bytes, QList<CommandDefinition>{command});
    QCOMPARE(commandDecodeStatusName(result.status), QStringLiteral("UNIQUE_MATCH"));
    const auto decodedCells = result.candidates.first().parameters
                                  .value(QStringLiteral("__vtc_memory_cells")).toArray();
    QCOMPARE(decodedCells.size(), 2);
    QCOMPARE(decodedCells.at(0).toObject().value(QStringLiteral("address")).toInt(), 0x1000);
    QCOMPARE(decodedCells.at(1).toObject().value(QStringLiteral("data")).toInt(), 0x40240000);
    for (const auto &field : result.candidates.first().fields) QVERIFY(field.variableName.isEmpty());

    QJsonObject provenance{{QStringLiteral("command_id"), command.commandId},
                           {QStringLiteral("sha256"), QString::fromLatin1(
                               QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex())},
                           {QStringLiteral("command_definition_sha256"), commandDefinitionSha256(command)},
                           {QStringLiteral("firmware_sha256"), QString(64, QLatin1Char('a'))},
                           {QStringLiteral("firmware_byte_order"), QStringLiteral("little")},
                           {QStringLiteral("logical_operations"), QJsonArray{
                                QJsonObject{{QStringLiteral("qualified_name"), QStringLiteral("GNC.Kp")},
                                            {QStringLiteral("address"), QStringLiteral("0x1000")},
                                            {QStringLiteral("size"), 4},
                                            {QStringLiteral("data_type"), QStringLiteral("float32")}},
                                QJsonObject{{QStringLiteral("qualified_name"), QStringLiteral("GNC.Ki")},
                                            {QStringLiteral("address"), QStringLiteral("0x1004")},
                                            {QStringLiteral("size"), 4},
                                            {QStringLiteral("data_type"), QStringLiteral("float32")}},
                           }}};
    const auto annotated = CommandDecoder().decode(
        bytes, QList<CommandDefinition>{command}, provenance,
        {{QStringLiteral("sha256"), QString(64, QLatin1Char('a'))}});
    const auto &fields = annotated.candidates.first().fields;
    QCOMPARE(fields.at(2).variableName, QStringLiteral("GNC.Kp"));
    QCOMPARE(fields.at(4).variableName, QStringLiteral("GNC.Ki"));
    QCOMPARE(fields.at(4).engineeringValue.toDouble(), 2.5625);
    QCOMPARE(fields.at(4).displayValue, QStringLiteral("0x40240000"));
    QCOMPARE(fields.at(4).bitWidth, 32);
    QCOMPARE(fields.at(4).byteOrder, QStringLiteral("big"));
    QCOMPARE(fields.at(4).variableByteOrder, QStringLiteral("little"));
    const QJsonObject fieldJson = fields.at(4).toJson();
    QCOMPARE(fieldJson.value(QStringLiteral("interpretation_status")).toString(),
             QStringLiteral("VERIFIED_GENERATION_PROVENANCE"));
}

void CommandDecoderTest::usesVerifiedProvenanceWithoutFirstMatchGuessing() {
    const auto first = standardCommand(QStringLiteral("A"));
    const auto second = standardCommand(QStringLiteral("B"));
    const QByteArray bytes = encode(second, {{QStringLiteral("Mode"), 0},
                                              {QStringLiteral("Gain"), 1.0}});
    const QString digest = QString::fromLatin1(
        QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
    const auto result = CommandDecoder().decode(
        bytes, QList<CommandDefinition>{first, second},
        {{QStringLiteral("command_id"), QStringLiteral("B")},
         {QStringLiteral("content_sha256"), digest},
         {QStringLiteral("command_definition_sha256"), commandDefinitionSha256(second)}});
    QCOMPARE(commandDecodeStatusName(result.status), QStringLiteral("UNIQUE_MATCH"));
    QCOMPARE(result.candidates.first().commandId, QStringLiteral("B"));
    QVERIFY(result.candidates.first().provenanceMatched);
}

void CommandDecoderTest::reportsNoMatchAmbiguousAndDecodeError() {
    const auto command = standardCommand();
    const QByteArray valid = encode(command, {{QStringLiteral("Mode"), 0},
                                               {QStringLiteral("Gain"), 1.0}});
    auto second = command;
    second.commandId = QStringLiteral("SAME-WIRE");
    const auto ambiguous = CommandDecoder().decode(valid, QList<CommandDefinition>{command, second});
    QCOMPARE(commandDecodeStatusName(ambiguous.status), QStringLiteral("AMBIGUOUS"));
    QCOMPARE(ambiguous.candidates.size(), 2);

    const auto noMatch = CommandDecoder().decode(QByteArray::fromHex("0102030405"),
                                                  QList<CommandDefinition>{command});
    QCOMPARE(commandDecodeStatusName(noMatch.status), QStringLiteral("NO_MATCH"));
    QVERIFY(noMatch.candidates.isEmpty());

    QByteArray damaged = valid;
    damaged[damaged.size() - 1] ^= char(1);
    const auto error = CommandDecoder().decode(damaged, QList<CommandDefinition>{command});
    QCOMPARE(commandDecodeStatusName(error.status), QStringLiteral("DECODE_ERROR"));
    QCOMPARE(error.errorCode, QStringLiteral("BIN_DECODE_ERROR"));
}

void CommandDecoderTest::excludesArtifactsAndPreservesInputBytes() {
    const auto logical = standardCommand();
    const QByteArray bytes = encode(logical, {{QStringLiteral("Mode"), 1},
                                               {QStringLiteral("Gain"), 3.0}});
    auto artifact = logical;
    artifact.commandId = QStringLiteral("ART_FAKE");
    artifact.binaryPassthrough = true;
    artifact.binaryData = bytes;
    const QByteArray before = bytes;
    const auto result = CommandDecoder().decode(bytes, QList<CommandDefinition>{artifact, logical});
    QCOMPARE(commandDecodeStatusName(result.status), QStringLiteral("UNIQUE_MATCH"));
    QCOMPARE(result.candidates.first().commandId, logical.commandId);
    QCOMPARE(bytes, before);
    QCOMPARE(result.sha256, QString::fromLatin1(
        QCryptographicHash::hash(before, QCryptographicHash::Sha256).toHex()));
}

QTEST_APPLESS_MAIN(CommandDecoderTest)
#include "test_command_decoder.moc"
