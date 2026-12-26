#include "protocol/Float32Padding.h"
#include "protocol/PhysicalBitLayout.h"
#include "protocol/LegacyFrameDecoder.h"
#include "protocol/ProtocolImportDraft.h"
#include "protocol/ProtocolJsonCodec.h"
#include "protocol/XmlProtocolCodec.h"

#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QTemporaryDir>
#include <QtTest>

#include <bit>

class TelemetryFloat32PaddingTest final : public QObject
{
    Q_OBJECT

    static TelemetryDefinition floatField(int width, int byteLength,
                                          Endianness endianness = Endianness::BigEndian,
                                          int streamBit = 7)
    {
        TelemetryDefinition field;
        field.id = QStringLiteral("F");
        field.name = QStringLiteral("Float");
        field.dataType = TelemetryDataType::Float32;
        field.streamPosition = 0;
        field.streamBit = streamBit;
        field.declaredLength = byteLength;
        field.elementLength = byteLength;
        field.bitWidth = width;
        field.endianness = endianness;
        field.rawFloatPaddingMode = Float32Padding::modeForLayout(
            byteLength, width, streamBit);
        return field;
    }

    static QByteArray packetFor(quint32 selectedBits, int width, int byteLength,
                                Endianness endianness)
    {
        const quint64 word = quint64(selectedBits) << (byteLength * 8 - width);
        QByteArray packet(byteLength, '\0');
        for (int i = 0; i < byteLength; ++i) {
            const int shift = endianness == Endianness::BigEndian
                ? (byteLength - 1 - i) * 8 : i * 8;
            packet[i] = static_cast<char>((word >> shift) & 0xffU);
        }
        return packet;
    }

    static QJsonObject jsonField(const QString& id, int width, int byteLength,
                                 int streamBit = 7, const QString& type = QStringLiteral("Float32"))
    {
        QJsonObject field{
            {QStringLiteral("id"), id},
            {QStringLiteral("name"), id},
            {QStringLiteral("dataType"), type},
            {QStringLiteral("streamPosition"), 0},
            {QStringLiteral("streamBit"), streamBit},
            {QStringLiteral("declaredLength"), byteLength},
            {QStringLiteral("elementCount"), 1},
            {QStringLiteral("elementLength"), byteLength},
            {QStringLiteral("bitWidth"), width}
        };
        const QString mode = Float32Padding::modeForLayout(byteLength, width, streamBit);
        if (!mode.isEmpty()) field.insert(QStringLiteral("rawFloatPaddingMode"), mode);
        return field;
    }

    static QJsonObject protocol(const QJsonArray& telemetry)
    {
        return {{QStringLiteral("schemaVersion"), QStringLiteral("2.0")},
                {QStringLiteral("protocolId"), QStringLiteral("float-padding-test")},
                {QStringLiteral("protocolName"), QStringLiteral("Float32 补零测试")},
                {QStringLiteral("telemetry"), telemetry}};
    }

private slots:
    void physicalBitLayoutRespectsShortFloatException()
    {
        using ProtocolLayout::hasPhysicalBitLayout;
        QJsonObject field{{"positions", QJsonArray{QJsonObject{{"byte", 1}, {"bit", -1}}}}};
        QVERIFY(!hasPhysicalBitLayout(field));
        field["positions"] = QJsonArray{QJsonObject{{"byte", 1}, {"bit", 0}}};
        QVERIFY(hasPhysicalBitLayout(field));
        QVERIFY(hasPhysicalBitLayout({{"isDerivedBitField", true}}));
        QVERIFY(hasPhysicalBitLayout({{"bitWidth", 3}}));
        field["bitWidth"] = 16;
        for (auto mode : {Float32Padding::Mode16, Float32Padding::ModeLow16,
                          Float32Padding::Mode24, Float32Padding::ModeLow24, Float32Padding::ModeBits}) {
            field["rawFloatPaddingMode"] = QString::fromLatin1(mode);
            QVERIFY(!hasPhysicalBitLayout(field));
        }
    }

    void shortFloatWidthsAreRightAlignedAndReinterpretedForBothByteOrders()
    {
        const QVector<QPair<int, quint32>> cases{
            {3, 0x5U}, {7, 0x55U}, {16, 0x64U}, {24, 0x64U},
            {31, 0x3f800000U}, {32, 0x3f800000U}};
        for (const auto& [width, rawBits] : cases) {
            const int bytes = (width + 7) / 8;
            for (const Endianness endianness : {Endianness::BigEndian,
                                                Endianness::LittleEndian}) {
                auto field = floatField(width, bytes, endianness);
                if (width == 3) field.bitFieldSigned = true;
                LegacyFrameDecoder decoder;
                QString error;
                QVERIFY2(decoder.configure({field}, &error), qPrintable(error));
                TelemetryBatch batch;
                QVERIFY2(decoder.decodePacket(packetFor(rawBits, width, bytes, endianness),
                                              123, &batch, &error), qPrintable(error));
                QCOMPARE(batch.updates.size(), 1);
                const double expected = static_cast<double>(std::bit_cast<float>(rawBits));
                QCOMPARE(batch.updates.first().rawValue, expected);
                QCOMPARE(batch.updates.first().logicalRawHex,
                         QString::number(rawBits, 16).toUpper());
            }
        }
    }

    void highBytesRestoreLowZerosForLiveAndHistory()
    {
        for (int bytes : {2, 3}) {
            const auto prefix = bytes == 2 ? quint32{0xbc29} : quint32{0x3fc123};
            const auto bits = bytes == 2 ? quint32{0xbc290000} : quint32{0x3fc12300};
            const auto mode = bytes == 2 ? QStringLiteral("zero_extend_low_16")
                                         : QStringLiteral("zero_extend_low_8");
            for (auto order : {Endianness::BigEndian, Endianness::LittleEndian}) {
                const auto packet = packetFor(prefix, bytes * 8, bytes, order);
                for (int width : {0, bytes * 8}) {
                    auto field = floatField(width, bytes, order);
                    field.rawFloatPaddingMode = Float32Padding::lowModeForLayout(bytes, width, 7);
                    QCOMPARE(field.rawFloatPaddingMode, mode);
                    QString error;
                    QVector<TelemetryDefinition> reopened;
                    const auto json = ProtocolJsonCodec::toJsonObject({field}, {}, &error);
                    QVERIFY2(ProtocolJsonCodec::loadFromObject(json, &reopened, &error), qPrintable(error));
                    QCOMPARE(reopened.first().rawFloatPaddingMode, mode);
                    LegacyFrameDecoder decoder;
                    QVERIFY2(decoder.configure(reopened, &error), qPrintable(error));
                    for (bool history : {false, true}) {
                        TelemetryBatch batch;
                        if (history) {
                            decoder.prepareHistoryQueryExecution();
                            LegacyFrameDecoder::HistoryPreparedPacket prepared;
                            QVERIFY2(decoder.prepareHistoryPacket(packet, 123, &prepared, &error), qPrintable(error));
                            QVERIFY2(decoder.decodeHistoryPrepared(prepared, {0}, &batch, &error), qPrintable(error));
                        } else {
                            QVERIFY2(decoder.decodePacket(packet, 123, &batch, &error), qPrintable(error));
                        }
                        QCOMPARE(batch.updates.size(), 1);
                        const auto& update = batch.updates.first();
                        QCOMPARE(update.rawValue, double(std::bit_cast<float>(bits)));
                        QCOMPARE(update.logicalRawHex, QString::number(bits, 16).toUpper());
                        QCOMPARE(update.logicalRawBitWidth, 32);
                        QCOMPARE(update.sourceRawBytes, packet);
                    }
                }
            }
        }
    }

    void lowPaddingRequiresExactlyTwoOrThreeCompleteBytes()
    {
        const auto mode = QStringLiteral("zero_extend_low_16");
        for (auto field : {jsonField("L", 15, 2), jsonField("L", 16, 2, 6),
                           jsonField("L", 24, 3), jsonField("L", 32, 4),
                           jsonField("L", 16, 2, 7, "UInt16")}) {
            field.insert("rawFloatPaddingMode", mode);
            QVector<TelemetryDefinition> parsed;
            QString error;
            QVERIFY(!ProtocolJsonCodec::loadFromObject(protocol({field}), &parsed, &error));
        }
        auto field = floatField(16, 2);
        field.rawFloatPaddingMode = mode;
        field.positions = {{0, -1}, {0, -1}};
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY(!decoder.configure({field}, &error));
        field.positions = {{0, -1}, {1, -1}};
        QVERIFY2(decoder.configure({field}, &error), qPrintable(error));
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(QByteArray::fromHex("BC290102"), 1, &batch, &error), qPrintable(error));
        QCOMPARE(batch.updates.first().rawValue, -0.01031494140625);
        QCOMPARE(batch.updates.first().sourceRawBytes, QByteArray::fromHex("BC29"));
    }

    void byteAlignedLegacyModesAndThreeBitIntegerRemainDistinct()
    {
        const auto old16 = floatField(16, 2);
        QCOMPARE(old16.rawFloatPaddingMode, QString::fromLatin1(Float32Padding::Mode16));
        for (const Endianness endianness : {Endianness::BigEndian,
                                            Endianness::LittleEndian}) {
            auto field = floatField(16, 2, endianness);
            LegacyFrameDecoder decoder;
            QString error;
            QVERIFY2(decoder.configure({field}, &error), qPrintable(error));
            const QByteArray bytes = endianness == Endianness::BigEndian
                ? QByteArray::fromHex("0064") : QByteArray::fromHex("6400");
            TelemetryBatch batch;
            QVERIFY2(decoder.decodePacket(bytes, 1, &batch, &error), qPrintable(error));
            QCOMPARE(batch.updates.first().logicalRawHex, QStringLiteral("64"));
            QCOMPARE(batch.updates.first().rawValue,
                     static_cast<double>(std::bit_cast<float>(quint32{0x64})));
        }

        TelemetryDefinition integer;
        integer.id = QStringLiteral("I3");
        integer.name = QStringLiteral("Integer");
        integer.dataType = TelemetryDataType::UInt8;
        integer.streamPosition = 0;
        integer.declaredLength = 1;
        integer.bitWidth = 3;
        integer.streamBit = 7;
        LegacyFrameDecoder integerDecoder;
        QString error;
        QVERIFY2(integerDecoder.configure({integer}, &error), qPrintable(error));
        TelemetryBatch integerBatch;
        QVERIFY2(integerDecoder.decodePacket(QByteArray::fromHex("A0"), 1,
                                             &integerBatch, &error), qPrintable(error));
        QCOMPARE(integerBatch.updates.first().rawInteger, QStringLiteral("5"));
        QCOMPARE(integerBatch.updates.first().rawValue, 5.0);
    }

    void crossingBitRangeAndExplicitSparsePositionsUsePhysicalBytes()
    {
        auto crossing = floatField(3, 2, Endianness::BigEndian, 0);
        LegacyFrameDecoder crossingDecoder;
        QString error;
        QVERIFY2(crossingDecoder.configure({crossing}, &error), qPrintable(error));
        TelemetryBatch crossingBatch;
        QVERIFY2(crossingDecoder.decodePacket(QByteArray::fromHex("01C0"), 1,
                                              &crossingBatch, &error), qPrintable(error));
        QCOMPARE(crossingBatch.updates.first().logicalRawHex, QStringLiteral("7"));

        auto sparse = floatField(3, 4, Endianness::BigEndian, 2);
        sparse.positions = {{0, 2}, {2, 6}, {3, 4}};
        LegacyFrameDecoder sparseDecoder;
        QVERIFY2(sparseDecoder.configure({sparse}, &error), qPrintable(error));
        TelemetryBatch sparseBatch;
        QVERIFY2(sparseDecoder.decodePacket(QByteArray::fromHex("04000010"), 1,
                                            &sparseBatch, &error), qPrintable(error));
        QCOMPARE(sparseBatch.updates.first().logicalRawHex, QStringLiteral("5"));
        TelemetryBatch truncatedSparseBatch;
        QVERIFY2(sparseDecoder.decodePacket(QByteArray::fromHex("040000"), 2,
                                            &truncatedSparseBatch, &error), qPrintable(error));
        QCOMPARE(truncatedSparseBatch.updates.size(), 1);
        QCOMPARE(truncatedSparseBatch.updates.first().quality, DataQuality::ParseError);
    }

    void jsonDraftAndXmlRoundTripsRetainShortFloatMode()
    {
        QVector<TelemetryDefinition> definitions;
        QString error;
        QJsonObject metadata;
        QVERIFY2(ProtocolJsonCodec::loadFromObject(
            protocol({jsonField(QStringLiteral("F3"), 3, 1)}),
            &definitions, &error, &metadata), qPrintable(error));
        QCOMPARE(definitions.size(), 1);
        QCOMPARE(definitions.first().rawFloatPaddingMode,
                 QString::fromLatin1(Float32Padding::ModeBits));
        const QJsonObject json = ProtocolJsonCodec::toJsonObject(definitions, metadata, &error);
        QVERIFY2(!json.isEmpty(), qPrintable(error));
        QVector<TelemetryDefinition> reopened;
        QVERIFY2(ProtocolJsonCodec::loadFromObject(json, &reopened, &error), qPrintable(error));
        QCOMPARE(reopened.first().rawFloatPaddingMode,
                 QString::fromLatin1(Float32Padding::ModeBits));

        QJsonObject imported = jsonField(QStringLiteral("F3"), 3, 1);
        imported.remove(QStringLiteral("rawFloatPaddingMode"));
        imported.insert(QStringLiteral("sourceTableIndex"), 0);
        imported.insert(QStringLiteral("sourceRowIndex"), 0);
        const QJsonObject draftObject{
            {QStringLiteral("schema_version"), QStringLiteral("1.0")},
            {QStringLiteral("draft_id"), QStringLiteral("draft-float")},
            {QStringLiteral("source_document"), QStringLiteral("synthetic.xlsx")},
            {QStringLiteral("protocol"), protocol({imported})},
            {QStringLiteral("issues"), QJsonArray{QJsonObject{
                {QStringLiteral("severity"), QStringLiteral("error")},
                {QStringLiteral("code"), QStringLiteral("DATA_TYPE_BIT_WIDTH_MISMATCH")},
                {QStringLiteral("table_index"), 0},
                {QStringLiteral("row_index"), 0}}}},
            {QStringLiteral("statistics"), QJsonObject{{QStringLiteral("error_count"), 1}}}
        };
        ProtocolImportDraft draft;
        QVERIFY2(draft.loadFromJson(draftObject, &error), qPrintable(error));
        QVERIFY(!draft.hasErrors());
        QCOMPARE(draft.protocol().value(QStringLiteral("telemetry")).toArray()
                     .first().toObject().value(QStringLiteral("rawFloatPaddingMode")).toString(),
                 QString::fromLatin1(Float32Padding::ModeBits));
        QVERIFY2(draft.updateTelemetryDefinition(0, 0,
            {{QStringLiteral("bitWidth"), 7}}, &error, QStringLiteral("F3")), qPrintable(error));
        QCOMPARE(draft.protocol().value(QStringLiteral("telemetry")).toArray()
                     .first().toObject().value(QStringLiteral("rawFloatPaddingMode")).toString(),
                 QString::fromLatin1(Float32Padding::ModeBits));
        QVERIFY2(draft.updateTelemetryDefinition(0, 0,
            {{QStringLiteral("dataType"), QStringLiteral("UInt8")}}, &error,
            QStringLiteral("F3")), qPrintable(error));
        QVERIFY(!draft.protocol().value(QStringLiteral("telemetry")).toArray()
                     .first().toObject().contains(QStringLiteral("rawFloatPaddingMode")));

        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString xmlPath = directory.filePath(QStringLiteral("float.xml"));
        QVERIFY2(XmlProtocolCodec::saveToFile(xmlPath, definitions, QStringLiteral("p"),
            QStringLiteral("Float protocol"), &error, metadata), qPrintable(error));
        QFile xml(xmlPath);
        QVERIFY(xml.open(QIODevice::ReadOnly));
        QVERIFY(xml.readAll().contains("rawFloatPaddingMode=\"zero_extend_high_bits\""));
        QVector<TelemetryDefinition> xmlDefinitions;
        QVERIFY2(XmlProtocolCodec::loadFromFile(xmlPath, &xmlDefinitions, &error),
                 qPrintable(error));
        QCOMPARE(xmlDefinitions.first().rawFloatPaddingMode,
                 QString::fromLatin1(Float32Padding::ModeBits));
    }

    void genericXmlImportInfersShortModeForSparseFourByteSpan()
    {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        const QString xmlPath = directory.filePath(QStringLiteral("sparse.xml"));
        QFile file(xmlPath);
        QVERIFY(file.open(QIODevice::WriteOnly));
        const QByteArray xml = R"xml(<?xml version="1.0" encoding="UTF-8"?>
<TelemetryProtocol schemaVersion="1.0" protocolId="sparse-float" protocolName="Sparse Float">
  <TelemetryDefinitions>
    <Telemetry id="F3" name="Three selected bits" dataType="Float32" semanticType="Numeric" unit="">
      <Description>synthetic</Description>
      <SourceField streamPosition="0" declaredLength="4" streamBit="2" bitWidth="3" bitFieldSigned="true" bitNumbering="LSB0" endianness="BigEndian">
        <Position byteOffset="0" bit="2"/>
        <Position byteOffset="2" bit="6"/>
        <Position byteOffset="3" bit="4"/>
      </SourceField>
      <Conversion scale="1" bias="0"/>
    </Telemetry>
  </TelemetryDefinitions>
</TelemetryProtocol>)xml";
        QCOMPARE(file.write(xml), qint64(xml.size()));
        file.close();

        QVector<TelemetryDefinition> definitions;
        QString error;
        QVERIFY2(XmlProtocolCodec::loadFromFile(xmlPath, &definitions, &error), qPrintable(error));
        QCOMPARE(definitions.size(), 1);
        QCOMPARE(definitions.first().rawFloatPaddingMode,
                 QString::fromLatin1(Float32Padding::ModeBits));
        QCOMPARE(definitions.first().positions.size(), 3);

        LegacyFrameDecoder decoder;
        QVERIFY2(decoder.configure(definitions, &error), qPrintable(error));
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(QByteArray::fromHex("04000010"), 1, &batch, &error),
                 qPrintable(error));
        QCOMPARE(batch.updates.first().logicalRawHex, QStringLiteral("5"));
        TelemetryBatch truncatedBatch;
        QVERIFY2(decoder.decodePacket(QByteArray::fromHex("040000"), 2,
                                      &truncatedBatch, &error), qPrintable(error));
        QCOMPARE(truncatedBatch.updates.size(), 1);
        QCOMPARE(truncatedBatch.updates.first().quality, DataQuality::ParseError);
    }
};

QTEST_GUILESS_MAIN(TelemetryFloat32PaddingTest)
#include "test_tm_float32_padding.moc"
