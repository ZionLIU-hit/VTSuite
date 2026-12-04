#include "Observation.h"
#include "ObservationBlockCodec.h"
#include "StateTransitionIndex.h"
#include "history/HistorySql.h"
#include "history/RecordingWriterPriority.h"

#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QMap>
#include <QMutex>
#include <QMutexLocker>
#include <QPair>
#include <QSet>
#include <QSqlError>
#include <QSqlQuery>
#include <QVariant>

#include <QThread>
#include <algorithm>
#include <atomic>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <thread>
#include <vector>

namespace VtmHistory {
namespace {
thread_local std::function<void()> blockSnapshotProbe;
}

// Test seam: interleave a writer after the first row of the reader statement.
void setObservationBlockSnapshotProbeForTesting(std::function<void()> probe)
{
    blockSnapshotProbe=std::move(probe);
}

namespace {
// Version 3 keeps the columnar block layout but writes the live tail of a
// block into observation_tail: appends become an INSERT of one small chunk
// instead of a decode/merge/encode/rewrite of the current 512-sample block.
// Version 2 stores remain readable; a writable open adds the tail table.
constexpr int storeSchemaVersion=3;
// Coarse summaries let a long-window plot read one row per minute instead of
// decoding every 512-sample block. They are derived from the same append
// stream as the blocks, never authoritative, and absent stores fall back.
constexpr qint64 bucketWidthNs=60000000000LL;
constexpr qint64 bucketFineWidthNs=5000000000LL;
// An open block's envelope is written once and not updated on the hot path.
// Its last_* columns use this bound so time-bounded readers still include it;
// rows are filtered after decoding, so an over-inclusive bound is safe.
constexpr qint64 openBoundSentinel=(std::numeric_limits<qint64>::max)()/4;
// Live summaries are merged in memory and written in batches so the same
// 5 s/60 s bucket is not UPSERTed on every observation commit.
// Live summaries are aggregated in memory and flushed by the shared writer
// batch. Flushing by elapsed time (not row count) lets a wide variable set
// collapse many per-packet updates into one bucket row per 5 s/60 s window,
// which is what keeps the summary duty cycle low. A live recording reads the
// exact observations while the bucket tables are partial, so this interval
// trades memory for write traffic, not query correctness.
constexpr qint64 bucketFlushRows=4096;
constexpr qint64 bucketFlushMs=1000;
constexpr int maximumPageSize=4096;
constexpr qint64 samplesPerBlock=BlockCodec::samplesPerBlock;

[[noreturn]] void fail(const QString& message)
{
    HistorySql::fail(QStringLiteral("Observation SQLite: ")+message);
}

[[noreturn]] void fail(const QSqlError& error)
{
    const QString message = QStringLiteral("Observation SQLite: ") + error.text();
    if (HistorySql::isBusyOrLocked(error))
        throw HistorySql::TransientLockError(message);
    HistorySql::fail(message);
}

void checkIterationError(const QSqlQuery& query)
{
    if(query.lastError().isValid())fail(query.lastError());
}

QString dictionaryText(const QString& value)
{
    return value.isNull()?QStringLiteral(""):value;
}

void exec(QSqlDatabase& db,const QString& sql)
{
    QSqlQuery query(db);
    if(!query.exec(sql))fail(query.lastError());
}

bool tableExists(QSqlDatabase& db,const QString& name)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"));
    query.addBindValue(name);
    if(!query.exec())fail(query.lastError());
    const bool found=query.next();
    if(!found&&query.lastError().isValid())fail(query.lastError());
    return found;
}

QString enumJson(const Variable& variable)
{
    QJsonArray result;
    for(auto it=variable.enums.cbegin();it!=variable.enums.cend();++it)
        result.append(QJsonArray{QString::number(it.key()),it.value()});
    return QString::fromUtf8(QJsonDocument(result).toJson(QJsonDocument::Compact));
}

bool validArray(const QByteArray& array)
{
    constexpr char arrayMagic[4]={'V','T','A','1'};
    constexpr qsizetype arrayHeaderSize=10;
    if(array.size()<arrayHeaderSize||std::memcmp(array.constData(),arrayMagic,4)!=0)return false;
    const auto kind=ValueKind(quint8(array[4]));
    const int width=quint8(array[5]);
    const quint32 count=qFromBigEndian<quint32>(reinterpret_cast<const uchar*>(array.constData()+6));
    return (kind==ValueKind::Signed||kind==ValueKind::Unsigned||kind==ValueKind::Real)
        &&width>0&&width<=8
        &&quint64(arrayHeaderSize)+quint64(count)*quint64(width)==quint64(array.size());
}

bool validValue(const Value& value)
{
    switch(value.kind) {
    case ValueKind::Null:return value.array.isEmpty();
    case ValueKind::Signed: case ValueKind::Unsigned: case ValueKind::Real:
        return value.array.isEmpty();
    case ValueKind::Array:return validArray(value.array);
    }
    return false;
}

qint64 blockIndexOf(qint64 sequence)
{
    return sequence<1?0:(sequence-1)/samplesPerBlock;
}

bool sameIdentity(const Observation& left,const Observation& right)
{
    return left.variable==right.variable&&left.timeNs==right.timeNs&&left.sequence==right.sequence
        &&left.logical==right.logical&&left.ordinal==right.ordinal;
}

bool rowIdentityLess(const Observation& left,const Observation& right)
{
    if(left.variable!=right.variable)return left.variable<right.variable;
    if(left.timeNs!=right.timeNs)return left.timeNs<right.timeNs;
    if(left.sequence!=right.sequence)return left.sequence<right.sequence;
    if(left.logical!=right.logical)return left.logical<right.logical;
    return left.ordinal<right.ordinal;
}

qint64 orderTime(const Observation& row,bool productionTime)
{
    return productionTime?row.productionNs.value_or(0):row.timeNs;
}

Variable variableFromDictionaryRow(const QSqlQuery& query)
{
    Variable variable;variable.key=query.value(0).toLongLong();variable.id=query.value(1).toString();
    variable.name=query.value(2).toString();variable.unit=query.value(3).toString();
    variable.type=TelemetryDataType(query.value(4).toInt());variable.bitWidth=query.value(5).toInt();
    variable.state=query.value(6).toInt()!=0;
    QJsonParseError error;const auto document=QJsonDocument::fromJson(query.value(7).toByteArray(),&error);
    if(error.error!=QJsonParseError::NoError||!document.isArray())fail(QStringLiteral("invalid variable enum dictionary"));
    for(const auto& item:document.array()) {
        const auto pair=item.toArray();
        if(pair.size()!=2||!pair.at(1).isString())fail(QStringLiteral("invalid variable enum entry"));
        bool ok=false;const qint64 code=pair.at(0).toString().toLongLong(&ok);
        if(!ok)fail(QStringLiteral("invalid variable enum entry"));
        variable.enums.insert(code,pair.at(1).toString());
    }
    return variable;
}

// Mirrors the SQL ordering time_ns,sequence,logical_frame,ordinal,variable_key.
bool rowOrderLess(const Observation& left,const Observation& right,bool productionTime)
{
    const qint64 leftTime=orderTime(left,productionTime),rightTime=orderTime(right,productionTime);
    if(leftTime!=rightTime)return leftTime<rightTime;
    if(left.sequence!=right.sequence)return left.sequence<right.sequence;
    if(left.logical!=right.logical)return left.logical<right.logical;
    if(left.ordinal!=right.ordinal)return left.ordinal<right.ordinal;
    return left.variable<right.variable;
}

bool rowOrderGreater(const Observation& left,const Observation& right,bool productionTime)
{
    return rowOrderLess(right,left,productionTime);
}

bool rowInRequest(const Observation& row,const ReadRequest& request)
{
    if(row.sequence>request.upperSequence)return false;
    if(request.productionTime) {
        if(!row.productionNs)return false;
        const qint64 time=*row.productionNs;
        return time>=request.fromNs&&time<=request.toNs;
    }
    return row.timeNs>=request.fromNs&&row.timeNs<=request.toNs;
}

bool rowAfterCursor(const Observation& row,const Observation& cursor,bool productionTime)
{
    const qint64 left=orderTime(row,productionTime),right=orderTime(cursor,productionTime);
    if(left!=right)return left>right;
    if(row.sequence!=cursor.sequence)return row.sequence>cursor.sequence;
    if(row.logical!=cursor.logical)return row.logical>cursor.logical;
    return row.ordinal>cursor.ordinal;
}

bool rowMatchesDirectedPage(const Observation& row,const ObservationPageKey& cursor,
    bool productionTime,PageDirection direction,PageBoundary boundary)
{
    const qint64 time=orderTime(row,productionTime);
    const bool forward=direction==PageDirection::Forward;
    if(boundary==PageBoundary::IncludeEqualTime)
        return forward?time>=cursor.timeNs:time<=cursor.timeNs;
    if(time!=cursor.timeNs)return forward?time>cursor.timeNs:time<cursor.timeNs;
    if(row.sequence!=cursor.sequence)return forward?row.sequence>cursor.sequence:row.sequence<cursor.sequence;
    if(boundary==PageBoundary::IncludeEqualFrame)
        return forward?row.logical>=cursor.logical:row.logical<=cursor.logical;
    if(row.logical!=cursor.logical)return forward?row.logical>cursor.logical:row.logical<cursor.logical;
    const int ordinal=cursor.ordinal.value_or(0);
    return forward?row.ordinal>ordinal:row.ordinal<ordinal;
}

qint64 bucketOf(qint64 time,qint64 width)
{
    qint64 bucket=time/width;
    if(time<0&&time%width!=0)--bucket;
    return bucket;
}

struct BlockSpan {
    qint64 first=0;
    qint64 last=-1;
    bool empty() const {return last<first;}
};

struct StoredBlock {
    qint64 blockIndex=0;
    qint64 firstTime=0;
    qint64 lastTime=0;
    qint64 firstSequence=0;
    qint64 lastSequence=0;
    qint64 sampleCount=0;
    qint64 domain=-1;
    QByteArray payload;
    // Chunks of the still-open tail, ordered by chunk_index. A sealed block
    // has none; an open block may have several appends.
    QVector<QByteArray> tailPayloads;
};

void mergeDecodedRows(QVector<Observation>& rows)
{
    std::stable_sort(rows.begin(),rows.end(),rowIdentityLess);
    rows.erase(std::unique(rows.begin(),rows.end(),sameIdentity),rows.end());
}

void decodeStoredBlock(const StoredBlock& block,QVector<Observation>& rows)
{
    rows.clear();
    if(!block.payload.isEmpty())BlockCodec::decode(block.payload,rows);
    for(const auto& payload:block.tailPayloads) {
        QVector<Observation> chunk;
        BlockCodec::decode(payload,chunk);
        rows+=chunk;
    }
    mergeDecodedRows(rows);
}

void decodeStoredBlockKeys(const StoredBlock& block,QVector<qint64>& timeNs,
    QVector<qint64>& sequence,QVector<qint64>& logical)
{
    timeNs.clear();sequence.clear();logical.clear();
    const auto appendKeys=[&](const QByteArray& payload) {
        QVector<qint64> partTime,partSequence,partLogical;
        BlockCodec::decodeKeys(payload,partTime,partSequence,partLogical);
        timeNs+=partTime;sequence+=partSequence;logical+=partLogical;
    };
    if(!block.payload.isEmpty())appendKeys(block.payload);
    for(const auto& payload:block.tailPayloads)appendKeys(payload);
}

void addMergedRange(QSqlDatabase& db,const QString& table,const QString& variableColumn,
    qint64 variableKey,Range range)
{
    if(range.first<1||range.last<range.first)fail(QStringLiteral("invalid coverage interval"));
    qint64 first=range.first,last=range.last;
    const qint64 lower=first==std::numeric_limits<qint64>::min()?first:first-1;
    const qint64 upper=last==std::numeric_limits<qint64>::max()?last:last+1;
    QString select=QStringLiteral("SELECT first_sequence,last_sequence FROM ")+table;
    if(!variableColumn.isEmpty())select+=QStringLiteral(" WHERE ")+variableColumn+QStringLiteral("=? AND last_sequence>=? AND first_sequence<=?");
    else select+=QStringLiteral(" WHERE last_sequence>=? AND first_sequence<=?");
    QSqlQuery find(db);find.prepare(select);
    int bind=0;if(!variableColumn.isEmpty())find.addBindValue(variableKey);
    find.addBindValue(lower);find.addBindValue(upper);
    if(!find.exec())fail(find.lastError());
    QVector<Range> overlaps;
    while(find.next()) {
        Range old{find.value(0).toLongLong(),find.value(1).toLongLong()};
        first=qMin(first,old.first);last=qMax(last,old.last);overlaps.append(old);
    }
    find.finish();
    if(!overlaps.isEmpty()) {
        QString remove=QStringLiteral("DELETE FROM ")+table+QStringLiteral(" WHERE first_sequence=? AND last_sequence=?");
        if(!variableColumn.isEmpty())remove+=QStringLiteral(" AND ")+variableColumn+QStringLiteral("=?");
        QSqlQuery erase(db);erase.prepare(remove);
        for(const auto& old:overlaps) {
            erase.bindValue(0,old.first);erase.bindValue(1,old.last);
            if(!variableColumn.isEmpty())erase.bindValue(2,variableKey);
            if(!erase.exec())fail(erase.lastError());erase.finish();
        }
    }
    QString insert=QStringLiteral("INSERT INTO ")+table+QStringLiteral("(first_sequence,last_sequence");
    QString values=QStringLiteral("VALUES(?,?");
    if(!variableColumn.isEmpty()){insert+=QLatin1Char(',')+variableColumn;values+=QStringLiteral(",?");}
    insert+=QLatin1Char(')')+values+QLatin1Char(')');
    QSqlQuery save(db);save.prepare(insert);save.addBindValue(first);save.addBindValue(last);
    if(!variableColumn.isEmpty())save.addBindValue(variableKey);
    if(!save.exec())fail(save.lastError());
}

QVector<Range> mergeRanges(QVector<Range> ranges,qint64 upper)
{
    QVector<Range> bounded;bounded.reserve(ranges.size());
    for(auto range:ranges) {
        if(range.first>upper)continue;
        range.last=qMin(range.last,upper);
        if(range.last>=range.first)bounded.append(range);
    }
    std::sort(bounded.begin(),bounded.end(),[](const Range& a,const Range& b){return a.first<b.first;});
    QVector<Range> merged;
    for(const auto& range:bounded) {
        if(merged.isEmpty())merged.append(range);
        else {
            auto& back=merged.last();
            const bool adjacent=back.last==std::numeric_limits<qint64>::max()||range.first<=back.last+1;
            if(adjacent)back.last=qMax(back.last,range.last);else merged.append(range);
        }
    }
    return merged;
}

// The block envelope is a time range, so a window can be answered from a
// contiguous slice of a variable's blocks. When production timestamps are in
// play the envelope no longer bounds them, and the whole variable is scanned.
BlockSpan spanForBlocks(QSqlDatabase& db,qint64 variable,const ReadRequest& request)
{
    BlockSpan span;
    qint64 minimum=0,maximum=-1;
    {
        QSqlQuery query(db);
        query.prepare(QStringLiteral("SELECT MIN(block_index),MAX(block_index) FROM observation_block WHERE variable_key=?"));
        query.addBindValue(variable);
        if(!query.exec())fail(query.lastError());
        if(query.next()&&!query.value(0).isNull()){minimum=query.value(0).toLongLong();maximum=query.value(1).toLongLong();}
        checkIterationError(query);
    }
    if(maximum<minimum)return span;
    if(request.productionTime){span.first=minimum;span.last=maximum;return span;}
    qint64 lower=minimum,upper=maximum;
    {
        QSqlQuery query(db);
        query.prepare(QStringLiteral("SELECT MAX(block_index) FROM observation_block WHERE variable_key=? AND first_time_ns<=?"));
        query.addBindValue(variable);query.addBindValue(request.fromNs);
        if(!query.exec())fail(query.lastError());
        if(query.next()&&!query.value(0).isNull())lower=query.value(0).toLongLong();
        checkIterationError(query);
    }
    {
        QSqlQuery query(db);
        query.prepare(QStringLiteral("SELECT MIN(block_index) FROM observation_block WHERE variable_key=? AND last_time_ns>=?"));
        query.addBindValue(variable);query.addBindValue(request.toNs);
        if(!query.exec())fail(query.lastError());
        if(query.next()&&!query.value(0).isNull())upper=query.value(0).toLongLong();
        checkIterationError(query);
    }
    // One block of slack on each side keeps the slice exact even when a
    // variable's timestamps are not perfectly monotone across domain resets.
    span.first=qMax(minimum,lower-1);
    span.last=qMin(maximum,upper+1);
    if(span.last<span.first)return BlockSpan{};
    return span;
}

void addObservationReadStats(ObservationReadStats* stats,QMutex* mutex,
    qint64 blocks,qint64 bytes,qint64 elapsedNs)
{
    if(!stats||!mutex)return;
    QMutexLocker lock(mutex);
    stats->blocksRead+=blocks;stats->payloadBytesRead+=bytes;stats->sqlReadNs+=elapsedNs;
}

QVector<StoredBlock> loadBlocks(QSqlDatabase& db,qint64 variable,qint64 first,qint64 last,
    bool hasTail,ObservationReadStats* stats=nullptr,QMutex* statsMutex=nullptr)
{
    QElapsedTimer timer;timer.start();
    QVector<StoredBlock> blocks;
    QSqlQuery query(db);
    query.setForwardOnly(true);
    // One SQLite statement pins a snapshot for both representations, including
    // when a writer seals the block between rows returned by this statement.
    const QString columns=QStringLiteral("SELECT b.block_index,b.first_time_ns,b.last_time_ns,b.first_sequence,b.last_sequence,b.sample_count,b.domain_key,b.payload");
    const QString filter=QStringLiteral(" WHERE b.variable_key=? AND b.block_index>=? AND b.block_index<=? ORDER BY b.block_index");
    const QString sql=hasTail
        ? columns+QStringLiteral(",t.payload FROM observation_block b LEFT JOIN observation_tail t "
            "ON t.variable_key=b.variable_key AND t.block_index=b.block_index")+filter+QStringLiteral(",t.chunk_index")
        : columns+QStringLiteral(" FROM observation_block b")+filter;
    if(!query.prepare(sql))fail(query.lastError());
    query.addBindValue(variable);query.addBindValue(first);query.addBindValue(last);
    if(!query.exec())fail(query.lastError());
    qint64 bytes=0;
    while(query.next()) {
        const qint64 index=query.value(0).toLongLong();
        if(hasTail&&!query.isNull(8)&&!blocks.isEmpty()&&blocks.last().blockIndex==index) {
            auto payload=query.value(8).toByteArray();
            bytes+=payload.size();
            blocks.last().tailPayloads.append(std::move(payload));
            continue;
        }
        StoredBlock block;
        block.blockIndex=index;
        block.firstTime=query.value(1).toLongLong();
        block.lastTime=query.value(2).toLongLong();
        block.firstSequence=query.value(3).toLongLong();
        block.lastSequence=query.value(4).toLongLong();
        block.sampleCount=query.value(5).toLongLong();
        block.domain=query.value(6).toLongLong();
        block.payload=query.value(7).toByteArray();
        bytes+=block.payload.size();
        if(blockSnapshotProbe)std::exchange(blockSnapshotProbe,{})();
        if(hasTail&&!query.isNull(8)) {
            auto payload=query.value(8).toByteArray();
            bytes+=payload.size();
            block.tailPayloads.append(std::move(payload));
        }
        blocks.append(std::move(block));
    }
    checkIterationError(query);
    addObservationReadStats(stats,statsMutex,blocks.size(),bytes,timer.nsecsElapsed());
    return blocks;
}

void readBlockRows(QSqlDatabase& db,qint64 variable,qint64 blockIndex,bool hasTail,
    QVector<Observation>& rows,ObservationReadStats* stats=nullptr,QMutex* statsMutex=nullptr)
{
    const auto blocks=loadBlocks(db,variable,blockIndex,blockIndex,hasTail,stats,statsMutex);
    rows.clear();
    if(!blocks.isEmpty())decodeStoredBlock(blocks.first(),rows);
}

class BlockObservationCursor final : public ObservationCursor {
public:
    BlockObservationCursor(QSqlDatabase& db,const ReadRequest& request,bool hasTail,
        ObservationReadStats* stats,QMutex* statsMutex)
        : productionTime_(request.productionTime),db_(db),request_(request),hasTail_(hasTail),
          stats_(stats),statsMutex_(statsMutex)
    {
        QSet<qint64> unique;
        for(qint64 variable:request.variables) {
            if(unique.contains(variable))continue;
            unique.insert(variable);
            const BlockSpan span=spanForBlocks(db,variable,request);
            if(span.empty())continue;
            Stream stream;
            stream.variable=variable;
            stream.next=span.first;
            stream.last=span.last;
            streams_.append(std::move(stream));
        }
    }

    QVector<Observation> next(int limit) override
    {
        QVector<Observation> result;
        if(limit<=0)return result;
        const int requested=qMin(limit,maximumPageSize);
        result.reserve(requested);
        while(result.size()<requested) {
            qsizetype best=-1;
            for(qsizetype index=0;index<streams_.size();++index) {
                auto& stream=streams_[index];
                if(stream.row>=qsizetype(stream.rows.size())&&!fillNextBlock(stream))continue;
                if(best<0||rowOrderLess(stream.rows.at(stream.row),
                        streams_.at(best).rows.at(streams_.at(best).row),
                        productionTime_))best=index;
            }
            if(best<0)break;
            auto& stream=streams_[best];
            result.append(stream.rows.at(stream.row));
            if(++stream.row>=qsizetype(stream.rows.size())){stream.rows.clear();stream.row=0;}
        }
        return result;
    }

private:
    struct Stream {
        qint64 variable=0;
        qint64 next=0;
        qint64 last=-1;
        QVector<Observation> rows;
        qsizetype row=0;
    };
    // ponytail: the cursor used to inflate every block of the whole window in its
    // constructor (1.2 s and tens of MB for page 1 of a day). Blocks are read only
    // when the current one runs out.
    bool fillNextBlock(Stream& stream)
    {
        // Fetch a run of blocks per statement; one SELECT per 512-sample block added
        // thousands of round trips when several variables are paged or counted.
        constexpr qint64 kBlockChunk=16;
        while(stream.next<=stream.last) {
            const qint64 from=stream.next;
            stream.next=qMin(stream.last+1,from+kBlockChunk);
            stream.rows.clear();stream.row=0;
            const auto blocks=loadBlocks(db_,stream.variable,from,stream.next-1,hasTail_,stats_,statsMutex_);
            for(const auto& block:blocks) {
                QVector<Observation> rows;
                decodeStoredBlock(block,rows);
                for(auto& row:rows)if(rowInRequest(row,request_))stream.rows.append(std::move(row));
            }
            if(!stream.rows.isEmpty())return true;
        }
        return false;
    }
    QVector<Stream> streams_;
    bool productionTime_=false;
    bool hasTail_=false;
    QSqlDatabase& db_;
    ReadRequest request_;
    ObservationReadStats* stats_=nullptr;
    QMutex* statsMutex_=nullptr;
};

class SQLiteObservationStore final : public ObservationStore {
public:
    SQLiteObservationStore(const QString& path,bool writable)
        : path_(QFileInfo(path).absoluteFilePath()),writable_(writable),writerPriority_(path_,writable)
    {
        if(writable_&&!QDir().mkpath(QFileInfo(path_).absolutePath()))
            fail(QStringLiteral("cannot create observation database directory"));
        connection_=std::make_unique<HistorySql::Connection>(path_,!writable_);
        // Memory-map the read path; the page cache below covers the blocks the
        // planner still has to touch. Both are optional hints, so ignore errors.
        exec(connection_->db,QStringLiteral("PRAGMA mmap_size=268435456"));
        if(writable_) {
            exec(connection_->db,QStringLiteral("PRAGMA foreign_keys=ON"));
            exec(connection_->db,QStringLiteral("PRAGMA journal_mode=WAL"));
            // The observation store is a derived cache: every row is
            // reproducible from the committed record database, so a power
            // loss can only cost the tail of the repair in progress. NORMAL
            // keeps WAL corruption safety while dropping the per-commit fsync
            // that otherwise stalls a multi-million-row repair, and a larger
            // The recorder truncates the WAL from its idle path instead: an
            // autocheckpoint lands inside whichever commit crosses the page
            // threshold and stalls that commit for seconds.
            // ponytail: derived store, rebuildable - never make it authoritative.
            exec(connection_->db,QStringLiteral("PRAGMA synchronous=NORMAL"));
            exec(connection_->db,QStringLiteral("PRAGMA wal_autocheckpoint=0"));
            // A negative cache_size is measured in KiB: keep the writable
            // writer's page cache bounded at 128 MiB for interleaved IDs.
            exec(connection_->db,QStringLiteral("PRAGMA cache_size=-131072"));
        } else {
            // Several query readers can coexist; keep each cache moderate.
            exec(connection_->db,QStringLiteral("PRAGMA cache_size=-65536"));
        }
    }

    bool matchesRecording(const QString& session,const QString& fingerprint) const
    {
        auto& db=connection_->db;
        return tableExists(db,QStringLiteral("observation_metadata"))
            &&readMetadata(db,QStringLiteral("session"))==session
            &&readMetadata(db,QStringLiteral("decode_fingerprint"))==fingerprint;
    }

    void initialize(const QString& session,const QString& fingerprint,
        const QVector<Variable>& variables,const QVector<Domain>& domains) override
    {
        const auto turn=writerPriority_.acquire();
        newObservationSchemaCreated_=false;stateIndexEnabled_=false;stateIndexInline_=true;
        stateIndexHealthy_=true;
        stateIndexVariables_.clear();
        // A fresh open may target a rebuilt or different file: never trust
        // cached tail positions or unflushed summary deltas.
        lastStoredSequence_.clear();bucketAccumulator_.clear();bucketAccumulatorRows_=0;envelopeWritten_.clear();tailChunks_.clear();tailSamples_.clear();
        if(session.isEmpty()||fingerprint.isEmpty())fail(QStringLiteral("session and fingerprint are required"));
        session_=session;fingerprint_=fingerprint;
        if(!writable_&&(!variables.isEmpty()||!domains.isEmpty()))
            fail(QStringLiteral("read-only observation store cannot modify dictionaries"));
        QSqlDatabase& db=connection_->db;
        bool hasMetadata=tableExists(db,QStringLiteral("observation_metadata"));
        const bool hadMetadataBeforeInitialize=hasMetadata;
        if(hasMetadata) {
            // Observations are derived from the recording; a new decode
            // fingerprint invalidates every stored row, so the derived tables are
            // dropped and rebuilt in place. The raw recording tables are never
            // touched.
            const bool sameSession=readMetadata(db,QStringLiteral("session"))==session;
            const bool sameFingerprint=readMetadata(db,QStringLiteral("decode_fingerprint"))==fingerprint;
            if(!sameSession||!sameFingerprint) {
                if(!writable_)
                    fail(QStringLiteral("observation store was built for another decode fingerprint"));
                exec(db,QStringLiteral("PRAGMA foreign_keys=OFF"));
                // Drop the whole derived schema atomically. A crash between DROP
                // statements previously left metadata pointing at missing tables.
                if(!db.transaction()) {
                    exec(db,QStringLiteral("PRAGMA foreign_keys=ON"));
                    fail(db.lastError());
                }
                try {
                    for(const QString& name:{QStringLiteral("observation_tail"),QStringLiteral("observation_block"),QStringLiteral("observation_bucket"),
                        QStringLiteral("variable_coverage"),QStringLiteral("global_coverage"),
                        QStringLiteral("observation_frame"),QStringLiteral("domain_dictionary"),
                        QStringLiteral("state_event_block"),QStringLiteral("state_activity_rollup"),
                        QStringLiteral("state_index_coverage"),QStringLiteral("variable_dictionary"),
                        QStringLiteral("observation_metadata")}) {
                        QSqlQuery drop(db);
                        if(!drop.exec(QStringLiteral("DROP TABLE IF EXISTS ")+name))fail(drop.lastError());
                    }
                    if(!db.commit())fail(db.lastError());
                } catch(...) {
                    HistorySql::rollbackOrFail(db);
                    exec(db,QStringLiteral("PRAGMA foreign_keys=ON"));
                    throw;
                }
                exec(db,QStringLiteral("PRAGMA foreign_keys=ON"));
                hasMetadata=false;
            }
        }
        if(!hasMetadata) {
            if(!writable_)fail(QStringLiteral("read-only observation database has no initialized schema"));
            QSqlQuery existing(db);
            if(!existing.exec(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")))
                fail(existing.lastError());
            if(existing.next()&&!tableExists(db,QStringLiteral("packet")))
                fail(QStringLiteral("refusing to initialize a non-recording database"));
            if(!db.transaction())fail(db.lastError());
            try {
                exec(db,QStringLiteral("CREATE TABLE observation_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE variable_dictionary(variable_key INTEGER PRIMARY KEY,variable_id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,unit TEXT NOT NULL,data_type INTEGER NOT NULL,bit_width INTEGER NOT NULL,state INTEGER NOT NULL,enums_json TEXT NOT NULL) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE domain_dictionary(domain_key INTEGER PRIMARY KEY,source TEXT NOT NULL,channel TEXT NOT NULL,clock TEXT NOT NULL,segment INTEGER NOT NULL,UNIQUE(source,channel,clock,segment)) WITHOUT ROWID"));
                // One row per (variable, fixed sequence cell). The samples live in
                // payload; the envelope columns answer window questions without
                // touching it. domain_key is -1 when a cell mixes domains.
                exec(db,QStringLiteral("CREATE TABLE observation_block(variable_key INTEGER NOT NULL,block_index INTEGER NOT NULL,first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,sample_count INTEGER NOT NULL,domain_key INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(variable_key,block_index),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX observation_block_first_time ON observation_block(variable_key,first_time_ns,block_index)"));
                exec(db,QStringLiteral("CREATE INDEX observation_block_last_time ON observation_block(variable_key,last_time_ns,block_index)"));
                // Appended chunks of a block that is still open. chunk_index is
                // the first sequence of the chunk, so replaying the same append
                // is an idempotent upsert instead of a duplicate.
                exec(db,QStringLiteral("CREATE TABLE observation_tail(variable_key INTEGER NOT NULL,block_index INTEGER NOT NULL,chunk_index INTEGER NOT NULL,first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,sample_count INTEGER NOT NULL,domain_key INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(variable_key,block_index,chunk_index),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE variable_coverage(variable_key INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,PRIMARY KEY(variable_key,first_sequence,last_sequence),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE global_coverage(first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,PRIMARY KEY(first_sequence,last_sequence)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE observation_bucket(variable_key INTEGER NOT NULL,width_ns INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,count INTEGER NOT NULL,valid_count INTEGER NOT NULL,first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_value REAL NOT NULL,max_value REAL NOT NULL,domain_key INTEGER NOT NULL,PRIMARY KEY(variable_key,width_ns,bucket_ns),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                // Frames are the union of every stored variable's (sequence,logical)
                // identity. The decoder commits one logical frame per sequence, so
                // one row per frame answers the table row count without touching
                // the observation blocks.
                exec(db,QStringLiteral("CREATE TABLE observation_frame(sequence INTEGER NOT NULL,logical INTEGER NOT NULL,time_ns INTEGER NOT NULL,PRIMARY KEY(sequence,logical)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX observation_frame_time ON observation_frame(time_ns)"));
                QSqlQuery meta(db);meta.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?)"));
                const QVector<QPair<QString,QString>> values{{QStringLiteral("store_schema"),QString::number(storeSchemaVersion)},
                    {QStringLiteral("session"),session},{QStringLiteral("decode_fingerprint"),fingerprint},
                    {QStringLiteral("bucket_status"),QStringLiteral("complete")},
                    {QStringLiteral("frame_status"),QStringLiteral("complete")}};
                for(const auto& item:values){meta.bindValue(0,item.first);meta.bindValue(1,item.second);if(!meta.exec())fail(meta.lastError());meta.finish();}
                // The recording database owns PRAGMA user_version; the observation
                // schema version lives in observation_metadata so both layers can
                // share one file without invalidating the recording.
                if(!db.commit())fail(db.lastError());
                bucketComplete_=true;frameComplete_=true;hasTail_=true;
            } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        } else {
            if(!tableExists(db,QStringLiteral("variable_dictionary"))
                ||!tableExists(db,QStringLiteral("domain_dictionary"))
                ||!tableExists(db,QStringLiteral("observation_block"))
                ||!tableExists(db,QStringLiteral("variable_coverage"))
                ||!tableExists(db,QStringLiteral("global_coverage")))
                fail(QStringLiteral("incomplete observation schema"));
            const QString schema=readMetadata(db,QStringLiteral("store_schema"));
            if(schema!=QStringLiteral("2")&&schema!=QString::number(storeSchemaVersion))
                fail(QStringLiteral("unsupported observation schema version"));
            hasTail_=tableExists(db,QStringLiteral("observation_tail"));
            if(!hasTail_&&writable_) {
                // Upgrade a v2 store in place: existing blocks stay sealed and
                // new appends use the tail table.
                exec(db,QStringLiteral("CREATE TABLE observation_tail(variable_key INTEGER NOT NULL,block_index INTEGER NOT NULL,chunk_index INTEGER NOT NULL,first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,sample_count INTEGER NOT NULL,domain_key INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(variable_key,block_index,chunk_index),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                QSqlQuery meta(db);
                meta.prepare(QStringLiteral("UPDATE observation_metadata SET value=? WHERE key='store_schema'"));
                meta.addBindValue(QString::number(storeSchemaVersion));
                if(!meta.exec())fail(meta.lastError());
                hasTail_=true;
            }
            if(readMetadata(db,QStringLiteral("session"))!=session)
                fail(QStringLiteral("session mismatch"));
            if(readMetadata(db,QStringLiteral("decode_fingerprint"))!=fingerprint)
                fail(QStringLiteral("decode fingerprint mismatch"));
            // Older stores carry rows without summaries. They keep the exact row
            // path; only a store whose every row was appended with summaries may
            // answer a long window from the bucket table.
            if(!tableExists(db,QStringLiteral("observation_bucket"))) {
                if(!writable_) {
                    bucketComplete_=false;
                } else {
                    QSqlQuery rows(db);
                    if(!rows.exec(QStringLiteral("SELECT COUNT(*) FROM observation_block"))||!rows.next())
                        fail(rows.lastError());
                    const bool empty=rows.value(0).toLongLong()==0;rows.finish();
                    exec(db,QStringLiteral("CREATE TABLE observation_bucket(variable_key INTEGER NOT NULL,width_ns INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,count INTEGER NOT NULL,valid_count INTEGER NOT NULL,first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_value REAL NOT NULL,max_value REAL NOT NULL,domain_key INTEGER NOT NULL,PRIMARY KEY(variable_key,width_ns,bucket_ns),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                    QSqlQuery meta(db);
                    meta.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?)"));
                    meta.addBindValue(QStringLiteral("bucket_status"));
                    meta.addBindValue(empty?QStringLiteral("complete"):QStringLiteral("partial"));
                    if(!meta.exec())fail(meta.lastError());
                    bucketComplete_=empty;
                }
            } else {
                QSqlQuery status(db);
                status.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key='bucket_status'"));
                if(!status.exec())fail(status.lastError());
                bucketComplete_=status.next()&&status.value(0).toString()==QStringLiteral("complete");
            }
            if(!tableExists(db,QStringLiteral("observation_frame"))) {
                if(!writable_) {
                    frameComplete_=false;
                } else {
                    QSqlQuery rows(db);
                    if(!rows.exec(QStringLiteral("SELECT COUNT(*) FROM observation_block"))||!rows.next())
                        fail(rows.lastError());
                    const bool empty=rows.value(0).toLongLong()==0;rows.finish();
                    exec(db,QStringLiteral("CREATE TABLE observation_frame(sequence INTEGER NOT NULL,logical INTEGER NOT NULL,time_ns INTEGER NOT NULL,PRIMARY KEY(sequence,logical)) WITHOUT ROWID"));
                    exec(db,QStringLiteral("CREATE INDEX observation_frame_time ON observation_frame(time_ns)"));
                    QSqlQuery meta(db);
                    meta.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?)"));
                    meta.addBindValue(QStringLiteral("frame_status"));
                    meta.addBindValue(empty?QStringLiteral("complete"):QStringLiteral("partial"));
                    if(!meta.exec())fail(meta.lastError());
                    frameComplete_=empty;
                }
            } else {
                QSqlQuery status(db);
                status.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key='frame_status'"));
                if(!status.exec())fail(status.lastError());
                frameComplete_=status.next()&&status.value(0).toString()==QStringLiteral("complete");
            }
        }
        if(!hadMetadataBeforeInitialize)newObservationSchemaCreated_=true;
        bool registerVariables=!variables.isEmpty();
        if(registerVariables&&hasMetadata) {
            QSqlQuery count(db);
            if(!count.exec(QStringLiteral("SELECT COUNT(*) FROM variable_dictionary")))
                fail(count.lastError());
            if(!count.next())fail(QStringLiteral("variable dictionary count missing"));
            registerVariables=count.value(0).toLongLong()!=variables.size();
        }
        if(registerVariables||!domains.isEmpty()) {
            requireWritable();
            if(!db.transaction())fail(db.lastError());
            try {
                if(registerVariables)
                    for(const auto& variable:variables)insertVariable(db,variable);
                for(const auto& domain:domains)insertDomain(db,domain);
                if(!db.commit())fail(db.lastError());
            } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        }
        // Reopening a writer on an already indexed V3 recording must keep the
        // derived index in sync even when the caller is not ObservationRecorder.
        // This only recognizes an existing schema; the opt-in creator remains
        // exclusive to a new, empty recording.
        if(writable_&&tableExists(db,QStringLiteral("state_event_block"))
            &&tableExists(db,QStringLiteral("state_activity_rollup"))
            &&tableExists(db,QStringLiteral("state_index_coverage"))
            &&readMetadata(db,QStringLiteral("state_index_schema"))==QStringLiteral("3")) {
            stateIndexEnabled_=true;
            QSqlQuery stateRows(db);
            if(!stateRows.exec(QStringLiteral("SELECT variable_key FROM variable_dictionary WHERE state=1")))
                fail(stateRows.lastError());
            while(stateRows.next())stateIndexVariables_.insert(stateRows.value(0).toLongLong());
            checkIterationError(stateRows);stateRows.finish();
            QSqlQuery incomplete(db);
            if(!incomplete.exec(QStringLiteral("SELECT COUNT(*) FROM state_index_coverage WHERE complete=0 OR error<>''"))
                ||!incomplete.next())fail(incomplete.lastError());
            stateIndexHealthy_=incomplete.value(0).toLongLong()==0;
            incomplete.finish();
            if(!stateIndexHealthy_) {
                QMutexLocker lock(&statsMutex_);
                stateIndexWriteStats_.error=QStringLiteral("已有状态索引覆盖不完整；写入继续维护索引，查询仍走精确观测，需显式重建后恢复。");
            }
        }
    }

    QVector<Variable> variables() override
    {
        QSqlQuery query(connection_->db);
        if(!query.exec(QStringLiteral("SELECT variable_key,variable_id,name,unit,data_type,bit_width,state,enums_json FROM variable_dictionary ORDER BY variable_key")))fail(query.lastError());
        QVector<Variable> result;
        while(query.next())result.append(variableFromDictionaryRow(query));
        return result;
    }

    std::optional<Variable> variable(const QString& id) override
    {
        QSqlQuery query(connection_->db);query.prepare(QStringLiteral(
            "SELECT variable_key,variable_id,name,unit,data_type,bit_width,state,enums_json "
            "FROM variable_dictionary WHERE variable_id=?"));
        query.addBindValue(id);if(!query.exec())fail(query.lastError());
        if(!query.next()){checkIterationError(query);return {};}
        auto result=variableFromDictionaryRow(query);checkIterationError(query);return result;
    }

    QVector<Domain> domains() override
    {
        QSqlQuery query(connection_->db);
        if(!query.exec(QStringLiteral("SELECT domain_key,source,channel,clock,segment FROM domain_dictionary ORDER BY domain_key")))fail(query.lastError());
        QVector<Domain> result;
        while(query.next())result.append({query.value(0).toLongLong(),query.value(1).toString(),query.value(2).toString(),query.value(3).toString(),query.value(4).toULongLong()});
        return result;
    }

    qint64 internDomain(const Domain& identity) override
    {
        qint64 key = -1;
        retryWriterTransaction([&] { key = internDomainOnce(identity); });
        return key;
    }

    qint64 internDomainOnce(const Domain& identity)
    {
        requireWritable();
        QSqlDatabase& db=connection_->db;
        const auto turn=writerPriority_.acquire();
        exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            const QString source=dictionaryText(identity.source);
            const QString channel=dictionaryText(identity.channel);
            const QString clock=dictionaryText(identity.clock);
            QSqlQuery find(db);
            find.prepare(QStringLiteral("SELECT domain_key FROM domain_dictionary WHERE source=? AND channel=? AND clock=? AND segment=?"));
            find.addBindValue(source);find.addBindValue(channel);find.addBindValue(clock);
            find.addBindValue(qint64(identity.segment));
            if(!find.exec())fail(find.lastError());
            if(find.next()) {
                const qint64 key=find.value(0).toLongLong();find.finish();
                exec(db,QStringLiteral("COMMIT"));
                return key;
            }
            find.finish();

            QSqlQuery maximum(db);
            if(!maximum.exec(QStringLiteral("SELECT COALESCE(MAX(domain_key),0) FROM domain_dictionary"))||!maximum.next())
                fail(maximum.lastError());
            const qint64 lastKey=maximum.value(0).toLongLong();maximum.finish();
            if(lastKey==std::numeric_limits<qint64>::max())
                fail(QStringLiteral("domain key space exhausted"));
            const qint64 key=lastKey+1;
            QSqlQuery insert(db);
            insert.prepare(QStringLiteral("INSERT INTO domain_dictionary(domain_key,source,channel,clock,segment) VALUES(?,?,?,?,?)"));
            insert.addBindValue(key);insert.addBindValue(source);insert.addBindValue(channel);
            insert.addBindValue(clock);insert.addBindValue(qint64(identity.segment));
            if(!insert.exec())fail(insert.lastError());
            insert.finish();
            exec(db,QStringLiteral("COMMIT"));
            return key;
        } catch(...) {
            QSqlQuery rollback(db);rollback.exec(QStringLiteral("ROLLBACK"));
            throw;
        }
    }

    void append(std::span<const Observation> rows,qint64 committedRawUpper) override
    {
        retryWriterTransaction([&] { appendOnce(rows, committedRawUpper); });
    }

    // One already-encoded chunk of a still-open (variable,block). Deferred
    // recording keeps these instead of raw observations: the compressed
    // payload is what eventually lands in observation_tail, and it costs
    // hundreds of bytes per block instead of a full observation copy per
    // sample.
    struct EncodedTail {
        qint64 variable=0,blockIndex=0;
        qint64 firstTime=0,lastTime=0,firstSequence=0,lastSequence=0,domain=0,samples=0;
        QByteArray payload;
    };

    void appendOnce(std::span<const Observation> rows,qint64 committedRawUpper)
    {
        requireWritable();
        if(rows.empty())return;
        for(const auto& row:rows) {
            if(row.sequence<1||row.sequence>committedRawUpper)
                fail(QStringLiteral("observation exceeds committed raw upper"));
            if(row.variable<0||row.domain<0||row.logical<0||row.ordinal<0)
                fail(QStringLiteral("invalid observation identity"));
            if(!validValue(row.raw)||!validValue(row.engineering))
                fail(QStringLiteral("invalid typed observation payload"));
        }
        QElapsedTimer timer;timer.start();
        QMap<QPair<qint64,qint64>,QVector<Observation>> groups;
        for(const auto& row:rows)groups[{row.variable,blockIndexOf(row.sequence)}].append(row);
        // Sort and deduplicate incoming rows before reserving SQLite's single
        // writer. The stored blocks are already in this identity order.
        for(auto it=groups.begin();it!=groups.end();++it) {
            auto& incoming=it.value();
            std::stable_sort(incoming.begin(),incoming.end(),rowIdentityLess);
            QVector<Observation> uniqueIncoming;
            uniqueIncoming.reserve(incoming.size());
            for(const auto& row:incoming)
                if(uniqueIncoming.isEmpty()||!sameIdentity(uniqueIncoming.last(),row))
                    uniqueIncoming.append(row);
            incoming=std::move(uniqueIncoming);
        }
        // A deferred (live) recording does not touch SQLite per append. Each
        // (variable,block) group is encoded here and only the compressed chunk
        // stays in memory until the next coverage commit flushes it into
        // observation_tail. The raw observations, including their array
        // payloads, are released as soon as this call returns, so the buffer
        // costs the compressed bytes rather than a copy per sample.
        if(deferSealing_) {
            bufferedTails_.reserve(bufferedTails_.size()+groups.size());
            for(auto it=groups.cbegin();it!=groups.cend();++it) {
                const auto& incoming=it.value();
                EncodedTail chunk;
                chunk.variable=it.key().first;
                chunk.blockIndex=it.key().second;
                chunk.firstTime=chunk.lastTime=incoming.first().timeNs;
                chunk.firstSequence=chunk.lastSequence=incoming.first().sequence;
                chunk.domain=incoming.first().domain;
                for(const auto& row:incoming) {
                    chunk.firstTime=qMin(chunk.firstTime,row.timeNs);
                    chunk.lastTime=qMax(chunk.lastTime,row.timeNs);
                    chunk.firstSequence=qMin(chunk.firstSequence,row.sequence);
                    chunk.lastSequence=qMax(chunk.lastSequence,row.sequence);
                    if(row.domain!=chunk.domain)chunk.domain=-1;
                }
                chunk.samples=incoming.size();
                chunk.payload=BlockCodec::encode(incoming);
                bufferedTails_.append(std::move(chunk));
                {QMutexLocker lock(&statsMutex_);stats_.observations+=chunk.samples;}
            }
            accumulateBuckets(rows);
            QMutexLocker lock(&statsMutex_);
            ++stats_.batches;
            stats_.writeNs+=timer.nsecsElapsed();
            return;
        }
        // Pre-encode the tail payload and its envelope before reserving the
        // single writer. The common recording path (deferred sealing) writes
        // each group as an open tail, so compression and envelope scan stay
        // off the write lock. The rare seal/overlap path re-derives both
        // under the lock because it merges existing samples first.
        struct PreparedBlock {
            qint64 firstTime=0,lastTime=0,firstSequence=0,lastSequence=0,domain=0;
            QByteArray payload;
        };
        QHash<QPair<qint64,qint64>,PreparedBlock> prepared;
        prepared.reserve(groups.size());
        for(auto it=groups.cbegin();it!=groups.cend();++it) {
            const auto& incoming=it.value();
            PreparedBlock p;
            p.firstTime=p.lastTime=incoming.first().timeNs;
            p.firstSequence=p.lastSequence=incoming.first().sequence;
            p.domain=incoming.first().domain;
            for(const auto& row:incoming) {
                p.firstTime=qMin(p.firstTime,row.timeNs);
                p.lastTime=qMax(p.lastTime,row.timeNs);
                p.firstSequence=qMin(p.firstSequence,row.sequence);
                p.lastSequence=qMax(p.lastSequence,row.sequence);
                if(row.domain!=p.domain)p.domain=-1;
            }
            p.payload=BlockCodec::encode(incoming);
            prepared.insert(it.key(),std::move(p));
        }
        QVector<StateTransitionIndex::ObservationBlockUpdate> stateUpdates;
        StateIndexWriteStats pendingStateStats;
        BucketMap buckets; // variable -> (width,bucket) -> newly stored rows
        QHash<QPair<qint64,qint64>,qint64> frames; // (sequence,logical) -> time of newly stored rows
        struct TailRow {
            qint64 variable=0,blockIndex=0,chunkIndex=0,firstTime=0,lastTime=0;
            qint64 firstSequence=0,lastSequence=0,sampleCount=0,domain=0;
            QByteArray payload;
        };
        constexpr qsizetype tailRowsPerStatement=200;
        QVector<TailRow> tailRows;
        QSqlDatabase& db=connection_->db;
        QSqlQuery writeTail(db);
        writeTail.prepare(QStringLiteral("INSERT INTO observation_tail(variable_key,block_index,chunk_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)"));
        QSqlQuery writeSealed(db);
        writeSealed.prepare(QStringLiteral("INSERT INTO observation_block(variable_key,block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) "
            "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,block_index) DO UPDATE SET "
            "first_time_ns=excluded.first_time_ns,last_time_ns=excluded.last_time_ns,"
            "first_sequence=excluded.first_sequence,last_sequence=excluded.last_sequence,"
            "sample_count=excluded.sample_count,domain_key=excluded.domain_key,payload=excluded.payload"));
        // Open blocks keep only a one-time envelope in observation_block; the
        // samples live in observation_tail. The envelope is inserted on first
        // touch and never updated on the hot path: first_* is exact, and the
        // last_* bounds are open-ended so time-bounded reads still select the
        // block (rows are filtered after decoding).
        QSqlQuery insertOpen(db);
        insertOpen.prepare(QStringLiteral("INSERT OR IGNORE INTO observation_block(variable_key,block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) "
            "VALUES(?,?,?,?,?,?,?,?,?)"));
        QSqlQuery deleteTail(db);
        deleteTail.prepare(QStringLiteral("DELETE FROM observation_tail WHERE variable_key=? AND block_index=?"));
        // Sealed blocks are complete by definition; open blocks take their
        // newest sequence from the tail rows, because the envelope's
        // last_sequence is only a first-touch snapshot.
        QSqlQuery lastStoredSequenceQuery(db);
        if(!lastStoredSequenceQuery.prepare(QStringLiteral("SELECT (SELECT MAX(last_sequence) FROM observation_tail WHERE variable_key=? AND block_index=?),(SELECT sample_count FROM observation_block WHERE variable_key=? AND block_index=?)")))
            fail(lastStoredSequenceQuery.lastError());
        qint64 inserted=0,encodedBytes=0,summaryBuildNs=0,summaryWriteNs=0;
        // Raw packets and observations share this WAL database. Reserve the
        // writer before reading existing blocks: upgrading a deferred read
        // snapshot after the raw writer commits can fail with SQLITE_BUSY.
        QElapsedTimer writerWait;writerWait.start();
        const auto turn=writerPriority_.acquire();
        try {
            exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        } catch(...) {
            QMutexLocker lock(&statsMutex_);stats_.writerWaitNs+=writerWait.nsecsElapsed();
            throw;
        }
        const qint64 writerWaitNs=writerWait.nsecsElapsed();
        QElapsedTimer writerLockTimer;
        writerLockTimer.start();
        qint64 writerLockNs = 0;
        try {
            const auto recordSummaries=[&](const QVector<Observation>& addedRows) {
                // A live recording writes frames when the block seals, not per
                // observation: one append otherwise costs one frame INSERT per
                // sample on top of the tail row, and this is the hot path.
                if(!deferSealing_) {
                    for(const auto& row:addedRows)frames.insert({row.sequence,qint64(row.logical)},row.timeNs);
                }
                QElapsedTimer summaryTimer;
                summaryTimer.start();
                for(const auto& row:addedRows) {
                    const ValueKind kind=row.engineering.kind;
                    if(kind!=ValueKind::Signed&&kind!=ValueKind::Unsigned&&kind!=ValueKind::Real)continue;
                    const double value=row.engineering.number();
                    for(const qint64 width:{bucketFineWidthNs,bucketWidthNs}) {
                    const qint64 start=bucketOf(row.timeNs,width)*width;
                    auto& agg=buckets[row.variable][{width,start}];
                    if(agg.count==0) {
                        agg.firstTime=row.timeNs;agg.lastTime=row.timeNs;
                        agg.firstSequence=row.sequence;agg.lastSequence=row.sequence;
                        agg.minTime=row.timeNs;agg.maxTime=row.timeNs;
                        agg.minValue=value;agg.maxValue=value;
                    } else {
                        if(row.timeNs<agg.firstTime){agg.firstTime=row.timeNs;agg.firstSequence=row.sequence;}
                        if(row.timeNs>agg.lastTime){agg.lastTime=row.timeNs;agg.lastSequence=row.sequence;}
                        if(value<agg.minValue){agg.minValue=value;agg.minTime=row.timeNs;}
                        if(value>agg.maxValue){agg.maxValue=value;agg.maxTime=row.timeNs;}
                    }
                    ++agg.count;if(row.quality==DataQuality::Valid)++agg.valid;
                    if(agg.domain==-2)agg.domain=row.domain;else if(agg.domain!=row.domain)agg.domain=-1;
                    }
                }
                summaryBuildNs+=summaryTimer.nsecsElapsed();
            };
            for(auto it=groups.cbegin();it!=groups.cend();++it) {
                const qint64 variable=it.key().first;
                const qint64 blockIndex=it.key().second;
                const auto& incoming=it.value();
                // Once the raw sequence has moved past this block's range no
                // further samples can arrive for it in a normal recording, so
                // merge the tail once and seal it.
                const qint64 blockFirst=(blockIndex*samplesPerBlock)+1;
                const bool complete=!deferSealing_&&committedRawUpper-blockFirst>=samplesPerBlock-1;
                const auto sequenceLess=[](const Observation& a,const Observation& b){return a.sequence<b.sequence;};
                const qint64 firstIncomingSequence=std::min_element(incoming.cbegin(),incoming.cend(),sequenceLess)->sequence;
                bool overlaps=false;
                if(!complete) {
                    // The last stored sequence of every open block is cached
                    // after each committed append. Only the first touch of a
                    // block needs the query; the hot contiguous path is a
                    // memory lookup instead of one SELECT per variable.
                    const auto cached=lastStoredSequence_.constFind(it.key());
                    qint64 lastSequence=0;
                    bool known=false;
                    if(cached!=lastStoredSequence_.cend()) {
                        lastSequence=cached.value();known=true;
                    } else {
                        lastStoredSequenceQuery.bindValue(0,variable);lastStoredSequenceQuery.bindValue(1,blockIndex);
                        lastStoredSequenceQuery.bindValue(2,variable);lastStoredSequenceQuery.bindValue(3,blockIndex);
                        if(!lastStoredSequenceQuery.exec())fail(lastStoredSequenceQuery.lastError());
                        if(lastStoredSequenceQuery.next()) {
                            const QVariant tailMax=lastStoredSequenceQuery.value(0);
                            const QVariant sealedCount=lastStoredSequenceQuery.value(1);
                            if(!sealedCount.isNull()&&sealedCount.toLongLong()>=0) {
                                // A sealed block is already complete: new rows can
                                // only be a repair/retry, so merge into it.
                                known=true;
                            } else if(!tailMax.isNull()) {
                                lastSequence=tailMax.toLongLong();known=true;
                            }
                        }
                        checkIterationError(lastStoredSequenceQuery);lastStoredSequenceQuery.finish();
                    }
                    overlaps=known&&(lastSequence==0||firstIncomingSequence<=lastSequence);
                }
                QVector<Observation> addedRows;
                addedRows.reserve(incoming.size());
                if(complete||overlaps) {
                    QVector<Observation> existing;
                    readBlockRows(db,variable,blockIndex,hasTail_,existing);
                    QVector<Observation> unique;
                    unique.reserve(existing.size()+incoming.size());
                    qsizetype storedIndex=0,incomingIndex=0;
                    const auto appendStored=[&](const Observation& row) {
                        if(unique.isEmpty()||!sameIdentity(unique.last(),row))
                            unique.append(row);
                    };
                    const auto appendIncoming=[&](const Observation& row) {
                        if(unique.isEmpty()||!sameIdentity(unique.last(),row)) {
                            unique.append(row);
                            addedRows.append(row);
                        }
                    };
                    while(storedIndex<existing.size()&&incomingIndex<incoming.size()) {
                        const auto& stored=existing.at(storedIndex);
                        const auto& next=incoming.at(incomingIndex);
                        if(sameIdentity(stored,next)) {
                            // Existing on-disk samples retain precedence if a retry
                            // or history repair reaches an existing identity.
                            appendStored(stored);
                            while(storedIndex<existing.size()
                                &&sameIdentity(existing.at(storedIndex),stored))++storedIndex;
                            while(incomingIndex<incoming.size()
                                &&sameIdentity(incoming.at(incomingIndex),stored))++incomingIndex;
                        } else if(rowIdentityLess(stored,next)) {
                            appendStored(stored);++storedIndex;
                        } else {
                            appendIncoming(next);++incomingIndex;
                        }
                    }
                    while(storedIndex<existing.size())appendStored(existing.at(storedIndex++));
                    while(incomingIndex<incoming.size())appendIncoming(incoming.at(incomingIndex++));
                    if(unique.isEmpty()||(!complete&&addedRows.isEmpty()))continue;
                    qint64 firstTime=unique.first().timeNs,lastTime=firstTime;
                    qint64 firstSequence=unique.first().sequence,lastSequence=firstSequence;
                    qint64 domain=unique.first().domain;
                    for(const auto& row:unique) {
                        firstTime=qMin(firstTime,row.timeNs);lastTime=qMax(lastTime,row.timeNs);
                        firstSequence=qMin(firstSequence,row.sequence);lastSequence=qMax(lastSequence,row.sequence);
                        if(row.domain!=domain)domain=-1;
                    }
                    const QByteArray payload=BlockCodec::encode(unique);
                    encodedBytes+=payload.size();
                    writeSealed.bindValue(0,variable);writeSealed.bindValue(1,blockIndex);
                    writeSealed.bindValue(2,firstTime);writeSealed.bindValue(3,lastTime);
                    writeSealed.bindValue(4,firstSequence);writeSealed.bindValue(5,lastSequence);
                    writeSealed.bindValue(6,qint64(unique.size()));writeSealed.bindValue(7,domain);
                    writeSealed.bindValue(8,payload);
                    if(!writeSealed.exec())fail(writeSealed.lastError());
                    writeSealed.finish();
                    if(hasTail_) {
                        deleteTail.bindValue(0,variable);deleteTail.bindValue(1,blockIndex);
                        if(!deleteTail.exec())fail(deleteTail.lastError());
                        deleteTail.finish();
                    }
                    envelopeWritten_.remove(it.key());
                    // Sealing is the only point where a deferred recording
                    // writes frame rows; the block is decoded right here anyway.
                    if(deferSealing_)writeFrames(db,unique);
                    inserted+=qint64(addedRows.size());
                } else {
                    const qint64 chunkIndex=firstIncomingSequence;
                    const PreparedBlock& block=prepared[it.key()];
                    const qint64 firstTime=block.firstTime,lastTime=block.lastTime;
                    const qint64 firstSequence=block.firstSequence,lastSequence=block.lastSequence;
                    const qint64 domain=block.domain;
                    const QByteArray& payload=block.payload;
                    encodedBytes+=payload.size();
                    if(!envelopeWritten_.contains(it.key())) {
                        insertOpen.bindValue(0,variable);insertOpen.bindValue(1,blockIndex);
                        insertOpen.bindValue(2,firstTime);insertOpen.bindValue(3,lastTime);
                        insertOpen.bindValue(4,firstSequence);insertOpen.bindValue(5,lastSequence);
                        insertOpen.bindValue(6,qint64(-1));insertOpen.bindValue(7,domain);
                        // Empty QByteArray() is a null QVariant and would bind
                        // SQL NULL into a NOT NULL column; the literal empty
                        // array is a zero-length BLOB.
                        insertOpen.bindValue(8,QByteArray(""));
                        if(!insertOpen.exec())fail(insertOpen.lastError());
                        insertOpen.finish();
                        envelopeWritten_.insert(it.key());
                    }
                    if(hasTail_) {
                        tailRows.append({variable,blockIndex,chunkIndex,firstTime,lastTime,
                            firstSequence,lastSequence,qint64(incoming.size()),domain,payload});
                    }
                    addedRows=incoming;
                    inserted+=qint64(incoming.size());
                }
                if(addedRows.isEmpty())continue;
                if(stateIndexEnabled_&&stateIndexVariables_.contains(variable))
                    stateUpdates.append({variable,blockIndex,addedRows});
                recordSummaries(addedRows);
            }
            // One multi-row INSERT per chunk instead of one statement per
            // (variable,block): a wide packet otherwise pays a statement
            // round-trip per observation, which is what pushed the append
            // cost past the frame budget.
            for(const auto& row:tailRows) {
                writeTail.bindValue(0,row.variable);writeTail.bindValue(1,row.blockIndex);
                writeTail.bindValue(2,row.chunkIndex);writeTail.bindValue(3,row.firstTime);
                writeTail.bindValue(4,row.lastTime);writeTail.bindValue(5,row.firstSequence);
                writeTail.bindValue(6,row.lastSequence);writeTail.bindValue(7,row.sampleCount);
                writeTail.bindValue(8,row.domain);writeTail.bindValue(9,row.payload);
                if(!writeTail.exec())fail(writeTail.lastError());
                writeTail.finish();
            }
            // A live recording defers the numeric summaries: its bucket deltas
            // are merged into the in-memory accumulator after commit and
            // flushed by the shared writer-priority batch below. Direct store
            // users keep summaries in the same transaction so a single append
            // is immediately query-ready.
            if(!buckets.isEmpty()&&!deferSealing_) {
                QElapsedTimer summaryWriteTimer;summaryWriteTimer.start();
                writeBucketMap(db,buckets);
                summaryWriteNs+=summaryWriteTimer.nsecsElapsed();
            }
            if(!frames.isEmpty()) {
                QSqlQuery frameWrite(db);
                if(!frameWrite.prepare(QStringLiteral("INSERT OR IGNORE INTO observation_frame(sequence,logical,time_ns) VALUES(?,?,?)")))
                    fail(frameWrite.lastError());
                for(auto it=frames.cbegin();it!=frames.cend();++it) {
                    frameWrite.bindValue(0,it.key().first);frameWrite.bindValue(1,it.key().second);
                    frameWrite.bindValue(2,it.value());
                    if(!frameWrite.exec())fail(frameWrite.lastError());
                    frameWrite.finish();
                }
            }
            if(stateIndexEnabled_&&!stateUpdates.isEmpty()) {
                QSet<qint64> affected;
                QVector<qint64> affectedKeys;
                for(const auto& update:stateUpdates)if(!affected.contains(update.variableKey)) {
                    affected.insert(update.variableKey);affectedKeys.append(update.variableKey);
                }
                exec(db,QStringLiteral("SAVEPOINT state_transition_updates"));
                try {
                    static const std::atomic_bool neverCancelled{false};
                    pendingStateStats=StateTransitionIndex::Writer::append(
                        db,stateUpdates,neverCancelled);
                    exec(db,QStringLiteral("RELEASE state_transition_updates"));
                } catch(const std::exception& error) {
                    exec(db,QStringLiteral("ROLLBACK TO state_transition_updates"));
                    exec(db,QStringLiteral("RELEASE state_transition_updates"));
                    QString indexError=QString::fromUtf8(error.what());
                    try {
                        StateTransitionIndex::Writer::invalidateCoverage(db,affectedKeys,indexError);
                    } catch(const std::exception& invalidateError) {
                        indexError+=QStringLiteral("; coverage invalidation failed: ")
                            +QString::fromUtf8(invalidateError.what());
                        {
                            QMutexLocker lock(&statsMutex_);
                            stateIndexWriteStats_.error=indexError;
                        }
                        // If the old complete watermark cannot be durably
                        // invalidated, committing new observations could make
                        // an unchanged frozen upper appear complete. Roll back
                        // this whole observation batch instead.
                        throw std::runtime_error(indexError.toUtf8().constData());
                    }
                    stateIndexHealthy_=false;pendingStateStats.error=indexError;
                }
            }
            if(!db.commit())fail(db.lastError());
            writerLockNs = writerLockTimer.nsecsElapsed();
        } catch(...) {
            HistorySql::rollbackOrFail(db);
            writerLockNs = writerLockTimer.nsecsElapsed();
            recordWriterLock(writerLockNs);
            QMutexLocker lock(&statsMutex_);stats_.writerWaitNs+=writerWaitNs;
            throw;
        }
        // The rows are durable: publish their last sequence so the next
        // append can classify overlap without a per-variable SELECT.
        for(auto it=groups.cbegin();it!=groups.cend();++it) {
            const auto preparedIt=prepared.constFind(it.key());
            if(preparedIt==prepared.cend())continue;
            qint64& last=lastStoredSequence_[it.key()];
            last=qMax(last,preparedIt.value().lastSequence);
        }
        // The observation rows are durable now; keep their numeric bucket
        // deltas in memory until the shared summary batch flushes them.
        if(deferSealing_&&!buckets.isEmpty())mergeAccumulatedBuckets(buckets);
        QMutexLocker lock(&statsMutex_);stats_.observations+=inserted;++stats_.batches;
        stats_.writeNs+=timer.nsecsElapsed();stats_.bytes+=encodedBytes;
        stats_.writerLockNs+=writerLockNs;
        stats_.writerWaitNs+=writerWaitNs;
        stats_.maxWriterLockNs=qMax(stats_.maxWriterLockNs,writerLockNs);
        stats_.summaryBuildNs+=summaryBuildNs;
        stats_.summaryWriteNs+=summaryWriteNs;
        stateIndexWriteStats_.eventsWritten+=pendingStateStats.eventsWritten;
        stateIndexWriteStats_.blocksWritten+=pendingStateStats.blocksWritten;
        stateIndexWriteStats_.rollupsWritten+=pendingStateStats.rollupsWritten;
        stateIndexWriteStats_.bytesWritten+=pendingStateStats.bytesWritten;
        stateIndexWriteStats_.buildNs+=pendingStateStats.buildNs;
        stateIndexWriteStats_.appendCalls+=pendingStateStats.appendCalls;
        stateIndexWriteStats_.observationsIndexed+=pendingStateStats.observationsIndexed;
        stateIndexWriteStats_.eventPayloadReads+=pendingStateStats.eventPayloadReads;
        stateIndexWriteStats_.eventPayloadReadBytes+=pendingStateStats.eventPayloadReadBytes;
        stateIndexWriteStats_.eventPayloadDecodeNs+=pendingStateStats.eventPayloadDecodeNs;
        stateIndexWriteStats_.eventPayloadEncodeNs+=pendingStateStats.eventPayloadEncodeNs;
        stateIndexWriteStats_.frontierReads+=pendingStateStats.frontierReads;
        stateIndexWriteStats_.frontierWrites+=pendingStateStats.frontierWrites;
        stateIndexWriteStats_.rollupRowsRead+=pendingStateStats.rollupRowsRead;
        stateIndexWriteStats_.rollupPayloadReadBytes+=pendingStateStats.rollupPayloadReadBytes;
        stateIndexWriteStats_.rollupDecodeNs+=pendingStateStats.rollupDecodeNs;
        stateIndexWriteStats_.rollupPayloadEncodeNs+=pendingStateStats.rollupPayloadEncodeNs;
        stateIndexWriteStats_.rollupLookupQueries+=pendingStateStats.rollupLookupQueries;
        stateIndexWriteStats_.rollupInserts+=pendingStateStats.rollupInserts;
        stateIndexWriteStats_.rollupUpserts+=pendingStateStats.rollupUpserts;
        stateIndexWriteStats_.indexSqlStatements+=pendingStateStats.indexSqlStatements;
        stateIndexWriteStats_.indexSqlNs+=pendingStateStats.indexSqlNs;
        if(!pendingStateStats.error.isEmpty())stateIndexWriteStats_.error=pendingStateStats.error;
    }

    void markCoverage(const QVector<qint64>& variableKeys,Range scanned,qint64 committedRawUpper) override
    {
        retryWriterTransaction([&] { markCoverageOnce(variableKeys, scanned, committedRawUpper); });
    }

    void markCoverageOnce(const QVector<qint64>& variableKeys,Range scanned,qint64 committedRawUpper)
    {
        requireWritable();validateCoverageRange(scanned,committedRawUpper);
        if(variableKeys.isEmpty())return;
        const auto turn=writerPriority_.acquire();
        QSqlDatabase& db=connection_->db;exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            for(qint64 key:variableKeys)addMergedRange(db,QStringLiteral("variable_coverage"),QStringLiteral("variable_key"),key,scanned);
            if(stateIndexEnabled_&&stateIndexHealthy_)
                StateTransitionIndex::Writer::advanceCoverage(db,variableKeys,scanned,committedRawUpper);
            if(!db.commit())fail(db.lastError());
        } catch(...) {HistorySql::rollbackOrFail(db);throw;}
    }

    void markAllCoverage(Range scanned,qint64 committedRawUpper) override
    {
        retryWriterTransaction([&] { markAllCoverageOnce(scanned, committedRawUpper); });
    }

    void markAllCoverageOnce(Range scanned,qint64 committedRawUpper)
    {
        requireWritable();validateCoverageRange(scanned,committedRawUpper);
        const auto turn=writerPriority_.acquire();
        QSqlDatabase& db=connection_->db;exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            flushBufferedTailsLocked(db);
            addMergedRange(db,QStringLiteral("global_coverage"),{},0,scanned);
            if(deferSealing_&&(bucketAccumulatorRows_>=bucketFlushRows||bucketFlushTimer_.elapsed()>=bucketFlushMs))
                flushBucketAccumulatorLocked(db);
            if(stateIndexEnabled_&&stateIndexHealthy_)
                StateTransitionIndex::Writer::advanceCoverage(db,{},scanned,committedRawUpper);
            if(!db.commit())fail(db.lastError());
        }
        catch(...) {HistorySql::rollbackOrFail(db);throw;}
    }

    QVector<Range> coverage(qint64 variableKey,qint64 upperSequence) override
    {
        QVector<Range> ranges;
        if(upperSequence<1)return ranges;
        QSqlQuery global(connection_->db);
        if(!global.exec(QStringLiteral("SELECT first_sequence,last_sequence FROM global_coverage ORDER BY first_sequence")))fail(global.lastError());
        while(global.next())ranges.append({global.value(0).toLongLong(),global.value(1).toLongLong()});
        QSqlQuery specific(connection_->db);specific.prepare(QStringLiteral("SELECT first_sequence,last_sequence FROM variable_coverage WHERE variable_key=? ORDER BY first_sequence"));
        specific.addBindValue(variableKey);if(!specific.exec())fail(specific.lastError());
        while(specific.next())ranges.append({specific.value(0).toLongLong(),specific.value(1).toLongLong()});
        return mergeRanges(std::move(ranges),upperSequence);
    }

    QVector<Observation> latestByDomain(const ReadRequest& request,bool validOnly=false) override
    {
        QVector<Observation> result;
        if(request.fromNs>request.toNs||request.upperSequence<1||request.variables.isEmpty()||request.domains.isEmpty())return result;
        QSet<qint64> variableSet,domainSet;
        for(const qint64 variable:request.variables)variableSet.insert(variable);
        for(const qint64 domain:request.domains)domainSet.insert(domain);
        for(const qint64 variable:variableSet) {
            QSet<qint64> satisfied;
            const BlockSpan span=spanForBlocks(connection_->db,variable,request);
            if(span.empty())continue;
            for(qint64 blockIndex=span.last;blockIndex>=span.first&&satisfied.size()<domainSet.size();--blockIndex) {
                QVector<Observation> rows;
                readBlockRows(connection_->db,variable,blockIndex,hasTail_,rows,&observationReadStats_,&statsMutex_);
                QVector<Observation> candidates;
                for(const auto& row:rows) {
                    if(satisfied.contains(row.domain))continue;
                    if(!rowInRequest(row,request))continue;
                    if(!domainSet.contains(row.domain))continue;
                    if(validOnly&&row.quality!=DataQuality::Valid)continue;
                    candidates.append(row);
                }
                std::stable_sort(candidates.begin(),candidates.end(),
                    [&](const Observation& left,const Observation& right){return rowOrderGreater(left,right,request.productionTime);});
                for(const auto& row:candidates) {
                    if(satisfied.contains(row.domain))continue;
                    satisfied.insert(row.domain);
                    result.append(row);
                }
            }
        }
        return result;
    }

    void visit(const ReadRequest& request,const std::atomic_bool& cancel,
        const std::function<bool(const Observation&)>& visitor) override
    {
        if(request.fromNs>request.toNs||request.upperSequence<1||request.variables.isEmpty())return;
        if(cancel.load(std::memory_order_relaxed))return;
        QSet<qint64> unique;
        for(const qint64 variable:request.variables) {
            if(cancel.load(std::memory_order_relaxed))return;
            if(unique.contains(variable))continue;
            unique.insert(variable);
            const BlockSpan span=spanForBlocks(connection_->db,variable,request);
            if(span.empty())continue;
            const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,hasTail_,&observationReadStats_,&statsMutex_);
            for(const auto& block:blocks) {
                if(cancel.load(std::memory_order_relaxed))return;
                QVector<Observation> rows;
                decodeStoredBlock(block,rows);
                for(const auto& row:rows) {
                    if(cancel.load(std::memory_order_relaxed))return;
                    if(!rowInRequest(row,request))continue;
                    if(!visitor(row))return;
                }
            }
        }
    }

    QVector<Observation> readPage(const ReadRequest& request,
        const std::optional<Observation>& after,int limit) override
    {
        QVector<Observation> result;
        if(request.variables.size()!=1)fail(QStringLiteral("readPage requires one variable key"));
        if(request.fromNs>request.toNs||request.upperSequence<1||limit<=0)return result;
        const qint64 variable=request.variables.first();
        if(after) {
            if(after->variable!=variable)fail(QStringLiteral("page cursor variable mismatch"));
            if(request.productionTime&&!after->productionNs)
                fail(QStringLiteral("production-time page cursor has no production timestamp"));
        }
        if(!request.productionTime) {
            std::optional<ObservationPageKey> key;
            if(after)key=ObservationPageKey{after->timeNs,after->sequence,after->logical,after->ordinal};
            return readDirectedPage(request,key,limit,PageDirection::Forward,PageBoundary::Exclusive);
        }
        const BlockSpan span=spanForBlocks(connection_->db,variable,request);
        if(span.empty())return result;
        const int requested=qMin(limit,maximumPageSize);
        result.reserve(requested);
        qint64 first=span.first;
        if(after&&!request.productionTime)first=qMax(span.first,blockIndexOf(after->sequence)-1);
        // ponytail: page 1 of a day-long window used to SHA-1-through the whole span: the old
        // loadBlocks(first,span.last) pulled ~45k blocks (1.2 s) to emit 512 rows. Walk the
        // blocks in small chunks and stop as soon as the page is full.
        constexpr qint64 kChunk=8;
        for(qint64 block=first;block<=span.last;block+=kChunk) {
            const auto blocks=loadBlocks(connection_->db,variable,block,qMin(span.last,block+kChunk-1),hasTail_,&observationReadStats_,&statsMutex_);
            for(const auto& stored:blocks) {
                QVector<Observation> rows;
                decodeStoredBlock(stored,rows);
                for(const auto& row:rows) {
                    if(!rowInRequest(row,request))continue;
                    if(after&&!rowAfterCursor(row,*after,request.productionTime))continue;
                    result.append(row);
                    if(result.size()>=requested)return result;
                }
            }
        }
        return result;
    }

    QVector<Observation> readDirectedPage(const ReadRequest& request,
        const std::optional<ObservationPageKey>& cursor,int limit,
        PageDirection direction,PageBoundary boundary=PageBoundary::Exclusive) override
    {
        QVector<Observation> result;
        if(request.variables.size()!=1)fail(QStringLiteral("readDirectedPage requires one variable key"));
        if(request.fromNs>request.toNs||request.upperSequence<1||limit<=0)return result;
        // The v3 block envelope indexes receive time. State-change navigation
        // uses that basis; production-time paging has no block envelope and
        // must not silently turn into a whole-history decode.
        if(request.productionTime)
            fail(QStringLiteral("directed SQLite pages require receive-time ordering"));
        qint64 pageFrom=request.fromNs,pageTo=request.toNs;
        if(cursor) {
            if(direction==PageDirection::Forward)pageFrom=qMax(pageFrom,cursor->timeNs);
            else pageTo=qMin(pageTo,cursor->timeNs);
            if(pageFrom>pageTo)return result;
        }
        const qint64 variable=request.variables.first();
        const int requested=qMin(limit,maximumPageSize);
        result.reserve(requested);
        const auto sortAndTrim=[&] {
            std::stable_sort(result.begin(),result.end(),[&](const Observation& left,const Observation& right) {
                return direction==PageDirection::Forward
                    ?rowOrderLess(left,right,false):rowOrderLess(right,left,false);
            });
            if(result.size()>requested)result.resize(requested);
        };
        QSet<qint64> visited;
        const auto considerBlock=[&](qint64 blockIndex) {
            if(hasTail_) {
                if(visited.contains(blockIndex))return;
                visited.insert(blockIndex);
            }
            QVector<Observation> rows;
            readBlockRows(connection_->db,variable,blockIndex,hasTail_,rows,&observationReadStats_,&statsMutex_);
            for(const auto& row:rows) {
                if(!rowInRequest(row,request))continue;
                if(cursor&&!rowMatchesDirectedPage(row,*cursor,false,direction,boundary))continue;
                result.append(row);
            }
            if(result.size()>=requested)sortAndTrim();
        };

        // An append can extend a sealed block using durable tail chunks.
        // The sealed envelope alone may end before the page cursor, even
        // though one of its chunks contains the next five hundred frames.
        const bool forward=direction==PageDirection::Forward;
        QString tailSql;
        if(hasTail_) {
            tailSql=forward
                ? QStringLiteral(" UNION ALL SELECT block_index,first_time_ns,first_sequence FROM observation_tail ")
                : QStringLiteral(" UNION ALL SELECT block_index,last_time_ns,last_sequence FROM observation_tail ");
            tailSql+=QStringLiteral("WHERE variable_key=? AND first_sequence<=? AND last_time_ns>=? AND first_time_ns<=? ");
            if(cursor&&boundary!=PageBoundary::IncludeEqualTime)
                tailSql+=forward?QStringLiteral("AND (last_time_ns>? OR last_sequence>=?) ")
                                :QStringLiteral("AND (first_time_ns<? OR first_sequence<=?) ");
        }
        const auto bindTail=[&](QSqlQuery& query) {
            if(!hasTail_)return;
            query.addBindValue(variable);query.addBindValue(request.upperSequence);
            query.addBindValue(pageFrom);query.addBindValue(pageTo);
            if(cursor&&boundary!=PageBoundary::IncludeEqualTime) {
                query.addBindValue(cursor->timeNs);query.addBindValue(cursor->sequence);
            }
        };

        if(direction==PageDirection::Forward) {
            // last_time_ns is the selective seek key: a near-tail page starts
            // at blocks that can reach the cursor instead of walking the
            // earlier block-index prefix. first_time_ns orders the envelopes
            // so the next unseen block is a lower bound for early termination.
            QSqlQuery blocks(connection_->db);blocks.setForwardOnly(true);
            const bool cursorBoundsEqualTime=cursor&&boundary!=PageBoundary::IncludeEqualTime
                &&cursor->timeNs>=request.fromNs;
            if(cursorBoundsEqualTime) {
                // Split the strict-time suffix from the equal-time sequence
                // tail. The composite index can seek directly to the cursor's
                // block for equal timestamps instead of stepping over every
                // earlier block that shares that timestamp.
                blocks.prepare(QStringLiteral(
                    "SELECT block_index,first_time_ns,first_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns>? AND first_time_ns<=? "
                    "UNION ALL "
                    "SELECT block_index,first_time_ns,first_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns=? AND first_time_ns<=? AND block_index>=? ") + tailSql + QStringLiteral(" ORDER BY first_time_ns,block_index"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(pageFrom);blocks.addBindValue(pageTo);
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(pageFrom);blocks.addBindValue(pageTo);blocks.addBindValue(blockIndexOf(cursor->sequence));
            } else {
                blocks.prepare(QStringLiteral(
                    "SELECT block_index,first_time_ns,first_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns>=? AND first_time_ns<=? ") + tailSql + QStringLiteral(" ORDER BY first_time_ns,block_index"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(pageFrom);blocks.addBindValue(pageTo);
            }
            bindTail(blocks);
            if(!blocks.exec())fail(blocks.lastError());
            while(blocks.next()) {
                const qint64 blockIndex=blocks.value(0).toLongLong();
                const qint64 firstTime=blocks.value(1).toLongLong();
                const qint64 firstSequence=blocks.value(2).toLongLong();
                if(result.size()>=requested&&(firstTime>result.last().timeNs
                        ||(firstTime==result.last().timeNs&&firstSequence>result.last().sequence)))break;
                considerBlock(blockIndex);
            }
            checkIterationError(blocks);
        } else {
            const qint64 upperTime=pageTo;
            // Irregular blocks may straddle the cursor. Decode those first;
            // their eligible rows can lie anywhere below the cursor despite
            // the block's later maximum timestamp.
            QSqlQuery overlap(connection_->db);overlap.setForwardOnly(true);
            const bool cursorBoundsEqualTime=cursor&&boundary!=PageBoundary::IncludeEqualTime
                &&cursor->timeNs<=request.toNs;
            if(cursorBoundsEqualTime) {
                overlap.prepare(QStringLiteral(
                    "SELECT block_index FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns>? AND last_time_ns>=? AND first_time_ns<=? "
                    "AND NOT (first_time_ns=? AND first_sequence>?) "
                    "ORDER BY last_time_ns DESC,block_index DESC"));
                overlap.addBindValue(variable);overlap.addBindValue(request.upperSequence);
                overlap.addBindValue(upperTime);overlap.addBindValue(pageFrom);overlap.addBindValue(upperTime);
                overlap.addBindValue(upperTime);overlap.addBindValue(cursor->sequence);
            } else {
                overlap.prepare(QStringLiteral(
                    "SELECT block_index FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns>? AND last_time_ns>=? AND first_time_ns<=? "
                    "ORDER BY last_time_ns DESC,block_index DESC"));
                overlap.addBindValue(variable);overlap.addBindValue(request.upperSequence);
                overlap.addBindValue(upperTime);overlap.addBindValue(pageFrom);overlap.addBindValue(upperTime);
            }
            if(!overlap.exec())fail(overlap.lastError());
            while(overlap.next())considerBlock(overlap.value(0).toLongLong());
            checkIterationError(overlap);

            // Complete blocks at or before the cursor are visited from the
            // indexed end. Once the next block's max is below the last page
            // key, neither it nor any later block can contribute a row.
            QSqlQuery blocks(connection_->db);blocks.setForwardOnly(true);
            if(cursorBoundsEqualTime) {
                // Split blocks strictly before the cursor time from its
                // equal-time sequence prefix. This lets the index skip all
                // later same-time blocks even when the source upper bound is
                // much newer than the cursor.
                blocks.prepare(QStringLiteral(
                    "SELECT block_index,last_time_ns,last_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns<? AND last_time_ns>=? "
                    "UNION ALL "
                    "SELECT block_index,last_time_ns,last_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns=? AND block_index<=? ") + tailSql + QStringLiteral(" ORDER BY last_time_ns DESC,block_index DESC"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(upperTime);blocks.addBindValue(pageFrom);
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(upperTime);blocks.addBindValue(blockIndexOf(cursor->sequence));
            } else {
                blocks.prepare(QStringLiteral(
                    "SELECT block_index,last_time_ns,last_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns<=? AND last_time_ns>=? ") + tailSql + QStringLiteral(" ORDER BY last_time_ns DESC,block_index DESC"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(upperTime);blocks.addBindValue(pageFrom);
            }
            bindTail(blocks);
            if(!blocks.exec())fail(blocks.lastError());
            while(blocks.next()) {
                const qint64 blockIndex=blocks.value(0).toLongLong();
                const qint64 lastTime=blocks.value(1).toLongLong();
                const qint64 lastSequence=blocks.value(2).toLongLong();
                if(result.size()>=requested&&(lastTime<result.last().timeNs
                        ||(lastTime==result.last().timeNs&&lastSequence<result.last().sequence)))break;
                considerBlock(blockIndex);
            }
            checkIterationError(blocks);
        }
        sortAndTrim();
        return result;
    }

    std::optional<Observation> readExact(const ReadRequest& request,
        const ObservationPageKey& identity) override
    {
        if(request.variables.size()!=1)fail(QStringLiteral("readExact requires one variable key"));
        if(request.fromNs>request.toNs||request.upperSequence<1||identity.sequence<1
            ||identity.sequence>request.upperSequence||identity.timeNs<request.fromNs||identity.timeNs>request.toNs)return {};
        const qint64 variable=request.variables.first();
        QVector<Observation> rows;
        readBlockRows(connection_->db,variable,blockIndexOf(identity.sequence),hasTail_,rows,&observationReadStats_,&statsMutex_);
        std::optional<Observation> result;
        for(const auto& row:rows) {
            if(row.sequence!=identity.sequence||row.logical!=identity.logical)continue;
            if(!rowInRequest(row,request))continue;
            const std::optional<qint64> rowTime=request.productionTime?row.productionNs:std::optional<qint64>(row.timeNs);
            if(!rowTime||*rowTime!=identity.timeNs)continue;
            if(identity.ordinal&&row.ordinal!=*identity.ordinal)continue;
            if(!result||row.ordinal<result->ordinal)result=row;
        }
        return result;
    }
    std::unique_ptr<ObservationCursor> cursor(const ReadRequest& request) override
    {
        return std::make_unique<BlockObservationCursor>(connection_->db,request,hasTail_,
            &observationReadStats_,&statsMutex_);
    }

    QVector<Observation> nearest(const ReadRequest& request,qint64 targetNs) override
    {
        QVector<Observation> result;
        if(request.variables.size()!=1||request.fromNs>request.toNs||request.upperSequence<1)return result;
        const qint64 variable=request.variables.first();
        const BlockSpan span=spanForBlocks(connection_->db,variable,request);
        if(span.empty())return result;
        const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,hasTail_,&observationReadStats_,&statsMutex_);
        QVector<QVector<Observation>> decoded;
        decoded.reserve(blocks.size());
        for(const auto& block:blocks) {
            QVector<Observation> rows;
            decodeStoredBlock(block,rows);
            QVector<Observation> kept;
            kept.reserve(rows.size());
            for(const auto& row:rows)if(rowInRequest(row,request))kept.append(row);
            decoded.append(std::move(kept));
        }
        std::optional<qint64> previous,next;
        for(const auto& rows:decoded)for(const auto& row:rows) {
            const qint64 time=orderTime(row,request.productionTime);
            if(time<=targetNs&&(!previous||time>*previous))previous=time;
            if(time>=targetNs&&(!next||time<*next))next=time;
        }
        QVector<qint64> groups;
        if(previous)groups.append(*previous);
        if(next&&(!previous||*next!=*previous))groups.append(*next);
        for(const qint64 time:groups)for(const auto& rows:decoded)for(const auto& row:rows)
            if(orderTime(row,request.productionTime)==time)result.append(row);
        std::stable_sort(result.begin(),result.end(),
            [&](const Observation& left,const Observation& right){return rowOrderLess(left,right,request.productionTime);});
        return result;
    }

    qint64 count(const ReadRequest& request) override
    {
        if(request.fromNs>request.toNs||request.upperSequence<1||request.variables.isEmpty())return 0;
        qint64 result=0;QSet<qint64> unique;
        for(const qint64 variable:request.variables) {
            if(unique.contains(variable))continue;
            unique.insert(variable);
            const BlockSpan span=spanForBlocks(connection_->db,variable,request);
            if(span.empty())continue;
            QSqlQuery query(connection_->db);
            query.setForwardOnly(true);
            query.prepare(QStringLiteral("SELECT block_index,first_time_ns,last_time_ns,last_sequence,sample_count,length(payload) FROM observation_block WHERE variable_key=? AND block_index>=? AND block_index<=?"));
            query.addBindValue(variable);query.addBindValue(span.first);query.addBindValue(span.last);
            if(!query.exec())fail(query.lastError());
            while(query.next()) {
                const qint64 blockIndex=query.value(0).toLongLong();
                const qint64 firstTime=query.value(1).toLongLong();
                const qint64 lastTime=query.value(2).toLongLong();
                const qint64 lastSequence=query.value(3).toLongLong();
                const qint64 sampleCount=query.value(4).toLongLong();
                const qint64 payloadBytes=query.value(5).toLongLong();
                // A sealed block wholly inside the window needs no decode. Open
                // blocks carry sample_count=-1 and are decoded from block+tail.
                if(!request.productionTime&&firstTime>=request.fromNs
                    &&lastTime<=request.toNs&&lastSequence<=request.upperSequence) {
                    if(sampleCount>=0) {
                        result+=sampleCount;
                        continue;
                    }
                    // Deferred sealing leaves the envelope open with an empty
                    // payload and small tail chunks. Summing their row counts is
                    // cheaper than decoding every one of them for a total.
                    if(hasTail_&&payloadBytes==0) {
                        QSqlQuery tail(connection_->db);
                        tail.prepare(QStringLiteral("SELECT COALESCE(SUM(sample_count),0) FROM observation_tail WHERE variable_key=? AND block_index=?"));
                        tail.addBindValue(variable);tail.addBindValue(blockIndex);
                        if(!tail.exec()||!tail.next())fail(tail.lastError());
                        result+=tail.value(0).toLongLong();
                        continue;
                    }
                }
                QVector<Observation> rows;
                readBlockRows(connection_->db,variable,blockIndex,hasTail_,rows,&observationReadStats_,&statsMutex_);
                for(const auto& row:rows)if(rowInRequest(row,request))++result;
            }
            checkIterationError(query);
        }
        return result;
    }

    qint64 frameCount(const ReadRequest& request) override
    {
        if(request.fromNs>request.toNs||request.upperSequence<1||request.variables.isEmpty())return 0;
        if(request.bucketNs<0)fail(QStringLiteral("frame-count bucket width must be nonnegative"));
        if(request.bucketNs==0&&!request.productionTime) {
            // The frame table is the union of every stored variable's
            // (sequence,logical), written alongside every appended row; counting
            // it replaces decoding every block just to display the row total.
            if(frameComplete_) {
                QSqlQuery query(connection_->db);
                if(!query.prepare(QStringLiteral("SELECT COUNT(*) FROM observation_frame WHERE time_ns>=? AND time_ns<=? AND sequence<=?")))
                    fail(query.lastError());
                query.addBindValue(request.fromNs);query.addBindValue(request.toNs);
                query.addBindValue(request.upperSequence);
                if(!query.exec()||!query.next())fail(query.lastError());
                return query.value(0).toLongLong();
            }
            QVector<quint64> bits;QSet<quint64> extras;
            frameBits(request,request.variables,bits,extras);
            qint64 count=qint64(extras.size());
            for(const quint64 word:bits)count+=qint64(__builtin_popcountll(word));
            return count;
        }
        QSet<QPair<qint64,qint64>> groups;QSet<qint64> unique;
        for(const qint64 variable:request.variables) {
            if(unique.contains(variable))continue;
            unique.insert(variable);
            const BlockSpan span=spanForBlocks(connection_->db,variable,request);
            if(span.empty())continue;
            const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,hasTail_,&observationReadStats_,&statsMutex_);
            for(const auto& block:blocks) {
                QVector<Observation> rows;
                decodeStoredBlock(block,rows);
                for(const auto& row:rows) {
                    if(!rowInRequest(row,request))continue;
                    if(request.bucketNs>0)groups.insert({row.domain,bucketOf(orderTime(row,request.productionTime),request.bucketNs)});
                    else groups.insert({row.sequence,qint64(row.logical)});
                }
            }
        }
        return groups.size();
    }

    // Distinct (sequence,logical) frames, read from identity columns only. Frames
    // with logical 0 (the common case) live in a bitmap; the rest in a small set.
    void frameBits(const ReadRequest& request,const QVector<qint64>& variables,
        QVector<quint64>& bits,QSet<quint64>& extras)
    {
        bits.resize(request.upperSequence/64+2);
        QSet<qint64> unique;
        for(const qint64 variable:variables) {
            if(unique.contains(variable))continue;
            unique.insert(variable);
            const BlockSpan span=spanForBlocks(connection_->db,variable,request);
            if(span.empty())continue;
            const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,hasTail_,&observationReadStats_,&statsMutex_);
            for(const auto& block:blocks) {
                QVector<qint64> timeNs,sequence,logical;
                decodeStoredBlockKeys(block,timeNs,sequence,logical);
                for(int index=0;index<sequence.size();++index) {
                    const qint64 seq=sequence.at(index);
                    if(seq>request.upperSequence)continue;
                    const qint64 time=timeNs.at(index);
                    if(time<request.fromNs||time>request.toNs)continue;
                    if(logical.at(index)==0)bits[size_t(seq>>6)]|=quint64(1)<<(seq&63);
                    else extras.insert((quint64(seq)<<32)|quint64(quint32(logical.at(index))));
                }
            }
        }
    }

    bool enableStateIndexForNewRecording(bool inlineMaintenance=true) override
    {
        requireWritable();QString diagnostic;
        const bool wasMaintainingExisting=stateIndexEnabled_&&!newObservationSchemaCreated_;
        const bool provisioned=StateTransitionIndex::Writer::enableForNewRecording(
            connection_->db,newObservationSchemaCreated_,variables(),&diagnostic);
        stateIndexInline_=inlineMaintenance;
        stateIndexEnabled_=inlineMaintenance&&(provisioned||wasMaintainingExisting);
        stateIndexHealthy_=provisioned;
        stateIndexVariables_.clear();
        if(provisioned||wasMaintainingExisting)for(const auto& variable:variables())
            if(variable.state)stateIndexVariables_.insert(variable.key);
        if(!provisioned&&!diagnostic.isEmpty()) {
            QMutexLocker lock(&statsMutex_);stateIndexWriteStats_.error=diagnostic;
        }
        return provisioned||wasMaintainingExisting;
    }
    StateIndexReadResult readStateIndex(const StateIndexReadRequest& request,
        const std::atomic_bool& cancel) override
    {
        auto boundRequest=request;
        if(boundRequest.recordFile.isEmpty())boundRequest.recordFile=path_;
        return StateTransitionIndex::Reader::read(connection_->db,session_,boundRequest,cancel);
    }
    StateIndexWriteStats stateIndexStatistics() const override
    {QMutexLocker lock(&statsMutex_);return stateIndexWriteStats_;}
    ObservationReadStats observationReadStatistics() const override
    {QMutexLocker lock(&statsMutex_);return observationReadStats_;}
    StateIndexWriteStats rebuildStateIndex(const std::atomic_bool& cancel) override
    {
        requireWritable();
        // A full rebuild rewrites every state block in the same file the raw
        // recorder appends to. Take the shared local writer turn first: the
        // rebuild's own BEGIN IMMEDIATE must never race the raw batch and turn
        // into "database is locked" while recording is still draining.
        const auto turn=writerPriority_.acquire();
        const bool wasEnabled=stateIndexEnabled_,wasHealthy=stateIndexHealthy_;
        const auto rebuilt=StateTransitionIndex::Writer::rebuild(connection_->db,cancel);
        {
            QMutexLocker lock(&statsMutex_);
            if(rebuilt.error.isEmpty())stateIndexWriteStats_=rebuilt;
            else stateIndexWriteStats_.error=rebuilt.error;
        }
        if(rebuilt.error.isEmpty()) {
            stateIndexEnabled_=stateIndexInline_;stateIndexHealthy_=true;stateIndexVariables_.clear();
        } else {
            // The rebuild transaction rolled back, so keep maintaining the
            // prior derived schema if it was available before the attempt.
            stateIndexEnabled_=wasEnabled;stateIndexHealthy_=wasHealthy;
        }
        if(rebuilt.error.isEmpty())for(const auto& variable:variables())
            if(variable.state)stateIndexVariables_.insert(variable.key);
        return rebuilt;
    }

    bool hasBuckets() const override {return bucketComplete_;}

    bool visitBuckets(const ReadRequest& request,qint64 widthNs,const std::atomic_bool& cancel,
        const std::function<bool(const BucketRow&)>& visitor) override
    {
        if(!bucketComplete_||widthNs<=0||request.productionTime)return false;
        auto present=bucketWidthPresent_.find(widthNs);
        if(present==bucketWidthPresent_.end()) {
            QSqlQuery probe(connection_->db);
            probe.prepare(QStringLiteral("SELECT 1 FROM observation_bucket WHERE width_ns=? LIMIT 1"));
            probe.addBindValue(widthNs);
            if(!probe.exec())fail(probe.lastError());
            present=bucketWidthPresent_.insert(widthNs,probe.next());
            probe.finish();
        }
        if(!present.value())return false;
        if(request.fromNs>request.toNs||request.upperSequence<1||request.variables.isEmpty())return true;
        const qint64 firstBucket=bucketOf(request.fromNs,widthNs)*widthNs;
        const qint64 lastBucket=bucketOf(request.toNs,widthNs)*widthNs;
        QSet<qint64> unique;
        for(const qint64 variable:request.variables) {
            if(unique.contains(variable))continue;
            unique.insert(variable);
            QSqlQuery query(connection_->db);
            query.setForwardOnly(true);
            query.prepare(QStringLiteral("SELECT variable_key,bucket_ns,count,valid_count,first_time_ns,last_time_ns,first_sequence,last_sequence,min_time_ns,max_time_ns,min_value,max_value,domain_key FROM observation_bucket WHERE variable_key=? AND width_ns=? AND bucket_ns>=? AND bucket_ns<=? ORDER BY bucket_ns"));
            query.addBindValue(variable);query.addBindValue(widthNs);
            query.addBindValue(firstBucket);query.addBindValue(lastBucket);
            if(!query.exec())fail(query.lastError());
            while(query.next()) {
                if(cancel.load(std::memory_order_relaxed))break;
                BucketRow row;
                row.variable=query.value(0).toLongLong();
                row.bucketNs=query.value(1).toLongLong();
                row.count=query.value(2).toLongLong();row.validCount=query.value(3).toLongLong();
                row.firstTimeNs=query.value(4).toLongLong();row.lastTimeNs=query.value(5).toLongLong();
                row.firstSequence=query.value(6).toLongLong();row.lastSequence=query.value(7).toLongLong();
                row.minTimeNs=query.value(8).toLongLong();row.maxTimeNs=query.value(9).toLongLong();
                row.minValue=query.value(10).toDouble();row.maxValue=query.value(11).toDouble();
                row.domainKey=query.value(12).toLongLong();
                if(row.firstSequence>request.upperSequence)continue;
                // Boundary buckets also cover rows outside the window; the
                // caller clips their extreme timestamps to the exact window.
                if(row.maxTimeNs<request.fromNs||row.minTimeNs>request.toNs)continue;
                if(!visitor(row))break;
            }
            checkIterationError(query);
            if(cancel.load(std::memory_order_relaxed))break;
        }
        return true;
    }

    void sealOpenBlocks() override
    {
        retryWriterTransaction([&] { sealOpenBlocksOnce(); });
    }

    void setDeferSealing(bool enabled) override
    {
        requireWritable();
        deferSealing_=enabled;
        if(!enabled)return;
        // A live recording only has a partial summary until finalizeSummaries:
        // readers must fall back to exact observation rows for the unfinished
        // window instead of trusting a half-written bucket table.
        bucketComplete_=false;
        // Frame rows are written at seal time while a recording is deferred.
        // Flag the table partial so readers decode blocks/tails instead of
        // trusting a half-written frame index.
        frameComplete_=false;
        // This runs once at recorder start, next to the raw writer's first
        // batches. A momentary SQLITE_BUSY here must not abort the recording,
        // so reuse the shared transient-lock retry instead of failing hard.
        HistorySql::retryTransientLocks([&] {
            QSqlQuery meta(connection_->db);
            meta.prepare(QStringLiteral("UPDATE observation_metadata SET value='partial' WHERE key IN ('bucket_status','frame_status')"));
            if(!meta.exec())fail(meta.lastError());
        });
        bucketFlushTimer_.start();
    }

    void finalizeSummaries(bool complete) override
    {
        requireWritable();
        if(!deferSealing_)return;
        const auto turn=writerPriority_.acquire();
        QSqlDatabase& db=connection_->db;
        exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            flushBucketAccumulatorLocked(db);
            QSqlQuery meta(db);
            meta.prepare(QStringLiteral("UPDATE observation_metadata SET value=? WHERE key IN ('bucket_status','frame_status')"));
            meta.addBindValue(complete?QStringLiteral("complete"):QStringLiteral("partial"));
            if(!meta.exec())fail(meta.lastError());
            if(!db.commit())fail(db.lastError());
            bucketComplete_=complete;
            frameComplete_=complete;
        } catch(...) {HistorySql::rollbackOrFail(db);throw;}
    }

    // Frame rows are derived from the (sequence,logical,time_ns) identity of
    // every stored observation. A deferred recording writes them only when a
    // block seals, which keeps the live append path to one tail INSERT per
    // observation while the index still ends up complete at stop.
    void writeFrames(QSqlDatabase& db,const QVector<Observation>& rows)
    {
        if(rows.isEmpty())return;
        QSqlQuery insert(db);
        if(!insert.prepare(QStringLiteral("INSERT OR IGNORE INTO observation_frame(sequence,logical,time_ns) VALUES(?,?,?)")))
            fail(insert.lastError());
        for(const auto& row:rows) {
            insert.bindValue(0,row.sequence);insert.bindValue(1,qint64(row.logical));
            insert.bindValue(2,row.timeNs);
            if(!insert.exec())fail(insert.lastError());
            insert.finish();
        }
    }

    // Bucket aggregates for a deferred recording are kept in memory with the
    // tail rows, so the summary tables never grow per observation on the hot
    // path. Flushed by flushBucketAccumulatorLocked inside a writer turn.
    void accumulateBuckets(std::span<const Observation> rows)
    {
        for(const auto& row:rows) {
            const ValueKind kind=row.engineering.kind;
            if(kind!=ValueKind::Signed&&kind!=ValueKind::Unsigned&&kind!=ValueKind::Real)continue;
            const double value=row.engineering.number();
            for(const qint64 width:{bucketFineWidthNs,bucketWidthNs}) {
                const qint64 start=bucketOf(row.timeNs,width)*width;
                auto& agg=bucketAccumulator_[row.variable][{width,start}];
                if(agg.count==0) {
                    agg.firstTime=row.timeNs;agg.lastTime=row.timeNs;
                    agg.firstSequence=row.sequence;agg.lastSequence=row.sequence;
                    agg.minTime=row.timeNs;agg.maxTime=row.timeNs;
                    agg.minValue=value;agg.maxValue=value;
                } else {
                    if(row.timeNs<agg.firstTime){agg.firstTime=row.timeNs;agg.firstSequence=row.sequence;}
                    if(row.timeNs>agg.lastTime){agg.lastTime=row.timeNs;agg.lastSequence=row.sequence;}
                    if(value<agg.minValue){agg.minValue=value;agg.minTime=row.timeNs;}
                    if(value>agg.maxValue){agg.maxValue=value;agg.maxTime=row.timeNs;}
                }
                ++agg.count;if(row.quality==DataQuality::Valid)++agg.valid;
                if(agg.domain==-2)agg.domain=row.domain;else if(agg.domain!=row.domain)agg.domain=-1;
            }
        }
        bucketAccumulatorRows_+=rows.size();
    }

    // Writes the buffered encoded chunks into observation_tail, one row per
    // chunk. Runs inside the caller's transaction and writer turn, before any
    // coverage advance, so coverage never covers rows that are still in memory.
    void flushBufferedTailsLocked(QSqlDatabase& db)
    {
        if(bufferedTails_.isEmpty())return;
        // Consume the buffer only if the transaction succeeds. A transient lock
        // retries this whole call, and the retry must still see the chunks.
        QVector<EncodedTail> pending;
        pending.swap(bufferedTails_);
        QSqlQuery insertOpen(db);
        if(!insertOpen.prepare(QStringLiteral("INSERT OR IGNORE INTO observation_block(variable_key,block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) VALUES(?,?,?,?,?,?,?,?,?)")))
            fail(insertOpen.lastError());
        QSqlQuery writeTail(db);
        if(!writeTail.prepare(QStringLiteral("INSERT INTO observation_tail(variable_key,block_index,chunk_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) VALUES(?,?,?,?,?,?,?,?,?,?)")))
            fail(writeTail.lastError());
        QSqlQuery writeSealed(db);
        if(!writeSealed.prepare(QStringLiteral("INSERT INTO observation_block(variable_key,block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,block_index) DO UPDATE SET first_time_ns=excluded.first_time_ns,last_time_ns=excluded.last_time_ns,first_sequence=excluded.first_sequence,last_sequence=excluded.last_sequence,sample_count=excluded.sample_count,domain_key=excluded.domain_key,payload=excluded.payload")))
            fail(writeSealed.lastError());
        qint64 written=0,encodedBytes=0;
        QVector<QPair<QPair<qint64,qint64>,qint64>> sequenceUpdates;
        QVector<QPair<qint64,qint64>> newEnvelopes;
        try {
        for(const auto& chunk:pending) {
            const QPair<qint64,qint64> key{chunk.variable,chunk.blockIndex};
            QByteArray payload=chunk.payload;
            qint64 firstTime=chunk.firstTime,lastTime=chunk.lastTime;
            qint64 firstSequence=chunk.firstSequence,lastSequence=chunk.lastSequence;
            qint64 domain=chunk.domain,samples=chunk.samples;
            // A block stays open for a whole run. Folding its chunks every few
            // commits cost a full decode+merge per open block and stalled the
            // worker once every block had a handful of chunks. Seal the block
            // instead as soon as its tail window is full: one read-modify-write
            // per block per samplesPerBlock samples, amortised.
            // tailSamples_ is a cache. A reopened store must learn how many
            // samples the persisted tail already holds before it can decide
            // whether this chunk closes the block.
            auto sampleIt=tailSamples_.find(key);
            if(sampleIt==tailSamples_.end()) {
                QSqlQuery sum(db);
                sum.prepare(QStringLiteral(
                    "SELECT COALESCE(SUM(sample_count),0) FROM observation_tail WHERE variable_key=? AND block_index=?"));
                sum.bindValue(0,chunk.variable);sum.bindValue(1,chunk.blockIndex);
                if(!sum.exec())fail(sum.lastError());
                qint64 known=0;
                if(sum.next())known=sum.value(0).toLongLong();
                sum.finish();
                sampleIt=tailSamples_.insert(key,known);
            }
            const qint64 accumulated=sampleIt.value()+samples;
            sampleIt.value()=accumulated;
            encodedBytes+=payload.size();
            if(!envelopeWritten_.contains(key)) {
                insertOpen.bindValue(0,chunk.variable);insertOpen.bindValue(1,chunk.blockIndex);
                insertOpen.bindValue(2,firstTime);insertOpen.bindValue(3,lastTime);
                insertOpen.bindValue(4,firstSequence);insertOpen.bindValue(5,lastSequence);
                insertOpen.bindValue(6,qint64(-1));insertOpen.bindValue(7,domain);
                insertOpen.bindValue(8,QByteArray(""));
                if(!insertOpen.exec())fail(insertOpen.lastError());
                insertOpen.finish();
                newEnvelopes.append(key);
            } else {
                // The envelope stays open (sample_count=-1) but its time and
                // sequence bounds must remain exact: directed page reads,
                // spans and counts all filter on them, and a sentinel bound
                // would hide every open block from a time-window query.
                QSqlQuery extend(db);
                if(!extend.prepare(QStringLiteral(
                    "UPDATE observation_block SET first_time_ns=MIN(first_time_ns,?),"
                    "last_time_ns=MAX(last_time_ns,?),first_sequence=MIN(first_sequence,?),"
                    "last_sequence=MAX(last_sequence,?) WHERE variable_key=? AND block_index=?")))
                    fail(extend.lastError());
                extend.bindValue(0,firstTime);extend.bindValue(1,lastTime);
                extend.bindValue(2,firstSequence);extend.bindValue(3,lastSequence);
                extend.bindValue(4,chunk.variable);extend.bindValue(5,chunk.blockIndex);
                if(!extend.exec())fail(extend.lastError());
            }
            writeTail.bindValue(0,chunk.variable);writeTail.bindValue(1,chunk.blockIndex);
            writeTail.bindValue(2,firstSequence);writeTail.bindValue(3,firstTime);
            writeTail.bindValue(4,lastTime);writeTail.bindValue(5,firstSequence);
            writeTail.bindValue(6,lastSequence);writeTail.bindValue(7,samples);
            writeTail.bindValue(8,domain);writeTail.bindValue(9,payload);
            if(!writeTail.exec())fail(writeTail.lastError());
            writeTail.finish();
            sequenceUpdates.append({key,lastSequence});
            ++tailChunks_[key];
            written+=samples;
            if(accumulated>=samplesPerBlock) {
                QVector<Observation> merged;
                readBlockRows(db,chunk.variable,chunk.blockIndex,hasTail_,merged);
                if(!merged.isEmpty()) {
                    std::stable_sort(merged.begin(),merged.end(),rowIdentityLess);
                    QVector<Observation> unique;
                    unique.reserve(merged.size());
                    for(const auto& row:merged)
                        if(unique.isEmpty()||!sameIdentity(unique.last(),row))unique.append(row);
                    qint64 sealedFirstTime=unique.first().timeNs,sealedLastTime=sealedFirstTime;
                    qint64 sealedFirstSequence=unique.first().sequence,sealedLastSequence=sealedFirstSequence;
                    qint64 sealedDomain=unique.first().domain;
                    for(const auto& row:unique) {
                        sealedFirstTime=qMin(sealedFirstTime,row.timeNs);sealedLastTime=qMax(sealedLastTime,row.timeNs);
                        sealedFirstSequence=qMin(sealedFirstSequence,row.sequence);
                        sealedLastSequence=qMax(sealedLastSequence,row.sequence);
                        if(row.domain!=sealedDomain)sealedDomain=-1;
                    }
                    writeSealed.bindValue(0,chunk.variable);writeSealed.bindValue(1,chunk.blockIndex);
                    writeSealed.bindValue(2,sealedFirstTime);writeSealed.bindValue(3,sealedLastTime);
                    writeSealed.bindValue(4,sealedFirstSequence);writeSealed.bindValue(5,sealedLastSequence);
                    writeSealed.bindValue(6,qint64(unique.size()));writeSealed.bindValue(7,sealedDomain);
                    writeSealed.bindValue(8,BlockCodec::encode(unique));
                    if(!writeSealed.exec())fail(writeSealed.lastError());
                    writeSealed.finish();
                    QSqlQuery erase(db);
                    erase.prepare(QStringLiteral("DELETE FROM observation_tail WHERE variable_key=? AND block_index=?"));
                    erase.bindValue(0,chunk.variable);erase.bindValue(1,chunk.blockIndex);
                    if(!erase.exec())fail(erase.lastError());
                    erase.finish();
                    tailChunks_.remove(key);tailSamples_.remove(key);
                }
            }
        }
        } catch(...) {
            // The transaction rolls back, so restore the buffer and leave the
            // caches untouched; the retry writes exactly the same rows.
            for(const auto& chunk:pending)bufferedTails_.append(chunk);
            throw;
        }
        for(const auto& key:newEnvelopes)envelopeWritten_.insert(key);
        for(const auto& update:sequenceUpdates) {
            qint64& last=lastStoredSequence_[update.first];
            last=qMax(last,update.second);
        }
        QMutexLocker lock(&statsMutex_);
        stats_.bytes+=encodedBytes;
    }

    void sealOpenBlocksOnce()
    {
        requireWritable();
        if(!hasTail_) return;
        QSqlDatabase& db=connection_->db;
        // Tail rows are buffered in memory during a deferred recording. Write
        // them before listing open blocks so sealing sees every sample.
        if(!bufferedTails_.isEmpty()) {
            const auto flushTurn=writerPriority_.acquire();
            exec(db,QStringLiteral("BEGIN IMMEDIATE"));
            try {
                flushBufferedTailsLocked(db);
                if(!db.commit())fail(db.lastError());
            } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        }
        QVector<QPair<qint64,qint64>> open;
        {
            QSqlQuery list(db);
            list.setForwardOnly(true);
            if(!list.exec(QStringLiteral("SELECT variable_key,block_index FROM observation_tail GROUP BY variable_key,block_index")))
                fail(list.lastError());
            while(list.next())open.append({list.value(0).toLongLong(),list.value(1).toLongLong()});
            checkIterationError(list);
        }
        if(open.isEmpty())return;
        // Seal in bounded transactions: a wide recording can park hundreds of
        // thousands of tail groups, and one giant transaction would hold the
        // writer slot and grow the WAL for the whole stop period. Sealing is
        // compaction, not correctness: any tail left behind stays queryable and
        // is sealed by a later pass, so cap the stop-time cost.
        constexpr int batchGroups=512;
        QElapsedTimer sealClock;sealClock.start();
        for(int offset=0;offset<open.size();offset+=batchGroups) {
        if(offset>0&&sealClock.elapsed()>=2000)break;
        const auto turn=writerPriority_.acquire();
        exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            QSqlQuery write(db);
            write.prepare(QStringLiteral("INSERT INTO observation_block(variable_key,block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) "
                "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,block_index) DO UPDATE SET "
                "first_time_ns=excluded.first_time_ns,last_time_ns=excluded.last_time_ns,"
                "first_sequence=excluded.first_sequence,last_sequence=excluded.last_sequence,"
                "sample_count=excluded.sample_count,domain_key=excluded.domain_key,payload=excluded.payload"));
            QSqlQuery erase(db);
            erase.prepare(QStringLiteral("DELETE FROM observation_tail WHERE variable_key=? AND block_index=?"));
            const int end=qMin(offset+batchGroups,open.size());
            for(int i=offset;i<end;++i) {
                const auto& key=open.at(i);
                QVector<Observation> rows;
                readBlockRows(db,key.first,key.second,hasTail_,rows);
                if(rows.isEmpty())continue;
                qint64 firstTime=rows.first().timeNs,lastTime=firstTime;
                qint64 firstSequence=rows.first().sequence,lastSequence=firstSequence;
                qint64 domain=rows.first().domain;
                for(const auto& row:rows) {
                    firstTime=qMin(firstTime,row.timeNs);lastTime=qMax(lastTime,row.timeNs);
                    firstSequence=qMin(firstSequence,row.sequence);lastSequence=qMax(lastSequence,row.sequence);
                    if(row.domain!=domain)domain=-1;
                }
                const QByteArray payload=BlockCodec::encode(rows);
                write.bindValue(0,key.first);write.bindValue(1,key.second);
                write.bindValue(2,firstTime);write.bindValue(3,lastTime);
                write.bindValue(4,firstSequence);write.bindValue(5,lastSequence);
                write.bindValue(6,qint64(rows.size()));write.bindValue(7,domain);
                write.bindValue(8,payload);
                if(!write.exec())fail(write.lastError());
                write.finish();
                writeFrames(db,rows);
                erase.bindValue(0,key.first);erase.bindValue(1,key.second);
                if(!erase.exec())fail(erase.lastError());
                erase.finish();
                envelopeWritten_.remove(key);tailChunks_.remove(key);
            }
            if(!db.commit())fail(db.lastError());
        } catch(...) {
            HistorySql::rollbackOrFail(db);
            throw;
        }
        }
    }

    void checkpoint() override
    {
        requireWritable();QSqlQuery query(connection_->db);
        if(!query.exec(QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"))) {
            // A reader holding the WAL open means PASSIVE cannot finish right now;
            // that is not a recording failure. The next checkpoint retries.
            if(HistorySql::isBusyOrLocked(query.lastError()))return;
            fail(query.lastError());
        }
        // Refresh planner statistics after the bulk of a recording is stored.
        // PRAGMA optimize is cheap and only analyzes tables that need it.
        QSqlQuery optimize(connection_->db);
        optimize.exec(QStringLiteral("PRAGMA optimize"));
    }

    WriteStats statistics() const override
    {
        QMutexLocker lock(&statsMutex_);return stats_;
    }

private:
    template<class Operation>
    void retryWriterTransaction(Operation&& operation)
    {
        qint64 retries = 0;
        try {
            HistorySql::retryTransientLocks(
                std::forward<Operation>(operation), [&] { ++retries; });
        } catch (...) {
            recordBusyRetries(retries);
            throw;
        }
        recordBusyRetries(retries);
    }
    void recordBusyRetries(qint64 retries)
    {
        if(retries<=0)return;
        QMutexLocker lock(&statsMutex_);
        stats_.busyRetryCount+=retries;
    }
    void recordWriterLock(qint64 elapsedNs)
    {
        if(elapsedNs<=0)return;
        QMutexLocker lock(&statsMutex_);
        stats_.writerLockNs+=elapsedNs;
        stats_.maxWriterLockNs=qMax(stats_.maxWriterLockNs,elapsedNs);
    }
    void requireWritable() const {if(!writable_)fail(QStringLiteral("store is read-only"));}
    static void validateCoverageRange(Range range,qint64 upper)
    {if(range.first<1||range.last<range.first||range.last>upper)fail(QStringLiteral("coverage exceeds committed raw upper"));}
    QString readMetadata(QSqlDatabase& db,const QString& key) const
    {
        QSqlQuery query(db);query.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key=?"));query.addBindValue(key);
        if(!query.exec())fail(query.lastError());if(!query.next())fail(QStringLiteral("missing store metadata: ")+key);
        return query.value(0).toString();
    }
    void insertVariable(QSqlDatabase& db,const Variable& v)
    {
        if(v.key<0||v.id.isEmpty())fail(QStringLiteral("variable dictionary requires a nonnegative key and complete ID"));
        const QString name=dictionaryText(v.name);
        const QString unit=dictionaryText(v.unit);
        QSqlQuery insert(db);insert.prepare(QStringLiteral("INSERT INTO variable_dictionary(variable_key,variable_id,name,unit,data_type,bit_width,state,enums_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(variable_key) DO NOTHING"));
        insert.addBindValue(v.key);insert.addBindValue(v.id);insert.addBindValue(name);insert.addBindValue(unit);insert.addBindValue(int(v.type));insert.addBindValue(v.bitWidth);insert.addBindValue(v.state?1:0);insert.addBindValue(enumJson(v));
        if(!insert.exec())fail(insert.lastError());
        QSqlQuery verify(db);verify.prepare(QStringLiteral("SELECT variable_id,name,unit,data_type,bit_width,state,enums_json FROM variable_dictionary WHERE variable_key=?"));verify.addBindValue(v.key);
        if(!verify.exec()||!verify.next())fail(QStringLiteral("variable key insert missing"));
        if(verify.value(0).toString()!=v.id||verify.value(1).toString()!=name||verify.value(2).toString()!=unit
            ||verify.value(3).toInt()!=int(v.type)||verify.value(4).toInt()!=v.bitWidth
            ||verify.value(5).toInt()!=(v.state?1:0)||verify.value(6).toString()!=enumJson(v))
            fail(QStringLiteral("variable key/ID dictionary mismatch for ")+v.id);
    }
    void insertDomain(QSqlDatabase& db,const Domain& d)
    {
        if(d.key<0)fail(QStringLiteral("domain key must be nonnegative"));
        const QString source=dictionaryText(d.source);
        const QString channel=dictionaryText(d.channel);
        const QString clock=dictionaryText(d.clock);
        QSqlQuery insert(db);insert.prepare(QStringLiteral("INSERT INTO domain_dictionary(domain_key,source,channel,clock,segment) VALUES(?,?,?,?,?) ON CONFLICT(domain_key) DO NOTHING"));
        insert.addBindValue(d.key);insert.addBindValue(source);insert.addBindValue(channel);insert.addBindValue(clock);insert.addBindValue(qint64(d.segment));
        if(!insert.exec())fail(insert.lastError());
        QSqlQuery verify(db);verify.prepare(QStringLiteral("SELECT source,channel,clock,segment FROM domain_dictionary WHERE domain_key=?"));verify.addBindValue(d.key);
        if(!verify.exec()||!verify.next())fail(QStringLiteral("domain key insert missing"));
        if(verify.value(0).toString()!=source||verify.value(1).toString()!=channel
            ||verify.value(2).toString()!=clock||quint64(verify.value(3).toLongLong())!=d.segment)
            fail(QStringLiteral("domain key dictionary mismatch"));
    }
    struct BucketAgg {qint64 count=0,valid=0,firstTime=0,lastTime=0,firstSequence=0,lastSequence=0,minTime=0,maxTime=0;double minValue=0,maxValue=0;qint64 domain=-2;};
    using BucketMap=QHash<qint64,QMap<QPair<qint64,qint64>,BucketAgg>>;
    static void mergeBucketAgg(BucketAgg& into,const BucketAgg& add)
    {
        if(add.count==0)return;
        if(into.count==0){into=add;return;}
        if(add.firstTime<into.firstTime){into.firstTime=add.firstTime;into.firstSequence=add.firstSequence;}
        if(add.lastTime>into.lastTime){into.lastTime=add.lastTime;into.lastSequence=add.lastSequence;}
        if(add.minValue<into.minValue){into.minValue=add.minValue;into.minTime=add.minTime;}
        if(add.maxValue>into.maxValue){into.maxValue=add.maxValue;into.maxTime=add.maxTime;}
        into.count+=add.count;into.valid+=add.valid;
        if(into.domain!=add.domain)into.domain=-1;
    }
    void writeBucketMap(QSqlDatabase& db,const BucketMap& buckets)
    {
        if(buckets.isEmpty())return;
        QSqlQuery bucketWrite(db);
        if(!bucketWrite.prepare(QStringLiteral("INSERT INTO observation_bucket(variable_key,width_ns,bucket_ns,count,valid_count,first_time_ns,last_time_ns,first_sequence,last_sequence,min_time_ns,max_time_ns,min_value,max_value,domain_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,width_ns,bucket_ns) DO UPDATE SET count=count+excluded.count,valid_count=valid_count+excluded.valid_count,first_time_ns=MIN(first_time_ns,excluded.first_time_ns),last_time_ns=MAX(last_time_ns,excluded.last_time_ns),first_sequence=MIN(first_sequence,excluded.first_sequence),last_sequence=MAX(last_sequence,excluded.last_sequence),min_time_ns=CASE WHEN excluded.min_value<min_value THEN excluded.min_time_ns ELSE min_time_ns END,max_time_ns=CASE WHEN excluded.max_value>max_value THEN excluded.max_time_ns ELSE max_time_ns END,min_value=MIN(min_value,excluded.min_value),max_value=MAX(max_value,excluded.max_value),domain_key=CASE WHEN domain_key=excluded.domain_key THEN domain_key ELSE -1 END")))
            fail(bucketWrite.lastError());
        for(auto variableIt=buckets.cbegin();variableIt!=buckets.cend();++variableIt) {
            for(auto bucketIt=variableIt.value().cbegin();bucketIt!=variableIt.value().cend();++bucketIt) {
                const BucketAgg& agg=bucketIt.value();
                bucketWrite.bindValue(0,variableIt.key());bucketWrite.bindValue(1,bucketIt.key().first);bucketWrite.bindValue(2,bucketIt.key().second);
                bucketWrite.bindValue(3,agg.count);bucketWrite.bindValue(4,agg.valid);
                bucketWrite.bindValue(5,agg.firstTime);bucketWrite.bindValue(6,agg.lastTime);
                bucketWrite.bindValue(7,agg.firstSequence);bucketWrite.bindValue(8,agg.lastSequence);
                bucketWrite.bindValue(9,agg.minTime);bucketWrite.bindValue(10,agg.maxTime);
                bucketWrite.bindValue(11,agg.minValue);bucketWrite.bindValue(12,agg.maxValue);
                bucketWrite.bindValue(13,agg.domain);
                if(!bucketWrite.exec())fail(bucketWrite.lastError());
                bucketWrite.finish();
            }
        }
    }
    void mergeAccumulatedBuckets(const BucketMap& buckets)
    {
        for(auto variableIt=buckets.cbegin();variableIt!=buckets.cend();++variableIt) {
            auto& target=bucketAccumulator_[variableIt.key()];
            for(auto bucketIt=variableIt.value().cbegin();bucketIt!=variableIt.value().cend();++bucketIt) {
                mergeBucketAgg(target[bucketIt.key()],bucketIt.value());
                ++bucketAccumulatorRows_;
            }
        }
    }
    // ponytail: fixed slice size, raise only with a measured need.
    void flushBucketAccumulatorLocked(QSqlDatabase& db,int maxEntries=4096)
    {
        if(bucketAccumulator_.isEmpty())return;
        BucketMap batch;
        int taken=0;
        for(auto variableIt=bucketAccumulator_.begin();variableIt!=bucketAccumulator_.end()&&taken<maxEntries;) {
            auto& target=batch[variableIt.key()];
            auto bucketIt=variableIt.value().begin();
            while(bucketIt!=variableIt.value().end()&&taken<maxEntries) {
                target.insert(bucketIt.key(),bucketIt.value());
                bucketIt=variableIt.value().erase(bucketIt);
                ++taken;
            }
            if(variableIt.value().isEmpty())variableIt=bucketAccumulator_.erase(variableIt);
            else ++variableIt;
        }
        if(taken==0)return;
        QElapsedTimer timer;timer.start();
        writeBucketMap(db,batch);
        const qint64 elapsed=timer.nsecsElapsed();
        bucketAccumulatorRows_=qMax<qint64>(0,bucketAccumulatorRows_-taken);
        bucketFlushTimer_.restart();
        QMutexLocker lock(&statsMutex_);
        stats_.summaryWriteNs+=elapsed;
    }
    QString path_;QString session_;QString fingerprint_;bool writable_=true;
    HistorySql::RecordingWriterPriority writerPriority_;
    bool newObservationSchemaCreated_=false,stateIndexEnabled_=false,stateIndexInline_=true;
    bool stateIndexHealthy_=true;
    QSet<qint64> stateIndexVariables_;
    bool bucketComplete_=false;
    mutable QHash<qint64,bool> bucketWidthPresent_;
    bool frameComplete_=false;
    bool hasTail_=false;
    bool deferSealing_=false;
    // Open-block envelopes are written once; the last_* columns carry an
    // open-ended bound so readers still select the block. Cleared per block
    // when it seals.
    QSet<QPair<qint64,qint64>> envelopeWritten_;
    // Chunk rows currently written per open block; bounds tail growth.
    QHash<QPair<qint64,qint64>,int> tailChunks_;
    QHash<QPair<qint64,qint64>,qint64> tailSamples_;
    // Deferred-recording tail rows wait here until the next coverage commit.
    QVector<EncodedTail> bufferedTails_;
    // Last stored sequence per open (variable,block), refreshed after every
    // committed append so the overlap probe does not issue a SELECT per group.
    QHash<QPair<qint64,qint64>,qint64> lastStoredSequence_;
    // Live recording keeps the 5 s/60 s numeric summaries in memory and
    // flushes them in batches owned by the shared writer priority, so the
    // observation commit no longer repeats the same bucket UPSERT each time.
    BucketMap bucketAccumulator_;
    qint64 bucketAccumulatorRows_=0;
    QElapsedTimer bucketFlushTimer_;
    std::unique_ptr<HistorySql::Connection> connection_;
    mutable QMutex statsMutex_;WriteStats stats_;StateIndexWriteStats stateIndexWriteStats_;
    mutable ObservationReadStats observationReadStats_;
};

} // namespace

std::unique_ptr<ObservationStore> openSQLite(const QString& path,bool writable)
{
    return std::make_unique<SQLiteObservationStore>(path,writable);
}

std::unique_ptr<ObservationStore> openExistingSQLite(
    const QString& path,const QString& session,const QString& fingerprint)
{
    if(!QFileInfo::exists(path))return {};
    auto store=std::make_unique<SQLiteObservationStore>(path,false);
    if(!store->matchesRecording(session,fingerprint))return {};
    store->initialize(session,fingerprint,{},{});
    return store;
}
}
