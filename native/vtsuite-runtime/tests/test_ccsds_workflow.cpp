#include "core/CommandCore.h"
#include "core/CommandDecoder.h"
#include "core/ProtocolService.h"
#include "memory/MemorySymbols.h"

#include <QTemporaryDir>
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
    void fieldChecksumCoversPackedHeadersAndSurvivesRoundTrip() {
        for (const bool zlq : {false, true}) {
            auto cmd = zlq ? command() : CommandDefinition{};
            cmd.commandId = "TEST";
            cmd.name = "Wire range";
            cmd.autoReserve = false;
            if (!zlq) cmd.fields.append(command().fields.last());
            FieldDefinition count;
            count.name = "size";
            count.inputType = "自动长度";
            count.outputType = "uint08";
            const QString first = zlq ? "@zlq:0-1" : "@tw2:0-1";
            count.computedLength = {first, kPayloadName, "uint8", "big"};
            cmd.fields.append(count);
            FieldDefinition sum;
            sum.name = "sum16";
            sum.inputType = "校验和";
            sum.outputType = "uint16";
            sum.checksum = {"sum", first, count.name, "uint16", "big"};
            cmd.fields.append(sum);
            sum.name = "chain";
            sum.checksum = {"sum", zlq ? "@zlq:6-6" : "@tw2:6-6", "sum16", "uint16", "little"};
            cmd.fields.append(sum);
            CommandDefinition stored;
            QString error;
            QVERIFY2(CommandCatalog::fromJson(CommandCatalog::toJson(cmd), &stored, &error), qPrintable(error));
            QJsonObject input = zlq ? parameters(2) : QJsonObject{{kPayloadName, "0102"}};
            const auto preview = CommandEncoder().preview(stored, input, {});
            QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
            QByteArray bytes = zlq ? independentGolden(7).left(16) : QByteArray::fromHex("1601C00000090007");
            bytes += zlq ? patternedPayload(2) : QByteArray::fromHex("0102");
            bytes.append(char(bytes.size()));
            auto total = [](const QByteArray &data) {
                quint16 value = 0;
                for (const auto b : data) value += quint8(b);
                return value;
            };
            const auto inner = total(bytes);
            bytes.append(char(inner >> 8)); bytes.append(char(inner));
            const auto chained = total(bytes.mid(6));
            bytes.append(char(chained)); bytes.append(char(chained >> 8));
            const auto outer = total(bytes.mid(zlq ? 0 : 6));
            if (zlq) bytes.append(char(outer >> 8));
            bytes.append(char(outer));
            QCOMPARE(preview.encoded, bytes);
            for (const auto &segment : preview.segments)
                QCOMPARE(segment.bytes, bytes.mid(segment.offset, segment.length));
            auto &rule = stored.fields.last().checksum;
            rule.startField = first;
            rule.endField = zlq ? "@zlq:4-5" : "@tw2:4-5";
            const auto headerOnly = CommandEncoder().preview(stored, input, {});
            QVERIFY2(headerOnly.ok, qPrintable(headerOnly.errorMessage));
            QCOMPARE(headerOnly.fieldChecksums.at(1).value, quint64(total(bytes.left(6))));
            rule.startField = "size";
            QVERIFY(!CommandEncoder().preview(stored, input, {}).ok);
            rule.startField = first;
            if (zlq) rule.endField = "packet_checksum";
            else stored.includeHeader = false;
            QVERIFY(!CommandEncoder().preview(stored, input, {}).ok);
        }
    }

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

    void ckPairPaddingAndCorruption() {
        struct Row { int length; bool pad; int start; const char *bodyAndChecksum; };
        // Golden octets from the two ZLQ checksum ranges, using the synthetic
        // header in independentGolden. The pair is never endian-swapped.
        const Row rows[] = {
            {0, true, 0, "66F3"}, {1, false, 0, "0B9DB0"},
            {1, true, 0, "0BAA881A"}, {1, true, 6, "0BAA08F1"},
            {2, true, 6, "0B30FC77"}, {3, true, 0, "0B3055AA42D8"}
        };
        for (const auto &row : rows) {
            auto current = command("ck1_ck2", "little", row.length != 0);
            current.metadata["pad_payload_to_even"] = row.pad;
            current.fillByte = 0xAA;
            auto *checksum = fieldForRole(&current, CcsdsPusPacketRole::PacketChecksum);
            checksum->checksum.startField = QStringLiteral("packet[%1]").arg(row.start);
            const auto preview = CommandEncoder().preview(current, parameters(row.length), {});
            QVERIFY2(preview.ok && preview.sendable, qPrintable(preview.errorMessage));
            const auto tail = QByteArray::fromHex(row.bodyAndChecksum);
            QCOMPARE(preview.encoded, independentGolden(tail.size() - 2).left(16) + tail);
            QCOMPARE(preview.fieldChecksums.last().byteOrder, QStringLiteral("big"));
            QCOMPARE(preview.fieldChecksums.last().value, tail.right(2).toHex().toUInt(nullptr, 16));
            const auto decoded = CommandDecoder().decode(preview.encoded, {current});
            QCOMPARE(decoded.status, CommandDecodeStatus::UniqueMatch);
            QVERIFY(decoded.candidates.first().checksumValid);
            auto corrupt = preview.encoded;
            corrupt[corrupt.size() - 1] = char(corrupt.back() ^ 1);
            QVERIFY(CommandDecoder().decode(corrupt, {current}).candidates.isEmpty());
        }
    }

    void fixedLengthOverridesPaddingAndXmlPreservesRoles() {
        auto current = command("ck1_ck2");
        current.fillByte = 0xAA;
        current.metadata["pad_payload_to_even"] = true;
        current.metadata["parameter_injection"] = true;
        current.fixedLength = true;
        current.fixedLengthBytes = 21;
        const auto preview = CommandEncoder().preview(current, parameters(1), {});
        QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
        QCOMPARE(preview.encoded.mid(16), QByteArray::fromHex("0BAAAAC630"));
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        const auto path = dir.filePath("zlq.xml");
        QString error;
        ProtocolService service;
        QVERIFY2(service.exportCatalog({current}, "xml", path, nullptr, &error), qPrintable(error));
        QList<CommandDefinition> loaded;
        QVERIFY2(service.parse({{"path", path}}, &loaded, nullptr, &error), qPrintable(error));
        QCOMPARE(loaded.size(), 1);
        QCOMPARE(loaded.first().packetFormat, QStringLiteral("zlq"));
        QCOMPARE(loaded.first().metadata, current.metadata);
        QCOMPARE(CommandEncoder().preview(loaded.first(), parameters(1), {}).encoded, preview.encoded);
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

    void zlqBlockLayoutPreservesScalarBytesAndChecksBounds() {
        auto current = command("ck1_ck2");
        current.generatorType = "memory_write";
        current.metadata["zlq_memory_layout"] = true;
        current.metadata["pad_payload_to_even"] = true;
        current.fillByte = 0xAA;
        QVERIFY(MemoryProtocolTemplate::normalize(&current));
        QVERIFY(MemoryProtocolTemplate::validate(current));
        FirmwareIdentity firmware;
        firmware.sha256 = QString(64, 'a');
        firmware.endianness = "little";
        SymbolDescriptor symbol;
        symbol.id = 1;
        symbol.name = symbol.qualifiedName = "synthetic";
        symbol.typeName = "double";
        symbol.address = 0x1000;
        symbol.size = 8;
        symbol.fixedAddress = symbol.writable = true;
        MemorySymbolService memory;
        memory.adoptFirmware(firmware, {symbol});
        QString error;
        QVERIFY2(memory.addWriteOperation(1, &error), qPrintable(error));
        QVERIFY2(memory.updateWriteValue(0, "1.0", &error), qPrintable(error));
        CommandCatalog catalog;
        catalog.replace({current});
        const auto commands = memory.generateCommandsForType(catalog, MemoryOperationType::Write, &error);
        QCOMPARE(commands.size(), 1);
        auto values = parameters(0);
        const auto blocks = commands.first().parameters.value("__vtc_memory_blocks").toArray();
        QCOMPARE(blocks.size(), 1);
        values["__vtc_memory_blocks"] = blocks;
        const auto preview = CommandEncoder().preview(current, values, {});
        QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
        QCOMPARE(preview.encoded.mid(16, preview.encoded.size() - 18),
                 QByteArray::fromHex("010000100000000008000000000000F03FAA"));
        const auto decoded = CommandDecoder().decode(preview.encoded, {current});
        QCOMPARE(decoded.status, CommandDecodeStatus::UniqueMatch);
        QVERIFY(decoded.candidates.first().reencodedExact);
        values["__vtc_memory_blocks"] = QJsonArray{QJsonObject{{"address","FFFFFFFF"}, {"data","0102"}}};
        QVERIFY(!CommandEncoder().preview(current, values, {}).ok);
        QJsonArray many;
        for (int i = 0; i < 255; ++i) many.append(blocks.first());
        values["__vtc_memory_blocks"] = many;
        QVERIFY(CommandEncoder().preview(current, values, {}).ok);
        many.append(blocks.first());
        values["__vtc_memory_blocks"] = many;
        QVERIFY(!CommandEncoder().preview(current, values, {}).ok);
        QVERIFY(!CommandEncoder().preview(current, parameters(0), {}).ok);
    }

    void zlqE1KeepsAdjacentDumpsSeparate() {
        auto current = command("ck1_ck2");
        current.generatorType = "memory_dump";
        current.metadata["zlq_memory_layout"] = true;
        QVERIFY(MemoryProtocolTemplate::normalize(&current));
        MemoryOperation first;
        first.operationType = MemoryOperationType::Dump;
        first.resolvedAddress = 0x1000;
        first.dumpLength = 8;
        auto second = first;
        second.resolvedAddress += 8;
        MemorySymbolService memory;
        memory.adoptAddressOperations({first, second}, "big");
        CommandCatalog catalog;
        catalog.replace({current});
        QString error;
        const auto commands = memory.generateCommandsForType(catalog, MemoryOperationType::Dump, &error);
        QCOMPARE(commands.size(), 2);
        auto values = commands.first().parameters;
        const auto headers = parameters(0);
        for (auto it = headers.begin(); it != headers.end(); ++it) values[it.key()] = it.value();
        const auto preview = CommandEncoder().preview(current, values, {});
        QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
        QCOMPARE(preview.encoded.mid(16, 8), QByteArray::fromHex("E1000010000008AA"));
        QCOMPARE(CommandDecoder().decode(preview.encoded, {current}).status, CommandDecodeStatus::UniqueMatch);
        first.dumpLength = 32768;
        memory.adoptAddressOperations({first}, "big");
        QVERIFY(memory.generateCommandsForType(catalog, MemoryOperationType::Dump, &error).isEmpty());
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
