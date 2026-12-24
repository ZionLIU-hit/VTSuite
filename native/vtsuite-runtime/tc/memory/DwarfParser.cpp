#include "memory/DwarfParser.h"
#include "core/OperationControl.h"

#include <QFile>
#include <QSet>

#include <algorithm>
#include <limits>

#include "dwarf.h"
#include "libdwarf.h"

namespace vtc::memory_internal {
namespace {

quint64 offsetKey(quint64 offset, bool isInfo) {
    return (offset << 1) | (isInfo ? 0u : 1u);
}

QString takeDwarfError(Dwarf_Debug dbg, Dwarf_Error error) {
    if (!error) return QStringLiteral("libdwarf returned an unspecified error");
    const char *message = dwarf_errmsg(error);
    const QString result = message
        ? QString::fromLocal8Bit(message)
        : QStringLiteral("libdwarf returned an unspecified error");
    dwarf_dealloc_error(dbg, error);
    return result;
}

void discardDwarfError(Dwarf_Debug dbg, Dwarf_Error *error) {
    if (error && *error) {
        dwarf_dealloc_error(dbg, *error);
        *error = nullptr;
    }
}

void setDwarfError(QString *error, const QString &stage, Dwarf_Debug dbg,
                   Dwarf_Error dwarfError) {
    if (error) *error = QStringLiteral("DWARF 解析失败（%1）：%2")
        .arg(stage, takeDwarfError(dbg, dwarfError));
}

int formBitWidth(Dwarf_Half form) {
    switch (form) {
    case DW_FORM_data1: return 8;
    case DW_FORM_data2: return 16;
    case DW_FORM_data4: return 32;
    case DW_FORM_data8: return 64;
    default: return 0;
    }
}

bool numericAttribute(Dwarf_Half name) {
    switch (name) {
    case DW_AT_byte_size:
    case DW_AT_bit_size:
    case DW_AT_bit_offset:
    case DW_AT_data_bit_offset:
    case DW_AT_external:
    case DW_AT_declaration:
    case DW_AT_encoding:
    case DW_AT_upper_bound:
    case DW_AT_count:
    case DW_AT_lower_bound:
    case DW_AT_language:
    case DW_AT_ordering:
    case DW_AT_byte_stride:
    case DW_AT_bit_stride:
    case DW_AT_data_member_location:
        return true;
    default:
        return false;
    }
}

bool parseAttributes(Dwarf_Debug dbg, Dwarf_Die die, DwarfNode *node,
                     QString *error) {
    Dwarf_Attribute *attributes = nullptr;
    Dwarf_Signed count = 0;
    Dwarf_Error dwarfError = nullptr;
    const int result = dwarf_attrlist(die, &attributes, &count, &dwarfError);
    if (result == DW_DLV_NO_ENTRY) return true;
    if (result != DW_DLV_OK) {
        setDwarfError(error, QStringLiteral("读取 DIE 属性"), dbg, dwarfError);
        return false;
    }

    for (Dwarf_Signed index = 0; index < count; ++index) {
        Dwarf_Attribute attribute = attributes[index];
        Dwarf_Half name = 0;
        Dwarf_Half form = 0;
        DwarfAttr parsed;
        dwarfError = nullptr;
        if (dwarf_whatattr(attribute, &name, &dwarfError) != DW_DLV_OK) {
            discardDwarfError(dbg, &dwarfError);
            dwarf_dealloc_attribute(attribute);
            continue;
        }
        dwarfError = nullptr;
        if (dwarf_whatform(attribute, &form, &dwarfError) != DW_DLV_OK) {
            discardDwarfError(dbg, &dwarfError);
            dwarf_dealloc_attribute(attribute);
            continue;
        }

        if (name == DW_AT_name || name == DW_AT_producer) {
            char *value = nullptr;
            dwarfError = nullptr;
            if (dwarf_formstring(attribute, &value, &dwarfError) == DW_DLV_OK
                && value) {
                parsed.kind = DwarfAttr::String;
                parsed.string = QString::fromUtf8(value);
            } else {
                discardDwarfError(dbg, &dwarfError);
            }
        } else if (name == DW_AT_type) {
            Dwarf_Off offset = 0;
            Dwarf_Bool isInfo = true;
            dwarfError = nullptr;
            if (dwarf_global_formref_b(attribute, &offset, &isInfo,
                                       &dwarfError) == DW_DLV_OK) {
                parsed.kind = DwarfAttr::Reference;
                parsed.number = quint64(offset);
                parsed.referenceIsInfo = isInfo != 0;
            } else {
                discardDwarfError(dbg, &dwarfError);
            }
        } else if (name == DW_AT_location
                   || name == DW_AT_data_member_location) {
            // Constant member offsets may use a scalar form.  Location
            // expressions are stored as a block; section-offset location
            // lists are intentionally not mistaken for a fixed address.
            if (form == DW_FORM_exprloc) {
                Dwarf_Unsigned length = 0;
                Dwarf_Ptr data = nullptr;
                if (dwarf_formexprloc(attribute, &length, &data, &dwarfError) == DW_DLV_OK
                    && data && length <= quint64(std::numeric_limits<int>::max())) {
                    parsed.kind = DwarfAttr::Bytes;
                    parsed.bytes = QByteArray(static_cast<const char *>(data), int(length));
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            } else if (name == DW_AT_data_member_location
                       && (form == DW_FORM_sdata || form == DW_FORM_implicit_const)) {
                Dwarf_Signed value = 0;
                if (dwarf_formsdata(attribute, &value, &dwarfError) == DW_DLV_OK) {
                    parsed.kind = DwarfAttr::Signed;
                    parsed.signedNumber = qint64(value);
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            } else if (name == DW_AT_data_member_location
                       && (formBitWidth(form) || form == DW_FORM_udata)) {
                Dwarf_Unsigned value = 0;
                dwarfError = nullptr;
                if (dwarf_formudata(attribute, &value, &dwarfError) == DW_DLV_OK) {
                    parsed.kind = DwarfAttr::Unsigned;
                    parsed.number = quint64(value);
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            }
            if (form == DW_FORM_block || form == DW_FORM_block1
                || form == DW_FORM_block2 || form == DW_FORM_block4) {
                Dwarf_Block *block = nullptr;
                dwarfError = nullptr;
                if (dwarf_formblock(attribute, &block, &dwarfError) == DW_DLV_OK
                    && block) {
                    if (block->bl_len <= quint64(std::numeric_limits<int>::max())
                        && (block->bl_len == 0 || block->bl_data)) {
                        parsed.kind = DwarfAttr::Bytes;
                        parsed.bytes = QByteArray(
                            static_cast<const char *>(block->bl_data),
                            int(block->bl_len));
                    }
                    dwarf_dealloc(dbg, block, DW_DLA_BLOCK);
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            }
        } else if (numericAttribute(name)) {
            if (form == DW_FORM_flag) {
                Dwarf_Bool flag = false;
                if (dwarf_formflag(attribute, &flag, &dwarfError) == DW_DLV_OK) {
                    parsed.kind = DwarfAttr::Unsigned;
                    parsed.number = flag;
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            } else if (form == DW_FORM_flag_present) {
                parsed.kind = DwarfAttr::Unsigned;
                parsed.number = 1;
            } else if (form == DW_FORM_sdata || form == DW_FORM_implicit_const) {
                Dwarf_Signed value = 0;
                dwarfError = nullptr;
                if (dwarf_formsdata(attribute, &value, &dwarfError) == DW_DLV_OK) {
                    parsed.kind = DwarfAttr::Signed;
                    parsed.signedNumber = qint64(value);
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            } else {
                Dwarf_Unsigned value = 0;
                dwarfError = nullptr;
                if (dwarf_formudata(attribute, &value, &dwarfError) == DW_DLV_OK) {
                    parsed.kind = DwarfAttr::Unsigned;
                    parsed.number = quint64(value);
                    parsed.bitWidth = formBitWidth(form);
                } else {
                    discardDwarfError(dbg, &dwarfError);
                }
            }
        }

        // An unsupported member location is not an implicit zero offset.
        if (parsed.kind != DwarfAttr::None || name == DW_AT_data_member_location
            || name == DW_AT_bit_size || name == DW_AT_bit_offset || name == DW_AT_data_bit_offset)
            node->attributes.insert(name, parsed);
        dwarf_dealloc_attribute(attribute);
    }

    dwarf_dealloc(dbg, attributes, DW_DLA_LIST);
    return true;
}

bool appendDieTree(Dwarf_Debug dbg, Dwarf_Die die, int parent, int unitIndex,
                   bool isInfo, DwarfImage *image, int *nodeIndex,
                   QString *error) {
    vtc::checkOperation();
    Dwarf_Half tag = 0;
    Dwarf_Off offset = 0;
    Dwarf_Error dwarfError = nullptr;
    if (dwarf_tag(die, &tag, &dwarfError) != DW_DLV_OK) {
        setDwarfError(error, QStringLiteral("读取 DIE 标签"), dbg, dwarfError);
        return false;
    }
    dwarfError = nullptr;
    if (dwarf_dieoffset(die, &offset, &dwarfError) != DW_DLV_OK) {
        setDwarfError(error, QStringLiteral("读取 DIE 偏移"), dbg, dwarfError);
        return false;
    }

    const quint64 key = dwarfNodeKey(quint64(offset), isInfo);
    if (image->byOffset.contains(key)) {
        *nodeIndex = image->byOffset.value(key);
        return true;
    }

    DwarfNode node;
    node.offset = quint64(offset);
    node.tag = quint64(tag);
    node.isInfo = isInfo;
    node.parent = parent;
    node.unitIndex = unitIndex;
    const int current = image->nodes.size();
    image->nodes.append(node);
    image->byOffset.insert(key, current);
    if (parent >= 0) image->nodes[parent].children.append(current);
    if (!parseAttributes(dbg, die, &image->nodes[current], error)) return false;

    if (tag == DW_TAG_compile_unit || tag == DW_TAG_type_unit) {
        auto &unit = image->units[unitIndex];
        unit.sourceFile = image->attrString(image->nodes.at(current), DW_AT_name);
        unit.producer = image->attrString(image->nodes.at(current), DW_AT_producer);
        unit.language = image->attrNumber(image->nodes.at(current), DW_AT_language);
        switch (unit.language) {
        case DW_LANG_Fortran77:
        case DW_LANG_Fortran90:
        case DW_LANG_Fortran95:
        case DW_LANG_Fortran03:
        case DW_LANG_Fortran08:
        case DW_LANG_Fortran18:
        case DW_LANG_Fortran23:
            unit.defaultColumnMajor = true;
            break;
        default:
            unit.defaultColumnMajor = false;
            break;
        }
    }

    Dwarf_Die child = nullptr;
    dwarfError = nullptr;
    const int childResult = dwarf_child(die, &child, &dwarfError);
    if (childResult == DW_DLV_ERROR) {
        setDwarfError(error, QStringLiteral("读取 DIE 子项"), dbg, dwarfError);
        return false;
    }
    if (childResult == DW_DLV_OK) {
        while (child) {
            int childIndex = -1;
            const bool childOk = appendDieTree(dbg, child, current, unitIndex,
                                               isInfo, image, &childIndex, error);
            Dwarf_Die sibling = nullptr;
            dwarfError = nullptr;
            const int siblingResult = dwarf_siblingof_c(child, &sibling,
                                                        &dwarfError);
            dwarf_dealloc_die(child);
            child = nullptr;
            if (!childOk) {
                if (sibling) dwarf_dealloc_die(sibling);
                return false;
            }
            if (siblingResult == DW_DLV_NO_ENTRY) break;
            if (siblingResult != DW_DLV_OK) {
                setDwarfError(error, QStringLiteral("读取 DIE 后续同级项"),
                              dbg, dwarfError);
                if (sibling) dwarf_dealloc_die(sibling);
                return false;
            }
            child = sibling;
        }
    }
    *nodeIndex = current;
    return true;
}

bool parseUnits(Dwarf_Debug dbg, bool isInfo, DwarfImage *image,
                QString *error) {
    while (true) {
        vtc::checkOperation();
        Dwarf_Die unitDie = nullptr;
        Dwarf_Unsigned headerLength = 0;
        Dwarf_Half version = 0;
        Dwarf_Off abbrevOffset = 0;
        Dwarf_Half addressSize = 0;
        Dwarf_Half lengthSize = 0;
        Dwarf_Half extensionSize = 0;
        Dwarf_Sig8 signature{};
        Dwarf_Unsigned typeOffset = 0;
        Dwarf_Unsigned nextHeaderOffset = 0;
        Dwarf_Half unitType = 0;
        Dwarf_Error dwarfError = nullptr;
        const int result = dwarf_next_cu_header_e(
            dbg, isInfo ? 1 : 0, &unitDie, &headerLength, &version,
            &abbrevOffset, &addressSize, &lengthSize, &extensionSize,
            &signature, &typeOffset, &nextHeaderOffset, &unitType,
            &dwarfError);
        if (result == DW_DLV_NO_ENTRY) return true;
        if (result != DW_DLV_OK) {
            setDwarfError(error, QStringLiteral("读取编译单元"), dbg, dwarfError);
            if (unitDie) dwarf_dealloc_die(unitDie);
            return false;
        }

        const int unitIndex = image->units.size();
        DwarfUnit unit;
        unit.addressSize = quint8(addressSize);
        image->units.append(unit);
        int rootIndex = -1;
        const bool parsed = appendDieTree(dbg, unitDie, -1, unitIndex,
                                          isInfo, image, &rootIndex, error);
        dwarf_dealloc_die(unitDie);
        if (!parsed) return false;
    }
}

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

bool isSignedSubrange(const DwarfImage &dwarf, const DwarfNode &range) {
    const int typeNode = dwarf.refNode(range, DW_AT_type);
    if (typeNode < 0) return false;
    QSet<int> visited;
    int current = typeNode;
    while (current >= 0 && current < dwarf.nodes.size()
           && !visited.contains(current)) {
        visited.insert(current);
        const auto &type = dwarf.nodes.at(current);
        if (type.tag == DW_TAG_typedef || type.tag == DW_TAG_const_type
            || type.tag == DW_TAG_volatile_type
            || type.tag == DW_TAG_restrict_type) {
            current = dwarf.refNode(type, DW_AT_type);
            continue;
        }
        if (type.tag != DW_TAG_base_type && type.tag != DW_TAG_enumeration_type)
            return false;
        const quint64 encoding = dwarf.attrNumber(type, DW_AT_encoding);
        return encoding == DW_ATE_signed || encoding == DW_ATE_signed_char
            || encoding == DW_ATE_signed_fixed;
    }
    return false;
}

qint64 subrangeBound(const DwarfImage &dwarf, const DwarfNode &range,
                     quint64 attribute, qint64 fallback) {
    const DwarfAttr value = range.attributes.value(attribute);
    if (value.kind == DwarfAttr::Signed) return value.signedNumber;
    if (value.kind != DwarfAttr::Unsigned) return fallback;
    if (isSignedSubrange(dwarf, range) && value.bitWidth > 0
        && value.bitWidth < 64) {
        const quint64 sign = quint64(1) << (value.bitWidth - 1);
        if (value.number & sign)
            return qint64(value.number | (~quint64(0) << value.bitWidth));
    }
    if (value.number > quint64(std::numeric_limits<qint64>::max()))
        return fallback;
    return qint64(value.number);
}

qint64 defaultArrayLowerBound(const DwarfImage &dwarf,
                              const DwarfNode &arrayNode) {
    if (arrayNode.unitIndex < 0 || arrayNode.unitIndex >= dwarf.units.size())
        return 0;
    const auto &unit = dwarf.units.at(arrayNode.unitIndex);
    switch (unit.language) {
    case DW_LANG_Fortran77:
    case DW_LANG_Fortran90:
    case DW_LANG_Fortran95:
    case DW_LANG_Fortran03:
    case DW_LANG_Fortran08:
    case DW_LANG_Fortran18:
    case DW_LANG_Fortran23:
        return 1;
    default:
        return 0;
    }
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

quint64 strideMagnitude(qint64 stride) {
    return stride >= 0 ? quint64(stride) : quint64(-(stride + 1)) + 1;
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

void assignArrayStrides(QList<ArrayDimension> *dimensions,
                        const QList<bool> &explicitStride,
                        quint64 elementSize, bool columnMajor) {
    if (!dimensions || dimensions->isEmpty()) return;
    const auto repeatedStride = [](qint64 stride, quint64 count, qint64 *result) {
        if (!result || !stride || !count) return false;
        const quint64 magnitude = strideMagnitude(stride);
        quint64 product = 0;
        if (!checkedMultiply(magnitude, count, &product)
            || product > quint64(std::numeric_limits<qint64>::max()))
            return false;
        *result = qint64(product);
        return true;
    };
    if (elementSize > quint64(std::numeric_limits<qint64>::max())) return;
    if (columnMajor) {
        for (int index = 0; index < dimensions->size(); ++index) {
            if (explicitStride.value(index)) continue;
            auto &dimension = (*dimensions)[index];
            if (index == 0) dimension.byteStride = elementSize;
            else {
                qint64 stride = 0;
                const auto &previous = dimensions->at(index - 1);
                if (repeatedStride(previous.byteStride,
                                   previous.elementCount, &stride))
                    dimension.byteStride = stride;
            }
        }
    } else {
        for (int index = dimensions->size() - 1; index >= 0; --index) {
            if (explicitStride.value(index)) continue;
            auto &dimension = (*dimensions)[index];
            if (index + 1 == dimensions->size()) dimension.byteStride = elementSize;
            else {
                qint64 stride = 0;
                const auto &next = dimensions->at(index + 1);
                if (repeatedStride(next.byteStride, next.elementCount, &stride))
                    dimension.byteStride = stride;
            }
        }
    }
}

DwarfTypeInfo describeType(const DwarfImage &dwarf, int nodeIndex,
                           QSet<int> *visited) {
    if (nodeIndex < 0 || nodeIndex >= dwarf.nodes.size()
        || visited->size() >= 128 || visited->contains(nodeIndex)) return {};
    visited->insert(nodeIndex);

    const auto &node = dwarf.nodes.at(nodeIndex);
    DwarfTypeInfo result;
    result.kind = QString::number(node.tag);
    result.name = dwarf.attrString(node, DW_AT_name);
    result.size = dwarf.attrNumber(node, DW_AT_byte_size);

    if (node.tag == DW_TAG_typedef || node.tag == DW_TAG_const_type
        || node.tag == DW_TAG_volatile_type || node.tag == DW_TAG_restrict_type
        || node.tag == DW_TAG_atomic_type) {
        const int next = dwarf.refNode(node, DW_AT_type);
        if (next >= 0) {
            result = describeType(dwarf, next, visited);
            if (node.tag == DW_TAG_const_type) result.readOnly = true;
            if (!dwarf.attrString(node, DW_AT_name).isEmpty()) {
                result.name = dwarf.attrString(node, DW_AT_name);
                if (result.dimensions.isEmpty())
                    result.scalarName = result.name;
            }
        }
        return result;
    }

    if (node.tag == DW_TAG_array_type) {
        result.kind = QStringLiteral("array");
        const int elementNode = dwarf.refNode(node, DW_AT_type);
        if (elementNode < 0) return result;
        const DwarfTypeInfo element = describeType(dwarf, elementNode, visited);
        result.scalarNode = element.scalarNode;
        result.readOnly = element.readOnly;
        result.scalarKind = element.dimensions.isEmpty()
            ? element.kind : element.scalarKind;
        result.scalarName = element.scalarName.isEmpty()
            ? element.name : element.scalarName;
        result.scalarSize = element.dimensions.isEmpty()
            ? element.size : element.scalarSize;
        result.name = element.name.isEmpty() ? result.scalarName : element.name;

        QList<ArrayDimension> localDimensions;
        QList<bool> explicitStride;
        for (const int childIndex : node.children) {
            const auto &range = dwarf.nodes.at(childIndex);
            if (range.tag != DW_TAG_subrange_type) continue;

            ArrayDimension dimension;
            dimension.lowerBound = subrangeBound(
                dwarf, range, DW_AT_lower_bound,
                defaultArrayLowerBound(dwarf, node));
            const bool hasCount = dwarf.has(range, DW_AT_count);
            const bool hasUpper = dwarf.has(range, DW_AT_upper_bound);
            if (hasCount) {
                dimension.elementCount = dwarf.attrNumber(range, DW_AT_count);
                if (dimension.elementCount
                    && dimension.elementCount - 1
                        <= quint64(std::numeric_limits<qint64>::max())
                    && dimension.lowerBound
                        <= std::numeric_limits<qint64>::max()
                            - qint64(dimension.elementCount - 1)) {
                    dimension.upperBound = dimension.lowerBound
                        + qint64(dimension.elementCount - 1);
                }
                if (hasUpper) {
                    dimension.upperBound = subrangeBound(
                        dwarf, range, DW_AT_upper_bound, dimension.upperBound);
                    if (dimension.upperBound < dimension.lowerBound) {
                        dimension.elementCount = 0;
                    } else {
                        dimension.elementCount = quint64(dimension.upperBound)
                            - quint64(dimension.lowerBound) + 1;
                    }
                }
            } else if (hasUpper) {
                dimension.upperBound = subrangeBound(
                    dwarf, range, DW_AT_upper_bound, std::numeric_limits<qint64>::min());
                if (dimension.upperBound >= dimension.lowerBound)
                    dimension.elementCount = quint64(dimension.upperBound)
                        - quint64(dimension.lowerBound) + 1;
            }

            bool hasExplicitStride = false;
            if (dwarf.has(range, DW_AT_byte_stride)) {
                dimension.byteStride = dwarf.attrSignedNumber(range,
                    DW_AT_byte_stride);
                hasExplicitStride = true;
            } else if (dwarf.has(range, DW_AT_bit_stride)) {
                dimension.bitStride = dwarf.attrSignedNumber(range,
                    DW_AT_bit_stride);
                dimension.byteStride = dimension.bitStride % 8 == 0
                    ? dimension.bitStride / 8 : 0;
                hasExplicitStride = true;
            }
            localDimensions.append(dimension);
            explicitStride.append(hasExplicitStride);
        }

        const bool columnMajor = dwarf.has(node, DW_AT_ordering)
            ? dwarf.attrNumber(node, DW_AT_ordering) == DW_ORD_col_major
            : (node.unitIndex >= 0 && node.unitIndex < dwarf.units.size()
                && dwarf.units.at(node.unitIndex).defaultColumnMajor);

        // DW_AT_byte_stride/bit_stride on the array DIE describes the size of
        // each element type. For one-rank/nested arrays it applies to this
        // array's first dimension; for a multi-subrange array whose element is
        // scalar it applies to the fastest-moving dimension.
        const int arrayStrideDimension = element.dimensions.isEmpty()
            ? (columnMajor ? 0 : localDimensions.size() - 1) : 0;
        if (arrayStrideDimension >= 0
            && arrayStrideDimension < localDimensions.size()
            && !explicitStride.at(arrayStrideDimension)) {
            auto &dimension = localDimensions[arrayStrideDimension];
            if (dwarf.has(node, DW_AT_byte_stride)) {
                dimension.byteStride = dwarf.attrSignedNumber(node,
                    DW_AT_byte_stride);
                explicitStride[arrayStrideDimension] = true;
            } else if (dwarf.has(node, DW_AT_bit_stride)) {
                dimension.bitStride = dwarf.attrSignedNumber(node,
                    DW_AT_bit_stride);
                dimension.byteStride = dimension.bitStride % 8 == 0
                    ? dimension.bitStride / 8 : 0;
                explicitStride[arrayStrideDimension] = true;
            }
        }
        assignArrayStrides(&localDimensions, explicitStride, element.size,
                           columnMajor);

        result.dimensions = localDimensions;
        result.dimensions.append(element.dimensions);
        const quint64 declaredSize = dwarf.attrNumber(node, DW_AT_byte_size);
        if (declaredSize) result.size = declaredSize;
        else if (!localDimensions.isEmpty()
                 && !arrayExtent(localDimensions, element.size, &result.size))
            result.size = 0;
        else if (localDimensions.isEmpty()) result.size = 0;

        quint64 localCount = 0;
        if (checkedElementProduct(localDimensions, &localCount)) {
            const quint64 elementCount = element.dimensions.isEmpty()
                ? 1 : element.arrayElementCount;
            if (elementCount
                && checkedMultiply(localCount, elementCount,
                                   &result.arrayElementCount))
                result.arrayElementSize = strideMagnitude(
                    localDimensions.first().byteStride);
        }
        return result;
    }

    if (node.tag == DW_TAG_pointer_type) {
        result.kind = QStringLiteral("pointer");
        if (!result.size && node.unitIndex >= 0 && node.unitIndex < dwarf.units.size())
            result.size = dwarf.units.at(node.unitIndex).addressSize;
        if (!result.size) result.size = 4;
        result.readOnly = true; // Never infer a writable scalar or traverse a pointee.
    } else if (node.tag == DW_TAG_structure_type
               || node.tag == DW_TAG_class_type
               || node.tag == DW_TAG_union_type) {
        result.kind = QStringLiteral("struct");
    } else if (node.tag == DW_TAG_enumeration_type) {
        result.kind = QStringLiteral("enum");
    } else if (node.tag == DW_TAG_base_type) {
        result.kind = QStringLiteral("base");
    }
    result.scalarNode = nodeIndex;
    result.scalarKind = result.kind;
    result.scalarName = result.name;
    result.scalarSize = result.size;
    return result;
}

} // namespace

quint64 dwarfNodeKey(quint64 offset, bool isInfo) {
    return offsetKey(offset, isInfo);
}

bool DwarfImage::parse(const QString &path, QString *error) {
    nodes.clear();
    byOffset.clear();
    units.clear();

    const QByteArray encodedPath = QFile::encodeName(path);
    QByteArray truePath(4096, '\0');
    Dwarf_Debug dbg = nullptr;
    Dwarf_Error dwarfError = nullptr;
    const int initialized = dwarf_init_path(
        encodedPath.constData(), truePath.data(), unsigned(truePath.size()),
        DW_GROUPNUMBER_ANY, nullptr, nullptr, &dbg, &dwarfError);
    if (initialized != DW_DLV_OK) {
        if (error) *error = QStringLiteral("无法打开 ELF/DWARF：%1")
            .arg(takeDwarfError(dbg, dwarfError));
        if (dbg) dwarf_finish(dbg);
        return false;
    }

    try {
        bool ok = parseUnits(dbg, true, this, error);
        if (ok) ok = parseUnits(dbg, false, this, error);
        if (ok && nodes.isEmpty()) { if (error) *error = QStringLiteral("DWARF 中没有可读取的 DIE"); ok = false; }
        dwarf_finish(dbg); return ok;
    } catch (...) { dwarf_finish(dbg); throw; }
}

QString DwarfImage::attrString(const DwarfNode &node, quint64 name) const {
    const DwarfAttr attribute = node.attributes.value(name);
    return attribute.kind == DwarfAttr::String ? attribute.string : QString();
}

quint64 DwarfImage::attrNumber(const DwarfNode &node, quint64 name,
                               quint64 fallback) const {
    const DwarfAttr attribute = node.attributes.value(name);
    if (attribute.kind == DwarfAttr::Unsigned) return attribute.number;
    if (attribute.kind == DwarfAttr::Signed) return quint64(attribute.signedNumber);
    return fallback;
}

qint64 DwarfImage::attrSignedNumber(const DwarfNode &node, quint64 name,
                                   qint64 fallback) const {
    const DwarfAttr attribute = node.attributes.value(name);
    if (attribute.kind == DwarfAttr::Signed) return attribute.signedNumber;
    if (attribute.kind != DwarfAttr::Unsigned) return fallback;
    if (attribute.number <= quint64(std::numeric_limits<qint64>::max()))
        return qint64(attribute.number);
    if (attribute.bitWidth > 0 && attribute.bitWidth < 64) {
        const quint64 sign = quint64(1) << (attribute.bitWidth - 1);
        if (attribute.number & sign)
            return qint64(attribute.number | (~quint64(0) << attribute.bitWidth));
    }
    return qint64(attribute.number);
}

bool DwarfImage::has(const DwarfNode &node, quint64 name) const {
    return node.attributes.contains(name);
}

int DwarfImage::refNode(const DwarfNode &node, quint64 name) const {
    const DwarfAttr attribute = node.attributes.value(name);
    if (attribute.kind != DwarfAttr::Reference) return -1;
    return byOffset.value(dwarfNodeKey(attribute.number,
                                       attribute.referenceIsInfo), -1);
}

DwarfTypeInfo DwarfImage::typeInfo(int nodeIndex) const {
    QSet<int> visited;
    return describeType(*this, nodeIndex, &visited);
}

} // namespace vtc::memory_internal
