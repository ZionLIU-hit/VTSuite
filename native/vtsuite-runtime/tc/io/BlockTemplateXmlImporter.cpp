#include "io/BlockTemplateXmlImporter.h"
#include "core/OperationControl.h"

#include <QFile>
#include <QMap>
#include <QRegularExpression>
#include <QXmlStreamReader>
#include <cmath>

namespace vtc {
namespace {
struct Node {
    QString tag, text;
    QMap<QString, QString> attrs;
    QList<Node> children;
    qint64 line{};
    QString attr(const QString &key) const { return attrs.value(key); }
    const Node &child(const QString &name) const {
        for (const auto &c : children) if (c.tag == name) return c;
        static const Node empty;
        return empty;
    }
};

Node readNode(QXmlStreamReader &xml) {
    Node n; n.tag = xml.name().toString(); n.line = xml.lineNumber();
    for (const auto &a : xml.attributes()) n.attrs.insert(a.name().toString(), a.value().toString());
    while (!xml.atEnd()) {
        checkOperation();
        xml.readNext();
        if (xml.isEndElement()) break;
        if (xml.isCharacters()) n.text += xml.text();
        if (xml.isStartElement()) {
            // These are editor column templates, not actual parameter rows.
            if (xml.name() == u"SelectedTemplate" || xml.name() == u"ID") xml.skipCurrentElement();
            else n.children.append(readNode(xml));
        }
    }
    n.text = n.text.trimmed();
    return n;
}

void collect(const Node &n, const QString &tag, QList<const Node *> *out) {
    if (n.tag == tag) out->append(&n);
    for (const auto &c : n.children) collect(c, tag, out);
}

bool truth(const Node &n, const QString &key) { return n.attr(key).compare("true", Qt::CaseInsensitive) == 0; }
QString source(const Node &n) { return QStringLiteral("%1（XML 行 %2）").arg(n.attr("Name")).arg(n.line); }

QString dataType(const QString &code) {
    const QStringList types{"sint08", "uint08", "sint16", "uint16", "sint24", "uint24",
                            "sint32", "uint32", "sint48", "uint48", "sint64", "uint64", "float32", "float64"};
    bool ok = false; const int index = code.toInt(&ok);
    return ok && index >= 0 && index < types.size() ? types.at(index) : QString();
}

int bitWidth(const QString &code) {
    bool ok = false; const int value = code.toInt(&ok);
    // The supplied UI shows Bit1..Bit7 consecutively after Double. Later
    // numeric enum values are intentionally not inferred from display names.
    return ok && value >= 14 && value <= 20 ? value - 13 : 0;
}

QString view(const Node &row, const QStringList &names) {
    for (const auto &name : names)
        for (const auto &column : row.child("DataList").children)
            if (column.attr("Name") == name) {
                const QString value = column.child("Parameter").attr("ViewName").trimmed();
                if (!value.isEmpty()) return value;
            }
    return {};
}

const Node &parameter(const Node &row, const QString &type) {
    for (const auto &column : row.child("DataList").children) {
        const auto &p = column.child("Parameter");
        if (p.attr("type") == type) return p;
    }
    static const Node empty;
    return empty;
}

bool numericBytes(const QString &typeCode, const QString &text, QByteArray *out, QString *error) {
    FieldDefinition field; field.name = QStringLiteral("指令码"); field.inputType = dataType(typeCode);
    if (field.inputType.isEmpty()) { *error = QStringLiteral("尚未支持 DataType=%1 的位段编码").arg(typeCode); return false; }
    return CommandEncoder::encodeField(field, text, out, error);
}

bool finishCommand(CommandDefinition *command, QString *error) {
    command->generatorType = "normal";
    CommandDefinition normalized;
    if (!CommandCatalog::fromJson(CommandCatalog::toJson(*command), &normalized, error)) return false;
    QJsonObject sample;
    for (const auto &field : normalized.fields)
        sample.insert(field.name, field.inputOptions.isEmpty() ? QJsonValue(0)
            : field.inputOptions.first().toObject().value("label"));
    const auto preview = CommandEncoder().preview(normalized, sample, {});
    if (!preview.ok) { *error = QStringLiteral("现有报文格式无法生成：%1").arg(preview.errorMessage); return false; }
    *command = normalized;
    return true;
}

bool parseField(const Node &row, FieldDefinition *field, QString *error) {
    field->name = view(row, {"参数名称", "名称", "符号", "指令名称"});
    if (field->name.isEmpty()) {
        field->name = QStringLiteral("未命名参数_行%1").arg(row.line);
        field->metadata.insert("source_name_missing", true);
    }
    const auto &type = parameter(row, "ParameterDataType");
    field->inputType = dataType(type.attr("DataType"));
    if (field->inputType.isEmpty()) { *error = QStringLiteral("参数“%1”的 DataType=%2 位段编号尚未确认").arg(field->name, type.attr("DataType")); return false; }
    field->outputType = field->inputType;
    field->unit = view(row, {"量纲"});
    const QString meaning = view(row, {"物理意义", "消息含义"});
    const QString note = view(row, {"备注"});
    field->remark = meaning + (!meaning.isEmpty() && !note.isEmpty() ? QStringLiteral("；") : QString()) + note;
    if (field->metadata.value("source_name_missing").toBool()) {
        if (!field->remark.isEmpty()) field->remark += QStringLiteral("；");
        field->remark += QStringLiteral("源 XML 未提供参数名称，请核对字段含义");
    }
    const auto &equivalent = parameter(row, "ParameterEquivalent");
    if (!equivalent.tag.isEmpty()) {
        bool ok = false; field->scale = equivalent.child("Equivalent").text.toDouble(&ok);
        if (!ok || !std::isfinite(field->scale)) { *error = QStringLiteral("参数“%1”的当量无效").arg(field->name); return false; }
    }
    const auto &physic = parameter(row, "ParameterPhysic");
    for (const auto &item : physic.child("PhysicList").children) {
        field->inputOptions.append(QJsonObject{{"label", item.attr("Name")}, {"value", item.attr("Value")}});
    }
    if (truth(physic, "IsComputeByBit")) {
        field->inputOptions = {};
        field->inputType = QStringLiteral("按位编辑");
        int index = 0;
        for (const auto &bit : physic.child("PhysicBitList").children) {
            bool lowOk = false, highOk = false;
            const int low = bit.attr("StartBit").toInt(&lowOk), high = bit.attr("EndBit").toInt(&highOk);
            if (!lowOk || !highOk || low > high) { *error = QStringLiteral("参数“%1”的位范围无效").arg(field->name); return false; }
            QJsonArray options;
            for (const auto &option : bit.child("PhysicList").children)
                options.append(QJsonObject{{"label", option.attr("Name")}, {"value", option.attr("Value")}});
            field->bitItems.append(QJsonObject{{"name", QStringLiteral("位段%1").arg(++index)},
                {"low_bit", low}, {"high_bit", high}, {"options", options}});
        }
        QString width = field->outputType; width.remove("uint"); width.remove("sint");
        if (!validateBitItems(field->bitItems, width.toInt(), error)) return false;
    }
    const QString originalValue = parameter(row, "ParameterValue").child("Value").text;
    if (!qFuzzyCompare(field->scale, 1.0)) {
        if (!field->remark.isEmpty()) field->remark += QStringLiteral("；");
        field->remark += QStringLiteral("编码当量：输入值 × %1").arg(field->scale, 0, 'g', 15);
    }
    if (!originalValue.isEmpty()) field->metadata.insert("source_value", originalValue);
    field->metadata.insert("source_line", row.line);
    return true;
}

bool convert(const Node &block, CommandDefinition *command, QString *error) {
    const auto fail = [error](const QString &message) { *error = message; return false; };
    QList<const Node *> models, pages;
    collect(block, "ModelBase", &models); collect(block, "DataPage", &pages);
    for (const auto *model : models) {
        if (model != &block && model->attr("type") == "DataBlock")
            return fail(QStringLiteral("包含嵌套报文块，本版暂不转换其独立包头/校验"));
        if (!model->child("Endian").text.isEmpty() && model->child("Endian").text != "0")
            return fail(QStringLiteral("尚未确认的字节序设置"));
    }
    if (pages.size() != 1) return fail(QStringLiteral("需要一个明确的参数页，实际为 %1 页").arg(pages.size()));
    const auto &headers = block.child("Header").child("Parameters").children;
    if (headers.size() != 3 && headers.size() != 5)
        return fail(QStringLiteral("自定义包头尚不能映射为标准星上格式"));
    if (headers[0].attr("DataType") != "3" || headers[1].attr("DataType") != "3"
        || headers[0].attr("DataHeaderEnum") != "1" || headers[1].attr("DataHeaderEnum") != "1"
        || headers[2].attr("DataHeaderEnum") != "2" || headers[2].attr("DataType") != "3"
        || headers[2].attr("Equivalent") != "1")
        return fail(QStringLiteral("包头不是标准包识别/序列控制/自动包长结构"));
    command->packetId.clear(); command->packetControl.clear();
    if (!numericBytes("3", headers[0].attr("Value"), &command->packetId, error)
        || !numericBytes("3", headers[1].attr("Value"), &command->packetControl, error)) return false;
    const auto &tail = block.child("Tail");
    if (truth(tail, "IsFiexdBytes") || !truth(tail, "IsCheckout") || tail.attr("CheckoutOpreate") != "0"
        || tail.attr("RightOffset") != "0" || tail.attr("LeftOffset") != (headers.size() == 5 ? "2" : "0"))
        return fail(QStringLiteral("尾部填充或校验范围不符合现有标准报文规则"));
    const auto &rows = pages.first()->child("Parameters").children;
    if (rows.isEmpty()) return fail(QStringLiteral("参数页为空"));
    const QString rowType = rows.first().attr("type");
    for (const auto &row : rows) if (row.attr("type") != rowType)
        return fail(QStringLiteral("参数页混用了不同的模板类型"));
    int bodyLength = -1;
    if (headers.size() == 5) {
        if (headers[3].attr("DataType") != "1" || headers[3].attr("DataHeaderEnum") != "1"
            || headers[4].attr("DataType") != "1" || headers[4].attr("DataHeaderEnum") != "2"
            || headers[4].attr("Equivalent") != "1") return fail(QStringLiteral("块类型/有效长度字段不能映射"));
        QByteArray type; if (!numericBytes("1", headers[3].attr("Value"), &type, error)) return false;
        command->packetType = quint8(type[0]);
    }
    if (rowType == "OrderParameterTemplate") {
        if (headers.size() == 5 && truth(block, "IsFiexdBytes"))
            return fail(QStringLiteral("带独立块类型的组合指令含额外填充规则"));
        FieldDefinition selection; selection.name = QStringLiteral("指令组合");
        selection.inputType = QStringLiteral("指令组合"); selection.outputType = QStringLiteral("值");
        selection.remark = QStringLiteral("选择 XML 中已定义的操作，通道和指令字随选项一起编码。");
        QSet<QString> labels;
        for (const auto &row : rows) {
            QByteArray bytes;
            for (const auto &part : row.child("DescribleList").children) {
                if (truth(part, "IsAutoIncrement")) return fail(QStringLiteral("组合指令含未确认的自动递增码"));
                if (!numericBytes(part.attr("DataType"), part.child("Value").text, &bytes, error)) return false;
            }
            if (bytes.isEmpty() || (headers.size() == 3 && bytes.size() < 3))
                return fail(QStringLiteral("组合指令缺少块类型、有效长度或内容"));
            if (headers.size() == 3 && selection.inputOptions.isEmpty()) command->packetType = quint8(bytes[0]);
            if (headers.size() == 3 && quint8(bytes[0]) != command->packetType)
                return fail(QStringLiteral("组合项包含不同块类型"));
            const int effective = headers.size() == 3 ? quint8(bytes[1]) : bytes.size();
            QByteArray body = headers.size() == 3 ? bytes.mid(2) : bytes;
            if (body.size() > effective) return fail(QStringLiteral("组合内容超过其声明的有效长度"));
            if (body.size() < effective) {
                if (!truth(block, "IsFiexdBytes")) return fail(QStringLiteral("组合长度不足且没有填充规则"));
                bool ok = false; const int fill = block.attr("FiexdByte").toInt(&ok);
                if (!ok || fill < 0 || fill > 255) return fail(QStringLiteral("填充字节无效"));
                body.append(QByteArray(effective - body.size(), char(fill)));
            }
            QString label = view(row, {"指令名称", "名称"});
            if (label.isEmpty()) return fail(QStringLiteral("组合项缺少操作名称"));
            if (labels.contains(label)) label += QStringLiteral(" [%1]").arg(CommandEncoder::hex(bytes));
            if (labels.contains(label)) label += QStringLiteral("（行 %1）").arg(row.line);
            labels.insert(label);
            selection.inputOptions.append(QJsonObject{{"label", label}, {"value", CommandEncoder::hex(body)}});
        }
        command->fields.append(selection);
    } else if (rowType == "AllStructParameterTemplate") {
        int start = 0;
        if (headers.size() == 3) {
            if (rows.size() < 2 || view(rows[0], {"参数名称", "名称", "符号"}) != "块类型"
                || view(rows[1], {"参数名称", "名称", "符号"}) != "数据有效长度")
                return fail(QStringLiteral("参数结构没有明确的块类型和有效长度，不能按名称猜测"));
            QByteArray prefix;
            for (int i = 0; i < 2; ++i) {
                if (parameter(rows[i], "ParameterDataType").attr("DataType") != "1") return fail(QStringLiteral("块类型/有效长度必须为单字节"));
                if (!numericBytes("1", parameter(rows[i], "ParameterValue").child("Value").text, &prefix, error)) return false;
            }
            command->packetType = quint8(prefix[0]); bodyLength = quint8(prefix[1]); start = 2;
        }
        QHash<QString, int> names;
        for (int i = start; i < rows.size(); ++i) {
            FieldDefinition field; if (!parseField(rows[i], &field, error)) return false;
            const QString base = field.name; const int occurrence = ++names[base];
            if (occurrence > 1) field.name = QStringLiteral("%1_%2").arg(base).arg(occurrence);
            command->fields.append(field);
        }
        if (truth(block, "IsFiexdBytes")) {
            bool ok = false; const int fill = block.attr("FiexdByte").toInt(&ok);
            if (!ok || fill < 0 || fill > 255) return fail(QStringLiteral("填充字节无效"));
            command->fillByte = quint8(fill);
            if (block.attr("FiexdByteEnum") == "1" && fill == 170) command->autoReserve = true;
            else if (block.attr("FiexdByteEnum") == "0") {
                const int total = block.attr("FiexdByteLenth").toInt(&ok);
                if (!ok || total < (headers.size() == 3 ? 2 : 0)) return fail(QStringLiteral("固定内容长度无效"));
                command->fixedLength = true;
                command->fixedLengthBytes = total - (headers.size() == 3 ? 2 : 0) + 1;
            } else return fail(QStringLiteral("当前填充模式不能映射为定长/奇数字节填充"));
        }
        // Some standard struct packets explicitly include the reserved byte
        // in their effective length while listing only the business fields.
        int width = 0;
        for (const auto &field : command->fields) {
            QString t = resolvedOutputDataType(field); t.remove("Inv"); t.remove("uint"); t.remove("sint"); t.remove("float");
            width += t.toInt() / 8;
        }
        if (bodyLength >= 0 && !command->fixedLength && !command->autoReserve) {
            if (bodyLength == width + 1 && width % 2 == 0) command->autoReserve = true;
            else if (bodyLength != width) return fail(QStringLiteral("声明的有效长度 %1 与参数宽度 %2 不一致").arg(bodyLength).arg(width));
        }
    } else return fail(QStringLiteral("%1 尚需逐项参数模板支持，本版不按固定组合猜测").arg(rowType));
    command->generatorType = "normal";
    command->metadata = QJsonObject{{"source_format", "BlockTemplateConfig"}, {"source_line", block.line},
        {"source_name", block.attr("Name")}, {"source_id", block.attr("ID")}};
    return finishCommand(command, error);
}

struct PagePath {
    const Node *page{};
    QList<const Node *> blocks;
};

void findPages(const Node &node, QList<const Node *> blocks, QList<PagePath> *pages) {
    if (node.tag == "ModelBase" && node.attr("type") == "DataBlock") blocks.append(&node);
    if (node.tag == "DataPage") { pages->append({&node, blocks}); return; }
    for (const auto &child : node.children) findPages(child, blocks, pages);
}

struct WireField {
    FieldDefinition field;
    int offset{}, width{};
};
struct RangeRule {
    int output{}, start{}, end{}; // Byte offsets in the flattened data, end exclusive.
    bool checksum{};
};

// Only the source reader understands XML blocks. The result is a flat list of
// ordinary VTC fields, named length ranges and checksum ranges.
class PageCompiler {
public:
    PageCompiler(const PagePath &path, CommandDefinition *command, QString *error)
        : path_(path), command_(command), error_(error) {}

    bool compile() {
        if (path_.blocks.isEmpty()) return fail("没有标准星上包头");
        const auto &root = *path_.blocks.first();
        const auto &headers = root.child("Header").child("Parameters").children;
        if (headers.size() < 3 || headers[0].attr("DataType") != "3" || headers[1].attr("DataType") != "3"
            || headers[0].attr("DataHeaderEnum") != "1" || headers[1].attr("DataHeaderEnum") != "1"
            || headers[2].attr("DataHeaderEnum") != "2" || headers[2].attr("DataType") != "3")
            return fail("外层不是可复用的标准星上包头");
        command_->packetId.clear(); command_->packetControl.clear();
        if (!numericBytes("3", headers[0].attr("Value"), &command_->packetId, error_)
            || !numericBytes("3", headers[1].attr("Value"), &command_->packetControl, error_)) return false;
        if (!block(0)) return false;
        if (wire_.size() < 3 || wire_[0].offset != 0 || wire_[0].width != 1 || wire_[1].width != 1
            || wire_[0].field.inputMode != "fixed"
            || (wire_[1].field.inputType != "自动长度" && wire_[1].field.name != "数据有效长度"))
            return fail("内容开头无法映射为块类型和有效长度");
        QByteArray type;
        if (!CommandEncoder::encodeField(wire_[0].field, {}, &type, error_) || type.size() != 1) return false;
        command_->packetType = quint8(type[0]);
        // These two bytes belong to the existing standard encoder, rather
        // than being duplicated as editable parameters.
        const int removedLengthField = 1;
        QHash<QString, int> names;
        for (auto &wire : wire_) {
            QString base = wire.field.name.trimmed(); if (base.isEmpty()) base = "字段";
            const int count = ++names[base];
            wire.field.name = count == 1 ? base : QStringLiteral("%1_%2").arg(base).arg(count);
        }
        for (const auto &rule : rules_) {
            if (rule.output == removedLengthField) continue;
            if (rule.output < 2) return fail("计算字段与标准包头重叠");
            const int start = boundary(rule.start, false), end = boundary(rule.end, true);
            if (start < 2 || end < start) return fail(QStringLiteral("“%1”的字节范围 [%2,%3) 不能对应完整参数字段；需核对 XML 偏移与字段边界")
                .arg(wire_[rule.output].field.name).arg(rule.start).arg(rule.end));
            auto &field = wire_[rule.output].field;
            if (rule.checksum) {
                field.checksum.startField = wire_[start].field.name;
                field.checksum.endField = wire_[end].field.name;
            } else {
                field.computedLength.startField = wire_[start].field.name;
                field.computedLength.endField = wire_[end].field.name;
            }
        }
        command_->fields.clear(); command_->autoReserve = false; command_->fixedLength = false;
        for (int index = 2; index < wire_.size(); ++index) command_->fields.append(wire_[index].field);
        command_->metadata = QJsonObject{{"source_format", "BlockTemplateConfig"}, {"source_line", path_.page->line},
            {"source_name", path_.page->attr("Name")}, {"source_id", path_.page->attr("ID")},
            {"source_path", sourcePath()}, {"source_top", root.attr("Name")}, {"flattened_blocks", path_.blocks.size()}};
        command_->description = QStringLiteral("XML：%1").arg(sourcePath());
        return finishCommand(command_, error_);
    }

    QString sourcePath() const {
        QStringList names;
        for (const auto *block : path_.blocks)
            if (names.isEmpty() || names.last() != block->attr("Name")) names.append(block->attr("Name"));
        if (names.isEmpty() || names.last() != path_.page->attr("Name")) names.append(path_.page->attr("Name"));
        return names.join('/');
    }

private:
    bool fail(const QString &message) { *error_ = message; return false; }
    int add(FieldDefinition field, int width) {
        const int index = wire_.size(); wire_.append({std::move(field), position_, width}); position_ += width; return index;
    }
    bool constant(const QString &name, const QString &code, const QString &value) {
        QByteArray bytes; if (!numericBytes(code, value, &bytes, error_)) return false;
        FieldDefinition field; field.name = name; field.inputType = dataType(code); field.inputMode = "fixed";
        field.fixedValue = value; field.required = false; add(field, bytes.size()); return true;
    }
    bool fill(int count, const QString &value, const QString &name) {
        if (count <= 0) return true;
        bool ok = false; const int byte = value.toInt(&ok);
        if (!ok || byte < 0 || byte > 255 || count > 65535) return fail("填充字节或长度无效");
        FieldDefinition field; field.name = name; field.inputType = "原码"; field.inputMode = "fixed";
        field.fixedValue = CommandEncoder::hex(QByteArray(count, char(byte))); field.required = false;
        add(field, count); return true;
    }
    int boundary(int offset, bool end) const {
        for (int i = 0; i < wire_.size(); ++i)
            if (offset == wire_[i].offset + (end ? wire_[i].width : 0)) return i;
        return -1;
    }
    bool block(int depth) {
        const auto &node = *path_.blocks[depth];
        if (!node.child("Endian").text.isEmpty() && node.child("Endian").text != "0") return fail("字节序编号尚未确认");
        const auto &headers = node.child("Header").child("Parameters").children;
        QList<QPair<int, const Node *>> lengths;
        for (int i = depth == 0 ? 3 : 0; i < headers.size(); ++i) {
            const auto &header = headers[i];
            if (bitWidth(header.attr("DataType")) > 0) {
                quint64 value = 0; int bits = 0; QStringList names;
                do {
                    const auto &part = headers[i]; const int width = bitWidth(part.attr("DataType"));
                    if (width == 0) return fail(QStringLiteral("包头位段遇到尚未映射的 DataType=%1").arg(part.attr("DataType")));
                    if (part.attr("DataHeaderEnum") != "1" || bits + width > 64)
                        return fail("包头位段不能组合为固定整字节");
                    QString token = part.attr("Value"); bool ok = false;
                    const bool hex = token.startsWith("0x", Qt::CaseInsensitive);
                    const quint64 raw = (hex ? token.mid(2) : token).toULongLong(&ok, hex ? 16 : 10);
                    if (!ok || raw >= (quint64(1) << width)) return fail("包头位段数值越界");
                    value = (value << width) | raw; bits += width; names.append(part.attr("Name"));
                    if (bits % 8 == 0) break;
                    ++i;
                    if (i >= headers.size()) return fail("包头位段总宽度不是整字节");
                } while (true);
                QByteArray bytes; for (int shift = bits - 8; shift >= 0; shift -= 8) bytes.append(char(value >> shift));
                FieldDefinition packed; packed.name = names.join('/'); packed.inputType = "原码";
                packed.inputMode = "fixed"; packed.fixedValue = CommandEncoder::hex(bytes); packed.required = false;
                add(packed, bytes.size()); continue;
            }
            if (header.attr("DataHeaderEnum") == "1") {
                if (!constant(header.attr("Name"), header.attr("DataType"), header.attr("Value"))) return false;
            } else if (header.attr("DataHeaderEnum") == "2") {
                if (header.attr("Equivalent") != "1") return fail("自动长度使用了非字节单位当量");
                const QString type = dataType(header.attr("DataType"));
                if (type != "uint08" && type != "uint16" && type != "uint32") return fail("自动长度类型不支持");
                FieldDefinition field; field.name = header.attr("Name"); field.inputType = "自动长度"; field.required = false;
                field.computedLength.resultType = type == "uint08" ? "uint8" : type;
                field.computedLength.byteOrder = "big";
                lengths.append({add(field, type == "uint08" ? 1 : type == "uint16" ? 2 : 4), &header});
            } else return fail(QStringLiteral("包头生成模式 %1 尚未映射").arg(header.attr("DataHeaderEnum")));
        }
        const int dataStart = position_;
        if (depth + 1 < path_.blocks.size()) { if (!block(depth + 1)) return false; }
        else if (!page()) return false;
        if (truth(node, "IsFiexdBytes")) {
            const QString mode = node.attr("FiexdByteEnum");
            const int size = position_ - dataStart;
            int count = 0;
            if (mode == "0") {
                bool ok = false; const int target = node.attr("FiexdByteLenth").toInt(&ok);
                if (!ok || target < size) return fail(QStringLiteral("固定内容长度 %1 小于实际 %2 字节").arg(target).arg(size));
                count = target - size;
            } else if (mode == "1") count = size % 2 == 0 ? 1 : 0;
            else if (mode == "2") count = size % 2 == 1 ? 1 : 0;
            else return fail("内容填充模式尚未确认");
            if (!fill(count, node.attr("FiexdByte"), "内容填充")) return false;
        }
        const int dataEnd = position_;
        for (const auto &length : lengths) {
            const auto &header = *length.second;
            rules_.append({length.first, dataStart - header.attr("LeftOffset").toInt(),
                           dataEnd + header.attr("RightOffset").toInt(), false});
        }
        const auto &tail = node.child("Tail");
        if (depth == 0) {
            if (!truth(tail, "IsCheckout") || tail.attr("CheckoutOpreate") != "0"
                || truth(tail, "IsFiexdBytes") || tail.attr("RightOffset") != "0")
                return fail("外层尾部不能映射到标准一字节校验");
            const int start = dataStart - tail.attr("LeftOffset").toInt();
            // The existing standard checksum starts at the block type.
            if (start != 0) return fail("外层校验起点与标准块类型不一致");
            return true;
        }
        if (truth(tail, "IsCheckout")) {
            const QString algorithm = tail.attr("CheckoutOpreate");
            if (algorithm != "0" && algorithm != "13") return fail(QStringLiteral("内部校验 %1 尚未映射").arg(algorithm));
            FieldDefinition checksum; checksum.name = "内部校验"; checksum.inputType = "校验和"; checksum.required = false;
            checksum.checksum.algorithm = "sum"; checksum.checksum.resultType = algorithm == "0" ? "uint8" : "uint16";
            checksum.checksum.byteOrder = "big";
            const int output = add(checksum, algorithm == "0" ? 1 : 2);
            rules_.append({output, dataStart - tail.attr("LeftOffset").toInt(), dataEnd + tail.attr("RightOffset").toInt(), true});
        }
        if (truth(tail, "IsFiexdBytes")) return fail("内部尾部阶梯填充尚未映射");
        return true;
    }
    bool page() {
        const auto &rows = path_.page->child("Parameters").children;
        if (rows.isEmpty()) return fail("参数页为空");
        const QString type = rows.first().attr("type");
        for (const auto &row : rows) if (row.attr("type") != type) return fail("参数页混用模板类型");
        if (type == "OrderParameterTemplate") {
            FieldDefinition selection; selection.name = "指令组合"; selection.inputType = "指令组合";
            QSet<QString> names; int width = -1;
            for (const auto &row : rows) {
                QByteArray bytes;
                for (const auto &part : row.child("DescribleList").children) {
                    if (truth(part, "IsAutoIncrement")) return fail("指令码含自动递增，尚未映射");
                    if (!numericBytes(part.attr("DataType"), part.child("Value").text, &bytes, error_)) return false;
                }
                if (bytes.isEmpty() || (width >= 0 && bytes.size() != width)) return fail("组合编码宽度不一致");
                width = bytes.size(); QString name = view(row, {"指令名称", "名称", "消息含义", "参数名称"});
                if (name.isEmpty()) return fail("组合项没有名称");
                if (names.contains(name)) name += QStringLiteral(" [%1]").arg(CommandEncoder::hex(bytes));
                if (names.contains(name)) name += QStringLiteral("（行 %1）").arg(row.line);
                names.insert(name); selection.inputOptions.append(QJsonObject{{"label", name}, {"value", CommandEncoder::hex(bytes)}});
            }
            add(selection, width); return true;
        }
        if (type != "AllStructParameterTemplate") return fail(QStringLiteral("%1 的逐项参数选择尚未映射").arg(type));
        for (int i = 0; i < rows.size(); ++i) {
            const auto &row = rows[i]; FieldDefinition field;
            if (bitWidth(parameter(row, "ParameterDataType").attr("DataType")) > 0) {
                struct BitPart { FieldDefinition field; int width; };
                QList<BitPart> parts; int bits = 0;
                do {
                    Node scalar = rows[i];
                    const QString code = parameter(scalar, "ParameterDataType").attr("DataType");
                    const int width = bitWidth(code);
                    if (width == 0) return fail(QStringLiteral("参数位段遇到尚未映射的 DataType=%1").arg(code));
                    if (bits + width > 64) return fail("参数位段总宽度超过 64 bit");
                    for (auto &column : scalar.children) if (column.tag == "DataList")
                        for (auto &data : column.children) for (auto &p : data.children)
                            if (p.attr("type") == "ParameterDataType") p.attrs["DataType"] = "1";
                    FieldDefinition part; if (!parseField(scalar, &part, error_)) return false;
                    if (!qFuzzyCompare(part.scale, 1.0) || part.inputType == "按位编辑")
                        return fail("位段含独立当量或子位定义，尚未映射");
                    parts.append({part, width}); bits += width;
                    if (bits % 8 == 0) break;
                    ++i;
                    if (i >= rows.size()) return fail("参数位段总宽度不是整字节");
                } while (true);
                if (!QList<int>{8, 16, 24, 32, 48, 64}.contains(bits)) return fail("位段容器宽度暂不支持");
                FieldDefinition packed; packed.name = QStringLiteral("位段组合%1").arg(++bitGroup_);
                packed.inputType = "按位编辑"; packed.outputType = bits == 8 ? "uint08" : QStringLiteral("uint%1").arg(bits);
                QStringList names; int high = bits - 1;
                for (const auto &part : parts) {
                    packed.bitItems.append(QJsonObject{{"name", part.field.name}, {"high_bit", high},
                        {"low_bit", high - part.width + 1}, {"options", part.field.inputOptions}});
                    names.append(part.field.name); high -= part.width;
                }
                packed.remark = names.join("；"); packed.metadata.insert("source_line", row.line);
                if (!validateBitItems(packed.bitItems, bits, error_)) return false;
                add(packed, bits / 8); continue;
            }
            if (!parseField(row, &field, error_)) return false;
            // Explicit standard prefix rows are protocol shape, not business input.
            if (position_ == 0 && field.name == "块类型") {
                if (!constant(field.name, "1", parameter(row, "ParameterValue").child("Value").text)) return false;
                continue;
            }
            if (position_ == 1 && field.name == "数据有效长度") {
                FieldDefinition length; length.name = field.name; length.inputType = "自动长度";
                add(length, 1); continue;
            }
            QString wireType = resolvedOutputDataType(field); wireType.remove("Inv");
            const auto match = QRegularExpression("(?:uint|sint|float)([0-9]+)").match(wireType);
            if (!match.hasMatch()) return fail("参数编码宽度不明确");
            const QString literal = parameter(row, "ParameterValue").child("Value").text;
            if (!literal.isEmpty() && field.inputOptions.isEmpty()
                && field.inputType != "按位编辑"
                && QStringList{"指令ID", "指令码", "填充", "填充字节"}.contains(field.name)) {
                field.inputMode = "fixed"; field.fixedValue = literal; field.required = false;
            }
            add(field, match.captured(1).toInt() / 8);
        }
        return true;
    }
    const PagePath &path_;
    CommandDefinition *command_;
    QString *error_;
    QList<WireField> wire_;
    QList<RangeRule> rules_;
    int position_{};
    int bitGroup_{};
};
}

bool importBlockTemplateXml(const QString &path, LegacyProtocolXmlImportResult *result, QString *error) {
    result->commands.clear(); result->warnings.clear();
    QFile file(path); if (!file.open(QIODevice::ReadOnly)) { *error = file.errorString(); return false; }
    QXmlStreamReader xml(&file);
    if (!xml.readNextStartElement() || xml.name() != u"BlockTemplateConfig") { *error = "XML 根节点必须是 BlockTemplateConfig"; return false; }
    QSet<QString> used; int index = 0, total = 0, complete = 0, partial = 0, totalPages = 0, convertedPages = 0;
    while (xml.readNextStartElement()) {
        if (xml.name() != u"DataBlockList") { xml.skipCurrentElement(); continue; }
        while (xml.readNextStartElement()) {
            const Node block = readNode(xml); ++total; ++index;
            CommandDefinition command; command.name = block.attr("Name"); command.category = "TW2遥控";
            static const QRegularExpression identity(QStringLiteral("^(TCKR[0-9A-F]+|TC[0-9A-F]+)(?:[\\s_]*)(.*)$"));
            const auto match = identity.match(command.name);
            command.commandId = match.hasMatch() ? match.captured(1) : QStringLiteral("TW2_%1").arg(index, 3, 10, QChar('0'));
            if (match.hasMatch() && !match.captured(2).isEmpty()) command.name = match.captured(2);
            const QString base = command.commandId; int suffix = 2;
            while (used.contains(command.commandId)) command.commandId = base + QStringLiteral("_%1").arg(suffix++);
            QList<PagePath> pages; findPages(block, {}, &pages); totalPages += pages.size();
            QString reason;
            if (convert(block, &command, &reason)) {
                used.insert(command.commandId); result->commands.append(command); ++complete; convertedPages += pages.size();
                continue;
            }
            if (pages.isEmpty()) { result->warnings.append(QStringLiteral("未导入 %1：%2").arg(source(block), reason)); continue; }
            int accepted = 0, pageIndex = 0;
            for (const auto &path : pages) {
                ++pageIndex;
                CommandDefinition leaf;
                leaf.commandId = QStringLiteral("%1_P%2").arg(command.commandId).arg(pageIndex, 3, 10, QChar('0'));
                leaf.name = path.blocks.size() > 1 ? path.blocks.last()->attr("Name") : path.page->attr("Name");
                if (!leaf.name.endsWith(path.page->attr("Name"))) leaf.name += " / " + path.page->attr("Name");
                leaf.category = QStringLiteral("TW2遥控/%1").arg(block.attr("Name"));
                for (int depth = 1; depth + 1 < path.blocks.size(); ++depth)
                    leaf.category += "/" + path.blocks[depth]->attr("Name");
                QString detail;
                PageCompiler compiler(path, &leaf, &detail);
                if (!compiler.compile()) {
                    result->warnings.append(QStringLiteral("未导入 %1（XML 行 %2）：%3")
                        .arg(compiler.sourcePath()).arg(path.page->line).arg(detail));
                    continue;
                }
                used.insert(leaf.commandId); result->commands.append(leaf); ++accepted; ++convertedPages;
                for (const auto &field : leaf.fields)
                    if (field.metadata.value("source_name_missing").toBool())
                        result->warnings.append(QStringLiteral("已导入 %1：%2 使用临时名称，需核对含义")
                            .arg(compiler.sourcePath(), field.name));
            }
            if (accepted == pages.size()) ++complete;
            else if (accepted > 0) ++partial;
        }
    }
    if (xml.hasError()) { result->commands.clear(); *error = QStringLiteral("XML 行 %1：%2").arg(xml.lineNumber()).arg(xml.errorString()); return false; }
    if (result->commands.isEmpty()) { *error = QStringLiteral("没有可映射到现有 VTC 格式的协议。\n") + result->warnings.join('\n'); return false; }
    result->warnings.prepend(QStringLiteral("BlockTemplateConfig：共 %1 个顶层项目，完整转换 %2、部分转换 %3、未转换 %4；参数页转换 %5/%6，生成 %7 条可用协议。标准包长/有效长度使用 VTC 现有规则。")
        .arg(total).arg(complete).arg(partial).arg(total - complete - partial).arg(convertedPages).arg(totalPages).arg(result->commands.size()));
    return true;
}
}
