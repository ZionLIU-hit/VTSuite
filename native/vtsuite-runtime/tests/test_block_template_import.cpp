#include "core/CommandCore.h"
#include "core/CommandDecoder.h"
#include "core/ProtocolService.h"
#include "io/BlockTemplateXmlImporter.h"
#include <QFile>
#include <QTemporaryDir>
#include <QTest>

using namespace vtc;

class BlockTemplateImportTest : public QObject {
    Q_OBJECT
private slots:
    void combinationsPreserveSelectionAndEncoding();
    void combinationRoundTripAndOneByteCodes();
    void unsupportedPacketIsReportedAndMalformedXmlFails();
    void scalarWidthsAndMultiplicativeScale();
    void structImportKeepsScaleAndDoesNotInstallSourceValues();
    void fixedRawPaddingSurvivesPersistence();
    void nestedPacketUsesExistingLengthsAndChecksumFields();
    void actualTw2File();
};

namespace {
QByteArray packet(const QByteArray &rows, const QByteArray &kind = "OrderParameterTemplate") {
    return QByteArray(R"XML(<BlockTemplateConfig xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><DataBlockList>
<ModelBase xsi:type="DataBlock" Name="TCKR20 GNC控制指令1" IsFiexdBytes="true" FiexdByte="170" FiexdByteEnum="0" FiexdByteLenth="5">
<Endian>0</Endian><Header><Parameters>
<DataHeaderParameter DataType="3" Value="0x1601" DataHeaderEnum="1"/>
<DataHeaderParameter DataType="3" Value="0xC000" DataHeaderEnum="1"/>
<DataHeaderParameter DataType="3" DataHeaderEnum="2" Equivalent="1"/>
</Parameters></Header><Tail IsCheckout="true" CheckoutOpreate="0" LeftOffset="0" RightOffset="0"/>
<Childs><ModelBase xsi:type="DataArea" Name="GNCC"><DataPageList><DataPage Name="GNCC控制指令1">
<SelectedTemplate xsi:type=")XML") + kind + QByteArray(R"XML("><DescribleList><ParameterDescrible DataType="3"><Value>0xFFFF</Value></ParameterDescrible></DescribleList></SelectedTemplate>
<Parameters>)XML") + rows + QByteArray(R"XML(</Parameters></DataPage></DataPageList></ModelBase></Childs>
</ModelBase></DataBlockList></BlockTemplateConfig>)XML");
}
QByteArray option(const QByteArray &name, const QByteArray &code, const QByteArray &prefix = "0x2003") {
    return QByteArray(R"XML(<ParameterTemplate xsi:type="OrderParameterTemplate"><DescribleList>
<ParameterDescrible DataType="3" IsAutoIncrement="false"><Value>)XML") + prefix + QByteArray(R"XML(</Value></ParameterDescrible>
<ParameterDescrible DataType="3" IsAutoIncrement="false"><Value>)XML") + code + QByteArray(R"XML(</Value></ParameterDescrible>
</DescribleList><DataList><ParameterData Name="指令名称"><Parameter xsi:type="ParameterOnlyView" ViewName=")XML")
        + name + QByteArray(R"XML("/></ParameterData></DataList></ParameterTemplate>)XML");
}
bool parse(const QByteArray &xml, QList<CommandDefinition> *commands, QStringList *warnings, QString *error) {
    QTemporaryDir temp; QFile file(temp.filePath("test.xml"));
    if (!file.open(QIODevice::WriteOnly)) return false;
    file.write(xml); file.close();
    ProtocolService service;
    return service.parse(QJsonObject{{"path", file.fileName()}}, commands, warnings, error);
}
}



void BlockTemplateImportTest::combinationsPreserveSelectionAndEncoding() {
    QList<CommandDefinition> commands; QStringList warnings; QString error;
    const auto xml = packet(option("喷气调姿", "0x0100") + option("动量轮调姿", "0x0101"));
    QVERIFY2(parse(xml, &commands, &warnings, &error), qPrintable(error));
    QCOMPARE(commands.size(), 1);
    const auto &command = commands.first();
    QCOMPARE(command.commandId, QString("TCKR20"));
    QCOMPARE(command.fields.size(), 1);
    QCOMPARE(command.fields.first().inputOptions.size(), 2);
    QCOMPARE(command.fields.first().inputType, QString("指令组合"));
    CommandEncoder encoder;
    auto preview = encoder.preview(command, {{"指令组合", "喷气调姿"}}, {});
    QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
    QCOMPARE(preview.encoded, QByteArray::fromHex("1601C000000520030100AACE"));
    QVERIFY(!encoder.preview(command, {{"指令组合", "未知操作"}}, {}).ok);
    QVERIFY(!encoder.preview(command, {}, {}).ok);
    // Existing channel + command-word definitions still encode identically.
    CommandDefinition old = command; old.fields.clear(); old.autoReserve = true;
    FieldDefinition channel; channel.name = "通道"; channel.inputType = "uint08";
    FieldDefinition code = channel; code.name = "指令字";
    old.fields = {channel, code};
    const auto legacy = encoder.preview(old, {{"通道", 1}, {"指令字", 0}}, {});
    QVERIFY(legacy.ok); QCOMPARE(legacy.encoded, preview.encoded);
}

void BlockTemplateImportTest::combinationRoundTripAndOneByteCodes() {
    CommandDefinition command; command.commandId = "TC03"; command.name = "选项"; command.packetType = 3;
    FieldDefinition field; field.name = "选择"; field.inputType = "指令组合";
    field.inputOptions = QJsonArray{QJsonObject{{"label", "零一"}, {"value", "01"}}, QJsonObject{{"label", "十六"}, {"value", "10"}}};
    command.fields = {field};
    QString error; CommandDefinition restored;
    QVERIFY2(CommandCatalog::fromJson(CommandCatalog::toJson(command), &restored, &error), qPrintable(error));
    QCOMPARE(restored.fields[0].inputOptions[0].toObject().value("value").toString(), QString("01"));
    CommandEncoder encoder;
    auto result = encoder.preview(restored, {{"选择", "十六"}}, {});
    QVERIFY(result.ok); QCOMPARE(result.encoded.mid(8, 1), QByteArray::fromHex("10"));
    const auto raw = encoder.preview(restored, {{"选择", "10"}}, {});
    QVERIFY(raw.ok); QCOMPARE(raw.encoded, result.encoded);
    QVERIFY(!encoder.preview(restored, {{"选择", "FF"}}, {}).ok);
    ProtocolService service; QByteArray xml;
    QVERIFY2(service.exportCatalog({restored}, "xml", {}, &xml, &error), qPrintable(error));
    QList<CommandDefinition> roundTrip; QStringList warnings;
    QVERIFY2(parse(xml, &roundTrip, &warnings, &error), qPrintable(error));
    QCOMPARE(roundTrip[0].fields[0].inputOptions, restored.fields[0].inputOptions);
}

void BlockTemplateImportTest::unsupportedPacketIsReportedAndMalformedXmlFails() {
    auto xml = packet(option("操作", "0x0100"));
    const QByteArray unsupported = R"XML(<ModelBase xsi:type="DataBlock" Name="外层"><Childs><ModelBase xsi:type="DataBlock" Name="内层"/></Childs></ModelBase>)XML";
    xml.replace("</DataBlockList>", unsupported + "</DataBlockList>");
    QList<CommandDefinition> commands; QStringList warnings; QString error;
    QVERIFY2(parse(xml, &commands, &warnings, &error), qPrintable(error));
    QCOMPARE(commands.size(), 1);
    QVERIFY(warnings.join('\n').contains("外层"));
    QVERIFY(warnings.join('\n').contains("嵌套"));
    xml.chop(10);
    QVERIFY(!parse(xml, &commands, &warnings, &error));
    QVERIFY(commands.isEmpty());
    // Invalid option cannot masquerade as a successfully imported packet.
    QVERIFY(!parse(packet(option("坏码", "bad")), &commands, &warnings, &error));
}

void BlockTemplateImportTest::scalarWidthsAndMultiplicativeScale() {
    QString error; QByteArray bytes; FieldDefinition field; field.name = "数值";
    field.inputType = "uint24";
    QVERIFY2(CommandEncoder::encodeField(field, "0x123456", &bytes, &error), qPrintable(error));
    QCOMPARE(bytes, QByteArray::fromHex("123456"));
    bytes.clear(); field.inputType = "sint48";
    QVERIFY(CommandEncoder::encodeField(field, -2, &bytes, &error));
    QCOMPARE(bytes, QByteArray::fromHex("FFFFFFFFFFFE"));
    bytes.clear(); field.inputType = "sint16"; field.scale = 100;
    QVERIFY(CommandEncoder::encodeField(field, 1.25, &bytes, &error));
    QCOMPARE(bytes, QByteArray::fromHex("007D"));
}

void BlockTemplateImportTest::structImportKeepsScaleAndDoesNotInstallSourceValues() {
    auto row = [](const QString &name, int type, const QString &value, const QString &scale) {
        return QString(R"XML(<ParameterTemplate xsi:type="AllStructParameterTemplate"><DataList>
<ParameterData Name="名称"><Parameter xsi:type="ParameterOnlyView" ViewName="%1"/></ParameterData>
<ParameterData Name="数据类型"><Parameter xsi:type="ParameterDataType" DataType="%2"/></ParameterData>
<ParameterData Name="数值"><Parameter xsi:type="ParameterValue"><Value>%3</Value></Parameter></ParameterData>
<ParameterData Name="当量"><Parameter xsi:type="ParameterEquivalent"><Equivalent>%4</Equivalent></Parameter></ParameterData>
</DataList></ParameterTemplate>)XML").arg(name).arg(type).arg(value, scale).toUtf8();
    };
    auto xml = packet(row("块类型", 1, "0x20", "1") + row("数据有效长度", 1, "2", "1")
                      + row("角度", 3, "12.5", "100"), "AllStructParameterTemplate");
    xml.replace("IsFiexdBytes=\"true\"", "IsFiexdBytes=\"false\"");
    QList<CommandDefinition> commands; QStringList warnings; QString error;
    QVERIFY2(parse(xml, &commands, &warnings, &error), qPrintable(error));
    QCOMPARE(commands.size(), 1); QCOMPARE(commands[0].fields.size(), 1);
    const auto &field = commands[0].fields[0];
    QCOMPARE(field.scale, 100.0); QVERIFY(field.inputValue.isUndefined());
    QCOMPARE(field.metadata.value("source_value").toString(), QString("12.5"));
    const auto preview = CommandEncoder().preview(commands[0], {{"角度", 1.25}}, {});
    QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
    QCOMPARE(preview.encoded.mid(8, 2), QByteArray::fromHex("007D"));
}

void BlockTemplateImportTest::fixedRawPaddingSurvivesPersistence() {
    CommandDefinition command; command.commandId = "FIXED_RAW"; command.name = "固定原码";
    FieldDefinition field; field.name = "填充"; field.inputType = "原码"; field.inputMode = "fixed";
    field.fixedValue = "AA 00 AA"; command.fields = {field};
    QString error; CommandDefinition restored;
    QVERIFY2(CommandCatalog::fromJson(CommandCatalog::toJson(command), &restored, &error), qPrintable(error));
    QCOMPARE(restored.fields[0].inputMode, QString("fixed"));
    const auto result = CommandEncoder().preview(restored, {}, {});
    QVERIFY2(result.ok, qPrintable(result.errorMessage));
    QCOMPARE(result.encoded.mid(8, 3), QByteArray::fromHex("AA00AA"));
    QCOMPARE(CommandDecoder().decode(result.encoded, QList<CommandDefinition>{restored}).status, CommandDecodeStatus::UniqueMatch);
}

void BlockTemplateImportTest::nestedPacketUsesExistingLengthsAndChecksumFields() {
    const QByteArray rows = R"XML(
<ParameterTemplate xsi:type="AllStructParameterTemplate"><DataList>
<ParameterData Name="名称"><Parameter xsi:type="ParameterOnlyView" ViewName="指令ID"/></ParameterData>
<ParameterData Name="数值"><Parameter xsi:type="ParameterValue"><Value>0x17</Value></Parameter></ParameterData>
<ParameterData Name="数据类型"><Parameter xsi:type="ParameterDataType" DataType="1"/></ParameterData>
</DataList></ParameterTemplate>
<ParameterTemplate xsi:type="AllStructParameterTemplate"><DataList>
<ParameterData Name="名称"><Parameter xsi:type="ParameterOnlyView" ViewName="参数A"/></ParameterData>
<ParameterData Name="数据类型"><Parameter xsi:type="ParameterDataType" DataType="1"/></ParameterData>
</DataList></ParameterTemplate>
<ParameterTemplate xsi:type="AllStructParameterTemplate"><DataList>
<ParameterData Name="名称"><Parameter xsi:type="ParameterOnlyView" ViewName="参数B"/></ParameterData>
<ParameterData Name="数据类型"><Parameter xsi:type="ParameterDataType" DataType="1"/></ParameterData>
</DataList></ParameterTemplate>)XML";
    auto xml = packet(rows, "AllStructParameterTemplate");
    xml.replace("FiexdByteEnum=\"0\"", "FiexdByteEnum=\"1\"");
    xml.replace("FiexdByteLenth=\"5\"", "FiexdByteLenth=\"1\"");
    const QByteArray inner = R"XML(<Childs><ModelBase xsi:type="DataBlock" Name="内部操作" IsFiexdBytes="false">
<Header><Parameters>
<DataHeaderParameter Name="块类型" DataType="1" DataHeaderEnum="1" Value="0x02"/>
<DataHeaderParameter Name="数据有效长度" DataType="1" DataHeaderEnum="2" Equivalent="1" LeftOffset="7" RightOffset="3"/>
<DataHeaderParameter Name="通道号" DataType="3" DataHeaderEnum="1" Value="0x0003"/>
<DataHeaderParameter Name="指令长度N" DataType="1" DataHeaderEnum="2" Equivalent="1" LeftOffset="3" RightOffset="2"/>
<DataHeaderParameter Name="回复数据长度" DataType="1" DataHeaderEnum="1" Value="0"/>
<DataHeaderParameter Name="指令同步字" DataType="3" DataHeaderEnum="1" Value="0xEB90"/>
<DataHeaderParameter Name="指令长度" DataType="1" DataHeaderEnum="2" Equivalent="1" LeftOffset="0" RightOffset="2"/>
</Parameters></Header><Tail IsCheckout="true" CheckoutOpreate="13" LeftOffset="3" RightOffset="0"/>
<Childs><ModelBase xsi:type="DataArea")XML";
    xml.replace("<Childs><ModelBase xsi:type=\"DataArea\"", inner);
    xml.replace("</DataPageList></ModelBase></Childs>", "</DataPageList></ModelBase></Childs></ModelBase></Childs>");
    QList<CommandDefinition> commands; QStringList warnings; QString error;
    QVERIFY2(parse(xml, &commands, &warnings, &error), qPrintable(error));
    QCOMPARE(commands.size(), 1);
    const auto &command = commands.first();
    const auto preview = CommandEncoder().preview(command, {{"参数A", 1}, {"参数B", 2}}, {});
    QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
    QCOMPARE(preview.encoded, QByteArray::fromHex("1601C000000F020D00030800EB9005170102019AAAF9"));
    QCOMPARE(preview.fieldLengths.size(), 2); QCOMPARE(preview.fieldChecksums.size(), 1);
    QCOMPARE(CommandDecoder().decode(preview.encoded, QList<CommandDefinition>{command}).status, CommandDecodeStatus::UniqueMatch);
    ProtocolService service; QByteArray saved;
    QVERIFY(service.exportCatalog({command}, "xml", {}, &saved, &error));
    QList<CommandDefinition> reopened;
    QVERIFY2(parse(saved, &reopened, &warnings, &error), qPrintable(error));
    QCOMPARE(CommandEncoder().preview(reopened[0], {{"参数A", 1}, {"参数B", 2}}, {}).encoded, preview.encoded);
    // Source header Bit4 + Bit1 + Bit3 constants must stay in wire order.
    auto packedHeader = xml;
    packedHeader.replace(R"XML(<DataHeaderParameter Name="回复数据长度" DataType="1" DataHeaderEnum="1" Value="0"/>)XML",
        R"XML(<DataHeaderParameter Name="高四位" DataType="17" DataHeaderEnum="1" Value="10"/>
<DataHeaderParameter Name="中间位" DataType="14" DataHeaderEnum="1" Value="1"/>
<DataHeaderParameter Name="低三位" DataType="16" DataHeaderEnum="1" Value="5"/>)XML");
    QVERIFY2(parse(packedHeader, &reopened, &warnings, &error), qPrintable(error));
    auto expectedHeader = preview.encoded; expectedHeader[11] = char(0xAD); expectedHeader[expectedHeader.size() - 1] = char(0xA6);
    QCOMPARE(CommandEncoder().preview(reopened[0], {{"参数A", 1}, {"参数B", 2}}, {}).encoded, expectedHeader);
    auto packedRows = xml;
    for (const auto &name : {QByteArray("A"), QByteArray("B")}) {
        const QByteArray prefix = QByteArray("ViewName=\"参数") + name + QByteArray("\"/></ParameterData>\n<ParameterData Name=\"数据类型\"><Parameter xsi:type=\"ParameterDataType\" DataType=\"");
        packedRows.replace(prefix + "1\"", prefix + "17\"");
    }
    QVERIFY2(parse(packedRows, &reopened, &warnings, &error), qPrintable(error));
    const QJsonObject packedInput{{"位段组合1", QJsonObject{{"参数A", 10}, {"参数B", 5}}}};
    const auto packed = CommandEncoder().preview(reopened[0], packedInput, {});
    QVERIFY2(packed.ok, qPrintable(packed.errorMessage));
    QCOMPARE(packed.encoded, QByteArray::fromHex("1601C000000D020B00030700EB900417A5023B8F"));
    QVERIFY(!parse(xml.replace("LeftOffset=\"3\"", "LeftOffset=\"30\""), &reopened, &warnings, &error));
}

void BlockTemplateImportTest::actualTw2File() {
    const QString path = qEnvironmentVariable("VTC_TW2_XML");
    if (path.isEmpty()) QSKIP("Set VTC_TW2_XML to exercise the operator's full XML read-only");
    ProtocolService parser; QList<CommandDefinition> commands; QStringList warnings; QString error;
    QVERIFY2(parser.parse({{"path", path}}, &commands, &warnings, &error), qPrintable(error));
    const auto it = std::find_if(commands.cbegin(), commands.cend(), [](const auto &c) { return c.commandId == "TCKR20"; });
    QVERIFY(it != commands.cend()); QCOMPARE(it->fields.size(), 1);
    QCOMPARE(it->fields.first().inputOptions.size(), 186);
    CommandEncoder encoder;
    const auto ipu = std::find_if(commands.cbegin(), commands.cend(), [](const auto &c) {
        return c.metadata.value("source_top").toString() == "IPU A遥控令"
            && c.name.startsWith("A机 控制各敏感器加断电");
    });
    QVERIFY(ipu != commands.cend());
    QJsonObject ipuInputs;
    for (const auto &field : ipu->fields) if (field.inputMode != "fixed") ipuInputs.insert(field.name, 0);
    ipuInputs.insert("控制WAS2加断电", 252);
    const auto ipuPreview = encoder.preview(*ipu, ipuInputs, {});
    QVERIFY2(ipuPreview.ok, qPrintable(ipuPreview.errorMessage));
    // Independently derived from the source: N=16, inner length=13,
    // inner sum(EB 90 0D 17 00 00 FC 00...)=0x029B; outer sum=0x0C.
    QByteArray expected = QByteArray::fromHex("1601C0000017021500031000EB900D170000FC");
    expected.append(QByteArray(7, char(0)));
    expected.append(QByteArray::fromHex("029BAA0C"));
    QCOMPARE(ipuPreview.encoded, expected);
    QCOMPARE(ipuPreview.fieldChecksums.size(), 1);
    QCOMPARE(ipuPreview.fieldChecksums.first().value, quint64(0x029B));
    for (const auto &option : it->fields.first().inputOptions) {
        const auto entry = option.toObject();
        const auto preview = encoder.preview(*it, {{it->fields.first().name, entry.value("label")}}, {});
        QVERIFY2(preview.ok, qPrintable(preview.errorMessage));
        QCOMPARE(preview.encoded.mid(8, preview.encoded.size() - 9), CommandEncoder::parseHex(entry.value("value").toString()));
    }
    for (const auto &command : commands) {
        QJsonObject inputs;
        for (const auto &field : command.fields) {
            if (!field.inputOptions.isEmpty()) inputs.insert(field.name, field.inputOptions.first().toObject().value("label"));
            else inputs.insert(field.name, 0);
        }
        const auto preview = encoder.preview(command, inputs, {});
        QVERIFY2(preview.ok, qPrintable(command.commandId + ": " + preview.errorMessage));
        const auto decoded = CommandDecoder().decode(preview.encoded, QList<CommandDefinition>{command});
        QVERIFY2(decoded.status == CommandDecodeStatus::UniqueMatch, qPrintable(command.commandId + ": decode failed"));
    }
    qInfo().noquote() << "Imported" << commands.size() << "protocols; TCKR20: 186 combinations encoded; diagnostics:" << warnings.join('\n');
    const QString reportPath = qEnvironmentVariable("VTC_TW2_REPORT");
    if (!reportPath.isEmpty()) {
        QJsonArray definitions; for (const auto &c : commands) definitions.append(CommandCatalog::toJson(c));
        QFile report(reportPath); QVERIFY(report.open(QIODevice::WriteOnly));
        report.write(QJsonDocument(QJsonObject{{"schema_version", "1.0"}, {"commands", definitions},
            {"import_warnings", QJsonArray::fromStringList(warnings)}}).toJson());
    }
}

QTEST_GUILESS_MAIN(BlockTemplateImportTest)
#include "test_block_template_import.moc"
