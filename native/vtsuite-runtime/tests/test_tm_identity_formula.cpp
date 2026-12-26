#include "formula/FormulaEngine.h"
#include "core/TelemetryStore.h"
#include "protocol/LegacyConversion.h"
#include "protocol/LegacyFrameDecoder.h"
#include "protocol/ProtocolImportDraft.h"
#include "protocol/ProtocolJsonCodec.h"
#include "protocol/XmlProtocolCodec.h"
#include "testverdict/TelemetryCalculation.h"
#include "testverdict/VerdictEngine.h"
#include "testverdict/TestingWindow.h"

#include <QElapsedTimer>
#include <QFile>
#include <QTemporaryDir>
#include <QtTest>
#include <limits>

class TelemetryIdentityFormulaTest final : public QObject
{
    Q_OBJECT

private:
    static QJsonObject field(const QString& id, int position)
    {
        return {
            {QStringLiteral("id"), id},
            {QStringLiteral("name"), id},
            {QStringLiteral("dataType"), QStringLiteral("UInt8")},
            {QStringLiteral("streamPosition"), position},
            {QStringLiteral("declaredLength"), 1}
        };
    }

    static QJsonObject source(const QString& sourceId, int valueOffset, int multiplier)
    {
        const QJsonArray headerFields{
            QJsonObject{
                {QStringLiteral("id"), QStringLiteral("apid")},
                {QStringLiteral("startBit"), 0},
                {QStringLiteral("width"), 16},
                {QStringLiteral("role"), QStringLiteral("packet_identifier")},
                {QStringLiteral("byteOrder"), QStringLiteral("BigEndian")}},
            QJsonObject{
                {QStringLiteral("id"), QStringLiteral("selector")},
                {QStringLiteral("startBit"), 16},
                {QStringLiteral("width"), 8},
                {QStringLiteral("byteOrder"), QStringLiteral("BigEndian")}}
        };
        const QJsonObject model{
            {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
            {QStringLiteral("offsetBase"), QStringLiteral("payload_start")},
            {QStringLiteral("templates"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("common_header")},
                {QStringLiteral("fields"), headerFields},
                {QStringLiteral("payload"), QJsonObject{
                    {QStringLiteral("offsetBit"), 24}}}}}},
            {QStringLiteral("packets"), QJsonArray{QJsonObject{
                {QStringLiteral("id"), QStringLiteral("common_packet")},
                {QStringLiteral("name"), QStringLiteral("同 APID 分包")},
                {QStringLiteral("templateId"), QStringLiteral("common_header")},
                {QStringLiteral("match"), QJsonArray{QJsonObject{
                    {QStringLiteral("fieldId"), QStringLiteral("apid")},
                    {QStringLiteral("value"), 0x0610}}}}}}}
        };
        const QJsonObject value{
            {QStringLiteral("id"), QStringLiteral("VALUE")},
            {QStringLiteral("name"), QStringLiteral("VALUE")},
            {QStringLiteral("dataType"), QStringLiteral("UInt8")},
            {QStringLiteral("streamPosition"), valueOffset},
            {QStringLiteral("declaredLength"), 1},
            {QStringLiteral("packetBindings"), QJsonArray{QJsonObject{
                {QStringLiteral("packetId"), QStringLiteral("common_packet")}}}}
        };
        const QJsonObject derived{
            {QStringLiteral("id"), QStringLiteral("OUT")},
            {QStringLiteral("name"), QStringLiteral("OUT")},
            {QStringLiteral("dataType"), QStringLiteral("UInt8")},
            {QStringLiteral("streamPosition"), valueOffset + 1},
            {QStringLiteral("declaredLength"), 1},
            {QStringLiteral("isDerived"), true},
            {QStringLiteral("conversion"), QJsonObject{
                {QStringLiteral("formula"), QJsonObject{
                    {QStringLiteral("type"), QStringLiteral("ArithmeticExpression")},
                    {QStringLiteral("expression"), QStringLiteral("VALUE * %1").arg(multiplier)},
                    {QStringLiteral("dependencies"), QJsonArray{QStringLiteral("VALUE")}}}}}},
            {QStringLiteral("packetBindings"), QJsonArray{QJsonObject{
                {QStringLiteral("packetId"), QStringLiteral("common_packet")}}}}
        };
        const QJsonObject protocol{
            {QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
            {QStringLiteral("protocolId"), sourceId},
            {QStringLiteral("protocolName"), sourceId},
            {QStringLiteral("telemetryModel"), model},
            {QStringLiteral("telemetry"), QJsonArray{value, derived}}
        };
        return protocol;
    }

    static QJsonObject protocolSet(int secondOffset)
    {
        return {
            {QStringLiteral("documentType"), QStringLiteral("vtm.protocol-set")},
            {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
            {QStringLiteral("protocolSetId"), QStringLiteral("duplicate-id-test")},
            {QStringLiteral("protocolSetName"), QStringLiteral("重复 ID 来源隔离")},
            {QStringLiteral("sources"), QJsonArray{
                QJsonObject{
                    {QStringLiteral("sourceId"), QStringLiteral("source-a")},
                    {QStringLiteral("groupName"), QStringLiteral("来源 A")},
                    {QStringLiteral("originalFilename"), QStringLiteral("A.json")},
                    {QStringLiteral("protocol"), source(QStringLiteral("A"), 0, 2)}},
                QJsonObject{
                    {QStringLiteral("sourceId"), QStringLiteral("source-b")},
                    {QStringLiteral("groupName"), QStringLiteral("来源 B")},
                    {QStringLiteral("originalFilename"), QStringLiteral("B.json")},
                    {QStringLiteral("protocol"), source(QStringLiteral("B"), secondOffset, 3)}}
            }}
        };
    }

private slots:
    void legacyNumberedConversionAliasesAndUnsupportedCodes()
    {
        struct Case { const char* code; const char* coefficient; double scale, bias; };
        const Case known[] = {
            {"Func001", "/", 1, 0}, {"FUNC2", "", 1, 0}, {"func03", "", 1, 0},
            {"Func0004", "", 1, 0}, {"func5", "4", 1, 4}, {"Func06", "4", 1, -4},
            {"Func007", "2*3", 6, 0}, {"Func0008", "4", 0.25, 0}, {"func10", "2,-3", 2, -3},
            {"Func010", "min(2,3)， -1", 2, -1}, {"func0010", "1；2", 1, 2}
        };
        QString issue;
        for (const auto& item : known) {
            auto d = field("A", 0);
            d["sourceFunction"] = item.code;
            d["sourceCoefficient"] = item.coefficient;
            QVERIFY2(LegacyConversion::apply(&d, &issue), qPrintable(issue));
            QVERIFY(issue.isEmpty());
            QCOMPARE(d.value("sourceFunction").toString(), QString::fromLatin1(item.code));
            const auto conversion = d.value("conversion").toObject();
            QCOMPARE(conversion.value("scale").toDouble(1), item.scale);
            QCOMPARE(conversion.value("bias").toDouble(), item.bias);
        }
        auto expression = field("A", 0);
        expression["sourceFunction"] = "FuncExpr";
        expression["sourceCoefficient"] = "A=Math.pow(A,2)+1";
        QVERIFY2(LegacyConversion::apply(&expression, &issue), qPrintable(issue));
        QCOMPARE(expression.value("conversion").toObject().value("formula").toObject()
                     .value("expression").toString(), QStringLiteral("pow(raw,2)+1"));
        for (const auto& code : {"func9", "Func011", "Func12", "Func013", "Func14", "func15"}) {
            auto d = field("B", 0);
            d["sourceFunction"] = code;
            d["sourceCoefficient"] = "k=12";
            QVERIFY(LegacyConversion::apply(&d, &issue));
            QVERIFY(issue.contains(QStringLiteral("无法解析")));
            QCOMPARE(d.value("sourceFunction").toString(), QString::fromLatin1(code));
            QCOMPARE(d.value("sourceCoefficient").toString(), QStringLiteral("k=12"));
            QCOMPARE(d.value("availability").toString(), QStringLiteral("conversion_unresolved"));
            QVERIFY(!d.value("enabled").toBool(true));
            QVERIFY(!d.contains("conversion"));
        }
        auto invalid = field("C", 0);
        invalid["sourceFunction"] = "Func008";
        invalid["sourceCoefficient"] = "0";
        QVERIFY(!LegacyConversion::apply(&invalid, &issue));
        QVERIFY(!issue.isEmpty());
        invalid["sourceFunction"] = "FuncCustom";
        QVERIFY(!LegacyConversion::apply(&invalid, &issue));
    }

    void satelliteFloatFunctionsRoundTripAndDecode_data()
    {
        QTest::addColumn<QString>("function");
        QTest::addColumn<QString>("coefficient");
        QTest::addColumn<QByteArray>("payload");
        QTest::addColumn<double>("expectedRaw");
        QTest::addColumn<double>("scale");
        // Exact binary64 value just above 1.0: narrowing to binary32 must fail.
        const auto precise = QByteArray::fromHex("3FF0000000000001");
        for (const auto* code : {"Func004", "Func0004", ""}) {
            QTest::newRow(*code ? code : "name-only-Func004")
                << QString::fromLatin1(code) << QString{} << precise << 0x1.0000000000001p0 << 1.0;
        }
        const auto prefix = QByteArray::fromHex("BC29");
        QTest::newRow("direct-prefix") << QStringLiteral("Func001") << QString{} << prefix
                                       << -0.01031494140625 << 1.0;
        QTest::newRow("Func007-degrees") << QStringLiteral("Func007") << QStringLiteral("57.29578")
                                         << prefix << -0.01031494140625 << 57.29578;
        QTest::newRow("Func0007-angles") << QStringLiteral("Func0007") << QStringLiteral("57.29578")
                                         << QByteArray::fromHex("B8D9") << -0.000103473663330078125 << 57.29578;
        QTest::newRow("Func0007-ratio") << QStringLiteral("Func0007") << QStringLiteral("100/65535")
                                        << prefix << -0.01031494140625 << (100.0 / 65535.0);
    }

    void satelliteFloatFunctionsRoundTripAndDecode()
    {
        QFETCH(QString, function);
        QFETCH(QString, coefficient);
        QFETCH(QByteArray, payload);
        QFETCH(double, expectedRaw);
        QFETCH(double, scale);
        const bool isDouble = payload.size() == 8;
        QString positions;
        for (int i = 0; i < payload.size(); ++i)
            positions += QStringLiteral("<GetData>%1</GetData>").arg(i);
        const auto func = coefficient.isEmpty()
            ? QStringLiteral("<TmFunc code=\"%1\" name=\"%2\"/>")
                .arg(function, function.isEmpty() ? QStringLiteral("Func004") : QStringLiteral("直读"))
            : QStringLiteral("<TmFunc code=\"%1\" name=\"乘法\"><乘数数组>%2</乘数数组></TmFunc>")
                .arg(function, coefficient);
        const auto xml = QStringLiteral(R"xml(<Satellite name="Float" code="FLOAT">
          <TmPktHeader><HeaderItem name="包标识" bitLen="16" startBitLocation="0" role="包识别符"/></TmPktHeader>
          <SubSystems><SubSystem name="Control"><TmPkts>
            <TmPkt name="FloatPacket"><包标识>0x0610</包标识><包长度>0x0007</包长度>
              <TmParas><Tmpara><Code>ANGLE</Code><Name>角度</Name><Direction>HToL</Direction>
                <Pos>%1</Pos><InputType name="%2浮点数" code="synthetic"/>
                <Calibration/><OutputType>%2浮点型</OutputType>%3<Unit/><Range/>
              </Tmpara></TmParas>
            </TmPkt>
          </TmPkts></SubSystem></SubSystems>
        </Satellite>)xml").arg(positions, isDouble ? QStringLiteral("双精度") : QStringLiteral("单精度"), func).toUtf8();
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        QFile input(directory.filePath("float.xml"));
        QVERIFY(input.open(QIODevice::WriteOnly));
        QCOMPARE(input.write(xml), xml.size());
        input.close();

        QString error;
        QJsonObject metadata;
        QVector<TelemetryDefinition> imported, reopened;
        QVERIFY2(XmlProtocolCodec::loadFromFile(input.fileName(), &imported, &error, &metadata), qPrintable(error));
        const auto saved = directory.filePath("float.json");
        QVERIFY2(ProtocolJsonCodec::saveToFile(saved, imported, &error, metadata), qPrintable(error));
        QVERIFY2(ProtocolJsonCodec::loadFromFile(saved, &reopened, &error), qPrintable(error));
        for (const auto* definitions : {&imported, &reopened}) {
            QCOMPARE(definitions->size(), 1);
            const auto& field = definitions->first();
            QVERIFY(field.enabled);
            QCOMPARE(field.dataType, isDouble ? TelemetryDataType::Float64 : TelemetryDataType::Float32);
            QCOMPARE(field.rawFloatPaddingMode, isDouble ? QString{} : QStringLiteral("zero_extend_low_16"));
            QCOMPARE(field.sourceFunction, function.isEmpty() ? QStringLiteral("Func0004") : function);
            QCOMPARE(field.sourceCoefficient, coefficient);
            QCOMPARE(field.scale.value_or(1.0), scale);
            QCOMPARE(field.bias, 0.0);
            QVERIFY(!field.formula.has_value());

            LegacyFrameDecoder decoder;
            TelemetryStore store;
            QVERIFY2(decoder.configure(*definitions, &error), qPrintable(error));
            QVERIFY2(store.initialize(*definitions, &error), qPrintable(error));
            // Nonzero trailing bytes must not be consumed by a two-byte prefix.
            const auto packet = QByteArray::fromHex("061000000007") + payload.leftJustified(8, char(0xa5));
            TelemetryBatch batch;
            QVERIFY2(decoder.decodePacket(packet, 123, &batch, &error), qPrintable(error));
            QCOMPARE(batch.updates.size(), 1);
            QCOMPARE(batch.updates.first().sourceRawBytes, payload);
            QCOMPARE(batch.updates.first().logicalRawHex,
                     QString::fromLatin1(payload.leftJustified(4, char(0)).toHex().toUpper()));
            store.applyBatch(batch);
            const auto& value = store.runtimeValue(0);
            QCOMPARE(value.quality, DataQuality::Valid);
            QVERIFY(value.rawValue == expectedRaw);
            QCOMPARE(value.engineeringValue, expectedRaw * scale);
        }
    }

    void unresolvedFormulaSurvivesConfirmationAndClearsOnlyOnCorrection()
    {
        auto d = field("TM1", 0);
        d["subsystem"] = "TM";
        d["sourceTableIndex"] = 0;
        d["sourceRowIndex"] = 1;
        d["sourceFunction"] = "func15";
        d["sourceCoefficient"] = "1,2,3";
        d["satelliteAttributes"] = QJsonObject{{"TmFuncName", "unknown"}, {"DisplayAttributes", "keep"}};
        QString error;
        QVERIFY(LegacyConversion::apply(&d, &error));
        QJsonObject protocol{{"schemaVersion", "2.0"}, {"protocolId", "test"}, {"protocolName", "test"},
                             {"telemetry", QJsonArray{d}}};
        ProtocolImportDraft draft;
        const QJsonObject document{{"schema_version", "1.0"}, {"draft_id", "tm-1"},
            {"source_document", "test.xlsx"}, {"protocol", protocol},
            {"issues", QJsonArray{}}, {"statistics", QJsonObject{}}};
        QVERIFY2(draft.loadFromJson(document, &error), qPrintable(error));
        QVERIFY2(draft.replaceProtocol(draft.protocol(), &error), qPrintable(error));
        QVERIFY(!draft.hasErrors());
        QCOMPARE(draft.issues().first().toObject().value("code").toString(),
                 QStringLiteral("CONVERSION_FUNCTION_UNRESOLVED"));
        QVERIFY2(draft.confirm(&error), qPrintable(error));
        QJsonObject formal;
        QVERIFY2(draft.toFormalProtocol(&formal, &error), qPrintable(error));
        const auto preserved = formal.value("telemetry").toArray().first().toObject();
        QCOMPARE(preserved.value("sourceFunction").toString(), QStringLiteral("func15"));
        QVERIFY(!preserved.value("enabled").toBool(true));
        d["conversion"] = QJsonObject{{"scale", 2.0}};
        protocol["telemetry"] = QJsonArray{d};
        QVERIFY2(draft.replaceProtocol(protocol, &error), qPrintable(error));
        const auto fixed = draft.protocol().value("telemetry").toArray().first().toObject();
        QVERIFY(!fixed.contains("sourceFunction"));
        QVERIFY(!fixed.contains("sourceCoefficient"));
        QVERIFY(!fixed.value("satelliteAttributes").toObject().contains("TmFuncName"));
        QVERIFY(fixed.value("satelliteAttributes").toObject().contains("DisplayAttributes"));
        QCOMPARE(fixed.value("availability").toString(), QStringLiteral("available"));
        QVERIFY(!fixed.value("enabled").toBool(true));
    }

    void signedThreeByteValuesUsePhysicalWidthForLiveAndHistory()
    {
        for (const auto order : {Endianness::BigEndian, Endianness::LittleEndian}) {
            TelemetryDefinition d;
            d.id = d.name = QStringLiteral("I24");
            d.dataType = TelemetryDataType::Int32;
            d.streamPosition = 0;
            d.elementLength = d.declaredLength = 3;
            d.bitWidth = 24;
            d.endianness = order;
            QString error;
            LegacyFrameDecoder live, history;
            QVERIFY2(live.configure({d}, &error), qPrintable(error));
            QVERIFY2(history.configure({d}, &error), qPrintable(error));
            history.prepareHistoryQueryExecution();
            for (const int number : {-8388608, -2, -1, 0, 8388607}) {
                QByteArray packet(3, '\0');
                for (int i = 0; i < 3; ++i)
                    packet[order == Endianness::BigEndian ? 2 - i : i] =
                        static_cast<char>((static_cast<quint32>(number) >> (8 * i)) & 0xff);
                TelemetryBatch batch, replay;
                QVERIFY2(live.decodePacket(packet, 42, &batch, &error), qPrintable(error));
                LegacyFrameDecoder::HistoryPreparedPacket prepared;
                QVERIFY2(history.prepareHistoryPacket(packet, 42, &prepared, &error), qPrintable(error));
                QVERIFY2(history.decodeHistoryPrepared(prepared, {0}, &replay, &error), qPrintable(error));
                QCOMPARE(batch.updates.size(), 1);
                QCOMPARE(replay.updates.size(), 1);
                QCOMPARE(batch.updates.first().rawInteger, QString::number(number));
                QCOMPARE(replay.updates.first().rawInteger, QString::number(number));
            }
        }
    }

    void testingFormulaUsesPreviousValidSamplesAndWaterline()
    {
        TelemetryDefinition reading;
        reading.id = QStringLiteral("Bus.Current");
        reading.name = QStringLiteral("母线电流");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({reading}, &error), qPrintable(error));
        const QJsonObject criterion{{"kind", "FORMULA"},
            {"expression", "abs(Bus.Current.value - Bus.Current.pre1) == 1"}};
        const auto update = [&](quint64 sequence, double value, DataQuality quality) {
            TelemetryBatch batch;
            batch.batchSequence = sequence;
            batch.timestampNs = 1000000000 + static_cast<qint64>(sequence) * 1000000;
            batch.logicalFrameOrdinal = 2;
            TelemetryUpdate sample;
            sample.telemetryIndex = 0;
            sample.rawValue = value;
            sample.quality = quality;
            batch.updates.append(sample);
            store.applyBatch(batch);
        };
        auto result = VerdictEngine::evaluateTestingCriterion(store, criterion);
        QCOMPARE(result.value("state").toString(), QStringLiteral("INDETERMINATE"));
        QCOMPARE(result.value("diagnostics").toArray().first().toObject().value("reason").toString(),
                 QStringLiteral("NOT_RECEIVED"));
        QCOMPARE(result.value("diagnostics").toArray().first().toObject().value("telemetryName").toString(),
                 QStringLiteral("母线电流"));
        QVERIFY(!result.value("diagnostics").toArray().first().toObject().contains("actualDisplay"));

        update(1, 21, DataQuality::Valid);
        result = VerdictEngine::evaluateTestingCriterion(store, criterion);
        QCOMPARE(result.value("diagnostics").toArray().last().toObject().value("reason").toString(),
                 QStringLiteral("HISTORY_MISSING"));
        update(2, 99, DataQuality::ParseError);
        update(3, 22, DataQuality::Valid);
        result = VerdictEngine::evaluateTestingCriterion(store, criterion);
        QCOMPARE(result.value("state").toString(), QStringLiteral("TRUE"));
        auto previous = result.value("diagnostics").toArray().last().toObject()
            .value("referenced_sample").toObject();
        QCOMPARE(previous.value("frame_sequence").toString(), QStringLiteral("1"));
        QCOMPARE(previous.value("frame_ordinal").toInt(), 2);
        QCOMPARE(previous.value("actualDisplay").toString(), QStringLiteral("21"));
        QCOMPARE(result.value("diagnostics").toArray().last().toObject().value("actualDisplay").toString(),
                 QStringLiteral("21"));
        QCOMPARE(result.value("diagnostics").toArray().first().toObject().value("actualDisplay").toString(),
                 QStringLiteral("22"));

        auto rejected = VerdictEngine::evaluateTestingCriterion(store, criterion,
            QJsonObject{{"waterline_sequence", QString::number(store.totalValueUpdates())}});
        QCOMPARE(rejected.value("diagnostics").toArray().first().toObject().value("reason").toString(),
                 QStringLiteral("BEFORE_WATERLINE"));
        const auto stale = VerdictEngine::evaluateTestingCriterion(store, criterion,
            QJsonObject{{"now_ns", "1005000000"}, {"max_age_ms", 1}});
        QCOMPARE(stale.value("diagnostics").toArray().first().toObject().value("reason").toString(),
                 QStringLiteral("STALE"));
        QVERIFY(!stale.value("diagnostics").toArray().first().toObject().contains("actualDisplay"));

        for (quint64 sequence = 4; sequence <= 13; ++sequence)
            update(sequence, static_cast<double>(sequence), DataQuality::Valid);
        QCOMPARE(store.validSampleCount(0), 10);
        QCOMPARE(store.validSample(0, 9)->value.engineeringValue, 4.0);
        QVERIFY(!store.validSample(0, 10));
        store.resetRuntimeValues();
        QCOMPARE(store.validSampleCount(0), 0);
    }

    void testingCriterionBindingAndAbsoluteTolerance()
    {
        TelemetryDefinition first;
        first.id = QStringLiteral("test1");
        first.aliases.append(QStringLiteral("shared"));
        TelemetryDefinition second;
        second.id = QStringLiteral("test2");
        second.aliases.append(QStringLiteral("shared"));
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({first, second}, &error), qPrintable(error));
        QJsonObject criterion{{"kind", "STRUCTURED"}, {"op", "approximately_equal"},
                              {"value", 1}, {"absolute_tolerance", 0.001}};
        const auto issue = [&](const QString& id) {
            criterion["telemetry_ref"] = id;
            return VerdictEngine::validateTestingCriterion(store, criterion).value("error").toString();
        };
        QVERIFY(issue("test1").contains(QStringLiteral("未知误差方式")));
        criterion["tolerance_mode"] = "absolute";
        QVERIFY(issue("test1").isEmpty());
        QVERIFY(issue("").contains(QStringLiteral("尚未选择遥测")));
        QVERIFY(issue("shared").contains(QStringLiteral("多个同名")));
        QVERIFY(issue("absent").contains(QStringLiteral("当前协议未找到")));
        criterion["source_id"] = "missing";
        QVERIFY(issue("test1").contains(QStringLiteral("来源或报文")));
    }

    void testingFormulaBindsEnumAndKeepsExactUnsignedValues()
    {
        TelemetryDefinition raw;
        raw.id = QStringLiteral("source/packet/counter");
        raw.dataType = TelemetryDataType::UInt64;
        TelemetryDefinition state;
        state.id = QStringLiteral("State");
        state.name = QStringLiteral("工作状态");
        state.scale = 0.25;
        state.enumMapping.insert(1, QStringLiteral("未就绪"));
        state.enumMapping.insert(2, QStringLiteral("就绪"));
        TelemetryDefinition absent;
        absent.id = QStringLiteral("Absent");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({raw, state, absent}, &error), qPrintable(error));
        TelemetryBatch batch;
        TelemetryUpdate counter;
        counter.telemetryIndex = 0;
        counter.rawInteger = QStringLiteral("18446744073709551615");
        counter.logicalRawHex = QStringLiteral("FFFFFFFFFFFFFFFF");
        counter.logicalRawBitWidth = 64;
        TelemetryUpdate stateSample;
        stateSample.telemetryIndex = 1;
        stateSample.rawInteger = QStringLiteral("2");
        stateSample.rawValue = 2;
        batch.updates = {counter, stateSample};
        store.applyBatch(batch);
        const QChar quote(0x60);
        const QString rawRef = quote + raw.id + quote + QStringLiteral(".raw");
        const auto evaluate = [&](const QString& expression, bool partialLogic = true) {
            return VerdictEngine::evaluateTestingCriterion(store,
                QJsonObject{{"kind", "FORMULA"}, {"expression", expression},
                            {"partial_logic", partialLogic}}).value("state").toString();
        };
        QCOMPARE(evaluate(rawRef + QStringLiteral(" == 0xFFFFFFFFFFFFFFFF && INENUM(State.value)")),
                 QStringLiteral("TRUE"));
        QCOMPARE(evaluate(rawRef + QStringLiteral(" == 0xFFFFFFFFFFFFFFFE")),
                 QStringLiteral("FALSE"));
        QCOMPARE(evaluate(QStringLiteral("Absent.value < 1 || INENUM(State.value)")),
                 QStringLiteral("TRUE"));
        QCOMPARE(evaluate(QStringLiteral("Absent.value < 1 && State.value < 0")),
                 QStringLiteral("FALSE"));
        QCOMPARE(evaluate(QStringLiteral("Absent.value < 1 || INENUM(State.value)"), false),
                 QStringLiteral("INDETERMINATE"));
        const auto invalid = VerdictEngine::validateTestingCriterion(store,
            QJsonObject{{"kind", "FORMULA"}, {"expression", QStringLiteral("INENUM(Absent.value)")}});
        QVERIFY(!invalid.value("valid").toBool());
        const auto rawCriterion = VerdictEngine::evaluateTestingCriterion(store,
            QJsonObject{{"kind", "STRUCTURED"}, {"telemetry_ref", raw.id}, {"op", "greater"},
                        {"value_source", "RAW"}, {"value", "0xFFFFFFFFFFFFFFFE"}});
        QCOMPARE(rawCriterion.value("state").toString(), QStringLiteral("TRUE"));
        QCOMPARE(rawCriterion.value("diagnostics").toArray().first().toObject().value("actualDisplay").toString(),
                 QStringLiteral("0xFFFFFFFFFFFFFFFF (18446744073709551615)"));
        const auto enumCriterion = VerdictEngine::evaluateTestingCriterion(store,
            QJsonObject{{"kind", "STRUCTURED"}, {"telemetry_ref", state.id}, {"op", "enum_equal"},
                        {"value_source", "RAW"}, {"value", "2"}});
        QCOMPARE(enumCriterion.value("state").toString(), QStringLiteral("TRUE"));
        const auto measured = [&](const QJsonObject& condition) {
            return VerdictEngine::evaluateTestingCriterion(store, condition).value("diagnostics").toArray().first().toObject();
        };
        const QJsonObject wrongTarget{{"telemetry_ref", state.id}, {"op", "enum_equal"},
            {"value", 1}, {"enum_label", "未就绪"}};
        const auto actual = measured(wrongTarget);
        QCOMPARE(actual.value("telemetryName").toString(), state.name);
        QCOMPARE(actual.value("reason").toString(), QStringLiteral("CONDITION_UNMET"));
        QCOMPARE(actual.value("actualDisplay").toString(), QStringLiteral("就绪（2）"));
        QCOMPARE(actual.value("value").toDouble(), 0.5);
        QCOMPARE(actual.value("raw").toString(), QStringLiteral("2"));
        QCOMPARE(measured({{"telemetry_ref", state.id}, {"op", "equal"}, {"value", 0.5}})
            .value("actualDisplay").toString(), QStringLiteral("0.5"));
        stateSample.rawInteger = QStringLiteral("7");
        stateSample.rawValue = 7;
        batch.updates = {stateSample};
        store.applyBatch(batch);
        QCOMPARE(measured(wrongTarget).value("actualDisplay").toString(), QStringLiteral("7"));

        const QJsonObject counterCriterion{{"kind", "STRUCTURED"}, {"telemetry_ref", raw.id},
                                           {"op", "counter_increment"}, {"telemetry_width_bits", 64}};
        const auto baseline = VerdictEngine::captureTestingBaseline(store, QJsonArray{counterCriterion});
        counter.rawInteger = QStringLiteral("0");
        counter.logicalRawHex = QStringLiteral("0000000000000000");
        batch.updates = {counter};
        store.applyBatch(batch);
        const auto wrapped = VerdictEngine::evaluateTestingCriterion(store, counterCriterion, baseline);
        QCOMPARE(wrapped.value("state").toString(), QStringLiteral("TRUE"));
    }

    void testingCounterAutomaticRollover()
    {
        const auto check = [](const TelemetryDefinition& field, int width, quint64 maximum,
                              const QJsonObject& overrides = QJsonObject{}) {
            TelemetryStore store;
            QString error;
            QVERIFY2(store.initialize({field}, &error), qPrintable(error));
            QJsonObject rule = overrides;
            rule["op"] = "counter_increment";
            rule["telemetry_ref"] = field.id;
            const auto validation = VerdictEngine::validateTestingCriterion(store, rule);
            QVERIFY2(validation.value("valid").toBool(), qPrintable(validation.value("error").toString()));
            const auto update = [&](quint64 value) {
                TelemetryBatch batch;
                TelemetryUpdate sample;
                sample.telemetryIndex = 0;
                sample.rawInteger = QString::number(value);
                sample.logicalRawBitWidth = width;
                batch.updates.append(sample);
                store.applyBatch(batch);
            };
            update(maximum);
            const auto baseline = VerdictEngine::captureTestingBaseline(store, QJsonArray{rule});
            QVERIFY(baseline.value("valid").toBool());
            // A dispatch trigger has a captured baseline but intentionally no
            // general sample waterline. It still needs a new counter sample.
            auto trigger = baseline;
            trigger.remove("waterline_sequence");
            const auto match = [&](const QString& mode) {
                auto condition = rule;
                condition["increment_mode"] = mode;
                condition["increment"] = -1; // stale target from an earlier mode
                return VerdictEngine::evaluateTestingCriterion(store, condition, trigger).value("state").toString();
            };
            QCOMPARE(match("none"), QStringLiteral("INDETERMINATE"));
            QCOMPARE(match("any"), QStringLiteral("INDETERMINATE"));
            auto evaluate = [&] {
                return VerdictEngine::evaluateTestingCriterion(store, rule, baseline).value("state").toString();
            };
            QCOMPARE(evaluate(), QStringLiteral("INDETERMINATE")); // No fresh sample.
            update(maximum);
            QCOMPARE(match("none"), QStringLiteral("TRUE"));
            QCOMPARE(match("any"), QStringLiteral("FALSE"));
            update(0);
            QCOMPARE(evaluate(), QStringLiteral("TRUE"));
            QCOMPARE(match("any"), QStringLiteral("TRUE"));
            QCOMPARE(match("none"), QStringLiteral("FALSE"));
            update(1);
            QCOMPARE(evaluate(), QStringLiteral("FALSE"));
            if (maximum > 1) {
                QCOMPARE(match("any"), QStringLiteral("TRUE"));
                rule["counter_increment"] = 2;
                QCOMPARE(evaluate(), QStringLiteral("TRUE"));
                rule.remove("counter_increment");
                rule["increment_mode"] = "exact";
                rule["increment"] = 2;
                QCOMPARE(evaluate(), QStringLiteral("TRUE"));
            }
            if (maximum < 9007199254740991ULL) {
                rule["increment"] = static_cast<qint64>(maximum + 1);
                QVERIFY(!VerdictEngine::validateTestingCriterion(store, rule).value("valid").toBool());
                rule["increment"] = 1;
                update(maximum + 1);
                QCOMPARE(evaluate(), QStringLiteral("INDETERMINATE"));
            }
        };

        TelemetryDefinition field;
        field.id = QStringLiteral("Counter");
        field.dataType = TelemetryDataType::Boolean;
        check(field, 1, 1);
        field.dataType = TelemetryDataType::UInt8;
        field.bitWidth = 1;
        check(field, 1, 1);
        field.bitWidth = 2;
        check(field, 2, 3);
        field.bitWidth = 0;
        field.positions = {{0, 5}, {0, 4}};
        check(field, 2, 3);
        field.positions.clear();
        check(field, 8, 255);
        check(field, 8, 9, {{"wrap_modulus", 10}});
        check(field, 8, 3, {{"telemetry_width_bits", 2}});
        field.dataType = TelemetryDataType::UInt32;
        field.declaredLength = 3;
        check(field, 24, 16777215);
        field.dataType = TelemetryDataType::UInt64;
        field.declaredLength = 8;
        check(field, 64, std::numeric_limits<quint64>::max());
    }

    void testingCounterRejectsInvalidDefinitionsAndOverrides()
    {
        TelemetryDefinition field;
        field.id = QStringLiteral("Counter");
        const auto reject = [&](QJsonObject rule) {
            TelemetryStore store;
            QString error;
            QVERIFY2(store.initialize({field}, &error), qPrintable(error));
            rule["op"] = "counter_increment";
            rule["telemetry_ref"] = field.id;
            QVERIFY(!VerdictEngine::validateTestingCriterion(store, rule).value("valid").toBool());
            QCOMPARE(VerdictEngine::evaluateTestingCriterion(store, rule).value("state").toString(),
                     QStringLiteral("INDETERMINATE"));
        };
        field.dataType = TelemetryDataType::Float32;
        reject({});
        field.dataType = TelemetryDataType::Int16;
        reject({});
        field.dataType = TelemetryDataType::UInt8;
        field.bitWidth = 2;
        field.bitFieldSigned = true;
        reject({});
        field.bitFieldSigned = false;
        reject({{"increment_mode", "bad"}});
        reject({{"increment_mode", "none"}, {"telemetry_width_bits", 3}});
        reject({{"increment", 0}});
        reject({{"increment", 0.5}});
        reject({{"wrap_modulus", 0}});
        reject({{"wrap_modulus", 5}});
        reject({{"telemetry_width_bits", 3}});
        reject({{"telemetry_width_bits", 0}});
    }

    void testingFormulaAndCounterReadOnlyCapturedBaselines()
    {
        TelemetryDefinition counter;
        counter.id = QStringLiteral("Ack");
        counter.dataType = TelemetryDataType::UInt8;
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({counter}, &error), qPrintable(error));
        const auto update = [&](int raw) {
            TelemetryBatch batch;
            TelemetryUpdate sample;
            sample.telemetryIndex = 0;
            sample.rawValue = raw;
            sample.rawInteger = QString::number(raw);
            sample.logicalRawBitWidth = 8;
            batch.updates.append(sample);
            store.applyBatch(batch);
        };
        const QJsonObject formula{{"kind", "FORMULA"}, {"expression", "Ack.baseline == 255 && Ack.value == 0"}};
        const QJsonObject relative{{"kind", "STRUCTURED"}, {"telemetry_ref", "Ack"},
                                   {"op", "counter_increment"}, {"increment", 1}};
        update(255);
        const auto captured = VerdictEngine::captureTestingBaseline(store, QJsonArray{formula, relative});
        QVERIFY(captured.value("valid").toBool());
        update(0);
        for (const auto& criterion : {formula, relative}) {
            const auto evaluation = VerdictEngine::evaluateTestingCriterion(store, criterion, captured);
            QCOMPARE(evaluation.value("state").toString(), QStringLiteral("TRUE"));
            if (criterion == formula)
                QCOMPARE(evaluation.value("diagnostics").toArray().first().toObject().value("actualDisplay").toString(),
                         QStringLiteral("255"));
            const auto unavailable = VerdictEngine::evaluateTestingCriterion(store, criterion);
            QCOMPARE(unavailable.value("state").toString(), QStringLiteral("INDETERMINATE"));
        }
    }

    void relativeCounterModesMatchOnlyFreshModularChanges()
    {
        TelemetryDefinition field;
        field.dataType = TelemetryDataType::UInt8;
        RelativeSample baseline;
        baseline.sequence = 1;
        baseline.quality = DataQuality::Valid;
        baseline.rawValue = 255;
        auto current = baseline;
        QJsonObject criterion{{"op", "counter_increment"}, {"increment_mode", "none"}, {"increment", 0}};
        const auto evaluate = [&] { return RelativeVerdictEvaluator::evaluate(criterion, baseline, current, field); };
        QVERIFY(evaluate().waitingForFreshSample);
        ++current.sequence;
        QVERIFY(evaluate().matched);
        current.rawValue = 1;
        QVERIFY(!evaluate().matched);
        criterion["increment_mode"] = "any";
        QVERIFY(evaluate().matched);
        QVERIFY(!evaluate().toJson(baseline).contains("target_value"));
        current.quality = DataQuality::Invalid;
        QVERIFY(!evaluate().usable);
    }

    void testingBaselineUsesLastSampleStrictlyBeforeTheObservedCommand()
    {
        TelemetryDefinition supply;
        supply.id = QStringLiteral("Supply");
        TelemetryDefinition ack;
        ack.id = QStringLiteral("Ack");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({supply, ack}, &error), qPrintable(error));
        const auto update = [&](int index, qint64 atNs, double value, DataQuality quality = DataQuality::Valid) {
            TelemetryBatch batch;
            batch.timestampNs = atNs;
            TelemetryUpdate sample;
            sample.telemetryIndex = index;
            sample.rawValue = value;
            sample.quality = quality;
            batch.updates.append(sample);
            store.applyBatch(batch);
        };
        const qint64 commandNs = 1005000000;
        const QJsonObject formula{{"kind", "FORMULA"},
            {"expression", "Supply.baseline == 3 && Ack.value == 1"}};
        update(0, 1001000000, 3);
        update(0, 1002000000, 99, DataQuality::ParseError);
        update(0, commandNs, 5);
        update(1, commandNs + 1000000, 1);
        auto captured = VerdictEngine::captureTestingBaseline(store, QJsonArray{formula}, commandNs);
        QVERIFY(captured.value("valid").toBool());
        auto baseline = captured.value("baseline").toObject().value("Supply").toObject();
        QCOMPARE(baseline.value("value").toDouble(), 3.0);
        QCOMPARE(baseline.value("age_ms").toInt(), 4);
        captured.remove("waterline_sequence");
        captured["waterline_receive_ns"] = QString::number(commandNs);
        const auto result = VerdictEngine::evaluateTestingCriterion(store, formula, captured);
        QCOMPARE(result.value("state").toString(), QStringLiteral("TRUE"));

        auto missing = VerdictEngine::captureTestingBaseline(store, QJsonArray{formula}, 1001000000);
        QVERIFY(!missing.value("valid").toBool());
        QCOMPARE(missing.value("diagnostics").toArray().first().toObject().value("reason").toString(),
                 QStringLiteral("BASELINE_MISSING"));
    }

    void duplicateIdsKeepIndependentStoreSlotsForSameAndDifferentLayouts()
    {
        for (const int secondOffset : {0, 1}) {
            QVector<TelemetryDefinition> definitions;
            QJsonObject metadata;
            QString error;
            QVERIFY2(ProtocolJsonCodec::loadFromObject(
                protocolSet(secondOffset), &definitions, &error, &metadata), qPrintable(error));
            QCOMPARE(definitions.size(), 4);
            QHash<QString, int> valueIndexBySource;
            QHash<QString, int> outputIndexBySource;
            for (int i = 0; i < definitions.size(); ++i) {
                const auto& definition = definitions.at(i);
                QCOMPARE(definition.sourceIds.size(), 1);
                const QString sourceId = definition.sourceIds.first();
                QCOMPARE(definition.packetBindings.size(), 1);
                if (definition.originalId == QStringLiteral("OUT"))
                    outputIndexBySource.insert(sourceId, i);
                else
                    valueIndexBySource.insert(sourceId, i);
            }
            QCOMPARE(valueIndexBySource.size(), 2);
            QCOMPARE(outputIndexBySource.size(), 2);
            QVERIFY(definitions.at(valueIndexBySource.value(QStringLiteral("source-a"))).id
                != definitions.at(valueIndexBySource.value(QStringLiteral("source-b"))).id);
            QVERIFY(definitions.at(outputIndexBySource.value(QStringLiteral("source-a"))).id
                != definitions.at(outputIndexBySource.value(QStringLiteral("source-b"))).id);
            QVERIFY(definitions.at(valueIndexBySource.value(QStringLiteral("source-a")))
                .packetBindings.first().packetId
                != definitions.at(valueIndexBySource.value(QStringLiteral("source-b")))
                    .packetBindings.first().packetId);
            const auto& formulaA = definitions.at(outputIndexBySource.value(QStringLiteral("source-a"))).formula;
            const auto& formulaB = definitions.at(outputIndexBySource.value(QStringLiteral("source-b"))).formula;
            QVERIFY(formulaA.has_value());
            QVERIFY(formulaB.has_value());
            QCOMPARE(formulaA->dependencies, QStringList{
                definitions.at(valueIndexBySource.value(QStringLiteral("source-a"))).id});
            QCOMPARE(formulaB->dependencies, QStringList{
                definitions.at(valueIndexBySource.value(QStringLiteral("source-b"))).id});

            const QJsonArray sources = metadata.value(QStringLiteral("protocolSources")).toArray();
            QCOMPARE(sources.size(), 2);
            for (const QJsonValue& value : sources) {
                const QJsonObject item = value.toObject();
                QVERIFY(item.value(QStringLiteral("telemetryModel")).isObject());
                QVERIFY(item.value(QStringLiteral("originalTelemetryModel")).isObject());
                QCOMPARE(item.value(QStringLiteral("telemetryIds")).toArray().size(), 2);
                QCOMPARE(item.value(QStringLiteral("packetIds")).toArray().size(), 1);
                QCOMPARE(item.value(QStringLiteral("templateIds")).toArray().size(), 1);
            }

            TelemetryStore store;
            QVERIFY2(store.initialize(definitions, &error), qPrintable(error));
            TelemetryBatch inputs;
            for (const auto& item : {qMakePair(QStringLiteral("source-a"), 17.0),
                                     qMakePair(QStringLiteral("source-b"), 99.0)}) {
                TelemetryUpdate update;
                update.telemetryIndex = valueIndexBySource.value(item.first);
                update.rawValue = item.second;
                update.quality = DataQuality::Valid;
                inputs.updates.append(update);
            }
            store.applyBatch(inputs);
            FormulaEngine engine;
            QStringList errors;
            QVERIFY2(engine.configure(definitions, &errors), qPrintable(errors.join('\n')));
            QSet<int> changed{valueIndexBySource.value(QStringLiteral("source-a")),
                              valueIndexBySource.value(QStringLiteral("source-b"))};
            const auto evaluated = engine.evaluateChanged(&store, changed, &errors);
            QCOMPARE(evaluated.size(), 2);
            QCOMPARE(store.runtimeValue(valueIndexBySource.value(QStringLiteral("source-a"))).rawValue,
                     17.0);
            QCOMPARE(store.runtimeValue(valueIndexBySource.value(QStringLiteral("source-b"))).rawValue,
                     99.0);
            QCOMPARE(store.runtimeValue(outputIndexBySource.value(QStringLiteral("source-a")))
                         .engineeringValue, 34.0);
            QCOMPARE(store.runtimeValue(outputIndexBySource.value(QStringLiteral("source-b")))
                         .engineeringValue, 297.0);
        }
    }

    void calculationMatchesSharedCurveVectors()
    {
        QFile file(QFINDTESTDATA("calculation-vectors.json"));
        QVERIFY(file.open(QIODevice::ReadOnly));
        const auto cases = QJsonDocument::fromJson(file.readAll()).array();
        QVERIFY(!cases.isEmpty());
        for (const auto& item : cases) {
            const auto row = item.toObject();
            const auto method = row.value("method").toString();
            QVector<TelemetryDefinition> defs(2);
            defs[0].id = "A"; defs[1].id = "B";
            defs[0].unit = "V"; defs[1].unit = row.value("unitB").toString("V");
            TelemetryStore store;
            QString error;
            QVERIFY2(store.initialize(defs, &error), qPrintable(error));
            for (int index = 0; index < 2; ++index) {
                if (index && row.value("missingB").toBool()) continue;
                const auto input = index ? row : QJsonObject{};
                TelemetryBatch batch;
                batch.timestampNs = 1000000000LL + input.value("delayNs").toInteger();
                batch.observation = {input.value("sourceB").toString("rx"), input.value("epochB").toString("e"),
                                     input.value("clockB").toString("utc"), quint64(input.value("segmentB").toInt(1))};
                TelemetryUpdate update;
                update.telemetryIndex = index;
                update.rawValue = index ? 4 : -3;
                update.quality = DataQuality::Valid;
                batch.updates = {update};
                store.applyBatch(batch);
            }
            QJsonArray ids{"A","B"};
            if (method == "ABS") ids = QJsonArray{"A"};
            if (row.value("unknownB").toBool()) ids = QJsonArray{"A","C"};
            if (row.value("reverse").toBool()) ids = QJsonArray{"B","A"};
            const auto result = evaluateTelemetryCalculation(&store, {{"method",method},{"telemetry_ids",ids}});
            QCOMPARE(result.reason, row.value("error").toString());
            QCOMPARE(result.valid, row.contains("expected"));
            if (result.valid) QCOMPARE(result.value, row.value("expected").toDouble());
        }
    }

    void formulaSkewIsIndependentOfOrderAndEpoch()
    {
        QVector<TelemetryDefinition> defs(4);
        for (int i = 0; i < defs.size(); ++i) defs[i].id = QString(QChar('A' + i));
        defs[3].isDerived = true;
        FormulaDefinition formula;
        formula.type = FormulaType::DerivedExpression;
        formula.expression = "A + B + C";
        formula.maxAgeMs = 100;
        QStringList order{"A","B","C"};
        do {
            formula.dependencies = order;
            defs[3].formula = formula;
            TelemetryStore store;
            QString error;
            QVERIFY(store.initialize(defs, &error));
            FormulaEngine engine;
            QStringList errors;
            QVERIFY(engine.configure(defs, &errors));
            auto feed = [&](int index, int ms, QString epoch, const QString& source = "rx",
                            const QString& clock = "GROUND_RECEIVE_UTC", quint64 segment = 1,
                            DataQuality quality = DataQuality::Valid) {
                TelemetryUpdate update;
                update.telemetryIndex = index;
                update.rawValue = 1;
                update.quality = quality;
                update.timestampNs = 42; // source clock cannot hide receive skew
                TelemetryBatch batch;
                batch.timestampNs = qint64(ms) * 1000000;
                batch.observation = {source, epoch, clock, segment};
                batch.updates = {update};
                store.applyBatch(batch);
                engine.evaluateChanged(&store, {index}, &errors);
            };
            feed(0,10,"e"); feed(1,90,"e"); feed(2,170,"e");
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Stale);
            feed(0,190,"e");
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Valid);
            QCOMPARE(store.runtimeValue(3).receiveTimestampNs, qint64(190000000));
            feed(0,190,"e2");
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
            feed(1,190,"e2"); feed(2,190,"e2");
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Valid);
            feed(2,190,"e2","other-source");
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
            feed(2,190,"e2","rx","SOURCE_CLOCK");
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
            feed(2,190,"e2","rx","GROUND_RECEIVE_UTC",2);
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
            feed(2,190,"e2","rx","GROUND_RECEIVE_UTC",1,DataQuality::ParseError);
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
            feed(2,190,{});
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
            feed(1,190,{}); feed(0,190,{});
            QCOMPARE(store.runtimeValue(3).quality, DataQuality::Invalid);
        } while (std::next_permutation(order.begin(),order.end()));
    }

    void formulaChainAndDiamondPropagateOnlyDownstream()
    {
        QVector<TelemetryDefinition> definitions(5);
        const QStringList ids{QStringLiteral("A"), QStringLiteral("B"), QStringLiteral("C"),
                              QStringLiteral("D"), QStringLiteral("E")};
        for (int i = 0; i < definitions.size(); ++i) {
            definitions[i].id = ids.at(i);
            definitions[i].name = ids.at(i);
            definitions[i].dataType = TelemetryDataType::Float64;
        }
        const auto formula = [](const QString& expression, const QStringList& dependencies) {
            FormulaDefinition result;
            result.type = FormulaType::DerivedExpression;
            result.expression = expression;
            result.dependencies = dependencies;
            return result;
        };
        definitions[1].formula = formula(QStringLiteral("A * 2"), {QStringLiteral("A")});
        definitions[2].formula = formula(QStringLiteral("A * 3"), {QStringLiteral("A")});
        definitions[3].formula = formula(QStringLiteral("B + C"),
                                         {QStringLiteral("B"), QStringLiteral("C")});
        definitions[4].formula = formula(QStringLiteral("D * 4"), {QStringLiteral("D")});
        for (int i = 1; i < definitions.size(); ++i) definitions[i].isDerived = true;

        TelemetryStore store;
        QStringList errors;
        QString error;
        QVERIFY2(store.initialize(definitions, &error), qPrintable(error));
        FormulaEngine engine;
        QVERIFY2(engine.configure(definitions, &errors), qPrintable(errors.join('\n')));
        TelemetryBatch batch;
        TelemetryUpdate update;
        update.telemetryIndex = 0;
        update.rawValue = 5;
        update.quality = DataQuality::Valid;
        update.timestampNs = 1'000'000;
        batch.updates.append(update);
        store.applyBatch(batch);
        const QVector<int> evaluated = engine.evaluateChanged(&store, {0}, &errors);
        QCOMPARE(evaluated.size(), 4);
        QCOMPARE(store.runtimeValue(1).engineeringValue, 10.0);
        QCOMPARE(store.runtimeValue(2).engineeringValue, 15.0);
        QCOMPARE(store.runtimeValue(3).engineeringValue, 25.0);
        QCOMPARE(store.runtimeValue(4).engineeringValue, 100.0);
        QCOMPARE(engine.evaluationCount(), quint64(4));
    }

    void fiveThousandSparseFormulasVisitOnlyTheChangedDependency()
    {
        constexpr int formulaCount = 5000;
        QVector<TelemetryDefinition> definitions;
        definitions.reserve(formulaCount * 2);
        for (int i = 0; i < formulaCount; ++i) {
            TelemetryDefinition input;
            input.id = QStringLiteral("INPUT_%1").arg(i);
            input.name = input.id;
            input.dataType = TelemetryDataType::Float64;
            definitions.append(input);
        }
        for (int i = 0; i < formulaCount; ++i) {
            TelemetryDefinition output;
            output.id = QStringLiteral("OUTPUT_%1").arg(i);
            output.name = output.id;
            output.dataType = TelemetryDataType::Float64;
            output.isDerived = true;
            FormulaDefinition formula;
            formula.type = FormulaType::DerivedExpression;
            formula.expression = QStringLiteral("INPUT_%1 * 2").arg(i);
            formula.dependencies = {QStringLiteral("INPUT_%1").arg(i)};
            output.formula = formula;
            definitions.append(output);
        }

        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize(definitions, &error), qPrintable(error));
        FormulaEngine engine;
        QStringList errors;
        QVERIFY2(engine.configure(definitions, &errors), qPrintable(errors.join('\n')));

        constexpr int updateCount = 10000;
        QElapsedTimer timer;
        timer.start();
        for (int iteration = 0; iteration < updateCount; ++iteration) {
            TelemetryBatch batch;
            TelemetryUpdate update;
            update.telemetryIndex = 0;
            update.rawValue = iteration;
            update.quality = DataQuality::Valid;
            update.timestampNs = qint64(iteration + 1) * 1'000'000;
            batch.updates.append(update);
            store.applyBatch(batch);
            engine.evaluateChanged(&store, {0}, &errors);
        }
        const qint64 candidateMs = timer.elapsed();
        const quint64 baselineFormulaChecks = quint64(formulaCount) * updateCount;
        QCOMPARE(engine.evaluationCount(), quint64(updateCount));
        QCOMPARE(engine.dependencyVisitCount(), quint64(updateCount));
        QCOMPARE(store.runtimeValue(formulaCount).engineeringValue, (updateCount - 1) * 2.0);
        qInfo().noquote() << "Formula sparse benchmark:"
                          << "formulas=" << formulaCount
                          << "updates=" << updateCount
                          << "baselineFormulaChecks=" << baselineFormulaChecks
                          << "candidateDependencyVisits=" << engine.dependencyVisitCount()
                          << "candidateEvaluations=" << engine.evaluationCount()
                          << "candidateElapsedMs=" << candidateMs;
    }

    void replayStabilityWithControlledClock()
    {
        using Window = vtsuite::TestingWindow;
        Window::Clock::time_point t{};
        Window window([&] { return t; });
        TelemetryDefinition a;
        a.id = QStringLiteral("A");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({a}, &error), qPrintable(error));
        window.bind(store, 1, 1, 0, {QJsonObject{{"kind", "STRUCTURED"}, {"telemetry_ref", "A"},
                                               {"op", "equal"}, {"value", 1}}}, {{"max_age_ms", 150}}, false, {});
        quint64 seq = 0;
        qint64 utc = 1000000000;
        auto feed = [&](int value) {
            TelemetryUpdate u;
            u.telemetryIndex = 0; u.rawValue = value; u.quality = DataQuality::Valid;
            TelemetryBatch batch;
            batch.timestampNs = utc;
            batch.updates = {u};
            window.beforeBatch(store, 1, 1, seq, utc);
            store.applyBatch(batch);
            window.afterBatch(store, {0}, ++seq, utc);
        };
        feed(1);
        t += std::chrono::milliseconds(2999);
        QCOMPARE(window.read(store,utc).value("continuousNs").toString(), QString("2999000000"));
        feed(0);
        feed(1);
        t += std::chrono::milliseconds(1);
        const auto result = window.read(store, utc);
        QVERIFY(result.contains("interruption"));
        QCOMPARE(result.value("continuousNs").toString(), QString("1000000"));
        t += std::chrono::milliseconds(2999);
        QCOMPARE(window.read(store,utc).value("continuousNs").toString(), QString("3000000000"));
        QVERIFY(!window.read(store,utc).contains("interruption"));
        // Age equal to the limit is valid. At 151 ms the old sample is
        // stale, even if the next frame is also true and replaces it.
        utc += 150000000;
        t += std::chrono::milliseconds(150);
        QCOMPARE(window.read(store, utc).value("state").toString(), QString("TRUE"));
        utc += 1000000;
        t += std::chrono::milliseconds(1);
        feed(1);
        const auto refreshed = window.read(store, utc);
        QCOMPARE(refreshed.value("state").toString(), QString("TRUE"));
        QCOMPARE(refreshed.value("continuousNs").toString(), QString("0"));
        QCOMPARE(refreshed.value("interruption").toObject().value("state").toString(), QString("INDETERMINATE"));
        window.afterBatch(store, {0}, seq + 2, utc);
        QVERIFY(!window.intact(1, 1, seq));
    }

    void monotonicReceiveBoundaryWithinOneUtcMillisecond()
    {
        TelemetryDefinition a;
        a.id = QStringLiteral("TME.A");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({a}, &error), qPrintable(error));
        TelemetryUpdate u;
        u.telemetryIndex = 0; u.rawValue = 5; u.quality = DataQuality::Valid;
        TelemetryBatch batch;
        batch.timestampNs = 1000000000;
        batch.updates = {u};
        const QJsonObject gate{{"waterline_receive_ns", "1000000000"},
                               {"waterline_monotonic_ns", "2000"}, {"now_ns", "1000000000"}};
        for (const auto rx : {0, 1999, 2000, 2001}) {
            batch.receiveMonotonicNs = rx;
            store.applyBatch(batch);
            const auto result = VerdictEngine::evaluateTestingCriterion(store,
                {{"kind","FORMULA"}, {"expression","TME.A.value == 5"}}, gate);
            QCOMPARE(result.value("state") == "TRUE", rx > 2000);
        }
    }

    void sequenceCannotAdmitPreSendTelemetry()
    {
        TelemetryDefinition a;
        a.id = QStringLiteral("TME.A");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({a}, &error), qPrintable(error));
        TelemetryUpdate u;
        u.telemetryIndex = 0; u.rawValue = 5; u.quality = DataQuality::Valid;
        TelemetryBatch batch;
        batch.timestampNs = 1000000000;
        batch.updates = {u};
        store.applyBatch(batch);
        const QJsonObject gate{{"waterline_sequence", QString::number(store.totalValueUpdates())},
                               {"waterline_receive_ns", "1002000000"}, {"now_ns", "1003000000"}};
        auto result = [&] {
            return VerdictEngine::evaluateTestingCriterion(store,
                {{"kind", "FORMULA"}, {"expression", "TME.A.value == 5"}}, gate);
        };
        batch.timestampNs = 1001000000; // higher sequence, still before write
        store.applyBatch(batch);
        QVERIFY(result().value("state").toString() != "TRUE");
        QVERIFY(QJsonDocument(result()).toJson().contains("BEFORE_WATERLINE"));
        batch.timestampNs = 1003000000;
        store.applyBatch(batch);
        QCOMPARE(result().value("state").toString(), QStringLiteral("TRUE"));
    }

    void testingFormulaSupportsChineseOperatorsBooleansAndSameMsSequenceWaterline()
    {
        TelemetryDefinition a, b;
        a.id = QStringLiteral("TME.A");
        b.id = QStringLiteral("TMB.B");
        TelemetryStore store;
        QString error;
        QVERIFY2(store.initialize({a, b}, &error), qPrintable(error));

        TelemetryBatch batch;
        batch.batchSequence = 10;
        batch.timestampNs = 2000000000;
        TelemetryUpdate u1, u2;
        u1.telemetryIndex = 0; u1.rawValue = 5; u1.quality = DataQuality::Valid;
        u2.telemetryIndex = 1; u2.rawValue = 12; u2.quality = DataQuality::Valid;
        batch.updates = {u1, u2};
        store.applyBatch(batch);

        const auto eval = [&](const QString& expr, const QJsonObject& ctx = {}) {
            return VerdictEngine::evaluateTestingCriterion(store,
                QJsonObject{{"kind", "FORMULA"}, {"expression", expr}, {"partial_logic", true}}, ctx);
        };
        QCOMPARE(eval(QStringLiteral("TME.A.value == 5 与 TMB.B.value > 10")).value("state").toString(),
                 QStringLiteral("TRUE"));
        QCOMPARE(eval(QStringLiteral("TME.A.value == 99 或 TMB.B.value == 12")).value("state").toString(),
                 QStringLiteral("TRUE"));
        QCOMPARE(eval(QStringLiteral("非(TME.A.value == 99) 与 true")).value("state").toString(),
                 QStringLiteral("TRUE"));
        QCOMPARE(eval(QStringLiteral("TME.A.value == 5 与 false")).value("state").toString(),
                 QStringLiteral("FALSE"));

        // High-speed loopback: sequence strictly increased, receive timestamp in same ms.
        const quint64 beforeWaterline = store.totalValueUpdates();
        TelemetryBatch nextBatch;
        nextBatch.batchSequence = 11;
        nextBatch.timestampNs = batch.timestampNs;
        nextBatch.updates = {u1};
        store.applyBatch(nextBatch);

        const auto accepted = eval(QStringLiteral("TME.A.value == 5"), QJsonObject{
            {"waterline_sequence", QString::number(beforeWaterline)},
            {"waterline_receive_ns", QString::number(batch.timestampNs)},
            {"now_ns", QString::number(batch.timestampNs)}
        });
        QCOMPARE(accepted.value("state").toString(), QStringLiteral("TRUE"));

        // Judge-mode timestamp waterline allows same-ns samples (< rather than <=).
        const auto judgeAccepted = eval(QStringLiteral("TME.A.value == 5"), QJsonObject{
            {"waterline_receive_ns", QString::number(batch.timestampNs)},
            {"now_ns", QString::number(batch.timestampNs)}
        });
        QCOMPARE(judgeAccepted.value("state").toString(), QStringLiteral("TRUE"));
    }
};

QTEST_GUILESS_MAIN(TelemetryIdentityFormulaTest)
#include "test_tm_identity_formula.moc"
