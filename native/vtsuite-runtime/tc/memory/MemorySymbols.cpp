#include "core/SearchMatcher.h"
#include "memory/MemorySymbols.h"
#include "memory/DwarfParser.h"
#include "core/OperationControl.h"

#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QSqlDatabase>
#include <QSqlError>
#include <QSqlQuery>
#include <QSqlRecord>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QThread>
#include <QVariant>
#include <QUuid>
#include <QtEndian>
#include <dwarf.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <functional>
#include <limits>

namespace vtc {
namespace {

using memory_internal::DwarfAttr;
using memory_internal::DwarfImage;
using memory_internal::DwarfNode;

constexpr quint64 AName = DW_AT_name;
constexpr quint64 ALocation = DW_AT_location;
constexpr quint64 AType = DW_AT_type;
constexpr quint64 AByteSize = DW_AT_byte_size;
constexpr quint64 ADataMemberLocation = DW_AT_data_member_location;
constexpr quint64 AExternal = DW_AT_external;
constexpr quint64 ADeclaration = DW_AT_declaration;
constexpr quint64 AEncoding = DW_AT_encoding;
constexpr quint64 AUpperBound = DW_AT_upper_bound;
constexpr quint64 ACount = DW_AT_count;
constexpr quint64 ALowerBound = DW_AT_lower_bound;
constexpr quint64 AProducer = DW_AT_producer;
constexpr quint64 AByteStride = DW_AT_byte_stride;
constexpr quint64 ABitStride = DW_AT_bit_stride;
constexpr quint64 AOrdering = DW_AT_ordering;

constexpr quint64 TArray = DW_TAG_array_type;
constexpr quint64 TClass = DW_TAG_class_type;
constexpr quint64 TEnumeration = DW_TAG_enumeration_type;
constexpr quint64 TSubprogram = DW_TAG_subprogram;
constexpr quint64 TStructure = DW_TAG_structure_type;
constexpr quint64 TUnion = DW_TAG_union_type;
constexpr quint64 TMember = DW_TAG_member;
constexpr quint64 TTypedef = DW_TAG_typedef;
constexpr quint64 TBase = DW_TAG_base_type;
constexpr quint64 TConst = DW_TAG_const_type;
constexpr quint64 TVolatile = DW_TAG_volatile_type;
constexpr quint64 TRestrict = DW_TAG_restrict_type;
constexpr quint64 TAtomic = DW_TAG_atomic_type;
constexpr quint64 TPointer = DW_TAG_pointer_type;
constexpr quint64 TSubrange = DW_TAG_subrange_type;
constexpr quint64 TVariable = DW_TAG_variable;
constexpr quint64 TLexicalBlock = DW_TAG_lexical_block;
constexpr quint8 OpAddr = DW_OP_addr;
constexpr quint8 OpPlusUconst = DW_OP_plus_uconst;
// Increment this whenever the DWARF/ELF extraction rules change.  The parser
// version is checked inside current.sqlite, alongside the firmware digest.
constexpr auto ParserVersion = "dwarf-symbols-v6-aggregate-elements-2.3.3";

quint16 u16(const QByteArray &bytes, qsizetype offset, bool bigEndian = false) {
    if (offset < 0 || offset + 2 > bytes.size()) return 0;
    const auto *raw = reinterpret_cast<const uchar *>(bytes.constData() + offset);
    return bigEndian ? qFromBigEndian<quint16>(raw) : qFromLittleEndian<quint16>(raw);
}

quint32 u32(const QByteArray &bytes, qsizetype offset, bool bigEndian = false) {
    if (offset < 0 || offset + 4 > bytes.size()) return 0;
    const auto *raw = reinterpret_cast<const uchar *>(bytes.constData() + offset);
    return bigEndian ? qFromBigEndian<quint32>(raw) : qFromLittleEndian<quint32>(raw);
}

quint64 u64(const QByteArray &bytes, qsizetype offset, bool bigEndian = false) {
    if (offset < 0 || offset + 8 > bytes.size()) return 0;
    const auto *raw = reinterpret_cast<const uchar *>(bytes.constData() + offset);
    return bigEndian ? qFromBigEndian<quint64>(raw) : qFromLittleEndian<quint64>(raw);
}

struct ElfSection {
    QString name;
    quint32 type{0};
    quint32 flags{0};
    quint32 address{0};
    quint32 offset{0};
    quint32 size{0};
    quint32 link{0};
    quint32 info{0};
    quint32 entrySize{0};
};

struct ElfSymbol {
    QString name;
    quint32 address{0};
    quint32 size{0};
    quint16 section{0};
    quint8 type{0};
    quint8 binding{0};
};

struct ElfImage {
    QByteArray data;
    QList<ElfSection> sections;
    QHash<QString, QList<ElfSymbol>> symbols;
    QString architecture;
    QString endianness;
    bool bigEndian{false};
    quint8 addressSize{4};

    const ElfSection *section(const QString &name) const {
        for (const auto &item : sections) if (item.name == name) return &item;
        return nullptr;
    }

    bool isWritableAddress(quint64 address, quint16 sectionIndex = 0) const {
        // ELF SHF_WRITE is bit 0. Prefer the symbol-table section index when
        // available, then fall back to the DWARF location address. The latter
        // is essential for DWARF-only variables, whose section index is not
        // carried by the DIE and were previously marked read-only incorrectly.
        if (sectionIndex > 0 && sectionIndex < sections.size())
            return (sections.at(sectionIndex).flags & 0x1u) != 0;
        for (const auto &item : sections) {
            if (!(item.flags & 0x1u) || !item.size) continue;
            const quint64 begin = item.address;
            const quint64 end = begin + item.size;
            if (address >= begin && address < end) return true;
        }
        return false;
    }
};

bool loadElf(const QString &path, ElfImage *image, QString *error) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) { if (error) *error = file.errorString(); return false; }
    image->data = file.readAll();
    if (image->data.size() < 52 || image->data.left(4) != QByteArray("\x7f" "ELF", 4)) {
        if (error) *error = "不是有效 ELF 文件";
        return false;
    }
    if (quint8(image->data.at(4)) != 1) {
        if (error) *error = "仅支持 ELF32 文件";
        return false;
    }
    const quint8 encoding = quint8(image->data.at(5));
    if (encoding != 1 && encoding != 2) {
        if (error) *error = "ELF 字节序标记无效";
        return false;
    }
    image->bigEndian = encoding == 2;
    image->addressSize = 4;
    image->endianness = image->bigEndian ? QStringLiteral("big") : QStringLiteral("little");
    const quint16 machine = u16(image->data, 18, image->bigEndian);
    if (machine == 40) image->architecture = QStringLiteral("ARM");
    else if (machine == 2) image->architecture = QStringLiteral("SPARC");
    else if (machine == 18) image->architecture = QStringLiteral("SPARC32PLUS");
    else image->architecture = QStringLiteral("ELF machine %1").arg(machine);

    const quint32 programOffset = u32(image->data, 28, image->bigEndian);
    const quint32 sectionOffset = u32(image->data, 32, image->bigEndian);
    const quint16 programEntrySize = u16(image->data, 42, image->bigEndian);
    const quint16 programCount = u16(image->data, 44, image->bigEndian);
    const quint16 sectionEntrySize = u16(image->data, 46, image->bigEndian);
    const quint16 sectionCount = u16(image->data, 48, image->bigEndian);
    const quint16 stringIndex = u16(image->data, 50, image->bigEndian);
    const auto tableFits = [&](quint32 offset, quint16 entrySize, quint16 count,
                               quint16 minimumEntrySize) {
        if (!count) return true;
        if (!offset || entrySize < minimumEntrySize) return false;
        const quint64 end = quint64(offset) + quint64(entrySize) * count;
        return end <= quint64(image->data.size());
    };
    if (!tableFits(programOffset, programEntrySize, programCount, 32)) {
        if (error) *error = "ELF program header 越界或格式无效";
        return false;
    }
    if (!sectionCount || !tableFits(sectionOffset, sectionEntrySize, sectionCount, 40)) {
        if (error) *error = "ELF section header 无效";
        return false;
    }
    auto readSection = [&](int index) {
        const qsizetype base = sectionOffset + qsizetype(index) * sectionEntrySize; ElfSection section;
        section.type = u32(image->data, base + 4, image->bigEndian);
        section.flags = u32(image->data, base + 8, image->bigEndian);
        section.address = u32(image->data, base + 12, image->bigEndian);
        section.offset = u32(image->data, base + 16, image->bigEndian);
        section.size = u32(image->data, base + 20, image->bigEndian);
        section.link = u32(image->data, base + 24, image->bigEndian);
        section.info = u32(image->data, base + 28, image->bigEndian);
        section.entrySize = u32(image->data, base + 36, image->bigEndian);
        return section;
    };
    QList<ElfSection> raw;
    for (int i = 0; i < sectionCount; ++i) raw.append(readSection(i));
    for (int i = 1; i < raw.size(); ++i) {
        const auto &section = raw.at(i);
        if (section.type == 8) continue; // SHT_NOBITS occupies memory, not file bytes.
        const quint64 end = quint64(section.offset) + section.size;
        if (end > quint64(image->data.size())) {
            if (error) *error = QStringLiteral("ELF section %1 的文件范围越界").arg(i);
            return false;
        }
    }
    if (stringIndex >= raw.size()) {
        if (error) *error = "ELF section string table 无效";
        return false;
    }
    const ElfSection names = raw.at(stringIndex);
    if (names.type != 3) {
        if (error) *error = "ELF section name table 类型无效";
        return false;
    }
    const QByteArray nameBytes = image->data.mid(names.offset, names.size);
    for (int i = 0; i < raw.size(); ++i) {
        ElfSection section = raw.at(i);
        const quint32 nameOffset = u32(image->data,
            sectionOffset + qsizetype(i) * sectionEntrySize, image->bigEndian);
        if (nameOffset >= quint32(nameBytes.size())) {
            if (nameOffset != 0) {
                if (error) *error = QStringLiteral("ELF section %1 名称偏移无效").arg(i);
                return false;
            }
        } else {
            const char *name = nameBytes.constData() + nameOffset;
            const qsizetype remaining = nameBytes.size() - nameOffset;
            const qsizetype length = qstrnlen(name, size_t(remaining));
            if (length == remaining) {
                if (error) *error = QStringLiteral("ELF section %1 名称未终止").arg(i);
                return false;
            }
            section.name = QString::fromUtf8(name, int(length));
        }
        image->sections.append(section);
    }
    for (int index = 1; index < image->sections.size(); ++index) {
        const ElfSection &symbolTable = image->sections.at(index);
        if (symbolTable.type != 2 && symbolTable.type != 11) continue; // SYMTAB / DYNSYM
        if (symbolTable.entrySize < 16 || symbolTable.size % symbolTable.entrySize != 0
            || symbolTable.link >= quint32(image->sections.size())) {
            if (error) *error = QStringLiteral("ELF 符号表 %1 格式或关联字符串表无效").arg(index);
            return false;
        }
        const ElfSection &strtab = image->sections.at(int(symbolTable.link));
        if (strtab.type != 3) {
            if (error) *error = QStringLiteral("ELF 符号表 %1 的 sh_link 不是字符串表").arg(index);
            return false;
        }
        const QByteArray strings = image->data.mid(strtab.offset, strtab.size);
        for (quint32 relative = 0; relative < symbolTable.size;
             relative += symbolTable.entrySize) {
            const qsizetype offset = qsizetype(symbolTable.offset) + relative;
            const quint32 nameOffset = u32(image->data, offset, image->bigEndian);
            const quint32 address = u32(image->data, offset + 4, image->bigEndian);
            const quint32 size = u32(image->data, offset + 8, image->bigEndian);
            const quint8 info = quint8(image->data.at(offset + 12));
            const quint16 section = u16(image->data, offset + 14, image->bigEndian);
            if (section == 0 || section == 0xfff1 || section == 0xfff2) continue;
            if (section >= image->sections.size()) {
                if (error) *error = QStringLiteral("ELF 符号表 %1 包含无效 section index").arg(index);
                return false;
            }
            if (!nameOffset) continue;
            if (nameOffset >= quint32(strings.size())) {
                if (error) *error = QStringLiteral("ELF 符号表 %1 包含无效名称偏移").arg(index);
                return false;
            }
            const char *nameData = strings.constData() + nameOffset;
            const qsizetype remaining = strings.size() - nameOffset;
            const qsizetype length = qstrnlen(nameData, size_t(remaining));
            if (length == remaining) {
                if (error) *error = QStringLiteral("ELF 符号表 %1 包含未终止名称").arg(index);
                return false;
            }
            const QString name = QString::fromUtf8(nameData, int(length));
            if (name.isEmpty()) continue;
            image->symbols[name].append({name, address, size, section,
                                         quint8(info & 0xf), quint8(info >> 4)});
        }
    }
    return true;
}

using TypeInfo = memory_internal::DwarfTypeInfo;

bool checkedMultiply(quint64 left, quint64 right, quint64 *result) {
    if (!result || (right && left > std::numeric_limits<quint64>::max() / right))
        return false;
    *result = left * right;
    return true;
}

bool checkedAdd(quint64 left, quint64 right, quint64 *result) {
    if (!result || left > std::numeric_limits<quint64>::max() - right)
        return false;
    *result = left + right;
    return true;
}

quint64 strideMagnitude(qint64 stride) {
    return stride >= 0 ? quint64(stride) : quint64(-(stride + 1)) + 1;
}

bool checkedElementProduct(const QList<ArrayDimension> &dimensions,
                           quint64 *product) {
    if (!product) return false;
    *product = 1;
    for (const auto &dimension : dimensions) {
        if (!dimension.elementCount
            || !checkedMultiply(*product, dimension.elementCount, product))
            return false;
    }
    return !dimensions.isEmpty();
}

bool arrayExtent(const QList<ArrayDimension> &dimensions, quint64 scalarSize,
                 quint64 *extent) {
    if (!extent || dimensions.isEmpty() || !scalarSize) return false;
    quint64 lastByte = 0;
    for (const auto &dimension : dimensions) {
        if (!dimension.elementCount || !dimension.byteStride) return false;
        quint64 dimensionEnd = 0;
        if (!checkedMultiply(dimension.elementCount - 1,
                             strideMagnitude(dimension.byteStride),
                             &dimensionEnd)
            || !checkedAdd(lastByte, dimensionEnd, &lastByte))
            return false;
    }
    return checkedAdd(lastByte, scalarSize, extent);
}

QString typeDisplay(const TypeInfo &info) {
    if (!info.name.isEmpty()) return info.name; if (info.kind == "base") return "base"; if (info.kind == "enum") return "enum"; if (info.kind == "struct") return "struct"; return info.kind;
}

int boundedInt(quint64 value) {
    return value > quint64(std::numeric_limits<int>::max())
        ? 0 : int(value);
}

void applyArrayMetadata(SymbolDescriptor *symbol, const TypeInfo &type) {
    if (!symbol || type.dimensions.isEmpty()) return;
    symbol->arrayDimensions = type.dimensions;
    symbol->arrayElementCount = type.arrayElementCount;
    symbol->arrayLength = boundedInt(type.dimensions.first().elementCount);
    symbol->arrayElementSize = boundedInt(type.arrayElementSize);
}

// A bounded rank and per-root budget also cover nested arrays of records,
// where a per-array element limit alone permits exponential expansion.
struct ExpansionBudget {
    int remaining = 512 * 1024;
    int rootRemaining = 0;
    bool take() {
        if (rootRemaining <= 0 || remaining <= 0) return false;
        if ((remaining & 255) == 0) checkOperation();
        --remaining;
        --rootRemaining;
        return true;
    }
};

bool expandableArray(const TypeInfo &type) {
    if (type.dimensions.isEmpty() || type.dimensions.size() > 64 || !type.arrayElementCount
        || type.arrayElementCount > 4096 || !type.scalarSize)
        return false;
    for (const auto &dimension : type.dimensions) {
        if (!dimension.elementCount || !dimension.byteStride
            || dimension.elementCount > 4096
            || dimension.lowerBound > std::numeric_limits<qint64>::max() - qint64(dimension.elementCount - 1))
            return false;
    }
    return true;
}

void expandArraySymbols(const TypeInfo &type, const SymbolDescriptor &parent,
                        QList<SymbolDescriptor> *symbols, QSet<QString> *seen,
                        ExpansionBudget &budget,
                        const std::function<void(const SymbolDescriptor &)> &expandRecord) {
    quint64 extent = 0;
    if (parent.arrayIndices.size() + type.dimensions.size() > 64
        || !expandableArray(type) || !arrayExtent(type.dimensions, type.scalarSize, &extent)
        || extent > parent.size) return;
    const ArrayDimension dimension = type.dimensions.first();
    const QList<ArrayDimension> tail = type.dimensions.mid(1);
    quint64 tailElementCount = 0;
    if (!tail.isEmpty() && !checkedElementProduct(tail, &tailElementCount))
        return;
    quint64 tailSize = type.scalarSize;
    if (!tail.isEmpty() && !arrayExtent(tail, type.scalarSize, &tailSize))
        return;
    const quint64 childElementSize = tail.isEmpty()
        ? type.scalarSize : strideMagnitude(tail.first().byteStride);

    for (quint64 offsetIndex = 0; offsetIndex < dimension.elementCount;
         ++offsetIndex) {
        if (!budget.take()) return;
        quint64 addressOffset = 0;
        quint64 address = 0;
        if (!checkedMultiply(offsetIndex, strideMagnitude(dimension.byteStride),
                             &addressOffset))
            return;
        if (dimension.byteStride >= 0) {
            if (!checkedAdd(parent.address, addressOffset, &address)) return;
        } else {
            if (parent.address < addressOffset) return;
            address = parent.address - addressOffset;
        }
        const qint64 actualIndex = dimension.lowerBound + qint64(offsetIndex);

        SymbolDescriptor element = parent;
        element.name = QStringLiteral("%1[%2]").arg(parent.name).arg(actualIndex);
        element.qualifiedName = QStringLiteral("%1[%2]")
            .arg(parent.qualifiedName).arg(actualIndex);
        element.address = address;
        if (dimension.byteStride >= 0
            && parent.memberOffset <= std::numeric_limits<quint64>::max() - addressOffset)
            element.memberOffset = parent.memberOffset + addressOffset;
        else if (dimension.byteStride < 0 && parent.memberOffset >= addressOffset)
            element.memberOffset = parent.memberOffset - addressOffset;
        element.size = tail.isEmpty() ? type.scalarSize : tailSize;
        element.type = tail.isEmpty() ? type.scalarKind : QStringLiteral("array");
        element.typeName = tail.isEmpty()
            ? (type.scalarName.isEmpty() ? type.scalarKind : type.scalarName) : type.name;
        element.parentSymbol = parent.qualifiedName;
        element.arrayDimensions = tail;
        element.arrayElementCount = tailElementCount;
        element.arrayIndices = parent.arrayIndices;
        element.arrayIndices.append(actualIndex);
        element.arrayLength = tail.isEmpty()
            ? parent.arrayLength : boundedInt(tail.first().elementCount);
        element.arrayElementSize = boundedInt(childElementSize);
        element.id = symbols->size() + 1;

        if (seen->contains(element.qualifiedName)) continue;
        symbols->append(element);
        seen->insert(element.qualifiedName);

        if (!tail.isEmpty()) {
            TypeInfo nested = type;
            nested.dimensions = tail;
            nested.arrayElementCount = tailElementCount;
            nested.arrayElementSize = strideMagnitude(tail.first().byteStride);
            nested.size = tailSize;
            expandArraySymbols(nested, element, symbols, seen, budget, expandRecord);
        } else if (type.scalarKind == QStringLiteral("struct")) {
            expandRecord(element);
        }
    }
}

bool locationAddress(const DwarfAttr &attribute, quint8 addressSize,
                     bool bigEndian, quint64 *address) {
    if (!address || attribute.kind != DwarfAttr::Bytes || addressSize == 0
        || attribute.bytes.size() != 1 + addressSize
        || quint8(attribute.bytes.at(0)) != OpAddr)
        return false;
    if (addressSize == 8) *address = u64(attribute.bytes, 1, bigEndian);
    else if (addressSize == 4) *address = u32(attribute.bytes, 1, bigEndian);
    else if (addressSize == 2) *address = u16(attribute.bytes, 1, bigEndian);
    else return false;
    return true;
}

bool memberOffset(const DwarfAttr &attribute, quint64 *offset) {
    if (attribute.kind == DwarfAttr::Unsigned) {
        *offset = attribute.number;
        return true;
    }
    if (attribute.kind == DwarfAttr::Signed && attribute.signedNumber >= 0) {
        *offset = quint64(attribute.signedNumber);
        return true;
    }
    // Accept only a complete DW_OP_plus_uconst expression. An unrecognized
    // expression, truncated ULEB or trailing opcode must not alias offset zero.
    const auto &bytes = attribute.bytes;
    if (attribute.kind != DwarfAttr::Bytes || bytes.isEmpty()
        || quint8(bytes.front()) != OpPlusUconst) return false;
    quint64 value = 0;
    for (int i = 1, shift = 0; i < bytes.size() && shift < 64; ++i, shift += 7) {
        const quint8 byte = quint8(bytes.at(i));
        if (shift == 63 && byte > 1) return false;
        value |= quint64(byte & 0x7f) << shift;
        if (!(byte & 0x80)) {
            *offset = value;
            return i + 1 == bytes.size();
        }
    }
    return false;
}

QString normalizedType(const SymbolDescriptor &symbol) {
    return (symbol.typeName + " " + symbol.type).toLower().replace("const ", "").trimmed();
}

QByteArray encodeScalar(const SymbolDescriptor &symbol, const QString &value, const QString &endianness, QString *error) {
    if (error) error->clear();
    const QString type = normalizedType(symbol); const int size = int(symbol.size);
    if (!QList<int>{1, 2, 4, 8}.contains(size)) { if (error) *error = "当前仅支持 1/2/4/8 字节标量编码"; return {}; }
    bool ok = false; QByteArray bytes(size, '\0');
    const bool bigEndian = endianness.compare("big", Qt::CaseInsensitive) == 0;
    const auto storeBits = [&](quint64 bits) {
        for (int index = 0; index < size; ++index) {
            const int byteIndex = bigEndian ? size - 1 - index : index;
            bytes[byteIndex] = char((bits >> (index * 8)) & 0xff);
        }
    };
    const bool floating = type.contains("float") || type.contains("double");
    if (floating) {
        const double number = value.toDouble(&ok); if (!ok) { if (error) *error = "浮点值无效"; return {}; }
        if (size == 4) {
            if (!std::isfinite(number) || number > std::numeric_limits<float>::max()
                || number < -std::numeric_limits<float>::max()) {
                if (error) *error = "浮点值超出 float32 范围";
                return {};
            }
            static_assert(std::numeric_limits<float>::is_iec559);
            const float f = float(number);
            storeBits(std::bit_cast<quint32>(f));
        } else if (size == 8) {
            if (!std::isfinite(number)) {
                if (error) *error = "浮点值必须是有限数";
                return {};
            }
            static_assert(std::numeric_limits<double>::is_iec559);
            storeBits(std::bit_cast<quint64>(number));
        } else { if (error) *error = "浮点长度不支持"; return {}; }
    } else {
        const bool signedType = type.contains(QStringLiteral("signed"))
            || type.contains(QStringLiteral("sint"))
            || (type.contains(QStringLiteral("int"))
                && !type.contains(QStringLiteral("uint"))
                && !type.contains(QStringLiteral("unsigned")));
        const QString trimmed = value.trimmed();
        const bool negativeHex = trimmed.startsWith(QStringLiteral("-0x"), Qt::CaseInsensitive);
        if (signedType) {
            QString digits = trimmed;
            int base = 10;
            if (negativeHex) {
                digits = QLatin1Char('-') + trimmed.mid(3);
                base = 16;
            } else if (trimmed.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) {
                digits = trimmed.mid(2);
                base = 16;
            }
            const qint64 number = digits.toLongLong(&ok, base);
            if (!ok) { if (error) *error = "整数值无效"; return {}; }
            const int bits = size * 8;
            const qint64 minimum = bits == 64
                ? std::numeric_limits<qint64>::min()
                : -(qint64(1) << (bits - 1));
            const qint64 maximum = bits == 64
                ? std::numeric_limits<qint64>::max()
                : (qint64(1) << (bits - 1)) - 1;
            if (number < minimum || number > maximum) {
                if (error) *error = QStringLiteral("有符号整数超出 int%1 范围").arg(bits);
                return {};
            }
            storeBits(quint64(number));
        } else {
            QString digits = trimmed;
            int base = 10;
            if (digits.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) {
                digits = digits.mid(2);
                base = 16;
            }
            const quint64 number = digits.toULongLong(&ok, base);
            if (!ok) { if (error) *error = "整数值无效"; return {}; }
            if (size < 8 && number >= (quint64(1) << (size * 8))) {
                if (error) *error = QStringLiteral("无符号整数超出 uint%1 范围").arg(size * 8);
                return {};
            }
            storeBits(number);
        }
    }
    return bytes;
}

QString cacheConnectionName() { return QString("vtc_symbol_%1").arg(reinterpret_cast<quintptr>(QThread::currentThreadId())); }

bool saveCache(const QString &path, const FirmwareIdentity &firmware, const QList<SymbolDescriptor> &symbols, QString *error) {
    const QString connection = cacheConnectionName();
    bool ok = false;
    {
        auto db = QSqlDatabase::addDatabase("QSQLITE", connection);
        db.setDatabaseName(path);
        if (!db.open()) {
            if (error) *error = QStringLiteral("无法打开符号缓存数据库（%1）：%2")
                .arg(path, db.lastError().text());
        } else {
            QSqlQuery query(db);
            // This database is written to a private staging file and then
            // atomically replaced. A single-file rollback journal keeps the
            // staged cache self-contained for promotion.
            ok = query.exec("PRAGMA journal_mode=DELETE")
                && query.exec("CREATE TABLE IF NOT EXISTS firmware (id INTEGER PRIMARY KEY, sha256 TEXT UNIQUE, payload TEXT)")
                && query.exec("CREATE TABLE IF NOT EXISTS symbols (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
                && db.transaction();
            if (ok) ok = query.exec("DELETE FROM firmware") && query.exec("DELETE FROM symbols");
            if (ok) {
                query.prepare("INSERT INTO firmware(id,sha256,payload) VALUES(1,?,?)");
                query.addBindValue(firmware.sha256);
                auto identity = firmware.toJson();
                identity.insert("cache_parser", QString::fromLatin1(ParserVersion));
                query.addBindValue(QString::fromUtf8(QJsonDocument(identity).toJson(QJsonDocument::Compact)));
                ok = query.exec();
            }
            if (ok) {
                query.prepare("INSERT INTO symbols(id,payload) VALUES(?,?)");
                for (const auto &symbol : symbols) {
                    query.bindValue(0, symbol.id);
                    query.bindValue(1, QString::fromUtf8(QJsonDocument(symbol.toJson()).toJson(QJsonDocument::Compact)));
                    if (!query.exec()) { ok = false; break; }
                }
            }
            if (ok) ok = db.commit();
            else db.rollback();
            if (!ok && error) {
                const QString detail = query.lastError().text().isEmpty()
                    ? db.lastError().text() : query.lastError().text();
                *error = QStringLiteral("写入符号缓存数据库失败（%1）：%2")
                    .arg(path, detail);
            }
            db.close();
        }
    }
    QSqlDatabase::removeDatabase(connection);
    return ok;
}

// Retire only previous VTSuite cache databases in this model. The file
// name alone is insufficient to identify user data or damaged databases.
void retireLegacyCaches(const QDir &directory) {
    static const QRegularExpression legacy(QStringLiteral(
        "^(?:source-[0-9a-f]{64}|[0-9a-f]{64}-dwarf-symbols-v[0-9][a-zA-Z0-9.-]*)[.]sqlite$"));
    for (const auto &entry : directory.entryInfoList({"*.sqlite"}, QDir::Files | QDir::NoSymLinks)) {
        if (!legacy.match(entry.fileName()).hasMatch()) continue;
        // The previous digest-based names can exceed SQLite's Windows
        // path limit. Check the two exact table definitions on page one
        // without opening a connection or loading the symbol payloads.
        QFile file(entry.absoluteFilePath());
        if (!file.open(QIODevice::ReadOnly)) continue;
        const auto header = file.read(65536);
        file.close();
        if (header.startsWith("SQLite format 3")
            && header.contains("CREATE TABLE firmware (id INTEGER PRIMARY KEY, sha256 TEXT UNIQUE, payload TEXT)")
            && header.contains("CREATE TABLE symbols (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)"))
            file.remove();
    }
}

void removeCacheStageFiles(const QString &path) {
    QFile::remove(path);
    QFile::remove(path + QStringLiteral("-journal"));
    QFile::remove(path + QStringLiteral("-wal"));
    QFile::remove(path + QStringLiteral("-shm"));
}

bool promoteCache(const QString &stagedPath, const QString &cachePath,
                  QString *error) {
    QFile staged(stagedPath);
    if (!staged.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("无法读取待提交的符号缓存（%1）：%2")
            .arg(stagedPath, staged.errorString());
        return false;
    }

    QSaveFile committed(cachePath);
    committed.setDirectWriteFallback(false);
    if (!committed.open(QIODevice::WriteOnly)) {
        if (error) *error = QStringLiteral("无法准备符号缓存原子替换（%1）：%2")
            .arg(cachePath, committed.errorString());
        return false;
    }

    while (!staged.atEnd()) {
        const QByteArray bytes = staged.read(1024 * 1024);
        if (bytes.isEmpty()) {
            if (staged.error() != QFileDevice::NoError) {
                if (error) *error = QStringLiteral("读取待提交的符号缓存失败（%1）：%2")
                    .arg(stagedPath, staged.errorString());
                committed.cancelWriting();
                return false;
            }
            break;
        }
        if (committed.write(bytes) != bytes.size()) {
            if (error) *error = QStringLiteral("写入符号缓存文件失败（%1）：%2")
                .arg(cachePath, committed.errorString());
            committed.cancelWriting();
            return false;
        }
    }

    if (!committed.commit()) {
        if (error) *error = QStringLiteral("提交符号缓存失败（%1）：%2")
            .arg(cachePath, committed.errorString());
        return false;
    }
    return true;
}

bool loadCache(const QString &path, const QString &sha, FirmwareIdentity *firmware,
               QList<SymbolDescriptor> *symbols, QString *error) {
    const QString connection = cacheConnectionName();
    bool ok = false;
    {
        auto db = QSqlDatabase::addDatabase("QSQLITE", connection);
        db.setDatabaseName(path);
        db.setConnectOptions("QSQLITE_OPEN_READONLY");
        if (!db.open()) {
            if (error) *error = db.lastError().text();
        } else {
            QSqlQuery query(db);
            if (!query.exec("SELECT payload FROM firmware WHERE id=1") || !query.next()) {
                if (error) *error = query.lastError().text().isEmpty() ? QStringLiteral("符号缓存缺少固件记录") : query.lastError().text();
            } else {
                const auto document = QJsonDocument::fromJson(query.value(0).toString().toUtf8());
                if (!document.isObject()) {
                    if (error) *error = QStringLiteral("符号缓存固件记录格式无效");
                } else if (document.object().value("sha256").toString() != sha ||
                           document.object().value("cache_parser").toString() != QString::fromLatin1(ParserVersion)) {
                    if (error) *error = QStringLiteral("固件或符号解析器已更新");
                } else if (!query.exec("SELECT payload FROM symbols ORDER BY id")) {
                    if (error) *error = query.lastError().text();
                } else {
                    *firmware = FirmwareIdentity::fromJson(document.object());
                    symbols->clear();
                    ok = true;
                    while (query.next()) {
                        const auto symbolDocument = QJsonDocument::fromJson(query.value(0).toString().toUtf8());
                        if (!symbolDocument.isObject()) { ok = false; if (error) *error = QStringLiteral("符号缓存记录格式无效"); break; }
                        symbols->append(SymbolDescriptor::fromJson(symbolDocument.object()));
                    }
                    ok = ok && !query.lastError().isValid() && !symbols->isEmpty()
                        && symbols->size() == firmware->symbolCount;
                    if (!ok && error && error->isEmpty()) *error = QStringLiteral("符号缓存为空或不完整");
                }
            }
            db.close();
        }
    }
    QSqlDatabase::removeDatabase(connection);
    return ok;
}

bool parseSymbols(const ElfImage &elf, const DwarfImage &dwarf, QList<SymbolDescriptor> *symbols, QString *error) {
    QHash<QString, QList<ElfSymbol>> symtab = elf.symbols; QSet<QString> seen; QHash<int, TypeInfo> typeCache;
    auto getType = [&](int ref) { if (!typeCache.contains(ref)) typeCache.insert(ref, dwarf.typeInfo(ref)); return typeCache.value(ref); };
    ExpansionBudget budget;
    std::function<void(const TypeInfo &, const SymbolDescriptor &, QSet<int>)> addChildren;
    addChildren = [&](const TypeInfo &type, const SymbolDescriptor &parent, QSet<int> visited) {
        // scalarNode identifies the unwrapped leaf even across chains of array
        // typedefs. Only walk that record once every dimension has been indexed.
        const int scalar = type.scalarNode;
        if (scalar < 0 || scalar >= dwarf.nodes.size() || visited.size() >= 64
            || visited.contains(scalar)) return;
        if (type.kind == QStringLiteral("array")) {
            expandArraySymbols(type, parent, symbols, &seen, budget,
                [&](const SymbolDescriptor &element) {
                    addChildren(getType(scalar), element, visited);
                });
            return;
        }
        const auto &node = dwarf.nodes.at(scalar);
        if (node.tag != TStructure && node.tag != TClass && node.tag != TUnion) return;
        visited.insert(scalar);
        for (const int childIndex : node.children) {
            if (!budget.take()) return;
            const auto &child = dwarf.nodes.at(childIndex);
            if (child.tag != TMember || dwarf.attrNumber(child, ADeclaration)
                || dwarf.has(child, DW_AT_bit_size) || dwarf.has(child, DW_AT_bit_offset)
                || dwarf.has(child, DW_AT_data_bit_offset)) continue;
            const QString childName = dwarf.attrString(child, AName);
            const int childTypeNode = dwarf.refNode(child, AType);
            if (childTypeNode < 0) continue;
            const TypeInfo childType = getType(childTypeNode);
            const bool anonymous = childName.isEmpty();
            if (anonymous && childType.kind != QStringLiteral("struct")) continue;
            quint64 offset = 0;
            if (node.tag != TUnion || dwarf.has(child, ADataMemberLocation)) {
                if (!memberOffset(child.attributes.value(ADataMemberLocation), &offset)) continue;
            }
            SymbolDescriptor member;
            if (!childType.size || offset > parent.size || childType.size > parent.size - offset
                || !checkedAdd(parent.address, offset, &member.address)) continue;
            member.name = childName;
            member.qualifiedName = anonymous ? parent.qualifiedName
                : parent.qualifiedName + QLatin1Char('.') + childName;
            // Anonymous parents do not appear in the symbol path, so retain
            // their displacement relative to the nearest named record.
            member.memberOffset = parent.name.isEmpty() ? parent.memberOffset + offset : offset;
            member.size = childType.size;
            member.typeName = typeDisplay(childType);
            member.type = childType.kind;
            member.parentSymbol = parent.qualifiedName;
            member.scope = parent.scope;
            member.sourceFile = parent.sourceFile;
            member.fixedAddress = parent.fixedAddress;
            member.arrayIndices = parent.arrayIndices;
            member.writable = parent.writable && !childType.readOnly;
            member.status = member.writable ? parent.status : QStringLiteral("只读/不可修改");
            applyArrayMetadata(&member, childType);
            // Anonymous structs/unions promote their members into the parent.
            if (!anonymous) {
                if (seen.contains(member.qualifiedName)) continue;
                member.id = symbols->size() + 1;
                symbols->append(member);
                seen.insert(member.qualifiedName);
            }
            addChildren(childType, member, visited);
        }
    };
    for (int index = 0; index < dwarf.nodes.size(); ++index) {
        checkOperation();
        const auto &node = dwarf.nodes.at(index);
        if (node.tag != TVariable) continue;
        const QString name = dwarf.attrString(node, AName);
        if (name.isEmpty()) continue;
        bool local = false;
        int ancestor = node.parent;
        while (ancestor >= 0) {
            const quint64 tag = dwarf.nodes.at(ancestor).tag;
            if (tag == TSubprogram || tag == TLexicalBlock) {
                local = true;
                break;
            }
            ancestor = dwarf.nodes.at(ancestor).parent;
        }
        if (local) continue;

        const int typeNode = dwarf.refNode(node, AType);
        if (typeNode < 0) continue;
        const TypeInfo type = getType(typeNode);
        const QList<ElfSymbol> matches = symtab.value(name);
        const quint8 addressSize = node.unitIndex >= 0 && node.unitIndex < dwarf.units.size()
            ? dwarf.units.at(node.unitIndex).addressSize : elf.addressSize;
        quint64 address = 0;
        bool fixedAddress = locationAddress(node.attributes.value(ALocation), addressSize, elf.bigEndian, &address);
        quint64 size = 0;
        quint16 section = 0;
        if (!fixedAddress && !matches.isEmpty()) {
            address = matches.first().address;
            size = matches.first().size;
            section = matches.first().section;
            fixedAddress = true;
        }
        if (!size) size = type.size;
        if (address > std::numeric_limits<quint32>::max()
            || (size && size - 1 > std::numeric_limits<quint32>::max() - address))
            fixedAddress = false;
        const QString qualified = name;
        if (seen.contains(qualified)) continue;
        SymbolDescriptor symbol;
        symbol.id = symbols->size() + 1;
        symbol.name = name;
        symbol.qualifiedName = qualified;
        symbol.address = address;
        symbol.size = size;
        symbol.type = type.kind;
        symbol.typeName = typeDisplay(type);
        symbol.scope = dwarf.attrNumber(node, AExternal, 0) ? "global" : "static";
        symbol.fixedAddress = fixedAddress;
        symbol.writable = fixedAddress && !type.readOnly && elf.isWritableAddress(address, section);
        symbol.sourceFile = QString();
        symbol.status = !fixedAddress ? QStringLiteral("地址不可用") : symbol.writable ? "可修改" : "只读/不可修改";
        applyArrayMetadata(&symbol, type);
        symbols->append(symbol);
        seen.insert(qualified);
        budget.rootRemaining = 64 * 1024;
        if (fixedAddress) addChildren(type, symbol, {});
    }
    if (symbols->isEmpty()) { if (error) *error = "DWARF 中未找到具有固定地址的全局/static 变量"; return false; } return true;
}

QJsonObject commandParams(const CommandDefinition &command, const QHash<QString, QJsonValue> &values) { QJsonObject params; for (const auto &field : command.fields) params.insert(field.name, values.value(field.name, resolvedInputValue(field))); return params; }

QString memoryRoleText(const QString &role) {
    if (role == "write_count") return "数据单元数量";
    if (role == "write_address") return "写入地址";
    if (role == "write_data") return "写入数据";
    if (role == "dump_address") return "下卸地址";
    if (role == "dump_length") return "下卸长度";
    return "无";
}

const FieldDefinition *findRole(const CommandDefinition &command, const QString &role) {
    for (const auto &field : command.fields) if (field.memoryRole == role) return &field;
    return nullptr;
}

bool dumpLengthLimit(const FieldDefinition &field, quint64 *limit, quint64 *minimum,
                     QString *error) {
    QString type = resolvedOutputDataType(field).trimmed().toLower();
    if (type.endsWith(QStringLiteral("inv"))) type.chop(3);
    int bits = 0;
    bool signedType = false;
    if (type == QStringLiteral("uint08")) bits = 8;
    else if (type == QStringLiteral("uint16")) bits = 16;
    else if (type == QStringLiteral("uint32")) bits = 32;
    else if (type == QStringLiteral("uint64")) bits = 64;
    else if (type == QStringLiteral("sint08")) { bits = 8; signedType = true; }
    else if (type == QStringLiteral("sint16")) { bits = 16; signedType = true; }
    else if (type == QStringLiteral("sint32")) { bits = 32; signedType = true; }
    else if (type == QStringLiteral("sint64")) { bits = 64; signedType = true; }
    else {
        if (error) *error = QStringLiteral("TCKR17 下卸长度字段必须使用整数类型");
        return false;
    }
    if (!std::isfinite(field.scale) || !std::isfinite(field.offset) || field.scale <= 0.0) {
        if (error) *error = QStringLiteral("TCKR17 下卸长度字段必须使用正比例线性编码");
        return false;
    }

    const long double rawMaximum = signedType
        ? std::ldexp(1.0L, bits - 1) - 1.0L
        : bits == 64 ? static_cast<long double>(std::numeric_limits<quint64>::max())
                     : std::ldexp(1.0L, bits) - 1.0L;
    long double semanticMaximum = std::floor(
        (rawMaximum - static_cast<long double>(field.offset))
        / static_cast<long double>(field.scale));
    if (field.hasMax)
        semanticMaximum = std::min(semanticMaximum,
                                   std::floor(static_cast<long double>(field.maximum)));
    long double semanticMinimum = 1.0L;
    if (field.hasMin)
        semanticMinimum = std::max(semanticMinimum,
                                   std::ceil(static_cast<long double>(field.minimum)));
    if (!std::isfinite(semanticMaximum) || !std::isfinite(semanticMinimum)
        || semanticMaximum < semanticMinimum || semanticMaximum < 1.0L) {
        if (error) *error = QStringLiteral("TCKR17 下卸长度字段没有可用的正整数范围");
        return false;
    }
    const long double unsignedMaximum = static_cast<long double>(
        std::numeric_limits<quint64>::max());
    if (limit) *limit = semanticMaximum >= unsignedMaximum
        ? std::numeric_limits<quint64>::max()
        : static_cast<quint64>(semanticMaximum);
    if (minimum) *minimum = semanticMinimum >= unsignedMaximum
        ? std::numeric_limits<quint64>::max()
        : static_cast<quint64>(semanticMinimum);
    return true;
}

bool dumpAddressLimits(const FieldDefinition &field, quint64 *minimum,
                       quint64 *maximum, QString *error) {
    QString type = resolvedOutputDataType(field).trimmed().toLower();
    if (type.endsWith(QStringLiteral("inv"))) type.chop(3);
    int bits = 0;
    bool signedType = false;
    if (type == QStringLiteral("uint08")) bits = 8;
    else if (type == QStringLiteral("uint16")) bits = 16;
    else if (type == QStringLiteral("uint32")) bits = 32;
    else if (type == QStringLiteral("uint64")) bits = 64;
    else if (type == QStringLiteral("sint08")) { bits = 8; signedType = true; }
    else if (type == QStringLiteral("sint16")) { bits = 16; signedType = true; }
    else if (type == QStringLiteral("sint32")) { bits = 32; signedType = true; }
    else if (type == QStringLiteral("sint64")) { bits = 64; signedType = true; }
    else {
        if (error) *error = QStringLiteral("TCKR17 下卸地址字段必须使用整数类型");
        return false;
    }
    if (!std::isfinite(field.scale) || !std::isfinite(field.offset) || field.scale <= 0.0) {
        if (error) *error = QStringLiteral("TCKR17 下卸地址字段必须使用正比例线性编码");
        return false;
    }

    const long double rawMinimum = signedType ? -std::ldexp(1.0L, bits - 1) : 0.0L;
    const long double rawMaximum = signedType
        ? std::ldexp(1.0L, bits - 1) - 1.0L
        : bits == 64 ? static_cast<long double>(std::numeric_limits<quint64>::max())
                     : std::ldexp(1.0L, bits) - 1.0L;
    long double semanticMinimum = std::ceil(
        (rawMinimum - static_cast<long double>(field.offset))
        / static_cast<long double>(field.scale));
    long double semanticMaximum = std::floor(
        (rawMaximum - static_cast<long double>(field.offset))
        / static_cast<long double>(field.scale));
    if (field.hasMin)
        semanticMinimum = std::max(semanticMinimum,
                                   std::ceil(static_cast<long double>(field.minimum)));
    if (field.hasMax)
        semanticMaximum = std::min(semanticMaximum,
                                   std::floor(static_cast<long double>(field.maximum)));
    semanticMinimum = std::max(0.0L, semanticMinimum);
    const long double unsignedMaximum = static_cast<long double>(
        std::numeric_limits<quint64>::max());
    if (!std::isfinite(semanticMinimum) || !std::isfinite(semanticMaximum)
        || semanticMaximum < semanticMinimum || semanticMaximum < 0.0L) {
        if (error) *error = QStringLiteral("TCKR17 下卸地址字段没有可用的非负整数范围");
        return false;
    }
    if (minimum) *minimum = semanticMinimum >= unsignedMaximum
        ? std::numeric_limits<quint64>::max()
        : static_cast<quint64>(semanticMinimum);
    if (maximum) *maximum = semanticMaximum >= unsignedMaximum
        ? std::numeric_limits<quint64>::max()
        : static_cast<quint64>(semanticMaximum);
    return true;
}

const CommandDefinition *findMemoryCommand(const CommandCatalog &catalog, MemoryOperationType type,
                                           const QString &preferredId = {},
                                           QJsonObject *resolution = nullptr) {
    const QString generator = type == MemoryOperationType::Write ? QStringLiteral("memory_write") : QStringLiteral("memory_dump");
    const QString requested = preferredId.trimmed();
    if (resolution) {
        *resolution = QJsonObject{
            {QStringLiteral("requested_selector"), requested},
            {QStringLiteral("resolved_command_id"), QString()},
            {QStringLiteral("resolved_name"), QString()},
            {QStringLiteral("expected_generator_type"), generator},
            {QStringLiteral("actual_generator_type"), QString()}};
    }

    if (!requested.isEmpty()) {
        const auto matches = [&requested](const CommandDefinition &command, bool allowAlias) {
            if (command.commandId.compare(requested, Qt::CaseInsensitive) == 0
                || command.name.compare(requested, Qt::CaseInsensitive) == 0) return true;
            if (!allowAlias) return false;
            const int separator = command.name.indexOf(QRegularExpression(QStringLiteral("\\s")));
            const QString alias = separator < 0 ? command.name : command.name.left(separator);
            return !alias.isEmpty() && alias.compare(requested, Qt::CaseInsensitive) == 0;
        };
        QString selectedId;
        // Canonical IDs and exact display names take precedence over the
        // short display alias.  The alias is derived from the catalog name;
        // no Agent-side TCKR16 -> TCW_043_16 mapping is maintained here.
        for (const auto &command : catalog.commands()) {
            if (command.commandId.compare(requested, Qt::CaseInsensitive) == 0) {
                selectedId = command.commandId;
                break;
            }
        }
        if (selectedId.isEmpty()) {
            for (const auto &command : catalog.commands()) {
                if (command.name.compare(requested, Qt::CaseInsensitive) == 0) {
                    selectedId = command.commandId;
                    break;
                }
            }
        }
        if (selectedId.isEmpty()) {
            for (const auto &command : catalog.commands()) {
                if (matches(command, true)) {
                    selectedId = command.commandId;
                    break;
                }
            }
        }
        const auto *selected = selectedId.isEmpty() ? nullptr : catalog.find(selectedId);
        if (!selected) {
            if (resolution) (*resolution)[QStringLiteral("error_code")] = QStringLiteral("PROTOCOL_NOT_FOUND");
            return nullptr;
        }
        if (resolution) {
            (*resolution)[QStringLiteral("resolved_command_id")] = selected->commandId;
            (*resolution)[QStringLiteral("resolved_name")] = selected->name;
            (*resolution)[QStringLiteral("actual_generator_type")] = selected->generatorType;
        }
        if (selected->binaryPassthrough || selected->generatorType != generator) {
            if (resolution) (*resolution)[QStringLiteral("error_code")] = QStringLiteral("MEMORY_PROTOCOL_TYPE_MISMATCH");
            return nullptr;
        }
        return selected;
    }
    // A legacy CommandSets.xml can contain other packet_type=0x16/0x17
    // commands (for example TCKR00).  They are not the canonical memory
    // protocol and may have different field widths.  When no selector is
    // supplied, prefer the stable VTC memory IDs before considering any
    // packet-type-derived legacy command.
    const QStringList preferredIds = type == MemoryOperationType::Write
        ? QStringList{QStringLiteral("TCW_043_16"), QStringLiteral("TCKR16")}
        : QStringList{QStringLiteral("TCW_044_17"), QStringLiteral("TCKR17")};
    for (const auto &id : preferredIds) {
        const auto *command = catalog.find(id);
        if (command && !command->binaryPassthrough && command->generatorType == generator) {
            if (resolution) {
                (*resolution)[QStringLiteral("resolved_command_id")] = command->commandId;
                (*resolution)[QStringLiteral("resolved_name")] = command->name;
                (*resolution)[QStringLiteral("actual_generator_type")] = command->generatorType;
            }
            return command;
        }
    }
    for (const auto &command : catalog.commands())
        if (!command.binaryPassthrough && command.generatorType == generator) {
            const auto *selected = catalog.find(command.commandId);
            if (resolution) {
                (*resolution)[QStringLiteral("resolved_command_id")] = selected ? selected->commandId : command.commandId;
                (*resolution)[QStringLiteral("resolved_name")] = selected ? selected->name : command.name;
                (*resolution)[QStringLiteral("actual_generator_type")] = selected ? selected->generatorType : command.generatorType;
            }
            return selected;
        }
    // Built-in defaults from pre-generator_type catalogs are migrated by
    // ensureMemoryCommands; keep the exact legacy IDs as a safety net for
    // in-memory catalogs constructed by tests or integrations.
    const QStringList legacyIds = type == MemoryOperationType::Write
        ? QStringList{QStringLiteral("TCW_043_16"), QStringLiteral("TCKR16")}
        : QStringList{QStringLiteral("TCW_044_17"), QStringLiteral("TCKR17")};
    for (const auto &id : legacyIds) {
        const auto *command = catalog.find(id);
        if (command && !command->binaryPassthrough) {
            if (resolution) {
                (*resolution)[QStringLiteral("resolved_command_id")] = command->commandId;
                (*resolution)[QStringLiteral("resolved_name")] = command->name;
                (*resolution)[QStringLiteral("actual_generator_type")] = command->generatorType;
            }
            return command;
        }
    }
    if (resolution) (*resolution)[QStringLiteral("error_code")] = QStringLiteral("PROTOCOL_NOT_FOUND");
    return nullptr;
}

CommandDefinition memoryCommand(const QString &id, const QString &name, quint8 packetType) {
    CommandDefinition command; command.commandId = id; command.name = name; command.category = "内存/符号"; command.packetType = packetType; command.includeHeader = true; command.autoReserve = true; command.description = "由固件符号工作区生成的内存操作指令。"; return command;
}

} // namespace

QJsonObject FirmwareIdentity::toJson() const { return {{"firmware_name", firmwareName}, {"firmware_version", firmwareVersion}, {"file_name", fileName}, {"original_file_path", originalFilePath}, {"sha256", sha256}, {"build_id", buildId}, {"architecture", architecture}, {"endianness", endianness}, {"file_size", fileSize}, {"import_time", importTime.toString(Qt::ISODate)}, {"symbol_count", symbolCount}, {"parse_status", parseStatus}}; }
FirmwareIdentity FirmwareIdentity::fromJson(const QJsonObject &json) { FirmwareIdentity result; result.firmwareName = json.value("firmware_name").toString(); result.firmwareVersion = json.value("firmware_version").toString(); result.fileName = json.value("file_name").toString(); result.originalFilePath = json.value("original_file_path").toString(); result.sha256 = json.value("sha256").toString(); result.buildId = json.value("build_id").toString(); result.architecture = json.value("architecture").toString(); result.endianness = json.value("endianness").toString("little"); result.fileSize = json.value("file_size").toInteger(); result.importTime = QDateTime::fromString(json.value("import_time").toString(), Qt::ISODate); result.symbolCount = json.value("symbol_count").toInt(); result.parseStatus = json.value("parse_status").toString(); return result; }
QJsonObject SymbolDescriptor::toJson() const {
    QJsonArray dimensions;
    QJsonArray indices;
    for (const auto &dimension : arrayDimensions) {
        dimensions.append(QJsonObject{
            {QStringLiteral("lower_bound"), QString::number(dimension.lowerBound)},
            {QStringLiteral("upper_bound"), QString::number(dimension.upperBound)},
            {QStringLiteral("count"), QString::number(dimension.elementCount)},
            {QStringLiteral("byte_stride"), QString::number(dimension.byteStride)},
            {QStringLiteral("bit_stride"), QString::number(dimension.bitStride)}});
    }
    for (const qint64 index : arrayIndices)
        indices.append(QString::number(index));
    return {{"id", id}, {"firmware_id", firmwareId}, {"name", name},
            {"qualified_name", qualifiedName},
            {"address", QString("0x%1").arg(address, 8, 16, QLatin1Char('0'))},
            {"size", QString::number(size)}, {"type", type}, {"type_name", typeName},
            {"scope", scope}, {"source_file", sourceFile},
            {"fixed_address", fixedAddress}, {"readable", readable},
            {"writable", writable}, {"parent_symbol", parentSymbol},
            {"member_offset", QString::number(memberOffset)},
            {"array_length", arrayLength}, {"array_element_size", arrayElementSize},
            {"array_element_count", QString::number(arrayElementCount)},
            {"array_dimensions", dimensions}, {"array_indices", indices},
            {"status", status}};
}

SymbolDescriptor SymbolDescriptor::fromJson(const QJsonObject &json) {
    SymbolDescriptor result;
    result.id = json.value("id").toInteger();
    result.firmwareId = json.value("firmware_id").toInteger();
    result.name = json.value("name").toString();
    result.qualifiedName = json.value("qualified_name").toString();
    bool ok = false;
    result.address = json.value("address").toString().toULongLong(&ok, 16);
    if (!ok) result.address = json.value("address").toVariant().toULongLong(&ok);
    result.size = json.value("size").toString().toULongLong(&ok);
    result.type = json.value("type").toString();
    result.typeName = json.value("type_name").toString();
    result.scope = json.value("scope").toString();
    result.sourceFile = json.value("source_file").toString();
    result.fixedAddress = json.value("fixed_address").toBool();
    result.readable = json.value("readable").toBool(true);
    result.writable = json.value("writable").toBool();
    result.parentSymbol = json.value("parent_symbol").toString();
    result.memberOffset = json.value("member_offset").toString().toULongLong();
    result.arrayLength = json.value("array_length").toInt();
    result.arrayElementSize = json.value("array_element_size").toInt();
    result.arrayElementCount = json.value("array_element_count").toString().toULongLong();
    for (const auto &value : json.value("array_dimensions").toArray()) {
        const QJsonObject dimensionObject = value.toObject();
        ArrayDimension dimension;
        dimension.lowerBound = dimensionObject.value("lower_bound").toString().toLongLong();
        dimension.upperBound = dimensionObject.value("upper_bound").toString().toLongLong();
        dimension.elementCount = dimensionObject.value("count").toString().toULongLong();
        dimension.byteStride = dimensionObject.value("byte_stride").toString().toLongLong();
        dimension.bitStride = dimensionObject.value("bit_stride").toString().toLongLong();
        result.arrayDimensions.append(dimension);
    }
    for (const auto &value : json.value("array_indices").toArray()) {
        bool ok = false;
        const qint64 index = value.toString().toLongLong(&ok);
        if (ok) result.arrayIndices.append(index);
        else if (value.isDouble()) result.arrayIndices.append(qint64(value.toDouble()));
    }
    result.status = json.value("status").toString();
    return result;
}

QString memoryOperationTypeText(MemoryOperationType type) { return type == MemoryOperationType::Write ? "修改" : "下卸"; }

MemorySymbolService::MemorySymbolService(QObject *parent) : QObject(parent) {}

QString MemorySymbolService::parserVersion() { return QString::fromLatin1(ParserVersion); }

QString MemorySymbolService::cacheFileName() {
    return QStringLiteral("current.sqlite");
}

bool MemorySymbolService::importFirmware(const QString &path, const QString &cacheRoot,
                                         bool force, QString *error) {
    QFileInfo info(path);
    if (!info.exists() || !info.isFile()) { if (error) *error = "固件文件不存在"; return false; }
    QDir cacheDirectory(cacheRoot);
    if (!cacheRoot.isEmpty() && !cacheDirectory.mkpath(".")) { if (error) *error = "无法创建符号缓存目录：" + cacheRoot; return false; }

    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) { if (error) *error = file.errorString(); return false; }
    QCryptographicHash hasher(QCryptographicHash::Sha256);
    while (!file.atEnd()) {
        checkOperation();
        const QByteArray chunk = file.read(4 * 1024 * 1024);
        if (chunk.isEmpty() && file.error() != QFileDevice::NoError) {
            if (error) *error = file.errorString();
            return false;
        }
        hasher.addData(chunk);
    }
    file.close();
    const QString sha = QString::fromLatin1(hasher.result().toHex());
    // Neither the firmware digest nor the parser revision belongs in the
    // filename. Both are validated inside the current slot before reuse.
    const QString cachePath = cacheDirectory.filePath(cacheFileName());

    FirmwareIdentity loaded;
    QList<SymbolDescriptor> parsed;
    bool cached = false;
    if (!cacheRoot.isEmpty() && !force && QFileInfo::exists(cachePath)) {
        QString cacheError;
        cached = loadCache(cachePath, sha, &loaded, &parsed, &cacheError)
            && loaded.originalFilePath == info.absoluteFilePath();
        if (!cached) {
            // Never carry partial rows from a stale or damaged database into
            // a fresh parse. Keep the last good file until atomic promotion.
            loaded = {};
            parsed.clear();
            if (error) error->clear();
        }
    }
    checkOperation();
    if (cached) {
        ++cacheHits_;
        loaded.originalFilePath = info.absoluteFilePath();
        loaded.fileName = info.fileName();
        loaded.importTime = QDateTime::currentDateTime();
        firmware_ = loaded;
        symbols_ = parsed;
        emit statusMessage(QString("已命中符号缓存：%1 个变量").arg(symbols_.size()));
    } else {
        ElfImage elf;
        if (!loadElf(path, &elf, error)) return false;
        DwarfImage dwarf;
        if (!dwarf.parse(path, error)) return false;
        if (!parseSymbols(elf, dwarf, &parsed, error)) return false;
        loaded.firmwareName = info.completeBaseName();
        loaded.fileName = info.fileName();
        loaded.originalFilePath = info.absoluteFilePath();
        loaded.sha256 = sha;
        loaded.architecture = elf.architecture;
        loaded.endianness = elf.endianness;
        loaded.fileSize = info.size();
        loaded.importTime = QDateTime::currentDateTime();
        loaded.symbolCount = parsed.size();
        loaded.parseStatus = "已解析";
        checkOperation();
        if (!cacheRoot.isEmpty()) {
            const QString stagedCachePath = cacheDirectory.filePath(
                QStringLiteral(".stage-%1.sqlite")
                    .arg(QUuid::createUuid().toString(QUuid::Id128)));
            if (!saveCache(stagedCachePath, loaded, parsed, error)) {
                removeCacheStageFiles(stagedCachePath);
                return false;
            }
            if (!promoteCache(stagedCachePath, cachePath, error)) {
                removeCacheStageFiles(stagedCachePath);
                return false;
            }
            removeCacheStageFiles(stagedCachePath);
        }
        ++parseCount_;
        firmware_ = loaded;
        symbols_ = parsed;
        emit statusMessage(QString("已解析 ELF/DWARF：%1 个变量").arg(symbols_.size()));
    }
    if (!cacheRoot.isEmpty()) retireLegacyCaches(cacheDirectory);
    emit firmwareChanged();
    return rebind(error);
}

void MemorySymbolService::adoptFirmware(const FirmwareIdentity &firmware,
                                        const QList<SymbolDescriptor> &symbols,
                                        int cacheHits, int parseCount) {
    explicitAddressMode_ = false;
    firmware_ = firmware;
    symbols_ = symbols;
    cacheHits_ += cacheHits;
    parseCount_ += parseCount;
    emit firmwareChanged();
    QString error;
    rebind(&error);
}

QByteArray MemorySymbolService::encodeAddressScalar(const QString &type, const QString &value,
                                                    const QString &byteOrder, QString *error) {
    static const QRegularExpression integer(QStringLiteral("^(?:u?int)(8|16|32|64)$"));
    const auto normalized = type.trimmed().toLower();
    const auto match = integer.match(normalized);
    SymbolDescriptor symbol;
    symbol.typeName = normalized;
    if (match.hasMatch()) symbol.size = match.captured(1).toInt() / 8;
    else if (normalized == "float" || normalized == "float32" || normalized == "single") {
        symbol.typeName = "float";
        symbol.size = 4;
    } else if (normalized == "double" || normalized == "float64") {
        symbol.typeName = "double";
        symbol.size = 8;
    } else {
        if (error) *error = QStringLiteral("按地址修改只接受明确的整数或浮点标量类型。");
        return {};
    }
    return encodeScalar(symbol, value, byteOrder, error);
}
void MemorySymbolService::adoptAddressOperations(QList<MemoryOperation> operations, QString byteOrder) {
    explicitAddressMode_ = true;
    firmware_ = {};
    firmware_.endianness = std::move(byteOrder);
    symbols_.clear();
    operations_ = std::move(operations);
    for (auto &operation : operations_) { operation.firmwareSha256.clear(); operation.symbolId = 0; }
}

static QString symbolQuery(const QString &query) {
    return query.simplified().replace(QChar(0xff3b), '[').replace(QChar(0xff3d), ']').replace(QChar(0xff0e), '.');
}

const QList<qsizetype> &SymbolSearch::find(const QList<SymbolDescriptor> &symbols, const QString &query) {
    const QString key = symbolQuery(query);
    const bool refine = !query_.isEmpty() && table_.isSharedWith(symbols) && key.startsWith(query_);
    if (refine && key == query_) return rows_;
    const vtsuite::SearchMatcher matches(key);
    QList<qsizetype> rows;
    if (!matches.empty()) {
        const auto count = refine ? rows_.size() : symbols.size();
        for (qsizetype i = 0; i < count; ++i) {
            if ((i & 1023) == 0) checkOperation();
            const auto index = refine ? rows_.at(i) : i;
            const auto &symbol = symbols.at(index);
            if (matches({symbol.name, symbol.qualifiedName, symbol.typeName, symbol.sourceFile})) rows.append(index);
        }
    }
    // Commit only after a complete search, never a cancelled partial scan.
    table_ = symbols;
    query_ = key;
    rows_ = std::move(rows);
    return rows_;
}

QList<SymbolDescriptor> MemorySymbolService::searchSymbols(const QString &query, bool fuzzy) const {
    QList<SymbolDescriptor> result;
    if (fuzzy) {
        SymbolSearch search;
        for (auto index : search.find(symbols_, query)) result.append(symbols_.at(index));
    } else {
        const auto exact = symbolQuery(query);
        if (exact.isEmpty()) return result;
        for (const auto &symbol : symbols_)
            if (symbol.qualifiedName.compare(exact, Qt::CaseInsensitive) == 0
                || symbol.name.compare(exact, Qt::CaseInsensitive) == 0)
                result.append(symbol);
    }
    return result;
}

bool MemorySymbolService::addWriteOperation(qint64 symbolId, QString *error) {
    if (!hasFirmware()) { if (error) *error = "固件未加载"; return false; }
    const auto it = std::find_if(symbols_.cbegin(), symbols_.cend(), [symbolId](const SymbolDescriptor &s) { return s.id == symbolId; });
    if (it != symbols_.cend() && it->fixedAddress && it->writable && it->size) {
        const QString normalized = normalizedType(*it);
        const bool aggregate = normalized.contains("array") || normalized.contains("struct")
            || normalized.contains("class") || normalized.contains("union")
            || (it->arrayLength > 0 && it->arrayElementSize > 0 && it->size > quint64(it->arrayElementSize));
        if (aggregate) {
            if (error) *error = QStringLiteral("内存修改只允许可写叶节点，数组或结构体请使用下卸");
            return false;
        }
    }
    if (it == symbols_.cend()) { if (error) *error = "符号不存在"; return false; }
    if (!it->fixedAddress) { if (error) *error = "变量没有固定地址"; return false; }
    if (!it->writable) { if (error) *error = "变量只读，不能加入内存修改"; return false; }
    if (!it->size) { if (error) *error = "变量没有有效长度"; return false; }
    if (it->size < 4) { if (error) *error = QStringLiteral("不支持安全的短变量写入。"); return false; }
    for (const auto &op : operations_) if (op.operationType == MemoryOperationType::Write && op.firmwareSha256 == firmware_.sha256 && op.symbolId == it->id) { if (error) *error = "该变量已加入内存修改"; return false; }
    MemoryOperation op; op.operationType = MemoryOperationType::Write; op.firmwareSha256 = firmware_.sha256; op.symbolId = it->id; op.symbolName = it->qualifiedName; op.resolvedAddress = it->address; op.dataType = it->typeName; op.symbolSize = it->size; op.status = "待填写"; operations_.append(op); emit operationsChanged(); return true;
}
bool MemorySymbolService::addDumpOperation(qint64 symbolId, QString *error) {
    if (!hasFirmware()) { if (error) *error = "固件未加载"; return false; }
    const auto it = std::find_if(symbols_.cbegin(), symbols_.cend(), [symbolId](const SymbolDescriptor &s) { return s.id == symbolId; });
    if (it == symbols_.cend()) { if (error) *error = "符号不存在"; return false; }
    if (!it->fixedAddress) { if (error) *error = "变量没有固定地址"; return false; }
    if (!it->size) { if (error) *error = "变量没有有效长度"; return false; }
    for (const auto &op : operations_) if (op.operationType == MemoryOperationType::Dump && op.firmwareSha256 == firmware_.sha256 && op.symbolId == it->id) { if (error) *error = "该变量已加入内存下卸"; return false; }
    MemoryOperation op; op.operationType = MemoryOperationType::Dump; op.firmwareSha256 = firmware_.sha256; op.symbolId = it->id; op.symbolName = it->qualifiedName; op.resolvedAddress = it->address; op.dataType = it->typeName; op.symbolSize = it->size; op.dumpLength = it->size; op.status = "正常"; operations_.append(op); emit operationsChanged(); return true;
}
bool MemorySymbolService::removeOperation(int row) { if (row < 0 || row >= operations_.size()) return false; operations_.removeAt(row); emit operationsChanged(); return true; }
bool MemorySymbolService::updateWriteValue(int row, const QString &value, QString *error) {
    if (row < 0 || row >= operations_.size() || operations_[row].operationType != MemoryOperationType::Write) { if (error) *error = "内存修改项不存在"; return false; }
    const auto symbol = std::find_if(symbols_.cbegin(), symbols_.cend(), [&](const SymbolDescriptor &s) { return s.id == operations_[row].symbolId; });
    if (symbol == symbols_.cend()) { if (error) *error = "当前固件中找不到变量"; operations_[row].status = "错误"; return false; }
    if (symbol->size == 1 || symbol->size == 2) {
        const QString message = QStringLiteral("当前固件变量长度为 %1 字节。尚未确认内存修改指令是否支持安全的子字写入，已阻止发送，避免覆盖相邻内存。")
            .arg(symbol->size);
        if (error) *error = message;
        operations_[row].status = QStringLiteral("已阻止不安全的短变量写入");
        operations_[row].error = message;
        operations_[row].writeValue.clear();
        operations_[row].encodedData.clear();
        emit operationsChanged();
        return false;
    }
    const auto bytes = encodeScalar(*symbol, value, firmware_.endianness, error);
    if (bytes.isEmpty()) { operations_[row].status = "错误"; operations_[row].error = error ? *error : QString(); emit operationsChanged(); return false; }
    operations_[row].writeValue = value; operations_[row].encodedData = bytes; operations_[row].status = "正常"; operations_[row].error.clear(); emit operationsChanged(); return true;
}
bool MemorySymbolService::updateDumpLength(int row, quint64 length, QString *error) { if (row < 0 || row >= operations_.size() || operations_[row].operationType != MemoryOperationType::Dump || !length) { if (error) *error = "下卸长度必须大于 0"; return false; } operations_[row].dumpLength = length; operations_[row].status = "正常"; emit operationsChanged(); return true; }
bool MemorySymbolService::rebind(QString *error) {
    Q_UNUSED(error);
    for (auto &op : operations_) {
        const auto match = std::find_if(symbols_.cbegin(), symbols_.cend(), [&](const SymbolDescriptor &symbol) { return symbol.qualifiedName == op.symbolName || symbol.name == op.symbolName; });
        if (match == symbols_.cend()) { op.status = "固件中不存在"; op.error = "INVALID_SYMBOL"; continue; }
        op.symbolId = match->id; op.resolvedAddress = match->address; op.symbolSize = match->size; op.dataType = match->typeName; op.firmwareSha256 = firmware_.sha256; op.error.clear();
        if (op.operationType == MemoryOperationType::Write) { op.writeValue.clear(); op.encodedData.clear(); op.status = "待填写"; }
        else { op.dumpLength = match->size; op.status = match->fixedAddress && match->size ? "正常" : "错误"; if (op.status == "错误") op.error = "变量没有有效固定地址或长度"; }
    }
    emit operationsChanged(); return true;
}
bool MemorySymbolService::validate(QString *error) const { if (!hasFirmware()) { if (error) *error = "尚未导入固件"; return false; } for (const auto &op : operations_) { if (op.firmwareSha256 != firmware_.sha256) { if (error) *error = QString("变量 %1 与当前固件不匹配").arg(op.symbolName); return false; } if (op.status != "正常") { if (error) *error = QString("变量 %1 状态为：%2").arg(op.symbolName, op.status); return false; } if (op.operationType == MemoryOperationType::Write && op.encodedData.isEmpty()) { if (error) *error = QString("变量 %1 尚未填写修改值").arg(op.symbolName); return false; } } return true; }

QList<GeneratedMemoryCommand> MemorySymbolService::generateCommands(const CommandCatalog &catalog, QString *error) const {
    QList<GeneratedMemoryCommand> result;
    QString writeError;
    if (std::any_of(operations_.cbegin(), operations_.cend(), [](const MemoryOperation &op) { return op.operationType == MemoryOperationType::Write; })) {
        auto commands = generateCommandsForType(catalog, MemoryOperationType::Write, &writeError);
        if (commands.isEmpty()) { if (error) *error = writeError; return {}; }
        result.append(commands);
    }
    if (std::any_of(operations_.cbegin(), operations_.cend(), [](const MemoryOperation &op) { return op.operationType == MemoryOperationType::Dump; })) {
        auto commands = generateCommandsForType(catalog, MemoryOperationType::Dump, error);
        if (commands.isEmpty()) return {};
        result.append(commands);
    }
    if (result.isEmpty() && error) *error = "尚未选择内存操作变量";
    return result;
}

bool MemorySymbolService::validateFor(MemoryOperationType type, QString *error) const {
    if (!hasFirmware() && !explicitAddressMode_) {
        if (error) *error = "尚未导入固件";
        return false;
    }
    bool found = false;
    for (const auto &op : operations_) {
        if (op.operationType != type) continue;
        found = true;
        if (op.firmwareSha256 != firmware_.sha256) {
            if (error) *error = QString("变量 %1 与当前固件不匹配").arg(op.symbolName);
            return false;
        }
        if (op.status != "正常") {
            if (error) *error = QString("变量 %1 尚未准备完成").arg(op.symbolName);
            return false;
        }
        if (type == MemoryOperationType::Write) {
            if (op.encodedData.isEmpty() || op.encodedData.size() % 4 != 0) {
                if (error) *error = QStringLiteral("变量 %1 的编码长度必须是 4 字节整数倍，禁止扩大写入范围").arg(op.symbolName);
                return false;
            }
            if (op.resolvedAddress % 4 != 0 || op.resolvedAddress > std::numeric_limits<quint32>::max()
                || quint64(op.encodedData.size() - 1) > std::numeric_limits<quint32>::max() - op.resolvedAddress) {
                if (error) *error = QStringLiteral("变量 %1 的地址未按 4 字节对齐，或写入范围超出 32 位地址空间").arg(op.symbolName);
                return false;
            }
        }
        if (type == MemoryOperationType::Dump && op.dumpLength == 0) {
            if (error) *error = QString("变量 %1 没有有效下卸长度").arg(op.symbolName);
            return false;
        }
    }
    if (!found) {
        if (error) *error = type == MemoryOperationType::Write ? "尚未选择内存修改变量" : "尚未选择内存下卸变量";
        return false;
    }
    return true;
}

QList<GeneratedMemoryCommand> MemorySymbolService::generateCommandsForType(const CommandCatalog &catalog,
                                                                            MemoryOperationType type,
                                                                            QString *error) const {
    return generateCommandsForType(catalog, type, QString(), error);
}

QList<GeneratedMemoryCommand> MemorySymbolService::generateCommandsForType(const CommandCatalog &catalog,
                                                                              MemoryOperationType type,
                                                                              const QString &commandId,
                                                                              QString *error,
                                                                              QJsonObject *resolution) const {
    if (type == MemoryOperationType::Dump)
        return generateBatchDumpCommands(catalog, commandId, nullptr, resolution,
                                         nullptr, error);
    if (!validateFor(type, error)) return {};
    const auto *writeCommand = findMemoryCommand(
        catalog, MemoryOperationType::Write, commandId, resolution);
    if (!writeCommand) {
        const QString errorCode = resolution
            ? resolution->value(QStringLiteral("error_code")).toString()
            : QString();
        if (error) {
            *error = errorCode == QStringLiteral("PROTOCOL_NOT_FOUND") && !commandId.trimmed().isEmpty()
                ? QStringLiteral("未找到协议选择器：%1").arg(commandId.trimmed())
                : commandId.isEmpty()
                    ? QStringLiteral("指令库缺少对应的内存指令定义")
                    : QStringLiteral("当前选择的协议不是%1内存协议：%2")
                          .arg(type == MemoryOperationType::Write ? QStringLiteral("内存修改") : QStringLiteral("内存下卸"), commandId);
        }
        return {};
    }
    if (writeCommand->usesZlqMemoryLayout()) {
        QJsonArray blocks;
        for (const auto &op : operations_) {
            if (op.operationType != MemoryOperationType::Write) continue;
            if (blocks.size() >= 255) {
                if (error) *error = QStringLiteral("ZLQ 单包最多支持 255 个内存块，请分批选择");
                return {};
            }
            // One scalar stays one block, even for 64-bit values. The firmware
            // encoder has already converted the data into target byte order.
            blocks.append(QJsonObject{{"address", QString::number(op.resolvedAddress, 16)},
                                      {"data", QString::fromLatin1(op.encodedData.toHex())}});
        }
        auto params = commandParams(*writeCommand, {});
        params["__vtc_memory_blocks"] = blocks;
        return {{writeCommand->commandId, params, QStringLiteral("ZLQ 内存修改：%1 块").arg(blocks.size())}};
    }
    QList<GeneratedMemoryCommand> result;
    {
        const FieldDefinition *countField = findRole(*writeCommand, "write_count");
        const FieldDefinition *addressField = findRole(*writeCommand, "write_address");
        const FieldDefinition *dataField = findRole(*writeCommand, "write_data");
        int addressRoleCount = 0;
        int dataRoleCount = 0;
        for (const auto &field : writeCommand->fields) {
            if (field.memoryRole == "write_address") ++addressRoleCount;
            if (field.memoryRole == "write_data") ++dataRoleCount;
        }
        if (!countField || !addressField || !dataField || addressRoleCount != 1 || dataRoleCount != 1) {
            if (error) *error = "TCKR16 内存协议必须恰好包含数量、地址、数据三个字段";
            return {};
        }
        const auto fieldWidth = [](const FieldDefinition *field) {
            const QString type = field ? resolvedOutputDataType(*field).toLower() : QString();
            if (type == "uint32" || type == "int32" || type == "sint32" || type == "float32" || type == "uint32inv" || type == "sint32inv" || type == "float32inv") return 4;
            return 0;
        };
        if (fieldWidth(addressField) != 4) { if (error) *error = "TCKR16 写入地址字段必须是 4 字节"; return {}; }
        if (fieldWidth(dataField) != 4) { if (error) *error = "TCKR16 写入数据字段必须是 4 字节"; return {}; }
        const int fixedCount = writeCommand->fixedCount > 0 ? writeCommand->fixedCount : 0;
        using Cell = QPair<quint64, quint32>;
        QList<Cell> cells;
        int pendingVariableCount = 0;
        auto flush = [&] {
            if (cells.isEmpty()) return;
            const int count = cells.size();
            const int variablesInBatch = qMax(1, pendingVariableCount);
            QJsonObject params;
            for (const auto &field : writeCommand->fields) {
                // The protocol count is the number of serialized 4-byte
                // cells, not the number of selected logical variables.
                // `count` comes from the same cell list expanded into
                // __vtc_memory_cells below, so float64/double and future
                // multi-cell types naturally contribute 2+.
                if (field.memoryRole == "write_count") params.insert(field.name, count);
                else if (field.inputMode == "fixed") params.insert(field.name, field.fixedValue);
                else if (!resolvedInputValue(field).isUndefined()) params.insert(field.name, resolvedInputValue(field));
            }
            QJsonArray dynamicCells;
            for (const auto &cell : cells) {
                dynamicCells.append(QJsonObject{{"address", QString("0x%1").arg(cell.first, 8, 16, QLatin1Char('0')).toUpper()},
                                                {"data", double(cell.second)}});
            }
            params.insert(QStringLiteral("__vtc_memory_cells"), dynamicCells);
            result.append({writeCommand->commandId, params,
                           QString("内存修改：%1 个逻辑参数，%2 个 4 字节数据单元")
                               .arg(variablesInBatch).arg(count)});
            cells.clear();
            pendingVariableCount = 0;
        };
        for (const auto &op : operations_) {
            if (op.operationType != MemoryOperationType::Write) continue;
            QList<Cell> variableCells;
            for (int offset = 0; offset < op.encodedData.size(); offset += 4) {
                const auto chunk = op.encodedData.mid(offset, 4);
                const auto *raw = reinterpret_cast<const uchar *>(chunk.constData());
                const quint32 value = firmware_.endianness.compare("little", Qt::CaseInsensitive) == 0
                    ? qFromLittleEndian<quint32>(raw) : qFromBigEndian<quint32>(raw);
                variableCells.append({op.resolvedAddress + quint64(offset), value});
            }
            if (variableCells.isEmpty()) continue;
            if (fixedCount > 0 && cells.size() + variableCells.size() > fixedCount) {
                if (error) *error = QStringLiteral("内存修改最多支持 %1 个 4 字节数据单元").arg(fixedCount);
                return {};
            }
            cells.append(variableCells);
            ++pendingVariableCount;
        }
        flush();
    }
    return result;
}

QList<GeneratedMemoryCommand> MemorySymbolService::generateBatchDumpCommands(
    const CommandCatalog &catalog, const QString &commandId,
    QList<QList<int>> *operationIndices, QJsonObject *resolution,
    int *errorOperationIndex, QString *error) const {
    if (operationIndices) operationIndices->clear();
    if (resolution) *resolution = QJsonObject();
    if (errorOperationIndex) *errorOperationIndex = -1;
    if (error) error->clear();
    const auto fail = [&](int operationIndex, const QString &message) {
        if (errorOperationIndex) *errorOperationIndex = operationIndex;
        if (error) *error = message;
        return QList<GeneratedMemoryCommand>{};
    };
    if (!hasFirmware() && !explicitAddressMode_) return fail(-1, QStringLiteral("尚未导入固件"));

    const auto *dumpCommand = findMemoryCommand(
        catalog, MemoryOperationType::Dump, commandId, resolution);
    if (!dumpCommand) {
        const QString resolutionCode = resolution
            ? resolution->value(QStringLiteral("error_code")).toString() : QString();
        return fail(-1, resolutionCode == QStringLiteral("PROTOCOL_NOT_FOUND")
                            && !commandId.trimmed().isEmpty()
                        ? QStringLiteral("未找到协议选择器：%1").arg(commandId.trimmed())
                        : commandId.isEmpty()
                            ? QStringLiteral("指令库缺少对应的内存指令定义")
                            : QStringLiteral("当前选择的协议不是内存下卸协议：%1")
                                  .arg(commandId));
    }
    const FieldDefinition *addressField = findRole(*dumpCommand, QStringLiteral("dump_address"));
    const FieldDefinition *lengthField = findRole(*dumpCommand, QStringLiteral("dump_length"));
    if (!addressField || !lengthField)
        return fail(-1, QStringLiteral("TCKR17 内存字段用途必须包含下卸地址和下卸长度"));
    quint64 maximumLength = 0;
    quint64 minimumLength = 1;
    QString limitError;
    if (!dumpLengthLimit(*lengthField, &maximumLength, &minimumLength, &limitError))
        return fail(-1, limitError);
    quint64 minimumAddress = 0;
    quint64 maximumAddress = 0;
    if (!dumpAddressLimits(*addressField, &minimumAddress, &maximumAddress, &limitError))
        return fail(-1, limitError);

    struct SourceRange {
        quint64 start{0};
        quint64 end{0};
        int operationIndex{-1};
        QString name;
    };
    QList<SourceRange> sourceRanges;
    for (int index = 0; index < operations_.size(); ++index) {
        const auto &operation = operations_.at(index);
        if (operation.operationType != MemoryOperationType::Dump) continue;
        if (operation.firmwareSha256.compare(firmware_.sha256, Qt::CaseInsensitive) != 0)
            return fail(index, QStringLiteral("变量 %1 与当前固件不匹配").arg(operation.symbolName));
        if (operation.status != QStringLiteral("正常"))
            return fail(index, QStringLiteral("变量 %1 尚未准备完成").arg(operation.symbolName));
        if (operation.dumpLength == 0)
            return fail(index, QStringLiteral("变量 %1 的下卸长度必须大于 0").arg(operation.symbolName));
        if (dumpCommand->usesZlqMemoryLayout()
            && (operation.dumpLength > 32767 || (!explicitAddressMode_ && operation.dumpLength > operation.symbolSize)))
            return fail(index, QStringLiteral("ZLQ 下卸长度不能超过变量大小或 32767 字节"));
        if (operation.resolvedAddress < minimumAddress
            || operation.resolvedAddress > maximumAddress)
            return fail(index, QStringLiteral("变量 %1 的下卸地址超出 TCKR17 协议字段范围")
                                      .arg(operation.symbolName));
        if (operation.dumpLength - 1 > maximumAddress - operation.resolvedAddress)
            return fail(index, QStringLiteral("变量 %1 的下卸范围超出 TCKR17 协议地址范围")
                                      .arg(operation.symbolName));
        if (operation.resolvedAddress
            > std::numeric_limits<quint64>::max() - operation.dumpLength)
            return fail(index, QStringLiteral("变量 %1 的下卸地址范围溢出").arg(operation.symbolName));
        sourceRanges.append({operation.resolvedAddress,
                             operation.resolvedAddress + operation.dumpLength,
                             index, operation.symbolName});
    }
    if (sourceRanges.isEmpty()) return fail(-1, QStringLiteral("尚未选择内存下卸变量"));
    struct MergedRange {
        quint64 start{0};
        quint64 end{0};
        QList<SourceRange> sources;
    };
    QList<MergedRange> mergedRanges;
    // Physical dump groups preserve the user's logical selection order. Only
    // adjacent selections whose address ranges overlap or touch are merged;
    // a later low-address selection therefore remains a later physical BIN.
    for (const auto &source : sourceRanges) {
        if (dumpCommand->usesZlqMemoryLayout() || mergedRanges.isEmpty()
            || source.start > mergedRanges.last().end
            || source.end < mergedRanges.last().start) {
            mergedRanges.append({source.start, source.end, {source}});
            continue;
        }
        auto &merged = mergedRanges.last();
        merged.start = std::min(merged.start, source.start);
        merged.end = std::max(merged.end, source.end);
        merged.sources.append(source);
    }

    QList<GeneratedMemoryCommand> result;
    QList<QList<int>> mappings;
    for (const auto &merged : mergedRanges) {
        quint64 cursor = merged.start;
        while (cursor < merged.end) {
            const quint64 remaining = merged.end - cursor;
            quint64 chunkLength = std::min(remaining, maximumLength);
            if (remaining > maximumLength && remaining - chunkLength < minimumLength) {
                const quint64 adjusted = remaining - minimumLength;
                if (adjusted >= minimumLength && adjusted <= maximumLength)
                    chunkLength = adjusted;
            }
            if (chunkLength < minimumLength)
                return fail(merged.sources.first().operationIndex,
                            QStringLiteral("合并后的下卸范围无法按协议长度限制分块"));
            const quint64 chunkEnd = cursor + chunkLength;
            QList<int> mapped;
            QStringList names;
            for (const auto &source : merged.sources) {
                if (source.start >= chunkEnd || source.end <= cursor) continue;
                if (!mapped.contains(source.operationIndex)) mapped.append(source.operationIndex);
                if (!source.name.isEmpty() && !names.contains(source.name)) names.append(source.name);
            }
            std::sort(mapped.begin(), mapped.end());
            QHash<QString, QJsonValue> values;
            for (const auto &field : dumpCommand->fields)
                values.insert(field.name, resolvedInputValue(field));
            values.insert(addressField->name, double(cursor));
            values.insert(lengthField->name, double(chunkLength));
            result.append({dumpCommand->commandId, commandParams(*dumpCommand, values),
                           QStringLiteral("内存下卸：%1，地址 0x%2，%3 字节")
                               .arg(names.isEmpty() ? QStringLiteral("合并范围") : names.join(QStringLiteral("、")))
                               .arg(cursor, 8, 16, QLatin1Char('0'))
                               .arg(chunkLength)});
            mappings.append(mapped);
            cursor = chunkEnd;
        }
    }
    if (operationIndices) *operationIndices = mappings;
    return result;
}

QList<GeneratedMemoryCommand> MemorySymbolService::generateBatchWriteCommands(
    const CommandCatalog &catalog, const QList<MemoryWriteOperationRequest> &requests,
    const QString &commandId, QList<QList<int>> *operationIndices,
    QJsonObject *resolution, int *errorOperationIndex, QString *error) const {
    if (operationIndices) operationIndices->clear();
    if (resolution) *resolution = QJsonObject();
    if (errorOperationIndex) *errorOperationIndex = -1;
    if (error) error->clear();

    const auto fail = [&](int operationIndex, const QString &message) {
        if (errorOperationIndex) *errorOperationIndex = operationIndex;
        if (error) *error = message;
        return QList<GeneratedMemoryCommand>{};
    };
    if (!hasFirmware()) return fail(-1, QStringLiteral("尚未导入固件"));
    if (requests.isEmpty()) return fail(-1, QStringLiteral("operations 不能为空"));

    // Keep the batch's physical operations in the same representation used by
    // the existing single-operation generator.  In particular, values are
    // encoded by updateWriteValue(), so this path cannot drift from the scalar
    // encoder used by the GUI and memory.write.preview.
    MemorySymbolService expanded;
    expanded.firmware_ = firmware_;
    expanded.symbols_ = symbols_;
    QList<int> expandedOperationIndices;

    const auto valueText = [](const QJsonValue &value) {
        if (value.isString()) return value.toString();
        if (value.isBool()) return value.toBool() ? QStringLiteral("true") : QStringLiteral("false");
        if (value.isDouble()) return QString::number(value.toDouble(), 'g', 17);
        if (value.isNull()) return QStringLiteral("null");
        return QString::fromUtf8(QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact));
    };
    const QRegularExpression indexedName(QStringLiteral("\\[-?\\d+\\](?:\\[-?\\d+\\])*$"));

    for (int requestIndex = 0; requestIndex < requests.size(); ++requestIndex) {
        const auto &request = requests.at(requestIndex);
        const QString pinnedSha = request.firmwareSha256.trimmed();
        if (pinnedSha.isEmpty() || pinnedSha.compare(firmware_.sha256, Qt::CaseInsensitive) != 0)
            return fail(requestIndex, QStringLiteral("firmware_sha256 与实际固件 SHA256 不匹配"));
        if (request.elementCount < 1)
            return fail(requestIndex, QStringLiteral("element_count 必须大于 0"));
        if (request.values.size() != request.elementCount)
            return fail(requestIndex, QStringLiteral("values 数量必须与 element_count 一致"));

        const SymbolDescriptor *byId = nullptr;
        if (request.symbolId > 0) {
            for (const auto &candidate : symbols_) {
                if (candidate.id == request.symbolId) {
                    byId = &candidate;
                    break;
                }
            }
        }
        const SymbolDescriptor *byName = nullptr;
        const QString qualifiedName = request.qualifiedName.trimmed();
        if (!qualifiedName.isEmpty()) {
            for (const auto &candidate : symbols_) {
                if (candidate.qualifiedName == qualifiedName) {
                    byName = &candidate;
                    break;
                }
            }
        }
        if (!byId || !byName)
            return fail(requestIndex, QStringLiteral("symbol_id 或 qualified_name 无效"));
        if (byId->id != byName->id)
            return fail(requestIndex, QStringLiteral("symbol_id 与 qualified_name 不匹配"));
        const SymbolDescriptor *symbol = byId;

        const QString normalized = normalizedType(*symbol);
        const bool indexed = indexedName.match(symbol->qualifiedName).hasMatch();
        const bool hasArrayShape = !symbol->arrayDimensions.isEmpty();
        const bool legacyArrayParent = !hasArrayShape && !indexed
            && symbol->arrayLength > 0
            && (normalized.contains(QStringLiteral("array"))
                || symbol->arrayElementSize > 0);
        const bool arrayParent = hasArrayShape || legacyArrayParent;
        if (arrayParent) {
            if (!symbol->fixedAddress || !symbol->writable || !symbol->size)
                return fail(requestIndex, QStringLiteral("数组变量只读、无固定地址或无有效长度"));
            const quint64 availableElementCount = symbol->arrayElementCount
                ? symbol->arrayElementCount : quint64(symbol->arrayLength);
            if (!availableElementCount || quint64(request.elementCount) > availableElementCount)
                return fail(requestIndex, hasArrayShape
                    ? QStringLiteral("element_count 超过数组的总元素数或 bounds/stride 不完整")
                    : QStringLiteral("element_count 不能超过 array_length"));

            const QString elementPrefix = symbol->qualifiedName + QLatin1Char('[');
            QList<const SymbolDescriptor *> arrayElements;
            for (const auto &candidate : symbols_) {
                if (!candidate.qualifiedName.startsWith(elementPrefix)
                    // Only contiguous subscripts of this array are elements.
                    // device[0].samples[0] belongs to samples, not device.
                    || indexedName.match(candidate.qualifiedName, symbol->qualifiedName.size())
                           .capturedStart() != symbol->qualifiedName.size()
                    || !candidate.arrayDimensions.isEmpty()
                    || candidate.arrayElementCount > 0)
                    continue;
                const QString candidateType = normalizedType(candidate);
                if (candidate.type == QStringLiteral("pointer")
                    || candidateType.contains(QStringLiteral("array"))
                    || candidateType.contains(QStringLiteral("struct"))
                    || candidateType.contains(QStringLiteral("class"))
                    || candidateType.contains(QStringLiteral("union")))
                    continue;
                arrayElements.append(&candidate);
            }
            std::sort(arrayElements.begin(), arrayElements.end(),
                      [](const SymbolDescriptor *left, const SymbolDescriptor *right) {
                if (left->address != right->address) return left->address < right->address;
                return left->qualifiedName < right->qualifiedName;
            });
            if (quint64(arrayElements.size()) < quint64(request.elementCount))
                return fail(requestIndex, QStringLiteral("数组元素展开不完整：需要 %1 个，当前只有 %2 个标量元素")
                    .arg(request.elementCount).arg(arrayElements.size()));

            for (int elementIndex = 0; elementIndex < request.elementCount; ++elementIndex) {
                const SymbolDescriptor *element = arrayElements.at(elementIndex);
                QString operationError;
                if (!expanded.addWriteOperation(element->id, &operationError))
                    return fail(requestIndex, operationError);
                const int row = expanded.operations_.size() - 1;
                if (!expanded.updateWriteValue(row, valueText(request.values.at(elementIndex)), &operationError))
                    return fail(requestIndex, operationError);
                expandedOperationIndices.append(requestIndex);
            }
        } else {
            if (request.elementCount != 1)
                return fail(requestIndex, QStringLiteral("标量变量的 element_count 必须为 1"));
            QString operationError;
            if (!expanded.addWriteOperation(symbol->id, &operationError))
                return fail(requestIndex, operationError);
            const int row = expanded.operations_.size() - 1;
            if (!expanded.updateWriteValue(row, valueText(request.values.first()), &operationError))
                return fail(requestIndex, operationError);
            expandedOperationIndices.append(requestIndex);
        }
    }
    if (expanded.operations_.isEmpty()) return fail(0, QStringLiteral("没有可生成的内存修改操作"));

    // Resolve the selected memory protocol using the existing generator once
    // on a single physical operation.  This preserves command aliases and
    // default selection without copying findMemoryCommand into this batch
    // path, while also avoiding the old generator's intentional overflow
    // rejection for the full batch.
    MemorySymbolService probe;
    probe.firmware_ = expanded.firmware_;
    probe.symbols_ = expanded.symbols_;
    probe.operations_.append(expanded.operations_.first());
    QString probeError;
    QJsonObject selectedResolution;
    const auto probeCommands = probe.generateCommandsForType(
        catalog, MemoryOperationType::Write, commandId, &probeError, &selectedResolution);
    if (resolution) *resolution = selectedResolution;
    if (probeCommands.isEmpty()) return fail(expandedOperationIndices.first(), probeError);
    const QString resolvedCommandId = probeCommands.first().commandId;
    const auto *selectedCommand = catalog.find(resolvedCommandId);
    const int fixedCount = selectedCommand ? selectedCommand->fixedCount : 0;

    QList<GeneratedMemoryCommand> result;
    QList<QList<int>> resultIndices;
    const auto appendChunk = [&](const QList<MemoryOperation> &chunkOperations,
                                 const QList<int> &chunkIndices) -> bool {
        MemorySymbolService chunk;
        chunk.firmware_ = expanded.firmware_;
        chunk.symbols_ = expanded.symbols_;
        chunk.operations_ = chunkOperations;
        QString chunkError;
        const auto commands = chunk.generateCommandsForType(
            catalog, MemoryOperationType::Write, resolvedCommandId, &chunkError);
        if (commands.isEmpty()) {
            if (errorOperationIndex && !chunkIndices.isEmpty()) *errorOperationIndex = chunkIndices.first();
            if (error && !chunkError.isEmpty()) *error = chunkError;
            return false;
        }
        QList<int> mappedIndices;
        for (const int operationIndex : chunkIndices)
            if (!mappedIndices.contains(operationIndex)) mappedIndices.append(operationIndex);
        for (const auto &command : commands) {
            result.append(command);
            resultIndices.append(mappedIndices);
        }
        return true;
    };

    if (fixedCount <= 0) {
        if (!appendChunk(expanded.operations_, expandedOperationIndices)) return {};
    } else {
        QList<MemoryOperation> chunkOperations;
        QList<int> chunkIndices;
        int chunkCells = 0;
        for (int index = 0; index < expanded.operations_.size(); ++index) {
            const auto &operation = expanded.operations_.at(index);
            const int cells = (operation.encodedData.size() + 3) / 4;
            const int operationIndex = expandedOperationIndices.at(index);
            if (cells > fixedCount)
                return fail(operationIndex, QStringLiteral("单个变量需要 %1 个 4 字节数据单元，超过协议固定容量 %2")
                                .arg(cells).arg(fixedCount));
            if (!chunkOperations.isEmpty() && chunkCells + cells > fixedCount) {
                if (!appendChunk(chunkOperations, chunkIndices)) return {};
                chunkOperations.clear();
                chunkIndices.clear();
                chunkCells = 0;
            }
            chunkOperations.append(operation);
            chunkIndices.append(operationIndex);
            chunkCells += cells;
        }
        if (!chunkOperations.isEmpty() && !appendChunk(chunkOperations, chunkIndices)) return {};
    }
    if (operationIndices) *operationIndices = resultIndices;
    return result;
}

void MemorySymbolService::ensureMemoryCommands(CommandCatalog *catalog) {
    if (!catalog) return;
    const bool hasMemoryWrite = std::any_of(catalog->commands().cbegin(), catalog->commands().cend(),
                                            [](const CommandDefinition &command) {
                                                return !command.binaryPassthrough
                                                    && command.generatorType == QStringLiteral("memory_write");
                                            });
    if (!hasMemoryWrite && !catalog->find(QStringLiteral("TCW_043_16"))
        && !catalog->find(QStringLiteral("TCKR16"))) {
        CommandDefinition command = memoryCommand("TCW_043_16", "TCKR16 内存修改指令", 0x16);
        command.generatorType = QStringLiteral("memory_write");
        MemoryProtocolTemplate::normalize(&command);
        catalog->upsert(command);
    }

    const bool hasMemoryDump = std::any_of(catalog->commands().cbegin(), catalog->commands().cend(),
                                           [](const CommandDefinition &command) {
                                               return !command.binaryPassthrough
                                                   && command.generatorType == QStringLiteral("memory_dump");
                                           });
    if (!hasMemoryDump && !catalog->find(QStringLiteral("TCW_044_17"))
        && !catalog->find(QStringLiteral("TCKR17"))) {
        CommandDefinition command = memoryCommand("TCW_044_17", "TCKR17 GNCC内存下传", 0x17);
        command.generatorType = QStringLiteral("memory_dump");
        MemoryProtocolTemplate::normalize(&command);
        catalog->upsert(command);
    }

    // The Core template is also applied to every existing typed memory
    // protocol. This migrates old fixed-slot definitions and fixes legacy
    // TCKR17 filler metadata without maintaining a second schema in MemorySymbols.
    for (auto command : catalog->commands()) {
        if (!MemoryProtocolTemplate::isMemoryGenerator(command.generatorType)) continue;
        if (MemoryProtocolTemplate::normalize(&command)) catalog->upsert(command);
    }
}

} // namespace vtc
