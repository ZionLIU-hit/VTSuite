#include "ProtocolDocxExporter.h"

#include <QFile>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSaveFile>
#include <QMap>
#include <zlib.h>
#include <QResource>

static void initializeProtocolTemplate() { Q_INIT_RESOURCE(protocol_templates); }

namespace vtc {
namespace {

QString esc(QString value) { value.replace('&', "&amp;"); value.replace('<', "&lt;"); value.replace('>', "&gt;"); value.replace('"', "&quot;"); value.replace('\'', "&apos;"); return value; }
QString jsonText(const QJsonValue &value) {
    if (value.isUndefined() || value.isNull()) return {};
    if (value.isString()) return value.toString();
    if (value.isBool()) return value.toBool() ? QStringLiteral("是") : QStringLiteral("否");
    if (value.isDouble()) return QString::number(value.toDouble(), 'g', 15);
    return value.isArray()
        ? QString::fromUtf8(QJsonDocument(value.toArray()).toJson(QJsonDocument::Compact))
        : QString::fromUtf8(QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact));
}
QString para(const QString &text, int size, bool bold = false) { return QStringLiteral("<w:p><w:r><w:rPr>%1<w:sz w:val=\"%2\"/></w:rPr><w:t xml:space=\"preserve\">%3</w:t></w:r></w:p>").arg(bold ? QStringLiteral("<w:b/>") : QString(), QString::number(size), esc(text)); }
QString headingPara(const QString &text, const QString &style, int size) {
    return QStringLiteral("<w:p><w:pPr><w:pStyle w:val=\"%1\"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val=\"%2\"/></w:rPr><w:t xml:space=\"preserve\">%3</w:t></w:r></w:p>")
        .arg(style, QString::number(size), esc(text));
}
QString cell(const QString &text, int width, bool header = false) {
    const QString margin = [](int vertical) {
        return QStringLiteral("<w:tcMar><w:top w:w=\"%1\" w:type=\"dxa\"/><w:left w:w=\"100\" w:type=\"dxa\"/><w:bottom w:w=\"%1\" w:type=\"dxa\"/><w:right w:w=\"100\" w:type=\"dxa\"/></w:tcMar>").arg(vertical);
    }(header ? 80 : 60);
    const QString props = (header ? QStringLiteral("<w:shd w:fill=\"D9EAF7\"/>") : QString()) + margin;
    return QStringLiteral("<w:tc><w:tcPr><w:tcW w:w=\"%1\" w:type=\"dxa\"/>%2</w:tcPr><w:p><w:r><w:rPr>%3</w:rPr><w:t xml:space=\"preserve\">%4</w:t></w:r></w:p></w:tc>").arg(QString::number(width), props, header ? QStringLiteral("<w:b/>") : QString(), esc(text));
}
QString table(const QStringList &headers, const QList<QStringList> &rows, const QList<int> &widths) {
    QString out = QStringLiteral("<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/><w:tblW w:w=\"9600\" w:type=\"dxa\"/><w:tblLayout w:type=\"fixed\"/></w:tblPr><w:tblGrid>");
    for (int width : widths) out += QStringLiteral("<w:gridCol w:w=\"%1\"/>").arg(width);
    out += QStringLiteral("</w:tblGrid><w:tr><w:trPr><w:tblHeader/></w:trPr>");
    for (int i = 0; i < headers.size(); ++i) out += cell(headers.at(i), widths.value(i, 1200), true);
    out += QStringLiteral("</w:tr>");
    for (const QStringList &row : rows) { out += QStringLiteral("<w:tr>"); for (int i = 0; i < headers.size(); ++i) out += cell(row.value(i), widths.value(i, 1200)); out += QStringLiteral("</w:tr>"); }
    return out + QStringLiteral("</w:tbl>");
}
int fieldWidth(const FieldDefinition &field) {
    const QString type = resolvedOutputDataType(field).toLower();
    if (type == QStringLiteral("值")) { QString raw = resolvedOutputValue(field).toString(); raw.remove(QRegularExpression(QStringLiteral("\\s|0x"), QRegularExpression::CaseInsensitiveOption)); return raw.size() >= 2 && raw.size() % 2 == 0 ? raw.size() / 2 : 1; }
    if (type == QStringLiteral("uint08") || type == QStringLiteral("sint08")) return 1;
    if (type == QStringLiteral("uint24") || type == QStringLiteral("sint24") || type == QStringLiteral("uint24inv") || type == QStringLiteral("sint24inv")) return 3;
    if (type == QStringLiteral("uint48") || type == QStringLiteral("sint48") || type == QStringLiteral("uint48inv") || type == QStringLiteral("sint48inv")) return 6;
    if (type == QStringLiteral("uint16") || type == QStringLiteral("sint16") || type == QStringLiteral("uint16inv") || type == QStringLiteral("sint16inv")) return 2;
    if (type == QStringLiteral("uint32") || type == QStringLiteral("sint32") || type == QStringLiteral("float32") || type == QStringLiteral("uint32inv") || type == QStringLiteral("sint32inv") || type == QStringLiteral("float32inv")) return 4;
    if (type == QStringLiteral("uint64") || type == QStringLiteral("sint64") || type == QStringLiteral("float64") || type == QStringLiteral("uint64inv") || type == QStringLiteral("sint64inv") || type == QStringLiteral("float64inv")) return 8;
    return 1;
}
QString hexByte(quint64 value) {
    return QStringLiteral("0x") + QString::number(value & 0xff, 16).rightJustified(2, QLatin1Char('0')).toUpper();
}
QString hexNumber(const QJsonValue &value) {
    if (value.isDouble()) return QStringLiteral("0x") + QString::number(quint64(value.toDouble()), 16).toUpper();
    const QString text = value.toString().trimmed(); bool ok = false; const quint64 number = text.toULongLong(&ok, 0); return ok ? QStringLiteral("0x") + QString::number(number, 16).toUpper() : text;
}
QString fieldContent(const FieldDefinition &field) {
    if (resolvedInputDataType(field) == QStringLiteral("自动长度")) return QStringLiteral("自动长度：%1 → %2（包含两端，按 wire bytes 计算；%3 %4）")
        .arg(field.computedLength.startField, field.computedLength.endField, field.computedLength.resultType, field.computedLength.byteOrder);
    if (field.inputMode == QStringLiteral("fixed")) return hexNumber(field.fixedValue);
    const QString fieldName = field.name.toLower();
    const bool isPaddingField = fieldName.contains(QStringLiteral("填充")) || fieldName.contains(QStringLiteral("保留")) || fieldName.contains(QStringLiteral("fill")) || fieldName.contains(QStringLiteral("reserve"));
    if (isPaddingField && !resolvedInputValue(field).isUndefined() && !resolvedInputValue(field).isNull()) return hexNumber(resolvedInputValue(field));
    QStringList parts;
    for (const auto &option : resolvedInputOptions(field)) {
        QString label;
        QJsonValue optionValue;
        if (option.isObject()) {
            const auto object = option.toObject();
            label = object.value(QStringLiteral("label")).toString(object.value(QStringLiteral("name")).toString());
            optionValue = object.value(QStringLiteral("value"));
        } else {
            const QString raw = option.toString();
            label = raw;
            for (const QString &separator : {QStringLiteral("//"), QStringLiteral(":"), QStringLiteral("：")}) {
                const int index = raw.indexOf(separator);
                if (index < 0) continue;
                optionValue = raw.left(index).trimmed();
                label = raw.mid(index + separator.size()).trimmed();
                break;
            }
        }
        if (!label.isEmpty()) parts << QStringLiteral("%1：%2").arg(hexNumber(optionValue), label);
    }
    if (!parts.isEmpty()) return parts.join(QStringLiteral("；")) + QStringLiteral("；其他：不响应该指令");
    if (!resolvedRemark(field).trimmed().isEmpty()) return resolvedRemark(field).trimmed();
    const QString defaultValue = jsonText(resolvedInputValue(field)); if (!defaultValue.isEmpty()) return field.unit.isEmpty() ? defaultValue : defaultValue + QStringLiteral(" ") + field.unit;
    return field.unit;
}
QString byteRange(int first, int width) { return width <= 1 ? QStringLiteral("第%1字节").arg(first) : QStringLiteral("第%1-%2字节").arg(first).arg(first + width - 1); }
bool transportPaddingRequired(const CommandDefinition &command) {
    if (!command.autoReserve || command.fixedLength) return false;
    int total = 0;
    if (command.generatorType == QStringLiteral("memory_write")) {
        int fixedBytes = 0;
        int countWidth = 0;
        int unitWidth = 0;
        bool hasAddress = false;
        bool hasData = false;
        for (const FieldDefinition &field : command.fields) {
            if (field.memoryRole == QStringLiteral("write_count")) countWidth = fieldWidth(field);
            else if (field.memoryRole == QStringLiteral("write_address")) { unitWidth += fieldWidth(field); hasAddress = true; }
            else if (field.memoryRole == QStringLiteral("write_data")) { unitWidth += fieldWidth(field); hasData = true; }
            else fixedBytes += fieldWidth(field);
        }
        // A normal memory-write cell is address(4)+data(4), so its parity is
        // independent of N.  If a custom odd-width cell is used, the
        // transport padding depends on runtime N and is not documented here.
        if (hasAddress && hasData && unitWidth % 2 == 0) total = fixedBytes + countWidth;
        else return false;
    } else {
        for (const FieldDefinition &field : command.fields) total += fieldWidth(field);
    }
    return (total % 2) == 0;
}
QString detailForCommand(const CommandDefinition &command, const QString &number) {
    Q_UNUSED(number);
    QString heading = command.name;
    if (!command.commandId.isEmpty() && !command.name.contains(command.commandId, Qt::CaseInsensitive))
        heading += QStringLiteral("（ID：") + command.commandId + QStringLiteral("）");
    // The template uses numeric style IDs 30/2 for its multilevel heading
    // numbering. Reusing those styles makes Word's navigation pane recognize
    // the generated command headings and render 1.1.1, 1.1.2, ... itself.
    QString out = headingPara(heading, QStringLiteral("30"), 28);
    QList<QStringList> rows; rows.append({QStringLiteral("第1字节"), QStringLiteral("块类型"), hexByte(command.packetType)}); rows.append({QStringLiteral("第2字节"), QStringLiteral("数据有效长度"), QStringLiteral("自动计算（指令有效数据长度）")});
    int cursor = 3;
    for (const FieldDefinition &field : command.fields) { const int width = fieldWidth(field); QString meaning = field.name; if (!field.unit.isEmpty()) meaning += QStringLiteral("（") + field.unit + QStringLiteral("）"); QString content = fieldContent(field); if (width > 1) content = (resolvedOutputDataType(field).endsWith(QStringLiteral("Inv"), Qt::CaseInsensitive) ? QStringLiteral("小端：低字节在前，高字节在后；") : QStringLiteral("大端：高字节在前，低字节在后；")) + content; rows.append({byteRange(cursor, width), meaning, content}); cursor += width; }
    if (command.fixedLength) rows.append({QStringLiteral("固定长度"), QStringLiteral("固定总长度"), QString::number(command.fixedLengthBytes) + QStringLiteral(" 字节")});
    if (transportPaddingRequired(command)) { rows.append({byteRange(cursor, 1), QStringLiteral("总线补齐"), hexByte(0xAA)}); ++cursor; }
    rows.append({command.checksumBytes > 1 ? QStringLiteral("最后%1字节").arg(command.checksumBytes) : QStringLiteral("最后1字节"), QStringLiteral("校验和"), QStringLiteral("CheckSum")});
    return out + table({QStringLiteral("数据域"), QStringLiteral("含义"), QStringLiteral("内容")}, rows, {1900, 3300, 4400});
}
QString detailSection(const QList<CommandDefinition> &commands) {
    QMap<QString, QList<CommandDefinition>> byCategory; QStringList order;
    for (const CommandDefinition &command : commands) { if (command.binaryPassthrough) continue; const QString category = command.category.trimmed().isEmpty() ? QStringLiteral("未分类") : command.category; if (!byCategory.contains(category)) order << category; byCategory[category].append(command); }
    QString out; for (int categoryIndex = 0; categoryIndex < order.size(); ++categoryIndex) { Q_UNUSED(categoryIndex); const QString &category = order.at(categoryIndex); out += headingPara(category, QStringLiteral("2"), 30); const auto list = byCategory.value(category); for (const auto &command : list) out += detailForCommand(command, {}); }
    return out;
}

QString effectiveLengthExpression(const CommandDefinition &command, QString *remark) {
    if (remark) remark->clear();
    if (command.fixedLength) {
        // TCKR16's standard memory-write packet_len includes effective_len
        // and checksum; other fixed commands retain their legacy semantics.
        const bool memoryWritePacketLength = command.includeHeader
            && command.generatorType == QStringLiteral("memory_write");
        const int fixedOverhead = command.checksumBytes + (memoryWritePacketLength ? 1 : 0);
        if (command.fixedLengthBytes >= fixedOverhead)
            return QString::number(command.fixedLengthBytes - fixedOverhead);
    }

    const bool memoryWrite = command.generatorType == QStringLiteral("memory_write");
    if (memoryWrite) {
        const FieldDefinition *count = nullptr;
        const FieldDefinition *address = nullptr;
        const FieldDefinition *data = nullptr;
        int fixedBytes = 0;
        for (const auto &field : command.fields) {
            if (field.memoryRole == QStringLiteral("write_count")) count = &field;
            else if (field.memoryRole == QStringLiteral("write_address")) address = &field;
            else if (field.memoryRole == QStringLiteral("write_data")) data = &field;
            else fixedBytes += fieldWidth(field);
        }
        if (address && data) {
            const int countWidth = count ? fieldWidth(*count) : 0;
            const int unitWidth = fieldWidth(*address) + fieldWidth(*data);
            QString expression = QString::number(fixedBytes + countWidth);
            if (unitWidth > 0) expression += QStringLiteral(" + N×(%1+%2)").arg(fieldWidth(*address)).arg(fieldWidth(*data));
            if (remark) *remark = QStringLiteral("N为物理4字节数据单元数");
            if (transportPaddingRequired(command)) {
                expression += QStringLiteral(" + 1");
                if (remark) *remark += QStringLiteral("；总线奇偶补齐使用0xAA");
            }
            return expression.startsWith(QStringLiteral("0 + ")) ? expression.mid(4) : expression;
        }
    }

    int total = 0;
    for (const auto &field : command.fields) total += fieldWidth(field);
    if (transportPaddingRequired(command)) {
        ++total;
        if (remark) *remark = QStringLiteral("总线奇偶补齐使用0xAA");
    }
    return QString::number(total);
}

QString packetLengthExpression(const QString &expression, int checksumBytes) {
    bool ok = false;
    const int numeric = expression.toInt(&ok);
    const int overhead = qMax(0, checksumBytes) + 1;
    return ok ? QString::number(numeric + overhead) : expression + QStringLiteral(" + %1").arg(overhead);
}

QString dataDomainRows(const QList<CommandDefinition> &commands) {
    const QList<int> widths{2463, 851, 2552, 816, 890, 1132};
    QString out;
    for (const auto &command : commands) {
        if (command.binaryPassthrough) continue;
        QString remark;
        const QString effective = effectiveLengthExpression(command, &remark);
        if (remark.isEmpty()) remark = command.category;
        out += QStringLiteral("<w:tr>");
        out += cell(command.name, widths.at(0));
        out += cell(hexByte(command.packetType), widths.at(1));
        out += cell(command.description.isEmpty() ? QStringLiteral("-") : command.description, widths.at(2));
        out += cell(packetLengthExpression(effective, command.checksumBytes), widths.at(3));
        out += cell(effective, widths.at(4));
        out += cell(remark, widths.at(5));
        out += QStringLiteral("</w:tr>");
    }
    return out;
}

quint32 crc32(const QByteArray &data) { static quint32 table[256]; static bool init = false; if (!init) { for (quint32 n = 0; n < 256; ++n) { quint32 c = n; for (int k = 0; k < 8; ++k) c = c & 1 ? 0xEDB88320u ^ c >> 1 : c >> 1; table[n] = c; } init = true; } quint32 c = 0xFFFFFFFFu; for (uchar ch : data) c = table[(c ^ ch) & 255] ^ c >> 8; return c ^ 0xFFFFFFFFu; }
quint16 get16(const QByteArray &a, int p) { return quint16(uchar(a[p])) | quint16(uchar(a[p + 1]) << 8); }
quint32 get32(const QByteArray &a, int p) { return quint32(uchar(a[p])) | quint32(uchar(a[p + 1]) << 8) | quint32(uchar(a[p + 2]) << 16) | quint32(uchar(a[p + 3]) << 24); }
void put16(QByteArray &a, quint16 v) { a.append(char(v)); a.append(char(v >> 8)); }
void put32(QByteArray &a, quint32 v) { a.append(char(v)); a.append(char(v >> 8)); a.append(char(v >> 16)); a.append(char(v >> 24)); }
struct ZipEntry { QString name; QByteArray data; quint16 method; quint32 crc; quint32 size; quint16 flags{0x800}; quint16 modTime{0}; quint16 modDate{0x0021}; };
QByteArray inflateRaw(const QByteArray &raw, int expectedSize) { QByteArray output(qMax(expectedSize, 1024), Qt::Uninitialized); z_stream stream{}; stream.next_in = reinterpret_cast<Bytef *>(const_cast<char *>(raw.constData())); stream.avail_in = uInt(raw.size()); if (inflateInit2(&stream, -MAX_WBITS) != Z_OK) return {}; int status = Z_OK; while (status == Z_OK) { const int old = int(stream.total_out); if (old == output.size()) output.resize(output.size() * 2); stream.next_out = reinterpret_cast<Bytef *>(output.data() + old); stream.avail_out = uInt(output.size() - old); status = inflate(&stream, Z_FINISH); if (status == Z_BUF_ERROR && stream.avail_out == 0) { output.resize(output.size() * 2); status = Z_OK; } } const int size = int(stream.total_out); inflateEnd(&stream); if (status != Z_STREAM_END) return {}; output.resize(size); return output; }
QByteArray deflateRaw(const QByteArray &plain) { QByteArray output(qMax(plain.size() / 2, 1024), Qt::Uninitialized); z_stream stream{}; stream.next_in = reinterpret_cast<Bytef *>(const_cast<char *>(plain.constData())); stream.avail_in = uInt(plain.size()); if (deflateInit2(&stream, Z_BEST_COMPRESSION, Z_DEFLATED, -MAX_WBITS, 8, Z_DEFAULT_STRATEGY) != Z_OK) return {}; int status = Z_OK; while (status == Z_OK) { const int old = int(stream.total_out); if (old == output.size()) output.resize(output.size() * 2); stream.next_out = reinterpret_cast<Bytef *>(output.data() + old); stream.avail_out = uInt(output.size() - old); status = deflate(&stream, Z_FINISH); if (status == Z_BUF_ERROR && stream.avail_out == 0) { output.resize(output.size() * 2); status = Z_OK; } } const int size = int(stream.total_out); deflateEnd(&stream); if (status != Z_STREAM_END) return {}; output.resize(size); return output; }
QList<ZipEntry> readZip(const QByteArray &zip, QString *error) { QList<ZipEntry> out; const int end = zip.lastIndexOf(QByteArray("PK\x05\x06")); if (end < 0 || end + 22 > zip.size()) { if (error) *error = QStringLiteral("DOCX 模板 ZIP 无效"); return {}; } const quint16 count = get16(zip, end + 10); int p = int(get32(zip, end + 16)); for (quint16 i = 0; i < count; ++i) { if (p + 46 > zip.size() || get32(zip, p) != 0x02014B50u) { if (error) *error = QStringLiteral("DOCX 中央目录无效"); return {}; } const quint16 method = get16(zip, p + 10), flags = get16(zip, p + 8), modTime = get16(zip, p + 12), modDate = get16(zip, p + 14), nameLen = get16(zip, p + 28), extraLen = get16(zip, p + 30), commentLen = get16(zip, p + 32); const quint32 crc = get32(zip, p + 16), compressed = get32(zip, p + 20), plain = get32(zip, p + 24), local = get32(zip, p + 42); const QString name = QString::fromUtf8(zip.constData() + p + 46, nameLen); const quint16 localNameLen = get16(zip, int(local) + 26), localExtraLen = get16(zip, int(local) + 28); const quint32 dataAt = local + 30u + localNameLen + localExtraLen; QByteArray data = zip.mid(int(dataAt), int(compressed)); if (name == QStringLiteral("word/document.xml") && method == 8) data = inflateRaw(data, int(plain)); ZipEntry entry{name, data, method, crc, plain}; entry.flags = flags; entry.modTime = modTime; entry.modDate = modDate; out.append(entry); p += 46 + nameLen + extraLen + commentLen; } return out; }
bool writeZip(const QList<ZipEntry> &source, const QByteArray &document, const QString &path, QString *error) { struct Central { QByteArray name; quint16 method, flags, modTime, modDate; quint32 crc, compressed, plain, offset; }; QByteArray output; QList<Central> central; constexpr quint16 dosTime = 0x0000; constexpr quint16 dosDate = 0x0021; for (const ZipEntry &item : source) { QByteArray data = item.data; quint16 method = item.method; quint32 crc = item.crc, plain = item.size; if (item.name == QStringLiteral("word/document.xml")) { data = deflateRaw(document); method = 8; crc = crc32(document); plain = document.size(); } const QByteArray name = item.name.toUtf8(); const quint16 flags = item.flags & ~quint16(0x0008); const quint16 modTime = item.modTime; const quint16 modDate = ((item.modDate & 0x001f) != 0 && ((item.modDate >> 5) & 0x000f) != 0) ? item.modDate : dosDate; const quint32 offset = output.size(); output.append("PK\x03\x04", 4); put16(output, 20); put16(output, flags); put16(output, method); put16(output, modTime); put16(output, modDate); put32(output, crc); put32(output, data.size()); put32(output, plain); put16(output, name.size()); put16(output, 0); output.append(name); output.append(data); central.append({name, method, flags, modTime, modDate, crc, quint32(data.size()), plain, offset}); } const quint32 offset = output.size(); for (const Central &entry : central) { output.append("PK\x01\x02", 4); put16(output, 20); put16(output, 20); put16(output, entry.flags); put16(output, entry.method); put16(output, entry.modTime); put16(output, entry.modDate); put32(output, entry.crc); put32(output, entry.compressed); put32(output, entry.plain); put16(output, entry.name.size()); put16(output, 0); put16(output, 0); put16(output, 0); put16(output, 0); put32(output, 0); put32(output, entry.offset); output.append(entry.name); } const quint32 size = output.size() - offset; output.append("PK\x05\x06", 4); put16(output, 0); put16(output, 0); put16(output, central.size()); put16(output, central.size()); put32(output, size); put32(output, offset); put16(output, 0); QSaveFile file(path); if (!file.open(QIODevice::WriteOnly) || file.write(output) != output.size() || !file.commit()) { if (error) *error = file.errorString(); return false; } return true; }
QByteArray templateBytes() { initializeProtocolTemplate(); QFile file(QStringLiteral(":/templates/upstream_protocol_template.docx")); return file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray(); }
}

bool ProtocolDocxExporter::exportCatalog(const QList<CommandDefinition> &commands, const QString &outputPath, QString *error) {
    const QByteArray templ = templateBytes(); if (templ.isEmpty()) { if (error) *error = QStringLiteral("未找到上行协议模板"); return false; }
    QString zipError; const QList<ZipEntry> entries = readZip(templ, &zipError); if (entries.isEmpty()) { if (error) *error = zipError; return false; }
    QByteArray document; for (const ZipEntry &entry : entries) if (entry.name == QStringLiteral("word/document.xml")) { document = entry.data; break; }
    if (document.isEmpty()) { if (error) *error = QStringLiteral("模板缺少 word/document.xml"); return false; }
    const QByteArray dataMarker("{{VTC_DATA_DOMAIN_ROWS}}");
    const int dataMarkerAt = document.indexOf(dataMarker);
    if (dataMarkerAt < 0 || document.indexOf(dataMarker, dataMarkerAt + dataMarker.size()) >= 0) {
        if (error) *error = QStringLiteral("模板必须包含唯一 {{VTC_DATA_DOMAIN_ROWS}} 占位符");
        return false;
    }
    int dataRowStart = document.lastIndexOf(QByteArray("<w:tr "), dataMarkerAt);
    if (dataRowStart < 0) dataRowStart = document.lastIndexOf(QByteArray("<w:tr>"), dataMarkerAt);
    const int dataTableEnd = document.indexOf(QByteArray("</w:tbl>"), dataMarkerAt);
    if (dataRowStart < 0 || dataTableEnd < 0) {
        if (error) *error = QStringLiteral("数据域表格占位符行无效");
        return false;
    }
    // Replace every template data row, not only the marker row. This keeps
    // the summary table identical to the selected protocol list.
    QByteArray modified = document.left(dataRowStart) + dataDomainRows(commands).toUtf8() + document.mid(dataTableEnd);

    const QByteArray detailMarker("{{VTC_COMMAND_DETAILS}}");
    const int markerAt = modified.indexOf(detailMarker);
    if (markerAt < 0 || modified.indexOf(detailMarker, markerAt + detailMarker.size()) >= 0) {
        if (error) *error = QStringLiteral("模板必须包含唯一 {{VTC_COMMAND_DETAILS}} 占位符");
        return false;
    }
    int paragraphStart = modified.lastIndexOf(QByteArray("<w:p "), markerAt);
    if (paragraphStart < 0) paragraphStart = modified.lastIndexOf(QByteArray("<w:p>"), markerAt);
    const int bodyEnd = modified.lastIndexOf(QByteArray("</w:body>"));
    if (paragraphStart < 0 || bodyEnd < paragraphStart) {
        if (error) *error = QStringLiteral("模板详细定义占位符段落无效");
        return false;
    }
    // The marker starts the generated detail section. Remove the template's
    // example commands all the way to the body end so they cannot be emitted
    // alongside the VTC definitions.
    modified = modified.left(paragraphStart) + detailSection(commands).toUtf8() + modified.mid(bodyEnd);
    return writeZip(entries, modified, outputPath, error);
}
}
