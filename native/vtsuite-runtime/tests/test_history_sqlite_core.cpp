#include "history/HistoryCurrentProtocol.h"
#include "history/HistoryReplayService.h"
#include "history/HistoryQuery.h"
#include "history/HistoryRecordReader.h"
#include "history/HistorySql.h"
#include "history/HistorySqliteCancellation.h"
#include "history/HistoryStore.h"
#include "history/simple/Observation.h"
#include "history/simple/StateTransitionCore.h"
#include "history/HistorySampleFields.h"
#include "history/HistoryStateChangeSearch.h"
#include "history/RecordedBatch.h"
#include <limits>
#include "history/simple/CompactObservationData.h"
#include "history/simple/CompactObservationCodec.h"
#include "history/simple/ObservationRecorder.h"
#include "history/simple/SimpleHistory.h"

#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonObject>
#include <QSqlQuery>
#include <QTemporaryDir>
#include <QTest>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <thread>

using namespace VtmHistory;

namespace {

TelemetryDefinition sampleDefinition()
{
    TelemetryDefinition definition;
    definition.id = QStringLiteral("sample");
    definition.name = QStringLiteral("Sample");
    definition.unit = QStringLiteral("count");
    definition.dataType = TelemetryDataType::Int32;
    definition.sourceSymbol = definition.id;
    definition.streamPosition = 0;
    definition.declaredLength = 4;
    definition.bitWidth = 32;
    return definition;
}

TelemetryDefinition wireDefinition()
{
    auto definition = sampleDefinition();
    definition.dataType = TelemetryDataType::UInt8;
    definition.streamPosition = 6;
    definition.declaredLength = 1;
    definition.elementLength = 1;
    definition.bitWidth = 8;
    return definition;
}

QJsonObject wireMetadata()
{
    const QJsonObject identifierField{
        {QStringLiteral("id"), QStringLiteral("id")},
        {QStringLiteral("role"), QStringLiteral("packet_identifier")},
        {QStringLiteral("startBit"), 0}, {QStringLiteral("width"), 16},
        {QStringLiteral("byteOrder"), QStringLiteral("BigEndian")}};
    const QJsonObject lengthField{
        {QStringLiteral("id"), QStringLiteral("length")},
        {QStringLiteral("role"), QStringLiteral("packet_length")},
        {QStringLiteral("startBit"), 32}, {QStringLiteral("width"), 16},
        {QStringLiteral("byteOrder"), QStringLiteral("BigEndian")}};
    const QJsonObject packetTemplate{
        {QStringLiteral("id"), QStringLiteral("primary")},
        {QStringLiteral("fields"), QJsonArray{identifierField, lengthField}},
        {QStringLiteral("payload"), QJsonObject{{QStringLiteral("offsetBit"), 48}}}};
    const QJsonObject packetRoute{
        {QStringLiteral("id"), QStringLiteral("wire")},
        {QStringLiteral("name"), QStringLiteral("wire")},
        {QStringLiteral("templateId"), QStringLiteral("primary")},
        {QStringLiteral("match"), QJsonArray{QJsonObject{
            {QStringLiteral("fieldId"), QStringLiteral("id")},
            {QStringLiteral("value"), 1552}}}}};
    const QJsonObject telemetryModel{
        {QStringLiteral("schemaVersion"), QStringLiteral("1.0")},
        {QStringLiteral("offsetBase"), QStringLiteral("packet_start")},
        {QStringLiteral("templates"), QJsonArray{packetTemplate}},
        {QStringLiteral("packets"), QJsonArray{packetRoute}}};
    return {{QStringLiteral("telemetryModel"), telemetryModel}};
}
QByteArray wirePacket()
{
    return QByteArray::fromHex("0610000000002A");
}

HistoryQueryRequest queryRequest(const QString& recordingDirectory,
                                const std::shared_ptr<HistoryCurrentProtocol>& protocol,
                                quint64 generation, const QString& variableId,
                                qint64 receiveNs)
{
    HistoryQueryRequest request;
    request.root = recordingDirectory;
    request.currentProtocol = protocol;
    request.protocolGeneration = generation;
    request.ids = {variableId};
    request.fromNs = receiveNs;
    request.toNs = receiveNs;
    request.fixedBounds = SimpleHistory::recordingBounds(request);
    request.useFixedBounds = true;
    return request;
}

bool integrityCheck(const QString& path)
{
    HistorySql::Connection database(path, true, QStringLiteral("test-integrity"));
    auto result = HistorySql::sql(database.db, QStringLiteral("PRAGMA integrity_check"));
    return result.next() && result.value(0).toString() == QStringLiteral("ok");
}

}

class HistorySqliteCoreTests final : public QObject
{
    Q_OBJECT

private slots:
    void exactThresholdAndStateOrderingAgree()
    {
        using namespace StateTransitionCore;
        const auto check = [](Value value, double threshold, int expected) {
            const auto bound = Value::real(threshold);
            QCOMPARE(compareIntegerToDouble(value, threshold), expected);
            QCOMPARE(compareValues(value, bound), expected);
            QCOMPARE(compareValues(bound, value), -expected);
            QCOMPARE(sameValue(value, bound), expected == 0);
        };
        check(Value::unsignedInteger((quint64(1) << 53) + 1), 0x1p53, 1);
        check(Value::signedInteger((qint64(1) << 53) - 1), 0x1p53, -1);
        check(Value::signedInteger(-1), -1.25, 1);
        check(Value::signedInteger(-2), -1.25, -1);
        check(Value::signedInteger(std::numeric_limits<qint64>::min()), -0x1p63, 0);
        check(Value::unsignedInteger(std::numeric_limits<quint64>::max()), 0x1p64, -1);
        // Adjacent U64 states collapse if converted to doubles before subtraction.
        using Search = HistoryStateChangeSearch;
        Search::Request request;
        request.seriesId = request.telemetryId = "A";
        request.toNs = 2;
        VtmPlot::PlotDataSet data;
        for (int i = 0; i < 2; ++i) {
            TelemetryPlotSample sample;
            sample.telemetryId = request.telemetryId;
            sample.receiveTimestampNs = sample.physicalSequence = i + 1;
            sample.exactEngineeringText = QString::number((quint64(1) << 53) + i);
            data.samples[request.telemetryId].append(sample);
        }
        QCOMPARE(Search::advance(request, data).status, Search::Status::Found);
        request.threshold = 1.0;
        QCOMPARE(Search::advance(request, data).status, Search::Status::Found);
        request.threshold = 1.5;
        QCOMPARE(Search::advance(request, data).status, Search::Status::Exhausted);
        for (const auto bad : {std::numeric_limits<double>::quiet_NaN(), std::numeric_limits<double>::infinity()}) {
            request.threshold = bad;
            QCOMPARE(Search::advance(request, data).status, Search::Status::Error);
            QVERIFY(!isComparableValue(Value::real(bad)));
            QVERIFY(!sameValue(Value::signedInteger(0), Value::real(bad)));
        }
    }

    void indexedSamplePreservesSharedFieldsAndSeparateTimeContract()
    {
        using namespace HistoryIndexedResult;
        TypedSample sample;
        sample.telemetryId = "A";
        sample.session = "session";
        sample.source = "src";
        sample.channel = "ch";
        sample.sequence = 9007199254740993LL;
        sample.logicalFrame = 2;
        sample.timeNs = 13;
        sample.receiveNs = 9;
        sample.productionNs = 0;
        sample.clockDomain = "clock";
        sample.segment = 7;
        sample.rawValue = "-1";
        sample.sourceBytes = QByteArray::fromHex("ff");
        sample.quality = DataQuality::Valid;
        sample.runtimeRawBitWidth = 8;
        sample.runtimeRawSigned = false;
        sample.runtimeApplicability = 0;
        const QJsonObject columns{{"A", QJsonObject{{"unit", "s"}}}};
        const auto common = sampleFields(sample, columns, "v");
        auto simple = resultSample(sample, {{"definitions", columns}, {"decoder_version", "v"}});
        QCOMPARE(simple.take("time_ns").toString(), QString("13"));
        QCOMPARE(simple, common);
        QCOMPARE(common.value("logical_frame_id").toString(), QString("session:9007199254740993:2"));
        QCOMPARE(common.value("time_segment").toString(), QString("session:7"));
        QCOMPARE(common.value("production_ns").toString(), QString("0"));
        QCOMPARE(common.value("runtime_raw_signed"), QJsonValue(false));
        QCOMPARE(common.value("runtime_raw_bit_width").toInt(), 8);
        QCOMPARE(common.value("runtime_applicability").toInt(-1), 0);
        QCOMPARE(common.value("source_hex").toString(), QString("FF"));
        sample.productionNs.reset();
        sample.runtimeRawSigned.reset();
        const auto fallback = resultSample(sample, {{"column_definitions", columns}});
        QCOMPARE(fallback.value("unit").toString(), QString("s"));
        QVERIFY(!fallback.contains("production_ns"));
        QVERIFY(!fallback.contains("runtime_raw_signed"));
    }

    void recordedZeroSurvivesFormulaAndInvalidSamples()
    {
        TelemetryDefinition input, derived;
        input.id = input.name = "A";
        derived.id = derived.name = "B";
        derived.isDerived = true;
        FormulaDefinition formula;
        formula.type = FormulaType::DerivedExpression;
        formula.expression = "A * 2";
        formula.dependencies = {"A"};
        derived.formula = formula;
        TelemetryStore store;
        TelemetryManager manager(&store);
        QString error;
        QVERIFY2(manager.replaceDefinitions({input, derived}, &error), qPrintable(error));
        TelemetryBatch batch, effective;
        QObject::connect(&manager, &TelemetryManager::batchAppliedDetailed, &manager,
            [&](const TelemetryBatch& updates, qint64) { effective = updates; }, Qt::DirectConnection);
        batch.timestampNs = 99;
        batch.updates.append(TelemetryUpdate{0, 4, 99});
        applyRecordedBatch(manager, store, batch, 0, effective);
        QCOMPARE(effective.updates.size(), 2);
        QCOMPARE(store.runtimeValue(1).engineeringValue, 8.0);
        for (int i : {0, 1}) {
            const auto& value = store.runtimeValue(i);
            QVERIFY(value.hasValidSample);
            QCOMPARE(value.sourceTimestampNs, 0);
            QCOMPARE(value.receiveTimestampNs, 0);
            QCOMPARE(value.lastValidSampleTimestampNs, 0);
        }
        applyRecordedBatch(manager, store, batch, std::nullopt, effective);
        QCOMPARE(store.runtimeValue(0).receiveTimestampNs, 99);
        batch.updates.first().quality = DataQuality::ParseError;
        applyRecordedBatch(manager, store, batch, 0, effective);
        QCOMPARE(store.runtimeValue(0).quality, DataQuality::ParseError);
        QCOMPARE(store.runtimeValue(0).lastValidSampleTimestampNs, 99);
        QCOMPARE(store.runtimeValue(1).lastValidSampleTimestampNs, 99);
        batch.updates.first().quality = DataQuality::Valid;
        applyRecordedBatch(manager, store, batch, 0, effective);
        QCOMPARE(store.runtimeValue(1).quality, DataQuality::Valid);
        QCOMPARE(store.runtimeValue(1).lastValidSampleTimestampNs, 0);
    }

    void shardedRotationKeepsLiveAndArchivedSnapshotsExact()
    {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString file=temp.filePath("live.sqlite");
        const QString archive=file+".parts/archive.sqlite";
        auto writer=createShardedObservationStore(file,2);
        Variable v{1,"v","v"}, w{2,"w","w"};
        v.type=w.type=TelemetryDataType::UInt64;
        v.bitWidth=w.bitWidth=64;
        writer->initialize("session","fp",{v,w},{{1,"source","main","clock",1}});
        constexpr qint64 minute=60000000000LL;
        // Overlap the shards in time, including a tie exactly on a minute boundary.
        constexpr std::array<int,7> offsets{-2,0,-1,1,0,3,2};
        constexpr int n=int(offsets.size());
        const ReadRequest all{{1,2},minute-2,minute+3,n};
        const auto open=[&] { return openExistingRowSQLite(file,"session","fp"); };
        QVector<Observation> expected;
        const auto packet=[&](int seq) {
            Observation p;
            p.variable=1;
            p.sequence=seq;
            p.logical=1;
            p.domain=1;
            p.timeNs=p.receiveNs=minute+offsets[seq-1];
            p.productionNs=p.timeNs-10;
            p.raw=Value::unsignedInteger((quint64(1)<<63)+seq);
            p.engineering=Value::real(seq*0.125);
            p.quality=DataQuality::Valid;
            p.applicability=TelemetryApplicability::Applicable;
            auto other=p;
            other.variable=2;
            other.engineering=Value::real(-seq*0.125);
            return QVector<Observation>{p,other};
        };
        expected=packet(1);
        writer->append(expected,1);
        writer->markAllCoverage({1,1},1);
        auto first=open();
        QVERIFY(first);
        QCOMPARE(first->count(all),2);

        // Surpass the batch threshold halfway through packet 2.
        const auto split=packet(2);
        writer->append(std::span(split.constData(),1),2);
        {
            HistorySql::Connection catalog(file,true);
            auto q=HistorySql::sql(catalog.db,QStringLiteral(
                "SELECT COUNT(*) FROM hot_shard WHERE last_sequence IS NOT NULL"));
            QVERIFY(q.next());
            QCOMPARE(q.value(0).toInt(),0);
        }
        writer->append(std::span(split.constData()+1,1),2);
        writer->markAllCoverage({2,2},2);
        expected+=split;
        for (int seq=3;seq<=n;++seq) {
            const auto batch=packet(seq);
            writer->append(batch,seq);
            expected+=batch;
            if (seq==4) {
                // A rejected sibling must not discard the valid frame.
                writer->markPacketRejected(seq,{{"main",2,8,4,"bad frame"}},seq);
            } else {
                writer->markAllCoverage({seq,seq},seq);
            }
            auto current=open();
            QVERIFY(current);
            QCOMPARE(current->count(all),expected.size());
        }
        auto mixed=open();
        QVERIFY(mixed);
        auto cursor=mixed->cursor(all);
        QVERIFY(cursor);
        auto exported=cursor->next(3);
        writer->sealOpenBlocks();
        QVERIFY2(writer->archiveError().isEmpty(),qPrintable(writer->archiveError()));
        writer.reset();
        QCOMPARE(first->count(all),2);
        QVERIFY(first->rejectedSequences(1,n).isEmpty());
        const auto early=first->globalCoverage(n);
        QCOMPARE(early.size(),1);
        QCOMPARE(early.first().last,1);
        std::stable_sort(expected.begin(),expected.end(),[](const auto& a,const auto& b) {
            return a.timeNs<b.timeNs;
        });
        while (exported.size()<expected.size()) {
            const auto page=cursor->next(3);
            QVERIFY(!page.isEmpty());
            exported+=page;
        }
        QVERIFY(exported==expected);
        QVERIFY(cursor->next(3).isEmpty());
        auto cold=open();
        QVERIFY(cold);
        for (auto* reader : {mixed.get(),cold.get()}) {
            const std::atomic_bool cancel{false};
            const auto counts=reader->sampleAndFrameCounts(all,cancel);
            QCOMPARE(counts.first,expected.size());
            QCOMPARE(counts.second,n);
            auto bucketed=all;
            bucketed.bucketNs=minute;
            QCOMPARE(reader->sampleAndFrameCounts(bucketed,cancel).second,2);
            const auto ranges=reader->globalCoverage(n);
            QCOMPARE(ranges.size(),2);
            QCOMPARE(ranges.first().first,1);
            QCOMPARE(ranges.first().last,3);
            QCOMPARE(ranges.last().first,5);
            QCOMPARE(ranges.last().last,n);
            QCOMPARE(reader->rejectedSequences(1,n),QVector<qint64>{4});
            const auto details=reader->rejectionDetails(1,n);
            QCOMPARE(details.size(),1);
            QCOMPARE(details.first().sequence,4);
            QCOMPARE(details.first().frame.reason,QStringLiteral("bad frame"));
            auto one=all;
            one.variables={1};
            QVector<Observation> series;
            for (const auto& row:expected) if (row.variable==1) series.append(row);
            const auto page=reader->readPage(one,{},3);
            QVERIFY(page==series.mid(0,3));
            QVERIFY(reader->readPage(one,page.last(),n)==series.mid(3));
            const auto exact=reader->readExact(one,{minute,5,1,0});
            QVERIFY(exact && *exact==series.at(3));
            QVERIFY(reader->nearest(one,minute)==series.mid(2,2));
            std::reverse(series.begin(),series.end());
            QVERIFY(reader->readDirectedPage(one,{},n,PageDirection::Reverse)==series);
            one.productionTime=true;
            one.fromNs=one.toNs=minute-10;
            one.lowerSequenceExclusive=2;
            one.upperSequence=5;
            QCOMPARE(reader->count(one),1);
        }
        const QDir partsDir(file+".parts");
        QVERIFY(!partsDir.entryList({"hot-*.sqlite"},QDir::Files).isEmpty());
        cursor.reset();
        mixed.reset();
        first.reset();
        QVERIFY(partsDir.entryList({"hot-*"},QDir::Files).isEmpty());
        QVERIFY(integrityCheck(file));
        QVERIFY(integrityCheck(archive));
        HistorySql::Connection db(archive,true);
        auto parts=HistorySql::sql(db.db,QStringLiteral(
            "SELECT first_sequence,last_sequence,samples FROM archived_shard ORDER BY id"));
        qint64 upper=0;
        int shards=0;
        while (parts.next()) {
            QCOMPARE(parts.value(0).toLongLong(),upper+1);
            const auto last=parts.value(1).toLongLong();
            QVERIFY(last>upper);
            QCOMPARE(parts.value(2).toLongLong(),2*(last-upper));
            upper=last;
            ++shards;
        }
        QVERIFY(shards>=3);
        QCOMPARE(upper,n);
        auto blocks=HistorySql::sql(db.db,QStringLiteral(
            "SELECT SUM(samples),COUNT(DISTINCT time_cell) FROM compact_block"));
        QVERIFY(blocks.next());
        QCOMPARE(blocks.value(0).toLongLong(),expected.size());
        QCOMPARE(blocks.value(1).toInt(),2);
    }

    void shardedSmallBatchesMergeAcrossRetriesAndEmptyPackets()
    {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString file=temp.filePath("small.sqlite");
        auto writer=createShardedObservationStore(file,2);
        writer->initialize("s","fp",{{1,"v","v"}},{{1,"source","main","clock",1}});
        const ReadRequest all{{1},0,150,150};
        QVector<Observation> expected;
        for (int first : {1,33,66,98}) {
            QVector<Observation> batch;
            for (int seq=first;seq<first+32;++seq) {
                Observation p;
                p.variable=p.domain=p.logical=1;
                p.sequence=p.timeNs=p.receiveNs=seq;
                p.raw=Value::signedInteger(seq);
                p.engineering=Value::real(seq==37 ? -1e5 : seq*0.25);
                p.quality=DataQuality::Valid;
                p.applicability=TelemetryApplicability::Applicable;
                batch.append(p);
            }
            const auto last=batch.last().sequence;
            writer->append(batch,last);
            if (first==1) {
                // A retry before coverage publication must not double the durable rows.
                writer->append(batch,last);
                auto partial=openExistingRowSQLite(file,"s","fp");
                QVERIFY(partial);
                QCOMPARE(partial->count(all),batch.size());
                QVERIFY(partial->globalCoverage(last).isEmpty());
            }
            expected+=batch;
            writer->markAllCoverage({first,last},last);
            if (last==64)
                writer->markPacketRejected(65,{{"main",1,0,4,"truncated"}},65);
        }
        // End the session on a scanned packet with no selected samples.
        writer->markAllCoverage({130,130},130);
        writer->sealOpenBlocks();
        QVERIFY2(writer->archiveError().isEmpty(),qPrintable(writer->archiveError()));
        writer.reset();
        auto reader=openExistingRowSQLite(file,"s","fp");
        QVERIFY(reader);
        QVERIFY(reader->readPage(all,{},150)==expected);
        const auto ranges=reader->globalCoverage(150);
        QCOMPARE(ranges.size(),2);
        QCOMPARE(ranges.first().first,1);
        QCOMPARE(ranges.first().last,64);
        QCOMPARE(ranges.last().first,66);
        QCOMPARE(ranges.last().last,130);
        QCOMPARE(reader->rejectedSequences(1,150),QVector<qint64>{65});
        HistorySql::Connection db(file+".parts/archive.sqlite",true);
        auto q=HistorySql::sql(db.db,QStringLiteral(
            "SELECT COUNT(*),MAX(samples),MIN(length(summary)) FROM compact_block"));
        QVERIFY(q.next());
        QCOMPARE(q.value(0).toInt(),2);
        QCOMPARE(q.value(1).toInt(),64);
        QVERIFY(q.value(2).toInt()>0);
    }

    void shardedRestartReplaysAndRecoversFailedArchive()
    {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString file=temp.filePath("restart.sqlite");
        const QString archive=file+".parts/archive.sqlite";
        const auto start=[&] {
            auto writer=createShardedObservationStore(file,2);
            writer->initialize("s","fp",{{1,"v","v"}},{{1,"source","main","clock",1}});
            return writer;
        };
        const ReadRequest all{{1},0,5,5};
        QVector<Observation> expected;
        for (int seq=1;seq<=5;++seq) {
            Observation p;
            p.variable=p.domain=p.logical=1;
            p.sequence=p.timeNs=p.receiveNs=seq;
            p.raw=p.engineering=Value::signedInteger(seq);
            p.quality=DataQuality::Valid;
            p.applicability=TelemetryApplicability::Applicable;
            expected.append(p);
        }
        const std::span<const Observation> rows(expected.constData(),size_t(expected.size()));
        {
            auto writer=start();
            writer->append(rows.first(2),2);
            writer->markAllCoverage({1,2},2);
            // Close without explicit sealing, then replay the last committed batch.
        }
        {
            auto writer=start();
            writer->append(rows.first(2),2);
            writer->append(rows.subspan(2,1),3);
            writer->markAllCoverage({3,3},3);
            writer->sealOpenBlocks();
            QVERIFY2(writer->archiveError().isEmpty(),qPrintable(writer->archiveError()));
            QCOMPARE(writer->statistics().observations,1);
        }
        {
            HistorySql::Connection db(archive,false);
            HistorySql::sql(db.db,QStringLiteral(
                "CREATE TRIGGER abort_archive BEFORE INSERT ON compact_block "
                "BEGIN SELECT RAISE(ABORT,'test archive failure'); END"));
        }
        {
            auto writer=start();
            writer->append(rows.first(3),3);
            QCOMPARE(writer->statistics().observations,0);
            auto changed=expected.front();
            ++changed.ordinal;
            QVERIFY_EXCEPTION_THROWN(writer->append(std::span(&changed,1),3),std::exception);
            writer->append(rows.last(2),5);
            writer->markAllCoverage({4,5},5);
            writer->sealOpenBlocks();
            QVERIFY(!writer->archiveError().isEmpty());
        }
        {
            HistorySql::Connection db(archive,false);
            HistorySql::sql(db.db,QStringLiteral("DROP TRIGGER abort_archive"));
            auto q=HistorySql::sql(db.db,QStringLiteral(
                "SELECT MAX(last_sequence),SUM(samples) FROM archived_shard"));
            QVERIFY(q.next());
            QCOMPARE(q.value(0).toInt(),3);
            QCOMPARE(q.value(1).toInt(),3);
        }
        auto reader=openExistingRowSQLite(file,"s","fp");
        QVERIFY(reader);
        QVERIFY(reader->readPage(all,{},6)==expected);
        {
            auto writer=start();
            writer->sealOpenBlocks();
            QVERIFY2(writer->archiveError().isEmpty(),qPrintable(writer->archiveError()));
        }
        QVERIFY(reader->readPage(all,{},6)==expected);
        reader=openExistingRowSQLite(file,"s","fp");
        QVERIFY(reader);
        QVERIFY(reader->readPage(all,{},6)==expected);
        HistorySql::Connection db(archive,true);
        auto q=HistorySql::sql(db.db,QStringLiteral(
            "SELECT MAX(last_sequence),SUM(samples) FROM archived_shard"));
        QVERIFY(q.next());
        QCOMPARE(q.value(0).toInt(),5);
        QCOMPARE(q.value(1).toInt(),5);
    }

    void compactStridesRoundTripAndNumericVisit()
    {
        QVector<Observation> rows;
        for (int i=0;i<512;++i) {
            Observation row;
            row.variable=7; row.domain=2; row.sequence=1+32*i;
            // Regular intervals, a repeated timestamp and a clock reversal.
            row.timeNs=9000000000000LL+1000000LL*(i<200 ? i : i-3);
            row.receiveNs=row.timeNs+(i%11==0 ? 7 : 0);
            if (i%13==0) row.productionNs=row.timeNs-123;
            row.logical=i%17==0 ? 2 : 1; row.ordinal=i%5;
            row.raw=Value::unsignedInteger(quint64(i)*0x100000001ULL);
            row.engineering=i%7 ? row.raw : Value::real(i*0.125);
            row.quality=i%19 ? DataQuality::Valid : DataQuality::ParseError;
            row.applicability=TelemetryApplicability::Applicable;
            rows.append(row);
        }
        const auto input=std::span(rows.constData(),size_t(rows.size()));
        for (bool compressed : {false,true}) {
            const auto encoded=CompactObservationCodec::encode(input,compressed);
            QVERIFY(encoded.startsWith('C') || encoded.startsWith('Z'));
            const auto decoded=CompactObservationCodec::decode(encoded);
            QCOMPARE(decoded.size(),rows.size());
            for (int i=0;i<rows.size();++i) QVERIFY(decoded[i]==rows[i]);
            std::atomic_bool cancel{false};
            int pos=0;
            CompactObservationCodec::NumericBlockIdentity identity;
            const auto result=CompactObservationCodec::visitNumeric(encoded,cancel,[&](const auto& v) {
                const auto& row=rows[pos++];
                return v.timeNs==row.timeNs && v.sequence==row.sequence &&
                    v.logical==row.logical && v.ordinal==row.ordinal &&
                    v.rawBits==row.raw.bits && v.engineeringBits==row.engineering.bits &&
                    v.quality==row.quality;
            },&identity);
            QCOMPARE(result,CompactObservationCodec::NumericVisitResult::Complete);
            QCOMPARE(pos,rows.size());
            QCOMPARE(identity.variable,qint64(7));
            QCOMPARE(identity.domain,qint64(2));
        }
    }
    void compactSmallAppendsKeepExactSamplesAndFrozenReads()
    {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString file=temp.filePath("recording.sqlite");
        auto writer=createCompactObservationStore(file);
        Variable scalar{1,"v","v"}, state{2,"s","s"};
        scalar.type=TelemetryDataType::UInt64;
        scalar.bitWidth=64;
        state.type=TelemetryDataType::UInt8;
        state.bitWidth=8;
        state.state=true;
        writer->initialize("session","fp",{scalar,state},
                           {{1,"source","main","clock",1},{2,"source","main","clock",2}});
        auto live=openExistingRowSQLite(file,"session","fp");
        QVERIFY(live);
        constexpr int n=128;
        constexpr qint64 step=500000000, base=60000000000LL;
        const ReadRequest all{{1,2},base,base+n*step,n};
        QVector<Observation> expected;
        for (int i=0;i<n;++i) {
            Observation point;
            point.variable=1;
            point.sequence=i+1;
            point.logical=1;
            point.domain=(i>=36 && i<64) ? 2 : 1;
            // Two equal timestamps, a clock reversal and a minute boundary.
            point.timeNs=base+step*(i==17 ? 16 : i==42 ? 39 : i);
            point.receiveNs=point.timeNs+7;
            if (i%4) point.productionNs=point.timeNs-11;
            point.raw=Value::unsignedInteger((quint64(1)<<63)+i);
            point.engineering=Value::real(i==17 ? -0.0 : i*0.125);
            point.quality=i==12 ? DataQuality::Stale : DataQuality::Valid;
            point.applicability=TelemetryApplicability::Applicable;
            auto code=point;
            code.variable=2;
            code.raw=code.engineering=Value::unsignedInteger(i>=22 && i<26);
            QVector<Observation> batch{point,code};
            if (i==16) {
                point.ordinal=1;
                point.raw=Value::signedInteger(-7);
                batch.append(point);
            }
            writer->append(batch,i+1);
            expected+=batch;
            if (i==0 || i==63 || i==n-1) QCOMPARE(live->count(all),expected.size());
        }
        writer->markAllCoverage({1,n},n);
        writer->sealOpenBlocks();
        writer->sealOpenBlocks();
        QCOMPARE(writer->statistics().observations,expected.size());
        QCOMPARE(live->count(all),expected.size());
        live.reset();
        writer.reset();

        // Replaying a previously committed batch on restart must be idempotent.
        writer=createCompactObservationStore(file);
        writer->initialize("session","fp",{},{});
        writer->append(expected,n);
        QCOMPARE(writer->statistics().observations,0);
        writer.reset();
        HistorySql::Connection db(file,true);
        auto blocks=HistorySql::sql(db.db,QStringLiteral(
            "SELECT COUNT(*),SUM(samples),COUNT(DISTINCT time_cell) FROM compact_block"));
        QVERIFY(blocks.next());
        QVERIFY(blocks.value(0).toInt()<n);
        QCOMPARE(blocks.value(1).toLongLong(),expected.size());
        QCOMPARE(blocks.value(2).toInt(),2);
        auto reader=openExistingRowSQLite(file,"session","fp");
        QVERIFY(reader);
        const auto coverage=reader->globalCoverage(n);
        QCOMPARE(coverage.size(),1);
        QCOMPARE(coverage.first().first,1);
        QCOMPARE(coverage.first().last,n);
        std::stable_sort(expected.begin(),expected.end(),[](const auto& a,const auto& b) {
            return a.timeNs<b.timeNs;
        });
        for (int key : {1,2}) {
            auto request=all;
            request.variables={key};
            QVector<Observation> series;
            for (const auto& sample:expected) if (sample.variable==key) series.append(sample);
            QVERIFY(reader->readPage(request,{},n+1)==series);
            std::reverse(series.begin(),series.end());
            QVERIFY(reader->readDirectedPage(request,{},n+1,PageDirection::Reverse)==series);
        }
        auto frozen=all;
        frozen.variables={1};
        frozen.fromNs=frozen.toNs=base+16*step;
        frozen.upperSequence=17;
        QCOMPARE(reader->count(frozen),2);
        const auto exact=reader->readExact(frozen,{frozen.fromNs,17,1,1});
        QVERIFY(exact && exact->raw==Value::signedInteger(-7));
        frozen.upperSequence=18;
        frozen.lowerSequenceExclusive=17;
        QCOMPARE(reader->count(frozen),1);
        frozen.productionTime=true;
        frozen.fromNs=frozen.toNs=base+16*step-11;
        QCOMPARE(reader->count(frozen),1);
        const auto prod=reader->readExact(frozen,{frozen.fromNs,18,1,0});
        QVERIFY(prod && prod->sequence==18);
        frozen.domains={2};
        QVERIFY(!reader->readExact(frozen,{frozen.fromNs,18,1,0}));
    }

    void compactMaintenanceDoesNotBlockOrInvalidateReaders()
    {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        const QString file=temp.filePath("live.sqlite");
        auto writer=createCompactObservationStore(file);
        writer->initialize("live","fp",{{1,"v","v"}},{{1,"source","c","clock",1}});
        auto reader=openExistingRowSQLite(file,"live","fp");
        HistorySql::Connection other(file,false);
        const ReadRequest all{{1},0,100,48};
        QVector<Observation> expected;
        const auto append=[&](int first,int last) {
            for (int i=first;i<=last;++i) {
                Observation p;
                p.variable=p.domain=1;
                p.timeNs=p.receiveNs=p.sequence=i;
                p.raw=p.engineering=Value::unsignedInteger(i);
                p.quality=DataQuality::Valid;
                writer->append(std::span(&p,1),i);
                expected.append(p);
            }
        };
        append(1,16);
        HistorySql::sql(other.db,QStringLiteral("BEGIN IMMEDIATE"));
        QElapsedTimer timer;
        timer.start();
        writer->sealOpenBlocks();
        QVERIFY(timer.elapsed()<1500);
        HistorySql::sql(other.db,QStringLiteral("ROLLBACK"));
        QVERIFY(reader->readPage(all,{},48)==expected);

        append(17,32);
        auto pinned=reader->cursor(all);
        auto visible=pinned->next(1);
        writer->sealOpenBlocks();
        visible+=pinned->next(48);
        QVERIFY(visible==expected);
        pinned.reset();
        append(33,48);
        // Simulate failure between retiring small blocks and writing replacements.
        HistorySql::sql(other.db,QStringLiteral(
            "CREATE TRIGGER abort_repack BEFORE INSERT ON compact_block "
            "WHEN NEW.samples>1 BEGIN SELECT RAISE(IGNORE); END"));
        QVERIFY_EXCEPTION_THROWN(writer->sealOpenBlocks(),std::exception);
        QVERIFY(reader->readPage(all,{},48)==expected);
        QCOMPARE(reader->count(all),48);
        QCOMPARE(writer->statistics().observations,48);
    }

    void compactCountHonorsPartialBlocksAndFrozenSequences()
    {
        QTemporaryDir temp;
        QVERIFY(temp.isValid());
        HistorySql::Connection store(temp.filePath("count.sqlite"),false);
        CompactObservationData::create(store.db);
        QVector<Observation> rows;
        for (qint64 variable : {1,2}) for (int sequence=1; sequence<=1100; ++sequence) {
            Observation row;
            row.variable=variable;row.domain=1;row.sequence=sequence;
            row.timeNs=row.receiveNs=sequence*1000;
            row.raw=row.engineering=Value::signedInteger(sequence);
            row.quality=DataQuality::Valid;
            rows.append(row);
        }
        qint64 written=0,bytes=0;
        CompactObservationData::write(store.db,CompactObservationData::pack(rows,{}),written,bytes);
        std::atomic_bool cancel{false};
        ReadRequest request{{1,2,2},0,1100000,1100,false};
        QCOMPARE(CompactObservationData::count(store.db,request,cancel),2200);
        QVERIFY(CompactObservationData::hasSamples(store.db,request,cancel));
        request.fromNs=30000;request.toNs=1090000;
        request.lowerSequenceExclusive=40;request.upperSequence=1070;
        QCOMPARE(CompactObservationData::count(store.db,request,cancel),2*(1070-40));
        request.fromNs=1050000;request.toNs=1050999;
        QCOMPARE(CompactObservationData::count(store.db,request,cancel),2);
        QVERIFY(CompactObservationData::hasSamples(store.db,request,cancel));
        request.fromNs=1050001; // The block overlaps this time range but both adjacent samples lie outside it.
        QVERIFY(!CompactObservationData::hasSamples(store.db,request,cancel));
        request.fromNs=1050000;request.upperSequence=1049;
        QVERIFY(!CompactObservationData::hasSamples(store.db,request,cancel));
    }

    void A01_oldEmbeddedObservationsRemainQueryable()
    {
        QTemporaryDir temporary;
        QVERIFY(temporary.isValid());
        const QString recordingDirectory = QDir(temporary.path()).filePath(QStringLiteral("records"));
        QVERIFY(QDir().mkpath(recordingDirectory));

        HistoryStore raw;
        QString error;
        QVERIFY2(raw.start(recordingDirectory, &error, false), qPrintable(error));
        const qint64 receiveNs = 1700000000000000000LL;
        const auto token = raw.appendWithToken(QByteArray::fromHex("2A"), QStringLiteral("source"),
                                               QStringLiteral("main"), receiveNs);
        QVERIFY(token.isValid());
        raw.stop();
        const QString rawFile = QDir(recordingDirectory).filePath(token.sessionId + QStringLiteral(".sqlite"));
        QVERIFY(QFileInfo::exists(rawFile));

        const auto definition = sampleDefinition();
        const auto variables = SimpleHistory::variables({definition});
        QCOMPARE(variables.size(), 1);
        Domain domain;
        domain.key = 1;
        domain.source = QStringLiteral("source");
        domain.channel = QStringLiteral("main");
        domain.clock = QStringLiteral("source|main");

        auto embedded = SimpleHistory::openObservationFile(rawFile, true);
        const auto protocol = std::make_shared<HistoryCurrentProtocol>();
        protocol->setCurrent({definition}, QJsonObject{{QStringLiteral("name"), QStringLiteral("legacy fixture")} });
        const auto generation = protocol->generation();
        const QString fingerprint = protocol->decodeFingerprint(generation);
        embedded->initialize(token.sessionId, fingerprint, variables, {domain});

        Observation observation;
        observation.variable = variables.first().key;
        observation.timeNs = receiveNs;
        observation.receiveNs = receiveNs;
        observation.sequence = token.sequence;
        observation.logical = 1;
        observation.ordinal = 3;
        observation.domain = domain.key;
        observation.raw = Value::signedInteger(42);
        observation.engineering = observation.raw;
        observation.quality = DataQuality::Valid;
        observation.applicability = TelemetryApplicability::Applicable;
        const std::array<Observation, 1> observations{observation};
        embedded->append(observations, token.sequence);
        embedded->markCoverage({variables.first().key}, Range{token.sequence, token.sequence}, token.sequence);
        embedded.reset();

        // VTSuite 0.6.1 stored the typed block tables inside the recording DB.
        {
            HistorySql::Connection legacyDatabase(rawFile, true, QStringLiteral("test-old-suite-layout"));
            auto oldTable = HistorySql::sql(legacyDatabase.db,
                QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation_block'"));
            QVERIFY(oldTable.next());
        }

        QVERIFY(!QFileInfo::exists(SimpleHistory::rowObservationFile(recordingDirectory,
                                                                      token.sessionId, fingerprint)));
        const qint64 rawSizeBeforeQuery=QFileInfo(rawFile).size();
        HistoryQueryRequest request;
        const QString cacheRoot=QDir(temporary.path()).filePath(QStringLiteral("cache"));
        request.root = recordingDirectory;
        request.observationRoot = cacheRoot;
        request.currentProtocol = protocol;
        request.protocolGeneration = generation;
        request.ids = {definition.id};
        request.fromNs = receiveNs;
        request.toNs = receiveNs;
        request.fixedBounds = SimpleHistory::recordingBounds(request);
        request.useFixedBounds = true;
        QCOMPARE(request.fixedBounds.size(), 1);
        request.root=cacheRoot;

        std::atomic_bool cancel{false};
        const QString resultFile = QDir(request.root).filePath(QStringLiteral("legacy-query.sqlite"));
        const auto manifest = SimpleHistory::run(request, resultFile, cancel);
        QCOMPARE(manifest.value(QStringLiteral("state")).toString(), QStringLiteral("COMPLETED"));
        QCOMPARE(manifest.value(QStringLiteral("samples")).toString(), QStringLiteral("1"));
        const auto page = SimpleHistory::page(resultFile, 0, 10);
        QCOMPARE(page.size(), 1);
        const auto cells = page.first().toObject().value(QStringLiteral("cells")).toObject();
        const auto sample = cells.value(definition.id).toObject();
        QCOMPARE(sample.value(QStringLiteral("raw_value")).toString(), QStringLiteral("42"));
        QCOMPARE(sample.value(QStringLiteral("observation_ordinal")).toInt(), 3);

        const auto plotHandle = HistoryPlotDataReader::open(resultFile);
        HistoryPlotWindowRequest plotRequest;
        plotRequest.ids = {definition.id};
        plotRequest.fromNs = receiveNs;
        plotRequest.toNs = receiveNs;
        plotRequest.pixelWidth = 640;
        const auto plot = SimpleHistory::plot(plotHandle, plotRequest, cancel);
        QVERIFY(plot->samples.contains(definition.id));
        QCOMPARE(plot->samples.value(definition.id).size(), 1);
        QCOMPARE(plot->samples.value(definition.id).first().observationOrdinal, 3);
        QVERIFY(!plot->samples.value(definition.id).first().bucketProjection);

        const auto packet = HistoryQuery::rawPacket(recordingDirectory, token.sessionId, token.sequence, rawFile);
        QCOMPARE(QByteArray::fromHex(packet.value(QStringLiteral("datagram_hex")).toString().toLatin1()),
                 QByteArray::fromHex("2A"));
        QCOMPARE(QFileInfo(rawFile).size(), rawSizeBeforeQuery);
        QVERIFY(integrityCheck(rawFile));
        QVERIFY(integrityCheck(resultFile));
    }

    void A02_rowSidecarCompatibilityAndRawOnlyRebuild()
    {
        const auto definition = wireDefinition();
        const auto metadata = wireMetadata();
        const QVector<TelemetryDefinition> definitions{definition};
        const auto variables = SimpleHistory::variables(definitions);
        QCOMPARE(variables.size(), 1);
        const auto protocol = std::make_shared<HistoryCurrentProtocol>();
        protocol->setCurrent(definitions, metadata);
        const auto generation = protocol->generation();
        const auto fingerprint = protocol->decodeFingerprint(generation);
        const qint64 receiveNs = 1700000000000000000LL;

        QTemporaryDir sidecarRoot;
        QVERIFY(sidecarRoot.isValid());
        const QString sidecarDirectory = QDir(sidecarRoot.path()).filePath(QStringLiteral("records"));
        QVERIFY(QDir().mkpath(sidecarDirectory));
        HistoryStore sidecarRecording;
        QString error;
        QVERIFY2(sidecarRecording.start(sidecarDirectory, &error, true), qPrintable(error));
        const auto sidecarToken = sidecarRecording.appendWithToken(wirePacket(), QStringLiteral("source"),
            QStringLiteral("main"), receiveNs);
        QVERIFY(sidecarToken.isValid());
        sidecarRecording.stop();
        const QString sidecarRaw = QDir(sidecarDirectory).filePath(
            sidecarToken.sessionId + QStringLiteral(".sqlite"));
        const QString sidecarFile = SimpleHistory::rowObservationFile(
            sidecarDirectory, sidecarToken.sessionId, fingerprint);
        Domain domain;
        domain.key = 1;
        domain.source = QStringLiteral("source");
        domain.channel = QStringLiteral("main");
        domain.clock = QStringLiteral("source|main");
        auto rowStore = openRowSQLite(sidecarFile, true);
        rowStore->initialize(sidecarToken.sessionId, fingerprint, variables, {domain});
        Observation row;
        row.variable = variables.first().key;
        row.timeNs = receiveNs;
        row.receiveNs = receiveNs;
        row.sequence = sidecarToken.sequence;
        row.logical = 1;
        row.ordinal = 2;
        row.domain = domain.key;
        row.raw = Value::unsignedInteger(42);
        row.engineering = row.raw;
        row.quality = DataQuality::Valid;
        row.applicability = TelemetryApplicability::Applicable;
        const std::array<Observation, 1> sidecarRows{row};
        rowStore->append(sidecarRows, sidecarToken.sequence);
        rowStore->markCoverage({variables.first().key},
            Range{sidecarToken.sequence, sidecarToken.sequence}, sidecarToken.sequence);
        QVERIFY(!rowStore->usesCompactBlocks());
        rowStore.reset();

        std::atomic_bool cancel{false};
        auto sidecarRequest = queryRequest(sidecarDirectory, protocol, generation, definition.id, receiveNs);
        QCOMPARE(sidecarRequest.fixedBounds.size(), 1);
        sidecarRequest.root=QDir(sidecarRoot.path()).filePath(QStringLiteral("cache"));
        sidecarRequest.observationRoot=sidecarRequest.root;
        const QString sidecarResult = QDir(sidecarRequest.root).filePath(QStringLiteral("row-sidecar-query.sqlite"));
        const auto sidecarManifest = SimpleHistory::run(sidecarRequest, sidecarResult, cancel);
        QCOMPARE(sidecarManifest.value(QStringLiteral("samples")).toString(), QStringLiteral("1"));
        const auto sidecarSource = sidecarManifest.value(QStringLiteral("sources")).toArray().first().toObject();
        QVERIFY(!sidecarSource.value(QStringLiteral("compact_observations")).toBool());
        const auto sidecarPage = SimpleHistory::page(sidecarResult, 0, 10);
        QCOMPARE(sidecarPage.size(), 1);
        QCOMPARE(sidecarPage.first().toObject().value(QStringLiteral("cells")).toObject()
                     .value(definition.id).toObject().value(QStringLiteral("observation_ordinal")).toInt(), 2);

        QTemporaryDir rawOnlyRoot;
        QVERIFY(rawOnlyRoot.isValid());
        const QString rawOnlyDirectory = QDir(rawOnlyRoot.path()).filePath(QStringLiteral("records"));
        QVERIFY(QDir().mkpath(rawOnlyDirectory));
        HistoryStore rawOnlyRecording;
        QVERIFY2(rawOnlyRecording.start(rawOnlyDirectory, &error, true), qPrintable(error));
        const auto rawOnlyToken = rawOnlyRecording.appendWithToken(wirePacket(), QStringLiteral("source"),
            QStringLiteral("main"), receiveNs);
        QVERIFY(rawOnlyToken.isValid());
        rawOnlyRecording.stop();
        const QString rawOnlyFile = QDir(rawOnlyDirectory).filePath(
            rawOnlyToken.sessionId + QStringLiteral(".sqlite"));
        const auto rawOnlySizeBefore = QFileInfo(rawOnlyFile).size();
        auto rawOnlyRequest = queryRequest(rawOnlyDirectory, protocol, generation, definition.id, receiveNs);
        QCOMPARE(rawOnlyRequest.fixedBounds.size(), 1);
        rawOnlyRequest.root=QDir(rawOnlyRoot.path()).filePath(QStringLiteral("cache"));
        rawOnlyRequest.observationRoot=rawOnlyRequest.root;
        const QString rawOnlyResult = QDir(rawOnlyRequest.root).filePath(QStringLiteral("raw-only-query.sqlite"));
        const auto rawOnlyManifest = SimpleHistory::run(rawOnlyRequest, rawOnlyResult, cancel);
        QCOMPARE(rawOnlyManifest.value(QStringLiteral("samples")).toString(), QStringLiteral("1"));
        const auto repairedFile = QDir(rawOnlyRequest.observationRoot).filePath(
            QStringLiteral(".legacy-observations/") + fingerprint + QLatin1Char('/')
            + rawOnlyToken.sessionId + QStringLiteral(".sqlite"));
        QVERIFY(QFileInfo::exists(repairedFile));
        QVERIFY(QFileInfo::exists(rawOnlyFile));
        QVERIFY(integrityCheck(rawOnlyFile));
        QVERIFY(integrityCheck(repairedFile));
        QCOMPARE(QFileInfo(rawOnlyFile).size(), rawOnlySizeBefore);
        QVERIFY(!QFileInfo::exists(SimpleHistory::rowObservationFile(rawOnlyDirectory,
            rawOnlyToken.sessionId, fingerprint)));
        const auto rawOnlyPage = SimpleHistory::page(rawOnlyResult, 0, 10);
        QCOMPARE(rawOnlyPage.size(), 1);
        const auto rawOnlySample = rawOnlyPage.first().toObject().value(QStringLiteral("cells"))
            .toObject().value(definition.id).toObject();
        QCOMPARE(rawOnlySample.value(QStringLiteral("raw_value")).toString(), QStringLiteral("42"));
        QCOMPARE(rawOnlySample.value(QStringLiteral("observation_ordinal")).toInt(), 0);
        const auto packet = HistoryQuery::rawPacket(rawOnlyDirectory, rawOnlyToken.sessionId,
            rawOnlyToken.sequence, rawOnlyFile);
        auto packetHex=packet.value(QStringLiteral("datagram_hex")).toString();
        packetHex.remove(QLatin1Char(' '));
        QCOMPARE(QByteArray::fromHex(packetHex.toLatin1()), wirePacket());
    }

    void A07_replayAcrossRecordedTimeSegments()
    {
        QTemporaryDir temporary;
        QVERIFY(temporary.isValid());
        const QDir root(temporary.path());
        const QString records = root.filePath(QStringLiteral("records"));
        QVERIFY(QDir().mkpath(records));
        const auto definition = wireDefinition();
        const QVector<TelemetryDefinition> definitions{definition};
        const auto protocol = std::make_shared<HistoryCurrentProtocol>();
        protocol->setCurrent(definitions, wireMetadata());
        const auto generation = protocol->generation();
        const auto key = SimpleHistory::variables(definitions).first().key;
        HistoryStore raw;
        ObservationRecorder typed;
        QObject::connect(&raw, &HistoryStore::rawCommitted, &typed,
                         &ObservationRecorder::rawCommitted, Qt::DirectConnection);
        QString error;
        QVERIFY2(raw.start(records, &error, true), qPrintable(error));
        const auto session = raw.status().value("session_id").toString();
        QVERIFY2(typed.start(records, session, protocol->decodeFingerprint(generation), definitions,
                             generation, &error, raw.recordingFileGuard(), protocol), qPrintable(error));
        constexpr qint64 start = 1700000000000000000LL, interval = 10000000000LL;
        for (int frame = 0; frame < 3; ++frame) {
            auto packet = wirePacket();
            packet[6] = char(42 + frame);
            const auto time = start + frame * interval;
            const auto token = raw.appendWithToken(packet, "source", "main", time);
            QVERIFY(token.isValid());
            typed.packetStarted(token, generation, "source", "main", time, {});
            Observation sample;
            sample.variable = key;
            sample.timeNs = sample.receiveNs = time;
            sample.sequence = token.sequence;
            sample.logical = 1;
            sample.raw = sample.engineering = Value::signedInteger(42 + frame);
            sample.quality = DataQuality::Valid;
            sample.applicability = TelemetryApplicability::Applicable;
            typed.recordFrame(token, generation, 1, time, {sample});
            typed.packetProcessed(token, generation);
        }
        raw.stop();
        typed.stop();
        // Two shorter sessions lie entirely inside the first recording.
        for (const qint64 offset : {2000000000LL, 4000000000LL}) {
            HistoryStore nested;
            QVERIFY2(nested.start(records, &error, false), qPrintable(error));
            QVERIFY(nested.appendWithToken(wirePacket(), "source", "main", start + offset).isValid());
            QVERIFY(nested.appendWithToken(wirePacket(), "source", "main", start + offset + 100000000LL).isValid());
            nested.stop();
        }
        HistoryQueryRequest request;
        request.root = records;
        request.currentProtocol = protocol;
        request.protocolGeneration = generation;
        request.fromNs = start;
        request.toNs = start + 2 * interval;
        request.ids = {definition.id};
        request.fixedBounds = SimpleHistory::recordingBounds(request);
        request.useFixedBounds = true;
        std::atomic_bool cancel{false};
        vtsuite::HistoryReplayService replay;
        const auto opened = replay.open("query", "model", request, {}, {}, root.filePath("cache"), cancel);
        QVERIFY(opened.value("gaps").toArray().isEmpty());
        const auto id = opened.value("replayId").toString();
        const auto valueAt = [&](int frame, const QString& mode) {
            const auto position = replay.seek(id, "model", "query", start + frame * interval,
                                              QStringLiteral("接收时间"), mode, cancel);
            return position.value("values").toArray().first().toObject().value("engineeringValue").toString();
        };
        QCOMPARE(valueAt(0, "jump"), QStringLiteral("42"));
        QCOMPARE(valueAt(2, "forward"), QStringLiteral("44"));
        QCOMPARE(valueAt(1, "backward"), QStringLiteral("43"));
        QVERIFY_EXCEPTION_THROWN(replay.prepare(id, "model", "another-query", cancel), std::exception);
        const auto prepared = replay.prepare(id, "model", "query", cancel);
        QVERIFY(prepared.value("intervalReady").toBool());
        QCOMPARE(prepared.value("queryId").toString(), QStringLiteral("query"));
        QVERIFY_EXCEPTION_THROWN(replay.close(id, "model", "another-query"), std::exception);
        QCOMPARE(valueAt(0, "jump"), QStringLiteral("42"));
        const auto closed = replay.close(id, "model", "query");
        QCOMPARE(closed.value("queryId").toString(), QStringLiteral("query"));
        QVERIFY(closed.value("closed").toBool());
    }

    void A03_writerLockCancellationAndShutdownDrain()
    {
        QTemporaryDir temporary;
        QVERIFY(temporary.isValid());
        const QString recordingDirectory = QDir(temporary.path()).filePath(QStringLiteral("records"));
        QVERIFY(QDir().mkpath(recordingDirectory));

        HistoryStore raw;
        QString error;
        QVERIFY2(raw.start(recordingDirectory, &error, true), qPrintable(error));
        const auto definition = sampleDefinition();
        const QVector<TelemetryDefinition> definitions{definition};
        const auto variables = SimpleHistory::variables(definitions);
        const auto protocol = std::make_shared<HistoryCurrentProtocol>();
        protocol->setCurrent(definitions, {});
        const auto generation = protocol->generation();
        const QString fingerprint = protocol->decodeFingerprint(generation);
        ObservationRecorder typed;
        QObject::connect(&raw, &HistoryStore::rawCommitted, &typed,
            &ObservationRecorder::rawCommitted, Qt::DirectConnection);
        const QString session = raw.status().value(QStringLiteral("session_id")).toString();
        QVERIFY2(typed.start(recordingDirectory, session, fingerprint, definitions, generation, &error,
            raw.recordingFileGuard(), protocol), qPrintable(error));
        const QString rawFile = QDir(recordingDirectory).filePath(
            raw.status().value(QStringLiteral("session_id")).toString() + QStringLiteral(".sqlite"));
        HistorySql::Connection blocker(rawFile, false, QStringLiteral("test-writer-lock"));
        QVERIFY(HistorySql::sql(blocker.db, QStringLiteral("BEGIN IMMEDIATE")).isActive());

        const auto token = raw.appendWithToken(QByteArray::fromHex("2A"), QStringLiteral("source"),
                                               QStringLiteral("main"), 1700000000000000000LL,
                                               QStringLiteral("epoch-a"));
        QVERIFY(token.isValid());
        typed.packetStarted(token, generation, QStringLiteral("source"), QStringLiteral("main"),
            1700000000000000000LL, QStringLiteral("epoch-a"));
        Observation observation;
        observation.variable = variables.first().key;
        observation.timeNs = 1700000000000000000LL;
        observation.receiveNs = observation.timeNs;
        observation.sequence = token.sequence;
        observation.logical = 1;
        observation.ordinal = 4;
        observation.raw = Value::signedInteger(42);
        observation.engineering = observation.raw;
        observation.quality = DataQuality::Valid;
        observation.applicability = TelemetryApplicability::Applicable;
        typed.recordFrame(token, generation, 1, observation.timeNs, {observation});
        typed.packetProcessed(token, generation);
        QTRY_VERIFY_WITH_TIMEOUT(raw.status().value(QStringLiteral("busy_retry_count")).toString().toLongLong() > 0,
                                 6500);
        QCOMPARE(typed.status().value(QStringLiteral("coverage_upper")).toString(), QStringLiteral("0"));
        QVERIFY(HistorySql::sql(blocker.db, QStringLiteral("ROLLBACK")).isActive());
        QTRY_COMPARE_WITH_TIMEOUT(raw.status().value(QStringLiteral("committed")).toString().toLongLong(), 1,
                                  5000);
        const auto counter=[&](const QString& name) { return typed.status().value(name).toString().toLongLong(); };
        QTRY_COMPARE_WITH_TIMEOUT(counter("finalized_upper"),1,5000);
        const QString sidecar = SimpleHistory::rowObservationFile(recordingDirectory, session, fingerprint);
        {
            // Stall only the active observation writer. A second packet has a
            // batch in flight while packets 3-5 can still be converted.
            const QDir parts(sidecar+".parts");
            auto hot=parts.entryList({"*.sqlite"},QDir::Files);
            hot.removeAll("archive.sqlite");
            QCOMPARE(hot.size(),1);
            HistorySql::Connection hotBlocker(parts.filePath(hot.first()),false,QStringLiteral("hot-writer-lock"));
            QVERIFY(HistorySql::sql(hotBlocker.db,QStringLiteral("BEGIN IMMEDIATE")).isActive());
            for (int seq=2;seq<=5;++seq) {
                const qint64 ns=observation.timeNs+seq;
                const auto next=raw.appendWithToken(QByteArray::fromHex("2A"),"source","main",ns,"epoch-a");
                QVERIFY(next.isValid());
                QCOMPARE(next.sequence,seq);
                typed.packetStarted(next,generation,"source","main",ns,"epoch-a");
                auto point=observation;
                point.timeNs=point.receiveNs=ns;
                point.sequence=next.sequence;
                typed.recordFrame(next,generation,1,ns,{point});
                typed.packetProcessed(next,generation);
                if (seq==2) {
                    QTRY_COMPARE_WITH_TIMEOUT(counter("in_flight_batch_rows"),1,5000);
                }
            }
            QTRY_COMPARE_WITH_TIMEOUT(counter("processed_upper"),5,2000);
            QCOMPARE(counter("converted_rows"),5);
            QCOMPARE(counter("finalized_upper"),1);
            QCOMPARE(counter("stored_rows"),1);
            QVERIFY(HistorySql::sql(hotBlocker.db,QStringLiteral("ROLLBACK")).isActive());
        }
        QTRY_COMPARE_WITH_TIMEOUT(counter("finalized_upper"),5,5000);
        raw.stop();
        typed.stop();
        const auto rawStatus = raw.status();
        const auto typedStatus = typed.status();
        QCOMPARE(rawStatus.value(QStringLiteral("accepted")).toString(), QStringLiteral("5"));
        QCOMPARE(rawStatus.value(QStringLiteral("committed")).toString(), QStringLiteral("5"));
        QCOMPARE(typedStatus.value(QStringLiteral("coverage_upper")).toString(), QStringLiteral("5"));
        QCOMPARE(typedStatus.value(QStringLiteral("stored_rows")).toString(), QStringLiteral("5"));
        QVERIFY(integrityCheck(rawFile));
        QVERIFY(integrityCheck(sidecar));

        const QString databaseFile = QDir(temporary.path()).filePath(QStringLiteral("cancel.sqlite"));
        HistorySql::Connection database(databaseFile, false, QStringLiteral("test-cancellation"));
        std::atomic_bool cancel{false};
        bool interrupted = false;
        QString nativeError;
        quint64 progressChecks = 0;
        {
            HistorySqliteCancellation cancellation(database.db, cancel);
            std::thread cancelThread([&cancel] {
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
                cancel.store(true, std::memory_order_relaxed);
            });
            QSqlQuery query(database.db);
            interrupted = !query.exec(QStringLiteral(
                "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) "
                "SELECT sum(x) FROM n"));
            nativeError = query.lastError().nativeErrorCode();
            progressChecks = cancellation.checks();
            cancelThread.join();
        }
        QVERIFY(interrupted);
        QCOMPARE(nativeError, QStringLiteral("9"));
        QVERIFY(progressChecks > 0);
        QSqlQuery afterCancellation(database.db);
        QVERIFY2(afterCancellation.exec(QStringLiteral("SELECT 1")),
                 qPrintable(afterCancellation.lastError().text()));
        QVERIFY(afterCancellation.next());
        QCOMPARE(afterCancellation.value(0).toInt(), 1);
        QVERIFY(integrityCheck(databaseFile));
    }
};

QTEST_GUILESS_MAIN(HistorySqliteCoreTests)
#include "test_history_sqlite_core.moc"
