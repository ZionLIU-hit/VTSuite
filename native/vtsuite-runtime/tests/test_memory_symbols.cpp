#include "memory/MemorySymbols.h"
#include "memory/ArrayLayout.h"
#include "memory/DwarfParser.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QTemporaryDir>
#include <QtTest>
#include <QtEndian>
#include <dwarf.h>
#include <algorithm>

using namespace vtc;

namespace {
// Reuse the ARM fixture's ELF sections, replacing just its two DWARF tables.
// The test runs through libdwarf, address resolution, expansion and SQLite
// without requiring a cross compiler or changing the checked-in fixture.
QByteArray aggregateFixture() {
    QFile source(QFINDTESTDATA("fixtures/firmware_fixture.elf"));
    if (!source.open(QIODevice::ReadOnly)) return {};
    QByteArray elf = source.readAll();
    QByteArray abbrev;
    int next = 0;
    const auto form = [&](int tag, bool children, std::initializer_list<int> fields) {
        abbrev.append(char(++next)).append(char(tag)).append(char(children));
        for (int field : fields) abbrev.append(char(field)); // all values fit one ULEB byte
        abbrev.append(2, char(0));
        return char(next);
    };
    const auto unit = form(DW_TAG_compile_unit, true, {});
    const auto base = form(DW_TAG_base_type, false, {DW_AT_name, DW_FORM_string, DW_AT_byte_size, DW_FORM_data1});
    const auto alias = form(DW_TAG_typedef, false, {DW_AT_name, DW_FORM_string, DW_AT_type, DW_FORM_ref2});
    const auto array = form(DW_TAG_array_type, true, {DW_AT_type, DW_FORM_ref2});
    const auto count = form(DW_TAG_subrange_type, false, {DW_AT_count, DW_FORM_data1});
    const auto record = form(DW_TAG_structure_type, true, {DW_AT_byte_size, DW_FORM_data1});
    const auto overlay = form(DW_TAG_union_type, true, {DW_AT_byte_size, DW_FORM_data1});
    const auto member = form(DW_TAG_member, false, {DW_AT_name, DW_FORM_string, DW_AT_type, DW_FORM_ref2,
        DW_AT_data_member_location, DW_FORM_data1});
    const auto unionMember = form(DW_TAG_member, false, {DW_AT_name, DW_FORM_string, DW_AT_type, DW_FORM_ref2});
    const auto expression = form(DW_TAG_member, false, {DW_AT_name, DW_FORM_string, DW_AT_type, DW_FORM_ref2,
        DW_AT_data_member_location, DW_FORM_exprloc});
    const auto bits = form(DW_TAG_member, false, {DW_AT_name, DW_FORM_string, DW_AT_type, DW_FORM_ref2,
        DW_AT_data_member_location, DW_FORM_data1, DW_AT_bit_size, DW_FORM_data1});
    const auto pointer = form(DW_TAG_pointer_type, false, {DW_AT_type, DW_FORM_ref2});
    const auto constant = form(DW_TAG_const_type, false, {DW_AT_type, DW_FORM_ref2});
    const auto variable = form(DW_TAG_variable, false, {DW_AT_name, DW_FORM_string, DW_AT_type, DW_FORM_ref2,
        DW_AT_location, DW_FORM_exprloc});
    abbrev.append(char(0));

    QByteArray info = QByteArray::fromHex("00000000 0400 00000000 04");
    const auto end = char(0);
    const auto ref = [&]() {
        QByteArray result(2, end);
        qToLittleEndian<quint16>(quint16(info.size()), result.data());
        return result;
    };
    info += unit;
    const auto integer = ref();
    info += base; info += "int"; info += end; info += char(4);
    const auto readOnly = ref();
    info += constant; info += integer;
    const auto samples = ref();
    info += array; info += integer; info += count; info += char(2); info += end;
    const auto inner = ref();
    info += record; info += char(8);
    info += member; info += "samples"; info += end; info += samples; info += char(0);
    info += end;
    const auto named = ref();
    info += overlay; info += char(4);
    info += unionMember; info += "word"; info += end; info += integer;
    info += end;
    const auto ptr = ref();
    info += pointer; info += inner;
    const auto device = ref();
    info += record; info += char(32);
    info += member; info += "a"; info += end; info += integer; info += char(0);
    info += member; info += "locked"; info += end; info += readOnly; info += char(4);
    info += expression; info += "inner"; info += end; info += inner;
    info += char(2); info += char(DW_OP_plus_uconst); info += char(8);
    info += member; info += end; info += named; info += char(16);
    info += member; info += "ptr"; info += end; info += ptr; info += char(20);
    info += bits; info += "flag"; info += end; info += integer; info += char(24); info += char(1);
    info += expression; info += "dynamic"; info += end; info += integer;
    info += char(1); info += char(DW_OP_deref);
    info += member; info += "beyond"; info += end; info += integer; info += char(30);
    info += end;
    const auto deviceType = ref();
    info += alias; info += "Device"; info += end; info += device;
    const auto row = ref();
    info += array; info += deviceType; info += count; info += char(2); info += end;
    const auto rowType = ref();
    info += alias; info += "Row"; info += end; info += row;
    const auto grid = ref();
    info += array; info += rowType; info += count; info += char(2); info += end;
    info += variable; info += "device"; info += end; info += rowType;
    info += char(5); info += char(DW_OP_addr); info += QByteArray::fromHex("00000020");
    info += variable; info += "grid"; info += end; info += grid;
    info += char(5); info += char(DW_OP_addr); info += QByteArray::fromHex("40000020");
    info += end;
    qToLittleEndian<quint32>(quint32(info.size() - 4), info.data());

    const auto u32 = [&](int i) { return qFromLittleEndian<quint32>(elf.constData() + i); };
    const int sections = u32(32);
    const int n = qFromLittleEndian<quint16>(elf.constData() + 48);
    const int strings = qFromLittleEndian<quint16>(elf.constData() + 50);
    const int names = u32(sections + strings * 40 + 16);
    for (int i = 1; i < n; ++i) {
        const int header = sections + i * 40;
        const QByteArray name(elf.constData() + names + u32(header));
        if (name != ".debug_info" && name != ".debug_abbrev") continue;
        const auto &table = name == ".debug_info" ? info : abbrev;
        qToLittleEndian<quint32>(quint32(elf.size()), elf.data() + header + 16);
        qToLittleEndian<quint32>(quint32(table.size()), elf.data() + header + 20);
        elf.append(table);
    }
    return elf;
}
}

class MemorySymbolsTest final : public QObject {
    Q_OBJECT
private slots:
    void checkedArraySpanHandlesSignedStridesAndOverflow() {
        using namespace vtc::memory_internal;
        const QList<ArrayDimension> matrix{{-1, 0, 2, -16}, {0, 2, 3, 4}};
        quint64 span = 0, count = 0;
        QVERIFY(checkedElementProduct(matrix, &count));
        QCOMPARE(count, quint64(6));
        QVERIFY(arrayExtent(matrix, 4, &span));
        QCOMPARE(span, quint64(28)); // Includes padding between rows.
        const auto limit = std::numeric_limits<quint64>::max();
        const auto minStride = std::numeric_limits<qint64>::min();
        QCOMPARE(strideMagnitude(minStride), quint64(1) << 63);
        QVERIFY(!checkedElementProduct({{0, 1, 2, 4}, {0, 1, limit, 1}}, &count));
        QVERIFY(!arrayExtent({{0, 2, 3, minStride}}, 1, &span));
        QVERIFY(!arrayExtent({{0, 1, 2, 1}}, limit, &span));
        QVERIFY(!arrayExtent({{0, 0, 0, 1}}, 1, &span));
        QVERIFY(!arrayExtent({{0, 1, 2, 0}}, 1, &span));
        QVERIFY(!arrayExtent(matrix, 0, &span));
    }

    void memoryWriteRejectsPartialWordsAndInvalidScalars() {
        QString error;
        const auto encode = [&error](const QString &type, const QString &value, const QString &order = "big") {
            return MemorySymbolService::encodeAddressScalar(type, value, order, &error);
        };
        QCOMPARE(encode("int16", "-1").toHex(), QByteArray("ffff"));
        QCOMPARE(encode("int32", "-0x1").toHex(), QByteArray("ffffffff"));
        QCOMPARE(encode("uint32", "0x12345678", "big").toHex(), QByteArray("12345678"));
        QCOMPARE(encode("uint32", "0x12345678", "little").toHex(), QByteArray("78563412"));
        QCOMPARE(encode("uint64", "18446744073709551615").toHex(), QByteArray("ffffffffffffffff"));
        QVERIFY(encode("uint32", "4294967296").isEmpty());
        QVERIFY(encode("float32", "3.5e38").isEmpty());
        QVERIFY(encode("float32", "nan").isEmpty());
        QVERIFY(encode("float64", "inf").isEmpty());

        CommandCatalog catalog;
        MemorySymbolService::ensureMemoryCommands(&catalog);
        const auto generate = [&](int size, quint64 address) {
            MemorySymbolService service;
            MemoryOperation operation;
            operation.operationType = MemoryOperationType::Write;
            operation.resolvedAddress = address;
            operation.encodedData = QByteArray(size, '\x01');
            operation.status = QStringLiteral("正常");
            service.adoptAddressOperations({operation}, QStringLiteral("big"));
            return service.generateCommandsForType(catalog, MemoryOperationType::Write, &error);
        };
        for (const int size : {1, 2, 3, 5, 6, 7}) QVERIFY(generate(size, 0x1000).isEmpty());
        QVERIFY(generate(4, 0x1001).isEmpty());
        QVERIFY(generate(8, 0xfffffffc).isEmpty());
        QVERIFY2(!generate(4, 0x1000).isEmpty(), qPrintable(error));
        QVERIFY2(!generate(8, 0x1000).isEmpty(), qPrintable(error));
    }

    void legacyMemoryWriteTemplateIsCompacted() {
        CommandCatalog catalog;
        CommandDefinition write;
        write.commandId = QStringLiteral("LEGACY_MEM_WRITE");
        write.name = QStringLiteral("旧内存修改");
        write.generatorType = QStringLiteral("memory_write");
        FieldDefinition count; count.name = QStringLiteral("参数个数"); count.type = QStringLiteral("uint8");
        write.fields.append(count);
        for (int i = 1; i <= 30; ++i) {
            FieldDefinition address; address.name = QStringLiteral("数据单元%1地址").arg(i); address.type = QStringLiteral("uint32");
            FieldDefinition data; data.name = QStringLiteral("数据单元%1数据").arg(i); data.type = QStringLiteral("uint32");
            write.fields.append(address); write.fields.append(data);
        }
        catalog.upsert(write);
        MemorySymbolService::ensureMemoryCommands(&catalog);
        const auto *normalized = catalog.find(QStringLiteral("LEGACY_MEM_WRITE"));
        QVERIFY(normalized);
        QCOMPARE(normalized->fields.size(), 3);
        QCOMPARE(normalized->fields.at(0).memoryRole, QStringLiteral("write_count"));
        QCOMPARE(normalized->fields.at(1).memoryRole, QStringLiteral("write_address"));
        QCOMPARE(normalized->fields.at(2).memoryRole, QStringLiteral("write_data"));
        for (const auto &field : normalized->fields)
            QVERIFY2(!field.name.contains(QStringLiteral("数据单元2")), qPrintable(field.name));

        CommandDefinition alternate = write;
        alternate.commandId = QStringLiteral("LEGACY_MEM_WRITE_2");
        alternate.name = QStringLiteral("另一套旧内存修改");
        catalog.upsert(alternate);
        MemorySymbolService::ensureMemoryCommands(&catalog);
        const auto *normalizedAlternate = catalog.find(alternate.commandId);
        QVERIFY(normalizedAlternate);
        QCOMPARE(normalizedAlternate->fields.size(), 3);
        QCOMPARE(normalizedAlternate->fields.at(0).memoryRole, QStringLiteral("write_count"));
        QCOMPARE(normalizedAlternate->fields.at(1).memoryRole, QStringLiteral("write_address"));
        QCOMPARE(normalizedAlternate->fields.at(2).memoryRole, QStringLiteral("write_data"));
    }

    void memoryWriteCountFollowsEncodedCells() {
        FirmwareIdentity firmware;
        firmware.sha256 = QString(64, QLatin1Char('a'));
        firmware.endianness = QStringLiteral("little");

        const auto scalar = [](qint64 id, quint64 address, quint64 size, const QString &typeName) {
            SymbolDescriptor symbol;
            symbol.id = id;
            symbol.name = QStringLiteral("value%1").arg(id);
            symbol.qualifiedName = QStringLiteral("Test.value%1").arg(id);
            symbol.address = address;
            symbol.size = size;
            symbol.type = QStringLiteral("base");
            symbol.typeName = typeName;
            symbol.fixedAddress = true;
            symbol.writable = true;
            symbol.status = QStringLiteral("正常");
            return symbol;
        };
        QList<SymbolDescriptor> symbols{
            scalar(1, 0x1000, 4, QStringLiteral("uint32")),
            scalar(2, 0x2000, 8, QStringLiteral("float64")),
            scalar(3, 0x3000, 4, QStringLiteral("int32")),
            scalar(4, 0x4000, 8, QStringLiteral("double"))};
        for (int index = 0; index < 31; ++index)
            symbols.append(scalar(100 + index, 0x5000 + quint64(index * 4), 4, QStringLiteral("uint32")));

        CommandCatalog dynamicCatalog;
        MemorySymbolService::ensureMemoryCommands(&dynamicCatalog);
        const auto *write = dynamicCatalog.find(QStringLiteral("TCW_043_16"));
        QVERIFY(write);
        QCOMPARE(write->fixedLength, false);
        QCOMPARE(write->fixedCount, 0);

        CommandDefinition fixedCommand = *write;
        fixedCommand.fixedLength = true;
        fixedCommand.fixedCount = 30;
        fixedCommand.fillByte = 0xAA;
        QVERIFY(MemoryProtocolTemplate::normalize(&fixedCommand));
        CommandCatalog fixedCatalog;
        fixedCatalog.upsert(fixedCommand);
        const auto *fixedWrite = fixedCatalog.find(QStringLiteral("TCW_043_16"));
        QVERIFY(fixedWrite);
        QCOMPARE(fixedWrite->fixedLength, true);
        QCOMPARE(fixedWrite->fixedCount, 30);
        QCOMPARE(fixedWrite->fixedLengthBytes, 243);
        QCOMPARE(fixedWrite->fillByte, quint8(0xAA));

        struct Case {
            QString name;
            QList<QPair<qint64, QString>> values;
            int expectedCount;
        };
        const auto ordinaryValues = [](int count) {
            QList<QPair<qint64, QString>> values;
            for (int index = 0; index < count; ++index)
                values.append({100 + index, QString::number(index + 1)});
            return values;
        };
        const QList<Case> cases{
            {QStringLiteral("普通参数"), {{1, QStringLiteral("0x11223344")}}, 1},
            {QStringLiteral("单个 double"), {{2, QStringLiteral("1.5")}}, 2},
            {QStringLiteral("两个普通参数"), {{1, QStringLiteral("1")}, {3, QStringLiteral("2")}}, 2},
            {QStringLiteral("普通参数 + double"), {{1, QStringLiteral("1")}, {2, QStringLiteral("1.5")}}, 3},
            {QStringLiteral("两个 double"), {{2, QStringLiteral("1.5")}, {4, QStringLiteral("2.5")}}, 4},
            {QStringLiteral("15 条普通参数"), ordinaryValues(15), 15},
            {QStringLiteral("29 条普通参数"), ordinaryValues(29), 29},
            {QStringLiteral("30 条普通参数"), ordinaryValues(30), 30}};

        const auto verifyMode = [&](const CommandCatalog &catalog, const CommandDefinition &catalogWrite,
                                    bool fixedMode, const QList<Case> &modeCases) {
        for (const auto &testCase : modeCases) {
            MemorySymbolService service;
            service.adoptFirmware(firmware, symbols);
            QString error;
            for (const auto &[symbolId, value] : testCase.values) {
                QVERIFY2(service.addWriteOperation(symbolId, &error), qPrintable(error));
                const int row = service.operations().size() - 1;
                QVERIFY2(service.updateWriteValue(row, value, &error), qPrintable(error));
            }
            const auto commands = service.generateCommandsForType(catalog, MemoryOperationType::Write, &error);
            QVERIFY2(!commands.isEmpty(), qPrintable(testCase.name + QStringLiteral(": ") + error));
            QCOMPARE(commands.size(), 1);
            const auto parameters = commands.first().parameters;
            QCOMPARE(parameters.value(catalogWrite.fields.at(0).name).toInt(), testCase.expectedCount);
            QCOMPARE(parameters.value(QStringLiteral("__vtc_memory_cells")).toArray().size(), testCase.expectedCount);

            if (testCase.expectedCount == testCase.values.size()) {
                const auto cells = parameters.value(QStringLiteral("__vtc_memory_cells")).toArray();
                for (int index = 0; index < testCase.values.size(); ++index) {
                    const auto symbol = std::find_if(symbols.cbegin(), symbols.cend(), [&](const SymbolDescriptor &item) {
                        return item.id == testCase.values.at(index).first;
                    });
                    QVERIFY(symbol != symbols.cend());
                    QCOMPARE(cells.at(index).toObject().value(QStringLiteral("address")).toString(),
                             QString("0x%1").arg(symbol->address, 8, 16, QLatin1Char('0')).toUpper());
                }
            }

            const auto preview = CommandEncoder().preview(catalogWrite, parameters, AppConfig{});
            QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
            QCOMPARE(preview.encoded.size(), fixedMode ? 250 : 10 + testCase.expectedCount * 8);
            if (fixedMode) {
                QCOMPARE(preview.encoded.mid(4, 2), QByteArray::fromHex("00F3"));
                QCOMPARE(preview.encoded.at(7), char(0xF1));
            }
            QCOMPARE(preview.encoded.at(8), char(testCase.expectedCount));
            if (fixedMode) {
                const int fillStart = 9 + testCase.expectedCount * 8;
                QCOMPARE(preview.encoded.mid(fillStart, 249 - fillStart),
                         QByteArray(249 - fillStart, char(0xAA)));
                QCOMPARE(preview.encoded.at(249), preview.segments.last().bytes.at(0));
                QCOMPARE(preview.segments.last().offset - 6, 243); // 244th byte from packet_type
            }
            QVERIFY(preview.checksumValid);

            if (testCase.name == QStringLiteral("普通参数")) {
                qInfo().noquote() << QStringLiteral("普通参数 HEX: ") + CommandEncoder::hex(preview.encoded);
                QCOMPARE(CommandEncoder::hex(preview.encoded.mid(8, 9)),
                         QStringLiteral("01 00 00 10 00 11 22 33 44"));
            } else if (testCase.name == QStringLiteral("单个 double")) {
                qInfo().noquote() << QStringLiteral("double HEX: ") + CommandEncoder::hex(preview.encoded);
                QCOMPARE(CommandEncoder::hex(preview.encoded.mid(8, 17)),
                         QStringLiteral("02 00 00 20 00 00 00 00 00 00 00 20 04 3F F8 00 00"));
                if (fixedMode) QCOMPARE(preview.encoded.mid(25, 224), QByteArray(224, char(0xAA)));
            }
        }
        };

        verifyMode(dynamicCatalog, *write, false, cases);
        verifyMode(fixedCatalog, *fixedWrite, true,
                   {cases.at(0), cases.at(3), cases.at(7)});

        MemorySymbolService oversized;
        oversized.adoptFirmware(firmware, symbols);
        QString error;
        for (const auto &[symbolId, value] : ordinaryValues(31)) {
            QVERIFY2(oversized.addWriteOperation(symbolId, &error), qPrintable(error));
            const int row = oversized.operations().size() - 1;
            QVERIFY2(oversized.updateWriteValue(row, value, &error), qPrintable(error));
        }
        const auto rejected = oversized.generateCommandsForType(fixedCatalog, MemoryOperationType::Write, &error);
        QVERIFY(rejected.isEmpty());
        QVERIFY2(error.contains(QStringLiteral("30")), qPrintable(error));
    }

    void symbolArrayDimensionMetadataRoundTrips() {
        SymbolDescriptor source;
        source.id = 17;
        source.name = QStringLiteral("matrix");
        source.qualifiedName = QStringLiteral("Fixture.matrix");
        source.address = 0x2000;
        source.size = 72;
        source.type = QStringLiteral("array");
        source.typeName = QStringLiteral("int32_t");
        source.arrayLength = 6;
        source.arrayElementSize = 12;
        source.arrayElementCount = 18;
        source.arrayDimensions = {
            {-2, 3, 6, 4, 32},
            {-1, 1, 3, -24, -192}};
        source.arrayIndices = {-2, 1};

        const SymbolDescriptor restored = SymbolDescriptor::fromJson(source.toJson());
        QCOMPARE(restored.address, source.address);
        QCOMPARE(restored.size, source.size);
        QCOMPARE(restored.arrayLength, 6);
        QCOMPARE(restored.arrayElementSize, 12);
        QCOMPARE(restored.arrayElementCount, quint64(18));
        QCOMPARE(restored.arrayDimensions.size(), 2);
        QCOMPARE(restored.arrayDimensions.at(0).lowerBound, qint64(-2));
        QCOMPARE(restored.arrayDimensions.at(0).upperBound, qint64(3));
        QCOMPARE(restored.arrayDimensions.at(0).elementCount, quint64(6));
        QCOMPARE(restored.arrayDimensions.at(0).byteStride, qint64(4));
        QCOMPARE(restored.arrayDimensions.at(0).bitStride, qint64(32));
        QCOMPARE(restored.arrayDimensions.at(1).lowerBound, qint64(-1));
        QCOMPARE(restored.arrayDimensions.at(1).upperBound, qint64(1));
        QCOMPARE(restored.arrayDimensions.at(1).elementCount, quint64(3));
        QCOMPARE(restored.arrayDimensions.at(1).byteStride, qint64(-24));
        QCOMPARE(restored.arrayDimensions.at(1).bitStride, qint64(-192));
        QCOMPARE(restored.arrayIndices, QList<qint64>({-2, 1}));
    }

    void dwarfTypeInfoComposesNestedArraysAndMultipleSubranges() {
        using memory_internal::DwarfAttr;
        using memory_internal::DwarfImage;
        using memory_internal::DwarfNode;
        using memory_internal::DwarfUnit;

        DwarfImage dwarf;
        DwarfUnit unit;
        unit.language = DW_LANG_C11;
        dwarf.units.append(unit);
        const auto addNode = [&](quint64 tag, int parent,
                                 const QHash<quint64, DwarfAttr> &attributes) {
            DwarfNode node;
            node.offset = quint64(dwarf.nodes.size() + 1) * 16;
            node.tag = tag;
            node.parent = parent;
            node.unitIndex = 0;
            node.attributes = attributes;
            const int index = dwarf.nodes.size();
            dwarf.nodes.append(node);
            dwarf.byOffset.insert(memory_internal::dwarfNodeKey(node.offset, true), index);
            if (parent >= 0) dwarf.nodes[parent].children.append(index);
            return index;
        };
        const auto unsignedAttr = [](quint64 value) {
            DwarfAttr attr;
            attr.kind = DwarfAttr::Unsigned;
            attr.number = value;
            return attr;
        };
        const auto signedAttr = [](qint64 value) {
            DwarfAttr attr;
            attr.kind = DwarfAttr::Signed;
            attr.signedNumber = value;
            return attr;
        };
        const auto nameAttr = [](const QString &value) {
            DwarfAttr attr;
            attr.kind = DwarfAttr::String;
            attr.string = value;
            return attr;
        };
        const auto refAttr = [](quint64 offset) {
            DwarfAttr attr;
            attr.kind = DwarfAttr::Reference;
            attr.number = offset;
            attr.referenceIsInfo = true;
            return attr;
        };

        const int base = addNode(DW_TAG_base_type, -1, {
            {DW_AT_name, nameAttr(QStringLiteral("int32_t"))},
            {DW_AT_byte_size, unsignedAttr(4)},
            {DW_AT_encoding, unsignedAttr(DW_ATE_signed)}});
        const int innerArray = addNode(DW_TAG_array_type, -1, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)}});
        addNode(DW_TAG_subrange_type, innerArray, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_lower_bound, signedAttr(-1)},
            {DW_AT_upper_bound, signedAttr(1)}});
        const int rowTypedef = addNode(DW_TAG_typedef, -1, {
            {DW_AT_name, nameAttr(QStringLiteral("RowAlias"))},
            {DW_AT_type, refAttr(dwarf.nodes.at(innerArray).offset)}});
        const int outerNestedArray = addNode(DW_TAG_array_type, -1, {
            {DW_AT_type, refAttr(dwarf.nodes.at(rowTypedef).offset)}});
        addNode(DW_TAG_subrange_type, outerNestedArray, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_lower_bound, signedAttr(2)},
            {DW_AT_upper_bound, signedAttr(7)},
            {DW_AT_byte_stride, unsignedAttr(16)}});

        const auto nested = dwarf.typeInfo(outerNestedArray);
        QCOMPARE(nested.kind, QStringLiteral("array"));
        QCOMPARE(nested.scalarKind, QStringLiteral("base"));
        QCOMPARE(nested.scalarName, QStringLiteral("int32_t"));
        QCOMPARE(nested.scalarSize, quint64(4));
        QCOMPARE(nested.size, quint64(92)); // 5 padded rows plus the last row.
        QCOMPARE(nested.arrayElementCount, quint64(18));
        QCOMPARE(nested.dimensions.size(), 2);
        QCOMPARE(nested.dimensions.at(0).lowerBound, qint64(2));
        QCOMPARE(nested.dimensions.at(0).upperBound, qint64(7));
        QCOMPARE(nested.dimensions.at(0).elementCount, quint64(6));
        QCOMPARE(nested.dimensions.at(0).byteStride, qint64(16));
        QCOMPARE(nested.dimensions.at(1).lowerBound, qint64(-1));
        QCOMPARE(nested.dimensions.at(1).upperBound, qint64(1));
        QCOMPARE(nested.dimensions.at(1).elementCount, quint64(3));
        QCOMPARE(nested.dimensions.at(1).byteStride, qint64(4));

        const int multiRangeArray = addNode(DW_TAG_array_type, -1, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_ordering, unsignedAttr(DW_ORD_col_major)}});
        addNode(DW_TAG_subrange_type, multiRangeArray, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_lower_bound, signedAttr(-2)},
            {DW_AT_upper_bound, signedAttr(3)}});
        addNode(DW_TAG_subrange_type, multiRangeArray, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_lower_bound, signedAttr(-1)},
            {DW_AT_upper_bound, signedAttr(1)}});

        const auto multiRange = dwarf.typeInfo(multiRangeArray);
        QCOMPARE(multiRange.size, quint64(72));
        QCOMPARE(multiRange.arrayElementCount, quint64(18));
        QCOMPARE(multiRange.dimensions.size(), 2);
        QCOMPARE(multiRange.dimensions.at(0).lowerBound, qint64(-2));
        QCOMPARE(multiRange.dimensions.at(0).byteStride, qint64(4));
        QCOMPARE(multiRange.dimensions.at(1).lowerBound, qint64(-1));
        QCOMPARE(multiRange.dimensions.at(1).byteStride, qint64(24));

        const int paddedArray = addNode(DW_TAG_array_type, -1, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_byte_stride, signedAttr(8)}});
        addNode(DW_TAG_subrange_type, paddedArray, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_lower_bound, signedAttr(0)},
            {DW_AT_upper_bound, signedAttr(3)}});
        const auto padded = dwarf.typeInfo(paddedArray);
        QCOMPARE(padded.size, quint64(28));
        QCOMPARE(padded.arrayElementCount, quint64(4));
        QCOMPARE(padded.dimensions.first().byteStride, qint64(8));

        const int reversedArray = addNode(DW_TAG_array_type, -1, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)}});
        addNode(DW_TAG_subrange_type, reversedArray, {
            {DW_AT_type, refAttr(dwarf.nodes.at(base).offset)},
            {DW_AT_lower_bound, signedAttr(10)},
            {DW_AT_upper_bound, signedAttr(12)},
            {DW_AT_byte_stride, signedAttr(-4)}});
        const auto reversed = dwarf.typeInfo(reversedArray);
        QCOMPARE(reversed.size, quint64(12));
        QCOMPARE(reversed.dimensions.first().lowerBound, qint64(10));
        QCOMPARE(reversed.dimensions.first().byteStride, qint64(-4));
    }

    void multidimensionalBatchWriteUsesAddressOrderAndPartialCoverage() {
        FirmwareIdentity firmware;
        firmware.sha256 = QString(64, QLatin1Char('b'));
        firmware.endianness = QStringLiteral("little");

        SymbolDescriptor matrix;
        matrix.id = 1;
        matrix.name = QStringLiteral("matrix");
        matrix.qualifiedName = QStringLiteral("Fixture.matrix");
        matrix.address = 0x3000;
        matrix.size = 72;
        matrix.type = QStringLiteral("array");
        matrix.typeName = QStringLiteral("int32_t");
        matrix.fixedAddress = true;
        matrix.writable = true;
        matrix.status = QStringLiteral("正常");
        matrix.arrayLength = 6;
        matrix.arrayElementSize = 12;
        matrix.arrayElementCount = 18;
        matrix.arrayDimensions = {{-2, 3, 6, 12, 0}, {-1, 1, 3, 4, 0}};

        QList<SymbolDescriptor> symbols{matrix};
        qint64 nextId = 2;
        for (int rowOffset = 0; rowOffset < 6; ++rowOffset) {
            const qint64 rowIndex = -2 + rowOffset;
            const QString rowName = QStringLiteral("%1[%2]")
                .arg(matrix.qualifiedName).arg(rowIndex);
            SymbolDescriptor row = matrix;
            row.id = nextId++;
            row.name = QStringLiteral("matrix[%1]").arg(rowIndex);
            row.qualifiedName = rowName;
            row.address = matrix.address + quint64(rowOffset * 12);
            row.size = 12;
            row.parentSymbol = matrix.qualifiedName;
            row.arrayLength = 3;
            row.arrayElementSize = 4;
            row.arrayElementCount = 3;
            row.arrayDimensions = {{-1, 1, 3, 4, 0}};
            symbols.append(row);

            for (int columnOffset = 0; columnOffset < 3; ++columnOffset) {
                const qint64 columnIndex = -1 + columnOffset;
                SymbolDescriptor leaf;
                leaf.id = nextId++;
                leaf.name = QStringLiteral("matrix[%1][%2]")
                    .arg(rowIndex).arg(columnIndex);
                leaf.qualifiedName = matrix.qualifiedName
                    + QStringLiteral("[%1][%2]").arg(rowIndex).arg(columnIndex);
                leaf.address = row.address + quint64(columnOffset * 4);
                leaf.size = 4;
                leaf.type = QStringLiteral("base");
                leaf.typeName = QStringLiteral("int32_t");
                leaf.fixedAddress = true;
                leaf.writable = true;
                leaf.parentSymbol = rowName;
                leaf.status = QStringLiteral("正常");
                // Keep the legacy immediate-element fields on expanded leaves.
                leaf.arrayLength = 3;
                leaf.arrayElementSize = 4;
                symbols.append(leaf);
            }
        }

        MemorySymbolService service;
        service.adoptFirmware(firmware, symbols);
        CommandCatalog catalog;
        MemorySymbolService::ensureMemoryCommands(&catalog);

        const MemoryWriteOperationRequest partial{
            firmware.sha256, matrix.id, matrix.qualifiedName, 3,
            QJsonArray{11, 12, 13}};
        QString error;
        const auto partialCommands = service.generateBatchWriteCommands(
            catalog, {partial}, {}, nullptr, nullptr, nullptr, &error);
        QVERIFY2(!partialCommands.isEmpty(), qPrintable(error));
        const QJsonArray cells = partialCommands.first().parameters
            .value(QStringLiteral("__vtc_memory_cells")).toArray();
        QCOMPARE(cells.size(), 3); // Only 3 of the 18 logical array elements.
        const QList<quint64> expectedAddresses{0x3000, 0x3004, 0x3008};
        const QList<double> expectedData{11, 12, 13};
        for (int index = 0; index < cells.size(); ++index) {
            const QJsonObject cell = cells.at(index).toObject();
            QCOMPARE(cell.value(QStringLiteral("address")).toString(),
                     QString("0x%1").arg(expectedAddresses.at(index), 8, 16,
                                          QLatin1Char('0')).toUpper());
            QCOMPARE(cell.value(QStringLiteral("data")).toDouble(),
                     expectedData.at(index));
        }

        const auto row = std::find_if(symbols.cbegin(), symbols.cend(),
            [](const SymbolDescriptor &symbol) {
                return symbol.qualifiedName == QStringLiteral("Fixture.matrix[-1]");
            });
        QVERIFY(row != symbols.cend());
        const MemoryWriteOperationRequest rowPartial{
            firmware.sha256, row->id, row->qualifiedName, 2, QJsonArray{31, 32}};
        const auto rowCommands = service.generateBatchWriteCommands(
            catalog, {rowPartial}, {}, nullptr, nullptr, nullptr, &error);
        QVERIFY2(!rowCommands.isEmpty(), qPrintable(error));
        const QJsonArray rowCells = rowCommands.first().parameters
            .value(QStringLiteral("__vtc_memory_cells")).toArray();
        QCOMPARE(rowCells.size(), 2);
        QCOMPARE(rowCells.at(0).toObject().value(QStringLiteral("address")).toString(),
                 QStringLiteral("0X0000300C"));
        QCOMPARE(rowCells.at(1).toObject().value(QStringLiteral("address")).toString(),
                 QStringLiteral("0X00003010"));
    }

    void arrayOfRecordsExpandsTypedMembersAndProtectsBatchWrites() {
        QTemporaryDir temp;
        QFile elf(temp.filePath("devices.elf"));
        QVERIFY(elf.open(QIODevice::WriteOnly));
        const auto bytes = aggregateFixture();
        QVERIFY(!bytes.isEmpty());
        QCOMPARE(elf.write(bytes), bytes.size());
        elf.close();
        QString error;
        MemorySymbolService service;
        QVERIFY2(service.importFirmware(elf.fileName(), temp.path(), false, &error), qPrintable(error));
        MemorySymbolService cached;
        QVERIFY2(cached.importFirmware(elf.fileName(), temp.path(), false, &error), qPrintable(error));
        QCOMPARE(cached.cacheHits(), 1);
        QHash<QString, SymbolDescriptor> byName;
        for (const auto &symbol : cached.symbols()) byName.insert(symbol.qualifiedName, symbol);
        const auto first = byName.value("device[0].a");
        QCOMPARE(first.address, quint64(0x20000000));
        const auto exact = cached.searchSymbols("device[0].a", false);
        QCOMPARE(exact.size(), 1);
        QCOMPARE(exact.first().id, first.id);
        QVERIFY(cached.searchSymbols("device[0].", false).isEmpty());
        QCOMPARE(first.parentSymbol, QString("device[0]"));
        QCOMPARE(first.typeName, QString("int"));
        QCOMPARE(first.type, QString("base"));
        QCOMPARE(first.arrayLength, 0);
        QCOMPARE(first.arrayElementSize, 0);
        QVERIFY(first.writable && first.fixedAddress);
        QCOMPARE(byName.value("device[1]").typeName, QString("Device"));
        QCOMPARE(byName.value("device[1].word").address, quint64(0x20000030));
        QCOMPARE(byName.value("device[1].word").memberOffset, quint64(16));
        const auto leaf = byName.value("grid[1][1].inner.samples[1]");
        QCOMPARE(leaf.address, quint64(0x200000ac));
        QCOMPARE(leaf.size, quint64(4));
        QCOMPARE(leaf.parentSymbol, QString("grid[1][1].inner.samples"));
        QCOMPARE(leaf.arrayIndices, QList<qint64>({1, 1, 1}));
        QVERIFY(!byName.contains("device[0].flag"));
        QVERIFY(!byName.contains("device[0].dynamic"));
        QVERIFY(!byName.contains("device[0].beyond"));
        QVERIFY(!byName.contains("device[0].ptr.samples"));
        QVERIFY(byName.contains("device[0].ptr") && !byName.value("device[0].ptr").writable);
        QVERIFY(byName.contains("device[0].locked") && !byName.value("device[0].locked").writable);
        QVERIFY(!cached.addWriteOperation(byName.value("device[0]").id, &error));
        CommandCatalog catalog;
        MemorySymbolService::ensureMemoryCommands(&catalog);
        const auto generate = [&](const QString &name) {
            const MemoryWriteOperationRequest request{cached.firmware().sha256,
                byName.value(name).id, name, 1, QJsonArray{1}};
            return cached.generateBatchWriteCommands(catalog, {request}, {}, nullptr, nullptr, nullptr, &error);
        };
        QVERIFY(generate("device").isEmpty());
        QVERIFY(generate("grid[1]").isEmpty());
        QVERIFY(generate("device[0].ptr").isEmpty());
        QVERIFY2(!generate("device[0].a").isEmpty(), qPrintable(error));
        QVERIFY2(!generate("grid[1][1].inner.samples").isEmpty(), qPrintable(error));
    }

    void dwarfArraysExpandNestedAndMultiSubrangeTypesAndReopenCache() {
        const QString fixture = QFINDTESTDATA("fixtures/firmware_fixture.elf");
        QVERIFY2(QFileInfo::exists(fixture), qPrintable(fixture));
        QFile fixtureFile(fixture);
        QVERIFY(fixtureFile.open(QIODevice::ReadOnly));
        const QString sha = QString::fromLatin1(QCryptographicHash::hash(
            fixtureFile.readAll(), QCryptographicHash::Sha256).toHex());

        QTemporaryDir cache;
        QVERIFY(cache.isValid());
        const QByteArray oldCacheContents("legacy parser cache must be ignored");
        const QString oldCachePath = QDir(cache.path()).filePath(
            sha + QStringLiteral("-dwarf-symbols-v2.sqlite"));
        QFile oldCache(oldCachePath);
        QVERIFY(oldCache.open(QIODevice::WriteOnly));
        QCOMPARE(oldCache.write(oldCacheContents), qint64(oldCacheContents.size()));
        oldCache.close();
        const QByteArray damagedCurrentCacheContents("replace only after successful parse");
        const QString currentCachePath = QDir(cache.path()).filePath(
            MemorySymbolService::cacheFileName());
        QFile damagedCurrentCache(currentCachePath);
        QVERIFY(damagedCurrentCache.open(QIODevice::WriteOnly));
        QCOMPARE(damagedCurrentCache.write(damagedCurrentCacheContents),
                 qint64(damagedCurrentCacheContents.size()));
        damagedCurrentCache.close();

        MemorySymbolService service;
        QString error;
        QVERIFY2(service.importFirmware(fixture, cache.path(), false, &error),
                 qPrintable(error));
        QCOMPARE(service.parseCount(), 1);
        QCOMPARE(service.cacheHits(), 0);
        QVERIFY(QFileInfo::exists(oldCachePath));
        QVERIFY(QFileInfo::exists(currentCachePath));
        QFile replacedCache(currentCachePath);
        QVERIFY(replacedCache.open(QIODevice::ReadOnly));
        QVERIFY(replacedCache.readAll() != damagedCurrentCacheContents);
        replacedCache.close();

        const auto find = [&](const QString &name) -> const SymbolDescriptor * {
            const auto item = std::find_if(service.symbols().cbegin(),
                service.symbols().cend(), [&](const SymbolDescriptor &symbol) {
                    return symbol.qualifiedName == name;
                });
            return item == service.symbols().cend() ? nullptr : &*item;
        };

        const auto *cMatrix = find(QStringLiteral("MutableMatrix6x3"));
        QVERIFY(cMatrix);
        QCOMPARE(cMatrix->size, quint64(72));
        QCOMPARE(cMatrix->arrayDimensions.size(), 2);
        QCOMPARE(cMatrix->arrayDimensions.at(0).lowerBound, qint64(0));
        QCOMPARE(cMatrix->arrayDimensions.at(0).upperBound, qint64(5));
        QCOMPARE(cMatrix->arrayDimensions.at(0).elementCount, quint64(6));
        QCOMPARE(cMatrix->arrayDimensions.at(0).byteStride, qint64(12));
        QCOMPARE(cMatrix->arrayDimensions.at(1).lowerBound, qint64(0));
        QCOMPARE(cMatrix->arrayDimensions.at(1).upperBound, qint64(2));
        QCOMPARE(cMatrix->arrayDimensions.at(1).elementCount, quint64(3));
        QCOMPARE(cMatrix->arrayDimensions.at(1).byteStride, qint64(4));
        QCOMPARE(cMatrix->arrayElementCount, quint64(18));
        const auto *cLast = find(QStringLiteral("MutableMatrix6x3[5][2]"));
        QVERIFY(cLast);
        QCOMPARE(cLast->address, cMatrix->address + 68);
        QCOMPARE(cLast->size, quint64(4));

        const auto *fortran = find(QStringLiteral("fortranmatrix"));
        QVERIFY(fortran);
        QCOMPARE(fortran->size, quint64(72));
        QCOMPARE(fortran->arrayDimensions.size(), 2);
        QCOMPARE(fortran->arrayDimensions.at(0).lowerBound, qint64(-2));
        QCOMPARE(fortran->arrayDimensions.at(0).upperBound, qint64(3));
        QCOMPARE(fortran->arrayDimensions.at(0).elementCount, quint64(6));
        QCOMPARE(fortran->arrayDimensions.at(0).byteStride, qint64(4));
        QCOMPARE(fortran->arrayDimensions.at(1).lowerBound, qint64(-1));
        QCOMPARE(fortran->arrayDimensions.at(1).upperBound, qint64(1));
        QCOMPARE(fortran->arrayDimensions.at(1).elementCount, quint64(3));
        QCOMPARE(fortran->arrayDimensions.at(1).byteStride, qint64(24));
        QCOMPARE(fortran->arrayElementCount, quint64(18));
        const auto *fortranFirst = find(QStringLiteral("fortranmatrix[-2][-1]"));
        const auto *fortranNextRow = find(QStringLiteral("fortranmatrix[-1][-1]"));
        const auto *fortranNextColumn = find(QStringLiteral("fortranmatrix[-2][0]"));
        const auto *fortranLast = find(QStringLiteral("fortranmatrix[3][1]"));
        QVERIFY(fortranFirst && fortranNextRow && fortranNextColumn && fortranLast);
        QCOMPARE(fortranFirst->address, fortran->address);
        QCOMPARE(fortranNextRow->address, fortran->address + 4);
        QCOMPARE(fortranNextColumn->address, fortran->address + 24);
        QCOMPARE(fortranLast->address, fortran->address + 68);

        const auto *qualified = find(QStringLiteral("QualifiedVector"));
        QVERIFY(qualified);
        QCOMPARE(qualified->arrayDimensions.size(), 1);
        QCOMPARE(qualified->arrayDimensions.first().elementCount, quint64(4));
        const auto *nestedLeaf = find(
            QStringLiteral("NestedArrayContainer.nested[1][2]"));
        QVERIFY(nestedLeaf);
        const auto *nestedRoot = find(QStringLiteral("NestedArrayContainer"));
        QVERIFY(nestedRoot);
        QCOMPARE(nestedLeaf->address, nestedRoot->address + 10);

        MemorySymbolService reopened;
        QVERIFY2(reopened.importFirmware(fixture, cache.path(), false, &error),
                 qPrintable(error));
        QVERIFY(reopened.cacheHits() >= 1);
        QCOMPARE(reopened.parseCount(), 0);
        const auto reopenedFortran = std::find_if(reopened.symbols().cbegin(),
            reopened.symbols().cend(), [](const SymbolDescriptor &symbol) {
                return symbol.qualifiedName == QStringLiteral("fortranmatrix");
            });
        QVERIFY(reopenedFortran != reopened.symbols().cend());
        const auto multiWord = reopened.searchSymbols(QStringLiteral("  MATRIX　\tfortran  "));
        QVERIFY(std::any_of(multiWord.cbegin(), multiWord.cend(), [](const SymbolDescriptor &symbol) {
            return symbol.qualifiedName == QStringLiteral("fortranmatrix");
        }));
        QVERIFY(reopened.searchSymbols(QStringLiteral("matrix no_such_symbol")).isEmpty());
        QCOMPARE(reopenedFortran->arrayDimensions.size(), 2);
        QCOMPARE(reopenedFortran->arrayDimensions.at(0).lowerBound, qint64(-2));
        QCOMPARE(reopenedFortran->arrayDimensions.at(1).byteStride, qint64(24));

        QVERIFY(oldCache.open(QIODevice::ReadOnly));
        QCOMPARE(oldCache.readAll(), oldCacheContents);
    }

    void firmwareReplacementUsesOneModelCache() {
        const auto fixture = QFINDTESTDATA("fixtures/firmware_fixture.elf");
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        const auto path = dir.filePath("current.elf");
        QVERIFY(QFile::copy(fixture, path));
        const auto other = dir.filePath("other.out");
        QVERIFY(QFile::copy(fixture, other));
        const auto cache = dir.filePath("cache");
        MemorySymbolService service;
        QString error;
        QVERIFY2(service.importFirmware(path, cache, false, &error), qPrintable(error));
        const auto oldSha = service.firmware().sha256;
        const auto symbolCount = service.symbols().size();
        const auto slot = QDir(cache).filePath(MemorySymbolService::cacheFileName());
        QVERIFY(QFileInfo::exists(slot));
        const auto readBytes = [](const QString &fileName) {
            QFile file(fileName);
            return file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray{};
        };
        const auto oldData = readBytes(slot);
        QVERIFY(!oldData.isEmpty());
        // An ELF trailer changes its digest without changing symbol layout.
        QFile firmware(path);
        QVERIFY(firmware.open(QIODevice::Append));
        QCOMPARE(firmware.write("next"), qint64(4));
        firmware.close();
        QVERIFY2(service.importFirmware(path, cache, false, &error), qPrintable(error));
        QVERIFY(service.firmware().sha256 != oldSha);
        QCOMPARE(service.symbols().size(), symbolCount);
        QCOMPARE(service.parseCount(), 2);
        QVERIFY(readBytes(slot) != oldData);
        QCOMPARE(QDir(cache).entryList(QDir::Files | QDir::Hidden).size(), 1);

        MemorySymbolService reopened;
        QVERIFY2(reopened.importFirmware(path, cache, false, &error), qPrintable(error));
        QCOMPARE(reopened.cacheHits(), 1);
        QCOMPARE(reopened.firmware().sha256, service.firmware().sha256);
        QVERIFY2(reopened.importFirmware(path, cache, true, &error), qPrintable(error));
        QCOMPARE(QDir(cache).entryList(QDir::Files | QDir::Hidden).size(), 1);
        const auto latest = readBytes(slot);
        QVERIFY(!latest.isEmpty());

        // Both historical schemes are retired only after a valid import.
        const auto perSource = QDir(cache).filePath("source-" + oldSha + ".sqlite");
        const auto perVersion = QDir(cache).filePath(oldSha + "-dwarf-symbols-v5-elf32-endian-2.3.3.sqlite");
        QVERIFY(QFile::copy(slot, perSource));
        QVERIFY(QFile::copy(slot, perVersion));
        MemorySymbolService inspected;
        QVERIFY2(inspected.importFirmware(other, {}, false, &error), qPrintable(error));
        QCOMPARE(readBytes(slot), latest);
        QCOMPARE(QDir(cache).entryList(QDir::Files).size(), 3);
        QVERIFY2(reopened.importFirmware(other, cache, false, &error), qPrintable(error));
        QCOMPARE(reopened.firmware().sha256, oldSha);
        QCOMPARE(reopened.firmware().firmwareName, QStringLiteral("other"));
        QCOMPARE(QDir(cache).entryList(QDir::Files | QDir::Hidden), QStringList{"current.sqlite"});
        QVERIFY(readBytes(slot) != latest);
        // Identical bytes at a new path must not retain the old file identity.
        QVERIFY2(reopened.importFirmware(fixture, cache, false, &error), qPrintable(error));
        QCOMPARE(reopened.firmware().firmwareName, QFileInfo(fixture).completeBaseName());
        const auto replaced = readBytes(slot);
        QVERIFY(firmware.open(QIODevice::WriteOnly | QIODevice::Truncate));
        QCOMPARE(firmware.write("bad"), qint64(3));
        firmware.close();
        QVERIFY(!reopened.importFirmware(path, cache, false, &error));
        QCOMPARE(readBytes(slot), replaced);
        QCOMPARE(QDir(cache).entryList(QDir::Files | QDir::Hidden).size(), 1);
    }

    void parserFailurePreservesExistingCacheBytes() {
        const QString fixture = QFINDTESTDATA("fixtures/firmware_fixture.elf");
        QFile fixtureFile(fixture);
        QVERIFY2(fixtureFile.open(QIODevice::ReadOnly), qPrintable(fixture));
        QByteArray corruptElf = fixtureFile.readAll();
        QVERIFY(corruptElf.size() > 52);

        const auto read16 = [&](qsizetype offset) {
            return qFromLittleEndian<quint16>(
                reinterpret_cast<const uchar *>(corruptElf.constData() + offset));
        };
        const auto read32 = [&](qsizetype offset) {
            return qFromLittleEndian<quint32>(
                reinterpret_cast<const uchar *>(corruptElf.constData() + offset));
        };
        const quint32 sectionHeaderOffset = read32(32);
        const quint16 sectionEntrySize = read16(46);
        const quint16 sectionCount = read16(48);
        const quint16 stringTableIndex = read16(50);
        QVERIFY(sectionHeaderOffset > 0);
        QVERIFY(sectionEntrySize >= 40);
        QVERIFY(stringTableIndex < sectionCount);

        const qsizetype stringTableHeader = sectionHeaderOffset
            + qsizetype(stringTableIndex) * sectionEntrySize;
        const quint32 stringTableOffset = read32(stringTableHeader + 16);
        const quint32 stringTableSize = read32(stringTableHeader + 20);
        QVERIFY(qsizetype(stringTableOffset) + stringTableSize <= corruptElf.size());
        const QByteArray sectionNames = corruptElf.mid(stringTableOffset, stringTableSize);
        quint32 debugInfoOffset = 0;
        for (quint16 index = 0; index < sectionCount; ++index) {
            const qsizetype header = sectionHeaderOffset + qsizetype(index) * sectionEntrySize;
            const quint32 nameOffset = read32(header);
            if (nameOffset >= quint32(sectionNames.size())) continue;
            const QString name = QString::fromLatin1(sectionNames.constData() + nameOffset);
            if (name != QStringLiteral(".debug_info")) continue;
            debugInfoOffset = read32(header + 16);
            break;
        }
        QVERIFY(debugInfoOffset > 0);
        QVERIFY(qsizetype(debugInfoOffset) + 4 <= corruptElf.size());
        qToLittleEndian<quint32>(0xffffffffu,
            reinterpret_cast<uchar *>(corruptElf.data() + debugInfoOffset));

        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString corruptPath = temp.filePath(QStringLiteral("broken-dwarf.elf"));
        QFile corruptFile(corruptPath);
        QVERIFY(corruptFile.open(QIODevice::WriteOnly));
        QCOMPARE(corruptFile.write(corruptElf), qint64(corruptElf.size()));
        corruptFile.close();

        const QString cacheRoot = temp.filePath(QStringLiteral("cache"));
        QVERIFY(QDir().mkpath(cacheRoot));
        const QString cachePath = QDir(cacheRoot).filePath(
            MemorySymbolService::cacheFileName());
        const QByteArray previousCache("preserve these original cache bytes");
        QFile cacheFile(cachePath);
        QVERIFY(cacheFile.open(QIODevice::WriteOnly));
        QCOMPARE(cacheFile.write(previousCache), qint64(previousCache.size()));
        cacheFile.close();

        MemorySymbolService service;
        QString error;
        QVERIFY(!service.importFirmware(corruptPath, cacheRoot, false, &error));
        QVERIFY(!error.isEmpty());
        QVERIFY(cacheFile.open(QIODevice::ReadOnly));
        QCOMPARE(cacheFile.readAll(), previousCache);
        QVERIFY(QDir(cacheRoot).entryList({QStringLiteral("*.stage-*")}, QDir::Files | QDir::Hidden).isEmpty());
    }

    void realAem404Kfigl3kmIsDoubleMatrixOfEighteenWhenProvided() {
        const QString path = qEnvironmentVariable("VTC_AEM404_FIRMWARE");
        if (path.isEmpty()) QSKIP("set VTC_AEM404_FIRMWARE to run the real firmware check");
        QVERIFY2(QFileInfo::exists(path), qPrintable(path));
        QTemporaryDir cache;
        QVERIFY(cache.isValid());
        const QFileInfo sourceInfo(path);
        QVERIFY(sourceInfo.isFile());
        const QString cacheFileName = MemorySymbolService::cacheFileName();
        const QString initialCachePath = QDir(cache.path()).filePath(cacheFileName);
        QString cacheRoot = cache.path();
        if (initialCachePath.size() < 225) {
            const int segmentLength = qMax(1, 225 - int(initialCachePath.size()) - 1);
            cacheRoot = QDir(cacheRoot).filePath(QString(segmentLength, QLatin1Char('p')));
            QVERIFY2(QDir().mkpath(cacheRoot), qPrintable(cacheRoot));
        }
        const QString expectedCachePath = QDir(cacheRoot).filePath(cacheFileName);
        const int expectedCachePathLength = int(expectedCachePath.size());
        QVERIFY2(expectedCachePathLength >= 225 && expectedCachePathLength <= 259,
                 qPrintable(QStringLiteral("long-path fixture cache file has %1 characters: %2")
                                .arg(expectedCachePathLength).arg(expectedCachePath)));
        const QString formerStagePath = expectedCachePath + QStringLiteral(".stage-")
            + QString(36, QLatin1Char('0'));
        QVERIFY2(formerStagePath.size() > 260,
                 qPrintable(QStringLiteral("fixture must exceed the observed SQLite path limit: %1")
                                .arg(formerStagePath.size())));
        const QString shortStagePath = QDir(cacheRoot).filePath(
            QStringLiteral(".stage-%1.sqlite").arg(QString(32, QLatin1Char('0'))));
        QVERIFY(shortStagePath.size() < 260);

        MemorySymbolService service;
        QString error;
        QVERIFY2(service.importFirmware(path, cacheRoot, false, &error),
                 qPrintable(error));
        QCOMPARE(service.parseCount(), 1);
        QCOMPARE(service.cacheHits(), 0);
        QVERIFY(QFileInfo::exists(expectedCachePath));
        QVERIFY(QDir(cacheRoot).entryList({QStringLiteral(".stage-*")}, QDir::Files | QDir::Hidden).isEmpty());

        MemorySymbolService reopened;
        QVERIFY2(reopened.importFirmware(path, cacheRoot, false, &error), qPrintable(error));
        QCOMPARE(reopened.cacheHits(), 1);
        QCOMPARE(reopened.parseCount(), 0);
        QCOMPARE(reopened.firmware().sha256, service.firmware().sha256);
        QCOMPARE(reopened.symbols().size(), service.symbols().size());
        const auto find = [&](const QString &name) -> const SymbolDescriptor * {
            const auto item = std::find_if(service.symbols().cbegin(),
                service.symbols().cend(), [&](const SymbolDescriptor &symbol) {
                    return symbol.qualifiedName == name;
                });
            return item == service.symbols().cend() ? nullptr : &*item;
        };
        const auto *nav = find(QStringLiteral("NavPara"));
        const auto *kfigl3 = find(QStringLiteral("NavPara.KFIGL3km"));
        QVERIFY(nav && kfigl3);
        QCOMPARE(kfigl3->type, QStringLiteral("array"));
        QCOMPARE(kfigl3->typeName, QStringLiteral("float64"));
        QCOMPARE(kfigl3->address, nav->address + 1720);
        QCOMPARE(kfigl3->size, quint64(144));
        QCOMPARE(kfigl3->arrayElementCount, quint64(18));
        QCOMPARE(kfigl3->arrayDimensions.size(), 2);
        QCOMPARE(kfigl3->arrayDimensions.first().lowerBound, qint64(0));
        QCOMPARE(kfigl3->arrayDimensions.first().upperBound, qint64(5));
        QCOMPARE(kfigl3->arrayDimensions.first().elementCount, quint64(6));
        QCOMPARE(kfigl3->arrayDimensions.first().byteStride, qint64(24));
        QCOMPARE(kfigl3->arrayDimensions.at(1).lowerBound, qint64(0));
        QCOMPARE(kfigl3->arrayDimensions.at(1).upperBound, qint64(2));
        QCOMPARE(kfigl3->arrayDimensions.at(1).elementCount, quint64(3));
        QCOMPARE(kfigl3->arrayDimensions.at(1).byteStride, qint64(8));
        const auto *last = find(QStringLiteral("NavPara.KFIGL3km[5][2]"));
        QVERIFY(last);
        QCOMPARE(last->address, kfigl3->address + 136);
        QCOMPARE(last->size, quint64(8));
        QCOMPARE(last->arrayIndices, QList<qint64>({5, 2}));

        CommandCatalog memoryCatalog;
        MemorySymbolService::ensureMemoryCommands(&memoryCatalog);
        const MemoryWriteOperationRequest partialArrayWrite{
            service.firmware().sha256, kfigl3->id, kfigl3->qualifiedName, 2,
            QJsonArray{1.25, 2.5}};
        const auto writes = service.generateBatchWriteCommands(
            memoryCatalog, {partialArrayWrite}, {}, nullptr, nullptr, nullptr, &error);
        QVERIFY2(!writes.isEmpty(), qPrintable(error));
        const QJsonArray cells = writes.first().parameters
            .value(QStringLiteral("__vtc_memory_cells")).toArray();
        QCOMPARE(cells.size(), 4); // Two double values, two 32-bit cells each.
        for (int index = 0; index < cells.size(); ++index) {
            QCOMPARE(cells.at(index).toObject().value(QStringLiteral("address")).toString(),
                     QString("0x%1").arg(kfigl3->address + quint64(index * 4),
                                          8, 16, QLatin1Char('0')).toUpper());
        }
    }

    void memoryDumpRangesMergeSortAndSplit() {
        FirmwareIdentity firmware;
        firmware.sha256 = QString(64, QLatin1Char('d'));
        firmware.endianness = QStringLiteral("little");

        const auto symbol = [](qint64 id, const QString &name, quint64 address,
                               quint64 size) {
            SymbolDescriptor value;
            value.id = id;
            value.name = name;
            value.qualifiedName = QStringLiteral("Dump.") + name;
            value.address = address;
            value.size = size;
            value.type = QStringLiteral("array");
            value.typeName = QStringLiteral("uint8[]");
            value.fixedAddress = true;
            value.readable = true;
            value.writable = true;
            value.status = QStringLiteral("正常");
            return value;
        };
        const SymbolDescriptor distant = symbol(1, QStringLiteral("distant"), 0x2000, 20);
        const SymbolDescriptor adjacentRight = symbol(2, QStringLiteral("right"), 0x1004, 4);
        const SymbolDescriptor adjacentLeft = symbol(3, QStringLiteral("left"), 0x1000, 4);
        const SymbolDescriptor overlapping = symbol(4, QStringLiteral("overlap"), 0x1006, 4);

        CommandCatalog limitedCatalog;
        MemorySymbolService::ensureMemoryCommands(&limitedCatalog);
        CommandDefinition limitedDump = *limitedCatalog.find(QStringLiteral("TCW_044_17"));
        for (auto &field : limitedDump.fields) {
            if (field.memoryRole != QStringLiteral("dump_length")) continue;
            field.hasMax = true;
            field.maximum = 8;
        }
        limitedCatalog.upsert(limitedDump);
        const auto *dumpCommand = limitedCatalog.find(QStringLiteral("TCW_044_17"));
        QVERIFY(dumpCommand);
        const auto addressField = std::find_if(
            dumpCommand->fields.cbegin(), dumpCommand->fields.cend(),
            [](const FieldDefinition &field) {
                return field.memoryRole == QStringLiteral("dump_address");
            });
        const auto lengthField = std::find_if(
            dumpCommand->fields.cbegin(), dumpCommand->fields.cend(),
            [](const FieldDefinition &field) {
                return field.memoryRole == QStringLiteral("dump_length");
            });
        QVERIFY(addressField != dumpCommand->fields.cend());
        QVERIFY(lengthField != dumpCommand->fields.cend());

        MemorySymbolService service;
        service.adoptFirmware(firmware,
                              {distant, adjacentRight, adjacentLeft, overlapping});
        // Authoring order is intentionally unrelated to address order.
        QVERIFY(service.addDumpOperation(distant.id));       // operation 0
        QVERIFY(service.addDumpOperation(adjacentRight.id)); // operation 1
        QVERIFY(service.addDumpOperation(adjacentLeft.id));  // operation 2
        QVERIFY(service.addDumpOperation(overlapping.id));   // operation 3

        QList<QList<int>> mappings;
        QJsonObject resolution;
        int errorIndex = -1;
        QString error;
        const auto commands = service.generateBatchDumpCommands(
            limitedCatalog, {}, &mappings, &resolution, &errorIndex, &error);
        QVERIFY2(!commands.isEmpty(), qPrintable(error));
        QCOMPARE(errorIndex, -1);
        QCOMPARE(commands.size(), 5);
        QCOMPARE(mappings.size(), commands.size());
        QCOMPARE(resolution.value(QStringLiteral("resolved_command_id")).toString(),
                 QStringLiteral("TCW_044_17"));

        const auto address = [&](int index) {
            return quint64(commands.at(index).parameters.value(addressField->name).toDouble());
        };
        const auto length = [&](int index) {
            return quint64(commands.at(index).parameters.value(lengthField->name).toDouble());
        };
        QCOMPARE(address(0), quint64(0x2000));
        QCOMPARE(length(0), quint64(8));
        QCOMPARE(mappings.at(0), QList<int>({0}));
        QCOMPARE(address(1), quint64(0x2008));
        QCOMPARE(length(1), quint64(8));
        QCOMPARE(mappings.at(1), QList<int>({0}));
        QCOMPARE(address(2), quint64(0x2010));
        QCOMPARE(length(2), quint64(4));
        QCOMPARE(mappings.at(2), QList<int>({0}));
        QCOMPARE(address(3), quint64(0x1000));
        QCOMPARE(length(3), quint64(8));
        QCOMPARE(mappings.at(3), QList<int>({1, 2, 3}));
        QCOMPARE(address(4), quint64(0x1008));
        QCOMPARE(length(4), quint64(2));
        QCOMPARE(mappings.at(4), QList<int>({3}));
        for (const auto &command : commands) {
            QCOMPARE(command.commandId, QStringLiteral("TCW_044_17"));
            const auto preview = CommandEncoder().preview(*dumpCommand, command.parameters,
                                                          AppConfig{});
            QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
        }

        const auto delegated = service.generateCommandsForType(
            limitedCatalog, MemoryOperationType::Dump, &error);
        QCOMPARE(delegated.size(), commands.size());
        for (int index = 0; index < commands.size(); ++index)
            QCOMPARE(delegated.at(index).parameters, commands.at(index).parameters);

        // With no explicit protocol max, the canonical uint16 dump_length
        // capacity is the packet limit.
        CommandCatalog canonicalCatalog;
        MemorySymbolService::ensureMemoryCommands(&canonicalCatalog);
        const auto *canonicalDump = canonicalCatalog.find(QStringLiteral("TCW_044_17"));
        QVERIFY(canonicalDump);
        const auto canonicalLength = std::find_if(
            canonicalDump->fields.cbegin(), canonicalDump->fields.cend(),
            [](const FieldDefinition &field) {
                return field.memoryRole == QStringLiteral("dump_length");
            });
        QVERIFY(canonicalLength != canonicalDump->fields.cend());
        const SymbolDescriptor large = symbol(10, QStringLiteral("large"), 0x4000, 70000);
        MemorySymbolService largeService;
        largeService.adoptFirmware(firmware, {large});
        QVERIFY(largeService.addDumpOperation(large.id));
        const auto largeCommands = largeService.generateBatchDumpCommands(
            canonicalCatalog, {}, nullptr, nullptr, nullptr, &error);
        QVERIFY2(!largeCommands.isEmpty(), qPrintable(error));
        QCOMPARE(largeCommands.size(), 2);
        QCOMPARE(quint64(largeCommands.at(0).parameters.value(canonicalLength->name).toDouble()),
                 quint64(65535));
        QCOMPARE(quint64(largeCommands.at(1).parameters.value(canonicalLength->name).toDouble()),
                 quint64(4465));

        MemorySymbolService zeroLength;
        zeroLength.adoptFirmware(firmware, {});
        MemoryOperation invalid;
        invalid.operationType = MemoryOperationType::Dump;
        invalid.firmwareSha256 = firmware.sha256;
        invalid.symbolName = QStringLiteral("Dump.zero");
        invalid.resolvedAddress = 0x3000;
        invalid.dumpLength = 0;
        invalid.status = QStringLiteral("正常");
        zeroLength.operations().append(invalid);
        errorIndex = -1;
        const auto rejected = zeroLength.generateBatchDumpCommands(
            canonicalCatalog, {}, nullptr, nullptr, &errorIndex, &error);
        QVERIFY(rejected.isEmpty());
        QCOMPARE(errorIndex, 0);
        QVERIFY2(error.contains(QStringLiteral("大于 0")), qPrintable(error));
    }

    void memoryDumpUsesUnsignedProtocolAddressRange() {
        FirmwareIdentity firmware;
        firmware.sha256 = QString(64, QLatin1Char('e'));
        firmware.endianness = QStringLiteral("little");

        const auto symbol = [](qint64 id, const QString &name, quint64 address,
                               quint64 size) {
            SymbolDescriptor value;
            value.id = id;
            value.name = name;
            value.qualifiedName = QStringLiteral("Dump.") + name;
            value.address = address;
            value.size = size;
            value.type = QStringLiteral("array");
            value.typeName = QStringLiteral("uint8[]");
            value.fixedAddress = true;
            value.readable = true;
            value.writable = false;
            value.status = QStringLiteral("正常");
            return value;
        };

        CommandCatalog catalog;
        MemorySymbolService::ensureMemoryCommands(&catalog);
        const auto *dump = catalog.find(QStringLiteral("TCW_044_17"));
        QVERIFY(dump);
        const auto addressField = std::find_if(
            dump->fields.cbegin(), dump->fields.cend(), [](const FieldDefinition &field) {
                return field.memoryRole == QStringLiteral("dump_address");
            });
        const auto lengthField = std::find_if(
            dump->fields.cbegin(), dump->fields.cend(), [](const FieldDefinition &field) {
                return field.memoryRole == QStringLiteral("dump_length");
            });
        QVERIFY(addressField != dump->fields.cend());
        QVERIFY(lengthField != dump->fields.cend());
        QCOMPARE(resolvedOutputDataType(*addressField), QStringLiteral("uint32"));
        QCOMPARE(addressField->byteOrder, QStringLiteral("big"));
        QCOMPARE(resolvedOutputDataType(*lengthField), QStringLiteral("uint16"));
        QCOMPARE(lengthField->byteOrder, QStringLiteral("big"));

        const auto verifySingleDump = [&](const SymbolDescriptor &source,
                                          const QByteArray &expectedAddress) {
            MemorySymbolService service;
            service.adoptFirmware(firmware, {source});
            QString error;
            QVERIFY2(service.addDumpOperation(source.id, &error), qPrintable(error));
            QCOMPARE(service.operations().first().resolvedAddress, source.address);
            const auto commands = service.generateBatchDumpCommands(
                catalog, {}, nullptr, nullptr, nullptr, &error);
            QVERIFY2(commands.size() == 1, qPrintable(error));
            QCOMPARE(commands.first().parameters.value(addressField->name).toDouble(),
                     double(source.address));
            QCOMPARE(commands.first().parameters.value(lengthField->name).toDouble(),
                     double(source.size));
            const auto preview = CommandEncoder().preview(
                *dump, commands.first().parameters, AppConfig{});
            QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
            const auto addressSegment = std::find_if(
                preview.segments.cbegin(), preview.segments.cend(),
                [](const PreviewSegment &segment) {
                    return segment.fieldIndex == 0;
                });
            const auto lengthSegment = std::find_if(
                preview.segments.cbegin(), preview.segments.cend(),
                [](const PreviewSegment &segment) {
                    return segment.fieldIndex == 1;
                });
            QVERIFY(addressSegment != preview.segments.cend());
            QVERIFY(lengthSegment != preview.segments.cend());
            QCOMPARE(addressSegment->bytes, expectedAddress);
            QCOMPARE(lengthSegment->bytes,
                     QByteArray::fromHex(QByteArray::number(source.size, 16)
                                             .rightJustified(4, '0')));
        };

        const SymbolDescriptor requested = symbol(
            1, QStringLiteral("requested"), 0x1037D500, 16);
        QCOMPARE(SymbolDescriptor::fromJson(requested.toJson()).address,
                 quint64(0x1037D500));
        verifySingleDump(requested, QByteArray::fromHex("1037D500"));

        // TCKR17 carries byte addresses and a byte length. The source protocol
        // defines no alignment requirement, so this unaligned byte address remains valid.
        verifySingleDump(symbol(2, QStringLiteral("unaligned"), 0x1037D501, 3),
                         QByteArray::fromHex("1037D501"));
        verifySingleDump(symbol(3, QStringLiteral("last-range"), 0xFFFFFFFC, 4),
                         QByteArray::fromHex("FFFFFFFC"));
        verifySingleDump(symbol(4, QStringLiteral("last-byte"), 0xFFFFFFFF, 1),
                         QByteArray::fromHex("FFFFFFFF"));

        MemorySymbolService crossingBoundary;
        const SymbolDescriptor crossing = symbol(
            5, QStringLiteral("crossing"), 0xFFFFFFFE, 4);
        crossingBoundary.adoptFirmware(firmware, {crossing});
        QVERIFY(crossingBoundary.addDumpOperation(crossing.id));
        QString error;
        const auto rejected = crossingBoundary.generateBatchDumpCommands(
            catalog, {}, nullptr, nullptr, nullptr, &error);
        QVERIFY(rejected.isEmpty());
        QVERIFY2(error.contains(QStringLiteral("协议地址范围")), qPrintable(error));

        MemorySymbolService aboveRange;
        const SymbolDescriptor tooHigh = symbol(
            6, QStringLiteral("above-range"), 0x100000000, 1);
        aboveRange.adoptFirmware(firmware, {tooHigh});
        QVERIFY(aboveRange.addDumpOperation(tooHigh.id));
        const auto outOfRange = aboveRange.generateBatchDumpCommands(
            catalog, {}, nullptr, nullptr, nullptr, &error);
        QVERIFY(outOfRange.isEmpty());
        QVERIFY2(error.contains(QStringLiteral("协议字段范围")), qPrintable(error));
    }

    void importSparcDocumentOut() {
        const QString path = qEnvironmentVariable("VTC_SPARC_FIRMWARE");
        if (!QFileInfo::exists(path)) QSKIP("SPARC a.out fixture is not available");
        QTemporaryDir cache;
        QVERIFY(cache.isValid());
        MemorySymbolService service;
        QString error;
        QVERIFY2(service.importFirmware(path, cache.path(), false, &error), qPrintable(error));
        QCOMPARE(service.firmware().architecture, QStringLiteral("SPARC"));
        QCOMPARE(service.firmware().endianness, QStringLiteral("big"));
        const auto symbols = service.symbols();
        QVERIFY(std::any_of(symbols.cbegin(), symbols.cend(), [](const auto &symbol) {
            return symbol.fixedAddress && symbol.writable && symbol.size >= 4;
        }));
        QVERIFY(std::none_of(symbols.cbegin(), symbols.cend(), [](const auto &symbol) {
            return !symbol.fixedAddress && symbol.writable;
        }));
        qInfo() << "SPARC fixture symbols:" << symbols.size();
    }

    void importDocumentOut() {
        const QString path = qEnvironmentVariable("VTC_DOCUMENT_FIRMWARE");
        if (!QFileInfo::exists(path)) QSKIP("document/a.out is not available in this environment");
        QTemporaryDir cache;
        QVERIFY(cache.isValid());
        MemorySymbolService service;
        QString error;
        QVERIFY2(service.importFirmware(path, cache.path(), false, &error), qPrintable(error));
        QVERIFY(service.hasFirmware());
        QCOMPARE(service.firmware().architecture, QStringLiteral("ARM"));
        QCOMPARE(service.firmware().endianness, QStringLiteral("little"));
        QVERIFY2(service.symbols().size() > 0, "ELF/DWARF parser returned no symbols");
        QVERIFY(!service.searchSymbols(QStringLiteral("mode"), true).isEmpty());

        const auto findSymbol = [&](const QString &qualifiedName) -> const SymbolDescriptor * {
            for (const auto &symbol : service.symbols()) {
                if (symbol.qualifiedName == qualifiedName) return &symbol;
            }
            return nullptr;
        };
        // Ozone reference points from the same a.out.  These assertions make
        // the parser contract explicit: the DWARF name/type is joined with the
        // ELF address/size, including struct members and array indices.
        const auto *atti = findSymbol(QStringLiteral("TAttiDetPar"));
        QVERIFY2(atti, "TAttiDetPar was not resolved from DWARF + ELF");
        QCOMPARE(atti->address, quint64(0x10309A00));
        QCOMPARE(atti->size, quint64(0x438));
        const auto *k0 = findSymbol(QStringLiteral("TAttiDetPar.kScanPar[0]"));
        const auto *k1 = findSymbol(QStringLiteral("TAttiDetPar.kScanPar[1]"));
        const auto *k2 = findSymbol(QStringLiteral("TAttiDetPar.kScanPar[2]"));
        const auto *m0 = findSymbol(QStringLiteral("TAttiDetPar.mScanPar[0]"));
        const auto *m1 = findSymbol(QStringLiteral("TAttiDetPar.mScanPar[1]"));
        const auto *m2 = findSymbol(QStringLiteral("TAttiDetPar.mScanPar[2]"));
        QVERIFY(k0 && k1 && k2 && m0 && m1 && m2);
        QCOMPARE(k0->address, quint64(0x10309A40));
        QCOMPARE(k1->address, quint64(0x10309A48));
        QCOMPARE(k2->address, quint64(0x10309A50));
        QCOMPARE(m0->address, quint64(0x10309A58));
        QCOMPARE(m1->address, quint64(0x10309A60));
        QCOMPARE(m2->address, quint64(0x10309A68));
        QCOMPARE(k0->size, quint64(8));
        QCOMPARE(k0->typeName, QStringLiteral("float64"));
        QCOMPARE(k0->arrayElementSize, 8);

        const auto *lrs = findSymbol(QStringLiteral("NavSensorCalib.F_LRSCalib_Use"));
        QVERIFY2(lrs, "NavSensorCalib.F_LRSCalib_Use was not expanded");
        QCOMPARE(lrs->address, quint64(0x1037C6BC));
        QCOMPARE(lrs->size, quint64(4));
        QCOMPARE(lrs->typeName, QStringLiteral("unint32"));

        MemorySymbolService cached;
        QVERIFY2(cached.importFirmware(path, cache.path(), false, &error), qPrintable(error));
        QVERIFY(cached.cacheHits() >= 1);
        QCOMPARE(cached.symbols().size(), service.symbols().size());
        QVERIFY(service.searchSymbols(QString()).isEmpty());
        const auto cacheFiles = QDir(cache.path()).entryList({QStringLiteral("*.sqlite")}, QDir::Files);
        QVERIFY(!cacheFiles.isEmpty());
        QFile brokenCache(QDir(cache.path()).filePath(cacheFiles.first()));
        QVERIFY(brokenCache.open(QIODevice::WriteOnly | QIODevice::Truncate));
        QVERIFY(brokenCache.write("broken-cache") > 0);
        brokenCache.close();
        MemorySymbolService repaired;
        QVERIFY2(repaired.importFirmware(path, cache.path(), false, &error), qPrintable(error));
        QVERIFY(repaired.parseCount() >= 1);

        CommandCatalog catalog;
        MemorySymbolService::ensureMemoryCommands(&catalog);
        const auto *write = catalog.find(QStringLiteral("TCW_043_16"));
        const auto *dump = catalog.find(QStringLiteral("TCW_044_17"));
        QVERIFY(write);
        QVERIFY(dump);
        QCOMPARE(write->packetType, quint8(0x16));
        QCOMPARE(dump->packetType, quint8(0x17));
        QCOMPARE(write->generatorType, QStringLiteral("memory_write"));
        QCOMPARE(dump->generatorType, QStringLiteral("memory_dump"));
        QCOMPARE(write->fields.size(), 3);
        QCOMPARE(dump->fields.size(), 3);
        QCOMPARE(write->fields.at(0).memoryRole, QStringLiteral("write_count"));
        QCOMPARE(write->fields.at(1).memoryRole, QStringLiteral("write_address"));
        QCOMPARE(write->fields.at(2).memoryRole, QStringLiteral("write_data"));
        QCOMPARE(dump->fields.at(0).memoryRole, QStringLiteral("dump_address"));
        QCOMPARE(dump->fields.at(1).memoryRole, QStringLiteral("dump_length"));

        QString aggregateError;
        QVERIFY2(!service.addWriteOperation(atti->id, &aggregateError), qPrintable(aggregateError));
        QVERIFY(!aggregateError.isEmpty());

        QVERIFY(service.addWriteOperation(k0->id));
        QCOMPARE(service.operations().size(), 1);
        QString duplicateError;
        QVERIFY(!service.addWriteOperation(k0->id, &duplicateError));
        QVERIFY(!duplicateError.isEmpty());
        QString operationError;
        QVERIFY2(service.updateWriteValue(0, QStringLiteral("1.5"), &operationError), qPrintable(operationError));
        QVERIFY(service.addDumpOperation(lrs->id));
        const auto writeCommands = service.generateCommandsForType(catalog, MemoryOperationType::Write, &operationError);
        QVERIFY2(!writeCommands.isEmpty(), qPrintable(operationError));
        for (const auto &command : writeCommands) QCOMPARE(command.commandId, QStringLiteral("TCW_043_16"));
        QCOMPARE(writeCommands.first().parameters.value(QStringLiteral("__vtc_memory_cells")).toArray().size(), 2);
        QCOMPARE(writeCommands.first().parameters.value(write->fields.at(0).name).toInt(), 2);
        QVERIFY(writeCommands.first().description.contains(QStringLiteral("1 个逻辑参数")));
        QVERIFY(writeCommands.first().description.contains(QStringLiteral("2 个 4 字节数据单元")));
        const auto dumpCommands = service.generateCommandsForType(catalog, MemoryOperationType::Dump, &operationError);
        QVERIFY2(!dumpCommands.isEmpty(), qPrintable(operationError));
        for (const auto &command : dumpCommands) QCOMPARE(command.commandId, QStringLiteral("TCW_044_17"));
        QCOMPARE(dumpCommands.first().parameters.value(dump->fields.at(0).name).toDouble(), double(lrs->address));
        QCOMPARE(dumpCommands.first().parameters.value(dump->fields.at(1).name).toDouble(), double(lrs->size));

        // Generation must follow memory_role rather than localized names or
        // the original field positions.
        CommandDefinition renamedWrite = *write;
        renamedWrite.fields[0].name = QStringLiteral("数量字段");
        renamedWrite.fields[1].name = QStringLiteral("地址字段");
        renamedWrite.fields[2].name = QStringLiteral("数据字段");
        std::swap(renamedWrite.fields[1], renamedWrite.fields[2]);
        CommandCatalog renamedCatalog = catalog;
        renamedCatalog.upsert(renamedWrite);
        const auto renamedWriteCommands = service.generateCommandsForType(
            renamedCatalog, MemoryOperationType::Write, &operationError);
        QVERIFY2(!renamedWriteCommands.isEmpty(), qPrintable(operationError));
        const auto renamedParameters = renamedWriteCommands.first().parameters;
        QCOMPARE(renamedParameters.value(QStringLiteral("数量字段")).toInt(), 2);
        QVERIFY(renamedParameters.contains(QStringLiteral("__vtc_memory_cells")));
        QCOMPARE(renamedParameters.value(QStringLiteral("__vtc_memory_cells")).toArray().size(), 2);

        const SymbolDescriptor *scalar4 = nullptr;
        for (const auto &symbol : service.symbols()) {
            const QString type = (symbol.typeName + " " + symbol.type).toLower();
            if (symbol.id != k0->id && symbol.fixedAddress && symbol.writable && symbol.size == 4
                && !type.contains("array") && !type.contains("struct") && !type.contains("class") && !type.contains("union")) {
                scalar4 = &symbol;
                break;
            }
        }
        QVERIFY2(scalar4, "a writable 4-byte scalar is required for the logical count regression");
        MemorySymbolService multiple;
        QVERIFY2(multiple.importFirmware(path, cache.path(), false, &error), qPrintable(error));
        QVERIFY(multiple.addWriteOperation(k0->id));
        QVERIFY(multiple.updateWriteValue(0, QStringLiteral("1.5"), &operationError));
        QVERIFY(multiple.addWriteOperation(scalar4->id));
        QVERIFY(multiple.updateWriteValue(1, QStringLiteral("2"), &operationError));
        const auto multipleCommands = multiple.generateCommandsForType(catalog, MemoryOperationType::Write, &operationError);
        QVERIFY2(!multipleCommands.isEmpty(), qPrintable(operationError));
        QCOMPARE(multipleCommands.first().parameters.value(write->fields.at(0).name).toInt(), 3);
        QCOMPARE(multipleCommands.first().parameters.value(QStringLiteral("__vtc_memory_cells")).toArray().size(), 3);

        CommandDefinition alternate = *write;
        alternate.commandId = QStringLiteral("MEM_WRITE_ALTERNATE");
        alternate.name = QStringLiteral("备用内存修改协议");
        CommandCatalog selectedCatalog = catalog;
        selectedCatalog.upsert(alternate);
        const auto selectedCommands = service.generateCommandsForType(
            selectedCatalog, MemoryOperationType::Write, QStringLiteral("MEM_WRITE_ALTERNATE"), &operationError);
        QVERIFY2(!selectedCommands.isEmpty(), qPrintable(operationError));
        for (const auto &command : selectedCommands)
            QCOMPARE(command.commandId, QStringLiteral("MEM_WRITE_ALTERNATE"));

        QJsonObject resolution;
        const auto aliasCommands = service.generateCommandsForType(
            catalog, MemoryOperationType::Write, QStringLiteral("TCKR16"), &operationError, &resolution);
        QVERIFY2(!aliasCommands.isEmpty(), qPrintable(operationError));
        QCOMPARE(aliasCommands.first().commandId, QStringLiteral("TCW_043_16"));
        QCOMPARE(resolution.value(QStringLiteral("requested_selector")).toString(), QStringLiteral("TCKR16"));
        QCOMPARE(resolution.value(QStringLiteral("resolved_command_id")).toString(), QStringLiteral("TCW_043_16"));
        QCOMPARE(resolution.value(QStringLiteral("resolved_name")).toString(), QStringLiteral("TCKR16 内存修改指令"));

        const auto displayNameCommands = service.generateCommandsForType(
            catalog, MemoryOperationType::Write, QStringLiteral("TCKR16 内存修改指令"), &operationError, &resolution);
        QVERIFY2(!displayNameCommands.isEmpty(), qPrintable(operationError));
        QCOMPARE(displayNameCommands.first().commandId, QStringLiteral("TCW_043_16"));

        CommandDefinition nonMemory;
        nonMemory.commandId = QStringLiteral("NORMAL_PROTOCOL");
        nonMemory.name = QStringLiteral("普通协议");
        nonMemory.generatorType = QStringLiteral("normal");
        CommandCatalog errorCatalog = catalog;
        errorCatalog.upsert(nonMemory);
        const auto mismatch = service.generateCommandsForType(
            errorCatalog, MemoryOperationType::Write, QStringLiteral("NORMAL_PROTOCOL"), &operationError, &resolution);
        QVERIFY(mismatch.isEmpty());
        QCOMPARE(resolution.value(QStringLiteral("error_code")).toString(), QStringLiteral("MEMORY_PROTOCOL_TYPE_MISMATCH"));
        QCOMPARE(resolution.value(QStringLiteral("requested_selector")).toString(), QStringLiteral("NORMAL_PROTOCOL"));
        QCOMPARE(resolution.value(QStringLiteral("resolved_command_id")).toString(), QStringLiteral("NORMAL_PROTOCOL"));
        QCOMPARE(resolution.value(QStringLiteral("resolved_name")).toString(), QStringLiteral("普通协议"));
        QCOMPARE(resolution.value(QStringLiteral("expected_generator_type")).toString(), QStringLiteral("memory_write"));
        QCOMPARE(resolution.value(QStringLiteral("actual_generator_type")).toString(), QStringLiteral("normal"));

        const auto missing = service.generateCommandsForType(
            catalog, MemoryOperationType::Write, QStringLiteral("DOES_NOT_EXIST"), &operationError, &resolution);
        QVERIFY(missing.isEmpty());
        QCOMPARE(resolution.value(QStringLiteral("error_code")).toString(), QStringLiteral("PROTOCOL_NOT_FOUND"));
        QCOMPARE(resolution.value(QStringLiteral("requested_selector")).toString(), QStringLiteral("DOES_NOT_EXIST"));
        QCOMPARE(resolution.value(QStringLiteral("resolved_command_id")).toString(), QString());
        QCOMPARE(resolution.value(QStringLiteral("resolved_name")).toString(), QString());
        QCOMPARE(resolution.value(QStringLiteral("expected_generator_type")).toString(), QStringLiteral("memory_write"));
        QCOMPARE(resolution.value(QStringLiteral("actual_generator_type")).toString(), QString());
    }
};

QTEST_GUILESS_MAIN(MemorySymbolsTest)
#include "test_memory_symbols.moc"
