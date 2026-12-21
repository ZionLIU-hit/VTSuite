#include "protocol/LegacyFrameDecoder.h"
#include "CanonicalTelemetryFixture.h"

#include <QtTest>

#include <algorithm>

namespace {
QJsonObject equals(const QString& id, int value)
{
    return {{QStringLiteral("kind"), QStringLiteral("criterion")},
        {QStringLiteral("telemetryId"), id}, {QStringLiteral("operator"), QStringLiteral("=")},
        {QStringLiteral("value"), QString::number(value)}};
}
QJsonObject both(const QJsonObject& left, const QJsonObject& right)
{
    return {{QStringLiteral("kind"), QStringLiteral("all")},
        {QStringLiteral("children"), QJsonArray{left, right}}};
}
struct Field {
    QString id;
    QString name;
    int position;
    QJsonObject condition;
};
struct Packet {
    QString name;
    QVector<Field> fields;
    QJsonObject condition;
};
struct Fixture {
    QVector<TelemetryDefinition> definitions;
    QVector<int> indices;
    QJsonObject model;

    int index(const QString& id) const
    {
        for (int i = 0; i < definitions.size(); ++i)
            if (definitions.at(i).id == id) return i;
        return -1;
    }
};

Fixture fixture(const QVector<int>& order = {1, 2, 3}, bool conflictingClock = false,
                bool clockWitness = true)
{
    // Synthetic declarations and local byte arrays. They exercise the routing
    // contract and do not claim live UDP, device or TW2 frame verification.
    QVector<Packet> packets{
        {QStringLiteral("Fallback"), {
            {QStringLiteral("T"), QStringLiteral("mode"), 0, {}},
            {QStringLiteral("S"), QStringLiteral("submode"), 1, {}},
            {QStringLiteral("CLOCK"), QStringLiteral("clock"), 2, {}},
            {QStringLiteral("GATE"), QStringLiteral("gate"), 6, {}},
            {QStringLiteral("EXCLUSIVE"), QStringLiteral("exclusive"), 7, {}},
            {QStringLiteral("GATED"), QStringLiteral("gated-value"), 9, equals(QStringLiteral("GATE"), 1)}}, {}},
        {QStringLiteral("Witness"), {
            {QStringLiteral("GATED_W"), QStringLiteral("gated-value"), 9, {}}}, {}},
        {QStringLiteral("P1"), {
            {QStringLiteral("T1"), QStringLiteral("mode"), 0, {}},
            {QStringLiteral("VALUE1"), QStringLiteral("value-one"), 4, {}}}, equals(QStringLiteral("T1"), 34)},
        {QStringLiteral("P2"), {
            {QStringLiteral("S2"), QStringLiteral("submode"), 1, {}},
            {QStringLiteral("VALUE2"), QStringLiteral("value-two"), 5, {}}}, equals(QStringLiteral("S2"), 10)},
        {QStringLiteral("P3"), {
            {QStringLiteral("T3"), QStringLiteral("mode"), 0, {}},
            {QStringLiteral("S3"), QStringLiteral("submode"), 1, {}},
            {QStringLiteral("VALUE3"), QStringLiteral("value-three"), 3, {}}},
            both(equals(QStringLiteral("T3"), 34), equals(QStringLiteral("S3"), 10))}};
    if (clockWitness)
        packets[1].fields.append({QStringLiteral("CLOCK_W"), QStringLiteral("clock"), 2, {}});
    if (conflictingClock)
        packets[4].fields.append({QStringLiteral("OTHER_AT_CLOCK"), QStringLiteral("different-semantic"), 2, {}});
    QVector<Packet> arranged{packets.at(0), packets.at(1)};
    for (int candidate : order) arranged.append(packets.at(candidate + 1));
    Fixture result;
    QJsonArray packetModels;
    for (int p = 0; p < arranged.size(); ++p) {
        const Packet& packet = arranged.at(p);
        int length = 0;
        for (const Field& field : packet.fields) length = qMax(length, field.position + 1);
        for (const Field& field : packet.fields) {
            TelemetryDefinition definition;
            definition.id = field.id;
            definition.name = field.name;
            definition.sourceSymbol = field.id;
            definition.sourceDocument = QStringLiteral("synthetic-route-safety.xml");
            definition.subsystem = packet.name;
            definition.dataType = TelemetryDataType::UInt8;
            definition.streamPosition = field.position;
            definition.declaredLength = 1;
            definition.decodeCondition = field.condition;
            const auto route = CanonicalTelemetryFixture::packetRoute(
                QStringLiteral("route-safety-%1-%2").arg(p).arg(packet.name), packet.name,
                QStringLiteral("0742"), TelemetryPacketRouteKind::SatellitePacket,
                TelemetryPacketSelectorKind::SatellitePacketIndex, p, length + 6, 6,
                packet.condition);
            CanonicalTelemetryFixture::bind(&definition, route);
            result.indices.append(result.definitions.size());
            result.definitions.append(std::move(definition));
        }
        QJsonObject model{{QStringLiteral("id"), result.definitions.last()
                .packetBindings.first().packetId},
            {QStringLiteral("name"), packet.name},
            {QStringLiteral("templateId"), QStringLiteral("envelope")},
            {QStringLiteral("match"), QJsonArray{QJsonObject{
                {QStringLiteral("fieldId"), QStringLiteral("identifier")},
                {QStringLiteral("value"), 0x0742}}}}};
        model.insert(QStringLiteral("route"),
                     CanonicalTelemetryFixture::routeObject(*result.definitions.last()
                         .packetBindings.first().resolvedPacket,false));
        if (!packet.condition.isEmpty()) model.insert(QStringLiteral("condition"), packet.condition);
        packetModels.append(model);
    }
    result.model = {{QStringLiteral("templates"), QJsonArray{QJsonObject{
        {QStringLiteral("id"), QStringLiteral("envelope")},
        {QStringLiteral("fields"), QJsonArray{QJsonObject{
            {QStringLiteral("id"), QStringLiteral("identifier")},
            {QStringLiteral("startBit"), 0}, {QStringLiteral("width"), 16}}}},
        {QStringLiteral("payload"), QJsonObject{{QStringLiteral("offsetBit"), 48}}}}}},
        {QStringLiteral("packets"), packetModels}};
    return result;
}

QJsonObject modelFor(const Fixture& f, bool canonical)
{
    QJsonObject result = f.model;
    if (!canonical) result.remove(QStringLiteral("templates"));
    return result;
}
QByteArray frame(int payloadLength = 10, int gate = 0, int mode = 34, int submode = 10)
{
    QByteArray result(6 + payloadLength, '\0');
    result[0] = 0x07;
    result[1] = 0x42;
    if (payloadLength > 0) result[6] = static_cast<char>(mode);
    if (payloadLength > 1) result[7] = static_cast<char>(submode);
    if (payloadLength > 2) result[8] = 88;
    if (payloadLength > 3) result[9] = 90;
    if (payloadLength > 4) result[10] = 31;
    if (payloadLength > 5) result[11] = 32;
    if (payloadLength > 6) result[12] = static_cast<char>(gate);
    if (payloadLength > 7) result[13] = 77;
    if (payloadLength > 9) result[15] = 99;
    return result;
}
const TelemetryUpdate* updateFor(const TelemetryBatch& batch, int index)
{
    for (const TelemetryUpdate& update : batch.updates)
        if (update.telemetryIndex == index) return &update;
    return nullptr;
}
QJsonObject selectedPlan(const LegacyFrameDecoder& decoder, const QString& name, bool canonical)
{
    for (const QJsonValue& value : decoder.routeConfiguration()) {
        const QJsonObject plan = value.toObject();
        if (canonical && plan.value(QStringLiteral("kind")) == QStringLiteral("template")
            && plan.value(QStringLiteral("name")) == name) return plan;
        if (!canonical
            && plan.value(QStringLiteral("telemetry")).toArray().contains(QStringLiteral("VALUE3"))) return plan;
    }
    return {};
}
}

class RouteSafetyTest final : public QObject
{
    Q_OBJECT
private slots:
    void byteValuesPreserveRawEvidence_data() { bothPaths_data(); }
    void byteValuesPreserveRawEvidence()
    {
        QFETCH(bool, canonical);
        const Fixture f = fixture();
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        for (int value = 0; value < 256; ++value) {
            QByteArray packet = frame();
            packet[9] = char(value);
            TelemetryBatch batch;
            QVERIFY2(decoder.decodePacket(packet, value + 1, &batch, &error, canonical), qPrintable(error));
            const auto* update = updateFor(batch, f.index(QStringLiteral("VALUE3")));
            QVERIFY(update);
            QCOMPARE(update->rawValue, double(value));
            QCOMPARE(update->rawInteger, QString::number(value));
            QCOMPARE(update->logicalRawHex, QString::number(value, 16).toUpper());
            QCOMPARE(update->rawBytes, QByteArray(1, char(value)));
            QCOMPARE(update->sourceRawBytes, update->rawBytes);
            QCOMPARE(batch.conditionApplicability.value(f.index(QStringLiteral("VALUE3"))),
                     TelemetryApplicability::Applicable);
        }
    }
    void allCandidatesBeforeChoosingMostSpecific_data()
    {
        QTest::addColumn<bool>("canonical");
        QTest::addColumn<QVector<int>>("order");
        QVector<int> order{1, 2, 3};
        do {
            const QByteArray key = QStringLiteral("%1%2%3").arg(order[0]).arg(order[1]).arg(order[2]).toLatin1();
            QTest::newRow(("template-" + key).constData()) << true << order;
            QTest::newRow(("resolved-binding-" + key).constData()) << false << order;
        } while (std::next_permutation(order.begin(), order.end()));
    }
    void allCandidatesBeforeChoosingMostSpecific()
    {
        QFETCH(bool, canonical);
        QFETCH(QVector<int>, order);
        const Fixture f = fixture(order);
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        // Both configurations must create actual packet routes; otherwise the
        // direct stream decoder would bypass candidate selection.
        QCOMPARE(decoder.routeCount(), f.model.value(QStringLiteral("packets")).toArray().size());
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(frame(), 1, &batch, &error, canonical), qPrintable(error));
        const TelemetryUpdate* chosen = updateFor(batch, f.index(QStringLiteral("VALUE3")));
        QVERIFY(chosen);
        QCOMPARE(chosen->quality, DataQuality::Valid);
        QCOMPARE(chosen->rawValue, 90.0);
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("VALUE1"))));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("VALUE2"))));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("EXCLUSIVE"))));
        const auto selection = decoder.lastRouteSelection();
        QCOMPARE(selection.value(QStringLiteral("trueCandidates")).toArray().size(), 3);
        QCOMPARE(selection.value(QStringLiteral("remainingCandidates")).toArray().size(), 1);
        QCOMPARE(selection.value(QStringLiteral("selectedRoute")), selectedPlan(decoder, QStringLiteral("P3"), canonical).value(QStringLiteral("label")));
        const TelemetryUpdate* clock = updateFor(batch, f.index(QStringLiteral("CLOCK")));
        QVERIFY(clock);
        QCOMPARE(clock->rawValue, 88.0);
        QCOMPARE(batch.conditionApplicability.value(f.index(QStringLiteral("CLOCK"))), TelemetryApplicability::Applicable);
    }

    void bothPaths_data()
    {
        QTest::addColumn<bool>("canonical");
        QTest::newRow("template") << true;
        QTest::newRow("resolved-binding") << false;
    }
    void incomparableTrueCandidatesFail_data() { bothPaths_data(); }
    void incomparableTrueCandidatesFail()
    {
        QFETCH(bool, canonical);
        const Fixture f = fixture({1, 2});
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        TelemetryBatch batch;
        QVERIFY(!decoder.decodePacket(frame(), 1, &batch, &error, canonical));
        QVERIFY(error.contains(QStringLiteral("多个无包含关系")));
        QCOMPARE(decoder.lastRouteSelection().value(QStringLiteral("remainingCandidates")).toArray().size(), 2);
        QVERIFY(batch.updates.isEmpty());
    }

    void selectedSemanticConflictBlocksCommonAlias_data() { bothPaths_data(); }
    void selectedSemanticConflictBlocksCommonAlias()
    {
        QFETCH(bool, canonical);
        const Fixture f = fixture({1, 2, 3}, true);
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(frame(), 1, &batch, &error, canonical), qPrintable(error));
        QVERIFY(updateFor(batch, f.index(QStringLiteral("OTHER_AT_CLOCK"))));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("CLOCK"))));
        QVERIFY(!selectedPlan(decoder, QStringLiteral("P3"), canonical)
            .value(QStringLiteral("inheritedTelemetry")).toArray().contains(QStringLiteral("CLOCK")));
    }

    void absentFieldNeedsExplicitWitness_data() { bothPaths_data(); }
    void absentFieldNeedsExplicitWitness()
    {
        QFETCH(bool, canonical);
        const Fixture f = fixture({1, 2, 3}, false, false);
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(frame(), 1, &batch, &error, canonical), qPrintable(error));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("CLOCK"))));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("EXCLUSIVE"))));
    }

    void shortChildKeepsOwnLengthAndGatesLongSharedField_data() { bothPaths_data(); }
    void shortChildKeepsOwnLengthAndGatesLongSharedField()
    {
        QFETCH(bool, canonical);
        const Fixture f = fixture();
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        const auto plan = selectedPlan(decoder, QStringLiteral("P3"), canonical);
        QCOMPARE(plan.value(QStringLiteral("dataLength")).toInt(), 10);
        QVERIFY(plan.value(QStringLiteral("inheritedTelemetry")).toArray().contains(QStringLiteral("GATED")));
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(frame(7, 0), 1, &batch, &error, canonical), qPrintable(error));
        QVERIFY(updateFor(batch, f.index(QStringLiteral("VALUE3"))));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("GATED"))));
        QCOMPARE(batch.conditionApplicability.value(f.index(QStringLiteral("GATED"))), TelemetryApplicability::NotApplicable);
        QVERIFY2(decoder.decodePacket(frame(7, 1), 2, &batch, &error, canonical), qPrintable(error));
        const TelemetryUpdate* gated = updateFor(batch, f.index(QStringLiteral("GATED")));
        QVERIFY(gated);
        QCOMPARE(gated->quality, DataQuality::ParseError);
        QCOMPARE(updateFor(batch, f.index(QStringLiteral("VALUE3")))->quality, DataQuality::Valid);
        QCOMPARE(updateFor(batch, f.index(QStringLiteral("CLOCK")))->quality, DataQuality::Valid);
        QVERIFY2(decoder.decodePacket(frame(4), 3, &batch, &error, canonical), qPrintable(error));
        QVERIFY(!updateFor(batch, f.index(QStringLiteral("GATED"))));
        QCOMPARE(batch.conditionApplicability.value(f.index(QStringLiteral("GATED"))), TelemetryApplicability::Unknown);
        QCOMPARE(updateFor(batch, f.index(QStringLiteral("VALUE3")))->quality, DataQuality::Valid);
    }

    void unknownCurrentFrameCannotReusePreviousDiscriminators_data() { bothPaths_data(); }
    void unknownCurrentFrameCannotReusePreviousDiscriminators()
    {
        QFETCH(bool, canonical);
        const Fixture f = fixture();
        LegacyFrameDecoder decoder;
        QString error;
        QVERIFY2(decoder.configure(f.definitions, f.indices, modelFor(f, canonical), &error), qPrintable(error));
        TelemetryBatch batch;
        QVERIFY2(decoder.decodePacket(frame(), 1, &batch, &error, canonical), qPrintable(error));
        QVERIFY(updateFor(batch, f.index(QStringLiteral("VALUE3"))));
        TelemetryBatch rejected;
        QVERIFY(!decoder.decodePacket(frame(0), 2, &rejected, &error, canonical));
        QVERIFY(!error.isEmpty());
        QVERIFY(rejected.updates.isEmpty());
        QVERIFY(decoder.lastRouteSelection().value(QStringLiteral("selectedRoute")).toString().isEmpty());
        // The full-length packet matches two fallback branches and must also
        // be rejected. A subsequent unambiguous frame remains decodable.
        TelemetryBatch ambiguous;
        QVERIFY(!decoder.decodePacket(frame(10, 0, 0, 0), 3, &ambiguous, &error, canonical));
        QVERIFY(!error.isEmpty());
        QVERIFY(ambiguous.updates.isEmpty());
        QVERIFY2(decoder.decodePacket(frame(), 4, &batch, &error, canonical), qPrintable(error));
        QVERIFY(updateFor(batch, f.index(QStringLiteral("VALUE3"))));
    }
};

QTEST_APPLESS_MAIN(RouteSafetyTest)
#include "test_route_safety.moc"
