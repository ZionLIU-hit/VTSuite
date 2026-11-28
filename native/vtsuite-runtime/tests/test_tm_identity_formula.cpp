#include "formula/FormulaEngine.h"
#include "core/TelemetryStore.h"
#include "protocol/ProtocolJsonCodec.h"

#include <QElapsedTimer>
#include <QtTest>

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
};

QTEST_GUILESS_MAIN(TelemetryIdentityFormulaTest)
#include "test_tm_identity_formula.moc"
