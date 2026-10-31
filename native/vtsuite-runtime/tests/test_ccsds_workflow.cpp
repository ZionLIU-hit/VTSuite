#include "core/CommandCore.h"
#include "core/CommandDecoder.h"

#include <QTest>

using namespace vtc;

namespace {
constexpr auto kPayloadName = "synthetic_payload";

quint64 fixedValueFor(const QString &role) {
    if (role == QLatin1String(CcsdsPusPacketRole::PacketVersion)) return 5;
    if (role == QLatin1String(CcsdsPusPacketRole::PacketType)) return 1;
    if (role == QLatin1String(CcsdsPusPacketRole::SecondaryHeaderFlag)) return 1;
    if (role == QLatin1String(CcsdsPusPacketRole::PrimaryApid)) return 0x05a3;
    if (role == QLatin1String(CcsdsPusPacketRole::SequenceFlags)) return 2;
    if (role == QLatin1String(CcsdsPusPacketRole::SequenceCount)) return 0x2345;
    if (role == QLatin1String(CcsdsPusPacketRole::PusVersion)) return 3;
    if (role == QLatin1String(CcsdsPusPacketRole::PusFlags)) return 0x0b;
    if (role == QLatin1String(CcsdsPusPacketRole::PacketCounter)) return 0x7e;
    if (role == QLatin1String(CcsdsPusPacketRole::Spare)) return 0x12;
    if (role == QLatin1String(CcsdsPusPacketRole::SecondaryApid)) return 0x0321;
    if (role == QLatin1String(CcsdsPusPacketRole::SourceAddress)) return 0x4567;
    return 0;
}

FieldDefinition *fieldForRole(CommandDefinition *command, const QString &role) {
    for (auto &field : command->fields)
        if (field.packetRole == role) return &field;
    return nullptr;
}

CommandDefinition command(const QString &checksumAlgorithm = QStringLiteral("sum"),
                          const QString &checksumByteOrder = QStringLiteral("big"),
                          bool includePayload = true) {
    CommandDefinition result;
    result.commandId = QStringLiteral("SYNTHETIC-CCSDS");
    result.name = QStringLiteral("Synthetic CCSDS/PUS");
    result.packetFormat = QString::fromLatin1(CcsdsPusPacketFormat);
    result.fields = defaultCcsdsPusHeaderFields();
    for (auto &field : result.fields) {
        if (field.packetRole.isEmpty() || field.packetFieldAutomatic
            || field.inputMode != QStringLiteral("fixed")) continue;
        field.fixedValue = double(fixedValueFor(field.packetRole));
        field.packetFixedValueConfigured = true;
    }
    auto *checksum = fieldForRole(&result, QString::fromLatin1(CcsdsPusPacketRole::PacketChecksum));
    Q_ASSERT(checksum);
    checksum->checksum.algorithm = checksumAlgorithm;
    checksum->checksum.startField = QStringLiteral("packet[0]");
    checksum->checksum.endField = QStringLiteral("payload[last]");
    checksum->checksum.resultType = QStringLiteral("uint16");
    checksum->checksum.byteOrder = checksumByteOrder;
    if (includePayload) {
        FieldDefinition payload;
        payload.name = QString::fromLatin1(kPayloadName);
        payload.inputType = QStringLiteral("原码");
        payload.outputType = QStringLiteral("值");
        payload.type = QStringLiteral("值");
        payload.inputMode = QStringLiteral("parameter");
        payload.required = false;
        result.fields.append(payload);
    }
    return result;
}

QByteArray patternedPayload(int length) {
    QByteArray bytes(length, char(0));
    for (int index = 0; index < length; ++index) bytes[index] = char((index * 37 + 11) & 0xff);
    return bytes;
}

QJsonObject parameters(int length) {
    QJsonObject result{
        {QString::fromLatin1(CcsdsPusPacketRole::ServiceType), 0xa5},
        {QString::fromLatin1(CcsdsPusPacketRole::ServiceSubtype), 0x5a},
        {QString::fromLatin1(CcsdsPusPacketRole::DestinationAddress), 0x89ab}};
    if (length > 0) result[QString::fromLatin1(kPayloadName)] = QString::fromLatin1(patternedPayload(length).toHex());
    return result;
}

QByteArray independentGolden(int length) {
    QByteArray bytes = QByteArray::fromHex("BDA3A345000B3BA55A7E9321456789AB");
    const quint16 dataLength = quint16(length + 11);
    bytes[4] = char(dataLength >> 8);
    bytes[5] = char(dataLength & 0xff);
    bytes.append(patternedPayload(length));
    quint64 sum = 0;
    for (const char byte : bytes) sum += quint8(byte);
    const auto checksum = quint16(sum & 0xffffu);
    bytes.append(char(checksum >> 8));
    bytes.append(char(checksum & 0xff));
    return bytes;
}
}

class CcsdsWorkflowTest final : public QObject {
    Q_OBJECT
private slots:
    void headerRoleDefaultsAndFormatRoundTrip() {
        const auto defaults = defaultCcsdsPusHeaderFields();
        QCOMPARE(defaults.size(), 17);
        for (const auto *role : {CcsdsPusPacketRole::SequenceCount,
                                 CcsdsPusPacketRole::PacketCounter,
                                 CcsdsPusPacketRole::Spare,
                                 CcsdsPusPacketRole::SecondaryApid,
                                 CcsdsPusPacketRole::SourceAddress}) {
            const auto field = std::find_if(defaults.cbegin(), defaults.cend(),
                [role](const auto &candidate) { return candidate.packetRole == QLatin1String(role); });
            QVERIFY(field != defaults.cend());
            QVERIFY(field->packetFixedValueConfigured);
            QCOMPARE(field->fixedValue.toInt(-1), 0);
        }
        const auto lengthField = std::find_if(defaults.cbegin(), defaults.cend(),
            [](const auto &field) { return field.packetRole == QLatin1String(CcsdsPusPacketRole::PacketDataLength); });
        QVERIFY(lengthField != defaults.cend());
        QVERIFY(lengthField->packetFieldAutomatic);
        QVERIFY(!lengthField->packetFixedValueConfigured);
        auto current = command(QStringLiteral("sum"), QStringLiteral("big"), false);
        QString error;
        QVERIFY2(CommandEncoder::validateCcsdsPusLayout(current, &error), qPrintable(error));
        const auto stored = CommandCatalog::toJson(current);
        QCOMPARE(stored.value(QStringLiteral("packet_format")).toString(), QStringLiteral("zlq"));
        QCOMPARE(stored.value(QStringLiteral("format")).toObject().value(QStringLiteral("packet_format")).toString(), QStringLiteral("zlq"));
        CommandDefinition reloaded;
        QVERIFY2(CommandCatalog::fromJson(stored, &reloaded, &error), qPrintable(error));
        QCOMPARE(reloaded.packetFormat, QStringLiteral("zlq"));
        QCOMPARE(reloaded.fields.size(), current.fields.size());
        QVERIFY(CommandEncoder::validateCcsdsPusLayout(reloaded, &error));
        auto visibleOnly = stored;
        visibleOnly.remove(QStringLiteral("packet_format"));
        auto packetTemplate = visibleOnly.value(QStringLiteral("command_packet_template")).toObject();
        auto compiled = packetTemplate.value(QStringLiteral("compiled_format")).toObject();
        compiled.remove(QStringLiteral("packet_format"));
        packetTemplate[QStringLiteral("compiled_format")] = compiled;
        visibleOnly[QStringLiteral("command_packet_template")] = packetTemplate;
        QVERIFY2(CommandCatalog::fromJson(visibleOnly, &reloaded, &error), qPrintable(error));
        QCOMPARE(reloaded.packetFormat, QStringLiteral("zlq"));
        auto conflict = stored;
        auto format = conflict.value(QStringLiteral("format")).toObject();
        format[QStringLiteral("packet_format")] = QStringLiteral("tw2");
        conflict[QStringLiteral("format")] = format;
        QVERIFY(!CommandCatalog::fromJson(conflict, &reloaded, &error));
    }

    void completePacketGoldenVectorsAndLengthMinusSeven() {
        struct Row { int payload; int total; int dataLength; QString checksum; };
        const QList<Row> rows{
            {0, 18, 11, QStringLiteral("069F")},
            {1, 19, 12, QStringLiteral("06AB")},
            {32, 50, 43, QStringLiteral("15CF")},
            {782, 800, 793, QStringLiteral("8BF1")},
            {783, 801, 794, QStringLiteral("8C03")}};
        for (const auto &row : rows) {
            auto current = command(QStringLiteral("sum"), QStringLiteral("big"), row.payload > 0);
            QString error;
            QVERIFY2(CommandEncoder::validateCcsdsPusLayout(current, &error), qPrintable(error));
            const auto preview = CommandEncoder().preview(current, parameters(row.payload), AppConfig{});
            QVERIFY2(preview.ok, qPrintable(preview.errorCode + QStringLiteral(": ") + preview.errorMessage));
            QVERIFY(preview.sendabilityKnown && preview.sendable && preview.checksumKnown && preview.checksumValid);
            const auto golden = independentGolden(row.payload);
            QCOMPARE(golden.size(), row.total);
            QCOMPARE(preview.encoded, golden);
            QString actualChecksum = CommandEncoder::hex(golden.right(2));
            actualChecksum.remove(QLatin1Char(' '));
            QCOMPARE(actualChecksum, row.checksum);
            quint64 dataLength = 0;
            QVERIFY(readPacketFieldBits(golden, 32, 16, &dataLength, &error));
            QCOMPARE(dataLength, quint64(row.dataLength));
            QCOMPARE(dataLength, quint64(golden.size() - 7));

            const auto decoded = CommandDecoder().decode(golden, {current});
            QCOMPARE(decoded.status, CommandDecodeStatus::UniqueMatch);
            QVERIFY(decoded.candidates.first().reencodedExact);
            QVERIFY(decoded.candidates.first().checksumKnown);
            QVERIFY(decoded.candidates.first().checksumValid);
        }
    }

    void unconfiguredChecksumIsPreviewOnlyAndCannotProduceASendableFrame() {
        auto current = command(QStringLiteral("unconfigured"));
        const auto preview = CommandEncoder().preview(current, parameters(1), AppConfig{});
        QVERIFY2(preview.ok, qPrintable(preview.errorCode + QStringLiteral(": ") + preview.errorMessage));
        QVERIFY(preview.sendabilityKnown);
        QVERIFY(!preview.sendable);
        QVERIFY(!preview.checksumKnown);
        QVERIFY(!preview.sendabilityMessage.isEmpty());
        const auto decoded = CommandDecoder().decode(preview.encoded, {current});
        QCOMPARE(decoded.status, CommandDecodeStatus::UniqueMatch);
        QVERIFY(!decoded.candidates.first().sendable);
        QVERIFY(!decoded.candidates.first().checksumKnown);
        QVERIFY(!decoded.diagnostics.isEmpty());
        const auto serialized = decoded.candidates.first().toJson();
        QCOMPARE(serialized.value(QStringLiteral("sendable")).toBool(), false);
        auto bad = current;
        bad.fields.append(bad.fields.first());
        QVERIFY(!CommandEncoder::validateCcsdsPusLayout(bad));
    }

    void payloadByteOrdersRemainIndependentFromBitPackedHeader() {
        auto current = command(QStringLiteral("sum"), QStringLiteral("big"), false);
        FieldDefinition little;
        little.name = QStringLiteral("little_word");
        little.inputType = QStringLiteral("uint16");
        little.type = QStringLiteral("uint16");
        little.byteOrder = QStringLiteral("little");
        FieldDefinition big = little;
        big.name = QStringLiteral("big_word");
        big.byteOrder = QStringLiteral("big");
        current.fields.append(little);
        current.fields.append(big);
        auto input = parameters(0);
        input[little.name] = 0x1234;
        input[big.name] = 0x5678;
        const auto preview = CommandEncoder().preview(current, input, AppConfig{});
        QVERIFY2(preview.ok, qPrintable(preview.errorCode + QStringLiteral(": ") + preview.errorMessage));
        QCOMPARE(preview.encoded.mid(16, 4), QByteArray::fromHex("34125678"));
        const auto decoded = CommandDecoder().decode(preview.encoded, {current});
        QCOMPARE(decoded.status, CommandDecodeStatus::UniqueMatch);
        QCOMPARE(decoded.candidates.first().parameters.value(little.name).toInt(), 0x1234);
        QCOMPARE(decoded.candidates.first().parameters.value(big.name).toInt(), 0x5678);
    }

    void zlqMemoryGeneratorKeepsItsThreeCoreGeneratedPayloadFields() {
        CommandDefinition current = command();
        current.generatorType = QStringLiteral("memory_write");
        QVERIFY(MemoryProtocolTemplate::normalize(&current));
        QCOMPARE(current.packetFormat, QStringLiteral("zlq"));
        QCOMPARE(current.fields.size(), 20);
        QVERIFY(current.fields.first().packetRole == QLatin1String(CcsdsPusPacketRole::PacketVersion));
        const auto payloadCount = std::count_if(current.fields.cbegin(), current.fields.cend(),
            [](const auto &field) { return field.packetRole.isEmpty(); });
        QCOMPARE(payloadCount, 3);
        QVERIFY(MemoryProtocolTemplate::validate(current));
    }
};

QTEST_GUILESS_MAIN(CcsdsWorkflowTest)
#include "test_ccsds_workflow.moc"
