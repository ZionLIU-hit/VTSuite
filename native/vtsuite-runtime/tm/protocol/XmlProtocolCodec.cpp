#include "XmlProtocolCodec.h"

#include "LegacyXmlProtocolImporter.h"
#include "LegacyConversion.h"
#include "ProtocolImportDraft.h"
#include "ProtocolJsonCodec.h"
#include "TelemetryProtocolModel.h"
#include "Float32Padding.h"
#include "formula/FormulaEngine.h"

#include <QCryptographicHash>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QSaveFile>
#include <QRegularExpression>
#include <QSet>
#include <QTemporaryFile>
#include <QXmlStreamReader>
#include <QXmlStreamWriter>
#include <algorithm>
#include <limits>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

QString attribute(const QXmlStreamAttributes& attributes, const char* name)
{
    return attributes.value(QLatin1String(name)).toString().trimmed();
}

QString localName(const QString& name)
{
    const int separator = name.lastIndexOf(QLatin1Char(':'));
    return separator >= 0 ? name.mid(separator + 1) : name;
}

QJsonObject baseDefinition(const QXmlStreamAttributes& attributes)
{
    const QString type = attribute(attributes, "dataType");
    QString semanticType = attribute(attributes, "semanticType");
    if (semanticType.isEmpty())
        semanticType = type == QStringLiteral("Enum") ? QStringLiteral("Enum")
            : type == QStringLiteral("BitField") ? QStringLiteral("BitField")
            : QStringLiteral("Numeric");
    bool countOk = false;
    const int elementCount = attribute(attributes, "elementCount").toInt(&countOk);
    bool lengthOk = false;
    const qint64 elementLength = attribute(attributes, "elementLength").toLongLong(&lengthOk);
    bool streamBitOk = false;
    const int streamBit = attribute(attributes, "streamBit").toInt(&streamBitOk);
    bool bitLsbOk = false;
    const int bitLsb = attribute(attributes, "bitLsb").toInt(&bitLsbOk);
    bool bitWidthOk = false;
    const int bitWidth = attribute(attributes, "bitWidth").toInt(&bitWidthOk);
    const QString bitNumbering = attribute(attributes, "bitNumbering");
    QJsonObject definition{
        {QStringLiteral("id"), attribute(attributes, "id")},
        {QStringLiteral("name"), attribute(attributes, "name")},
        {QStringLiteral("subsystem"), attribute(attributes, "subsystem")},
        {QStringLiteral("dataType"), type},
        {QStringLiteral("rawFloatPaddingMode"), attribute(attributes, "rawFloatPaddingMode")},
        {QStringLiteral("semanticType"), semanticType},
        {QStringLiteral("engineeringType"), attribute(attributes, "engineeringType")},
        {QStringLiteral("unit"), attribute(attributes, "unit")},
        {QStringLiteral("sourceSymbol"), attribute(attributes, "sourceSymbol")},
        {QStringLiteral("signTelemetryId"), attribute(attributes, "signTelemetryId")},
        {QStringLiteral("enabled"), attribute(attributes, "enabled") != QStringLiteral("false")},
        {QStringLiteral("availability"), attribute(attributes, "availability").isEmpty()
            ? QStringLiteral("available") : attribute(attributes, "availability")},
        {QStringLiteral("streamPosition"), -1}, {QStringLiteral("streamBit"), streamBitOk ? streamBit : 7},
        {QStringLiteral("declaredLength"), -1},
        {QStringLiteral("elementCount"), countOk ? elementCount : 1},
        {QStringLiteral("elementLength"), lengthOk ? elementLength : -1},
        {QStringLiteral("enumMapping"), QJsonObject{}},
        {QStringLiteral("bitMapping"), QJsonObject{}},
        {QStringLiteral("bitLsb"), bitLsbOk ? bitLsb : 0},
        {QStringLiteral("bitWidth"), bitWidthOk ? bitWidth : 0},
        {QStringLiteral("bitFieldSigned"),
            attribute(attributes, "bitFieldSigned").compare(
                QStringLiteral("true"), Qt::CaseInsensitive) == 0
            || attribute(attributes, "signed").compare(
                QStringLiteral("true"), Qt::CaseInsensitive) == 0},
        {QStringLiteral("bitNumbering"), bitNumbering.isEmpty()
            ? QStringLiteral("Unspecified") : bitNumbering},
        {QStringLiteral("isDerivedBitField"), false}
    };
    for (const char* key : {"normalRange", "displayType", "sourceFunction", "sourceCoefficient"}) {
        const QString value = attribute(attributes, key);
        if (!value.isEmpty()) definition.insert(QLatin1String(key), value);
    }
    const auto extras = QJsonDocument::fromJson(attribute(attributes, "satelliteAttributes").toUtf8());
    if (extras.isObject()) definition.insert("satelliteAttributes", extras.object());
    for (const char* key : {"elementCount", "elementLength", "streamBit", "bitLsb", "bitWidth"}) {
        const QString text = attribute(attributes, key);
        bool ok = false;
        text.toLongLong(&ok);
        if (!text.isEmpty() && !ok) definition.insert(QLatin1String(key), text);
    }
    return definition;
}

int integerStorageBits(int bitWidth)
{
    if (bitWidth <= 8) return 8;
    if (bitWidth <= 16) return 16;
    if (bitWidth <= 32) return 32;
    return 64;
}

QString integerStorageType(bool signedValue, int bitWidth)
{
    const QString prefix = signedValue ? QStringLiteral("Int") : QStringLiteral("UInt");
    return prefix + QString::number(integerStorageBits(bitWidth));
}

void addIssue(QJsonArray* issues, const QString& severity, const QString& code,
              const QString& message, const QString& id = {},
              const QString& node = {}, const QString& attributeName = {},
              qint64 line = -1, qint64 column = -1)
{
    QJsonObject issue{{QStringLiteral("severity"), severity},
        {QStringLiteral("code"), code}, {QStringLiteral("field"), id},
        {QStringLiteral("telemetry_id"), id},
        {QStringLiteral("message"), message}};
    if (!node.isEmpty()) issue.insert(QStringLiteral("node"), node);
    if (!attributeName.isEmpty()) issue.insert(QStringLiteral("attribute"), attributeName);
    if (line >= 0) issue.insert(QStringLiteral("line"), line);
    if (column >= 0) issue.insert(QStringLiteral("column"), column);
    issues->append(issue);
}

bool parseLong(const QString& text, qint64* value)
{
    bool ok = false;
    const qint64 parsed = text.toLongLong(&ok);
    if (ok) *value = parsed;
    return ok;
}

bool parseInt(const QString& text, int* value)
{
    qint64 parsed = 0;
    if (!parseLong(text, &parsed) || parsed < std::numeric_limits<int>::min()
        || parsed > std::numeric_limits<int>::max()) return false;
    *value = static_cast<int>(parsed);
    return true;
}

bool parseDouble(const QString& text, double* value)
{
    bool ok = false;
    const double parsed = text.toDouble(&ok);
    if (ok) *value = parsed;
    return ok;
}

int fixedScalarByteLength(TelemetryDataType type)
{
    switch (type) {
    case TelemetryDataType::UInt8:
    case TelemetryDataType::Int8:
    case TelemetryDataType::UInt8Array:
    case TelemetryDataType::Int8Array:
    case TelemetryDataType::Boolean: return 1;
    case TelemetryDataType::UInt16:
    case TelemetryDataType::Int16:
    case TelemetryDataType::UInt16Array:
    case TelemetryDataType::Int16Array: return 2;
    case TelemetryDataType::UInt32:
    case TelemetryDataType::Int32:
    case TelemetryDataType::Float32:
    case TelemetryDataType::UInt32Array:
    case TelemetryDataType::Int32Array:
    case TelemetryDataType::Float32Array: return 4;
    case TelemetryDataType::UInt64:
    case TelemetryDataType::Int64:
    case TelemetryDataType::Float64:
    case TelemetryDataType::Float64Array: return 8;
    default: return -1;
    }
}

QJsonObject formulaObject(const QXmlStreamAttributes& attributes)
{
    QJsonObject formula{{QStringLiteral("type"), attribute(attributes, "type")},
                        {QStringLiteral("formulaId"), attribute(attributes, "formulaId")},
                        {QStringLiteral("expression"), attribute(attributes, "expression")},
                        {QStringLiteral("outputUnit"), attribute(attributes, "outputUnit")},
                        {QStringLiteral("missingPolicy"), attribute(attributes, "missingPolicy").isEmpty()
                            ? QStringLiteral("Invalid") : attribute(attributes, "missingPolicy")},
                        {QStringLiteral("maxAgeMs"), attribute(attributes, "maxAgeMs").isEmpty()
                            ? 100 : attribute(attributes, "maxAgeMs").toInt()},
                        {QStringLiteral("dependencies"), QJsonArray{}},
                        {QStringLiteral("parameters"), QJsonObject{}}};
    return formula;
}

// The visible Satellite tree is authoritative. A trailing standard XML
// processing instruction retains VTSuite-only properties (route IDs, typed
// formulas, precision, bindings, etc.) that a legacy reader can safely ignore.
constexpr auto satelliteExtension = "<?vtsuite-protocol-v1 ";
constexpr qsizetype maxSatelliteFile = 64 * 1024 * 1024;

bool validTag(const QString& key)
{
    static const QRegularExpression pattern(QStringLiteral(R"(^[\p{L}_][\p{L}\p{N}_.-]*$)"));
    return pattern.match(key).hasMatch();
}

void satelliteCondition(QXmlStreamWriter& xml, const QJsonObject& condition)
{
    const auto kind = condition.value("kind").toString();
    if (kind == "criterion") {
        xml.writeStartElement("Criterion");
        xml.writeTextElement("Tmpara", condition.value("telemetryId").toString());
        xml.writeTextElement("Operation", condition.value("operator").toString());
        xml.writeTextElement("Value", condition.value("value").toVariant().toString());
        xml.writeEndElement();
    } else if (kind == "any" || kind == "all") {
        xml.writeStartElement(kind == "all" ? "Anded" : "Ored");
        for (const auto child : condition.value("children").toArray())
            satelliteCondition(xml, child.toObject());
        xml.writeEndElement();
    }
}

int satelliteType(TelemetryDataType type)
{
    if (type == TelemetryDataType::Float32) return 3;
    if (type == TelemetryDataType::Float64) return 4;
    return ProtocolJsonCodec::dataTypeToString(type).startsWith("Int") ? 2 : 1;
}

void writeSatelliteFunction(QXmlStreamWriter& xml, const TelemetryDefinition& d, int type)
{
    auto function = d.sourceFunction;
    const auto attrs = d.satelliteAttributes;
    QJsonObject params = attrs.value("TmFuncParameters").toObject();
    const auto number = [](double v) { return QString::number(v, 'g', 17); };
    if (function.isEmpty()) {
        if (d.formula && !d.formula->expression.isEmpty()) {
            function = "FuncExpr";
            params = {{"Expression", d.formula->expression}};
        } else if (!d.signTelemetryId.isEmpty()) {
            function = "Func0017";
            params = {{"TMKxxx遥测", d.signTelemetryId}, {"角度当量系数k", number(d.scale.value_or(1))}};
        } else if (d.scale.value_or(1) != 1 || d.bias != 0) {
            function = "Func0010";
            params = {{"比例系数k", number(d.scale.value_or(1))}, {"偏移量b", number(d.bias)}};
        } else function = QStringLiteral("Func000%1").arg(type);
    } else if (function.startsWith("Func", Qt::CaseInsensitive)) {
        const int id = function.mid(4).toInt();
        if (id >= 1 && id <= 17 && d.availability != "conversion_unresolved")
            function = QStringLiteral("Func%1").arg(id, 4, 10, QLatin1Char('0'));
        const auto c = d.sourceCoefficient;
        const auto arguments = LegacyConversion::coefficientArguments(c);
        if (id >= 5 && id <= 8) {
            static const QStringList keys{"加数数组", "减数数组", "乘数数组", "除数数组"};
            params = {{keys[id - 5], c}};
        } else if ((id == 10 || id == 17) && arguments.size() == 2) {
            params = QJsonObject{{id == 10 ? "比例系数k" : "TMKxxx遥测", arguments.at(0)},
                                 {id == 10 ? "偏移量b" : "角度当量系数k", arguments.at(1)}};
        } else if (function == "FuncExpr") params = {{"Expression", c}};
        else if (d.availability == "conversion_unresolved") {
            const auto order = attrs.value("TmFuncOrder").toArray();
            if (!order.isEmpty() && order.size() == arguments.size()) {
                for (int i = 0; i < order.size(); ++i) params.insert(order.at(i).toString(), arguments.at(i));
            } else if (!c.isEmpty()) params = {{"Coeff", c}};
        } else if (params.isEmpty() && !c.isEmpty()) params = {{"Coeff", c}};
    }
    xml.writeStartElement("TmFunc");
    xml.writeAttribute("code", function);
    xml.writeAttribute("name", attrs.value("TmFuncName").toString(function));
    const auto order = attrs.value("TmFuncOrder").toArray();
    for (const auto item : order) {
        const auto key = item.toString();
        if (validTag(key) && params.contains(key)) xml.writeTextElement(key, params.take(key).toString());
    }
    for (auto it = params.constBegin(); it != params.constEnd(); ++it)
        if (validTag(it.key())) xml.writeTextElement(it.key(), it.value().toString());
    xml.writeEndElement();
}

void writeSatelliteField(QXmlStreamWriter& xml, const TelemetryDefinition& d)
{
    const bool little = d.endianness == Endianness::LittleEndian;
    xml.writeStartElement("Tmpara");
    xml.writeTextElement("Code", d.id);
    xml.writeTextElement("Name", d.name);
    xml.writeTextElement("Direction", little ? "LToH" : "HToL");
    xml.writeStartElement("Pos");
    int bits = 0;
    const auto pos = [&](qint64 byte, int bit = -1) {
        bits += bit < 0 ? 8 : 1;
        xml.writeTextElement("GetData", QString::number(byte) +
            (bit < 0 ? QString{} : "." + QString::number(bit)));
    };
    if (!d.positions.isEmpty()) {
        for (const auto& p : d.positions) pos(p.byteOffset, p.bit);
    } else if (d.streamPosition >= 0 && d.declaredLength > 0 && d.declaredLength <= 8) {
        if (d.bitWidth > 0 && d.bitWidth <= 64 && d.bitWidth != d.declaredLength * 8) {
            const int low = d.isDerivedBitField ? d.bitLsb
                : int(d.declaredLength * 8) - 7 + d.streamBit - d.bitWidth;
            for (int n = d.bitWidth - 1; n >= 0; --n) {
                const int index = low+n;
                pos(d.streamPosition + (little ? index / 8 : d.declaredLength - 1 - index / 8), index % 8);
            }
        } else {
            for (int n = 0; n < d.declaredLength; ++n)
                pos(d.streamPosition + (little ? d.declaredLength - 1 - n : n));
        }
    }
    xml.writeEndElement();
    xml.writeStartElement("Condition");
    satelliteCondition(xml, d.decodeCondition);
    xml.writeEndElement();
    const auto attrs = d.satelliteAttributes;
    const int type = satelliteType(d.dataType);
    static const QStringList inputs{"", "无符号整数", "补码整数", "单精度浮点数", "双精度浮点数"};
    static const QStringList outputs{"", "无符号整型", "补码整型", "单精度浮点型", "双精度浮点型"};
    xml.writeStartElement("InputType");
    xml.writeAttribute("name", inputs[type]);
    xml.writeAttribute("code", "format0" + QString::number(type));
    if (type == 2 && bits > 0) xml.writeTextElement("Signbit", QString::number(bits-1));
    xml.writeEndElement();
    xml.writeStartElement("Calibration");
    if (!attrs.value("CalibrationCode").toString().isEmpty()) {
        xml.writeAttribute("name", attrs.value("CalibrationName").toString());
        xml.writeAttribute("code", attrs.value("CalibrationCode").toString());
        const auto parameters = attrs.value("CalibrationParameters").toObject();
        for (auto it = parameters.constBegin(); it != parameters.constEnd(); ++it)
            if (validTag(it.key())) xml.writeTextElement(it.key(), it.value().toString());
    }
    xml.writeEndElement();
    xml.writeTextElement("OutputType", outputs[satelliteType(d.engineeringType.value_or(d.dataType))]);
    xml.writeTextElement("TmFuncSpecial", attrs.value("TmFuncSpecial").toString("False"));
    writeSatelliteFunction(xml, d, type);
    xml.writeTextElement("Unit", d.unit);
    xml.writeStartElement("Display");
    const auto display = attrs.value("DisplayAttributes").toObject();
    for (auto it = display.constBegin(); it != display.constEnd(); ++it)
        if (validTag(it.key()) && it.key() != "xmlns") xml.writeAttribute(it.key(), it.value().toString());
    xml.writeCharacters(d.displayType);
    xml.writeEndElement();
    xml.writeStartElement("PhysicsDetail");
    for (auto it = d.enumMapping.cbegin(); it != d.enumMapping.cend(); ++it)
        xml.writeTextElement("PhysicsDetailList", QString::number(it.key()) + ":" + it.value());
    if (d.enumMapping.isEmpty() && !d.description.isEmpty())
        xml.writeTextElement("PhysicsDetailList", d.description);
    xml.writeEndElement();
    xml.writeTextElement("Range", d.normalRange);
    xml.writeEndElement();
}

QByteArray satelliteTree(const QVector<TelemetryDefinition>& defs, const QJsonObject& metadata)
{
    const auto model = metadata.value("telemetryModel").toObject();
    const auto templates = model.value("templates").toArray();
    const auto fields = templates.isEmpty() ? QJsonArray{} : templates.first().toObject().value("fields").toArray();
    auto packets = model.value("packets").toArray();
    QHash<QString, int> packetIds;
    for (int i = 0; i < packets.size(); ++i) packetIds.insert(packets.at(i).toObject().value("id").toString(), i);
    QHash<QString, int> groups;
    QHash<int, QList<const TelemetryDefinition*>> byPacket;
    for (const auto& d : defs) {
        int index = d.packetBindings.isEmpty() ? -1 : packetIds.value(d.packetBindings.front().packetId, -1);
        if (index < 0) {
            if (!groups.contains(d.subsystem)) {
                groups.insert(d.subsystem, packets.size());
                packets.append(QJsonObject{{"name", d.subsystem.isEmpty() ? QStringLiteral("遥测") : d.subsystem}});
            }
            index = groups.value(d.subsystem);
        }
        byPacket[index].append(&d);
    }

    QByteArray bytes;
    QXmlStreamWriter xml(&bytes);
    xml.setAutoFormatting(true);
    xml.writeStartDocument();
    xml.writeStartElement("Satellite");
    xml.writeAttribute("name", metadata.value("protocolName").toString());
    xml.writeAttribute("name_code", metadata.value("protocolId").toString());
    xml.writeAttribute("code", metadata.value("protocolId").toString());
    if (fields.isEmpty()) xml.writeAttribute("vtsuiteLayout", "unbound");
    xml.writeStartElement("Revision");
    xml.writeTextElement("Version", metadata.value("protocolVersion").toString());
    xml.writeTextElement("Date", metadata.value("createdAt").toString());
    xml.writeEndElement();
    xml.writeEmptyElement("Operators");
    xml.writeEmptyElement("TmFrames");
    xml.writeEmptyElement("FrameZones");
    xml.writeStartElement("TmPktHeader");
    QHash<QString, QString> names;
    QHash<QString, int> widths;
    QString lengthField;
    for (const auto item : fields) {
        const auto field = item.toObject();
        const auto id = field.value("id").toString();
        const auto label = field.value("name").toString();
        const auto role = field.value("role").toString();
        auto tag = validTag(label) ? label : QStringLiteral("Header_%1").arg(names.size()+1);
        names.insert(id, tag);
        widths.insert(id, field.value("width").toInt());
        xml.writeEmptyElement("HeaderItem");
        xml.writeAttribute("name", tag);
        xml.writeAttribute("bitLen", QString::number(widths.value(id)));
        xml.writeAttribute("startBitLocation", QString::number(field.value("startBit").toInteger()));
        if (role == "packet_identifier") xml.writeAttribute("role", QStringLiteral("包识别符"));
        else if (role == "packet_length") {
            lengthField = id;
            xml.writeAttribute("role", QStringLiteral("包长度"));
        }
        else if (!role.isEmpty() && role != "other") xml.writeAttribute("role", role);
    }
    xml.writeEndElement();
    xml.writeStartElement("SubSystems");
    xml.writeStartElement("SubSystem");
    xml.writeAttribute("name", metadata.value("protocolName").toString());
    xml.writeStartElement("TmPkts");
    for (int index = 0; index < packets.size(); ++index) {
        const auto packet = packets.at(index).toObject();
        xml.writeStartElement("TmPkt");
        xml.writeAttribute("name", packet.value("name").toString());
        xml.writeAttribute("dateTime", QStringLiteral("实时"));
        bool hasLength = false;
        for (const auto item : packet.value("match").toArray()) {
            const auto match = item.toObject();
            const auto id = match.value("fieldId").toString();
            if (!names.contains(id)) continue;
            hasLength |= id == lengthField;
            if (match.value("value").isString()) {
                xml.writeTextElement(names.value(id), match.value("value").toString());
                continue;
            }
            const auto value = match.value("value").toVariant().toULongLong();
            xml.writeTextElement(names.value(id), "0x" + QString::number(value,16).toUpper()
                .rightJustified(qBound(1, (widths.value(id)+3)/4, 16), QLatin1Char('0')));
        }
        // Satellite packet routing stores total bytes. The legacy field is
        // the last payload byte index, with a six-byte header preceding it.
        const auto route = packet.value("route").toObject();
        if (!hasLength && !lengthField.isEmpty() && route.value("kind") == "satellite_packet"
            && route.value("dataLength").toInteger() >= 7) {
            const qint64 n = route.value("dataLength").toInteger() - 7;
            xml.writeTextElement(names.value(lengthField), "0x" + QString::number(n,16).toUpper());
        }
        xml.writeStartElement("Condition");
        auto condition = packet.value("condition").toObject();
        if (condition.isEmpty()) condition = metadata.value("conditionDefinitions").toObject()
            .value(packet.value("conditionRef").toString()).toObject();
        satelliteCondition(xml, condition);
        xml.writeEndElement();
        xml.writeStartElement("TmParas");
        for (const auto d : byPacket.value(index)) writeSatelliteField(xml,*d);
        xml.writeEndElement();
        xml.writeEndElement();
        if (bytes.size() > maxSatelliteFile || xml.hasError()) return {};
    }
    xml.writeEndElement();
    xml.writeEndElement();
    xml.writeEndElement();
    xml.writeEmptyElement("TmFuncs");
    xml.writeEmptyElement("InputTypes");
    xml.writeEmptyElement("Calibrations");
    xml.writeEndElement();
    xml.writeEndDocument();
    return xml.hasError() ? QByteArray{} : bytes;
}

bool satelliteDraft(const QString& filePath, QFile& file, QJsonObject* draft, QString* error)
{
    if (file.size() > maxSatelliteFile) return fail(error, QStringLiteral("Satellite XML 文件超过 64 MiB。"));
    file.seek(0);
    const auto bytes = file.readAll();
    const auto marker = bytes.lastIndexOf(satelliteExtension);
    if (marker < 0) return LegacyXmlProtocolImporter::importSatelliteFile(filePath,draft,error);
    const auto tail = bytes.mid(marker+qstrlen(satelliteExtension)).trimmed();
    const auto data = tail.endsWith("?>") ? QByteArray::fromBase64(tail.chopped(2),
        QByteArray::AbortOnBase64DecodingErrors) : QByteArray{};
    const auto protocol = QJsonDocument::fromJson(data).object();
    QVector<TelemetryDefinition> defs;
    QJsonObject metadata;
    QString detail;
    // Validate the extension as ordinary JSON, then re-create the visible tree.
    // No checksum or embedded data can overrule edits to the exported XML.
    if (protocol.isEmpty() || !ProtocolJsonCodec::loadFromObject(protocol,&defs,&detail,&metadata)
        || satelliteTree(defs,metadata) != bytes.left(marker)) {
        if (!LegacyXmlProtocolImporter::importSatelliteFile(filePath,draft,error)) return false;
        auto issues = draft->value("issues").toArray();
        issues.append(QJsonObject{{"code","SATELLITE_EXTENSION_STALE"},{"severity","warning"},
            {"message",QStringLiteral("XML 已被修改或扩展不可读，按可见的 Satellite 字段重新解析，请复核路由与换算。")}});
        draft->insert("issues",issues);
        auto stats = draft->value("statistics").toObject();
        stats.insert("warning_count",stats.value("warning_count").toInt()+1);
        draft->insert("statistics",stats);
        return true;
    }
    const auto digest = QCryptographicHash::hash(bytes,QCryptographicHash::Sha256).toHex();
    QJsonArray warnings;
    for (const auto& d : defs) {
        if (d.availability != "conversion_unresolved") continue;
        warnings.append(QJsonObject{{"code","CONVERSION_FUNCTION_UNRESOLVED"},{"severity","warning"},
            {"telemetry_id",d.id},{"field","TmFunc/@code"},
            {"message",QStringLiteral("遥测 %1 的 %2（无法解析），已保留公式及系数并停用该项。").arg(d.id,d.sourceFunction)}});
    }
    *draft = {{"schema_version","1.0"},{"draft_id","protocol-satellite-import-"+QString::fromLatin1(digest.left(16))},
        {"source_document",QFileInfo(filePath).absoluteFilePath()},{"source_sha256",QString::fromLatin1(digest)},
        {"status","Draft"},{"confirmed",false},{"protocol",protocol},{"tables",QJsonArray{}},{"issues",warnings},
        {"statistics",QJsonObject{{"source_format","SatelliteXml"},{"telemetry_count",defs.size()},
            {"error_count",0},{"warning_count",warnings.size()}}}};
    return true;
}
}

static bool importDraftImpl(const QString& filePath, QJsonObject* draft, QString* error)
{
    if (!draft) return fail(error, QStringLiteral("XML 导入输出参数不能为空。"));
    QFile file(filePath);
    if (!file.open(QIODevice::ReadOnly))
        return fail(error, QStringLiteral("无法读取 XML：%1").arg(file.errorString()));
    QXmlStreamReader xml(&file);
    if (!xml.readNextStartElement())
        return fail(error, xml.hasError()
            ? QStringLiteral("XML 语法错误（第 %1 行，第 %2 列）：%3")
                .arg(xml.lineNumber()).arg(xml.columnNumber()).arg(xml.errorString())
            : QStringLiteral("XML 不包含根节点。"));
    if (localName(xml.name().toString()) == QLatin1String("CRecordDB"))
        return LegacyXmlProtocolImporter::importFile(filePath, draft, error);
    if (localName(xml.name().toString()) == QLatin1String("Satellite"))
        return satelliteDraft(filePath, file, draft, error);
    if (xml.name() != QLatin1String("TelemetryProtocol"))
        return fail(error, QStringLiteral("XML 根节点 %1 不受支持（第 %2 行，第 %3 列）；支持 TelemetryProtocol、CRecordDB、Satellite。")
            .arg(xml.name().toString()).arg(xml.lineNumber()).arg(xml.columnNumber()));
    const auto rootAttributes = xml.attributes();
    const qint64 rootLine = xml.lineNumber();
    const qint64 rootColumn = xml.columnNumber();
    const QString schemaVersion = attribute(rootAttributes, "schemaVersion");
    const QString protocolId = attribute(rootAttributes, "protocolId");
    const QString protocolName = attribute(rootAttributes, "protocolName");
    const QString protocolVersion = attribute(rootAttributes, "protocolVersion");
    const QString createdAt = attribute(rootAttributes, "createdAt");
    const QString protocolDescription = attribute(rootAttributes, "description");
    const QString defaultEndianness = attribute(rootAttributes, "defaultEndianness");
    const QString defaultBitNumbering = attribute(rootAttributes, "defaultBitNumbering");
    const QString defaultNewTelemetryStart = attribute(
        rootAttributes, "defaultNewTelemetryStart");
    const QString telemetryIdFixedPrefix = attribute(rootAttributes, "telemetryIdFixedPrefix");
    const QString telemetryIdFixedSuffix = attribute(rootAttributes, "telemetryIdFixedSuffix");
    const QString telemetryIdDefaultPacket = attribute(rootAttributes, "telemetryIdDefaultPacket");
    const QString telemetryIdIncludesPacketNumber = attribute(
        rootAttributes, "telemetryIdIncludesPacketNumber");
    const QString packetOrderText = attribute(rootAttributes, "packetOrder");
    const QString telemetryIdNumberStart = attribute(rootAttributes, "telemetryIdNumberStart");
    const QString telemetryIdNumberEnd = attribute(rootAttributes, "telemetryIdNumberEnd");
    const QString telemetryIdNumberWidth = attribute(rootAttributes, "telemetryIdNumberWidth");
    if (schemaVersion.isEmpty() || protocolId.isEmpty() || protocolName.isEmpty())
        return fail(error, QStringLiteral("TelemetryProtocol 缺少 schemaVersion、protocolId 或 protocolName（第 %1 行，第 %2 列）。")
            .arg(xml.lineNumber()).arg(xml.columnNumber()));

    QJsonArray telemetry;
    QJsonArray issues;
    QJsonObject telemetryModel;
    QJsonArray protocolSources;
    bool foundTelemetryModel = false;
    bool foundProtocolSources = false;
    bool legacyMetadataSeen = false;
    QSet<QString> ids;
    QHash<QString, QPair<qint64, qint64>> formulaLocations;
    QVector<QPair<qint64, qint64>> physicalRanges;
    auto validatePhysicalRange = [&](qint64 position, qint64 length, const QString& id,
                                     const QString& node, qint64 line, qint64 column,
                                     int streamBit = 7, int bitWidth = 0) {
        if (position < 0 || length <= 0) {
            addIssue(&issues, QStringLiteral("error"),
                QStringLiteral("STREAM_POSITION_OR_LENGTH_INVALID"),
                QStringLiteral("遥测 %1 的 streamPosition 或长度无效。").arg(id), id,
                node, QStringLiteral("streamPosition/declaredLength"), line, column);
            return;
        }
        const qint64 firstBit = bitWidth > 0
            ? position * 8 + (7 - qBound(0, streamBit, 7)) : position * 8;
        const qint64 lastBit = bitWidth > 0
            ? firstBit + bitWidth : (position + length) * 8;
        const QPair<qint64, qint64> current{firstBit, lastBit};
        for (const auto& range : physicalRanges) {
            if (current.first < range.second && range.first < current.second) {
                addIssue(&issues, QStringLiteral("error"),
                    QStringLiteral("PHYSICAL_FIELD_OVERLAP"),
                    QStringLiteral("遥测 %1 的物理字节范围与其他字段重叠。").arg(id), id,
                    node, QStringLiteral("streamPosition"), line, column);
                break;
            }
        }
        physicalRanges.append(current);
    };
    auto validateDataLength = [&](const QJsonObject& definition, const QString& node,
                                  qint64 line, qint64 column) {
        const QString id = definition.value(QStringLiteral("id")).toString();
        TelemetryDataType type;
        if (!ProtocolJsonCodec::dataTypeFromString(
                definition.value(QStringLiteral("dataType")).toString(), &type)) {
            addIssue(&issues, QStringLiteral("error"), QStringLiteral("UNSUPPORTED_PROTOCOL_TYPE"),
                QStringLiteral("遥测 %1 的 dataType 无法识别。").arg(id), id,
                node, QStringLiteral("dataType"), line, column);
            return;
        }
        const qint64 declared = definition.value(QStringLiteral("declaredLength")).toInteger(-1);
        const int fixed = fixedScalarByteLength(type);
        const int bitWidth = definition.value(QStringLiteral("bitWidth")).toInt(0);
        const int actualBits = bitWidth > 0 ? bitWidth : static_cast<int>(declared * 8);
        const int streamBit = definition.value(QStringLiteral("streamBit")).toInt(7);
        const bool array = definition.value(QStringLiteral("dataType")).toString()
                               .endsWith(QStringLiteral("Array"));
        const QString paddingMode = definition.value(
            QStringLiteral("rawFloatPaddingMode")).toString();
        const bool paddedFloat32 = !array && type == TelemetryDataType::Float32
            && definition.value(QStringLiteral("elementCount")).toInt(1) == 1
            && Float32Padding::matches(paddingMode, declared, bitWidth, streamBit);
        if (!array && fixed > 0 && declared > 0 && declared != fixed && !paddedFloat32)
            addIssue(&issues, QStringLiteral("error"), QStringLiteral("DATA_TYPE_LENGTH_MISMATCH"),
                QStringLiteral("遥测 %1 的 dataType 与 declaredLength 不匹配。").arg(id), id,
                node, QStringLiteral("declaredLength"), line, column);
        const QString typeName = definition.value(QStringLiteral("dataType")).toString();
        const bool floatingPoint = typeName == QStringLiteral("Float32")
            || typeName == QStringLiteral("Float64");
        const bool invalidPaddingMode = !paddingMode.isEmpty() && !paddedFloat32;
        if (!array && floatingPoint && fixed > 0
            && !paddedFloat32
            && (actualBits != fixed * 8 || streamBit != 7 || invalidPaddingMode))
            addIssue(&issues, QStringLiteral("error"), QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH"),
                QStringLiteral("遥测 %1 的浮点原始位宽必须为 %2 bit 并从 D7 对齐，或配置有效的短 Float32；当前为 %3 bit。")
                    .arg(id).arg(fixed * 8).arg(actualBits), id,
                node, QStringLiteral("bitWidth"), line, column);
        if (array) {
            const qint64 elementLength = definition.value(QStringLiteral("elementLength")).toInteger(-1);
            const int elementCount = definition.value(QStringLiteral("elementCount")).toInt(1);
            if (elementLength <= 0 || elementCount <= 0 || elementLength * elementCount != declared
                || (fixed > 0 && elementLength != fixed))
                addIssue(&issues, QStringLiteral("error"), QStringLiteral("ARRAY_LENGTH_CONFLICT"),
                    QStringLiteral("遥测 %1 的数组长度定义不一致。").arg(id), id,
                    node, QStringLiteral("elementCount/elementLength"), line, column);
        }
    };
    auto acceptDefinition = [&](QJsonObject definition, const QString& node,
                                qint64 line, qint64 column) {
        const QString semanticType = definition.value(QStringLiteral("semanticType")).toString();
        if (semanticType != QStringLiteral("Numeric") && semanticType != QStringLiteral("Enum")
            && semanticType != QStringLiteral("BitField"))
            addIssue(&issues, QStringLiteral("error"), QStringLiteral("SEMANTIC_TYPE_UNSUPPORTED"),
                QStringLiteral("遥测 %1 的 semanticType 无法识别：%2")
                    .arg(definition.value(QStringLiteral("id")).toString(), semanticType),
                definition.value(QStringLiteral("id")).toString(), node,
                QStringLiteral("semanticType"), line, column);
        const QString engineeringType = definition.take(QStringLiteral("engineeringType")).toString();
        if (!engineeringType.isEmpty()) {
            QJsonObject conversion = definition.value(QStringLiteral("conversion")).toObject();
            if (conversion.contains(QStringLiteral("outputType"))
                && conversion.value(QStringLiteral("outputType")).toString() != engineeringType) {
                addIssue(&issues, QStringLiteral("error"),
                    QStringLiteral("OUTPUT_TYPE_CONFLICT"),
                    QStringLiteral("遥测 %1 的工程输出类型声明冲突。")
                        .arg(definition.value(QStringLiteral("id")).toString()),
                    definition.value(QStringLiteral("id")).toString(), node,
                    QStringLiteral("engineeringType"), line, column);
            } else {
                conversion.insert(QStringLiteral("outputType"), engineeringType);
            }
            definition.insert(QStringLiteral("conversion"), conversion);
        }
        if (!definition.value(QStringLiteral("enumMapping")).toObject().isEmpty()
            && semanticType == QStringLiteral("Numeric"))
            definition.insert(QStringLiteral("semanticType"), QStringLiteral("Enum"));
        const QString id = definition.value(QStringLiteral("id")).toString().trimmed();
        if (id.isEmpty()) addIssue(&issues, QStringLiteral("error"),
            QStringLiteral("TELEMETRY_ID_EMPTY"), QStringLiteral("遥测 ID 不能为空。"), {},
            node, QStringLiteral("id"), line, column);
        else if (ids.contains(id)) addIssue(&issues, QStringLiteral("error"),
            definition.value(QStringLiteral("isDerived")).toBool(false)
                ? QStringLiteral("DERIVED_TELEMETRY_ID_DUPLICATE")
                : QStringLiteral("DUPLICATE_TELEMETRY_ID"),
            QStringLiteral("遥测 ID %1 重复。").arg(id), id,
            node, QStringLiteral("id"), line, column);
        ids.insert(id);
        definition.insert(QStringLiteral("sourceDocument"), QFileInfo(filePath).absoluteFilePath());
        definition.insert(QStringLiteral("sourceTableIndex"), 0);
        definition.insert(QStringLiteral("sourceRowIndex"), telemetry.size());
        definition.insert(QStringLiteral("sourceOrder"), telemetry.size() + 1);
        for (qsizetype index = 0; index < issues.size(); ++index) {
            QJsonObject diagnostic = issues.at(index).toObject();
            const qint64 issueLine = diagnostic.value(QStringLiteral("line")).toInteger(-1);
            if (!diagnostic.contains(QStringLiteral("row_index")) && issueLine >= line
                && issueLine <= xml.lineNumber()) {
                diagnostic.insert(QStringLiteral("table_index"), 0);
                diagnostic.insert(QStringLiteral("row_index"), telemetry.size());
                issues[index] = diagnostic;
            }
        }
        telemetry.append(definition);
    };

    bool foundTelemetryDefinitions = false;
    while (xml.readNextStartElement()) {
        if (xml.name() == QLatin1String("TelemetryDefinitions")) {
            foundTelemetryDefinitions = true;
            while (xml.readNextStartElement()) {
                if (xml.name() == QLatin1String("Telemetry")
                    || xml.name() == QLatin1String("DerivedTelemetry")) {
                    const bool derived = xml.name() == QLatin1String("DerivedTelemetry");
                    const QString telemetryNode = xml.name().toString();
                    const qint64 telemetryLine = xml.lineNumber();
                    const qint64 telemetryColumn = xml.columnNumber();
                    QString sourceNode = telemetryNode;
                    qint64 sourceLine = telemetryLine, sourceColumn = telemetryColumn;
                    const auto telemetryAttributes = xml.attributes();
                    QJsonObject definition = baseDefinition(telemetryAttributes);
                    if (attribute(telemetryAttributes, "id").isEmpty()
                        || attribute(telemetryAttributes, "name").isEmpty()
                        || (!derived && attribute(telemetryAttributes, "dataType").isEmpty()))
                        addIssue(&issues, QStringLiteral("error"),
                            QStringLiteral("REQUIRED_ATTRIBUTE_MISSING"),
                            derived ? QStringLiteral("DerivedTelemetry 必须声明 id 和 name。")
                                    : QStringLiteral("Telemetry 必须声明 id、name 和 dataType。"),
                            attribute(telemetryAttributes, "id"), telemetryNode,
                            QStringLiteral("id/name/dataType"), telemetryLine, telemetryColumn);
                    definition.insert(QStringLiteral("isDerived"), derived);
                    if (derived) {
                        if (definition.value(QStringLiteral("dataType")).toString().isEmpty())
                            definition.insert(QStringLiteral("dataType"), QStringLiteral("Float64"));
                        definition.insert(QStringLiteral("streamPosition"), -1);
                        definition.insert(QStringLiteral("declaredLength"), 0);
                    }
                    QJsonObject formula;
                    QJsonObject conversion;
                    QSet<QString> enumValues;
                    QSet<QString> definitionSourceIds;
                    bool conversionSeen = false;
                    bool descriptionSeen = false;
                    while (xml.readNextStartElement()) {
                        if (xml.name() == QLatin1String("SourceField")) {
                            sourceNode = QStringLiteral("SourceField");
                            sourceLine = xml.lineNumber();
                            sourceColumn = xml.columnNumber();
                            qint64 position = -1, length = -1;
                            parseLong(attribute(xml.attributes(), "streamPosition"), &position);
                            parseLong(attribute(xml.attributes(), "declaredLength"), &length);
                            int streamBit = 7, bitLsb = 0, bitWidth = 0;
                            parseInt(attribute(xml.attributes(), "streamBit"), &streamBit);
                            parseInt(attribute(xml.attributes(), "bitLsb"), &bitLsb);
                            parseInt(attribute(xml.attributes(), "bitWidth"), &bitWidth);
                            definition.insert(QStringLiteral("streamPosition"), position);
                            definition.insert(QStringLiteral("declaredLength"), length);
                            definition.insert(QStringLiteral("streamBit"), streamBit);
                            definition.insert(QStringLiteral("bitLsb"), bitLsb);
                            definition.insert(QStringLiteral("bitWidth"), bitWidth);
                            // Keep invalid source text in the draft rather than a numeric fallback.
                            for (const char* key : {"streamPosition", "declaredLength", "streamBit", "bitLsb", "bitWidth"}) {
                                const QString rawText = attribute(xml.attributes(), key);
                                qint64 parsed = 0;
                                if (!rawText.isEmpty() && !parseLong(rawText, &parsed))
                                    definition.insert(QLatin1String(key), rawText);
                            }
                            definition.insert(QStringLiteral("bitFieldSigned"),
                                attribute(xml.attributes(), "bitFieldSigned").compare(
                                    QStringLiteral("true"), Qt::CaseInsensitive) == 0);
                            const QString sourceBitNumbering = attribute(
                                xml.attributes(), "bitNumbering");
                            if (!sourceBitNumbering.isEmpty())
                                definition.insert(QStringLiteral("bitNumbering"),
                                                  sourceBitNumbering);
                            definition.insert(QStringLiteral("sourceSymbol"), attribute(xml.attributes(), "sourceSymbol"));
                            const QString sourceEndianness = attribute(xml.attributes(), "endianness");
                            definition.insert(QStringLiteral("endianness"), sourceEndianness);
                            if (sourceEndianness.isEmpty())
                                addIssue(&issues, QStringLiteral("warning"),
                                    QStringLiteral("ENDIANNESS_MISSING"),
                                    QStringLiteral("遥测 %1 缺少 endianness。 ").arg(
                                        definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString());
                            QJsonArray positions;
                            while (xml.readNextStartElement()) {
                                if (xml.name() != QLatin1String("Position")) {
                                    addIssue(&issues, QStringLiteral("error"),
                                        QStringLiteral("SOURCE_FIELD_CHILD_UNSUPPORTED"),
                                        QStringLiteral("SourceField 中存在未建模的子节点 %1。")
                                            .arg(xml.name().toString()),
                                        definition.value(QStringLiteral("id")).toString(),
                                        QStringLiteral("SourceField"), xml.name().toString(),
                                        xml.lineNumber(), xml.columnNumber());
                                    xml.skipCurrentElement();
                                    continue;
                                }
                                qint64 byteOffset = -1;
                                int bit = -2;
                                const bool byteOk = parseLong(
                                    attribute(xml.attributes(), "byteOffset"), &byteOffset);
                                const bool bitOk = parseInt(
                                    attribute(xml.attributes(), "bit"), &bit);
                                if (!byteOk || byteOffset < 0 || !bitOk || bit < -1 || bit > 7)
                                    addIssue(&issues, QStringLiteral("error"),
                                        QStringLiteral("SOURCE_POSITION_INVALID"),
                                        QStringLiteral("遥测 %1 的 Position 需要 byteOffset>=0、bit=-1..7。")
                                            .arg(definition.value(QStringLiteral("id")).toString()),
                                        definition.value(QStringLiteral("id")).toString(),
                                        QStringLiteral("Position"), QStringLiteral("byteOffset/bit"),
                                        xml.lineNumber(), xml.columnNumber());
                                else positions.append(QJsonObject{
                                    {QStringLiteral("byteOffset"), byteOffset},
                                    {QStringLiteral("bit"), bit}});
                                xml.skipCurrentElement();
                            }
                            if (!positions.isEmpty())
                                definition.insert(QStringLiteral("positions"), positions);
                        } else if (xml.name() == QLatin1String("Conversion")) {
                            conversionSeen = true;
                            const QString scaleText = attribute(xml.attributes(), "scale");
                            const QString biasText = attribute(xml.attributes(), "bias");
                            double scale = 1.0, bias = 0.0;
                            if (!scaleText.isEmpty()) {
                                if (parseDouble(scaleText, &scale))
                                    conversion.insert(QStringLiteral("scale"), scale);
                                else {
                                    conversion.insert(QStringLiteral("scale"), scaleText);
                                    addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("CONVERSION_SCALE_INVALID"),
                                    QStringLiteral("遥测 %1 的 Conversion.scale 不是数字。")
                                        .arg(definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("Conversion"), QStringLiteral("scale"),
                                    xml.lineNumber(), xml.columnNumber());
                                }
                            }
                            if (!biasText.isEmpty()) {
                                if (parseDouble(biasText, &bias))
                                    conversion.insert(QStringLiteral("bias"), bias);
                                else {
                                    conversion.insert(QStringLiteral("bias"), biasText);
                                    addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("CONVERSION_BIAS_INVALID"),
                                    QStringLiteral("遥测 %1 的 Conversion.bias 不是数字。")
                                        .arg(definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("Conversion"), QStringLiteral("bias"),
                                    xml.lineNumber(), xml.columnNumber());
                                }
                            }
                            const QString outputType = attribute(xml.attributes(), "outputType");
                            if (!outputType.isEmpty())
                                conversion.insert(QStringLiteral("outputType"), outputType);
                            xml.skipCurrentElement();
                        } else if (xml.name() == QLatin1String("Description")) {
                            descriptionSeen = true;
                            definition.insert(QStringLiteral("description"), xml.readElementText());
                        } else if (xml.name() == QLatin1String("ValueMap")) {
                            const qint64 valueLine = xml.lineNumber();
                            const qint64 valueColumn = xml.columnNumber();
                            const QString enumValue = attribute(xml.attributes(), "value");
                            QJsonObject mapping = definition.value(QStringLiteral("enumMapping")).toObject();
                            if (enumValues.contains(enumValue))
                                addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("ENUM_VALUE_DUPLICATE"),
                                    QStringLiteral("遥测 %1 的枚举 value %2 重复。").arg(
                                        definition.value(QStringLiteral("id")).toString(), enumValue),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("ValueMap"), QStringLiteral("value"),
                                    valueLine, valueColumn);
                            enumValues.insert(enumValue);
                            mapping.insert(enumValue, attribute(xml.attributes(), "text"));
                            definition.insert(QStringLiteral("enumMapping"), mapping);
                            xml.skipCurrentElement();
                        } else if (xml.name() == QLatin1String("SourceId")) {
                            const QString sourceId = attribute(xml.attributes(), "id");
                            if (sourceId.isEmpty() || definitionSourceIds.contains(sourceId))
                                addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("SOURCE_ID_INVALID"),
                                    QStringLiteral("遥测 %1 的 SourceId 为空或重复。")
                                        .arg(definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("SourceId"), QStringLiteral("id"),
                                    xml.lineNumber(), xml.columnNumber());
                            else {
                                definitionSourceIds.insert(sourceId);
                                QJsonArray sourceIds = definition.value(
                                    QStringLiteral("sourceIds")).toArray();
                                sourceIds.append(sourceId);
                                definition.insert(QStringLiteral("sourceIds"), sourceIds);
                            }
                            xml.skipCurrentElement();
                        } else if (xml.name() == QLatin1String("PacketBinding")) {
                            const QString packetId = attribute(xml.attributes(), "packetId");
                            const QString sourceId = attribute(xml.attributes(), "sourceId");
                            if (packetId.isEmpty())
                                addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("PACKET_BINDING_INVALID"),
                                    QStringLiteral("遥测 %1 的 PacketBinding 缺少 packetId。")
                                        .arg(definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("PacketBinding"), QStringLiteral("packetId"),
                                    xml.lineNumber(), xml.columnNumber());
                            else {
                                QJsonArray bindings = definition.value(
                                    QStringLiteral("packetBindings")).toArray();
                                bindings.append(QJsonObject{
                                    {QStringLiteral("packetId"), packetId},
                                    {QStringLiteral("sourceId"), sourceId}});
                                definition.insert(QStringLiteral("packetBindings"), bindings);
                            }
                            xml.skipCurrentElement();
                        } else if (xml.name() == QLatin1String("DecodeCondition")) {
                            const QString encoding = attribute(xml.attributes(), "encoding");
                            QJsonParseError conditionError;
                            const QJsonDocument conditionDocument = QJsonDocument::fromJson(
                                xml.readElementText().trimmed().toUtf8(), &conditionError);
                            if (encoding != QStringLiteral("json")
                                || conditionError.error != QJsonParseError::NoError
                                || !conditionDocument.isObject())
                                addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("DECODE_CONDITION_INVALID"),
                                    QStringLiteral("遥测 %1 的 DecodeCondition 必须是 JSON 对象。")
                                        .arg(definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("DecodeCondition"), QStringLiteral("encoding"),
                                    xml.lineNumber(), xml.columnNumber());
                            else definition.insert(QStringLiteral("decodeCondition"),
                                                   conditionDocument.object());
                        } else if (xml.name() == QLatin1String("Formula")) {
                            const qint64 formulaLine = xml.lineNumber();
                            const qint64 formulaColumn = xml.columnNumber();
                            formula = formulaObject(xml.attributes());
                            formulaLocations.insert(
                                definition.value(QStringLiteral("id")).toString(),
                                {formulaLine, formulaColumn});
                            QJsonArray dependencies;
                            while (xml.readNextStartElement()) {
                                if (xml.name() == QLatin1String("Dependency")) {
                                    dependencies.append(attribute(xml.attributes(), "id"));
                                    xml.skipCurrentElement();
                                } else if (xml.name() == QLatin1String("Parameters")) {
                                    QJsonParseError parameterError;
                                    const QJsonDocument parameterDocument = QJsonDocument::fromJson(
                                        xml.readElementText().trimmed().toUtf8(), &parameterError);
                                    if (parameterError.error != QJsonParseError::NoError
                                        || !parameterDocument.isObject()) {
                                        addIssue(&issues, QStringLiteral("error"),
                                            QStringLiteral("FORMULA_INVALID_PARAMETER"),
                                            QStringLiteral("遥测 %1 的公式参数 JSON 无效：%2").arg(
                                                definition.value(QStringLiteral("id")).toString(),
                                                parameterError.errorString()),
                                            definition.value(QStringLiteral("id")).toString(),
                                            QStringLiteral("Parameters"), QString(),
                                            formulaLine, formulaColumn);
                                    } else {
                                        formula.insert(QStringLiteral("parameters"),
                                                       parameterDocument.object());
                                    }
                                } else xml.skipCurrentElement();
                            }
                            formula.insert(QStringLiteral("dependencies"), dependencies);
                        } else if (xml.name() == QLatin1String("LegacyMetadata")) {
                            QJsonParseError legacyError;
                            const QJsonDocument legacyDocument = QJsonDocument::fromJson(
                                xml.readElementText().trimmed().toUtf8(), &legacyError);
                            if (legacyError.error != QJsonParseError::NoError
                                || !legacyDocument.isObject()) {
                                addIssue(&issues, QStringLiteral("error"),
                                    QStringLiteral("LEGACY_METADATA_INVALID"),
                                    QStringLiteral("遥测 %1 的旧 LegacyMetadata JSON 无效：%2")
                                        .arg(definition.value(QStringLiteral("id")).toString(),
                                             legacyError.errorString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    telemetryNode, QStringLiteral("LegacyMetadata"),
                                    telemetryLine, telemetryColumn);
                            } else {
                                static const QSet<QString> projectedLegacyFields{
                                    QStringLiteral("FuncStr"), QStringLiteral("Coeff"),
                                    QStringLiteral("ProtocolSetSourceIds"),
                                    QStringLiteral("ProtocolSetSourceId"),
                                    QStringLiteral("SatelliteRoute"),
                                    QStringLiteral("GroupIdentification"),
                                    QStringLiteral("SatellitePacketIndex"),
                                    QStringLiteral("ResolvedFrameIdenti"),
                                    QStringLiteral("FrameIdenti"),
                                    QStringLiteral("GroupDataLength"),
                                    QStringLiteral("DecodeByteStarted"),
                                    QStringLiteral("ConditionTelemetry"),
                                    QStringLiteral("ConditionOperation"),
                                    QStringLiteral("ConditionValue"),
                                    QStringLiteral("ParaPos"), QStringLiteral("SourceFormat"),
                                    QStringLiteral("RecordRole"),
                                    QStringLiteral("CanonicalPacketName"),
                                    QStringLiteral("GroupName"), QStringLiteral("PacketName"),
                                    QStringLiteral("notes"), QStringLiteral("note"),
                                    QStringLiteral("ProtocolSetOriginalId"),
                                    QStringLiteral("compatibilityDataType"),
                                    QStringLiteral("SourceFile"), QStringLiteral("InputType"),
                                    QStringLiteral("Condition"), QStringLiteral("BytesOrder"),
                                    QStringLiteral("Code"), QStringLiteral("ParaCode")};
                                const QJsonObject legacy = legacyDocument.object();
                                for (auto it = legacy.constBegin(); it != legacy.constEnd(); ++it) {
                                    if (!projectedLegacyFields.contains(it.key()))
                                        addIssue(&issues, QStringLiteral("error"),
                                            QStringLiteral("LEGACY_METADATA_FIELD_UNSUPPORTED"),
                                            QStringLiteral("遥测 %1 的旧 LegacyMetadata 字段 %2 尚无规范投影。")
                                                .arg(definition.value(QStringLiteral("id")).toString(),
                                                     it.key()),
                                            definition.value(QStringLiteral("id")).toString(),
                                            QStringLiteral("LegacyMetadata"), it.key(),
                                            telemetryLine, telemetryColumn);
                                }
                                definition.insert(QStringLiteral("legacy"), legacy);
                                legacyMetadataSeen = true;
                            }
                        } else {
                            addIssue(&issues, QStringLiteral("error"),
                                QStringLiteral("TELEMETRY_CHILD_UNSUPPORTED"),
                                QStringLiteral("遥测定义含未建模的子节点 %1。")
                                    .arg(xml.name().toString()),
                                definition.value(QStringLiteral("id")).toString(),
                                telemetryNode, xml.name().toString(),
                                xml.lineNumber(), xml.columnNumber());
                            xml.skipCurrentElement();
                        }
                    }
                    if (!formula.isEmpty()) conversion.insert(QStringLiteral("formula"), formula);
                    if (!conversion.isEmpty()) definition.insert(QStringLiteral("conversion"), conversion);
                    const QString definitionId = definition.value(QStringLiteral("id")).toString();
                    const QString type = definition.value(QStringLiteral("dataType")).toString();
                    if (definition.value(QStringLiteral("semanticType")).toString()
                            == QStringLiteral("Enum")
                        && definition.value(QStringLiteral("enumMapping")).toObject().isEmpty())
                        addIssue(&issues, QStringLiteral("warning"),
                            QStringLiteral("ENUM_MAPPING_INCOMPLETE"),
                            QStringLiteral("遥测 %1 缺少值映射。").arg(definitionId),
                            definitionId, telemetryNode, QStringLiteral("ValueMap"),
                            telemetryLine, telemetryColumn);
                    if (!formula.isEmpty()) {
                        const QString outputUnit = formula.value(
                            QStringLiteral("outputUnit")).toString();
                        const QString unit = definition.value(QStringLiteral("unit")).toString();
                        if (!outputUnit.isEmpty() && !unit.isEmpty() && outputUnit != unit)
                            addIssue(&issues, QStringLiteral("warning"),
                                QStringLiteral("FORMULA_UNIT_WARNING"),
                                QStringLiteral("遥测 %1 的公式输出单位 %2 与遥测单位 %3 不一致。")
                                    .arg(definitionId, outputUnit, unit), definitionId,
                                QStringLiteral("Formula"), QStringLiteral("outputUnit"),
                                telemetryLine, telemetryColumn);
                    }
                    if (!formula.isEmpty()
                        && !definition.value(QStringLiteral("enumMapping"))
                                  .toObject().isEmpty())
                        addIssue(&issues, QStringLiteral("warning"),
                            QStringLiteral("FORMULA_MAPPING_AMBIGUOUS"),
                            QStringLiteral("遥测 %1 同时配置了对查值和公式，请确认显示语义。")
                                .arg(definitionId), definitionId,
                            telemetryNode, QStringLiteral("ValueMap/Formula"),
                            telemetryLine, telemetryColumn);
                    if (definition.value(QStringLiteral("unit")).toString().isEmpty())
                        addIssue(&issues, QStringLiteral("warning"), QStringLiteral("UNIT_MISSING"),
                            QStringLiteral("遥测 %1 的单位为空。").arg(definitionId), definitionId,
                            telemetryNode, QStringLiteral("unit"), telemetryLine, telemetryColumn);
                    if (!descriptionSeen)
                        addIssue(&issues, QStringLiteral("warning"), QStringLiteral("DESCRIPTION_MISSING"),
                            QStringLiteral("遥测 %1 的说明为空。").arg(definitionId), definitionId,
                            telemetryNode, QStringLiteral("Description"), telemetryLine, telemetryColumn);
                    if (!derived && !conversionSeen)
                        addIssue(&issues, QStringLiteral("warning"), QStringLiteral("SCALE_MISSING"),
                            QStringLiteral("遥测 %1 未声明 Conversion。").arg(definitionId), definitionId,
                            telemetryNode, QStringLiteral("Conversion"), telemetryLine, telemetryColumn);
                    if (!derived)
                        validatePhysicalRange(
                            definition.value(QStringLiteral("streamPosition")).toInteger(-1),
                            definition.value(QStringLiteral("declaredLength")).toInteger(-1),
                            definition.value(QStringLiteral("id")).toString(), sourceNode,
                            sourceLine, sourceColumn,
                            definition.value(QStringLiteral("streamBit")).toInt(7),
                            definition.value(QStringLiteral("bitWidth")).toInt(0));
                    if (!derived) {
                        if (definition.value(QStringLiteral("dataType")).toString()
                                == QStringLiteral("Float32")
                            && definition.value(QStringLiteral("rawFloatPaddingMode")).toString().isEmpty()) {
                            const QString inferredMode = Float32Padding::importModeForLayout(
                                definition.value(QStringLiteral("declaredLength")).toInteger(-1),
                                definition.value(QStringLiteral("bitWidth")).toInt(0),
                                definition.value(QStringLiteral("streamBit")).toInt(7));
                            if (!inferredMode.isEmpty())
                                definition.insert(QStringLiteral("rawFloatPaddingMode"), inferredMode);
                        }
                        validateDataLength(definition, telemetryNode,
                                           telemetryLine, telemetryColumn);
                    }
                    acceptDefinition(definition, telemetryNode, telemetryLine, telemetryColumn);
                } else if (xml.name() == QLatin1String("PhysicalField")) {
                    const qint64 physicalLine = xml.lineNumber();
                    const qint64 physicalColumn = xml.columnNumber();
                    const auto parent = xml.attributes();
                    const QString sourceId = attribute(parent, "id");
                    const QString sourceName = attribute(parent, "name");
                    const QString bitNumbering = attribute(parent, "bitNumbering");
                    const QString endianness = attribute(parent, "endianness");
                    int byteLength = 0;
                    parseInt(attribute(parent, "byteLength"), &byteLength);
                    qint64 streamPosition = -1;
                    parseLong(attribute(parent, "streamPosition"), &streamPosition);
                    validatePhysicalRange(streamPosition, byteLength, sourceId,
                        QStringLiteral("PhysicalField"), physicalLine, physicalColumn);
                    if (bitNumbering.isEmpty()) addIssue(&issues, QStringLiteral("warning"),
                        QStringLiteral("BIT_NUMBERING_MISSING"), QStringLiteral("物理字段 %1 缺少 bitNumbering。").arg(sourceId), sourceId,
                        QStringLiteral("PhysicalField"), QStringLiteral("bitNumbering"),
                        physicalLine, physicalColumn);
                    if (endianness.isEmpty()) addIssue(&issues, QStringLiteral("warning"),
                        QStringLiteral("ENDIANNESS_MISSING"), QStringLiteral("物理字段 %1 缺少 endianness。").arg(sourceId), sourceId,
                        QStringLiteral("PhysicalField"), QStringLiteral("endianness"),
                        physicalLine, physicalColumn);
                    QVector<QPair<int, int>> ranges;
                    while (xml.readNextStartElement()) {
                        if (xml.name() != QLatin1String("LogicalTelemetry")) {
                            xml.skipCurrentElement();
                            continue;
                        }
                        const qint64 logicalLine = xml.lineNumber();
                        const qint64 logicalColumn = xml.columnNumber();
                        QJsonObject definition = baseDefinition(xml.attributes());
                        int lsb = -1, width = 0;
                        parseInt(attribute(xml.attributes(), "lsb"), &lsb);
                        parseInt(attribute(xml.attributes(), "width"), &width);
                        const bool signedValue = attribute(xml.attributes(), "signed").compare(
                            QStringLiteral("true"), Qt::CaseInsensitive) == 0;
                        definition.insert(QStringLiteral("dataType"),
                                          integerStorageType(signedValue, width));
                        definition.insert(QStringLiteral("sourceFieldId"), sourceId);
                        definition.insert(QStringLiteral("sourceFieldName"), sourceName);
                        definition.insert(QStringLiteral("isDerivedBitField"), true);
                        definition.insert(QStringLiteral("semanticType"), QStringLiteral("BitField"));
                        definition.insert(QStringLiteral("bitFieldSigned"), signedValue);
                        definition.insert(QStringLiteral("bitLsb"), lsb);
                        definition.insert(QStringLiteral("bitWidth"), width);
                        definition.insert(QStringLiteral("bitNumbering"), bitNumbering);
                        definition.insert(QStringLiteral("endianness"), endianness);
                        definition.insert(QStringLiteral("streamPosition"), streamPosition);
                        definition.insert(QStringLiteral("declaredLength"), byteLength);
                        QJsonObject mapping;
                        QSet<QString> logicalValues;
                        QSet<QString> logicalSourceIds;
                        QString description;
                        while (xml.readNextStartElement()) {
                            if (xml.name() == QLatin1String("ValueMap")) {
                                const qint64 valueLine = xml.lineNumber();
                                const qint64 valueColumn = xml.columnNumber();
                                const QString enumValue = attribute(xml.attributes(), "value");
                                if (logicalValues.contains(enumValue))
                                    addIssue(&issues, QStringLiteral("error"),
                                        QStringLiteral("ENUM_VALUE_DUPLICATE"),
                                        QStringLiteral("逻辑遥测 %1 的枚举 value %2 重复。").arg(
                                            definition.value(QStringLiteral("id")).toString(), enumValue),
                                        definition.value(QStringLiteral("id")).toString(),
                                        QStringLiteral("ValueMap"), QStringLiteral("value"),
                                        valueLine, valueColumn);
                                logicalValues.insert(enumValue);
                                mapping.insert(enumValue, attribute(xml.attributes(), "text"));
                                xml.skipCurrentElement();
                            } else if (xml.name() == QLatin1String("Description")) {
                                description = xml.readElementText();
                            } else if (xml.name() == QLatin1String("SourceId")) {
                                const QString sourceId = attribute(xml.attributes(), "id");
                                if (sourceId.isEmpty() || logicalSourceIds.contains(sourceId))
                                    addIssue(&issues, QStringLiteral("error"),
                                        QStringLiteral("SOURCE_ID_INVALID"),
                                        QStringLiteral("逻辑遥测 %1 的 SourceId 为空或重复。")
                                            .arg(definition.value(QStringLiteral("id")).toString()),
                                        definition.value(QStringLiteral("id")).toString(),
                                        QStringLiteral("SourceId"), QStringLiteral("id"),
                                        xml.lineNumber(), xml.columnNumber());
                                else {
                                    logicalSourceIds.insert(sourceId);
                                    QJsonArray sourceIds = definition.value(
                                        QStringLiteral("sourceIds")).toArray();
                                    sourceIds.append(sourceId);
                                    definition.insert(QStringLiteral("sourceIds"), sourceIds);
                                }
                                xml.skipCurrentElement();
                            } else if (xml.name() == QLatin1String("PacketBinding")) {
                                QJsonArray bindings = definition.value(
                                    QStringLiteral("packetBindings")).toArray();
                                bindings.append(QJsonObject{
                                    {QStringLiteral("packetId"), attribute(xml.attributes(), "packetId")},
                                    {QStringLiteral("sourceId"), attribute(xml.attributes(), "sourceId")}});
                                definition.insert(QStringLiteral("packetBindings"), bindings);
                                xml.skipCurrentElement();
                            } else if (xml.name() == QLatin1String("DecodeCondition")) {
                                const QString encoding = attribute(xml.attributes(), "encoding");
                                QJsonParseError conditionError;
                                const QJsonDocument conditionDocument = QJsonDocument::fromJson(
                                    xml.readElementText().trimmed().toUtf8(), &conditionError);
                                if (encoding != QStringLiteral("json")
                                    || conditionError.error != QJsonParseError::NoError
                                    || !conditionDocument.isObject())
                                    addIssue(&issues, QStringLiteral("error"),
                                        QStringLiteral("DECODE_CONDITION_INVALID"),
                                        QStringLiteral("逻辑遥测 %1 的 DecodeCondition 必须是 JSON 对象。")
                                            .arg(definition.value(QStringLiteral("id")).toString()),
                                        definition.value(QStringLiteral("id")).toString(),
                                        QStringLiteral("DecodeCondition"), QStringLiteral("encoding"),
                                        xml.lineNumber(), xml.columnNumber());
                                else definition.insert(QStringLiteral("decodeCondition"),
                                                       conditionDocument.object());
                            } else xml.skipCurrentElement();
                        }
                        definition.insert(QStringLiteral("enumMapping"), mapping);
                        definition.insert(QStringLiteral("description"), description);
                        const int totalBits = byteLength * 8;
                        if (lsb < 0 || width <= 0 || lsb + width > totalBits)
                            addIssue(&issues, QStringLiteral("warning"), QStringLiteral("BITFIELD_RANGE_INVALID"),
                                QStringLiteral("逻辑遥测 %1 超出父字段位宽。").arg(definition.value(QStringLiteral("id")).toString()),
                                definition.value(QStringLiteral("id")).toString(),
                                QStringLiteral("LogicalTelemetry"), QStringLiteral("lsb/width"),
                                logicalLine, logicalColumn);
                        for (const auto& range : ranges) {
                            if (lsb < range.second && range.first < lsb + width)
                                addIssue(&issues, QStringLiteral("warning"), QStringLiteral("BITFIELD_OVERLAP"),
                                    QStringLiteral("逻辑遥测 %1 与同一父字段的其他位段重叠。").arg(definition.value(QStringLiteral("id")).toString()),
                                    definition.value(QStringLiteral("id")).toString(),
                                    QStringLiteral("LogicalTelemetry"), QStringLiteral("lsb/width"),
                                    logicalLine, logicalColumn);
                        }
                        ranges.append({lsb, lsb + width});
                        if (width > 1 && mapping.size() == 2
                            && mapping.contains(QStringLiteral("0")) && mapping.contains(QStringLiteral("1")))
                            addIssue(&issues, QStringLiteral("warning"), QStringLiteral("BITFIELD_MAPPING_INCOMPLETE"),
                                QStringLiteral("逻辑遥测 %1 的 2 及以上取值未定义。").arg(definition.value(QStringLiteral("id")).toString()));
                        if (mapping.isEmpty())
                            addIssue(&issues, QStringLiteral("warning"),
                                QStringLiteral("BIT_MAPPING_MISSING"),
                                QStringLiteral("逻辑遥测 %1 缺少值映射。")
                                    .arg(definition.value(QStringLiteral("id")).toString()),
                                definition.value(QStringLiteral("id")).toString(),
                                QStringLiteral("LogicalTelemetry"), QStringLiteral("ValueMap"),
                                logicalLine, logicalColumn);
                        acceptDefinition(definition, QStringLiteral("LogicalTelemetry"),
                                         logicalLine, logicalColumn);
                    }
                } else xml.skipCurrentElement();
            }
        } else if (xml.name() == QLatin1String("TelemetryModel")) {
            const qint64 modelLine = xml.lineNumber();
            const qint64 modelColumn = xml.columnNumber();
            if (foundTelemetryModel) {
                addIssue(&issues, QStringLiteral("error"),
                    QStringLiteral("TELEMETRY_MODEL_DUPLICATE"),
                    QStringLiteral("TelemetryProtocol 不能包含多个 TelemetryModel。"), {},
                    QStringLiteral("TelemetryModel"), {}, modelLine, modelColumn);
                xml.skipCurrentElement();
                continue;
            }
            foundTelemetryModel = true;
            const QString encoding = attribute(xml.attributes(), "encoding");
            const QString jsonText = xml.readElementText().trimmed();
            QJsonParseError modelError;
            const QJsonDocument modelDocument = encoding == QStringLiteral("json")
                ? QJsonDocument::fromJson(jsonText.toUtf8(), &modelError) : QJsonDocument{};
            if (encoding != QStringLiteral("json")
                || modelError.error != QJsonParseError::NoError
                || !modelDocument.isObject()) {
                addIssue(&issues, QStringLiteral("error"),
                    QStringLiteral("TELEMETRY_MODEL_INVALID"),
                    QStringLiteral("TelemetryModel 必须是合法 JSON 对象：%1")
                        .arg(encoding == QStringLiteral("json")
                            ? modelError.errorString() : QStringLiteral("encoding 必须是 json")),
                    {}, QStringLiteral("TelemetryModel"), QStringLiteral("encoding"),
                    modelLine, modelColumn);
            } else {
                telemetryModel = modelDocument.object();
            }
        } else if (xml.name() == QLatin1String("ProtocolSources")) {
            const qint64 sourcesLine = xml.lineNumber();
            const qint64 sourcesColumn = xml.columnNumber();
            if (foundProtocolSources) {
                addIssue(&issues, QStringLiteral("error"),
                    QStringLiteral("PROTOCOL_SOURCES_DUPLICATE"),
                    QStringLiteral("TelemetryProtocol 不能包含多个 ProtocolSources。"), {},
                    QStringLiteral("ProtocolSources"), {}, sourcesLine, sourcesColumn);
                xml.skipCurrentElement();
                continue;
            }
            foundProtocolSources = true;
            const QString encoding = attribute(xml.attributes(), "encoding");
            const QString jsonText = xml.readElementText().trimmed();
            QJsonParseError sourcesError;
            const QJsonDocument sourcesDocument = encoding == QStringLiteral("json")
                ? QJsonDocument::fromJson(jsonText.toUtf8(), &sourcesError) : QJsonDocument{};
            if (encoding != QStringLiteral("json")
                || sourcesError.error != QJsonParseError::NoError
                || !sourcesDocument.isArray()) {
                addIssue(&issues, QStringLiteral("error"),
                    QStringLiteral("PROTOCOL_SOURCES_INVALID"),
                    QStringLiteral("ProtocolSources 必须是合法 JSON 数组：%1")
                        .arg(encoding == QStringLiteral("json")
                            ? sourcesError.errorString() : QStringLiteral("encoding 必须是 json")),
                    {}, QStringLiteral("ProtocolSources"), QStringLiteral("encoding"),
                    sourcesLine, sourcesColumn);
            } else {
                protocolSources = sourcesDocument.array();
            }
        } else {
            addIssue(&issues, QStringLiteral("error"),
                QStringLiteral("PROTOCOL_ROOT_CHILD_UNSUPPORTED"),
                QStringLiteral("TelemetryProtocol 含未建模的根子节点 %1。")
                    .arg(xml.name().toString()), {},
                QStringLiteral("TelemetryProtocol"), xml.name().toString(),
                xml.lineNumber(), xml.columnNumber());
            xml.skipCurrentElement();
        }
    }
    if (!foundTelemetryDefinitions)
        addIssue(&issues, QStringLiteral("error"),
            QStringLiteral("TELEMETRY_DEFINITIONS_MISSING"),
            QStringLiteral("TelemetryProtocol 缺少 TelemetryDefinitions 节点。"), {},
            QStringLiteral("TelemetryProtocol"), QStringLiteral("TelemetryDefinitions"),
            rootLine, rootColumn);
    if (xml.hasError())
        return fail(error, QStringLiteral("XML 语法错误（第 %1 行，第 %2 列）：%3")
            .arg(xml.lineNumber()).arg(xml.columnNumber()).arg(xml.errorString()));

    bool hasStructuralError = false;
    for (const QJsonValue& issue : issues)
        hasStructuralError = hasStructuralError
            || issue.toObject().value(QStringLiteral("severity")) == QStringLiteral("error");
    if (!hasStructuralError) {
        QTemporaryFile formulaValidationFile;
        if (formulaValidationFile.open()) {
            const QJsonObject validationProtocol{
                {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
                {QStringLiteral("protocolName"), protocolName},
                {QStringLiteral("telemetry"), telemetry}};
            QJsonObject validatedProtocol = validationProtocol;
            if (!telemetryModel.isEmpty())
                validatedProtocol.insert(QStringLiteral("telemetryModel"), telemetryModel);
            const QByteArray content = QJsonDocument(validatedProtocol).toJson();
            if (formulaValidationFile.write(content) == content.size()
                && formulaValidationFile.flush()) {
                formulaValidationFile.close();
                QVector<TelemetryDefinition> validationDefinitions;
                QString validationError;
                if (!ProtocolJsonCodec::loadFromFile(formulaValidationFile.fileName(),
                        &validationDefinitions, &validationError)) {
                    addIssue(&issues, QStringLiteral("error"),
                        QStringLiteral("PROTOCOL_MODEL_INVALID"), validationError);
                } else {
                    FormulaEngine formulaEngine;
                    QStringList formulaErrors;
                    formulaEngine.configure(validationDefinitions, &formulaErrors);
                    for (const QString& formulaError : formulaErrors) {
                        QString code = QStringLiteral("FORMULA_VALIDATION_ERROR");
                        for (const QString& candidate : {QStringLiteral("FORMULA_SYNTAX_ERROR"),
                                 QStringLiteral("FORMULA_UNKNOWN_VARIABLE"),
                                 QStringLiteral("FORMULA_UNKNOWN_FUNCTION"),
                                 QStringLiteral("FORMULA_CIRCULAR_DEPENDENCY"),
                                 QStringLiteral("FORMULA_INVALID_PARAMETER"),
                                 QStringLiteral("DERIVED_DEPENDENCY_MISSING"),
                                 QStringLiteral("FORMULA_DEPENDENCY_NOT_DECLARED")}) {
                            if (formulaError.contains(candidate)) { code = candidate; break; }
                        }
                        const QString telemetryId = formulaError.section(QLatin1Char(':'), 0, 0);
                        const auto location = formulaLocations.value(telemetryId, {-1, -1});
                        addIssue(&issues, QStringLiteral("error"), code, formulaError,
                            telemetryId, QStringLiteral("Formula"), QStringLiteral("expression"),
                            location.first, location.second);
                    }
                }
            }
        }
    }

    const QByteArray digest = QCryptographicHash::hash(filePath.toUtf8(), QCryptographicHash::Sha256).toHex().left(16);
    QJsonObject protocol{{QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
                         {QStringLiteral("protocolId"), protocolId},
                         {QStringLiteral("protocolName"), protocolName},
                         {QStringLiteral("telemetry"), telemetry}};
    if (!telemetryModel.isEmpty())
        protocol.insert(QStringLiteral("telemetryModel"), telemetryModel);
    if (!protocolSources.isEmpty())
        protocol.insert(QStringLiteral("protocolSources"), protocolSources);
    if (!protocolSources.isEmpty())
        protocol.insert(QStringLiteral("protocolSources"), protocolSources);
    if (!protocolVersion.isEmpty()) protocol.insert(QStringLiteral("protocolVersion"), protocolVersion);
    if (!createdAt.isEmpty()) protocol.insert(QStringLiteral("createdAt"), createdAt);
    if (!protocolDescription.isEmpty()) protocol.insert(QStringLiteral("description"), protocolDescription);
    if (!defaultEndianness.isEmpty()) protocol.insert(QStringLiteral("defaultEndianness"), defaultEndianness);
    if (!defaultBitNumbering.isEmpty()) protocol.insert(QStringLiteral("defaultBitNumbering"), defaultBitNumbering);
    if (rootAttributes.hasAttribute(QStringLiteral("edsByteOffset"))) {
        bool ok = false;
        const auto offset = attribute(rootAttributes, "edsByteOffset").toInt(&ok);
        if (!ok || offset < -65535 || offset > 65535)
            return fail(error, QStringLiteral("EDS 报文偏置无效。"));
        protocol.insert(QStringLiteral("edsByteOffset"), offset);
    }
    if (!defaultNewTelemetryStart.isEmpty())
        protocol.insert(QStringLiteral("defaultNewTelemetryStart"),
                        defaultNewTelemetryStart);
    if (rootAttributes.hasAttribute(QStringLiteral("telemetryIdFixedPrefix")))
        protocol.insert(QStringLiteral("telemetryIdFixedPrefix"), telemetryIdFixedPrefix);
    if (rootAttributes.hasAttribute(QStringLiteral("telemetryIdFixedSuffix")))
        protocol.insert(QStringLiteral("telemetryIdFixedSuffix"), telemetryIdFixedSuffix);
    if (!telemetryIdDefaultPacket.isEmpty())
        protocol.insert(QStringLiteral("telemetryIdDefaultPacket"), telemetryIdDefaultPacket);
    if (!telemetryIdIncludesPacketNumber.isEmpty())
        protocol.insert(QStringLiteral("telemetryIdIncludesPacketNumber"),
            telemetryIdIncludesPacketNumber.compare(
                QStringLiteral("true"), Qt::CaseInsensitive) == 0);
    if (!packetOrderText.isEmpty()) {
        QJsonParseError packetOrderError;
        const QJsonDocument packetOrderDocument = QJsonDocument::fromJson(
            packetOrderText.toUtf8(), &packetOrderError);
        if (packetOrderError.error == QJsonParseError::NoError
            && packetOrderDocument.isArray())
            protocol.insert(QStringLiteral("packetOrder"), packetOrderDocument.array());
    }
    if (!telemetryIdNumberStart.isEmpty())
        protocol.insert(QStringLiteral("telemetryIdNumberStart"), telemetryIdNumberStart);
    if (!telemetryIdNumberEnd.isEmpty())
        protocol.insert(QStringLiteral("telemetryIdNumberEnd"), telemetryIdNumberEnd);
    if (!telemetryIdNumberWidth.isEmpty())
        protocol.insert(QStringLiteral("telemetryIdNumberWidth"), telemetryIdNumberWidth);
    if (legacyMetadataSeen) {
        QString projectionError;
        QVector<TelemetryDefinition> projectedDefinitions;
        QJsonObject projectedMetadata;
        bool projected = ProtocolJsonCodec::loadFromObject(
            protocol, &projectedDefinitions, &projectionError, &projectedMetadata);
        if (projected) {
            const QJsonObject canonicalProtocol = ProtocolJsonCodec::toJsonObject(
                projectedDefinitions, projectedMetadata, &projectionError);
            if (canonicalProtocol.isEmpty() || !projectionError.isEmpty()) {
                projected = false;
            } else {
                protocol = canonicalProtocol;
                telemetry = protocol.value(QStringLiteral("telemetry")).toArray();
            }
        }
        if (!projected) {
            addIssue(&issues, QStringLiteral("error"),
                QStringLiteral("LEGACY_METADATA_PROJECTION_FAILED"),
                QStringLiteral("旧 LegacyMetadata 无法投影到规范字段：%1")
                    .arg(projectionError), {}, QStringLiteral("LegacyMetadata"), {}, -1, -1);
            QJsonArray withoutLegacy;
            for (const QJsonValue& value : protocol.value(QStringLiteral("telemetry")).toArray()) {
                QJsonObject definition = value.toObject();
                definition.remove(QStringLiteral("legacy"));
                withoutLegacy.append(definition);
            }
            protocol.insert(QStringLiteral("telemetry"), withoutLegacy);
            telemetry = withoutLegacy;
        }
    }
    int errors = 0, warnings = 0;
    for (const QJsonValue& issue : issues) {
        if (issue.toObject().value(QStringLiteral("severity")) == QStringLiteral("error")) ++errors;
        else ++warnings;
    }
    *draft = {{QStringLiteral("schema_version"), QStringLiteral("1.0")},
              {QStringLiteral("draft_id"), QStringLiteral("protocol-xml-import-%1").arg(QString::fromLatin1(digest))},
              {QStringLiteral("source_document"), QFileInfo(filePath).absoluteFilePath()},
              {QStringLiteral("status"), QStringLiteral("Draft")},
              {QStringLiteral("confirmed"), false},
              {QStringLiteral("protocol"), protocol},
              {QStringLiteral("tables"), QJsonArray{}},
              {QStringLiteral("issues"), issues},
              {QStringLiteral("statistics"), QJsonObject{{QStringLiteral("telemetry_count"), telemetry.size()},
                  {QStringLiteral("error_count"), errors}, {QStringLiteral("warning_count"), warnings}}}};
    if (error) error->clear();
    return true;
}

QString XmlProtocolCodec::issueLocation(const QJsonObject& issue, const QString& sourceFile)
{
    QStringList parts;
    const QString file = issue.value(QStringLiteral("source_document")).toString(sourceFile);
    if (!file.isEmpty()) parts.append(file);
    const qint64 line = issue.value(QStringLiteral("line")).toInteger(-1);
    const qint64 column = issue.value(QStringLiteral("column")).toInteger(-1);
    if (line > 0) {
        parts.append(column > 0 ? QStringLiteral("第 %1 行，第 %2 列").arg(line).arg(column)
                                : QStringLiteral("第 %1 行").arg(line));
    } else {
        const int table = issue.value(QStringLiteral("table_index")).toInt(-1);
        const int row = issue.value(QStringLiteral("row_index")).toInt(-1);
        if (table >= 0) parts.append(QStringLiteral("源表 %1（从 0 起）").arg(table));
        if (row >= 0) parts.append(QStringLiteral("源表行 %1（从 0 起，非 XML 物理行）").arg(row));
        if (table < 0 && row < 0) parts.append(QStringLiteral("位置未知"));
    }
    const QString node = issue.value(QStringLiteral("node")).toString();
    const QString attributeName = issue.value(QStringLiteral("attribute")).toString();
    if (!node.isEmpty()) parts.append(QStringLiteral("节点 %1").arg(node));
    if (!attributeName.isEmpty()) parts.append(QStringLiteral("属性/字段 %1").arg(attributeName));
    return parts.join(QStringLiteral("；"));
}

QString XmlProtocolCodec::issueText(const QJsonObject& issue, const QString& sourceFile)
{
    QStringList identity;
    const QString id = issue.value(QStringLiteral("telemetry_id")).toString();
    const QString field = issue.value(QStringLiteral("attribute")).toString(
        issue.value(QStringLiteral("field")).toString());
    if (!id.isEmpty()) identity.append(QStringLiteral("遥测 ID：%1").arg(id));
    if (!field.isEmpty()) identity.append(QStringLiteral("字段：%1").arg(field));
    QString text = issueLocation(issue, sourceFile);
    if (!identity.isEmpty()) text += QLatin1Char('\n') + identity.join(QStringLiteral("；"));
    text += QStringLiteral("\n%1 [%2]：%3")
        .arg(issue.value(QStringLiteral("severity")).toString(),
             issue.value(QStringLiteral("code")).toString(), issue.value(QStringLiteral("message")).toString());
    const QString suggestion = issue.value(QStringLiteral("suggestion")).toString();
    if (!suggestion.isEmpty()) text += QStringLiteral("\n建议：%1").arg(suggestion);
    return text;
}

bool XmlProtocolCodec::importDraft(const QString& filePath, QJsonObject* draft, QString* error)
{
    QString detail;
    if (!importDraftImpl(filePath, draft, &detail))
        return fail(error, QStringLiteral("文件：%1\n%2")
            .arg(QFileInfo(filePath).absoluteFilePath(), detail)
            + (detail.contains(QStringLiteral("行")) ? QString{} : QStringLiteral("\n位置未知")));

    // Capture standard XML source fields for diagnostics only. The converted
    // protocol is deliberately untouched, including its source row numbering.
    QJsonArray tables = draft->value(QStringLiteral("tables")).toArray();
    if (tables.isEmpty()) {
        QFile file(filePath);
        if (file.open(QIODevice::ReadOnly)) {
            QXmlStreamReader xml(&file);
            QJsonArray rows;
            while (!xml.atEnd()) {
                xml.readNext();
                const QString name = xml.name().toString();
                if (!xml.isStartElement() || (name != QLatin1String("Telemetry")
                    && name != QLatin1String("DerivedTelemetry")
                    && name != QLatin1String("LogicalTelemetry"))) continue;
                const qint64 line = xml.lineNumber(), column = xml.columnNumber();
                const QString telemetryId = xml.attributes().value(QStringLiteral("id")).toString();
                QJsonObject values;
                QStringList path;
                do {
                    if (xml.isStartElement()) {
                        path.append(xml.name().toString());
                        for (const auto& attribute : xml.attributes())
                            values.insert(path.join(QLatin1Char('/')) + QStringLiteral("/@")
                                + attribute.name().toString(), attribute.value().toString());
                    } else if (xml.isCharacters() && !xml.isWhitespace()) {
                        const QString key = path.join(QLatin1Char('/'));
                        values.insert(key, values.value(key).toString() + xml.text().toString());
                    } else if (xml.isEndElement()) path.removeLast();
                    if (path.isEmpty()) break;
                    xml.readNext();
                } while (!xml.atEnd());
                rows.append(QJsonObject{{QStringLiteral("row_index"), rows.size()},
                    {QStringLiteral("line"), line}, {QStringLiteral("column"), column},
                    {QStringLiteral("end_line"), xml.lineNumber()},
                    {QStringLiteral("end_column"), xml.columnNumber()},
                    {QStringLiteral("telemetry_id"), telemetryId},
                    {QStringLiteral("values"), values}});
            }
            tables.append(QJsonObject{{QStringLiteral("table_index"), 0},
                {QStringLiteral("rows"), rows}, {QStringLiteral("source_format"), QStringLiteral("TelemetryProtocolXml")}});
            draft->insert(QStringLiteral("tables"), tables);
        }
    }
    QJsonArray issues;
    for (const auto& value : draft->value(QStringLiteral("issues")).toArray()) {
        QJsonObject issue = value.toObject();
        issue.insert(QStringLiteral("source_document"), QFileInfo(filePath).absoluteFilePath());
        if (!issue.contains(QStringLiteral("telemetry_id"))) {
            const int tableIndex = issue.value(QStringLiteral("table_index")).toInt(-1);
            const int rowIndex = issue.value(QStringLiteral("row_index")).toInt(-1);
            for (const auto& tableValue : tables) {
                const QJsonObject table = tableValue.toObject();
                if (tableIndex < 0 || table.value(QStringLiteral("table_index")).toInt(-1) != tableIndex) continue;
                for (const auto& rowValue : table.value(QStringLiteral("rows")).toArray()) {
                    const QJsonObject row = rowValue.toObject();
                    if (rowIndex < 0 || row.value(QStringLiteral("row_index")).toInt(-1) != rowIndex) continue;
                    issue.insert(QStringLiteral("telemetry_id"), row.value(QStringLiteral("values")).toObject()
                        .value(QStringLiteral("ParaCode")).toString());
                }
            }
        }
        issues.append(issue);
    }
    draft->insert(QStringLiteral("issues"), issues);
    if (error) error->clear();
    return true;
}

bool XmlProtocolCodec::loadFromFile(
    const QString& filePath, QVector<TelemetryDefinition>* definitions, QString* error,
    QJsonObject* metadata)
{
    QJsonObject draft;
    if (!importDraft(filePath, &draft, error)) return false;
    const QJsonArray issues = draft.value(QStringLiteral("issues")).toArray();
    for (const QJsonValue& value : issues) {
        if (value.toObject().value(QStringLiteral("severity")) == QStringLiteral("error"))
            return fail(error, issueText(value.toObject(), filePath));
    }
    ProtocolImportDraft acceptedDraft;
    if (!acceptedDraft.loadFromJson(draft, error)
        || !acceptedDraft.confirm(error))
        return false;
    QJsonObject formalProtocol;
    if (!acceptedDraft.toFormalProtocol(&formalProtocol, error)) return false;
    QJsonObject formalMetadata;
    if (!ProtocolJsonCodec::loadFromObject(formalProtocol, definitions, error,
                                           &formalMetadata))
        return false;
    if (metadata) *metadata = std::move(formalMetadata);
    if (error) error->clear();
    return true;
}


bool XmlProtocolCodec::saveSatelliteToFile(
    const QString& filePath, const QVector<TelemetryDefinition>& definitions,
    const QString& protocolId, const QString& protocolName, QString* error,
    const QJsonObject& metadata)
{
    auto header = metadata;
    header.insert("protocolId", protocolId.isEmpty() ? QStringLiteral("protocol-001") : protocolId);
    header.insert("protocolName", protocolName.isEmpty() ? QStringLiteral("遥测协议") : protocolName);
    const auto protocol = ProtocolJsonCodec::toJsonObject(definitions,header,error);
    if (protocol.isEmpty()) return false;
    QVector<TelemetryDefinition> normalized;
    QJsonObject normalizedHeader;
    if (!ProtocolJsonCodec::loadFromObject(protocol,&normalized,error,&normalizedHeader)) return false;
    const auto visible = satelliteTree(normalized,normalizedHeader);
    if (visible.isEmpty()) return fail(error,QStringLiteral("Satellite XML 内容无效或文件过大。"));
    const auto extension = QByteArray(satelliteExtension)
        + QJsonDocument(protocol).toJson(QJsonDocument::Compact).toBase64() + "?>\n";
    if (visible.size()+extension.size() > maxSatelliteFile)
        return fail(error,QStringLiteral("Satellite XML 文件超过 64 MiB。"));
    QSaveFile output(filePath);
    if (!output.open(QIODevice::WriteOnly) || output.write(visible) != visible.size()
        || output.write(extension) != extension.size() || !output.commit())
        return fail(error,QStringLiteral("无法写入 Satellite XML：%1").arg(output.errorString()));
    return true;
}

bool XmlProtocolCodec::saveToFile(
    const QString& filePath, const QVector<TelemetryDefinition>& definitions,
    const QString& protocolId, const QString& protocolName, QString* error,
    const QJsonObject& metadata)
{
    const QJsonObject telemetryModel = metadata.value(QStringLiteral("telemetryModel")).toObject();
    const bool hasPacketBindings = std::any_of(definitions.cbegin(), definitions.cend(),
        [](const TelemetryDefinition& definition) {
            return !definition.packetBindings.isEmpty();
        });
    if (telemetryModel.isEmpty() && hasPacketBindings)
        return fail(error, QStringLiteral(
            "TelemetryProtocol XML 保存失败：定义包含 PacketBinding，但缺少 TelemetryModel。"));
    if (!telemetryModel.isEmpty()) {
        const QJsonObject probe{{QStringLiteral("telemetryModel"), telemetryModel}};
        if (!TelemetryProtocolModel::validate(probe, error)
            || !TelemetryProtocolModel::validatePacketBindings(definitions, telemetryModel, error))
            return false;
    }
    QSaveFile file(filePath);
    if (!file.open(QIODevice::WriteOnly))
        return fail(error, QStringLiteral("无法创建 XML：%1").arg(file.errorString()));
    QXmlStreamWriter xml(&file);
    xml.setAutoFormatting(true);
    xml.writeStartDocument(QStringLiteral("1.0"));
    xml.writeStartElement(QStringLiteral("TelemetryProtocol"));
    xml.writeAttribute(QStringLiteral("schemaVersion"), QStringLiteral("1.0"));
    xml.writeAttribute(QStringLiteral("protocolId"), protocolId.isEmpty() ? QStringLiteral("protocol-001") : protocolId);
    xml.writeAttribute(QStringLiteral("protocolName"), protocolName.isEmpty() ? QStringLiteral("遥测协议") : protocolName);
    for (const QString& key : {QStringLiteral("protocolVersion"), QStringLiteral("createdAt"),
             QStringLiteral("description"), QStringLiteral("defaultEndianness"),
             QStringLiteral("defaultBitNumbering"),
             QStringLiteral("edsByteOffset"), QStringLiteral("defaultNewTelemetryStart"),
             QStringLiteral("telemetryIdDefaultPacket"),
             QStringLiteral("telemetryIdIncludesPacketNumber"),
             QStringLiteral("telemetryIdNumberStart"),
             QStringLiteral("telemetryIdNumberEnd"), QStringLiteral("telemetryIdNumberWidth")}) {
        const QString value = metadata.value(key).toVariant().toString();
        if (!value.isEmpty()) xml.writeAttribute(key, value);
    }
    for (const QString& key : {QStringLiteral("telemetryIdFixedPrefix"),
                               QStringLiteral("telemetryIdFixedSuffix")}) {
        if (metadata.contains(key)) xml.writeAttribute(key, metadata.value(key).toString());
    }
    if (metadata.value(QStringLiteral("packetOrder")).isArray()) {
        xml.writeAttribute(QStringLiteral("packetOrder"), QString::fromUtf8(
            QJsonDocument(metadata.value(QStringLiteral("packetOrder")).toArray())
                .toJson(QJsonDocument::Compact)));
    }
    xml.writeStartElement(QStringLiteral("TelemetryDefinitions"));

    const auto writeTypedMembership = [&xml](const TelemetryDefinition& definition) {
        if (!definition.normalRange.isEmpty()) xml.writeAttribute("normalRange", definition.normalRange);
        if (!definition.displayType.isEmpty()) xml.writeAttribute("displayType", definition.displayType);
        if (!definition.sourceFunction.isEmpty()) xml.writeAttribute("sourceFunction", definition.sourceFunction);
        if (!definition.sourceCoefficient.isEmpty()) xml.writeAttribute("sourceCoefficient", definition.sourceCoefficient);
        if (!definition.satelliteAttributes.isEmpty())
            xml.writeAttribute("satelliteAttributes", QString::fromUtf8(
                QJsonDocument(definition.satelliteAttributes).toJson(QJsonDocument::Compact)));
        for (const QString& sourceId : definition.sourceIds) {
            xml.writeEmptyElement(QStringLiteral("SourceId"));
            xml.writeAttribute(QStringLiteral("id"), sourceId);
        }
        for (const TelemetryPacketBinding& binding : definition.packetBindings) {
            xml.writeEmptyElement(QStringLiteral("PacketBinding"));
            xml.writeAttribute(QStringLiteral("packetId"), binding.packetId);
            xml.writeAttribute(QStringLiteral("sourceId"), binding.sourceId);
        }
        if (!definition.decodeCondition.isEmpty()) {
            xml.writeStartElement(QStringLiteral("DecodeCondition"));
            xml.writeAttribute(QStringLiteral("encoding"), QStringLiteral("json"));
            xml.writeCharacters(QString::fromUtf8(QJsonDocument(definition.decodeCondition)
                .toJson(QJsonDocument::Compact)));
            xml.writeEndElement();
        }
    };

    QSet<QString> writtenPhysicalFields;
    for (const TelemetryDefinition& definition : definitions) {
        if (definition.isDerivedBitField && !definition.sourceFieldId.isEmpty()) {
            if (writtenPhysicalFields.contains(definition.sourceFieldId)) continue;
            writtenPhysicalFields.insert(definition.sourceFieldId);
            const auto first = std::find_if(definitions.cbegin(), definitions.cend(), [&](const auto& item) {
                return item.sourceFieldId == definition.sourceFieldId;
            });
            xml.writeStartElement(QStringLiteral("PhysicalField"));
            xml.writeAttribute(QStringLiteral("id"), definition.sourceFieldId);
            xml.writeAttribute(QStringLiteral("name"), first->sourceFieldName.isEmpty()
                ? first->name : first->sourceFieldName);
            xml.writeAttribute(QStringLiteral("streamPosition"), QString::number(first->streamPosition));
            xml.writeAttribute(QStringLiteral("byteLength"), QString::number(first->declaredLength));
            xml.writeAttribute(QStringLiteral("streamBit"), QString::number(first->streamBit));
            xml.writeAttribute(QStringLiteral("bitNumbering"), first->bitNumbering == BitNumbering::MSB0 ? QStringLiteral("MSB0") : QStringLiteral("LSB0"));
            xml.writeAttribute(QStringLiteral("endianness"), first->endianness == Endianness::LittleEndian ? QStringLiteral("LittleEndian") : QStringLiteral("BigEndian"));
            for (const auto& logical : definitions) {
                if (logical.sourceFieldId != definition.sourceFieldId) continue;
                xml.writeStartElement(QStringLiteral("LogicalTelemetry"));
                xml.writeAttribute(QStringLiteral("id"), logical.id);
                xml.writeAttribute(QStringLiteral("name"), logical.name);
                xml.writeAttribute(QStringLiteral("sourceSymbol"), logical.sourceSymbol);
                xml.writeAttribute(QStringLiteral("lsb"), QString::number(logical.bitLsb));
                xml.writeAttribute(QStringLiteral("width"), QString::number(logical.bitWidth));
                xml.writeAttribute(QStringLiteral("signed"), logical.bitFieldSigned
                    ? QStringLiteral("true") : QStringLiteral("false"));
                if (!logical.signTelemetryId.isEmpty())
                    xml.writeAttribute(QStringLiteral("signTelemetryId"), logical.signTelemetryId);
                xml.writeAttribute(QStringLiteral("unit"), logical.unit);
                xml.writeAttribute(QStringLiteral("subsystem"), logical.subsystem);
                xml.writeAttribute(QStringLiteral("enabled"), logical.enabled
                    ? QStringLiteral("true") : QStringLiteral("false"));
                xml.writeAttribute(QStringLiteral("availability"), logical.availability);
                writeTypedMembership(logical);
                for (auto it = logical.enumMapping.cbegin(); it != logical.enumMapping.cend(); ++it) {
                    xml.writeEmptyElement(QStringLiteral("ValueMap"));
                    xml.writeAttribute(QStringLiteral("value"), QString::number(it.key()));
                    xml.writeAttribute(QStringLiteral("text"), it.value());
                }
                if (!logical.description.isEmpty()) xml.writeTextElement(QStringLiteral("Description"), logical.description);
                xml.writeEndElement();
            }
            xml.writeEndElement();
            continue;
        }
        xml.writeStartElement(definition.isDerived ? QStringLiteral("DerivedTelemetry") : QStringLiteral("Telemetry"));
        xml.writeAttribute(QStringLiteral("id"), definition.id);
        xml.writeAttribute(QStringLiteral("name"), definition.name);
        xml.writeAttribute(QStringLiteral("sourceSymbol"), definition.sourceSymbol);
        xml.writeAttribute(QStringLiteral("subsystem"), definition.subsystem);
        xml.writeAttribute(QStringLiteral("dataType"), ProtocolJsonCodec::dataTypeToString(definition.dataType));
        if (!definition.rawFloatPaddingMode.isEmpty())
            xml.writeAttribute(QStringLiteral("rawFloatPaddingMode"),
                               definition.rawFloatPaddingMode);
        xml.writeAttribute(QStringLiteral("semanticType"),
            definition.semanticType == TelemetrySemanticType::Enum ? QStringLiteral("Enum")
                : definition.semanticType == TelemetrySemanticType::BitField
                    ? QStringLiteral("BitField") : QStringLiteral("Numeric"));
        xml.writeAttribute(QStringLiteral("unit"), definition.unit);
        xml.writeAttribute(QStringLiteral("enabled"), definition.enabled ? QStringLiteral("true") : QStringLiteral("false"));
        xml.writeAttribute(QStringLiteral("availability"), definition.availability);
        if (!definition.signTelemetryId.isEmpty())
            xml.writeAttribute(QStringLiteral("signTelemetryId"), definition.signTelemetryId);
        if (definition.elementCount > 1) {
            xml.writeAttribute(QStringLiteral("elementCount"), QString::number(definition.elementCount));
            xml.writeAttribute(QStringLiteral("elementLength"), QString::number(definition.elementLength));
        }
        writeTypedMembership(definition);
        if (!definition.isDerived) {
            xml.writeStartElement(QStringLiteral("SourceField"));
            xml.writeAttribute(QStringLiteral("streamPosition"), QString::number(definition.streamPosition));
            xml.writeAttribute(QStringLiteral("declaredLength"), QString::number(definition.declaredLength));
            xml.writeAttribute(QStringLiteral("streamBit"), QString::number(definition.streamBit));
            xml.writeAttribute(QStringLiteral("bitLsb"), QString::number(definition.bitLsb));
            xml.writeAttribute(QStringLiteral("bitWidth"), QString::number(definition.bitWidth));
            xml.writeAttribute(QStringLiteral("bitFieldSigned"), definition.bitFieldSigned
                ? QStringLiteral("true") : QStringLiteral("false"));
            xml.writeAttribute(QStringLiteral("bitNumbering"), definition.bitNumbering == BitNumbering::MSB0
                ? QStringLiteral("MSB0") : definition.bitNumbering == BitNumbering::LSB0
                    ? QStringLiteral("LSB0") : QStringLiteral("Unspecified"));
            xml.writeAttribute(QStringLiteral("sourceSymbol"), definition.sourceSymbol);
            xml.writeAttribute(QStringLiteral("endianness"), definition.endianness == Endianness::LittleEndian ? QStringLiteral("LittleEndian") : QStringLiteral("BigEndian"));
            for (const TelemetryPosition& position : definition.positions) {
                xml.writeEmptyElement(QStringLiteral("Position"));
                xml.writeAttribute(QStringLiteral("byteOffset"),
                                   QString::number(position.byteOffset));
                xml.writeAttribute(QStringLiteral("bit"), QString::number(position.bit));
            }
            xml.writeEndElement();
            xml.writeEmptyElement(QStringLiteral("Conversion"));
            if (definition.scale.has_value())
                xml.writeAttribute(QStringLiteral("scale"), QString::number(*definition.scale, 'g', 17));
            xml.writeAttribute(QStringLiteral("bias"), QString::number(definition.bias, 'g', 17));
            if (definition.engineeringType.has_value())
                xml.writeAttribute(QStringLiteral("outputType"),
                    ProtocolJsonCodec::dataTypeToString(*definition.engineeringType));
        }
        for (auto it = definition.enumMapping.cbegin(); it != definition.enumMapping.cend(); ++it) {
            xml.writeEmptyElement(QStringLiteral("ValueMap"));
            xml.writeAttribute(QStringLiteral("value"), QString::number(it.key()));
            xml.writeAttribute(QStringLiteral("text"), it.value());
        }
        if (definition.formula) {
            xml.writeStartElement(QStringLiteral("Formula"));
            xml.writeAttribute(QStringLiteral("type"),
                               ProtocolJsonCodec::formulaTypeToString(definition.formula->type));
            if (!definition.formula->formulaId.isEmpty())
                xml.writeAttribute(QStringLiteral("formulaId"), definition.formula->formulaId);
            xml.writeAttribute(QStringLiteral("expression"), definition.formula->expression);
            if (!definition.formula->outputUnit.isEmpty())
                xml.writeAttribute(QStringLiteral("outputUnit"), definition.formula->outputUnit);
            xml.writeAttribute(QStringLiteral("missingPolicy"),
                definition.formula->missingPolicy == MissingDependencyPolicy::KeepLast
                    ? QStringLiteral("KeepLast")
                    : definition.formula->missingPolicy == MissingDependencyPolicy::UseDefault
                        ? QStringLiteral("UseDefault") : QStringLiteral("Invalid"));
            xml.writeAttribute(QStringLiteral("maxAgeMs"),
                               QString::number(definition.formula->maxAgeMs));
            for (const QString& dependency : definition.formula->dependencies) {
                xml.writeEmptyElement(QStringLiteral("Dependency"));
                xml.writeAttribute(QStringLiteral("id"), dependency);
            }
            if (!definition.formula->parameters.isEmpty()) {
                xml.writeStartElement(QStringLiteral("Parameters"));
                xml.writeAttribute(QStringLiteral("encoding"), QStringLiteral("json"));
                xml.writeCharacters(QString::fromUtf8(QJsonDocument(
                    QJsonObject::fromVariantMap(definition.formula->parameters))
                    .toJson(QJsonDocument::Compact)));
                xml.writeEndElement();
            }
            xml.writeEndElement();
        }
        if (!definition.description.isEmpty()) xml.writeTextElement(QStringLiteral("Description"), definition.description);
        xml.writeEndElement();
    }
    xml.writeEndElement();
    if (!telemetryModel.isEmpty()) {
        xml.writeStartElement(QStringLiteral("TelemetryModel"));
        xml.writeAttribute(QStringLiteral("encoding"), QStringLiteral("json"));
        xml.writeCharacters(QString::fromUtf8(
            QJsonDocument(telemetryModel).toJson(QJsonDocument::Compact)));
        xml.writeEndElement();
    }
    if (metadata.value(QStringLiteral("protocolSources")).isArray()
        && !metadata.value(QStringLiteral("protocolSources")).toArray().isEmpty()) {
        xml.writeStartElement(QStringLiteral("ProtocolSources"));
        xml.writeAttribute(QStringLiteral("encoding"), QStringLiteral("json"));
        xml.writeCharacters(QString::fromUtf8(QJsonDocument(
            metadata.value(QStringLiteral("protocolSources")).toArray())
            .toJson(QJsonDocument::Compact)));
        xml.writeEndElement();
    }
    xml.writeEndElement();
    xml.writeEndDocument();
    if (!file.commit()) return fail(error, QStringLiteral("无法提交 XML：%1").arg(file.errorString()));
    if (error) error->clear();
    return true;
}
