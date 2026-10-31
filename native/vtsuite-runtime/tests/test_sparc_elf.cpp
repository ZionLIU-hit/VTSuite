#include "memory/MemorySymbols.h"
#include "memory/DwarfParser.h"

#include <QFile>
#include <QTemporaryDir>
#include <QtTest>
#include <QtEndian>
#include <dwarf.h>

using namespace vtc;

namespace {
struct Section {
    QByteArray name;
    quint32 type{1};
    quint32 flags{0};
    quint32 address{0};
    QByteArray data;
    quint32 link{0};
    quint32 info{0};
    quint32 alignment{1};
    quint32 entrySize{0};
    quint32 nameOffset{0};
    quint32 fileOffset{0};
};

void append16(QByteArray &bytes, quint16 value) {
    char encoded[2];
    qToBigEndian(value, reinterpret_cast<uchar *>(encoded));
    bytes.append(encoded, 2);
}
void append32(QByteArray &bytes, quint32 value) {
    char encoded[4];
    qToBigEndian(value, reinterpret_cast<uchar *>(encoded));
    bytes.append(encoded, 4);
}
void write16(QByteArray &bytes, int offset, quint16 value) {
    qToBigEndian(value, reinterpret_cast<uchar *>(bytes.data() + offset));
}
void write32(QByteArray &bytes, int offset, quint32 value) {
    qToBigEndian(value, reinterpret_cast<uchar *>(bytes.data() + offset));
}
void alignTo(QByteArray &bytes, int alignment) {
    while (bytes.size() % alignment) bytes.append(char(0));
}

QByteArray minimalSparcElf32BigEndian() {
    QByteArray shstr(1, char(0));
    QList<Section> sections(9);
    sections[0].type = 0;
    const auto addSectionName = [&](const QByteArray &name) {
        const quint32 offset = quint32(shstr.size());
        shstr.append(name);
        shstr.append(char(0));
        return offset;
    };
    sections[1].name = ".shstrtab"; sections[1].type = 3; sections[1].alignment = 1;
    sections[2].name = ".strtab"; sections[2].type = 3; sections[2].alignment = 1;
    sections[3].name = ".symtab"; sections[3].type = 2; sections[3].link = 2;
    sections[3].info = 1; sections[3].alignment = 4; sections[3].entrySize = 16;
    sections[4].name = ".text"; sections[4].type = 1; sections[4].flags = 0x6;
    sections[4].address = 0x1000; sections[4].alignment = 4;
    sections[5].name = ".data"; sections[5].type = 1; sections[5].flags = 0x3;
    sections[5].address = 0x20000000; sections[5].data = QByteArray::fromHex("01020304");
    sections[5].alignment = 4;
    sections[6].name = ".debug_abbrev"; sections[6].type = 1; sections[6].alignment = 1;
    sections[7].name = ".debug_info"; sections[7].type = 1; sections[7].alignment = 1;
    sections[8].name = ".debug_str"; sections[8].type = 1; sections[8].alignment = 1;
    for (int index = 1; index < sections.size(); ++index)
        sections[index].nameOffset = addSectionName(sections[index].name);
    sections[1].data = shstr;

    QByteArray strings(1, char(0));
    const auto addString = [&](const QByteArray &text) {
        const quint32 offset = quint32(strings.size());
        strings.append(text); strings.append(char(0)); return offset;
    };
    const quint32 fileName = addString("fixture.c");
    const quint32 symbolName = addString("counter");
    const quint32 typeName = addString("unsigned int");
    sections[2].data = strings;

    QByteArray symbolTable(16, char(0));
    append32(symbolTable, symbolName);
    append32(symbolTable, 0x20000000);
    append32(symbolTable, 4);
    symbolTable.append(char(0x11)); // STB_GLOBAL | STT_OBJECT
    symbolTable.append(char(0));
    append16(symbolTable, 5); // .data
    sections[3].data = symbolTable;

    // Minimal DWARF v2: a compile unit, one unsigned 32-bit base type,
    // and one global variable whose DW_OP_addr is in target byte order.
    QByteArray abbreviations;
    abbreviations.append(char(1)); abbreviations.append(char(0x11)); abbreviations.append(char(1));
    abbreviations.append(char(0x03)); abbreviations.append(char(0x0e)); // name / strp
    abbreviations.append(char(0x13)); abbreviations.append(char(0x05)); // language / data2
    abbreviations.append(char(0)); abbreviations.append(char(0));
    abbreviations.append(char(2)); abbreviations.append(char(0x24)); abbreviations.append(char(0));
    abbreviations.append(char(0x03)); abbreviations.append(char(0x0e)); // name / strp
    abbreviations.append(char(0x0b)); abbreviations.append(char(0x0b)); // byte_size / data1
    abbreviations.append(char(0x3e)); abbreviations.append(char(0x0b)); // encoding / data1
    abbreviations.append(char(0)); abbreviations.append(char(0));
    abbreviations.append(char(3)); abbreviations.append(char(0x34)); abbreviations.append(char(0));
    abbreviations.append(char(0x03)); abbreviations.append(char(0x0e)); // name / strp
    abbreviations.append(char(0x49)); abbreviations.append(char(0x13)); // type / ref4
    abbreviations.append(char(0x3f)); abbreviations.append(char(0x0b)); // external / data1
    abbreviations.append(char(0x02)); abbreviations.append(char(0x0a)); // location / block1
    abbreviations.append(char(0)); abbreviations.append(char(0));
    abbreviations.append(char(0)); // end of abbreviation table
    sections[6].data = abbreviations;
    sections[8].data = strings;
    QByteArray info(11, char(0)); // length, v2, abbrev offset, address size
    write16(info, 4, 2); write32(info, 6, 0); info[10] = char(4);
    info.append(char(1)); append32(info, fileName); append16(info, 1); // DW_LANG_C89
    const quint32 baseTypeOffset = quint32(info.size());
    info.append(char(2)); append32(info, typeName); info.append(char(4)); info.append(char(7)); // unsigned
    // DIE attributes are positional from the abbreviation; only child lists,
    // not attribute lists, have a zero terminator in .debug_info.
    info.append(char(3)); append32(info, symbolName); append32(info, baseTypeOffset);
    info.append(char(1)); // external
    info.append(char(5)); info.append(char(0x03)); append32(info, 0x20000000); // DW_OP_addr
    info.append(char(0)); // end of compile-unit children
    write32(info, 0, quint32(info.size() - 4));
    sections[7].data = info;

    QByteArray elf(52, char(0));
    elf[0] = char(0x7f); elf[1] = 'E'; elf[2] = 'L'; elf[3] = 'F';
    elf[4] = char(1); elf[5] = char(2); elf[6] = char(1); // ELF32, MSB, current
    write16(elf, 16, 2); write16(elf, 18, 2); write32(elf, 20, 1);
    write32(elf, 24, 0x1000); write32(elf, 28, 0);
    // Store sections first, then the section header table.
    for (int index = 1; index < sections.size(); ++index) {
        alignTo(elf, int(sections[index].alignment));
        sections[index].fileOffset = quint32(elf.size());
        elf.append(sections[index].data);
    }
    alignTo(elf, 4);
    const quint32 sectionHeaderOffset = quint32(elf.size());
    const quint16 sectionHeaderSize = 40;
    for (int index = 0; index < sections.size(); ++index) {
        const auto &section = sections[index];
        const int base = elf.size();
        elf.append(QByteArray(sectionHeaderSize, char(0)));
        write32(elf, base, section.nameOffset);
        write32(elf, base + 4, section.type);
        write32(elf, base + 8, section.flags);
        write32(elf, base + 12, section.address);
        write32(elf, base + 16, section.fileOffset);
        write32(elf, base + 20, quint32(section.data.size()));
        write32(elf, base + 24, section.link);
        write32(elf, base + 28, section.info);
        write32(elf, base + 32, section.alignment);
        write32(elf, base + 36, section.entrySize);
    }
    write32(elf, 32, sectionHeaderOffset);
    write16(elf, 40, 52); write16(elf, 42, 0); write16(elf, 44, 0);
    write16(elf, 46, sectionHeaderSize); write16(elf, 48, quint16(sections.size()));
    write16(elf, 50, 1);
    return elf;
}
}

class SparcElfTest final : public QObject {
    Q_OBJECT
private slots:
    void elf32BigEndianSparcDwarfAddressAndScalarEncoding_data() {
        QTest::addColumn<int>("machine");
        QTest::newRow("EM_SPARC_2") << 2;
        QTest::newRow("EM_SPARC32PLUS_18") << 18;
    }
    void elf32BigEndianSparcDwarfAddressAndScalarEncoding() {
        QFETCH(int, machine);
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString path = directory.filePath(QStringLiteral("synthetic-sparc-be.out"));
        QFile file(path);
        QVERIFY(file.open(QIODevice::WriteOnly));
        QByteArray bytes = minimalSparcElf32BigEndian();
        write16(bytes, 18, quint16(machine));
        QCOMPARE(file.write(bytes), qint64(bytes.size()));
        file.close();
        vtc::memory_internal::DwarfImage dwarf;
        QString error;
        QVERIFY2(dwarf.parse(path, &error), qPrintable(error));
        const auto variable = std::find_if(dwarf.nodes.cbegin(), dwarf.nodes.cend(),
            [](const auto &node) { return node.tag == DW_TAG_variable; });
        QStringList dieSummary;
        for (const auto &node : dwarf.nodes) {
            const QStringList attributes = [&] { QStringList values; for (auto it = node.attributes.cbegin(); it != node.attributes.cend(); ++it) values.append(QStringLiteral("0x%1:%2").arg(it.key(), 0, 16).arg(it.value().kind)); return values; }();
            dieSummary.append(QStringLiteral("tag=0x%1 parent=%2 unit=%3 attrs=%4")
                .arg(node.tag, 0, 16).arg(node.parent).arg(node.unitIndex).arg(attributes.join(QLatin1Char(','))));
        }
        QVERIFY2(variable != dwarf.nodes.cend(), qPrintable(QStringLiteral("DWARF nodes: ") + dieSummary.join(QStringLiteral("; "))));
        QVERIFY(dwarf.has(*variable, DW_AT_location));
        QCOMPARE(dwarf.nodes.at(dwarf.refNode(*variable, DW_AT_type)).tag, quint64(DW_TAG_base_type));
        MemorySymbolService service;
        QVERIFY2(service.importFirmware(path, directory.filePath(QStringLiteral("symbol-cache")), false, &error), qPrintable(error));
        QCOMPARE(service.firmware().architecture, machine == 2 ? QStringLiteral("SPARC") : QStringLiteral("SPARC32PLUS"));
        QCOMPARE(service.firmware().endianness, QStringLiteral("big"));
        const auto symbols = service.searchSymbols(QStringLiteral("counter"));
        const auto found = std::find_if(symbols.cbegin(), symbols.cend(),
            [](const auto &symbol) { return symbol.qualifiedName == QStringLiteral("counter"); });
        QVERIFY(found != symbols.cend());
        QCOMPARE(found->address, quint64(0x20000000));
        QCOMPARE(found->size, quint64(4));
        QVERIFY(found->writable);
        QVERIFY2(service.addWriteOperation(found->id, &error), qPrintable(error));
        QVERIFY2(service.updateWriteValue(0, QStringLiteral("0x12345678"), &error), qPrintable(error));
        QCOMPARE(service.operations().first().encodedData, QByteArray::fromHex("12345678"));
        // Optional controlled fixture export for the real Desktop acceptance.
        // This is test data, never a Runtime dependency or a real BM3883 sample.
        const auto exportPath = qEnvironmentVariable("VTSUITE_TEST_SPARC_EXPORT");
        if (!exportPath.isEmpty() && machine == 2) {
            QVERIFY(!QFileInfo::exists(exportPath));
            QFile output(exportPath); QVERIFY(output.open(QIODevice::WriteOnly));
            QCOMPARE(output.write(bytes), qint64(bytes.size()));
        }
    }
};

QTEST_GUILESS_MAIN(SparcElfTest)
#include "test_sparc_elf.moc"
