#include "CompactObservationData.h"

#include "CompactObservationCodec.h"
#include "ObservationReducer.h"
#include "StateTransitionCore.h"
#include "history/HistorySql.h"
#include "history/HistorySqliteCancellation.h"
#include "../../../third_party/qt_sqlite_6_11_1/vtm_sqlite_batch.h"
#include <QLibrary>
#include <exception>

#include <QElapsedTimer>
#include <QHash>
#include <QSet>
#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <map>
#include <queue>
#include <tuple>
#include <utility>

namespace VtmHistory::CompactObservationData {
namespace {
constexpr qint64 cellWidth = 60'000'000'000LL;
constexpr int cursorBatchSize = 256;
using Identity = std::tuple<qint64,int,qint64,int>;

qint64 floorDiv(qint64 value, qint64 positiveDivisor)
{
    return value / positiveDivisor - (value % positiveDivisor < 0 ? 1 : 0);
}

Identity identity(const Observation& row)
{
    return {row.sequence,row.logical,row.variable,row.ordinal};
}

qint64 orderTime(const Observation& row, bool production)
{
    return production ? row.productionNs.value_or(0) : row.timeNs;
}

auto orderKey(const Observation& row, bool production)
{
    return std::tuple{orderTime(row,production),row.sequence,row.logical,row.ordinal,row.variable};
}

bool included(const Observation& row, const ReadRequest& request)
{
    if (row.sequence > request.upperSequence || row.sequence <= request.lowerSequenceExclusive ||
        (!request.domains.isEmpty() && !request.domains.contains(row.domain)) ||
        (request.productionTime && !row.productionNs)) return false;
    const auto time = orderTime(row,request.productionTime);
    if (request.timeRanges.isEmpty()) return time >= request.fromNs && time <= request.toNs;
    return std::any_of(request.timeRanges.cbegin(),request.timeRanges.cend(),[&](auto range) {
        return time >= range.fromNs && time <= range.toNs;
    });
}

bool beyond(const Observation& row, const ObservationPageKey& key, bool production,
            bool reverse, PageBoundary boundary)
{
    const qint64 time = orderTime(row,production);
    if (time != key.timeNs) return reverse ? time < key.timeNs : time > key.timeNs;
    if (boundary == PageBoundary::IncludeEqualTime) return true;
    const auto order = std::pair{row.sequence,row.logical};
    const auto previous = std::pair{key.sequence,key.logical};
    if (order != previous) return reverse ? order < previous : order > previous;
    if (boundary == PageBoundary::IncludeEqualFrame) return true;
    return reverse ? row.ordinal < key.ordinal.value_or(0) : row.ordinal > key.ordinal.value_or(0);
}

void addPlaceholders(QString& sql, qsizetype count, const QString& column)
{
    QStringList placeholders;
    for (qsizetype i=0; i<count; ++i) placeholders.append(QStringLiteral("?"));
    sql += QStringLiteral(" AND %1 IN (%2)").arg(column,placeholders.join(QLatin1Char(',')));
}

void selectBlocks(QSqlQuery& query, const ReadRequest& request, const QString& fields,
                  const QString& order = {})
{
    QString sql = QStringLiteral("SELECT %1 FROM compact_block").arg(fields);
    if (!request.productionTime) sql += QStringLiteral(" INDEXED BY compact_block_time");
    sql += QStringLiteral(" WHERE first_sequence<=? AND last_sequence>? ");
    addPlaceholders(sql, request.variables.size(), QStringLiteral("variable_key"));
    sql += QLatin1Char(' ');
    const QString first = request.productionTime ? QStringLiteral("first_production") : QStringLiteral("first_time");
    const QString last = request.productionTime ? QStringLiteral("last_production") : QStringLiteral("last_time");
    const auto firstCell=floorDiv(request.fromNs,cellWidth), lastCell=floorDiv(request.toNs,cellWidth);
    if (!request.productionTime) {
        if (firstCell==lastCell) sql += QStringLiteral("AND time_cell=? ");
        else {
            // The first key is the time cell: ingestion dirties a small
            // adjacent part of the index even with thousands of variables.
            // Visit only occupied cells and seek to the requested variable
            // within each cell, including sessions with large idle gaps.
            sql += QStringLiteral("AND time_cell IN (WITH RECURSIVE cells(k) AS ("
                "SELECT MIN(time_cell) FROM compact_block INDEXED BY compact_block_time WHERE time_cell>=? AND time_cell<=? "
                "UNION ALL SELECT (SELECT MIN(time_cell) FROM compact_block INDEXED BY compact_block_time "
                "WHERE time_cell>cells.k AND time_cell<=?) FROM cells WHERE k IS NOT NULL) "
                "SELECT k FROM cells WHERE k IS NOT NULL) ");
        }
    }
    sql += QStringLiteral("AND %1<=? AND %2>=?").arg(first,last);
    if (!request.domains.isEmpty())
        addPlaceholders(sql,request.domains.size(),QStringLiteral("domain_key"));
    sql += order;
    query.setForwardOnly(true);
    query.prepare(sql);
    query.addBindValue(request.upperSequence);
    query.addBindValue(request.lowerSequenceExclusive);
    for (const auto variable : request.variables) query.addBindValue(variable);
    if (!request.productionTime) {
        query.addBindValue(firstCell);
        if (firstCell!=lastCell) {
            query.addBindValue(lastCell);
            query.addBindValue(lastCell);
        }
    }
    query.addBindValue(request.toNs);
    query.addBindValue(request.fromNs);
    for (const auto domain:request.domains) query.addBindValue(domain);
    HistorySql::exec(query);
}

void checkQuery(const QSqlQuery& query)
{
    if (query.lastError().isValid())
        HistorySql::fail(query.lastError(),query,QStringLiteral("step"));
}

bool validRequest(const ReadRequest& request)
{
    return !request.variables.isEmpty() && request.fromNs<=request.toNs &&
        request.upperSequence>request.lowerSequenceExclusive;
}

class VariableCursor {
public:
    VariableCursor(QSqlDatabase& db, ReadRequest request, bool reverse,
        std::optional<ObservationPageKey> after, PageBoundary boundary, const std::atomic_bool* cancel)
        : query_(db), request_(std::move(request)), reverse_(reverse), after_(after), boundary_(boundary),
          cancel_(cancel), active_(Compare{request_.productionTime,reverse})
    {
        if (!validRequest(request_)) return;
        const auto edge = request_.productionTime
            ? (reverse ? QStringLiteral("last_production") : QStringLiteral("first_production"))
            : (reverse ? QStringLiteral("last_time") : QStringLiteral("first_time"));
        QString order=QStringLiteral(" ORDER BY ");
        if (!request_.productionTime) order += reverse ? QStringLiteral("time_cell DESC,") : QStringLiteral("time_cell,");
        order += edge + (reverse ? QStringLiteral(" DESC") : QStringLiteral(" ASC"));
        selectBlocks(query_,request_,edge+QStringLiteral(",payload"),order);
        advanceBlock();
    }

    std::optional<Observation> next()
    {
        while (!cancel_ || !cancel_->load(std::memory_order_relaxed)) {
            // Before returning a row, activate every block whose lower (or
            // upper) envelope might contain an earlier row in this direction.
            while (hasBlock_ && (active_.empty() ||
                    (reverse_ ? edge_ >= orderTime(active_.top().head,request_.productionTime)
                              : edge_ <= orderTime(active_.top().head,request_.productionTime)))) {
                auto rows=CompactObservationCodec::decode(query_.value(1).toByteArray());
                const auto comparator=[&](const Observation& a,const Observation& b) {
                    return orderKey(a,request_.productionTime)<orderKey(b,request_.productionTime);
                };
                if (request_.productionTime) std::sort(rows.begin(),rows.end(),comparator);
                if (!reverse_) std::reverse(rows.begin(),rows.end());
                auto storage=std::make_shared<const QVector<Observation>>(std::move(rows));
                Batch batch{std::move(storage),0,{}};
                batch.remaining=batch.rows->size();
                if (advanceRow(batch)) active_.push(std::move(batch));
                advanceBlock();
                if (cancel_ && cancel_->load(std::memory_order_relaxed)) return {};
            }
            if (active_.empty()) return {};
            Batch batch=active_.top();
            active_.pop();
            Observation row=std::move(batch.head);
            if (advanceRow(batch)) active_.push(std::move(batch));
            return row;
        }
        return {};
    }

private:
    struct Batch { std::shared_ptr<const QVector<Observation>> rows; qsizetype remaining; Observation head; };
    struct Compare {
        bool production,reverse;
        bool operator()(const Batch& a,const Batch& b) const {
            const auto left=orderKey(a.head,production), right=orderKey(b.head,production);
            return reverse ? left<right : left>right;
        }
    };

    void advanceBlock()
    {
        hasBlock_=query_.next();
        if (hasBlock_) edge_=query_.value(0).toLongLong();
        else checkQuery(query_);
    }

    bool advanceRow(Batch& batch) const
    {
        while (batch.remaining) {
            const auto& row=batch.rows->at(--batch.remaining);
            if (included(row,request_) && (!after_ || beyond(row,*after_,request_.productionTime,reverse_,boundary_))) {
                batch.head=row;
                return true;
            }
        }
        return false;
    }

    QSqlQuery query_;
    ReadRequest request_;
    bool reverse_,hasBlock_=false;
    qint64 edge_=0;
    std::optional<ObservationPageKey> after_;
    PageBoundary boundary_;
    const std::atomic_bool* cancel_;
    std::priority_queue<Batch,std::vector<Batch>,Compare> active_;
};

class MergedCursor final : public ObservationCursor {
public:
    MergedCursor(QSqlDatabase& db, const ReadRequest& request, PageDirection dir,
        std::optional<ObservationPageKey> after, PageBoundary boundary, const std::atomic_bool* cancel)
        : heads_(Compare{request.productionTime,dir==PageDirection::Reverse})
    {
        if (!validRequest(request)) return;
        QSet<qint64> seen;
        for (const auto key:request.variables) {
            if (seen.contains(key)) continue;
            seen.insert(key);
            auto scoped=request;
            scoped.variables={key};
            if (after) {
                if (dir==PageDirection::Forward) scoped.fromNs=qMax(scoped.fromNs,after->timeNs);
                else scoped.toNs=qMin(scoped.toNs,after->timeNs);
            }
            auto stream=std::make_unique<VariableCursor>(db,std::move(scoped),dir==PageDirection::Reverse,after,boundary,cancel);
            if (auto row=stream->next()) {
                heads_.push({streams_.size(),std::move(*row)});
                streams_.push_back(std::move(stream));
            }
        }
    }

    QVector<Observation> next(int limit) override
    {
        QVector<Observation> rows;
        rows.reserve(qMin(qMax(0,limit),cursorBatchSize));
        while (rows.size()<limit && !heads_.empty()) {
            auto head=heads_.top();
            heads_.pop();
            rows.append(std::move(head.row));
            if (auto next=streams_[head.stream]->next()) heads_.push({head.stream,std::move(*next)});
        }
        return rows;
    }

private:
    struct Head { size_t stream; Observation row; };
    struct Compare {
        bool production,reverse;
        bool operator()(const Head& a,const Head& b) const {
            const auto left=orderKey(a.row,production), right=orderKey(b.row,production);
            return reverse ? left<right : left>right;
        }
    };
    std::vector<std::unique_ptr<VariableCursor>> streams_;
    std::priority_queue<Head,std::vector<Head>,Compare> heads_;
};

QByteArray makeSummary(std::span<const Observation> rows,bool state)
{
    if (rows.size()<8) return {};
    const auto& first=rows.front();
    if (state) {
        // Every real state transition and both endpoints stay represented.
        // When status changes or a code is not a raw integer, downstream
        // must see the complete typed samples.
        QVector<Observation> representatives{first};
        const auto integer=[](const Observation& row){
            return row.raw.kind==ValueKind::Signed || row.raw.kind==ValueKind::Unsigned;
        };
        for (const auto& row:rows) {
            if (!integer(row) || row.quality!=DataQuality::Valid ||
                row.applicability!=first.applicability ||
                row.applicability==TelemetryApplicability::NotApplicable) return {};
            if (StateTransitionCore::compareValues(row.raw,representatives.last().raw)!=0)
                representatives.append(row);
            if (size_t(representatives.size())>rows.size()/3) return {};
        }
        if (identity(representatives.last())!=identity(rows.back())) representatives.append(rows.back());
        return CompactObservationCodec::encode(std::span(representatives.constData(),size_t(representatives.size())),false);
    }
    const Observation* minRaw=&first;
    const Observation* maxRaw=&first;
    const Observation* minEngineering=&first;
    const Observation* maxEngineering=&first;
    for (const auto& row:rows) {
        if (row.quality!=DataQuality::Valid || row.applicability!=first.applicability ||
            row.applicability==TelemetryApplicability::NotApplicable ||
            !StateTransitionCore::isComparableValue(row.raw) ||
            !StateTransitionCore::isComparableValue(row.engineering)) return {};
        if (StateTransitionCore::compareValues(row.raw,minRaw->raw)<0) minRaw=&row;
        if (StateTransitionCore::compareValues(row.raw,maxRaw->raw)>0) maxRaw=&row;
        if (StateTransitionCore::compareValues(row.engineering,minEngineering->engineering)<0) minEngineering=&row;
        if (StateTransitionCore::compareValues(row.engineering,maxEngineering->engineering)>0) maxEngineering=&row;
    }
    std::array<const Observation*,6> selected{&first,&rows.back(),minRaw,maxRaw,minEngineering,maxEngineering};
    std::sort(selected.begin(),selected.end());
    QVector<Observation> samples;
    const Observation* previous=nullptr;
    for (const auto* row:selected) {
        if (row!=previous) samples.append(*row);
        previous=row;
    }
    return CompactObservationCodec::encode(std::span(samples.constData(),size_t(samples.size())),false);
}
}

void create(QSqlDatabase& db)
{
    HistorySql::sql(db,QStringLiteral(
        "CREATE TABLE compact_block(block_id INTEGER PRIMARY KEY, variable_key INTEGER NOT NULL,"
        "domain_key INTEGER NOT NULL,time_cell INTEGER NOT NULL,first_time INTEGER NOT NULL,last_time INTEGER NOT NULL,"
        "first_production INTEGER,last_production INTEGER,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,"
        "samples INTEGER NOT NULL,"
        "summary BLOB,payload BLOB NOT NULL)"));
    HistorySql::sql(db,QStringLiteral(
        "CREATE INDEX compact_block_time ON compact_block(time_cell,variable_key,first_time)"));
    HistorySql::sql(db,QStringLiteral(
        "CREATE INDEX compact_block_sequence ON compact_block(last_sequence,variable_key)"));
}

QVector<Block> packSegments(std::span<const std::span<const Observation>> parts,const QSet<qint64>& stateVariables,qsizetype maxSamples,bool compress)
{
    // The caller pins the input segments. Sort references and materialize
    // only one codec-sized block at a time, never a second full write batch.
    std::map<std::tuple<qint64,qint64,qint64>,QVector<const Observation*>> groups;
    for (auto rows:parts) for (const auto& row:rows) groups[{row.variable,row.domain,floorDiv(row.timeNs,cellWidth)}].append(&row);
    QVector<Block> blocks;
    blocks.reserve(qsizetype(groups.size()));
    QVector<Observation> scratch;
    scratch.reserve(maxSamples);
    for (auto& [key,group]:groups) {
        std::sort(group.begin(),group.end(),[](const auto* a,const auto* b){return orderKey(*a,false)<orderKey(*b,false);});
        for (qsizetype pos=0;pos<group.size();) {
            const auto& first=*group[pos];
            Block block;
            std::tie(block.variable,block.domain,block.cell)=key;
            block.firstTime=first.timeNs;
            block.firstSequence=block.lastSequence=first.sequence;
            qsizetype end=pos,payloadBytes=0;
            while (end<group.size() && end-pos<maxSamples) {
                const auto& row=*group[end];
                const auto bytes=64+row.raw.array.size()+row.engineering.array.size();
                if (end>pos && payloadBytes+bytes>CompactObservationCodec::targetPayloadBytes) break;
                payloadBytes+=bytes;
                block.lastTime=row.timeNs;
                block.firstSequence=qMin(block.firstSequence,row.sequence);
                block.lastSequence=qMax(block.lastSequence,row.sequence);
                if (row.productionNs) {
                    block.firstProduction=qMin(block.firstProduction.value_or(*row.productionNs),*row.productionNs);
                    block.lastProduction=qMax(block.lastProduction.value_or(*row.productionNs),*row.productionNs);
                }
                ++end;
            }
            std::span<const Observation> selected(&first,1);
            if (end-pos>1) {
                scratch.clear();
                for (auto i=pos;i<end;++i) scratch.append(*group[i]);
                selected={scratch.constData(),size_t(scratch.size())};
            }
            block.samples=end-pos;
            block.payload=CompactObservationCodec::encode(selected,compress);
            if (compress) block.summary=makeSummary(selected,stateVariables.contains(first.variable));
            blocks.append(std::move(block));
            pos=end;
        }
    }
    std::sort(blocks.begin(),blocks.end(),[](const Block& a,const Block& b){
        return std::tie(a.cell,a.variable,a.firstTime,a.domain,a.firstSequence) <
               std::tie(b.cell,b.variable,b.firstTime,b.domain,b.firstSequence);
    });
    return blocks;
}

QVector<Block> packLimited(std::span<const Observation> rows,const QSet<qint64>& states,qsizetype maxSamples)
{
    return packSegments(std::span(&rows,1),states,maxSamples);
}

QVector<Block> pack(std::span<const Observation> rows,const QSet<qint64>& stateVariables)
{
    return packLimited(rows,stateVariables,CompactObservationCodec::maxSamples);
}

void write(QSqlDatabase& db, const QVector<Block>& blocks, qint64& inserted, qint64& bytes)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral(
        "INSERT INTO compact_block(variable_key,domain_key,time_cell,first_time,last_time,first_production,"
        "last_production,first_sequence,last_sequence,samples,summary,payload)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"));
    for (const auto& block:blocks) {
        query.bindValue(0,block.variable);
        query.bindValue(1,block.domain);
        query.bindValue(2,block.cell);
        query.bindValue(3,block.firstTime);
        query.bindValue(4,block.lastTime);
        query.bindValue(5,block.firstProduction ? QVariant(*block.firstProduction) : QVariant{});
        query.bindValue(6,block.lastProduction ? QVariant(*block.lastProduction) : QVariant{});
        query.bindValue(7,block.firstSequence);
        query.bindValue(8,block.lastSequence);
        query.bindValue(9,block.samples);
        query.bindValue(10,block.summary);
        query.bindValue(11,block.payload);
        HistorySql::exec(query);
        if (query.numRowsAffected()!=1)
            HistorySql::fail(QStringLiteral("Compact observation block was not written"));
        query.finish();
        inserted+=block.samples;
        bytes+=block.payload.size()+block.summary.size();
    }
}

// Keep the live commit cadence: this is a pointer to durable rows, never a
// buffer of uncommitted data. Bound the repack work even on dense streams.
bool RecentBlocks::due() const
{
    return batches>=32 || samples>=98304 || lastId-firstId>=32767 || bytes>=4*1024*1024;
}

void RecentBlocks::record(qint64 last,qint64 count,qint64 rows,qint64 storageBytes)
{
    const qint64 first=last-count+1;
    if (first!=lastId+1) *this={};
    if (!batches) firstId=first;
    lastId=last;
    ++batches;
    samples+=rows;
    bytes+=storageBytes;
}

QVector<Block> RecentBlocks::repack(QSqlDatabase& db,const QSet<qint64>& states) const
{
    if (batches<2 || bytes>8*1024*1024 || samples>160000) return {};
    const qint64 count=lastId-firstId+1;
    // Already dense enough. In particular, don't fragment long blocks from replay.
    if (samples>=count*16) return {};
    QVector<Observation> rows;
    rows.reserve(samples);
    QSqlQuery q(db);
    q.setForwardOnly(true);
    HistorySql::prepare(q,QStringLiteral(
        "SELECT block_id,samples,payload FROM compact_block WHERE block_id BETWEEN ? AND ? ORDER BY block_id"));
    q.addBindValue(firstId);
    q.addBindValue(lastId);
    HistorySql::exec(q);
    qint64 expected=firstId;
    qint64 arrayBytes=0;
    while (q.next()) {
        if (q.value(0).toLongLong()!=expected++) return {};
        auto part=CompactObservationCodec::decode(q.value(2).toByteArray());
        if (part.size()!=q.value(1).toLongLong() || part.size()>samples-rows.size()) return {};
        // Highly compressible arrays can be much larger than the encoded run.
        for (const auto& row:std::as_const(part))
            arrayBytes+=row.raw.array.size()+row.engineering.array.size();
        if (arrayBytes>8*1024*1024) return {};
        rows.append(std::move(part));
    }
    checkQuery(q);
    if (expected!=lastId+1 || rows.size()!=samples) return {};
    // Keep a bounded amount of decoding for a narrowly clipped time range.
    auto result=packLimited(rows,states,64);
    if (result.size()*4>count*3) return {};
    qint64 packed=0;
    for (const auto& block:result) packed+=block.payload.size()+block.summary.size();
    if (packed>=bytes) return {};
    return result;
}

void RecentBlocks::replace(QSqlDatabase& db,const QVector<Block>& blocks) const
{
    // Called with the exclusive writer lease and inside one IMMEDIATE transaction.
    // Only the physical representation changes. Never touch coverage or coverage gaps.
    QSqlQuery q(db);
    HistorySql::prepare(q,QStringLiteral("DELETE FROM compact_block WHERE block_id BETWEEN ? AND ?"));
    q.addBindValue(firstId);
    q.addBindValue(lastId);
    HistorySql::exec(q);
    if (q.numRowsAffected()!=lastId-firstId+1)
        HistorySql::fail(QStringLiteral("Compact observation block range changed during repack"));
    qint64 inserted=0,size=0;
    write(db,blocks,inserted,size);
    if (inserted!=samples)
        HistorySql::fail(QStringLiteral("Observation count changed during repack"));
}

QVector<Observation> removeCommittedDuplicates(QSqlDatabase& db,std::span<const Observation> rows,qint64 durableSequence)
{
    std::map<Identity,Observation> incoming;
    for (const auto& row:rows) {
        const auto [it,inserted]=incoming.emplace(identity(row),row);
        if (!inserted && it->second!=row)
            HistorySql::fail(QStringLiteral("Conflicting compact observation identity in batch"));
    }
    std::map<qint64,std::pair<qint64,qint64>> ranges;
    for (const auto& [key,row]:incoming) {
        if (row.sequence>durableSequence) continue;
        const auto [it,inserted]=ranges.try_emplace(row.variable,row.sequence,row.sequence);
        if (!inserted) {
            it->second.first=qMin(it->second.first,row.sequence);
            it->second.second=qMax(it->second.second,row.sequence);
        }
    }
    return HistorySql::retryTransientLocks([&] {
        auto remaining=incoming;
        if (!ranges.empty()) {
            QSqlQuery query(db);
            query.setForwardOnly(true);
            HistorySql::prepare(query,QStringLiteral(
                "SELECT payload FROM compact_block WHERE variable_key=? AND last_sequence>=? AND first_sequence<=?"));
            for (const auto& [key,span]:ranges) {
                query.bindValue(0,key);
                query.bindValue(1,span.first);
                query.bindValue(2,span.second);
                HistorySql::exec(query);
                while (query.next()) {
                    for (const auto& old:CompactObservationCodec::decode(query.value(0).toByteArray())) {
                        const auto match=remaining.find(identity(old));
                        if (match==remaining.end()) continue;
                        if (match->second!=old)
                            HistorySql::fail(QStringLiteral("Conflicting durable compact observation identity"));
                        remaining.erase(match);
                    }
                }
                checkQuery(query);
                query.finish();
            }
        }
        QVector<Observation> result;
        result.reserve(qsizetype(remaining.size()));
        for (auto& [key,row]:remaining) result.append(std::move(row));
        return result;
    });
}

std::unique_ptr<ObservationCursor> cursor(QSqlDatabase& db,const ReadRequest& request,
    PageDirection direction,std::optional<ObservationPageKey> after,PageBoundary boundary,const std::atomic_bool* cancel)
{
    return std::make_unique<MergedCursor>(db,request,direction,after,boundary,cancel);
}

bool visitPlot(QSqlDatabase& db,const ReadRequest& request,const SimplePlot::Window& window,
    const std::atomic_bool& cancel,PlotObservationScan& stats,
    const std::function<bool(const Observation&,bool)>& visitor,
    std::span<QSqlDatabase* const> overlappingFiles)
{
    if (request.variables.size()!=1 || request.productionTime || !request.timeRanges.isEmpty() ||
        (window.preserveTransitions && !window.state) ||
        request.fromNs!=window.fromNs || request.toNs!=window.toNs) return false;
    if (!validRequest(request)) return true;

    // A plot reads block IDs first, then the selected payloads. Keep this
    // SQLite statement on its first row until the last payload has been read,
    // even when the directory cursor has already reached SQLITE_DONE.
    auto snapshot=HistorySql::sql(db,QStringLiteral("SELECT 1 FROM compact_block LIMIT 1"));
    if (!snapshot.next()) {
        checkQuery(snapshot);
        if (overlappingFiles.empty()) return true;
    }

    using TimeSequence = std::pair<qint64,qint64>;
    using Interval = std::pair<qint64,qint64>;
    using Intervals = QVector<Interval>;
    Intervals commonGaps;
    QHash<qint64,Intervals> domainGaps,overlaps;
    // Late arrivals can interleave a block's samples, changing state
    // transitions or splitting a run. Keep the original pixel grid and
    // require detail only for intersecting cells of the same domain.
    for (auto* file:overlappingFiles) {
        QSqlQuery bounds(*file);
        selectBlocks(bounds,request,QStringLiteral(
            "domain_key,min(first_time),max(last_time),count(*),sum(samples),sum(length(payload))"),
            QStringLiteral(" GROUP BY time_cell,domain_key"));
        while (bounds.next()) {
            if (cancel.load(std::memory_order_relaxed)) return true;
            overlaps[bounds.value(0).toLongLong()].append(
                {bounds.value(1).toLongLong(),bounds.value(2).toLongLong()});
            stats.blocks+=bounds.value(3).toLongLong();
            stats.decodedTypedRows+=bounds.value(4).toLongLong();
            stats.payloadBytes+=bounds.value(5).toLongLong();
        }
        checkQuery(bounds);
    }
    if (window.preserveContinuity) {
        for (const auto& gap : window.gaps) {
            if (gap.fromNs>=gap.toNs) continue;
            auto& intervals=gap.domain ? domainGaps[*gap.domain] : commonGaps;
            intervals.append({gap.fromNs,gap.toNs});
        }
    }
    if (!commonGaps.isEmpty() || !domainGaps.isEmpty() || !overlaps.isEmpty()) {
        const auto merge=[](Intervals& intervals) {
            std::sort(intervals.begin(),intervals.end());
            qsizetype used=0;
            for (const auto& interval : std::as_const(intervals)) {
                if (used>0 && interval.first<=intervals[used-1].second)
                    intervals[used-1].second=qMax(intervals[used-1].second,interval.second);
                else
                    intervals[used++]=interval;
            }
            intervals.resize(used);
        };
        merge(commonGaps);
        for (auto& intervals : domainGaps) merge(intervals);
        for (auto& intervals : overlaps) merge(intervals);
    }
    const auto touchesGap=[](const Intervals& intervals,qint64 from,qint64 to) {
        const auto next=std::lower_bound(intervals.cbegin(),intervals.cend(),from,
            [](const Interval& gap,qint64 time){return gap.second<time;});
        return next!=intervals.cend() && next->first<=to;
    };

    enum class Detail { None, Overlap, TimeBoundary, SequenceBoundary, Gap, Missing, PixelBoundary };
    constexpr std::array reasons{
        "", "overlap", "time_boundary", "sequence_boundary", "continuity_gap", "missing_summary",
        "pixel_boundary"
    };
    struct Envelope {
        qint64 id,cell,domain,from,to,first,last,count,summaryBytes,payloadBytes;
        Detail detail=Detail::None;
        QByteArray blob;
        TimeSequence lower() const {return {from,first};}
        TimeSequence upper() const {return {to,last};}
    };
    QElapsedTimer timer;
    if (stats.collectDetails) timer.start();
    QSqlQuery directory(db);
    selectBlocks(directory,request,QStringLiteral(
        "block_id,time_cell,domain_key,first_time,last_time,first_sequence,last_sequence,"
        "samples,ifnull(length(summary),0),length(payload)"),
        QStringLiteral(" ORDER BY time_cell,first_time,first_sequence"));
    const auto next=[&]() -> std::optional<Envelope> {
        if (!directory.next()) {
            checkQuery(directory);
            return std::nullopt;
        }
        return Envelope{directory.value(0).toLongLong(),directory.value(1).toLongLong(),
            directory.value(2).toLongLong(),directory.value(3).toLongLong(),directory.value(4).toLongLong(),
            directory.value(5).toLongLong(),directory.value(6).toLongLong(),directory.value(7).toLongLong(),
            directory.value(8).toLongLong(),directory.value(9).toLongLong()};
    };
    auto upcoming=next();
    if (stats.collectDetails) stats.metadataNs+=timer.nsecsElapsed();

    const long double width=static_cast<long double>(window.toNs)-window.fromNs;
    const auto pixel=[&](qint64 time) {
        if (width<=0) return 0;
        const auto x=std::floor((static_cast<long double>(time)-window.fromNs)*window.pixelWidth/width);
        return qBound(0,int(x),window.pixelWidth-1);
    };
    const auto plan=[&](const Envelope& block) {
        if (block.from<request.fromNs || block.to>request.toNs) return Detail::TimeBoundary;
        if (block.first<=request.lowerSequenceExclusive || block.last>request.upperSequence)
            return Detail::SequenceBoundary;
        const auto other=overlaps.constFind(block.domain);
        if (other!=overlaps.cend() && touchesGap(other.value(),block.from,block.to)) return Detail::Overlap;
        const auto domain=domainGaps.constFind(block.domain);
        if (touchesGap(commonGaps,block.from,block.to) ||
            (domain!=domainGaps.cend() && touchesGap(domain.value(),block.from,block.to))) return Detail::Gap;
        if (!block.summaryBytes) return Detail::Missing;
        return pixel(block.from)!=pixel(block.to) ? Detail::PixelBoundary : Detail::None;
    };

    struct Stream {
        QVector<Observation> rows;
        qsizetype offset=0;
        bool projection=false;
        const Observation& head() const {return rows.at(offset);}
    };
    std::vector<Stream> active;
    const auto later=[](const Stream& a,const Stream& b) {
        return orderKey(a.head(),false)>orderKey(b.head(),false);
    };
    const auto drain=[&](const Envelope* following) {
        while (!active.empty() && !cancel.load(std::memory_order_relaxed)) {
            const auto& head=active.front().head();
            // At equality a later block can still contain an earlier logical
            // frame or ordinal. Its rows must join the merge first.
            if (following && following->lower()<=TimeSequence{head.timeNs,head.sequence}) break;
            std::pop_heap(active.begin(),active.end(),later);
            auto stream=std::move(active.back());
            active.pop_back();
            while (stream.offset<stream.rows.size()) {
                const auto& row=stream.head();
                if ((following && following->lower()<=TimeSequence{row.timeNs,row.sequence}) ||
                    (!active.empty() && orderKey(active.front().head(),false)<orderKey(row,false))) break;
                if (cancel.load(std::memory_order_relaxed) || !visitor(row,stream.projection)) return false;
                ++stream.offset;
            }
            if (stream.offset<stream.rows.size()) {
                active.push_back(std::move(stream));
                std::push_heap(active.begin(),active.end(),later);
            }
        }
        return !cancel.load(std::memory_order_relaxed);
    };

    constexpr qsizetype maxBatchBlocks=256;
    constexpr qint64 maxBatchBytes=2*1024*1024;
    QVector<Envelope> batch;
    batch.reserve(maxBatchBlocks);
    QSqlQuery blobs(db);
    blobs.setForwardOnly(true);
    qsizetype preparedBatchSize=0;
    QHash<qint64,TimeSequence> precedingByDomain;
    std::optional<qint64> precedingCell;
    while (upcoming && !cancel.load(std::memory_order_relaxed)) {
        if (stats.collectDetails) timer.start();
        batch.clear();
        qint64 batchBytes=0;
        do {
            batchBytes+=qMax(upcoming->summaryBytes,upcoming->payloadBytes);
            batch.append(std::move(*upcoming));
            upcoming=next();
        } while (upcoming && batch.size()<maxBatchBlocks &&
            qMax(upcoming->summaryBytes,upcoming->payloadBytes)<=maxBatchBytes-batchBytes &&
            !cancel.load(std::memory_order_relaxed));

        // Blocks are confined to a minute cell. Only overlapping envelopes
        // of the same domain can invalidate one another's representatives.
        QHash<qint64,TimeSequence> followingByDomain;
        std::optional<qint64> followingCell;
        for (auto it=batch.rbegin();it!=batch.rend();++it) {
            auto& block=*it;
            if (followingCell!=block.cell) {
                followingByDomain.removeIf([](auto){return true;});
                followingCell=block.cell;
            }
            const auto following=followingByDomain.constFind(block.domain);
            const bool overlap=following!=followingByDomain.cend() ? following.value()<=block.upper()
                : upcoming && upcoming->cell==block.cell && upcoming->lower()<=block.upper();
            block.detail=plan(block);
            if (overlap && block.detail==Detail::None) block.detail=Detail::Overlap;
            followingByDomain.insert(block.domain,block.lower());
        }
        for (auto& block : batch) {
            if (precedingCell!=block.cell) {
                precedingByDomain.removeIf([](auto){return true;});
                precedingCell=block.cell;
            }
            const auto before=precedingByDomain.constFind(block.domain);
            if (before!=precedingByDomain.cend() && before.value()>=block.lower()) {
                if (block.detail==Detail::None) block.detail=Detail::Overlap;
                if (before.value()>=block.upper()) continue;
            }
            precedingByDomain.insert(block.domain,block.upper());
        }
        if (stats.collectDetails) stats.metadataNs+=timer.nsecsElapsed();
        if (cancel.load(std::memory_order_relaxed)) return true;

        if (stats.collectDetails) timer.start();
        if (preparedBatchSize!=batch.size()) {
            QStringList values;
            values.reserve(batch.size());
            for (qsizetype i=0;i<batch.size();++i) values.append(QStringLiteral("(%1,?,?)").arg(i));
            blobs.prepare(QStringLiteral(
                "WITH wanted(ordinal,id,use_summary) AS (VALUES %1) "
                "SELECT wanted.ordinal,CASE wanted.use_summary WHEN 1 THEN b.summary ELSE b.payload END "
                "FROM wanted CROSS JOIN compact_block AS b ON b.block_id=wanted.id").arg(values.join(QLatin1Char(','))));
            preparedBatchSize=batch.size();
        }
        for (qsizetype i=0;i<batch.size();++i) {
            blobs.bindValue(int(2*i),batch[i].id);
            blobs.bindValue(int(2*i+1),int(batch[i].detail==Detail::None));
        }
        HistorySql::exec(blobs);
        while (blobs.next()) batch[blobs.value(0).toInt()].blob=blobs.value(1).toByteArray();
        checkQuery(blobs);
        blobs.finish();
        if (stats.collectDetails) stats.blobReadNs+=timer.nsecsElapsed();

        for (qsizetype i=0;i<batch.size();++i) {
            if (cancel.load(std::memory_order_relaxed)) return true;
            auto& block=batch[i];
            const bool projection=block.detail==Detail::None;
            if (stats.collectDetails) timer.start();
            auto rows=CompactObservationCodec::decode(block.blob);
            ++stats.blocks;
            if (projection) {
                stats.observations+=block.count;
                stats.valid+=block.count;
                ++stats.summaries;
                stats.summaryRows+=rows.size();
                if (window.state) ++stats.stateSummaries;
                stats.summaryBytes+=block.blob.size();
            } else {
                stats.decodedTypedRows+=rows.size();
                stats.payloadBytes+=block.blob.size();
                if (block.from<request.fromNs || block.to>request.toNs ||
                    block.first<=request.lowerSequenceExclusive || block.last>request.upperSequence) {
                    rows.erase(std::remove_if(rows.begin(),rows.end(),[&](const Observation& row) {
                        return !included(row,request);
                    }),rows.end());
                }
                const auto invalid=std::count_if(rows.cbegin(),rows.cend(),[](const Observation& row) {
                    return row.quality!=DataQuality::Valid;
                });
                stats.observations+=rows.size();
                stats.typedRows+=rows.size();
                stats.invalid+=invalid;
                stats.valid+=rows.size()-invalid;
                if (stats.collectDetails) {
                    auto& fallback=stats.fallbacks[QString::fromLatin1(reasons[size_t(block.detail)])];
                    const qint64 from=qMax(block.from,request.fromNs), to=qMin(block.to,request.toNs);
                    const qint64 first=qMax(block.first,request.lowerSequenceExclusive+1);
                    const qint64 last=qMin(block.last,request.upperSequence);
                    const bool startsRange=!fallback.blocks || (from>fallback.toNs && fallback.toNs<from-1);
                    if (startsRange) {
                        ++fallback.ranges;
                        if (fallback.examples.size()<8) fallback.examples.append({from,to});
                    } else if (fallback.ranges<=fallback.examples.size()) {
                        fallback.examples.last().toNs=qMax(fallback.examples.last().toNs,to);
                    }
                    if (!fallback.blocks) {
                        fallback.fromNs=from;
                        fallback.toNs=to;
                        fallback.firstSequence=first;
                        fallback.lastSequence=last;
                    } else {
                        fallback.toNs=qMax(fallback.toNs,to);
                        fallback.firstSequence=qMin(fallback.firstSequence,first);
                        fallback.lastSequence=qMax(fallback.lastSequence,last);
                    }
                    ++fallback.blocks;
                    fallback.rows+=rows.size();
                    fallback.invalidRows+=invalid;
                }
            }
            block.blob.clear();
            if (stats.collectDetails) stats.decodeNs+=timer.nsecsElapsed();
            if (!rows.isEmpty()) {
                active.push_back({std::move(rows),0,projection});
                std::push_heap(active.begin(),active.end(),later);
            }
            const Envelope* nextBlock=i+1<batch.size() ? &batch[i+1] : upcoming ? &*upcoming : nullptr;
            if (!drain(nextBlock)) return true;
        }
    }
    return true;
}

bool visitPairedBlocks(QSqlDatabase& db,const HistorySqliteCancellation& driver,const ReadRequest& request,bool scanWholeRecording,
                       const std::atomic_bool& cancel,const PairedBlockVisitor& visitor)
{
    QSqlQuery blocks(db);
    const auto fields=QStringLiteral("variable_key,domain_key,samples,payload");
    if (scanWholeRecording) {
        // A broad selection over the whole recording reads adjacent table pages.
        // The time-cell index is still used for narrower selections below.
        auto sql=QStringLiteral("SELECT ")+fields+QStringLiteral(" FROM compact_block NOT INDEXED "
            "WHERE first_sequence<=? AND last_sequence>? AND first_time<=? AND last_time>=?");
        addPlaceholders(sql,request.variables.size(),QStringLiteral("variable_key"));
        const auto visit=reinterpret_cast<decltype(&vtm_sqlite_visit_plot_blocks_v1)>(
            QLibrary::resolve(driver.driverModuleFile(),"vtm_sqlite_visit_plot_blocks_v1"));
        if (!visit) HistorySql::fail(QStringLiteral("当前 SQLite 驱动缺少绘图块读取接口，请使用完整安装包。"));
        QVector<int64_t> bindings{request.upperSequence,request.lowerSequenceExclusive,request.toNs,request.fromNs};
        for (const auto variable:request.variables) bindings.append(variable);
        struct Scan {
            const PairedBlockVisitor& visitor;
            std::exception_ptr failure;
            bool complete=true;
        } scan{visitor,{}};
        const auto receive=[](void* state,int64_t variable,int64_t domain,int samples,const void* bytes,int size)->int {
            auto& scan=*static_cast<Scan*>(state);
            try {
                scan.complete=scan.visitor(variable,domain,samples,QByteArrayView(static_cast<const char*>(bytes),size));
            } catch (...) {
                scan.failure=std::current_exception();
                scan.complete=false;
            }
            return scan.complete?1:0;
        };
        const char* error=nullptr;
        const auto statement=sql.toUtf8();
        const int result=visit(driver.nativeDatabase(),statement.constData(),int(bindings.size()),bindings.constData(),receive,&scan,&error);
        if (scan.failure) std::rethrow_exception(scan.failure);
        if (cancel.load(std::memory_order_relaxed)) HistorySql::fail(QStringLiteral("CANCELLED"));
        if (result!=0) HistorySql::fail(QString::fromUtf8(error?error:"SQLite plot block read failed"));
        return scan.complete;
    } else {
        selectBlocks(blocks,request,fields);
    }
    while (blocks.next()) {
        if (cancel.load(std::memory_order_relaxed)) HistorySql::fail(QStringLiteral("CANCELLED"));
        if (!visitor(blocks.value(0).toLongLong(),blocks.value(1).toLongLong(),
                     blocks.value(2).toInt(),blocks.value(3).toByteArray())) return false;
    }
    checkQuery(blocks);
    return true;
}

// A tooltip has the complete packet identity. Avoid a sorted page cursor
// and its heap, and skip blocks that cannot contain this sequence.
std::optional<Observation> readExact(QSqlDatabase& db,const ReadRequest& request,const ObservationPageKey& key)
{
    if (request.variables.size()!=1 || key.sequence<=request.lowerSequenceExclusive ||
        key.sequence>request.upperSequence || key.timeNs<request.fromNs || key.timeNs>request.toNs) return {};
    auto scoped=request;
    scoped.fromNs=scoped.toNs=key.timeNs;
    scoped.lowerSequenceExclusive=key.sequence-1;
    scoped.upperSequence=key.sequence;
    QSqlQuery q(db);
    selectBlocks(q,scoped,QStringLiteral("payload"));
    std::optional<Observation> result;
    while (q.next()) {
        const auto rows=CompactObservationCodec::decode(q.value(0).toByteArray());
        for (const auto& row:rows) {
            if (row.sequence!=key.sequence || row.logical!=key.logical ||
                orderTime(row,request.productionTime)!=key.timeNs || !included(row,request)) continue;
            if (key.ordinal) {
                if (row.ordinal==*key.ordinal) return row;
            } else if (!result || row.ordinal<result->ordinal) result=row;
        }
    }
    checkQuery(q);
    return result;
}

bool hasSamples(QSqlDatabase& db,const ReadRequest& request,const std::atomic_bool& cancel)
{
    if (!validRequest(request) || cancel.load(std::memory_order_relaxed)) return false;
    // An entirely contained non-empty block proves presence without decoding.
    // A clipped block can overlap the window even when none of its samples do.
    if (!request.productionTime && request.timeRanges.isEmpty()
        && request.variables.size()+request.domains.size()<=900) {
        // LIMIT 1 can stop at the first occupied cell. The normal ordered
        // scan builds a list of *all* occupied cells, which a presence probe need not do.
        auto sql=QStringLiteral("SELECT 1 FROM compact_block INDEXED BY compact_block_time"
            " WHERE time_cell BETWEEN ? AND ? AND first_time>=? AND last_time<=?"
            " AND first_sequence>? AND last_sequence<=? AND samples>0");
        addPlaceholders(sql,request.variables.size(),QStringLiteral("variable_key"));
        if (!request.domains.isEmpty()) addPlaceholders(sql,request.domains.size(),QStringLiteral("domain_key"));
        QSqlQuery query(db);
        HistorySql::prepare(query,sql+QStringLiteral(" LIMIT 1"));
        query.addBindValue(floorDiv(request.fromNs,cellWidth));
        query.addBindValue(floorDiv(request.toNs,cellWidth));
        query.addBindValue(request.fromNs);
        query.addBindValue(request.toNs);
        query.addBindValue(request.lowerSequenceExclusive);
        query.addBindValue(request.upperSequence);
        for (const auto key : request.variables) query.addBindValue(key);
        for (const auto key : request.domains) query.addBindValue(key);
        HistorySql::exec(query);
        if (query.next()) return true;
        checkQuery(query);
    }
    return count(db,request,cancel)>0;
}

qint64 count(QSqlDatabase& db,const ReadRequest& request,const std::atomic_bool& cancel)
{
    if (!validRequest(request)) return 0;
    // Replay can select a whole protocol rather than the query UI's 100
    // variables. Leave room for the time, domain and sequence parameters.
    const qsizetype batchSize=qMax<qsizetype>(1,900-request.domains.size());
    if (request.variables.size()>batchSize) {
        ReadRequest batch=request;
        batch.variables.clear();
        QSet<qint64> seen;
        qint64 sum=0;
        for (const auto key : request.variables) {
            if (seen.contains(key)) continue;
            seen.insert(key);
            batch.variables.append(key);
            if (batch.variables.size()==batchSize) {
                sum+=count(db,batch,cancel);
                if (cancel.load(std::memory_order_relaxed)) return 0;
                batch.variables.clear();
            }
        }
        return batch.variables.isEmpty()?sum:sum+count(db,batch,cancel);
    }
    qint64 total=0;
    QString edgeFilter;
    QSqlQuery totals(db);
    if (!request.productionTime && request.timeRanges.isEmpty()) {
        // A complete block's sample count is exact. Keep payload blobs out of
        // this aggregation; only clipped time/sequence boundaries need decoding.
        const auto covered=QStringLiteral("(first_time>=%1 AND last_time<=%2 AND first_sequence>%3 AND last_sequence<=%4)")
            .arg(request.fromNs).arg(request.toNs).arg(request.lowerSequenceExclusive).arg(request.upperSequence);
        const auto columns=QStringLiteral("COALESCE(SUM(CASE WHEN %1 THEN samples END),0),"
                                          "COUNT(CASE WHEN NOT %1 THEN 1 END)").arg(covered);
        selectBlocks(totals,request,columns);
        if (!totals.next()) { checkQuery(totals); return 0; }
        total=totals.value(0).toLongLong();
        if (!totals.value(1).toLongLong()) return total;
        edgeFilter=QStringLiteral(" AND NOT ")+covered;
    }
    QSqlQuery edges(db);
    selectBlocks(edges,request,QStringLiteral("payload"),edgeFilter);
    while (edges.next()) {
        if (cancel.load(std::memory_order_relaxed)) return 0;
        for (const auto& row:CompactObservationCodec::decode(edges.value(0).toByteArray()))
            if (included(row,request)) ++total;
    }
    checkQuery(edges);
    return total;
}

std::pair<qint64,qint64> sampleAndFrameCounts(QSqlDatabase& db,const ReadRequest& request,const std::atomic_bool& cancel)
{
    if (!validRequest(request)) return {};
    if (request.bucketNs<0) HistorySql::fail(QStringLiteral("Negative frame-count interval"));
    qint64 samples=0;
    QHash<qint64,QSet<int>> frames;
    QSet<QPair<qint64,qint64>> timeBuckets;
    auto source=cursor(db,request,PageDirection::Forward,{},PageBoundary::Exclusive,&cancel);
    for (auto rows=source->next(cursorBatchSize);!rows.isEmpty();rows=source->next(cursorBatchSize)) {
        for (const auto& row:rows) {
            if (cancel.load(std::memory_order_relaxed)) return {};
            ++samples;
            if (request.bucketNs>0) timeBuckets.insert({row.domain,floorDiv(orderTime(row,request.productionTime),request.bucketNs)});
            else frames[row.sequence].insert(row.logical);
        }
    }
    if (cancel.load(std::memory_order_relaxed)) return {};
    qint64 count=timeBuckets.size();
    for (const auto& parts:frames) count+=parts.size();
    return {samples,count};
}

} // namespace VtmHistory::CompactObservationData
