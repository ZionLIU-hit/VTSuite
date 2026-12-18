#include "protocol/ProtocolIssueQuery.h"
#include "protocol/XmlProtocolCodec.h"
#include "protocol/ProtocolImportDraft.h"
#include "protocol/ProtocolJsonCodec.h"
#include "protocol/LegacyFrameDecoder.h"
#include "ResourceScope.h"
#include "TmService.h"
#include "RuntimeError.h"

#include <QFile>
#include <QHash>
#include <QJsonDocument>
#include <QSaveFile>
#include <QSet>
#include <QStringList>
#include <QTemporaryDir>
#include <QtTest>

using namespace vtsuite;

class ProtocolIssueQueryTest final : public QObject
{
    Q_OBJECT

private slots:
    void workbookFieldsSurviveDraftSaveAndDriveDecoding()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        // Same row shape as the XLSX bridge, including a symbol distinct from its ID.
        const auto document = QJsonDocument::fromJson(R"({
            "schema_version":"1.0","draft_id":"eds","source_document":"eds.xlsx",
            "issues":[],"statistics":{},
            "protocol":{"schemaVersion":"2.0","protocolId":"EDS","protocolName":"EDS",
                "telemetry":[
                    {"id":"TM001","name":"Mode","sourceSymbol":"mode","dataType":"UInt8",
                     "streamPosition":0,"declaredLength":1},
                    {"id":"TM002","name":"Value","sourceSymbol":"channel_1","dataType":"UInt16",
                     "streamPosition":1,"declaredLength":2,"endianness":"LittleEndian",
                     "payloadByteOrderOverride":"little",
                     "decodeCondition":{"kind":"criterion","telemetryId":"TM001","operator":"=","value":"1"}}
                ]}
        })").object();
        QString error;
        ProtocolImportDraft draft;
        QVERIFY2(draft.loadFromJson(document, &error), qPrintable(error));
        QVERIFY2(draft.replaceProtocol(draft.protocol(), &error), qPrintable(error));
        QVERIFY2(draft.confirm(&error), qPrintable(error));
        const auto path = directory.filePath("eds.json");
        QVERIFY2(draft.writeProtocolFile(path, &error), qPrintable(error));
        QVector<TelemetryDefinition> fields;
        QVERIFY2(ProtocolJsonCodec::loadFromFile(path, &fields, &error), qPrintable(error));
        QCOMPARE(fields.size(), 2);
        QCOMPARE(fields[1].sourceSymbol, QString("channel_1"));
        QCOMPARE(fields[1].decodeCondition.value("telemetryId").toString(), QString("TM001"));
        QVERIFY(fields[1].payloadByteOrderOverride == Endianness::LittleEndian);

        LegacyFrameDecoder decoder;
        QVERIFY2(decoder.configure(fields, &error), qPrintable(error));
        TelemetryBatch enabled, disabled;
        QVERIFY2(decoder.decodePacket(QByteArray::fromHex("013412"), 1, &enabled, &error), qPrintable(error));
        QCOMPARE(enabled.updates.size(), 2);
        QCOMPARE(enabled.updates.last().rawInteger, QString("4660"));
        QVERIFY2(decoder.decodePacket(QByteArray::fromHex("003412"), 2, &disabled, &error), qPrintable(error));
        QCOMPARE(disabled.updates.size(), 1);
        QCOMPARE(disabled.updates.first().telemetryIndex, 0);
    }

    void singlePacketExportUsesSavedVersionAndRestrictsBindings()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const auto path = directory.filePath("main.json");
        const auto write = [&](const QString& title) {
            QSaveFile file(path);
            QVERIFY(file.open(QIODevice::WriteOnly));
            const auto protocol = QStringLiteral(R"({
                "schemaVersion":"2.0","protocolId":"T","protocolName":"%1","edsByteOffset":2,
                "telemetryModel":{"schemaVersion":"1.0","offsetBase":"packet_start",
                    "templates":[],"packets":[{"id":"A","name":"Alpha"},{"id":"B","name":"Beta"}]},
                "telemetryIdPacketSequences":{"Alpha":1,"Beta":2},
                "packetOrder":["Alpha","Beta"],
                "telemetry":[
                    {"id":"SHARED","name":"status","dataType":"UInt8","streamPosition":2,
                     "declaredLength":1,"packetBindings":[{"packetId":"A"},{"packetId":"B"}]},
                    {"id":"ONE","name":"only one","dataType":"UInt8","streamPosition":3,
                     "declaredLength":1,"packetBindings":[{"packetId":"A"}]},
                    {"id":"TWO","name":"only two","dataType":"UInt8","streamPosition":3,
                     "declaredLength":1,"packetBindings":[{"packetId":"B"}]}]
            })").arg(title).toUtf8();
            QCOMPARE(file.write(protocol), protocol.size());
            QVERIFY(file.commit());
        };
        write("old");
        TmService service(directory.filePath("runtime"));
        const QJsonObject source{{"id","folder"},{"modelId","model"},{"type","directory"},
                                 {"absolutePath",directory.path()},{"resourceKind","tm_protocol"}};
        const QJsonObject scope{{"modelId","model"},{"rootPath",directory.path()},
                                {"sources",QJsonArray{source}}};
        QJsonObject args{{"modelId","model"},{"scope",scope},
                         {"resourceId",ResourceScope::id("folder","main.json")}};
        const auto old = service.call("tm.protocol.snapshot",args);
        write("new");
        args["saved"]=true;
        args["packetId"]="A";
        args["saveTo"]=QJsonObject{{"sourceId","folder"},{"relativePath","single.json"}};
        args["version"]=old.value("version");
        QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
        const auto current = service.call("tm.protocol.describe",args);
        args["version"]=current.value("version");
        QCOMPARE(service.call("tm.protocol.export",args).value("status").toString(),QString("OK"));
        QFile output(directory.filePath("single.json"));
        QVERIFY(output.open(QIODevice::ReadOnly));
        const auto packet = QJsonDocument::fromJson(output.readAll()).object();
        QCOMPARE(packet.value("protocolName").toString(),QString("new"));
        QCOMPARE(packet.value("edsByteOffset").toInt(),2);
        QCOMPARE(packet.value("packetOrder").toArray(),QJsonArray{"Alpha"});
        QCOMPARE(packet.value("telemetryIdPacketSequences").toObject().size(),1);
        QCOMPARE(packet.value("telemetryModel").toObject().value("packets").toArray().size(),1);
        const auto rows = packet.value("telemetry").toArray();
        QCOMPARE(rows.size(),2);
        QCOMPARE(rows[1].toObject().value("id").toString(),QString("ONE"));
        QCOMPARE(rows[0].toObject().value("packetBindings").toArray().size(),1);
        args["overwrite"]=true;
        args["saveTo"]=QJsonObject{{"sourceId","folder"},{"relativePath","main.json"}};
        QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
        QCOMPARE(service.call("tm.protocol.describe",args).value("total").toInt(),3);
    }

    void exportRelativeToSavedJsonAndLegacyEdsOffsetsLeaveSourceIntact()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        TmService service(directory.filePath("runtime"));
        const QJsonObject source{{"id","folder"},{"modelId","model"},{"type","directory"},
                                 {"absolutePath",directory.path()},{"resourceKind","tm_protocol"}};
        const QJsonObject scope{{"modelId","model"},{"rootPath",directory.path()},
                                {"sources",QJsonArray{source}}};
        const auto saveTo = [](const QString& name) {
            return QJsonObject{{"sourceId","folder"},{"relativePath",name}};
        };
        const auto original = QByteArray(R"({
            "schemaVersion":"2.0","protocolId":"T","protocolName":"Offset","edsByteOffset":10,
            "telemetry":[{"id":"A","name":"Status","dataType":"UInt8","streamPosition":22,
              "streamBit":5,"bitWidth":1,"declaredLength":1,"positions":[{"byteOffset":22,"bit":5}]}]
        })");
        QFile input(directory.filePath("source.json"));
        QVERIFY(input.open(QIODevice::WriteOnly));
        QCOMPARE(input.write(original), original.size());
        input.close();
        QJsonObject args{{"modelId","model"},{"scope",scope},{"saved",true},
            {"resourceId",ResourceScope::id("folder","source.json")}};
        for (const int offset : {-10, 0, 10}) {
            const QString name = QString("result%1.json").arg(offset);
            args["saveTo"] = saveTo(name);
            args["exportEdsByteOffset"] = offset;
            QCOMPARE(service.call("tm.protocol.export",args).value("status").toString(),QString("OK"));
            QFile result(directory.filePath(name));
            QVERIFY(result.open(QIODevice::ReadOnly));
            const auto root = QJsonDocument::fromJson(result.readAll()).object();
            QCOMPARE(root.value("edsByteOffset").toInt(-999),offset);
            const auto row = root.value("telemetry").toArray().first().toObject();
            QCOMPARE(row.value("streamPosition").toInt(),12 + offset);
            const auto pos = row.value("positions").toArray().first().toObject();
            QCOMPARE(pos.value("byteOffset").toInt(),12 + offset);
            QCOMPARE(pos.value("bit").toInt(),5);
        }
        args["saveTo"] = saveTo("invalid.json");
        args["exportByteDelta"] = 5;
        QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
        args.remove("exportEdsByteOffset");
        for (const int delta : {-10, 0, 10, -10}) {
            const QString name = QString("shift%1.json").arg(delta);
            args["saveTo"] = saveTo(name);
            args["overwrite"] = true;
            args["exportByteDelta"] = delta;
            QCOMPARE(service.call("tm.protocol.export",args).value("status").toString(),QString("OK"));
            QFile result(directory.filePath(name));
            QVERIFY(result.open(QIODevice::ReadOnly));
            const auto root = QJsonDocument::fromJson(result.readAll()).object();
            QCOMPARE(root.value("edsByteOffset").toInt(-999),10 + delta);
            const auto row = root.value("telemetry").toArray().first().toObject();
            QCOMPARE(row.value("streamPosition").toInt(),22 + delta);
            const auto pos = row.value("positions").toArray().first().toObject();
            QCOMPARE(pos.value("byteOffset").toInt(),22 + delta);
            QCOMPARE(pos.value("bit").toInt(),5);
        }
        args["saveTo"] = saveTo("invalid.json");
        for (const auto invalid : {-23., 0.125, 65535., 65536.}) {
            args["exportByteDelta"] = invalid;
            QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
            QVERIFY(!QFile::exists(directory.filePath("invalid.json")));
        }
        args["exportByteDelta"] = 0;
        args["saveTo"] = saveTo("source.json");
        QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
        args.remove("exportByteDelta");
        args["saveTo"] = saveTo("invalid.json");
        for (const auto invalid : {-13., 0.125, 65535.}) {
            args["exportEdsByteOffset"] = invalid;
            QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
            QVERIFY(!QFile::exists(directory.filePath("invalid.json")));
        }
        args["exportEdsByteOffset"] = 0;
        args["overwrite"] = true;
        args["saveTo"] = saveTo("source.json");
        QVERIFY_EXCEPTION_THROWN(service.call("tm.protocol.export",args), RuntimeError);
        QVERIFY(input.open(QIODevice::ReadOnly));
        QCOMPARE(input.readAll(), original);
    }

    void satelliteXmlHonorsVisibleEditsAndWorksWithoutExtension()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const auto path = directory.filePath("satellite.xml");
        TelemetryDefinition status;
        status.id = "STATE";
        status.name = QStringLiteral("供电状态");
        status.dataType = TelemetryDataType::UInt8;
        status.declaredLength = status.elementLength = 1;
        status.streamPosition = 0;
        status.streamBit = status.bitLsb = 4;
        status.bitWidth = 1;
        status.bitNumbering = BitNumbering::LSB0;
        status.enumMapping = {{0, QStringLiteral("未加电")}, {1, QStringLiteral("已加电")}};
        status.displayType = QStringLiteral("显示物理意义");
        status.normalRange = "0~1";
        status.sourceFunction = "func15";
        status.sourceCoefficient = "10000,255,-4.83";
        status.enabled = false;
        status.availability = "conversion_unresolved";
        TelemetryDefinition number;
        number.id = "AMOUNT";
        number.name = "A & B";
        number.dataType = TelemetryDataType::Int32;
        number.streamPosition = 1;
        number.declaredLength = number.elementLength = 3;
        number.bitWidth = 24;
        number.bitFieldSigned = true;
        number.unit = "m/s";
        number.sourceFunction = "Func007";
        number.sourceCoefficient = "0.125";
        number.scale = 0.125;
        QString error;
        QVERIFY2(XmlProtocolCodec::saveSatelliteToFile(path, {status, number}, "PROTO", "Example",
                                                       &error), qPrintable(error));
        QFile file(path);
        QVERIFY(file.open(QIODevice::ReadOnly));
        const auto original = file.readAll();
        file.close();
        const auto marker = original.indexOf("<?vtsuite-protocol-v1 ");
        QVERIFY(marker > 0);
        const auto visible = original.left(marker);
        QVERIFY(visible.contains("<Satellite "));
        QVERIFY(visible.contains("<GetData>0.4</GetData>"));
        QVERIFY(visible.contains("<Signbit>23</Signbit>"));
        QVERIFY(visible.contains("A &amp; B"));
        for (int variant = 0; variant < 3; ++variant) {
            auto xml = variant == 1 ? visible : original;
            if (variant == 2) xml.replace("A &amp; B", "new name");
            QVERIFY(file.open(QIODevice::WriteOnly));
            QCOMPARE(file.write(xml), xml.size());
            file.close();
            QVector<TelemetryDefinition> result;
            QVERIFY2(XmlProtocolCodec::loadFromFile(path, &result, &error), qPrintable(error));
            QCOMPARE(result.size(), 2);
            QCOMPARE(result[0].streamBit, 4);
            QCOMPARE(result[0].bitWidth, 1);
            QCOMPARE(result[0].sourceFunction, status.sourceFunction);
            QCOMPARE(result[0].sourceCoefficient, status.sourceCoefficient);
            QVERIFY(!result[0].enabled);
            QCOMPARE(result[0].availability, status.availability);
            QCOMPARE(result[0].enumMapping, status.enumMapping);
            QCOMPARE(result[0].displayType, status.displayType);
            QCOMPARE(result[0].normalRange, status.normalRange);
            QCOMPARE(result[1].name, variant == 2 ? QStringLiteral("new name") : number.name);
            QCOMPARE(result[1].unit, number.unit);
            QCOMPARE(result[1].dataType, number.dataType);
            QCOMPARE(result[1].declaredLength, 3);
            QCOMPARE(result[1].scale.value_or(1), 0.125);
        }
    }

    void unsupportedConversionIsAFieldErrorAndClearsAfterEitherEditPath()
    {
        const auto makeDraft = [](bool enabledBeforeUnsupported) {
            const QJsonObject definition{
                {QStringLiteral("id"), QStringLiteral("TM-DIAG-1")},
                {QStringLiteral("name"), QStringLiteral("待修正换算")},
                {QStringLiteral("subsystem"), QStringLiteral("传感器")},
                {QStringLiteral("sourceDocument"), QStringLiteral("conversion.xml")},
                {QStringLiteral("sourceTableIndex"), 1},
                {QStringLiteral("sourceRowIndex"), 7},
                {QStringLiteral("streamPosition"), 0},
                {QStringLiteral("streamBit"), 7},
                {QStringLiteral("declaredLength"), 1},
                {QStringLiteral("dataType"), QStringLiteral("UInt8")},
                {QStringLiteral("bitWidth"), 8},
                {QStringLiteral("endianness"), QStringLiteral("BigEndian")},
                {QStringLiteral("bitNumbering"), QStringLiteral("LSB0")},
                {QStringLiteral("enabled"), false},
                {QStringLiteral("availability"), QStringLiteral("conversion_unsupported")},
                {QStringLiteral("unsupportedConversion"), QJsonObject{
                    {QStringLiteral("code"), QStringLiteral("Func9000")},
                    {QStringLiteral("name"), QStringLiteral("厂商专用换算")},
                    {QStringLiteral("parameters"), QJsonObject{{QStringLiteral("k"), 2}}},
                    {QStringLiteral("rawCoefficient"), QStringLiteral("k=2")},
                    {QStringLiteral("enabledBeforeUnsupported"), enabledBeforeUnsupported}}}
            };
            const QJsonObject protocol{
                {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
                {QStringLiteral("protocolId"), QStringLiteral("TM-DIAG-SET")},
                {QStringLiteral("protocolName"), QStringLiteral("换算诊断验收")},
                {QStringLiteral("telemetry"), QJsonArray{definition}}
            };
            const QJsonObject importedIssue{
                {QStringLiteral("severity"), QStringLiteral("warning")},
                {QStringLiteral("code"), QStringLiteral("CONVERSION_FUNCTION_SKIPPED")},
                {QStringLiteral("table_index"), 1},
                {QStringLiteral("row_index"), 7},
                {QStringLiteral("field"), QStringLiteral("TmFunc/@code")},
                {QStringLiteral("line"), 41},
                {QStringLiteral("column"), 9}
            };
            return QJsonObject{
                {QStringLiteral("schema_version"), QStringLiteral("1.0")},
                {QStringLiteral("draft_id"), QStringLiteral("conversion-draft")},
                {QStringLiteral("source_document"), QStringLiteral("conversion.xml")},
                {QStringLiteral("protocol"), protocol},
                {QStringLiteral("issues"), QJsonArray{importedIssue}},
                {QStringLiteral("statistics"), QJsonObject{{QStringLiteral("warning_count"), 1}}}
            };
        };

        QString error;
        ProtocolImportDraft fieldEdit;
        QVERIFY2(fieldEdit.loadFromJson(makeDraft(true), &error), qPrintable(error));
        QVERIFY2(fieldEdit.replaceProtocol(fieldEdit.protocol(), &error), qPrintable(error));
        QVERIFY(fieldEdit.hasErrors());
        const auto conversionError = fieldEdit.issues().first().toObject();
        QCOMPARE(conversionError.value(QStringLiteral("severity")).toString(), QStringLiteral("error"));
        QCOMPARE(conversionError.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM-DIAG-1"));
        QCOMPARE(conversionError.value(QStringLiteral("telemetryName")).toString(), QStringLiteral("待修正换算"));
        QCOMPARE(conversionError.value(QStringLiteral("table_index")).toInt(), 1);
        QCOMPARE(conversionError.value(QStringLiteral("row_index")).toInt(), 7);
        QCOMPARE(conversionError.value(QStringLiteral("line")).toInt(), 41);
        QCOMPARE(conversionError.value(QStringLiteral("functionCode")).toString(), QStringLiteral("Func9000"));
        QCOMPARE(conversionError.value(QStringLiteral("parameters")).toObject()
                     .value(QStringLiteral("k")).toInt(), 2);
        QVERIFY(!fieldEdit.confirm(&error));
        QVERIFY2(fieldEdit.updateTelemetryDefinition(1, 7,
            {{QStringLiteral("conversion"), QJsonObject{{QStringLiteral("scale"), 2.0}}}},
            &error, QStringLiteral("TM-DIAG-1")), qPrintable(error));
        QVERIFY(!fieldEdit.hasErrors());
        const auto correctedField = fieldEdit.protocol().value(QStringLiteral("telemetry"))
            .toArray().first().toObject();
        QCOMPARE(correctedField.value(QStringLiteral("availability")).toString(), QStringLiteral("available"));
        QVERIFY(correctedField.value(QStringLiteral("enabled")).toBool());
        QVERIFY(!correctedField.contains(QStringLiteral("unsupportedConversion")));
        QVERIFY2(fieldEdit.confirm(&error), qPrintable(error));
        QJsonObject formal;
        QVERIFY2(fieldEdit.toFormalProtocol(&formal, &error), qPrintable(error));
        QCOMPARE(formal.value(QStringLiteral("telemetry")).toArray().size(), 1);

        ProtocolImportDraft protocolEdit;
        QVERIFY2(protocolEdit.loadFromJson(makeDraft(false), &error), qPrintable(error));
        QVERIFY2(protocolEdit.replaceProtocol(protocolEdit.protocol(), &error), qPrintable(error));
        QJsonObject protocol = protocolEdit.protocol();
        QJsonObject disabled = protocol.value(QStringLiteral("telemetry")).toArray().first().toObject();
        disabled.insert(QStringLiteral("conversion"), QJsonObject{{QStringLiteral("scale"), 2.0}});
        protocol.insert(QStringLiteral("telemetry"), QJsonArray{disabled});
        QVERIFY2(protocolEdit.replaceProtocol(protocol, &error), qPrintable(error));
        QVERIFY(!protocolEdit.hasErrors());
        const auto correctedProtocol = protocolEdit.protocol().value(QStringLiteral("telemetry"))
            .toArray().first().toObject();
        QVERIFY(!correctedProtocol.value(QStringLiteral("enabled")).toBool());
        QVERIFY(!correctedProtocol.contains(QStringLiteral("unsupportedConversion")));
    }

    void legacyUnknownConversionsAreLocatedBeforeSaveAndClearIndividually()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString sourcePath = directory.filePath(QStringLiteral("unsupported-conversions.xml"));
        QStringList xml{
            QStringLiteral("<?xml version=\"1.0\" encoding=\"utf-8\"?>"),
            QStringLiteral("<CRecordDB><GroupInfoList><CGroupInfo><GroupName>传感器</GroupName>"),
            QStringLiteral("<FrameDataList><CFrameDataInfo><FrameIndex>1</FrameIndex><RecordList>")
        };
        for (int row = 0; row < 3; ++row) {
            xml.append(QStringLiteral("<CRecordInfo><ParaCode>TM-DIAG-%1</ParaCode><ParaName>换算字段 %1</ParaName><ParaPos>%2</ParaPos><InputType>无符号整数</InputType><PhysicMean>十进制</PhysicMean><FuncStr>Func90%3</FuncStr><Coeff>k=%2</Coeff><GroupName>传感器</GroupName><BytesOrder>Motorola</BytesOrder><DataType>无符号整型</DataType></CRecordInfo>")
                .arg(row + 1).arg(row).arg(row + 1));
        }
        xml.append(QStringLiteral("</RecordList></CFrameDataInfo></FrameDataList></CGroupInfo></GroupInfoList></CRecordDB>"));
        QSaveFile source(sourcePath);
        QVERIFY(source.open(QIODevice::WriteOnly));
        const QByteArray sourceBytes = xml.join(QLatin1Char('\n')).toUtf8();
        QCOMPARE(source.write(sourceBytes), qint64(sourceBytes.size()));
        QVERIFY(source.commit());

        TmService service(directory.filePath(QStringLiteral("runtime")));
        const QJsonObject scope{
            {QStringLiteral("modelId"), QStringLiteral("unsupported-conversion-test")},
            {QStringLiteral("rootPath"), directory.path()},
            {QStringLiteral("sources"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("protocols")},
                {QStringLiteral("modelId"), QStringLiteral("unsupported-conversion-test")},
                {QStringLiteral("type"), QStringLiteral("directory")},
                {QStringLiteral("absolutePath"), directory.path()},
                {QStringLiteral("resourceKind"), QStringLiteral("tm_protocol")}
            }}}
        };
        const QJsonObject parameters{
            {QStringLiteral("modelId"), QStringLiteral("unsupported-conversion-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("resourceId"), ResourceScope::id(
                QStringLiteral("protocols"), QStringLiteral("unsupported-conversions.xml"))},
            {QStringLiteral("issueSeverity"), QStringLiteral("error")},
            {QStringLiteral("issueLimit"), 10}
        };
        const QJsonObject imported = service.call(QStringLiteral("tm.protocol.import"), parameters);
        const QString draftId = imported.value(QStringLiteral("draftId")).toString();
        QVERIFY(!draftId.isEmpty());
        QJsonObject protocol = imported.value(QStringLiteral("protocol")).toObject();
        protocol.insert(QStringLiteral("telemetry"), imported.value(QStringLiteral("definitions")).toArray());

        QJsonObject validationParameters = parameters;
        validationParameters.insert(QStringLiteral("draftId"), draftId);
        validationParameters.insert(QStringLiteral("protocol"), protocol);
        const QJsonObject initial = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QCOMPARE(initial.value(QStringLiteral("errorTotal")).toInt(), 3);
        QVERIFY(!initial.value(QStringLiteral("valid")).toBool());
        const auto initialIssues = initial.value(QStringLiteral("issues")).toArray();
        QCOMPARE(initialIssues.size(), 3);
        QSet<int> rows;
        for (const QJsonValue& value : initialIssues) {
            const QJsonObject issue = value.toObject();
            QCOMPARE(issue.value(QStringLiteral("severity")).toString(), QStringLiteral("error"));
            QCOMPARE(issue.value(QStringLiteral("code")).toString(), QStringLiteral("CONVERSION_FUNCTION_SKIPPED"));
            QVERIFY(!issue.value(QStringLiteral("telemetryName")).toString().isEmpty());
            QVERIFY(!issue.value(QStringLiteral("functionCode")).toString().isEmpty());
            QCOMPARE(issue.value(QStringLiteral("sourceTableIndex")).toInt(), 0);
            rows.insert(issue.value(QStringLiteral("sourceRowIndex")).toInt(-1));
        }
        QCOMPARE(rows, QSet<int>({0, 1, 2}));

        QJsonArray telemetry = protocol.value(QStringLiteral("telemetry")).toArray();
        QJsonObject repaired = telemetry.at(1).toObject();
        repaired.insert(QStringLiteral("conversion"), QJsonObject{{QStringLiteral("scale"), 2.0}});
        telemetry.replace(1, repaired);
        protocol.insert(QStringLiteral("telemetry"), telemetry);
        validationParameters.insert(QStringLiteral("protocol"), protocol);
        const QJsonObject partial = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QCOMPARE(partial.value(QStringLiteral("errorTotal")).toInt(), 2);
        QSet<int> remainingRows;
        for (const QJsonValue& value : partial.value(QStringLiteral("issues")).toArray())
            remainingRows.insert(value.toObject().value(QStringLiteral("sourceRowIndex")).toInt(-1));
        QCOMPARE(remainingRows, QSet<int>({0, 2}));

        telemetry = protocol.value(QStringLiteral("telemetry")).toArray();
        for (int row : {0, 2}) {
            QJsonObject definition = telemetry.at(row).toObject();
            definition.insert(QStringLiteral("conversion"), QJsonObject{{QStringLiteral("scale"), 2.0}});
            telemetry.replace(row, definition);
        }
        protocol.insert(QStringLiteral("telemetry"), telemetry);
        validationParameters.insert(QStringLiteral("protocol"), protocol);
        const QJsonObject repairedAll = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QVERIFY2(repairedAll.value(QStringLiteral("errorTotal")).toInt() == 0,
                 qPrintable(QString::fromUtf8(QJsonDocument(repairedAll).toJson(QJsonDocument::Compact))));
        QVERIFY(repairedAll.value(QStringLiteral("valid")).toBool());
        QVERIFY(repairedAll.value(QStringLiteral("issues")).toArray().isEmpty());
        const auto repairedDefinitions = repairedAll.value(QStringLiteral("definitions")).toArray();
        QCOMPARE(repairedDefinitions.size(), 3);
        for (const QJsonValue& value : repairedDefinitions) {
            const QJsonObject definition = value.toObject();
            QCOMPARE(definition.value(QStringLiteral("availability")).toString(), QStringLiteral("available"));
            QVERIFY(definition.value(QStringLiteral("enabled")).toBool());
            QVERIFY(!definition.contains(QStringLiteral("unsupportedConversion")));
        }
    }

    void fieldDiagnosticsUseDraftRowsWhenTheSourceHasNoTableRows()
    {
        const QJsonObject protocol{
            {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
            {QStringLiteral("protocolId"), QStringLiteral("formal-protocol" )},
            {QStringLiteral("protocolName"), QStringLiteral("正式协议转导入草稿")},
            {QStringLiteral("telemetry"), QJsonArray{
                QJsonObject{
                    {QStringLiteral("id"), QString()},
                    {QStringLiteral("name"), QString()},
                    {QStringLiteral("dataType"), QStringLiteral("Unknown")},
                    {QStringLiteral("streamPosition"), 0},
                    {QStringLiteral("declaredLength"), 1},
                    {QStringLiteral("elementCount"), 1},
                    {QStringLiteral("elementLength"), 1},
                    {QStringLiteral("enabled"), true}},
                QJsonObject{
                    {QStringLiteral("id"), QString()},
                    {QStringLiteral("name"), QStringLiteral("第二条空 ID")},
                    {QStringLiteral("dataType"), QStringLiteral("UInt8")},
                    {QStringLiteral("streamPosition"), 1},
                    {QStringLiteral("declaredLength"), 1},
                    {QStringLiteral("elementCount"), 1},
                    {QStringLiteral("elementLength"), 1},
                    {QStringLiteral("enabled"), true}}
            }}
        };
        const QJsonObject document{
            {QStringLiteral("schema_version"), QStringLiteral("1.0")},
            {QStringLiteral("draft_id"), QStringLiteral("formal-without-source-rows")},
            {QStringLiteral("source_document"), QStringLiteral("formal.json")},
            {QStringLiteral("protocol"), protocol},
            {QStringLiteral("issues"), QJsonArray{}},
            {QStringLiteral("statistics"), QJsonObject{}}
        };

        ProtocolImportDraft draft;
        QString error;
        QVERIFY2(draft.loadFromJson(document, &error), qPrintable(error));
        QVERIFY2(draft.replaceProtocol(protocol, &error), qPrintable(error));
        QVERIFY(draft.hasErrors());
        int emptyIdCount = 0;
        QSet<int> emptyIdRows;
        for (const QJsonValue& value : draft.issues()) {
            const QJsonObject issue = value.toObject();
            QVERIFY(issue.value(QStringLiteral("draftRowIndex")).isDouble());
            if (issue.value(QStringLiteral("code")).toString() == QStringLiteral("TELEMETRY_ID_EMPTY")) {
                QCOMPARE(issue.value(QStringLiteral("telemetryId")).toString(), QString());
                emptyIdRows.insert(issue.value(QStringLiteral("draftRowIndex")).toInt(-1));
                ++emptyIdCount;
            }
        }
        QCOMPARE(emptyIdCount, 2);
        QCOMPARE(emptyIdRows, QSet<int>({0, 1}));
    }

    void xmlImportRetainsLateDiagnosticLocation()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString sourcePath = directory.filePath(QStringLiteral("diagnostics.xml"));
        QStringList xml{
            QStringLiteral("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"),
            QStringLiteral("<TelemetryProtocol schemaVersion=\"1.0\" protocolId=\"TM-DIAG-XML\" protocolName=\"导入诊断分页验收\" defaultEndianness=\"BigEndian\" defaultBitNumbering=\"MSB0\">"),
            QStringLiteral("  <TelemetryDefinitions>")
        };
        for (int row = 0; row < 204; ++row) {
            QString id = QStringLiteral("TM%1").arg(row + 1);
            if (row == 202) id = QStringLiteral("TM1");
            const QString subsystem = row == 0 ? QStringLiteral("传感器 A")
                : row == 9 ? QStringLiteral("传感器 B") : QStringLiteral("传感器");
            xml.append(QStringLiteral("    <Telemetry id=\"%1\" name=\"遥测 TM%2\" dataType=\"UInt8\" unit=\"raw\" subsystem=\"%3\">")
                           .arg(id).arg(row + 1).arg(subsystem));
            xml.append(QStringLiteral("      <SourceField streamPosition=\"%1\" declaredLength=\"1\" streamBit=\"7\" bitWidth=\"0\" endianness=\"BigEndian\" bitNumbering=\"MSB0\" />")
                           .arg(row));
            xml.append(QStringLiteral("      <Conversion scale=\"1\" bias=\"0\" />"));
            if (row >= 202)
                xml.append(QStringLiteral("      <Description>已填写说明</Description>"));
            xml.append(QStringLiteral("    </Telemetry>"));
        }
        xml.append(QStringLiteral("  </TelemetryDefinitions>"));
        xml.append(QStringLiteral("</TelemetryProtocol>"));
        QSaveFile source(sourcePath);
        QVERIFY(source.open(QIODevice::WriteOnly));
        const QByteArray sourceBytes = xml.join(QLatin1Char('\n')).toUtf8();
        QCOMPARE(source.write(sourceBytes), qint64(sourceBytes.size()));
        QVERIFY(source.commit());

        TmService service(directory.filePath(QStringLiteral("runtime")));
        const QJsonObject scope{
            {QStringLiteral("modelId"), QStringLiteral("xml-diagnostic-test")},
            {QStringLiteral("rootPath"), directory.path()},
            {QStringLiteral("sources"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("protocols")},
                {QStringLiteral("modelId"), QStringLiteral("xml-diagnostic-test")},
                {QStringLiteral("type"), QStringLiteral("directory")},
                {QStringLiteral("absolutePath"), directory.path()},
                {QStringLiteral("resourceKind"), QStringLiteral("tm_protocol")}
            }}}
        };
        QJsonObject parameters{
            {QStringLiteral("modelId"), QStringLiteral("xml-diagnostic-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("resourceId"), ResourceScope::id(
                QStringLiteral("protocols"), QStringLiteral("diagnostics.xml"))},
            {QStringLiteral("issueSeverity"), QStringLiteral("error")},
            {QStringLiteral("issueLimit"), 50}
        };
        const QJsonObject imported = service.call(QStringLiteral("tm.protocol.import"), parameters);
        QCOMPARE(imported.value(QStringLiteral("errorTotal")).toInt(), 1);
        QCOMPARE(imported.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(imported.value(QStringLiteral("issueTotal")).toInt(), 203);
        QCOMPARE(imported.value(QStringLiteral("matchedIssueTotal")).toInt(), 1);
        const QJsonObject duplicate = imported.value(QStringLiteral("issues"))
                                         .toArray().first().toObject();
        QCOMPARE(duplicate.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM1"));
        QCOMPARE(duplicate.value(QStringLiteral("table_index")).toInt(), 0);
        QCOMPARE(duplicate.value(QStringLiteral("row_index")).toInt(), 202);
        QVERIFY(duplicate.value(QStringLiteral("line")).toInt() > 0);
        QVERIFY(duplicate.value(QStringLiteral("column")).toInt() > 0);
        QCOMPARE(duplicate.value(QStringLiteral("sourceRowIndex")).toInt(), 202);
    }

    void filtersCompleteIssueSetBeforePaging()
    {
        QJsonArray issues;
        for (int row = 0; row < 202; ++row) {
            issues.append(QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("warning")},
                {QStringLiteral("code"), QStringLiteral("LAYOUT_WARNING")},
                {QStringLiteral("message"), QStringLiteral("字段使用了非连续位置。")},
                {QStringLiteral("source_table_index"), 2},
                {QStringLiteral("source_row_index"), row},
                {QStringLiteral("telemetry_id"), QStringLiteral("TM%1").arg(row)},
                {QStringLiteral("field"), QStringLiteral("positions")}
            });
        }
        issues.append(QJsonObject{
            {QStringLiteral("severity"), QStringLiteral("error")},
            {QStringLiteral("code"), QStringLiteral("LATE_ERROR")},
            {QStringLiteral("message"), QStringLiteral("真实错误位于警告之后。")},
            {QStringLiteral("table_index"), 4},
            {QStringLiteral("row_index"), 7},
            {QStringLiteral("telemetryId"), QStringLiteral("TM10")},
            {QStringLiteral("field_name"), QStringLiteral("declaredLength")}
        });

        QCOMPARE(filterProtocolIssues(issues, QStringLiteral("all"), {}).size(), 203);
        const auto warnings = filterProtocolIssues(
            issues, QStringLiteral("warning"), QStringLiteral("非连续位置"));
        QCOMPARE(warnings.size(), 202);
        QJsonObject warningPage{{QStringLiteral("issueSeverity"), QStringLiteral("warning")},
                                {QStringLiteral("issueQuery"), QStringLiteral("非连续位置")}};
        pageProtocolIssues(warnings, 150, 50, &warningPage);
        QCOMPARE(warningPage.value(QStringLiteral("matchedIssueTotal")).toInt(), 202);
        QCOMPARE(warningPage.value(QStringLiteral("issues")).toArray().size(), 50);
        QCOMPARE(warningPage.value(QStringLiteral("issueOffset")).toInt(), 150);
        QCOMPARE(warningPage.value(QStringLiteral("nextIssueOffset")).toInt(), 200);
        const auto& row = warningPage.value(QStringLiteral("issues")).toArray().first().toObject();
        QCOMPARE(row.value(QStringLiteral("table_index")).toInt(), 2);
        QCOMPARE(row.value(QStringLiteral("row_index")).toInt(), 150);
        QCOMPARE(row.value(QStringLiteral("sourceTableIndex")).toInt(), 2);
        QCOMPARE(row.value(QStringLiteral("sourceRowIndex")).toInt(), 150);

        const auto errors = filterProtocolIssues(
            issues, QStringLiteral("error"), QStringLiteral("tm10"));
        QCOMPARE(errors.size(), 1);
        QJsonObject errorPage{{QStringLiteral("issueSeverity"), QStringLiteral("error")} };
        pageProtocolIssues(errors, 0, 50, &errorPage);
        const auto error = errorPage.value(QStringLiteral("issues")).toArray().first().toObject();
        QCOMPARE(error.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM10"));
        QCOMPARE(error.value(QStringLiteral("table_index")).toInt(), 4);
        QCOMPARE(error.value(QStringLiteral("row_index")).toInt(), 7);
        QCOMPARE(error.value(QStringLiteral("source_table_index")).toInt(), 4);
        QCOMPARE(error.value(QStringLiteral("source_row_index")).toInt(), 7);
        QCOMPARE(errorPage.value(QStringLiteral("nextIssueOffset")).type(), QJsonValue::Type::Null);

        const auto nameSearch = filterProtocolIssues(
            issues, QStringLiteral("all"), QStringLiteral("LATE_ERROR"));
        QCOMPARE(nameSearch.size(), 1);
        QCOMPARE(filterProtocolIssues(issues, QStringLiteral("all"), QStringLiteral("  late_error  tm10 ")), nameSearch);
        QVERIFY(filterProtocolIssues(issues, QStringLiteral("all"), QStringLiteral("late_error absent")).isEmpty());
    }

    void oneOversizeIssueStillHonorsResponseByteLimit()
    {
        const QJsonArray issues{QJsonObject{
            {QStringLiteral("severity"), QStringLiteral("error")},
            {QStringLiteral("message"), QString(300 * 1024, QChar(u'长'))}
        }};
        const auto filtered = filterProtocolIssues(issues, QStringLiteral("all"), {});
        QJsonObject result;
        QVERIFY_EXCEPTION_THROWN(pageProtocolIssues(filtered, 0, 10, &result),
                                 RuntimeError);
    }

    void longChineseIssuesAdvanceByActualPageLength()
    {
        QJsonArray issues;
        for (int index = 0; index < 120; ++index) {
            issues.append(QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("warning")},
                {QStringLiteral("code"), QStringLiteral("LONG_TEXT")},
                {QStringLiteral("message"), QString(1000, QChar(u'警'))},
                {QStringLiteral("row_index"), index}
            });
        }
        const auto filtered = filterProtocolIssues(
            issues, QStringLiteral("warning"), QStringLiteral("警"));
        QJsonObject firstResult;
        pageProtocolIssues(filtered, 0, 500, &firstResult);
        const auto firstPage = firstResult.value(QStringLiteral("issues")).toArray();
        QVERIFY(!firstPage.isEmpty());
        QVERIFY(firstPage.size() < 120);
        QVERIFY(QJsonDocument(firstPage).toJson(QJsonDocument::Compact).size()
                <= 250 * 1024);
        QCOMPARE(firstResult.value(QStringLiteral("nextIssueOffset")).toInt(),
                 firstPage.size());

        QJsonObject secondResult;
        pageProtocolIssues(filtered, firstResult.value(QStringLiteral("nextIssueOffset")).toInt(),
                           500, &secondResult);
        const auto secondPage = secondResult.value(QStringLiteral("issues")).toArray();
        QCOMPARE(firstPage.size() + secondPage.size(), 120);
        QVERIFY(secondResult.value(QStringLiteral("nextIssueOffset")).isNull());
        QCOMPARE(secondPage.last().toObject().value(QStringLiteral("row_index")).toInt(), 119);
    }

    void importValidationFiltersAllIssuesAndStillBlocksErrors()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString sourcePath = directory.filePath(QStringLiteral("diagnostics.json"));

        QJsonArray telemetry;
        for (int row = 0; row < 204; ++row) {
            const QString id = QStringLiteral("TM%1").arg(row + 1);
            telemetry.append(QJsonObject{
                {QStringLiteral("id"), id},
                {QStringLiteral("name"), QStringLiteral("遥测 %1").arg(id)},
                {QStringLiteral("dataType"), QStringLiteral("UInt8")},
                {QStringLiteral("streamPosition"), row},
                {QStringLiteral("declaredLength"), 1},
                {QStringLiteral("endianness"), QStringLiteral("BigEndian")},
                {QStringLiteral("bitNumbering"), QStringLiteral("MSB0")},
                {QStringLiteral("subsystem"), row == 0 || row == 9
                    ? QStringLiteral("已分类") : QString()}
            });
        }
        const QJsonObject sourceProtocol{
            {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
            {QStringLiteral("protocolId"), QStringLiteral("diagnostics")},
            {QStringLiteral("protocolName"), QStringLiteral("诊断分页验收")},
            {QStringLiteral("defaultEndianness"), QStringLiteral("BigEndian")},
            {QStringLiteral("defaultBitNumbering"), QStringLiteral("MSB0")},
            {QStringLiteral("telemetry"), telemetry}
        };
        QSaveFile source(sourcePath);
        QVERIFY(source.open(QIODevice::WriteOnly));
        const QByteArray sourceBytes = QJsonDocument(sourceProtocol).toJson();
        QCOMPARE(source.write(sourceBytes), qint64(sourceBytes.size()));
        QVERIFY(source.commit());

        TmService service(directory.filePath(QStringLiteral("runtime")));
        const QJsonObject scope{
            {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
            {QStringLiteral("rootPath"), directory.path()},
            {QStringLiteral("sources"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("protocols")},
                {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
                {QStringLiteral("type"), QStringLiteral("directory")},
                {QStringLiteral("absolutePath"), directory.path()},
                {QStringLiteral("resourceKind"), QStringLiteral("tm_protocol")}
            }}}
        };
        QJsonObject parameters{
            {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("resourceId"), ResourceScope::id(
                QStringLiteral("protocols"), QStringLiteral("diagnostics.json"))}
        };
        const QJsonObject imported = service.call(QStringLiteral("tm.protocol.import"), parameters);
        QCOMPARE(imported.value(QStringLiteral("total")).toInt(), 204);
        const QString draftId = imported.value(QStringLiteral("draftId")).toString();
        QVERIFY(!draftId.isEmpty());

        QJsonArray editedTelemetry = telemetry;
        auto tm10Duplicate = editedTelemetry.at(201).toObject();
        tm10Duplicate.insert(QStringLiteral("id"), QStringLiteral("TM10"));
        tm10Duplicate.insert(QStringLiteral("sourceTableIndex"), 0);
        tm10Duplicate.insert(QStringLiteral("sourceRowIndex"), 201);
        editedTelemetry.replace(201, tm10Duplicate);
        auto tm1Duplicate = editedTelemetry.at(202).toObject();
        tm1Duplicate.insert(QStringLiteral("id"), QStringLiteral("TM1"));
        tm1Duplicate.insert(QStringLiteral("sourceTableIndex"), 0);
        tm1Duplicate.insert(QStringLiteral("sourceRowIndex"), 202);
        editedTelemetry.replace(202, tm1Duplicate);
        auto noId = editedTelemetry.at(203).toObject();
        noId.insert(QStringLiteral("id"), QString());
        noId.insert(QStringLiteral("sourceTableIndex"), 0);
        noId.insert(QStringLiteral("sourceRowIndex"), 203);
        editedTelemetry.replace(203, noId);
        for (int row = 0; row < editedTelemetry.size(); ++row) {
            auto definition = editedTelemetry.at(row).toObject();
            definition.insert(QStringLiteral("sourceTableIndex"), 0);
            definition.insert(QStringLiteral("sourceRowIndex"), row);
            editedTelemetry.replace(row, definition);
        }
        QJsonObject candidate = sourceProtocol;
        candidate.insert(QStringLiteral("telemetry"), editedTelemetry);

        QJsonObject validationParameters = parameters;
        validationParameters.insert(QStringLiteral("draftId"), draftId);
        validationParameters.insert(QStringLiteral("protocol"), candidate);
        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("error"));
        validationParameters.insert(QStringLiteral("issueQuery"), QString());
        validationParameters.insert(QStringLiteral("issueOffset"), 0);
        validationParameters.insert(QStringLiteral("issueLimit"), 50);
        const QJsonObject validation = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QCOMPARE(validation.value(QStringLiteral("errorTotal")).toInt(), 5);
        QCOMPARE(validation.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(validation.value(QStringLiteral("issueTotal")).toInt(), 207);
        QVERIFY(!validation.value(QStringLiteral("valid")).toBool());
        QCOMPARE(validation.value(QStringLiteral("matchedIssueTotal")).toInt(), 5);
        QCOMPARE(validation.value(QStringLiteral("issues")).toArray().size(), 5);

        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("warning"));
        validationParameters.insert(QStringLiteral("issueQuery"), QStringLiteral("所属章节为空"));
        validationParameters.insert(QStringLiteral("issueOffset"), 200);
        const QJsonObject warningTail = service.call(
            QStringLiteral("tm.protocol.importPage"), validationParameters);
        QCOMPARE(warningTail.value(QStringLiteral("errorTotal")).toInt(), 5);
        QCOMPARE(warningTail.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(warningTail.value(QStringLiteral("matchedIssueTotal")).toInt(), 202);
        QCOMPARE(warningTail.value(QStringLiteral("issues")).toArray().size(), 2);
        QVERIFY(warningTail.value(QStringLiteral("nextIssueOffset")).isNull());

        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("error"));
        validationParameters.insert(QStringLiteral("issueQuery"), QStringLiteral("DUPLICATE_TELEMETRY_ID"));
        validationParameters.insert(QStringLiteral("issueOffset"), 0);
        const QJsonObject duplicateLocations = service.call(
            QStringLiteral("tm.protocol.importPage"), validationParameters);
        QCOMPARE(duplicateLocations.value(QStringLiteral("matchedIssueTotal")).toInt(), 4);
        QHash<int, QString> duplicateIdAtRow;
        for (const QJsonValue& value : duplicateLocations.value(QStringLiteral("issues")).toArray()) {
            const QJsonObject issue = value.toObject();
            duplicateIdAtRow.insert(issue.value(QStringLiteral("sourceRowIndex")).toInt(),
                                    issue.value(QStringLiteral("telemetryId")).toString());
            QCOMPARE(issue.value(QStringLiteral("sourceTableIndex")).toInt(), 0);
        }
        QCOMPARE(duplicateIdAtRow.value(201), QStringLiteral("TM10"));
        QCOMPARE(duplicateIdAtRow.value(202), QStringLiteral("TM1"));

        validationParameters.insert(QStringLiteral("issueQuery"), QStringLiteral("TELEMETRY_ID_EMPTY"));
        const QJsonObject noIdLocation = service.call(
            QStringLiteral("tm.protocol.importPage"), validationParameters);
        QCOMPARE(noIdLocation.value(QStringLiteral("matchedIssueTotal")).toInt(), 1);
        const QJsonObject noIdIssue = noIdLocation.value(QStringLiteral("issues"))
                                          .toArray().first().toObject();
        QVERIFY(noIdIssue.value(QStringLiteral("telemetryId")).toString().isEmpty());
        QCOMPARE(noIdIssue.value(QStringLiteral("sourceRowIndex")).toInt(), 203);

        QJsonObject confirmParameters = validationParameters;
        confirmParameters.remove(QStringLiteral("issueQuery"));
        confirmParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("warning"));
        confirmParameters.insert(QStringLiteral("saveTo"), QJsonObject{
            {QStringLiteral("sourceId"), QStringLiteral("protocols")},
            {QStringLiteral("relativePath"), QStringLiteral("should-not-save.json")}
        });
        bool blocked = false;
        try {
            service.call(QStringLiteral("tm.protocol.importConfirm"), confirmParameters);
        } catch (const RuntimeError& error) {
            blocked = error.code == QStringLiteral("PROTOCOL_IMPORT_REVIEW_REQUIRED");
        }
        QVERIFY(blocked);
        QVERIFY(!QFile::exists(directory.filePath(QStringLiteral("should-not-save.json"))));

        for (int row = 0; row < editedTelemetry.size(); ++row) {
            auto definition = editedTelemetry.at(row).toObject();
            if (row == 203) definition.insert(QStringLiteral("id"), QStringLiteral("TM204"));
            if (row == 201) definition.insert(QStringLiteral("id"), QStringLiteral("TM202"));
            if (row == 202) definition.insert(QStringLiteral("id"), QStringLiteral("TM203"));
            editedTelemetry.replace(row, definition);
        }
        candidate.insert(QStringLiteral("telemetry"), editedTelemetry);
        validationParameters.insert(QStringLiteral("protocol"), candidate);
        validationParameters.insert(QStringLiteral("issueSeverity"), QStringLiteral("error"));
        validationParameters.insert(QStringLiteral("issueQuery"), QString());
        const QJsonObject repaired = service.call(
            QStringLiteral("tm.protocol.importValidate"), validationParameters);
        QCOMPARE(repaired.value(QStringLiteral("errorTotal")).toInt(), 0);
        QCOMPARE(repaired.value(QStringLiteral("warningTotal")).toInt(), 202);
        QCOMPARE(repaired.value(QStringLiteral("issueTotal")).toInt(), 202);
        QVERIFY(repaired.value(QStringLiteral("valid")).toBool());
        QCOMPARE(repaired.value(QStringLiteral("matchedIssueTotal")).toInt(), 0);
        QVERIFY(repaired.value(QStringLiteral("issues")).toArray().isEmpty());

        const QJsonObject brokenSourceProtocol{
            {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
            {QStringLiteral("protocolId"), QStringLiteral("same-id-protocol")},
            {QStringLiteral("protocolName"), QStringLiteral("重复 ID 来源")},
            {QStringLiteral("telemetry"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("TM1")},
                {QStringLiteral("name"), QStringLiteral("错误位置")},
                {QStringLiteral("dataType"), QStringLiteral("UInt8")},
                {QStringLiteral("streamPosition"), -1},
                {QStringLiteral("declaredLength"), 1},
                {QStringLiteral("sourceTableIndex"), 0},
                {QStringLiteral("sourceRowIndex"), 0}
            }}}
        };
        const QJsonObject protocolSet{
            {QStringLiteral("documentType"), QStringLiteral("vtm.protocol-set")},
            {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
            {QStringLiteral("protocolSetId"), QStringLiteral("cross-source-diagnostic")},
            {QStringLiteral("protocolSetName"), QStringLiteral("跨来源同 ID 定位")},
            {QStringLiteral("sources"), QJsonArray{
                QJsonObject{{QStringLiteral("sourceId"), QStringLiteral("source-A")},
                            {QStringLiteral("groupName"), QStringLiteral("来源 A")},
                            {QStringLiteral("protocol"), brokenSourceProtocol}},
                QJsonObject{{QStringLiteral("sourceId"), QStringLiteral("source-B")},
                            {QStringLiteral("groupName"), QStringLiteral("来源 B")},
                            {QStringLiteral("protocol"), brokenSourceProtocol}}
            }}
        };
        QJsonObject setValidationParameters{
            {QStringLiteral("modelId"), QStringLiteral("diagnostic-test")},
            {QStringLiteral("scope"), scope},
            {QStringLiteral("protocol"), protocolSet},
            {QStringLiteral("issueSeverity"), QStringLiteral("error")},
            {QStringLiteral("issueLimit"), 50}
        };
        const QJsonObject setValidation = service.call(
            QStringLiteral("tm.protocol.validate"), setValidationParameters);
        QCOMPARE(setValidation.value(QStringLiteral("errorTotal")).toInt(), 2);
        const auto setIssues = setValidation.value(QStringLiteral("issues")).toArray();
        QCOMPARE(setIssues.size(), 2);
        QSet<QString> sourceIds;
        for (const QJsonValue& value : setIssues) {
            const QJsonObject issue = value.toObject();
            QCOMPARE(issue.value(QStringLiteral("telemetryId")).toString(), QStringLiteral("TM1"));
            QCOMPARE(issue.value(QStringLiteral("table_index")).toInt(), 0);
            QCOMPARE(issue.value(QStringLiteral("row_index")).toInt(), 0);
            sourceIds.insert(issue.value(QStringLiteral("sourceId")).toString());
        }
        const QSet<QString> expectedSourceIds{
            QStringLiteral("source-A"), QStringLiteral("source-B")};
        QCOMPARE(sourceIds, expectedSourceIds);
    }
};

QTEST_GUILESS_MAIN(ProtocolIssueQueryTest)
#include "test_tm_protocol_issue_query.moc"
