#include "ShardArchive.h"
#include "CompactObservationCodec.h"
#include "CompactObservationData.h"
#include "history/HistorySql.h"

#include <algorithm>
#include <tuple>
#include <utility>

namespace VtmHistory {
namespace {

bool next(QSqlQuery& q)
{
    if (q.next()) return true;
    if (q.lastError().isValid()) HistorySql::fail(q.lastError(),q,QStringLiteral("step"));
    return false;
}

bool matchesBound(const QVariant& value,const std::optional<qint64>& expected)
{
    return expected ? !value.isNull() && value.toLongLong()==*expected : value.isNull();
}

// Verify the actual cold rows, including the envelopes used for clipping queries
// and the summary used for plotting. Compare full typed observations, not doubles.
void writeVerified(QSqlDatabase& db,QVector<Observation>& rows,const QSet<qint64>& states)
{
    if (rows.isEmpty()) return;
    const auto blocks=CompactObservationData::packLimited(
        std::span(rows.constData(),size_t(rows.size())),states,512);
    qint64 previousId=0;
    {
        auto high=HistorySql::sql(db,QStringLiteral("SELECT block_id FROM compact_block ORDER BY block_id DESC LIMIT 1"));
        if (next(high)) previousId=high.value(0).toLongLong();
    }
    qint64 inserted=0,bytes=0;
    CompactObservationData::write(db,blocks,inserted,bytes);
    if (inserted!=rows.size()) HistorySql::fail(QStringLiteral("Incorrect archive sample count"));

    QSqlQuery actual(db);
    actual.setForwardOnly(true);
    HistorySql::prepare(actual,QStringLiteral(
        "SELECT variable_key,domain_key,time_cell,first_time,last_time,first_production,last_production,"
        "first_sequence,last_sequence,samples,summary,payload FROM compact_block WHERE block_id>? ORDER BY block_id"));
    actual.addBindValue(previousId);
    HistorySql::exec(actual);
    QVector<Observation> decoded;
    decoded.reserve(rows.size());
    for (const auto& block:blocks) {
        if (!next(actual) || actual.value(0).toLongLong()!=block.variable ||
            actual.value(1).toLongLong()!=block.domain || actual.value(2).toLongLong()!=block.cell ||
            actual.value(3).toLongLong()!=block.firstTime || actual.value(4).toLongLong()!=block.lastTime ||
            !matchesBound(actual.value(5),block.firstProduction) ||
            !matchesBound(actual.value(6),block.lastProduction) ||
            actual.value(7).toLongLong()!=block.firstSequence || actual.value(8).toLongLong()!=block.lastSequence ||
            actual.value(9).toLongLong()!=block.samples || actual.value(10).toByteArray()!=block.summary ||
            actual.value(11).toByteArray()!=block.payload)
            HistorySql::fail(QStringLiteral("Archive block verification failed"));
        decoded.append(CompactObservationCodec::decode(actual.value(11).toByteArray()));
    }
    if (next(actual)) HistorySql::fail(QStringLiteral("Unexpected additional archive block"));
    const auto less=[](const Observation& a,const Observation& b) {
        return std::tie(a.variable,a.domain,a.timeNs,a.sequence,a.logical,a.ordinal)
             < std::tie(b.variable,b.domain,b.timeNs,b.sequence,b.logical,b.ordinal);
    };
    std::sort(rows.begin(),rows.end(),less);
    std::sort(decoded.begin(),decoded.end(),less);
    if (rows!=decoded) HistorySql::fail(QStringLiteral("Archive sample verification failed"));
    rows.clear();
}

void copyBlocks(QSqlDatabase& hot,QSqlDatabase& cold,qint64 first,qint64 last,
                const QSet<qint64>& states,qint64 expected)
{
    // Follow the existing index so SQLite never sorts all the payloads.
    // A dense variable can span multiple batches. The reader merges overlapping
    // envelopes in identity order, even across a clock reversal.
    QSqlQuery source(hot);
    source.setForwardOnly(true);
    HistorySql::prepare(source,QStringLiteral(
        "SELECT time_cell,variable_key,domain_key,samples,payload FROM compact_block "
        "INDEXED BY compact_block_time ORDER BY time_cell,variable_key,first_time,block_id"));
    HistorySql::exec(source);
    QVector<Observation> pending;
    qint64 seen=0,arrays=0,previousCell=0,previousVariable=0;
    while (next(source)) {
        const auto cell=source.value(0).toLongLong();
        const auto variable=source.value(1).toLongLong();
        const auto domain=source.value(2).toLongLong();
        if (pending.size()>=8192 || arrays>=2*1024*1024 ||
            (pending.size()>=4096 && (previousCell!=cell || previousVariable!=variable))) {
            writeVerified(cold,pending,states);
            arrays=0;
        }
        previousCell=cell;
        previousVariable=variable;
        auto part=CompactObservationCodec::decode(source.value(4).toByteArray());
        if (part.size()!=source.value(3).toLongLong() || part.size()>expected-seen)
            HistorySql::fail(QStringLiteral("Invalid sealed block sample count"));
        for (const auto& row:std::as_const(part)) {
            if (row.variable!=variable || row.domain!=domain || row.sequence<first || row.sequence>last)
                HistorySql::fail(QStringLiteral("Sample outside sealed shard bounds"));
            arrays+=row.raw.array.size()+row.engineering.array.size();
        }
        seen+=part.size();
        pending.append(std::move(part));
    }
    if (seen!=expected) HistorySql::fail(QStringLiteral("Sealed shard is incomplete"));
    writeVerified(cold,pending,states);
}

bool published(QSqlDatabase& db,qint64 id,qint64 first,qint64 last,qint64 samples)
{
    QSqlQuery q(db);
    HistorySql::prepare(q,QStringLiteral(
        "SELECT first_sequence,last_sequence,samples FROM archived_shard WHERE id=?"));
    q.addBindValue(id);
    HistorySql::exec(q);
    if (!next(q)) return false;
    if (q.value(0).toLongLong()!=first || q.value(1).toLongLong()!=last || q.value(2).toLongLong()!=samples)
        HistorySql::fail(QStringLiteral("Conflicting archive publication"));
    return true;
}

void checkFrontier(QSqlDatabase& db,qint64 id,qint64 first)
{
    // This schema has no triggers. A later insert must not be able to
    // mutate a previously verified batch or alter the publication ledger.
    auto triggers=HistorySql::sql(db,QStringLiteral(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND lower(tbl_name) IN ('compact_block','archived_shard') "
        "UNION ALL SELECT 1 FROM sqlite_temp_master WHERE type='trigger' AND lower(tbl_name) IN ('compact_block','archived_shard') LIMIT 1"));
    if (next(triggers)) HistorySql::fail(QStringLiteral("Unexpected trigger in observation archive"));
    auto tail=HistorySql::sql(db,QStringLiteral("SELECT id,last_sequence FROM archived_shard ORDER BY id DESC LIMIT 1"));
    if (next(tail) ? (tail.value(0).toLongLong()!=id-1 || tail.value(1).toLongLong()!=first-1)
                   : (id!=1 || first!=1))
        HistorySql::fail(QStringLiteral("Noncontiguous archive publication"));
    QSqlQuery overlap(db);
    HistorySql::prepare(overlap,QStringLiteral("SELECT 1 FROM compact_block WHERE last_sequence>=? LIMIT 1"));
    overlap.addBindValue(first);
    HistorySql::exec(overlap);
    if (next(overlap)) HistorySql::fail(QStringLiteral("Unpublished blocks already present in archive"));
}

} // namespace

void archiveSealedShard(QSqlDatabase& hot,QSqlDatabase& cold,qint64 shardId,
                        qint64 firstSequence,qint64 lastSequence,
                        const QSet<qint64>& states,qint64 expectedSamples)
{
    if (shardId<1 || firstSequence<1 || lastSequence<firstSequence || expectedSamples<0)
        HistorySql::fail(QStringLiteral("Invalid sealed shard bounds"));
    HistorySql::sql(cold,QStringLiteral("BEGIN IMMEDIATE"));
    try {
        // Only this database commits. An interrupted handoff can be retried
        // after restart without inserting any sample twice.
        if (!published(cold,shardId,firstSequence,lastSequence,expectedSamples)) {
            checkFrontier(cold,shardId,firstSequence);
            copyBlocks(hot,cold,firstSequence,lastSequence,states,expectedSamples);
            QSqlQuery publish(cold);
            HistorySql::prepare(publish,QStringLiteral(
                "INSERT INTO archived_shard(id,first_sequence,last_sequence,samples) VALUES(?,?,?,?)"));
            publish.addBindValue(shardId);
            publish.addBindValue(firstSequence);
            publish.addBindValue(lastSequence);
            publish.addBindValue(expectedSamples);
            HistorySql::exec(publish);
            if (publish.numRowsAffected()!=1 || !published(cold,shardId,firstSequence,lastSequence,expectedSamples))
                HistorySql::fail(QStringLiteral("Archive publication verification failed"));
        }
        if (!cold.commit()) HistorySql::fail(cold.lastError(),cold,QStringLiteral("COMMIT"),QStringLiteral("exec"));
    } catch (...) {
        HistorySql::rollbackOrFail(cold);
        throw;
    }
}

} // namespace VtmHistory
