#include "Observation.h"
#include "ObservationBlockCodec.h"
#include "StateTransitionIndex.h"
#include "history/HistorySql.h"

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
// Version 2 stores columnar blocks instead of one wide row per sample. The
// directory namespace (observations-v1 in SimpleHistory) is bumped in lockstep:
// a v1 store is a different, older artifact that this build never mixes with.
constexpr int storeSchemaVersion=2;
// Coarse summaries let a long-window plot read one row per minute instead of
// decoding every 512-sample block. They are derived from the same append
// stream as the blocks, never authoritative, and absent stores fall back.
constexpr qint64 bucketWidthNs=60000000000LL;
constexpr qint64 bucketFineWidthNs=5000000000LL;
constexpr int maximumPageSize=4096;
constexpr qint64 samplesPerBlock=BlockCodec::samplesPerBlock;

[[noreturn]] void fail(const QString& message)
{
    HistorySql::fail(QStringLiteral("Observation SQLite: ")+message);
}

void checkIterationError(const QSqlQuery& query)
{
    if(query.lastError().isValid())fail(query.lastError().text());
}

QString dictionaryText(const QString& value)
{
    return value.isNull()?QStringLiteral(""):value;
}

void exec(QSqlDatabase& db,const QString& sql)
{
    QSqlQuery query(db);
    if(!query.exec(sql))fail(query.lastError().text());
}

bool tableExists(QSqlDatabase& db,const QString& name)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"));
    query.addBindValue(name);
    if(!query.exec())fail(query.lastError().text());
    return query.next();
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
};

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
    if(!find.exec())fail(find.lastError().text());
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
            if(!erase.exec())fail(erase.lastError().text());erase.finish();
        }
    }
    QString insert=QStringLiteral("INSERT INTO ")+table+QStringLiteral("(first_sequence,last_sequence");
    QString values=QStringLiteral("VALUES(?,?");
    if(!variableColumn.isEmpty()){insert+=QLatin1Char(',')+variableColumn;values+=QStringLiteral(",?");}
    insert+=QLatin1Char(')')+values+QLatin1Char(')');
    QSqlQuery save(db);save.prepare(insert);save.addBindValue(first);save.addBindValue(last);
    if(!variableColumn.isEmpty())save.addBindValue(variableKey);
    if(!save.exec())fail(save.lastError().text());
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
        if(!query.exec())fail(query.lastError().text());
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
        if(!query.exec())fail(query.lastError().text());
        if(query.next()&&!query.value(0).isNull())lower=query.value(0).toLongLong();
        checkIterationError(query);
    }
    {
        QSqlQuery query(db);
        query.prepare(QStringLiteral("SELECT MIN(block_index) FROM observation_block WHERE variable_key=? AND last_time_ns>=?"));
        query.addBindValue(variable);query.addBindValue(request.toNs);
        if(!query.exec())fail(query.lastError().text());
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
    ObservationReadStats* stats=nullptr,QMutex* statsMutex=nullptr)
{
    QElapsedTimer timer;timer.start();
    QVector<StoredBlock> blocks;
    QSqlQuery query(db);
    query.setForwardOnly(true);
    query.prepare(QStringLiteral("SELECT block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload FROM observation_block WHERE variable_key=? AND block_index>=? AND block_index<=? ORDER BY block_index"));
    query.addBindValue(variable);query.addBindValue(first);query.addBindValue(last);
    if(!query.exec())fail(query.lastError().text());
    while(query.next()) {
        StoredBlock block;
        block.blockIndex=query.value(0).toLongLong();
        block.firstTime=query.value(1).toLongLong();
        block.lastTime=query.value(2).toLongLong();
        block.firstSequence=query.value(3).toLongLong();
        block.lastSequence=query.value(4).toLongLong();
        block.sampleCount=query.value(5).toLongLong();
        block.domain=query.value(6).toLongLong();
        block.payload=query.value(7).toByteArray();
        blocks.append(std::move(block));
    }
    checkIterationError(query);
    qint64 bytes=0;for(const auto& block:blocks)bytes+=block.payload.size();
    addObservationReadStats(stats,statsMutex,blocks.size(),bytes,timer.nsecsElapsed());
    return blocks;
}

void readBlockRows(QSqlDatabase& db,qint64 variable,qint64 blockIndex,QVector<Observation>& rows,
    ObservationReadStats* stats=nullptr,QMutex* statsMutex=nullptr)
{
    QElapsedTimer timer;timer.start();
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT payload FROM observation_block WHERE variable_key=? AND block_index=?"));
    query.addBindValue(variable);query.addBindValue(blockIndex);
    if(!query.exec())fail(query.lastError().text());
    qint64 bytes=0,blocks=0;
    QByteArray payload;
    if(query.next()) {payload=query.value(0).toByteArray();bytes=payload.size();blocks=1;}
    checkIterationError(query);
    const qint64 sqlNs=timer.nsecsElapsed();
    if(blocks)BlockCodec::decode(payload,rows);
    addObservationReadStats(stats,statsMutex,blocks,bytes,sqlNs);
}

class BlockObservationCursor final : public ObservationCursor {
public:
    BlockObservationCursor(QSqlDatabase& db,const ReadRequest& request,
        ObservationReadStats* stats,QMutex* statsMutex)
        : productionTime_(request.productionTime),db_(db),request_(request),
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
            const auto blocks=loadBlocks(db_,stream.variable,from,stream.next-1,stats_,statsMutex_);
            for(const auto& block:blocks) {
                QVector<Observation> rows;
                BlockCodec::decode(block.payload,rows);
                for(auto& row:rows)if(rowInRequest(row,request_))stream.rows.append(std::move(row));
            }
            if(!stream.rows.isEmpty())return true;
        }
        return false;
    }
    QVector<Stream> streams_;
    bool productionTime_=false;
    QSqlDatabase& db_;
    ReadRequest request_;
    ObservationReadStats* stats_=nullptr;
    QMutex* statsMutex_=nullptr;
};

class SQLiteObservationStore final : public ObservationStore {
public:
    SQLiteObservationStore(const QString& path,bool writable)
        : path_(QFileInfo(path).absoluteFilePath()),writable_(writable)
    {
        if(writable_&&!QDir().mkpath(QFileInfo(path_).absolutePath()))
            fail(QStringLiteral("cannot create observation database directory"));
        connection_=std::make_unique<HistorySql::Connection>(path_,!writable_);
        if(writable_) {
            exec(connection_->db,QStringLiteral("PRAGMA foreign_keys=ON"));
            exec(connection_->db,QStringLiteral("PRAGMA journal_mode=WAL"));
            // The observation store is a derived cache: every row is
            // reproducible from the committed record database, so a power
            // loss can only cost the tail of the repair in progress. NORMAL
            // keeps WAL corruption safety while dropping the per-commit fsync
            // that otherwise stalls a multi-million-row repair, and a larger
            // autocheckpoint keeps those stalls out of the decode loop.
            // ponytail: derived store, rebuildable - never make it authoritative.
            exec(connection_->db,QStringLiteral("PRAGMA synchronous=NORMAL"));
            exec(connection_->db,QStringLiteral("PRAGMA wal_autocheckpoint=8192"));
            // A negative cache_size is measured in KiB: keep the writable
            // writer's page cache bounded at 128 MiB for interleaved IDs.
            exec(connection_->db,QStringLiteral("PRAGMA cache_size=-131072"));
        }
    }

    void initialize(const QString& session,const QString& fingerprint,
        const QVector<Variable>& variables,const QVector<Domain>& domains) override
    {
        newObservationSchemaCreated_=false;stateIndexEnabled_=false;stateIndexHealthy_=true;
        stateIndexVariables_.clear();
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
                for(const QString& name:{QStringLiteral("observation_block"),QStringLiteral("observation_bucket"),
                    QStringLiteral("variable_coverage"),QStringLiteral("global_coverage"),
                    QStringLiteral("observation_frame"),QStringLiteral("domain_dictionary"),
                    QStringLiteral("state_event_block"),QStringLiteral("state_activity_rollup"),
                    QStringLiteral("state_index_coverage"),QStringLiteral("variable_dictionary"),
                    QStringLiteral("observation_metadata")}) {
                    QSqlQuery drop(db);
                    if(!drop.exec(QStringLiteral("DROP TABLE IF EXISTS ")+name))fail(drop.lastError().text());
                }
                exec(db,QStringLiteral("PRAGMA foreign_keys=ON"));
                hasMetadata=false;
            }
        }
        if(!hasMetadata) {
            if(!writable_)fail(QStringLiteral("read-only observation database has no initialized schema"));
            QSqlQuery existing(db);
            if(!existing.exec(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")))
                fail(existing.lastError().text());
            if(existing.next()&&!tableExists(db,QStringLiteral("packet")))
                fail(QStringLiteral("refusing to initialize a non-recording database"));
            if(!db.transaction())fail(db.lastError().text());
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
                for(const auto& item:values){meta.bindValue(0,item.first);meta.bindValue(1,item.second);if(!meta.exec())fail(meta.lastError().text());meta.finish();}
                // The recording database owns PRAGMA user_version; the observation
                // schema version lives in observation_metadata so both layers can
                // share one file without invalidating the recording.
                if(!db.commit())fail(db.lastError().text());
                bucketComplete_=true;frameComplete_=true;
            } catch(...) {db.rollback();throw;}
        } else {
            if(!tableExists(db,QStringLiteral("variable_dictionary"))
                ||!tableExists(db,QStringLiteral("domain_dictionary"))
                ||!tableExists(db,QStringLiteral("observation_block"))
                ||!tableExists(db,QStringLiteral("variable_coverage"))
                ||!tableExists(db,QStringLiteral("global_coverage")))
                fail(QStringLiteral("incomplete observation schema"));
            if(readMetadata(db,QStringLiteral("store_schema"))!=QString::number(storeSchemaVersion))
                fail(QStringLiteral("unsupported observation schema version"));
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
                        fail(rows.lastError().text());
                    const bool empty=rows.value(0).toLongLong()==0;rows.finish();
                    exec(db,QStringLiteral("CREATE TABLE observation_bucket(variable_key INTEGER NOT NULL,width_ns INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,count INTEGER NOT NULL,valid_count INTEGER NOT NULL,first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_value REAL NOT NULL,max_value REAL NOT NULL,domain_key INTEGER NOT NULL,PRIMARY KEY(variable_key,width_ns,bucket_ns),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                    QSqlQuery meta(db);
                    meta.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?)"));
                    meta.addBindValue(QStringLiteral("bucket_status"));
                    meta.addBindValue(empty?QStringLiteral("complete"):QStringLiteral("partial"));
                    if(!meta.exec())fail(meta.lastError().text());
                    bucketComplete_=empty;
                }
            } else {
                QSqlQuery status(db);
                status.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key='bucket_status'"));
                if(!status.exec())fail(status.lastError().text());
                bucketComplete_=status.next()&&status.value(0).toString()==QStringLiteral("complete");
            }
            if(!tableExists(db,QStringLiteral("observation_frame"))) {
                if(!writable_) {
                    frameComplete_=false;
                } else {
                    QSqlQuery rows(db);
                    if(!rows.exec(QStringLiteral("SELECT COUNT(*) FROM observation_block"))||!rows.next())
                        fail(rows.lastError().text());
                    const bool empty=rows.value(0).toLongLong()==0;rows.finish();
                    exec(db,QStringLiteral("CREATE TABLE observation_frame(sequence INTEGER NOT NULL,logical INTEGER NOT NULL,time_ns INTEGER NOT NULL,PRIMARY KEY(sequence,logical)) WITHOUT ROWID"));
                    exec(db,QStringLiteral("CREATE INDEX observation_frame_time ON observation_frame(time_ns)"));
                    QSqlQuery meta(db);
                    meta.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?)"));
                    meta.addBindValue(QStringLiteral("frame_status"));
                    meta.addBindValue(empty?QStringLiteral("complete"):QStringLiteral("partial"));
                    if(!meta.exec())fail(meta.lastError().text());
                    frameComplete_=empty;
                }
            } else {
                QSqlQuery status(db);
                status.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key='frame_status'"));
                if(!status.exec())fail(status.lastError().text());
                frameComplete_=status.next()&&status.value(0).toString()==QStringLiteral("complete");
            }
        }
        if(!hadMetadataBeforeInitialize)newObservationSchemaCreated_=true;
        bool registerVariables=!variables.isEmpty();
        if(registerVariables&&hasMetadata) {
            QSqlQuery count(db);
            if(!count.exec(QStringLiteral("SELECT COUNT(*) FROM variable_dictionary")))
                fail(count.lastError().text());
            if(!count.next())fail(QStringLiteral("variable dictionary count missing"));
            registerVariables=count.value(0).toLongLong()!=variables.size();
        }
        if(registerVariables||!domains.isEmpty()) {
            requireWritable();
            if(!db.transaction())fail(db.lastError().text());
            try {
                if(registerVariables)
                    for(const auto& variable:variables)insertVariable(db,variable);
                for(const auto& domain:domains)insertDomain(db,domain);
                if(!db.commit())fail(db.lastError().text());
            } catch(...) {db.rollback();throw;}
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
                fail(stateRows.lastError().text());
            while(stateRows.next())stateIndexVariables_.insert(stateRows.value(0).toLongLong());
            checkIterationError(stateRows);stateRows.finish();
            QSqlQuery incomplete(db);
            if(!incomplete.exec(QStringLiteral("SELECT COUNT(*) FROM state_index_coverage WHERE complete=0 OR error<>''"))
                ||!incomplete.next())fail(incomplete.lastError().text());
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
        if(!query.exec(QStringLiteral("SELECT variable_key,variable_id,name,unit,data_type,bit_width,state,enums_json FROM variable_dictionary ORDER BY variable_key")))fail(query.lastError().text());
        QVector<Variable> result;
        while(query.next())result.append(variableFromDictionaryRow(query));
        return result;
    }

    std::optional<Variable> variable(const QString& id) override
    {
        QSqlQuery query(connection_->db);query.prepare(QStringLiteral(
            "SELECT variable_key,variable_id,name,unit,data_type,bit_width,state,enums_json "
            "FROM variable_dictionary WHERE variable_id=?"));
        query.addBindValue(id);if(!query.exec())fail(query.lastError().text());
        if(!query.next()){checkIterationError(query);return {};}
        auto result=variableFromDictionaryRow(query);checkIterationError(query);return result;
    }

    QVector<Domain> domains() override
    {
        QSqlQuery query(connection_->db);
        if(!query.exec(QStringLiteral("SELECT domain_key,source,channel,clock,segment FROM domain_dictionary ORDER BY domain_key")))fail(query.lastError().text());
        QVector<Domain> result;
        while(query.next())result.append({query.value(0).toLongLong(),query.value(1).toString(),query.value(2).toString(),query.value(3).toString(),query.value(4).toULongLong()});
        return result;
    }

    qint64 internDomain(const Domain& identity) override
    {
        requireWritable();
        QSqlDatabase& db=connection_->db;
        exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            const QString source=dictionaryText(identity.source);
            const QString channel=dictionaryText(identity.channel);
            const QString clock=dictionaryText(identity.clock);
            QSqlQuery find(db);
            find.prepare(QStringLiteral("SELECT domain_key FROM domain_dictionary WHERE source=? AND channel=? AND clock=? AND segment=?"));
            find.addBindValue(source);find.addBindValue(channel);find.addBindValue(clock);
            find.addBindValue(qint64(identity.segment));
            if(!find.exec())fail(find.lastError().text());
            if(find.next()) {
                const qint64 key=find.value(0).toLongLong();find.finish();
                exec(db,QStringLiteral("COMMIT"));
                return key;
            }
            find.finish();

            QSqlQuery maximum(db);
            if(!maximum.exec(QStringLiteral("SELECT COALESCE(MAX(domain_key),0) FROM domain_dictionary"))||!maximum.next())
                fail(maximum.lastError().text());
            const qint64 lastKey=maximum.value(0).toLongLong();maximum.finish();
            if(lastKey==std::numeric_limits<qint64>::max())
                fail(QStringLiteral("domain key space exhausted"));
            const qint64 key=lastKey+1;
            QSqlQuery insert(db);
            insert.prepare(QStringLiteral("INSERT INTO domain_dictionary(domain_key,source,channel,clock,segment) VALUES(?,?,?,?,?)"));
            insert.addBindValue(key);insert.addBindValue(source);insert.addBindValue(channel);
            insert.addBindValue(clock);insert.addBindValue(qint64(identity.segment));
            if(!insert.exec())fail(insert.lastError().text());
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
        QVector<StateTransitionIndex::ObservationBlockUpdate> stateUpdates;
        StateIndexWriteStats pendingStateStats;
        struct BucketAgg {qint64 count=0,valid=0,firstTime=0,lastTime=0,firstSequence=0,lastSequence=0,minTime=0,maxTime=0;double minValue=0,maxValue=0;qint64 domain=-2;};
        QHash<qint64,QMap<QPair<qint64,qint64>,BucketAgg>> buckets; // variable -> (width,bucket) -> newly stored rows
        QHash<QPair<qint64,qint64>,qint64> frames; // (sequence,logical) -> time of newly stored rows
        QSqlDatabase& db=connection_->db;
        QSqlQuery read(db);
        read.prepare(QStringLiteral("SELECT payload FROM observation_block WHERE variable_key=? AND block_index=?"));
        QSqlQuery write(db);
        write.prepare(QStringLiteral("INSERT INTO observation_block(variable_key,block_index,first_time_ns,last_time_ns,first_sequence,last_sequence,sample_count,domain_key,payload) "
            "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,block_index) DO UPDATE SET "
            "first_time_ns=excluded.first_time_ns,last_time_ns=excluded.last_time_ns,"
            "first_sequence=excluded.first_sequence,last_sequence=excluded.last_sequence,"
            "sample_count=excluded.sample_count,domain_key=excluded.domain_key,payload=excluded.payload"));
        qint64 inserted=0,encodedBytes=0;
        // Raw packets and observations share this WAL database. Reserve the
        // writer before reading existing blocks: upgrading a deferred read
        // snapshot after the raw writer commits can fail with SQLITE_BUSY.
        exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            for(auto it=groups.cbegin();it!=groups.cend();++it) {
                const qint64 variable=it.key().first;
                const qint64 blockIndex=it.key().second;
                QVector<Observation> existing;
                read.bindValue(0,variable);read.bindValue(1,blockIndex);
                if(!read.exec())fail(read.lastError().text());
                if(read.next())BlockCodec::decode(read.value(0).toByteArray(),existing);
                checkIterationError(read);read.finish();
                QVector<Observation> combined=existing;
                combined.reserve(existing.size()+it.value().size());
                for(const auto& row:it.value())combined.append(row);
                // Stable sort keeps stored rows in front of the incoming ones, so
                // a conflicting identity keeps the value that reached disk first.
                std::stable_sort(combined.begin(),combined.end(),rowIdentityLess);
                QVector<Observation> unique;
                unique.reserve(combined.size());
                for(const auto& row:combined)
                    if(unique.isEmpty()||!sameIdentity(unique.last(),row))unique.append(row);
                // Only rows that actually reach disk may advance a summary; a
                // repeat append of an already stored span must not count twice.
                QVector<Observation> addedRows;addedRows.reserve(unique.size());
                qsizetype existingRow=0;
                for(const auto& row:unique) {
                    while(existingRow<existing.size()&&rowIdentityLess(existing[existingRow],row))++existingRow;
                    if(existingRow<existing.size()&&sameIdentity(existing[existingRow],row))continue;
                    addedRows.append(row);
                }
                const qint64 added=qint64(addedRows.size());
                if(added<=0)continue;
                if(stateIndexEnabled_&&stateIndexVariables_.contains(variable))
                    stateUpdates.append({variable,blockIndex,addedRows});
                for(const auto& row:addedRows)frames.insert({row.sequence,qint64(row.logical)},row.timeNs);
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
                write.bindValue(0,variable);write.bindValue(1,blockIndex);
                write.bindValue(2,firstTime);write.bindValue(3,lastTime);
                write.bindValue(4,firstSequence);write.bindValue(5,lastSequence);
                write.bindValue(6,qint64(unique.size()));write.bindValue(7,domain);
                write.bindValue(8,payload);
                if(!write.exec())fail(write.lastError().text());
                write.finish();
                inserted+=added;
            }
            if(!buckets.isEmpty()) {
                QSqlQuery bucketWrite(db);
                if(!bucketWrite.prepare(QStringLiteral("INSERT INTO observation_bucket(variable_key,width_ns,bucket_ns,count,valid_count,first_time_ns,last_time_ns,first_sequence,last_sequence,min_time_ns,max_time_ns,min_value,max_value,domain_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,width_ns,bucket_ns) DO UPDATE SET count=count+excluded.count,valid_count=valid_count+excluded.valid_count,first_time_ns=MIN(first_time_ns,excluded.first_time_ns),last_time_ns=MAX(last_time_ns,excluded.last_time_ns),first_sequence=MIN(first_sequence,excluded.first_sequence),last_sequence=MAX(last_sequence,excluded.last_sequence),min_time_ns=CASE WHEN excluded.min_value<min_value THEN excluded.min_time_ns ELSE min_time_ns END,max_time_ns=CASE WHEN excluded.max_value>max_value THEN excluded.max_time_ns ELSE max_time_ns END,min_value=MIN(min_value,excluded.min_value),max_value=MAX(max_value,excluded.max_value),domain_key=CASE WHEN domain_key=excluded.domain_key THEN domain_key ELSE -1 END")))
                    fail(bucketWrite.lastError().text());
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
                        if(!bucketWrite.exec())fail(bucketWrite.lastError().text());
                        bucketWrite.finish();
                    }
                }
            }
            if(!frames.isEmpty()) {
                QSqlQuery frameWrite(db);
                if(!frameWrite.prepare(QStringLiteral("INSERT OR IGNORE INTO observation_frame(sequence,logical,time_ns) VALUES(?,?,?)")))
                    fail(frameWrite.lastError().text());
                for(auto it=frames.cbegin();it!=frames.cend();++it) {
                    frameWrite.bindValue(0,it.key().first);frameWrite.bindValue(1,it.key().second);
                    frameWrite.bindValue(2,it.value());
                    if(!frameWrite.exec())fail(frameWrite.lastError().text());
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
            if(!db.commit())fail(db.lastError().text());
        } catch(...) {db.rollback();throw;}
        QMutexLocker lock(&statsMutex_);stats_.observations+=inserted;++stats_.batches;
        stats_.writeNs+=timer.nsecsElapsed();stats_.bytes+=encodedBytes;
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
        requireWritable();validateCoverageRange(scanned,committedRawUpper);
        if(variableKeys.isEmpty())return;
        QSqlDatabase& db=connection_->db;exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            for(qint64 key:variableKeys)addMergedRange(db,QStringLiteral("variable_coverage"),QStringLiteral("variable_key"),key,scanned);
            if(stateIndexEnabled_&&stateIndexHealthy_)
                StateTransitionIndex::Writer::advanceCoverage(db,variableKeys,scanned,committedRawUpper);
            if(!db.commit())fail(db.lastError().text());
        } catch(...) {db.rollback();throw;}
    }

    void markAllCoverage(Range scanned,qint64 committedRawUpper) override
    {
        requireWritable();validateCoverageRange(scanned,committedRawUpper);
        QSqlDatabase& db=connection_->db;exec(db,QStringLiteral("BEGIN IMMEDIATE"));
        try {
            addMergedRange(db,QStringLiteral("global_coverage"),{},0,scanned);
            if(stateIndexEnabled_&&stateIndexHealthy_)
                StateTransitionIndex::Writer::advanceCoverage(db,{},scanned,committedRawUpper);
            if(!db.commit())fail(db.lastError().text());
        }
        catch(...) {db.rollback();throw;}
    }

    QVector<Range> coverage(qint64 variableKey,qint64 upperSequence) override
    {
        QVector<Range> ranges;
        if(upperSequence<1)return ranges;
        QSqlQuery global(connection_->db);
        if(!global.exec(QStringLiteral("SELECT first_sequence,last_sequence FROM global_coverage ORDER BY first_sequence")))fail(global.lastError().text());
        while(global.next())ranges.append({global.value(0).toLongLong(),global.value(1).toLongLong()});
        QSqlQuery specific(connection_->db);specific.prepare(QStringLiteral("SELECT first_sequence,last_sequence FROM variable_coverage WHERE variable_key=? ORDER BY first_sequence"));
        specific.addBindValue(variableKey);if(!specific.exec())fail(specific.lastError().text());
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
                readBlockRows(connection_->db,variable,blockIndex,rows,&observationReadStats_,&statsMutex_);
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
            const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,&observationReadStats_,&statsMutex_);
            for(const auto& block:blocks) {
                if(cancel.load(std::memory_order_relaxed))return;
                QVector<Observation> rows;
                BlockCodec::decode(block.payload,rows);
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
        constexpr qint64 kChunk=1;
        for(qint64 block=first;block<=span.last;block+=kChunk) {
            const auto blocks=loadBlocks(connection_->db,variable,block,qMin(span.last,block+kChunk-1),&observationReadStats_,&statsMutex_);
            for(const auto& payload:blocks) {
                QVector<Observation> rows;
                BlockCodec::decode(payload.payload,rows);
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
        const auto considerBlock=[&](qint64 blockIndex) {
            QVector<Observation> rows;
            readBlockRows(connection_->db,variable,blockIndex,rows,&observationReadStats_,&statsMutex_);
            for(const auto& row:rows) {
                if(!rowInRequest(row,request))continue;
                if(cursor&&!rowMatchesDirectedPage(row,*cursor,false,direction,boundary))continue;
                result.append(row);
            }
            if(result.size()>=requested)sortAndTrim();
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
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns=? AND first_time_ns<=? AND block_index>=? "
                    "ORDER BY first_time_ns,block_index"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(pageFrom);blocks.addBindValue(pageTo);
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(pageFrom);blocks.addBindValue(pageTo);blocks.addBindValue(blockIndexOf(cursor->sequence));
            } else {
                blocks.prepare(QStringLiteral(
                    "SELECT block_index,first_time_ns,first_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns>=? AND first_time_ns<=? "
                    "ORDER BY first_time_ns,block_index"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(pageFrom);blocks.addBindValue(pageTo);
            }
            if(!blocks.exec())fail(blocks.lastError().text());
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
            if(!overlap.exec())fail(overlap.lastError().text());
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
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns=? AND block_index<=? "
                    "ORDER BY last_time_ns DESC,block_index DESC"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(upperTime);blocks.addBindValue(pageFrom);
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(upperTime);blocks.addBindValue(blockIndexOf(cursor->sequence));
            } else {
                blocks.prepare(QStringLiteral(
                    "SELECT block_index,last_time_ns,last_sequence FROM observation_block INDEXED BY observation_block_last_time "
                    "WHERE variable_key=? AND first_sequence<=? AND last_time_ns<=? AND last_time_ns>=? "
                    "ORDER BY last_time_ns DESC,block_index DESC"));
                blocks.addBindValue(variable);blocks.addBindValue(request.upperSequence);
                blocks.addBindValue(upperTime);blocks.addBindValue(pageFrom);
            }
            if(!blocks.exec())fail(blocks.lastError().text());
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
        readBlockRows(connection_->db,variable,blockIndexOf(identity.sequence),rows,&observationReadStats_,&statsMutex_);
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
        return std::make_unique<BlockObservationCursor>(connection_->db,request,
            &observationReadStats_,&statsMutex_);
    }

    QVector<Observation> nearest(const ReadRequest& request,qint64 targetNs) override
    {
        QVector<Observation> result;
        if(request.variables.size()!=1||request.fromNs>request.toNs||request.upperSequence<1)return result;
        const qint64 variable=request.variables.first();
        const BlockSpan span=spanForBlocks(connection_->db,variable,request);
        if(span.empty())return result;
        const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,&observationReadStats_,&statsMutex_);
        QVector<QVector<Observation>> decoded;
        decoded.reserve(blocks.size());
        for(const auto& block:blocks) {
            QVector<Observation> rows;
            BlockCodec::decode(block.payload,rows);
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
            query.prepare(QStringLiteral("SELECT first_time_ns,last_time_ns,last_sequence,sample_count,payload FROM observation_block WHERE variable_key=? AND block_index>=? AND block_index<=?"));
            query.addBindValue(variable);query.addBindValue(span.first);query.addBindValue(span.last);
            if(!query.exec())fail(query.lastError().text());
            while(query.next()) {
                const qint64 firstTime=query.value(0).toLongLong();
                const qint64 lastTime=query.value(1).toLongLong();
                const qint64 lastSequence=query.value(2).toLongLong();
                // A block wholly inside the window needs no decode at all.
                if(!request.productionTime&&firstTime>=request.fromNs&&lastTime<=request.toNs
                    &&lastSequence<=request.upperSequence) {
                    result+=query.value(3).toLongLong();
                    continue;
                }
                QVector<Observation> rows;
                BlockCodec::decode(query.value(4).toByteArray(),rows);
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
                    fail(query.lastError().text());
                query.addBindValue(request.fromNs);query.addBindValue(request.toNs);
                query.addBindValue(request.upperSequence);
                if(!query.exec()||!query.next())fail(query.lastError().text());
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
            const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,&observationReadStats_,&statsMutex_);
            for(const auto& block:blocks) {
                QVector<Observation> rows;
                BlockCodec::decode(block.payload,rows);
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
            const auto blocks=loadBlocks(connection_->db,variable,span.first,span.last,&observationReadStats_,&statsMutex_);
            for(const auto& block:blocks) {
                QVector<qint64> timeNs,sequence,logical;
                BlockCodec::decodeKeys(block.payload,timeNs,sequence,logical);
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

    bool enableStateIndexForNewRecording() override
    {
        requireWritable();QString diagnostic;
        const bool wasMaintainingExisting=stateIndexEnabled_&&!newObservationSchemaCreated_;
        const bool healthy=StateTransitionIndex::Writer::enableForNewRecording(
            connection_->db,newObservationSchemaCreated_,variables(),&diagnostic);
        stateIndexEnabled_=healthy||wasMaintainingExisting;
        stateIndexHealthy_=healthy;
        stateIndexVariables_.clear();
        if(stateIndexEnabled_)for(const auto& variable:variables())
            if(variable.state)stateIndexVariables_.insert(variable.key);
        if(!healthy&&!diagnostic.isEmpty()) {
            QMutexLocker lock(&statsMutex_);stateIndexWriteStats_.error=diagnostic;
        }
        return healthy;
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
        const bool wasEnabled=stateIndexEnabled_,wasHealthy=stateIndexHealthy_;
        const auto rebuilt=StateTransitionIndex::Writer::rebuild(connection_->db,cancel);
        {
            QMutexLocker lock(&statsMutex_);
            if(rebuilt.error.isEmpty())stateIndexWriteStats_=rebuilt;
            else stateIndexWriteStats_.error=rebuilt.error;
        }
        if(rebuilt.error.isEmpty()) {
            stateIndexEnabled_=true;stateIndexHealthy_=true;stateIndexVariables_.clear();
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
            if(!probe.exec())fail(probe.lastError().text());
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
            if(!query.exec())fail(query.lastError().text());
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

    void checkpoint() override
    {
        requireWritable();QSqlQuery query(connection_->db);
        if(!query.exec(QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)")))fail(query.lastError().text());
    }

    WriteStats statistics() const override
    {
        QMutexLocker lock(&statsMutex_);return stats_;
    }

private:
    void requireWritable() const {if(!writable_)fail(QStringLiteral("store is read-only"));}
    static void validateCoverageRange(Range range,qint64 upper)
    {if(range.first<1||range.last<range.first||range.last>upper)fail(QStringLiteral("coverage exceeds committed raw upper"));}
    QString readMetadata(QSqlDatabase& db,const QString& key) const
    {
        QSqlQuery query(db);query.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key=?"));query.addBindValue(key);
        if(!query.exec())fail(query.lastError().text());if(!query.next())fail(QStringLiteral("missing store metadata: ")+key);
        return query.value(0).toString();
    }
    void insertVariable(QSqlDatabase& db,const Variable& v)
    {
        if(v.key<0||v.id.isEmpty())fail(QStringLiteral("variable dictionary requires a nonnegative key and complete ID"));
        const QString name=dictionaryText(v.name);
        const QString unit=dictionaryText(v.unit);
        QSqlQuery insert(db);insert.prepare(QStringLiteral("INSERT INTO variable_dictionary(variable_key,variable_id,name,unit,data_type,bit_width,state,enums_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(variable_key) DO NOTHING"));
        insert.addBindValue(v.key);insert.addBindValue(v.id);insert.addBindValue(name);insert.addBindValue(unit);insert.addBindValue(int(v.type));insert.addBindValue(v.bitWidth);insert.addBindValue(v.state?1:0);insert.addBindValue(enumJson(v));
        if(!insert.exec())fail(insert.lastError().text());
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
        if(!insert.exec())fail(insert.lastError().text());
        QSqlQuery verify(db);verify.prepare(QStringLiteral("SELECT source,channel,clock,segment FROM domain_dictionary WHERE domain_key=?"));verify.addBindValue(d.key);
        if(!verify.exec()||!verify.next())fail(QStringLiteral("domain key insert missing"));
        if(verify.value(0).toString()!=source||verify.value(1).toString()!=channel
            ||verify.value(2).toString()!=clock||quint64(verify.value(3).toLongLong())!=d.segment)
            fail(QStringLiteral("domain key dictionary mismatch"));
    }
    QString path_;QString session_;QString fingerprint_;bool writable_=true;
    bool newObservationSchemaCreated_=false,stateIndexEnabled_=false,stateIndexHealthy_=true;
    QSet<qint64> stateIndexVariables_;
    bool bucketComplete_=false;
    mutable QHash<qint64,bool> bucketWidthPresent_;
    bool frameComplete_=false;
    std::unique_ptr<HistorySql::Connection> connection_;
    mutable QMutex statsMutex_;WriteStats stats_;StateIndexWriteStats stateIndexWriteStats_;
    mutable ObservationReadStats observationReadStats_;
};

} // namespace

std::unique_ptr<ObservationStore> openSQLite(const QString& path,bool writable)
{
    return std::make_unique<SQLiteObservationStore>(path,writable);
}
}
