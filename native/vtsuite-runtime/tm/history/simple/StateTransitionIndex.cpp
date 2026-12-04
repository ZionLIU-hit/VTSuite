#include "StateTransitionIndex.h"

#include "StateIndexCodec.h"
#include "StateTransitionCore.h"
#include "history/HistorySql.h"

#include <QDataStream>
#include <QIODevice>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QMap>
#include <QSet>
#include <QStringList>
#include <QSqlError>
#include <QSqlQuery>
#include <algorithm>
#include <cmath>
#include <exception>
#include <limits>
#include <map>
#include <stdexcept>
#include <tuple>

namespace VtmHistory::StateTransitionIndex {
namespace {
constexpr int stateIndexSchemaVersion=3;
constexpr qint64 fineWidthNs=5000000000LL;
constexpr qint64 coarseWidthNs=60000000000LL;
constexpr qint64 fineDensityThreshold=8;
constexpr qint64 coarseDensityThreshold=16;

[[noreturn]] void fail(const QString& text)
{
    HistorySql::fail(QStringLiteral("State transition index: ")+text);
    std::terminate();
}

void exec(QSqlDatabase& db,const QString& sql)
{
    QSqlQuery query(db);
    if(!query.exec(sql))fail(query.lastError().text());
}

void checkIterationError(const QSqlQuery& query)
{
    if(query.lastError().isValid())fail(query.lastError().text());
}

void addElapsed(qint64* total,const QElapsedTimer& timer)
{
    if(total)*total+=timer.nsecsElapsed();
}

void addWriteSql(StateIndexWriteStats* stats,const QElapsedTimer& timer)
{
    if(!stats)return;
    ++stats->indexSqlStatements;stats->indexSqlNs+=timer.nsecsElapsed();
}

class ReadSnapshot final {
public:
    explicit ReadSnapshot(QSqlDatabase& db):db_(db){}
    ~ReadSnapshot()
    {
        if(!active_)return;
        QSqlQuery rollback(db_);rollback.exec(QStringLiteral("ROLLBACK TO SAVEPOINT ")+name_);
        QSqlQuery release(db_);release.exec(QStringLiteral("RELEASE SAVEPOINT ")+name_);
    }
    void begin(qint64* sqlNs=nullptr)
    {
        static std::atomic<quint64> serial{0};
        name_=QStringLiteral("state_index_reader_%1").arg(serial.fetch_add(1,std::memory_order_relaxed));
        QElapsedTimer timer;timer.start();exec(db_,QStringLiteral("SAVEPOINT ")+name_);
        addElapsed(sqlNs,timer);active_=true;
    }
    bool release(QString* error=nullptr,qint64* sqlNs=nullptr)
    {
        if(!active_)return true;
        QElapsedTimer timer;timer.start();
        QSqlQuery query(db_);
        if(!query.exec(QStringLiteral("RELEASE SAVEPOINT ")+name_)) {
            addElapsed(sqlNs,timer);
            if(error)*error=query.lastError().text();
            return false;
        }
        addElapsed(sqlNs,timer);
        active_=false;return true;
    }
private:
    QSqlDatabase& db_;
    QString name_;
    bool active_=false;
};

bool tableExists(QSqlDatabase& db,const QString& name,qint64* sqlNs=nullptr)
{
    QElapsedTimer timer;timer.start();
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"));
    query.addBindValue(name);
    if(!query.exec())fail(query.lastError().text());
    const bool present=query.next();checkIterationError(query);query.finish();
    addElapsed(sqlNs,timer);return present;
}

qint64 floorBucket(qint64 timeNs,qint64 widthNs)
{
    qint64 quotient=timeNs/widthNs;
    if(timeNs%widthNs<0)--quotient;
    return quotient*widthNs;
}

auto eventKeyTuple(const StateEventKey& key)
{
    return std::tie(key.timeNs,key.sequence,key.logical,key.ordinal,key.domainKey);
}

bool eventKeyLess(const StateEventKey& left,const StateEventKey& right)
{
    return eventKeyTuple(left)<eventKeyTuple(right);
}

bool sameEventKey(const StateEventKey& left,const StateEventKey& right)
{
    return left==right;
}

qint64 observationBlockIndex(qint64 sequence)
{
    return sequence<1?0:(sequence-1)/BlockCodec::samplesPerBlock;
}

bool keyWithinCursor(const StateEventKey& key,const std::optional<StateEventKey>& cursor,
    PageDirection direction)
{
    if(!cursor)return true;
    const bool after=eventKeyLess(*cursor,key);
    const bool before=eventKeyLess(key,*cursor);
    return direction==PageDirection::Forward?after:before;
}

bool eventWithinRequest(const StateTransitionEvent& event,const StateIndexReadRequest& request)
{
    return event.key.sequence>=request.sequenceFrom&&event.key.sequence<=request.upperSequence
        &&event.key.timeNs>=request.fromNs&&event.key.timeNs<=request.toNs
        &&(request.domainKeys.isEmpty()||request.domainKeys.contains(event.key.domainKey));
}

QString normalizedPath(const QString& path)
{
    if(path.isEmpty())return {};
    const QFileInfo info(path);
    const QString canonical=info.canonicalFilePath();
    return QDir::cleanPath(canonical.isEmpty()?info.absoluteFilePath():canonical);
}

Domain readDomain(QSqlDatabase& db,qint64 key,qint64* sqlNs=nullptr)
{
    QElapsedTimer timer;timer.start();
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT source,channel,clock,segment FROM domain_dictionary WHERE domain_key=?"));
    query.addBindValue(key);
    if(!query.exec())fail(query.lastError().text());
    if(!query.next())fail(QStringLiteral("state index references a missing source domain"));
    Domain result{key,query.value(0).toString(),query.value(1).toString(),
        query.value(2).toString(),query.value(3).toULongLong()};
    checkIterationError(query);query.finish();addElapsed(sqlNs,timer);return result;
}

bool indexCoverageIsComplete(QSqlDatabase& db,qint64 variable,StateValueMode mode,
    qint64 upperSequence,qint64* sqlNs=nullptr)
{
    QElapsedTimer timer;timer.start();
    QSqlQuery variableQuery(db);
    variableQuery.prepare(QStringLiteral("SELECT covered_upper_sequence,complete,error FROM state_index_coverage WHERE variable_key=? AND value_mode=?"));
    variableQuery.addBindValue(variable);variableQuery.addBindValue(int(mode));
    if(!variableQuery.exec())fail(variableQuery.lastError().text());
    if(!variableQuery.next()) {checkIterationError(variableQuery);variableQuery.finish();addElapsed(sqlNs,timer);return false;}
    const qint64 variableUpper=variableQuery.value(0).toLongLong();
    const bool variableComplete=variableQuery.value(1).toBool()&&variableQuery.value(2).toString().isEmpty();
    variableQuery.finish();
    addElapsed(sqlNs,timer);
    timer.restart();
    QSqlQuery globalQuery(db);
    if(!globalQuery.exec(QStringLiteral("SELECT covered_upper_sequence,complete,error FROM state_index_coverage WHERE variable_key=-1 AND value_mode=-1")))
        fail(globalQuery.lastError().text());
    if(!globalQuery.next()) {checkIterationError(globalQuery);globalQuery.finish();addElapsed(sqlNs,timer);return false;}
    const qint64 globalUpper=globalQuery.value(0).toLongLong();
    const bool globalComplete=globalQuery.value(1).toBool()&&globalQuery.value(2).toString().isEmpty();
    globalQuery.finish();
    addElapsed(sqlNs,timer);
    return variableComplete&&globalComplete&&qMax(variableUpper,globalUpper)>=upperSequence;
}

bool nextBlockBoundAfter(const QSqlQuery& query,const StateEventKey& key,PageDirection direction)
{
    const qint64 time=direction==PageDirection::Forward?query.value(2).toLongLong():query.value(4).toLongLong();
    const qint64 sequence=direction==PageDirection::Forward?query.value(3).toLongLong():query.value(5).toLongLong();
    if(direction==PageDirection::Forward)
        return time>key.timeNs||(time==key.timeNs&&sequence>key.sequence);
    return time<key.timeNs||(time==key.timeNs&&sequence<key.sequence);
}

StateEventKey eventKeyFor(const Observation& row)
{
    return {row.timeNs,row.sequence,row.logical,row.ordinal,row.domain};
}

struct Frontier {
    bool present=false,valid=false;
    StateEventKey key;
    Value value;
};

Frontier readFrontier(QSqlDatabase& db,qint64 variable,StateValueMode mode,
    StateIndexWriteStats* stats=nullptr)
{
    QElapsedTimer timer;timer.start();
    QSqlQuery query(db);
    query.prepare(QStringLiteral(
        "SELECT frontier_present,frontier_time_ns,frontier_sequence,frontier_logical,"
        "frontier_ordinal,frontier_domain_key,frontier_valid,frontier_value_bits "
        "FROM state_index_coverage WHERE variable_key=? AND value_mode=?"));
    query.addBindValue(variable);query.addBindValue(int(mode));
    if(!query.exec())fail(query.lastError().text());
    Frontier result;
    if(query.next()) {
        result.present=query.value(0).toBool();
        result.key={query.value(1).toLongLong(),query.value(2).toLongLong(),
            query.value(3).toInt(),query.value(4).toInt(),query.value(5).toLongLong()};
        result.valid=query.value(6).toBool();
        if(result.valid) {
            const auto bytes=query.value(7).toByteArray();
            QDataStream stream(bytes);stream.setByteOrder(QDataStream::BigEndian);
            stream.setVersion(QDataStream::Qt_6_0);
            if(!StateIndexCodec::readValue(stream,&result.value)||!stream.atEnd())
                fail(QStringLiteral("invalid exact typed state-index frontier"));
        }
    }
    query.finish();
    if(stats){++stats->frontierReads;addWriteSql(stats,timer);}
    return result;
}

void writeFrontier(QSqlDatabase& db,qint64 variable,StateValueMode mode,const Frontier& value,
    StateIndexWriteStats* stats=nullptr)
{
    QElapsedTimer timer;timer.start();
    // QVariant binds a default/null QByteArray as SQL NULL, but this column is
    // NOT NULL. Invalid frontiers therefore store a real zero-length BLOB.
    QByteArray exactValue("");
    if(value.valid) {
        QDataStream stream(&exactValue,QIODevice::WriteOnly);
        stream.setByteOrder(QDataStream::BigEndian);stream.setVersion(QDataStream::Qt_6_0);
        StateIndexCodec::writeValue(stream,value.value);
        if(stream.status()!=QDataStream::Ok)fail(QStringLiteral("cannot encode exact state-index frontier"));
    }
    QSqlQuery update(db);
    update.prepare(QStringLiteral(
        "UPDATE state_index_coverage SET frontier_present=?,frontier_time_ns=?,frontier_sequence=?,"
        "frontier_logical=?,frontier_ordinal=?,frontier_domain_key=?,frontier_valid=?,"
        "frontier_value_bits=? WHERE variable_key=? AND value_mode=?"));
    update.addBindValue(value.present?1:0);update.addBindValue(value.key.timeNs);
    update.addBindValue(value.key.sequence);update.addBindValue(value.key.logical);
    update.addBindValue(value.key.ordinal);update.addBindValue(value.key.domainKey);
    update.addBindValue(value.valid?1:0);update.addBindValue(exactValue);
    update.addBindValue(variable);update.addBindValue(int(mode));
    if(!update.exec())fail(update.lastError().text());
    if(stats){++stats->frontierWrites;addWriteSql(stats,timer);}
}

QVector<StateTransitionEvent> oldBlockEvents(QSqlDatabase& db,qint64 variable,
    qint64 block,StateValueMode mode,StateIndexWriteStats* stats=nullptr)
{
    QElapsedTimer sqlTimer;sqlTimer.start();
    QVector<StateTransitionEvent> result;
    QVector<QByteArray> payloads;
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT payload FROM state_event_block WHERE variable_key=? AND block_index=? AND value_mode=?"));
    query.addBindValue(variable);query.addBindValue(block);query.addBindValue(int(mode));
    if(!query.exec())fail(query.lastError().text());
    while(query.next()) {
        const QByteArray payload=query.value(0).toByteArray();
        if(stats){++stats->eventPayloadReads;stats->eventPayloadReadBytes+=payload.size();}
        payloads.append(payload);
    }
    checkIterationError(query);query.finish();addWriteSql(stats,sqlTimer);
    for(const auto& payload:payloads) {
        QElapsedTimer decodeTimer;decodeTimer.start();
        result+=StateIndexCodec::decode(payload);
        if(stats)stats->eventPayloadDecodeNs+=decodeTimer.nsecsElapsed();
    }
    return result;
}

struct RollupKey {
    qint64 variable=0,domain=0,width=0,bucket=0;
    StateValueMode mode=StateValueMode::Engineering;
    bool operator<(const RollupKey& other) const
    {return std::tie(variable,domain,mode,width,bucket)<std::tie(other.variable,other.domain,other.mode,other.width,other.bucket);}
};

QVector<StateTransitionEvent> rollupPayload(const StateActivityRollup& value)
{
    QVector<StateTransitionEvent> encoded;encoded.reserve(4);
    if(value.hasChange) {
        StateTransitionEvent first;first.key=value.firstChange;first.valueMode=value.valueMode;
        first.kind=StateEventKind::Change;first.currentValue=value.firstValue;first.hasCurrentValue=true;
        StateTransitionEvent last;last.key=value.lastChange;last.valueMode=value.valueMode;
        last.kind=StateEventKind::Change;last.currentValue=value.lastValue;last.hasCurrentValue=true;
        encoded.append(first);encoded.append(last);
    } else {
        // A Recovery-only partial row is persisted so a later packet in the
        // same bucket can carry its count forward. These internal markers have
        // real keys but are ignored by readRollup while changeCount is zero.
        StateTransitionEvent first;first.kind=StateEventKind::Baseline;
        first.valueMode=value.valueMode;first.key=value.firstChange;
        StateTransitionEvent last;last.kind=StateEventKind::Baseline;
        last.valueMode=value.valueMode;last.key=value.lastChange;
        encoded.append(first);encoded.append(last);
    }
    StateTransitionEvent minimum;minimum.kind=StateEventKind::Baseline;minimum.valueMode=value.valueMode;
    minimum.key=value.hasValidRange?value.minimumValueAt:value.firstChange;
    minimum.currentValue=value.minimumValue;minimum.hasCurrentValue=value.hasValidRange;
    StateTransitionEvent maximum;maximum.kind=StateEventKind::Baseline;maximum.valueMode=value.valueMode;
    maximum.key=value.hasValidRange?value.maximumValueAt:value.lastChange;
    maximum.currentValue=value.maximumValue;maximum.hasCurrentValue=value.hasValidRange;
    encoded.append(minimum);encoded.append(maximum);return encoded;
}

StateActivityRollup readRollupHeader(QSqlQuery& query)
{
    StateActivityRollup value;
    value.variableKey=query.value(0).toLongLong();value.domainKey=query.value(1).toLongLong();
    value.valueMode=StateValueMode(query.value(2).toInt());value.widthNs=query.value(3).toLongLong();
    value.bucketNs=query.value(4).toLongLong();value.firstSequence=query.value(5).toLongLong();
    value.lastSequence=query.value(6).toLongLong();value.changeCount=query.value(7).toLongLong();
    value.recoveryCount=query.value(8).toLongLong();
    return value;
}

void readRollupPayload(StateActivityRollup* value,const QByteArray& payload)
{
    if(!value)fail(QStringLiteral("missing activity rollup destination"));
    const auto events=StateIndexCodec::decode(payload);
    if(events.size()!=4)fail(QStringLiteral("invalid activity rollup payload"));
    value->hasChange=value->changeCount>0;
    if(value->hasChange){value->firstChange=events[0].key;value->firstValue=events[0].currentValue;
        value->lastChange=events[1].key;value->lastValue=events[1].currentValue;}
    value->hasValidRange=events[2].hasCurrentValue&&events[3].hasCurrentValue;
    if(value->hasValidRange){value->minimumValue=events[2].currentValue;value->minimumValueAt=events[2].key;
        value->maximumValue=events[3].currentValue;value->maximumValueAt=events[3].key;}
}

StateActivityRollup readRollup(QSqlQuery& query,qint64* sqlNs=nullptr)
{
    QElapsedTimer timer;timer.start();
    auto value=readRollupHeader(query);
    const QByteArray payload=query.value(9).toByteArray();
    addElapsed(sqlNs,timer);
    readRollupPayload(&value,payload);
    return value;
}

void addRollupChanges(QSqlDatabase& db,qint64 variable,const QVector<StateTransitionEvent>& events,
    const Frontier& persistedFrontier,StateIndexWriteStats* stats)
{
    QMap<RollupKey,StateActivityRollup> additions;
    for(const auto& event:events) {
        if(event.kind!=StateEventKind::Change&&event.kind!=StateEventKind::Recovery)continue;
        for(const qint64 width:{fineWidthNs,coarseWidthNs}) {
            const RollupKey key{variable,event.key.domainKey,width,floorBucket(event.key.timeNs,width),event.valueMode};
            auto& aggregate=additions[key];aggregate.variableKey=variable;
            aggregate.domainKey=event.key.domainKey;aggregate.widthNs=width;
            aggregate.bucketNs=key.bucket;aggregate.valueMode=event.valueMode;
            if(aggregate.firstSequence==0||event.key.sequence<aggregate.firstSequence)
                aggregate.firstSequence=event.key.sequence;
            aggregate.lastSequence=qMax(aggregate.lastSequence,event.key.sequence);
            if(event.kind==StateEventKind::Recovery) {
                ++aggregate.recoveryCount;
                if(!aggregate.hasChange) {
                    if(aggregate.recoveryCount==1
                        ||eventKeyLess(event.key,aggregate.firstChange))aggregate.firstChange=event.key;
                    if(aggregate.recoveryCount==1
                        ||eventKeyLess(aggregate.lastChange,event.key))aggregate.lastChange=event.key;
                }
            }
            if(event.kind!=StateEventKind::Change||!event.hasCurrentValue
                ||!StateTransitionCore::isComparableValue(event.currentValue))continue;
            if(!aggregate.hasChange) {
                aggregate.firstChange=aggregate.lastChange=event.key;
                aggregate.firstValue=aggregate.lastValue=event.currentValue;
                aggregate.minimumValue=aggregate.maximumValue=event.currentValue;
                aggregate.minimumValueAt=aggregate.maximumValueAt=event.key;
                aggregate.hasChange=aggregate.hasValidRange=true;
            } else {
                if(eventKeyLess(event.key,aggregate.firstChange)) {
                    aggregate.firstChange=event.key;aggregate.firstValue=event.currentValue;
                }
                if(eventKeyLess(aggregate.lastChange,event.key)) {
                    aggregate.lastChange=event.key;aggregate.lastValue=event.currentValue;
                }
                if(StateTransitionCore::compareValues(event.currentValue,aggregate.minimumValue)<0) {
                    aggregate.minimumValue=event.currentValue;aggregate.minimumValueAt=event.key;
                }
                if(StateTransitionCore::compareValues(event.currentValue,aggregate.maximumValue)>0) {
                    aggregate.maximumValue=event.currentValue;aggregate.maximumValueAt=event.key;
                }
            }
            ++aggregate.changeCount;
        }
    }
    QSqlQuery select(db);
    select.prepare(QStringLiteral("SELECT variable_key,domain_key,value_mode,width_ns,bucket_ns,first_sequence,last_sequence,change_count,recovery_count,payload FROM state_activity_rollup WHERE variable_key=? AND domain_key=? AND value_mode=? AND width_ns=? AND bucket_ns=?"));
    QSqlQuery insert(db);
    insert.prepare(QStringLiteral("INSERT INTO state_activity_rollup(variable_key,domain_key,value_mode,width_ns,bucket_ns,first_sequence,last_sequence,change_count,recovery_count,payload) VALUES(?,?,?,?,?,?,?,?,?,?)"));
    QSqlQuery upsert(db);
    upsert.prepare(QStringLiteral("INSERT INTO state_activity_rollup(variable_key,domain_key,value_mode,width_ns,bucket_ns,first_sequence,last_sequence,change_count,recovery_count,payload) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,domain_key,value_mode,width_ns,bucket_ns) DO UPDATE SET first_sequence=excluded.first_sequence,last_sequence=excluded.last_sequence,change_count=excluded.change_count,recovery_count=excluded.recovery_count,payload=excluded.payload"));
    for(auto it=additions.cbegin();it!=additions.cend();++it) {
        StateActivityRollup aggregate=it.value();
        // Event keys are time ordered and the prior frontier is durable. No
        // earlier observation can have created a row in a later time bucket;
        // skip the miss query for that proven-new bucket. Same/older buckets
        // still probe storage so resume and rebuild merge persisted partials.
        const bool mayAlreadyExist=persistedFrontier.present
            &&it.key().bucket<=floorBucket(persistedFrontier.key.timeNs,it.key().width);
        bool existingRow=false;
        if(mayAlreadyExist) {
            select.bindValue(0,it.key().variable);select.bindValue(1,it.key().domain);
            select.bindValue(2,int(it.key().mode));select.bindValue(3,it.key().width);select.bindValue(4,it.key().bucket);
            QElapsedTimer selectTimer;selectTimer.start();
            if(!select.exec())fail(select.lastError().text());
            existingRow=select.next();
            if(existingRow) {
                StateActivityRollup old=readRollupHeader(select);
                const QByteArray oldPayload=select.value(9).toByteArray();
                if(stats){++stats->rollupRowsRead;stats->rollupPayloadReadBytes+=oldPayload.size();}
                QElapsedTimer decodeTimer;decodeTimer.start();readRollupPayload(&old,oldPayload);
                if(stats)stats->rollupDecodeNs+=decodeTimer.nsecsElapsed();
            if(aggregate.firstSequence==0)aggregate.firstSequence=old.firstSequence;
            else aggregate.firstSequence=qMin(aggregate.firstSequence,old.firstSequence);
            aggregate.lastSequence=qMax(aggregate.lastSequence,old.lastSequence);
            aggregate.changeCount+=old.changeCount;aggregate.recoveryCount+=old.recoveryCount;
            if(old.hasChange) {
                if(!aggregate.hasChange||eventKeyLess(old.firstChange,aggregate.firstChange)) {
                    aggregate.firstChange=old.firstChange;aggregate.firstValue=old.firstValue;
                }
                if(!aggregate.hasChange||eventKeyLess(aggregate.lastChange,old.lastChange)) {
                    aggregate.lastChange=old.lastChange;aggregate.lastValue=old.lastValue;
                }
                const int minimumOrder=aggregate.hasValidRange
                    ?StateTransitionCore::compareValues(old.minimumValue,aggregate.minimumValue):-1;
                if(!aggregate.hasValidRange||minimumOrder<0
                    ||(minimumOrder==0&&eventKeyLess(old.minimumValueAt,aggregate.minimumValueAt))) {
                    aggregate.minimumValue=old.minimumValue;aggregate.minimumValueAt=old.minimumValueAt;
                }
                const int maximumOrder=aggregate.hasValidRange
                    ?StateTransitionCore::compareValues(old.maximumValue,aggregate.maximumValue):1;
                if(!aggregate.hasValidRange||maximumOrder>0
                    ||(maximumOrder==0&&eventKeyLess(old.maximumValueAt,aggregate.maximumValueAt))) {
                    aggregate.maximumValue=old.maximumValue;aggregate.maximumValueAt=old.maximumValueAt;
                }
                aggregate.hasChange=true;aggregate.hasValidRange=true;
            }
            }
            checkIterationError(select);select.finish();addWriteSql(stats,selectTimer);
            if(stats)++stats->rollupLookupQueries;
        }
        // Persist partial, change-driven rollups so separate recorder batches
        // contribute to one bucket. Readers expose only buckets above the
        // density threshold; sparse buckets therefore never replace events.
        if(aggregate.changeCount<=0&&aggregate.recoveryCount<=0)continue;
        QElapsedTimer encodeTimer;encodeTimer.start();
        const QByteArray payload=StateIndexCodec::encode(rollupPayload(aggregate));
        if(stats)stats->rollupPayloadEncodeNs+=encodeTimer.nsecsElapsed();
        QSqlQuery& save=existingRow?upsert:insert;
        save.bindValue(0,aggregate.variableKey);save.bindValue(1,aggregate.domainKey);
        save.bindValue(2,int(aggregate.valueMode));save.bindValue(3,aggregate.widthNs);
        save.bindValue(4,aggregate.bucketNs);save.bindValue(5,aggregate.firstSequence);
        save.bindValue(6,aggregate.lastSequence);save.bindValue(7,aggregate.changeCount);
        save.bindValue(8,aggregate.recoveryCount);save.bindValue(9,payload);
        QElapsedTimer writeTimer;writeTimer.start();
        if(!save.exec())fail(save.lastError().text());
        save.finish();addWriteSql(stats,writeTimer);
        ++stats->rollupsWritten;stats->bytesWritten+=payload.size();
        if(stats) {
            if(existingRow)++stats->rollupUpserts;
            else ++stats->rollupInserts;
        }
    }
}

QString readMetaValue(QSqlDatabase& db,const QString& key,qint64* sqlNs=nullptr)
{
    QElapsedTimer timer;timer.start();
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key=?"));
    query.addBindValue(key);
    if(!query.exec())fail(query.lastError().text());
    const QString value=query.next()?query.value(0).toString():QString{};
    checkIterationError(query);query.finish();addElapsed(sqlNs,timer);return value;
}

void setMetaValue(QSqlDatabase& db,const QString& key,const QString& value)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value"));
    query.addBindValue(key);query.addBindValue(value);
    if(!query.exec())fail(query.lastError().text());
}

bool rangeIsCovered(QSqlDatabase& db,qint64 variable,qint64 first,qint64 last,
    qint64* sqlNs=nullptr)
{
    if(first>last)return true;
    QElapsedTimer timer;timer.start();
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT first_sequence,last_sequence FROM variable_coverage "
        "WHERE variable_key=? AND last_sequence>=? AND first_sequence<=? "
        "UNION ALL SELECT first_sequence,last_sequence FROM global_coverage "
        "WHERE last_sequence>=? AND first_sequence<=? ORDER BY first_sequence"));
    query.addBindValue(variable);query.addBindValue(first);query.addBindValue(last);
    query.addBindValue(first);query.addBindValue(last);
    if(!query.exec())fail(query.lastError().text());
    qint64 expected=first;
    while(query.next()) {
        const qint64 from=query.value(0).toLongLong(),to=query.value(1).toLongLong();
        if(to<expected)continue;
        if(from>expected)break;
        if(to>=last){query.finish();addElapsed(sqlNs,timer);return true;}
        expected=to+1;
    }
    checkIterationError(query);query.finish();addElapsed(sqlNs,timer);return false;
}

QVector<StateTransitionEvent> readOldEventBlock(QSqlDatabase& db,qint64 variable,
    qint64 blockIndex,StateValueMode mode)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT payload FROM state_event_block WHERE variable_key=? AND block_index=? AND value_mode=?"));
    query.addBindValue(variable);query.addBindValue(blockIndex);query.addBindValue(int(mode));
    if(!query.exec())fail(query.lastError().text());
    QVector<StateTransitionEvent> events;
    while(query.next())events+=StateIndexCodec::decode(query.value(0).toByteArray());
    checkIterationError(query);query.finish();return events;
}


} // namespace

bool Writer::enableForNewRecording(QSqlDatabase& db,bool newObservationSchema,
    const QVector<Variable>& variables,QString* diagnostic)
{
    if(diagnostic)diagnostic->clear();
    try {
        constexpr auto eventsTable="state_event_block";
        constexpr auto rollupsTable="state_activity_rollup";
        constexpr auto coverageTable="state_index_coverage";
        const bool events=tableExists(db,QString::fromLatin1(eventsTable));
        const bool rollups=tableExists(db,QString::fromLatin1(rollupsTable));
        const bool coverage=tableExists(db,QString::fromLatin1(coverageTable));
        if(events||rollups||coverage) {
            if(!(events&&rollups&&coverage)
                ||readMetaValue(db,QStringLiteral("state_index_schema"))!=QString::number(stateIndexSchemaVersion)) {
                if(diagnostic)*diagnostic=QStringLiteral("现有状态索引结构不完整或版本不支持；精确观测仍可用。");
                return false;
            }
            QSqlQuery status(db);
            if(!status.exec(QStringLiteral("SELECT COUNT(*) FROM state_index_coverage WHERE complete=0 OR error<>''"))
                ||!status.next())fail(status.lastError().text());
            const bool ready=status.value(0).toLongLong()==0;
            if(!ready&&diagnostic)*diagnostic=QStringLiteral("已有状态索引覆盖不完整；当前继续使用精确观测。");
            status.finish();
            return ready;
        }

        // A new V3 observation schema is not sufficient evidence by itself:
        // an old recording can contain raw packets with no decoded observation
        // blocks. Only provision during a fresh, empty recording.
        if(!newObservationSchema) {
            if(diagnostic)*diagnostic=QStringLiteral("该录制没有可验证的新建空记录身份；沿用精确观测路径。");
            return false;
        }
        if(tableExists(db,QStringLiteral("packet"))) {
            QSqlQuery raw(db);
            if(!raw.exec(QStringLiteral("SELECT 1 FROM packet LIMIT 1")))fail(raw.lastError().text());
            const bool hasRawPacket=raw.next();raw.finish();
            if(hasRawPacket) {
                if(diagnostic)*diagnostic=QStringLiteral("该原始录制已含报文；不自动补建状态索引。");
                return false;
            }
        }
        for(const QString& table:{QStringLiteral("observation_block"),
                                  QStringLiteral("variable_coverage"),
                                  QStringLiteral("global_coverage")}) {
            QSqlQuery rows(db);
            if(!rows.exec(QStringLiteral("SELECT 1 FROM ")+table+QStringLiteral(" LIMIT 1")))fail(rows.lastError().text());
            if(rows.next()) {
                if(diagnostic)*diagnostic=QStringLiteral("新建索引前发现既有观测或覆盖，拒绝追溯改建。");
                return false;
            }
            rows.finish();
        }

        if(!db.transaction())fail(db.lastError().text());
        try {
            exec(db,QStringLiteral("CREATE TABLE state_index_coverage("
                "variable_key INTEGER NOT NULL,value_mode INTEGER NOT NULL,"
                "covered_upper_sequence INTEGER NOT NULL DEFAULT 0,complete INTEGER NOT NULL DEFAULT 1,error TEXT NOT NULL DEFAULT '',"
                "frontier_present INTEGER NOT NULL DEFAULT 0,frontier_time_ns INTEGER NOT NULL DEFAULT 0,"
                "frontier_sequence INTEGER NOT NULL DEFAULT 0,frontier_logical INTEGER NOT NULL DEFAULT 0,"
                "frontier_ordinal INTEGER NOT NULL DEFAULT 0,frontier_domain_key INTEGER NOT NULL DEFAULT 0,"
        "frontier_valid INTEGER NOT NULL DEFAULT 0,frontier_value_bits BLOB NOT NULL DEFAULT X'',"
                "PRIMARY KEY(variable_key,value_mode)) WITHOUT ROWID"));
            exec(db,QStringLiteral("CREATE TABLE state_event_block("
                "variable_key INTEGER NOT NULL,block_index INTEGER NOT NULL,value_mode INTEGER NOT NULL,domain_key INTEGER NOT NULL,"
                "first_time_ns INTEGER NOT NULL,last_time_ns INTEGER NOT NULL,"
                "first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,event_count INTEGER NOT NULL,boundary_count INTEGER NOT NULL,payload BLOB NOT NULL,"
                "PRIMARY KEY(variable_key,block_index,value_mode,domain_key),"
                "FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
            exec(db,QStringLiteral("CREATE INDEX state_event_first_time ON state_event_block(variable_key,value_mode,domain_key,first_time_ns,block_index)"));
            exec(db,QStringLiteral("CREATE INDEX state_event_last_time ON state_event_block(variable_key,value_mode,domain_key,last_time_ns,block_index)"));
            exec(db,QStringLiteral("CREATE INDEX state_event_sequence ON state_event_block(variable_key,value_mode,block_index,domain_key,first_time_ns,last_time_ns)"));
            exec(db,QStringLiteral("CREATE INDEX state_event_first_time_global ON state_event_block(variable_key,value_mode,first_time_ns,first_sequence,block_index,domain_key)"));
            exec(db,QStringLiteral("CREATE INDEX state_event_last_time_global ON state_event_block(variable_key,value_mode,last_time_ns,last_sequence,block_index,domain_key)"));
            exec(db,QStringLiteral("CREATE TABLE state_activity_rollup("
                "variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,value_mode INTEGER NOT NULL,"
                "width_ns INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,change_count INTEGER NOT NULL,"
                "recovery_count INTEGER NOT NULL,payload BLOB NOT NULL,"
                "PRIMARY KEY(variable_key,domain_key,value_mode,width_ns,bucket_ns),"
                "FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
            exec(db,QStringLiteral("CREATE INDEX state_activity_lookup ON state_activity_rollup(variable_key,value_mode,width_ns,bucket_ns,domain_key)"));
            QSqlQuery stateRows(db);
            stateRows.prepare(QStringLiteral("INSERT INTO state_index_coverage(variable_key,value_mode) VALUES(?,?)"));
            stateRows.addBindValue(qint64(-1));stateRows.addBindValue(qint64(-1));
            if(!stateRows.exec())fail(stateRows.lastError().text());
            stateRows.finish();
            for(const auto& variable:variables)if(variable.state)
                for(const auto mode:{StateValueMode::Engineering,StateValueMode::Raw}) {
                    stateRows.bindValue(0,variable.key);stateRows.bindValue(1,int(mode));
                    if(!stateRows.exec())fail(stateRows.lastError().text());
                    stateRows.finish();
                }
            setMetaValue(db,QStringLiteral("state_index_schema"),QString::number(stateIndexSchemaVersion));
            if(!db.commit())fail(db.lastError().text());
        } catch(...) {db.rollback();throw;}
        return true;
    } catch(const std::exception& error) {
        if(diagnostic)*diagnostic=QString::fromUtf8(error.what());
        return false;
    }
}

QByteArray exactFrontierBytes(const Value& value)
{
    if(value.kind!=ValueKind::Signed&&value.kind!=ValueKind::Unsigned&&value.kind!=ValueKind::Real)
        return {};
    QByteArray bytes;QDataStream stream(&bytes,QIODevice::WriteOnly);
    stream.setByteOrder(QDataStream::BigEndian);stream.setVersion(QDataStream::Qt_6_0);
    StateIndexCodec::writeValue(stream,value);
    if(stream.status()!=QDataStream::Ok)fail(QStringLiteral("cannot encode exact state frontier"));
    return bytes;
}

StateIndexWriteStats Writer::append(QSqlDatabase& db,
    const QVector<ObservationBlockUpdate>& blocks,const std::atomic_bool& cancel)
{
    QElapsedTimer timer;timer.start();StateIndexWriteStats stats;stats.appendCalls=1;
    QMap<qint64,QVector<Observation>> byVariable;
    for(const auto& update:blocks)byVariable[update.variableKey]+=update.observations;
    for(auto variableIt=byVariable.begin();variableIt!=byVariable.end();++variableIt) {
        if(cancel.load(std::memory_order_relaxed))throw std::runtime_error("CANCELLED");
        QElapsedTimer lookupTimer;lookupTimer.start();
        QSqlQuery lookup(db);
        lookup.prepare(QStringLiteral("SELECT state FROM variable_dictionary WHERE variable_key=?"));
        lookup.addBindValue(variableIt.key());
        if(!lookup.exec()||!lookup.next())fail(lookup.lastError().text());
        const bool isState=lookup.value(0).toBool();lookup.finish();
        addWriteSql(&stats,lookupTimer);
        if(!isState)continue;
        auto& observations=variableIt.value();
        stats.observationsIndexed+=observations.size();
        std::stable_sort(observations.begin(),observations.end(),[](const auto& left,const auto& right){
            return eventKeyLess(eventKeyFor(left),eventKeyFor(right));
        });

        for(const auto mode:{StateValueMode::Engineering,StateValueMode::Raw}) {
            Frontier frontier=readFrontier(db,variableIt.key(),mode,&stats);
            const Frontier persistedFrontier=frontier;
            QMap<qint64,QVector<StateTransitionEvent>> appendedByBlock;
            QVector<StateTransitionEvent> appended;
            appended.reserve(observations.size()/16+1);
            for(const auto& observation:observations) {
                if(cancel.load(std::memory_order_relaxed))throw std::runtime_error("CANCELLED");
                const auto key=eventKeyFor(observation);
                const Value& current=mode==StateValueMode::Raw?observation.raw:observation.engineering;
                const bool valid=StateTransitionCore::isValidObservationValue(observation,current);
                if(frontier.present&&eventKeyLess(key,frontier.key))
                    throw std::runtime_error("state observations are out of order within the persisted recording; index coverage is unavailable");

                StateTransitionEvent event;
                event.key=key;event.valueMode=mode;
                if(frontier.present) {
                    event.previousKey=frontier.key;
                    event.hasPreviousKey=true;
                    event.previousValue=frontier.value;
                    event.hasPreviousValue=frontier.valid;
                }
                event.hasCurrentValue=valid;
                if(valid)event.currentValue=current;

                bool writeEvent=false;
                if(!frontier.present) {
                    event.kind=valid?StateEventKind::Baseline:StateEventKind::Break;
                    writeEvent=true;
                } else if(frontier.key.domainKey!=key.domainKey) {
                    event.kind=StateEventKind::Break;writeEvent=true;
                } else if(!valid) {
                    if(frontier.valid) {event.kind=StateEventKind::Break;writeEvent=true;}
                } else if(!frontier.valid) {
                    event.kind=StateEventKind::Recovery;writeEvent=true;
                } else if(!StateTransitionCore::sameValue(frontier.value,current)) {
                    event.kind=StateEventKind::Change;writeEvent=true;
                }
                if(writeEvent) {
                    appended.append(event);
                    appendedByBlock[observationBlockIndex(observation.sequence)].append(std::move(event));
                }
                frontier.present=true;frontier.key=key;frontier.valid=valid;
                frontier.value=valid?current:Value{};
            }

            for(auto blockIt=appendedByBlock.cbegin();blockIt!=appendedByBlock.cend();++blockIt) {
                const qint64 blockIndex=blockIt.key();
                auto merged=oldBlockEvents(db,variableIt.key(),blockIndex,mode,&stats);
                const int before=merged.size();
                merged+=blockIt.value();
                std::stable_sort(merged.begin(),merged.end(),[](const auto& left,const auto& right){
                    return eventKeyLess(left.key,right.key);
                });
                QVector<StateTransitionEvent> unique;
                unique.reserve(merged.size());
                for(auto& event:merged) {
                    if(!unique.isEmpty()&&sameEventKey(unique.last().key,event.key))continue;
                    unique.append(std::move(event));
                }
                if(!unique.isEmpty()) {
                    QMap<qint64,QVector<StateTransitionEvent>> perDomain;
                    for(auto& event:unique)perDomain[event.key.domainKey].append(std::move(event));
                    QSqlQuery erase(db);
                    erase.prepare(QStringLiteral("DELETE FROM state_event_block WHERE variable_key=? AND block_index=? AND value_mode=?"));
                    erase.addBindValue(variableIt.key());erase.addBindValue(blockIndex);erase.addBindValue(int(mode));
                    if(!erase.exec())fail(erase.lastError().text());
                    QSqlQuery save(db);
                    save.prepare(QStringLiteral("INSERT INTO state_event_block(variable_key,block_index,value_mode,domain_key,first_time_ns,last_time_ns,first_sequence,last_sequence,event_count,boundary_count,payload) VALUES(?,?,?,?,?,?,?,?,?,?,?)"));
                    for(auto domainIt=perDomain.cbegin();domainIt!=perDomain.cend();++domainIt) {
                        const auto& domainEvents=domainIt.value();
                        qint64 firstTime=domainEvents.first().key.timeNs,lastTime=firstTime;
                        qint64 firstSequence=domainEvents.first().key.sequence,lastSequence=firstSequence;
                        for(const auto& event:domainEvents) {
                            firstTime=qMin(firstTime,event.key.timeNs);lastTime=qMax(lastTime,event.key.timeNs);
                            firstSequence=qMin(firstSequence,event.key.sequence);lastSequence=qMax(lastSequence,event.key.sequence);
                        }
                        const qint64 boundaryCount=std::count_if(domainEvents.cbegin(),domainEvents.cend(),
                            [](const auto& event){return event.kind!=StateEventKind::Change;});
                        QElapsedTimer encodeTimer;encodeTimer.start();
                        const QByteArray payload=StateIndexCodec::encode(domainEvents);
                        stats.eventPayloadEncodeNs+=encodeTimer.nsecsElapsed();
                        save.bindValue(0,variableIt.key());save.bindValue(1,blockIndex);save.bindValue(2,int(mode));
                        save.bindValue(3,domainIt.key());save.bindValue(4,firstTime);save.bindValue(5,lastTime);
                        save.bindValue(6,firstSequence);save.bindValue(7,lastSequence);save.bindValue(8,domainEvents.size());
                        save.bindValue(9,boundaryCount);save.bindValue(10,payload);
                        QElapsedTimer saveTimer;saveTimer.start();
                        if(!save.exec())fail(save.lastError().text());
                        addWriteSql(&stats,saveTimer);
                        save.finish();++stats.blocksWritten;stats.bytesWritten+=payload.size();
                    }
                    stats.eventsWritten+=blockIt.value().size();
                } else if(before>0) {
                    QSqlQuery erase(db);
                    erase.prepare(QStringLiteral("DELETE FROM state_event_block WHERE variable_key=? AND block_index=? AND value_mode=?"));
                    erase.addBindValue(variableIt.key());erase.addBindValue(blockIndex);erase.addBindValue(int(mode));
                    if(!erase.exec())fail(erase.lastError().text());
                }
            }
            writeFrontier(db,variableIt.key(),mode,frontier,&stats);
            addRollupChanges(db,variableIt.key(),appended,persistedFrontier,&stats);
        }
    }
    stats.buildNs=timer.nsecsElapsed();return stats;
}

StateIndexWriteStats Writer::rebuild(QSqlDatabase& db,const std::atomic_bool& cancel)
{
    QElapsedTimer timer;timer.start();StateIndexWriteStats result;
    const auto cancelled=[&] {return cancel.load(std::memory_order_relaxed);};
    auto encodeBits=[](quint64 bits) {
        QByteArray bytes;QDataStream stream(&bytes,QIODevice::WriteOnly);
        stream.setByteOrder(QDataStream::BigEndian);stream.setVersion(QDataStream::Qt_6_0);
        stream<<bits;return bytes;
    };
    auto decodeBits=[](const QByteArray& bytes) {
        if(bytes.size()!=qsizetype(sizeof(quint64)))
            throw std::runtime_error("State-index rebuild found an invalid typed observation.");
        QDataStream stream(bytes);stream.setByteOrder(QDataStream::BigEndian);
        stream.setVersion(QDataStream::Qt_6_0);quint64 bits=0;stream>>bits;
        if(stream.status()!=QDataStream::Ok||!stream.atEnd())
            throw std::runtime_error("State-index rebuild found a truncated typed observation.");
        return bits;
    };
    const auto watermark=[&](qint64 variable) {
        QSqlQuery query(db);
        if(variable<0) {
            if(!query.exec(QStringLiteral("SELECT COALESCE(MAX(last_sequence),0) FROM global_coverage"))||!query.next())
                fail(query.lastError().text());
        } else {
            query.prepare(QStringLiteral("SELECT COALESCE(MAX(last_sequence),0) FROM ("
                "SELECT last_sequence FROM global_coverage UNION ALL "
                "SELECT last_sequence FROM variable_coverage WHERE variable_key=?)"));
            query.addBindValue(variable);
            if(!query.exec()||!query.next())fail(query.lastError().text());
        }
        const qint64 value=query.value(0).toLongLong();checkIterationError(query);query.finish();return value;
    };

    bool transaction=false;
    try {
        if(cancelled())throw std::runtime_error("CANCELLED");
        if(!tableExists(db,QStringLiteral("state_event_block"))
            ||!tableExists(db,QStringLiteral("state_activity_rollup"))
            ||!tableExists(db,QStringLiteral("state_index_coverage"))
            ||readMetaValue(db,QStringLiteral("state_index_schema"))!=QString::number(stateIndexSchemaVersion))
            throw std::runtime_error("状态索引未初始化或结构版本不匹配；不会创建或迁移旧库索引。");
        exec(db,QStringLiteral("BEGIN IMMEDIATE"));transaction=true;
        exec(db,QStringLiteral("DROP TABLE IF EXISTS temp.state_rebuild_observation"));
        exec(db,QStringLiteral("CREATE TEMP TABLE state_rebuild_observation("
            "variable_key INTEGER NOT NULL,time_ns INTEGER NOT NULL,sequence INTEGER NOT NULL,"
            "logical INTEGER NOT NULL,ordinal INTEGER NOT NULL,domain_key INTEGER NOT NULL,"
            "quality INTEGER NOT NULL,applicability INTEGER NOT NULL,raw_kind INTEGER NOT NULL,raw_bits BLOB NOT NULL,"
            "engineering_kind INTEGER NOT NULL,engineering_bits BLOB NOT NULL)"));
        exec(db,QStringLiteral("CREATE INDEX temp.state_rebuild_order ON state_rebuild_observation("
            "variable_key,time_ns,sequence,logical,ordinal,domain_key)"));
        QSqlQuery clear(db);
        if(!clear.exec(QStringLiteral("INSERT OR IGNORE INTO state_index_coverage(variable_key,value_mode) VALUES(-1,-1)")))
            fail(clear.lastError().text());
        if(!clear.exec(QStringLiteral("INSERT OR IGNORE INTO state_index_coverage(variable_key,value_mode) "
            "SELECT v.variable_key,m.value_mode FROM variable_dictionary v CROSS JOIN "
            "(SELECT 0 AS value_mode UNION ALL SELECT 1 AS value_mode) m WHERE v.state=1")))
            fail(clear.lastError().text());
        if(!clear.exec(QStringLiteral("DELETE FROM state_event_block")))fail(clear.lastError().text());
        if(!clear.exec(QStringLiteral("DELETE FROM state_activity_rollup")))fail(clear.lastError().text());
        if(!clear.exec(QStringLiteral("UPDATE state_index_coverage SET covered_upper_sequence=0,complete=0,error='rebuild in progress',frontier_present=0,frontier_time_ns=0,frontier_sequence=0,frontier_logical=0,frontier_ordinal=0,frontier_domain_key=0,frontier_valid=0,frontier_value_bits=X''")))
            fail(clear.lastError().text());
        clear.finish();

        QSqlQuery observations(db);observations.setForwardOnly(true);
        // Open blocks keep their samples in observation_tail. Rebuild sees the
        // same logical rows as a reader, so append tails after sealed blocks in
        // block order instead of decoding an intentionally empty payload.
        const bool hasTailBlock=tableExists(db,QStringLiteral("observation_tail"));
        const QString observationsSql = hasTailBlock
            ? QStringLiteral("SELECT b.variable_key,b.block_index,b.payload,0 AS chunk_order FROM observation_block b "
                "JOIN variable_dictionary v ON v.variable_key=b.variable_key WHERE v.state=1 "
                "UNION ALL SELECT t.variable_key,t.block_index,t.payload,t.chunk_index+1 FROM observation_tail t "
                "JOIN variable_dictionary v ON v.variable_key=t.variable_key WHERE v.state=1 "
                "ORDER BY 1,2,4")
            : QStringLiteral("SELECT b.variable_key,b.block_index,b.payload,0 AS chunk_order FROM observation_block b "
                "JOIN variable_dictionary v ON v.variable_key=b.variable_key WHERE v.state=1 "
                "ORDER BY b.variable_key,b.block_index");
        if(!observations.exec(observationsSql))
            fail(observations.lastError().text());
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT INTO state_rebuild_observation(variable_key,time_ns,sequence,logical,ordinal,domain_key,quality,applicability,raw_kind,raw_bits,engineering_kind,engineering_bits) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"));
        while(observations.next()) {
            if(cancelled())throw std::runtime_error("CANCELLED");
            const qint64 variable=observations.value(0).toLongLong();
            QVector<Observation> decoded;
            const QByteArray payload=observations.value(2).toByteArray();
            if(payload.isEmpty())continue;
            BlockCodec::decode(payload,decoded);
            for(const auto& row:decoded) {
                if(cancelled())throw std::runtime_error("CANCELLED");
                insert.bindValue(0,variable);insert.bindValue(1,row.timeNs);insert.bindValue(2,row.sequence);
                insert.bindValue(3,row.logical);insert.bindValue(4,row.ordinal);insert.bindValue(5,row.domain);
                insert.bindValue(6,int(row.quality));insert.bindValue(7,int(row.applicability));
                insert.bindValue(8,int(row.raw.kind));insert.bindValue(9,encodeBits(row.raw.bits));
                insert.bindValue(10,int(row.engineering.kind));insert.bindValue(11,encodeBits(row.engineering.bits));
                if(!insert.exec())fail(insert.lastError().text());
                insert.finish();
            }
        }
        checkIterationError(observations);observations.finish();

        QSqlQuery variables(db);
        if(!variables.exec(QStringLiteral("SELECT variable_key FROM variable_dictionary WHERE state=1 ORDER BY variable_key")))
            fail(variables.lastError().text());
        while(variables.next()) {
            if(cancelled())throw std::runtime_error("CANCELLED");
            const qint64 variable=variables.value(0).toLongLong();
            QSqlQuery rows(db);rows.setForwardOnly(true);
            QVector<ObservationBlockUpdate> chunk;
            std::optional<StateEventKey> after;
            bool first=true;
            for(;;) {
                QString sql=QStringLiteral("SELECT time_ns,sequence,logical,ordinal,domain_key,quality,applicability,raw_kind,raw_bits,engineering_kind,engineering_bits FROM state_rebuild_observation WHERE variable_key=?");
                if(!first)sql+=QStringLiteral(" AND (time_ns>? OR (time_ns=? AND sequence>?) OR (time_ns=? AND sequence=? AND logical>?) OR (time_ns=? AND sequence=? AND logical=? AND ordinal>?) OR (time_ns=? AND sequence=? AND logical=? AND ordinal=? AND domain_key>?))");
                sql+=QStringLiteral(" ORDER BY time_ns,sequence,logical,ordinal,domain_key LIMIT ?");
                rows.finish();rows.prepare(sql);rows.addBindValue(variable);
                if(!first&&after) {
                    rows.addBindValue(after->timeNs);rows.addBindValue(after->timeNs);rows.addBindValue(after->sequence);
                    rows.addBindValue(after->timeNs);rows.addBindValue(after->sequence);rows.addBindValue(after->logical);
                    rows.addBindValue(after->timeNs);rows.addBindValue(after->sequence);rows.addBindValue(after->logical);rows.addBindValue(after->ordinal);
                    rows.addBindValue(after->timeNs);rows.addBindValue(after->sequence);rows.addBindValue(after->logical);rows.addBindValue(after->ordinal);rows.addBindValue(after->domainKey);
                }
                rows.addBindValue(1024);
                if(!rows.exec())fail(rows.lastError().text());
                chunk.clear();QVector<Observation> batch;batch.reserve(1024);
                StateEventKey lastKey;bool haveKey=false;
                while(rows.next()) {
                    if(cancelled())throw std::runtime_error("CANCELLED");
                    Observation row;row.variable=variable;row.timeNs=rows.value(0).toLongLong();
                    row.receiveNs=row.timeNs;row.sequence=rows.value(1).toLongLong();
                    row.logical=rows.value(2).toInt();row.ordinal=rows.value(3).toInt();row.domain=rows.value(4).toLongLong();
                    row.quality=DataQuality(rows.value(5).toInt());
                    row.applicability=TelemetryApplicability(rows.value(6).toInt());
                    row.raw.kind=ValueKind(rows.value(7).toInt());row.raw.bits=decodeBits(rows.value(8).toByteArray());
                    row.engineering.kind=ValueKind(rows.value(9).toInt());
                    row.engineering.bits=decodeBits(rows.value(10).toByteArray());
                    batch.append(std::move(row));lastKey=eventKeyFor(batch.last());haveKey=true;
                }
                checkIterationError(rows);rows.finish();
                if(batch.isEmpty())break;
                chunk.append(ObservationBlockUpdate{variable,0,std::move(batch)});
                const auto writeStats=append(db,chunk,cancel);
                result.eventsWritten+=writeStats.eventsWritten;result.blocksWritten+=writeStats.blocksWritten;
                result.rollupsWritten+=writeStats.rollupsWritten;result.bytesWritten+=writeStats.bytesWritten;
                result.appendCalls+=writeStats.appendCalls;result.observationsIndexed+=writeStats.observationsIndexed;
                result.eventPayloadReads+=writeStats.eventPayloadReads;
                result.eventPayloadReadBytes+=writeStats.eventPayloadReadBytes;
                result.eventPayloadDecodeNs+=writeStats.eventPayloadDecodeNs;
                result.eventPayloadEncodeNs+=writeStats.eventPayloadEncodeNs;
                result.frontierReads+=writeStats.frontierReads;result.frontierWrites+=writeStats.frontierWrites;
                result.rollupRowsRead+=writeStats.rollupRowsRead;
                result.rollupPayloadReadBytes+=writeStats.rollupPayloadReadBytes;
                result.rollupDecodeNs+=writeStats.rollupDecodeNs;
                result.rollupPayloadEncodeNs+=writeStats.rollupPayloadEncodeNs;
                result.rollupLookupQueries+=writeStats.rollupLookupQueries;
                result.rollupInserts+=writeStats.rollupInserts;
                result.rollupUpserts+=writeStats.rollupUpserts;
                result.indexSqlStatements+=writeStats.indexSqlStatements;result.indexSqlNs+=writeStats.indexSqlNs;
                chunk.clear();
                after=lastKey;first=false;
            }
        }
        checkIterationError(variables);variables.finish();

        QSqlQuery coverageRows(db);
        if(!coverageRows.exec(QStringLiteral("SELECT variable_key,value_mode FROM state_index_coverage")))
            fail(coverageRows.lastError().text());
        QVector<QPair<qint64,int>> coverageKeys;
        while(coverageRows.next())coverageKeys.append({coverageRows.value(0).toLongLong(),coverageRows.value(1).toInt()});
        checkIterationError(coverageRows);coverageRows.finish();
        for(const auto& key:coverageKeys) {
            if(cancelled())throw std::runtime_error("CANCELLED");
            const qint64 upper=key.first<0?watermark(-1):watermark(key.first);
            QSqlQuery update(db);
            update.prepare(QStringLiteral("UPDATE state_index_coverage SET covered_upper_sequence=?,complete=1,error='' WHERE variable_key=? AND value_mode=?"));
            update.addBindValue(upper);update.addBindValue(key.first);update.addBindValue(key.second);
            if(!update.exec())fail(update.lastError().text());
            update.finish();
        }
        exec(db,QStringLiteral("DROP TABLE temp.state_rebuild_observation"));
        if(cancelled())throw std::runtime_error("CANCELLED");
        exec(db,QStringLiteral("COMMIT"));transaction=false;
        result.buildNs=timer.nsecsElapsed();return result;
    } catch(const std::exception& error) {
        if(transaction)db.rollback();
        result.error=QString::fromUtf8(error.what());
        result.buildNs=timer.nsecsElapsed();return result;
    }
}

void Writer::advanceCoverage(QSqlDatabase& db,const QVector<qint64>& variableKeys,
    Range scanned,qint64 committedRawUpper)
{
    if(scanned.first<1||scanned.last<scanned.first||scanned.last>committedRawUpper)
        fail(QStringLiteral("state index coverage exceeds the committed raw upper"));
    QSet<qint64> unique;
    if(variableKeys.isEmpty()) {
        QSqlQuery state(db);
        state.prepare(QStringLiteral("SELECT covered_upper_sequence,complete,error FROM state_index_coverage WHERE variable_key=-1 AND value_mode=-1"));
        if(!state.exec()||!state.next())fail(state.lastError().text());
        const qint64 covered=state.value(0).toLongLong();
        const bool ready=state.value(1).toBool()&&state.value(2).toString().isEmpty();
        state.finish();
        if(ready&&scanned.first<=covered+1) {
            QSqlQuery update(db);
            update.prepare(QStringLiteral("UPDATE state_index_coverage SET covered_upper_sequence=MAX(covered_upper_sequence,?) WHERE variable_key=-1 AND value_mode=-1 AND complete=1 AND error=''"));
            update.addBindValue(scanned.last);
            if(!update.exec())fail(update.lastError().text());
        }
        return;
    }
    for(const qint64 variable:variableKeys) {
        if(unique.contains(variable))continue;
        unique.insert(variable);
        for(const auto mode:{StateValueMode::Engineering,StateValueMode::Raw}) {
            QSqlQuery query(db);
            query.prepare(QStringLiteral("SELECT covered_upper_sequence,complete,error FROM state_index_coverage WHERE variable_key=? AND value_mode=?"));
            query.addBindValue(variable);query.addBindValue(int(mode));
            if(!query.exec())fail(query.lastError().text());
            if(!query.next()){query.finish();continue;}
            const qint64 covered=query.value(0).toLongLong();
            const bool complete=query.value(1).toBool()&&query.value(2).toString().isEmpty();
            query.finish();
            if(!complete||scanned.first>covered+1)continue;
            QSqlQuery update(db);
            update.prepare(QStringLiteral("UPDATE state_index_coverage SET covered_upper_sequence=MAX(covered_upper_sequence,?),complete=1 WHERE variable_key=? AND value_mode=? AND error=''"));
            update.addBindValue(scanned.last);update.addBindValue(variable);update.addBindValue(int(mode));
            if(!update.exec())fail(update.lastError().text());
        }
    }
}

void Writer::invalidateCoverage(QSqlDatabase& db,const QVector<qint64>& variableKeys,
    const QString& error)
{
    QSet<qint64> unique;
    for(const qint64 variable:variableKeys) {
        if(unique.contains(variable))continue;
        unique.insert(variable);
        QSqlQuery query(db);
        query.prepare(QStringLiteral("UPDATE state_index_coverage SET complete=0,error=? WHERE variable_key=?"));
        query.addBindValue(error);query.addBindValue(variable);
        if(!query.exec())fail(query.lastError().text());
    }
}

StateIndexReadResult Reader::read(QSqlDatabase& db,const QString& session,
    const StateIndexReadRequest& request,const std::atomic_bool& cancel)
{
    StateIndexReadResult result;QElapsedTimer timer;timer.start();qint64 sqlElapsedNs=0;
    ReadSnapshot snapshot(db);
    const auto finish=[&] {
        result.stats.sqlReadNs=sqlElapsedNs;
        result.stats.readerElapsedNs=timer.nsecsElapsed();
    };
    const auto finishResult=[&] {
        QString snapshotError;
        const qint64 snapshotStart=sqlElapsedNs;
        if(!snapshot.release(&snapshotError,&sqlElapsedNs)) {
            result.events.clear();result.rollups.clear();result.boundaryBuckets.clear();result.gapBoundaries.clear();
            result.availability=StateIndexAvailability::Unavailable;
            if(result.error.isEmpty())result.error=QStringLiteral("无法结束状态索引只读快照：")+snapshotError;
        }
        result.stats.snapshotSqlNs+=sqlElapsedNs-snapshotStart;
        finish();return result;
    };
    const auto cancelled=[&] {
        result.events.clear();result.rollups.clear();result.boundaryBuckets.clear();result.gapBoundaries.clear();
        result.availability=StateIndexAvailability::Cancelled;
        return finishResult();
    };
    try {
        if(cancel.load(std::memory_order_relaxed))return cancelled();
        if(request.variableKey<0||request.fromNs>request.toNs||request.sequenceFrom<1
            ||request.upperSequence<request.sequenceFrom||request.pageSize<=0
            ||request.timeBasis!=QStringLiteral("receive")) {
            return finishResult();
        }
        const qint64 snapshotBegin=sqlElapsedNs;snapshot.begin(&sqlElapsedNs);
        result.stats.snapshotSqlNs+=sqlElapsedNs-snapshotBegin;
        const qint64 validationStart=sqlElapsedNs;
        const bool schemaReady=tableExists(db,QStringLiteral("state_event_block"),&sqlElapsedNs)
            &&tableExists(db,QStringLiteral("state_activity_rollup"),&sqlElapsedNs)
            &&tableExists(db,QStringLiteral("state_index_coverage"),&sqlElapsedNs);
        const bool schemaAndSessionMatch=schemaReady
            &&readMetaValue(db,QStringLiteral("state_index_schema"),&sqlElapsedNs)==QString::number(stateIndexSchemaVersion)
            &&readMetaValue(db,QStringLiteral("session"),&sqlElapsedNs)==session;
        result.stats.validationSqlNs+=sqlElapsedNs-validationStart;
        if(!schemaAndSessionMatch) {
            return finishResult();
        }
        const qint64 coverageStart=sqlElapsedNs;
        bool coverageComplete=indexCoverageIsComplete(db,request.variableKey,request.valueMode,
            request.upperSequence,&sqlElapsedNs);
        if(coverageComplete)coverageComplete=rangeIsCovered(db,request.variableKey,
            request.sequenceFrom,request.upperSequence,&sqlElapsedNs);
        result.stats.coverageSqlNs+=sqlElapsedNs-coverageStart;
        if(!coverageComplete) {
            return finishResult();
        }
        if(cancel.load(std::memory_order_relaxed))return cancelled();

        const int pageSize=qBound(1,request.pageSize,4096);
        const long double spanNs=static_cast<long double>(request.toNs)
            -static_cast<long double>(request.fromNs);
        QVector<qint64> widths;
        if(request.purpose==StateIndexPurpose::PlotLOD) {
            const long double perPixel=spanNs/qMax(1,request.pixelWidth);
            if(perPixel>=coarseWidthNs) {widths.append(coarseWidthNs);widths.append(fineWidthNs);}
            else if(perPixel>=fineWidthNs)widths.append(fineWidthNs);
        } else {
            if(spanNs>=coarseWidthNs) {widths.append(coarseWidthNs);widths.append(fineWidthNs);}
            else widths.append(fineWidthNs);
        }

        const qint64 minBlock=observationBlockIndex(request.sequenceFrom);
        const qint64 maxBlock=observationBlockIndex(request.upperSequence);
        QSet<QPair<qint64,qint64>> coarselyCovered;
        QSet<QPair<qint64,qint64>> fineRolledBuckets,coarseRolledBuckets;
        QSet<QPair<qint64,qint64>> fineBoundaryBuckets,coarseBoundaryBuckets;
        QSet<QPair<qint64,qint64>> boundaryBlocks;
        const auto recordBoundaryBucket=[&](qint64 domain,qint64 width,qint64 timeNs) {
            const qint64 bucket=floorBucket(timeNs,width);
            const QPair<qint64,qint64> pair{domain,bucket};
            auto& set=width==coarseWidthNs?coarseBoundaryBuckets:fineBoundaryBuckets;
            if(set.contains(pair))return;
            set.insert(pair);result.boundaryBuckets.append({domain,width,bucket});
        };
        if(request.purpose==StateIndexPurpose::PlotLOD&&!widths.isEmpty()) {
            QString boundarySql=QStringLiteral("SELECT block_index,domain_key,payload FROM state_event_block WHERE variable_key=? AND value_mode=? AND block_index>=? AND block_index<=? AND first_sequence<=? AND last_sequence>=? AND last_time_ns>=? AND first_time_ns<=? AND boundary_count>0");
            if(!request.domainKeys.isEmpty()) {
                QStringList marks;
                for(qsizetype i=0;i<request.domainKeys.size();++i)marks.append(QStringLiteral("?"));
                boundarySql+=QStringLiteral(" AND domain_key IN (")+marks.join(QLatin1Char(','))+QLatin1Char(')');
            }
            QSqlQuery boundaries(db);boundaries.setForwardOnly(true);boundaries.prepare(boundarySql);
            boundaries.addBindValue(request.variableKey);boundaries.addBindValue(int(request.valueMode));
            boundaries.addBindValue(minBlock);boundaries.addBindValue(maxBlock);
            boundaries.addBindValue(request.upperSequence);boundaries.addBindValue(request.sequenceFrom);
            boundaries.addBindValue(request.fromNs);boundaries.addBindValue(request.toNs);
            if(!request.domainKeys.isEmpty())
                for(const qint64 domain:request.domainKeys)boundaries.addBindValue(domain);
            const qint64 boundaryScanStart=sqlElapsedNs;
            QElapsedTimer boundaryTimer;boundaryTimer.start();
            if(!boundaries.exec())fail(boundaries.lastError().text());
            addElapsed(&sqlElapsedNs,boundaryTimer);
            for(;;) {
                boundaryTimer.restart();const bool has=boundaries.next();addElapsed(&sqlElapsedNs,boundaryTimer);
                if(!has)break;
                if(cancel.load(std::memory_order_relaxed)) {boundaries.finish();return cancelled();}
                boundaryTimer.restart();
                const qint64 block=boundaries.value(0).toLongLong();
                const qint64 domain=boundaries.value(1).toLongLong();
                const QByteArray payload=boundaries.value(2).toByteArray();
                addElapsed(&sqlElapsedNs,boundaryTimer);
                boundaryBlocks.insert({block,domain});
                const auto decoded=StateIndexCodec::decode(payload);
                ++result.stats.eventBlocksRead;result.stats.eventsRead+=decoded.size();
                for(const auto& event:decoded) {
                    if(!eventWithinRequest(event,request)||event.kind==StateEventKind::Change)continue;
                    for(const qint64 width:widths)recordBoundaryBucket(domain,width,event.key.timeNs);
                }
            }
            checkIterationError(boundaries);boundaries.finish();
            result.stats.boundaryScanSqlNs+=sqlElapsedNs-boundaryScanStart;
        }
        std::optional<qint64> fineEventTimeUpper;
        qint64 fineUpperBoundSqlNs=0;
        if(request.purpose==StateIndexPurpose::PlotLOD&&widths.contains(coarseWidthNs)
            &&widths.contains(fineWidthNs)) {
            QSqlQuery upper(db);upper.prepare(QStringLiteral(
                "SELECT MAX(last_time_ns) FROM state_event_block INDEXED BY state_event_sequence "
                "WHERE variable_key=? AND value_mode=? AND block_index<=?"));
            upper.addBindValue(request.variableKey);upper.addBindValue(int(request.valueMode));
            upper.addBindValue(maxBlock);
            QElapsedTimer upperTimer;upperTimer.start();
            if(!upper.exec())fail(upper.lastError().text());
            if(upper.next()&&!upper.value(0).isNull())fineEventTimeUpper=upper.value(0).toLongLong();
            checkIterationError(upper);upper.finish();
            fineUpperBoundSqlNs=upperTimer.nsecsElapsed();sqlElapsedNs+=fineUpperBoundSqlNs;
            result.stats.fineRollupMetadataSqlNs+=fineUpperBoundSqlNs;
        }
        QSqlQuery finePayloadQuery(db);
        finePayloadQuery.prepare(QStringLiteral("SELECT bucket_ns,first_sequence,last_sequence,change_count,recovery_count,payload FROM state_activity_rollup WHERE variable_key=? AND domain_key=? AND value_mode=? AND width_ns=? AND bucket_ns>=? AND bucket_ns<=? ORDER BY bucket_ns"));
        for(const qint64 width:widths) {
            if(cancel.load(std::memory_order_relaxed))return cancelled();
            QSqlQuery rollups(db);rollups.setForwardOnly(true);
            const bool fineMetadataOnly=width==fineWidthNs&&widths.contains(coarseWidthNs)
                &&request.purpose==StateIndexPurpose::PlotLOD;
            const qint64 densityThreshold=width==fineWidthNs?fineDensityThreshold:coarseDensityThreshold;
            QString sql;
            qint64 fineCandidateLast=request.toNs-fineWidthNs;
            if(fineMetadataOnly) {
                if(!fineEventTimeUpper) {
                    result.stats.fineRollupSqlNs+=fineUpperBoundSqlNs;continue;
                }
                fineCandidateLast=qMin(fineCandidateLast,floorBucket(*fineEventTimeUpper,fineWidthNs));
                if(fineCandidateLast<request.fromNs) {
                    result.stats.fineRollupSqlNs+=fineUpperBoundSqlNs;continue;
                }
                sql=QStringLiteral("SELECT domain_key,bucket_ns FROM state_activity_rollup INDEXED BY state_activity_lookup WHERE variable_key=? AND value_mode=? AND width_ns=? AND bucket_ns>=? AND bucket_ns<=?");
            } else {
                sql=QStringLiteral("SELECT variable_key,domain_key,value_mode,width_ns,bucket_ns,first_sequence,last_sequence,change_count,recovery_count,payload FROM state_activity_rollup WHERE variable_key=? AND value_mode=? AND width_ns=? AND bucket_ns<=? AND bucket_ns+width_ns>? AND first_sequence>=? AND last_sequence<=? AND change_count>=?");
                if(request.purpose==StateIndexPurpose::Search&&request.cursor) {
                    sql+=request.direction==PageDirection::Forward
                        ?QStringLiteral(" AND bucket_ns+width_ns>?")
                        :QStringLiteral(" AND bucket_ns<=?");
                }
            }
            if(!request.domainKeys.isEmpty()) {
                QStringList marks;
                for(qsizetype i=0;i<request.domainKeys.size();++i)marks.append(QStringLiteral("?"));
                sql+=QStringLiteral(" AND domain_key IN (")+marks.join(QLatin1Char(','))+QLatin1Char(')');
            }
            sql+=request.direction==PageDirection::Forward
                ?QStringLiteral(" ORDER BY bucket_ns ASC,domain_key ASC")
                :QStringLiteral(" ORDER BY bucket_ns DESC,domain_key DESC");
            if(!fineMetadataOnly&&request.purpose==StateIndexPurpose::Search)sql+=QStringLiteral(" LIMIT ?");
            rollups.prepare(sql);
            rollups.addBindValue(request.variableKey);rollups.addBindValue(int(request.valueMode));
            rollups.addBindValue(width);
            if(fineMetadataOnly) {
                rollups.addBindValue(request.fromNs);rollups.addBindValue(fineCandidateLast);
            } else {
                rollups.addBindValue(request.toNs);rollups.addBindValue(request.fromNs);
                rollups.addBindValue(request.sequenceFrom);rollups.addBindValue(request.upperSequence);
                rollups.addBindValue(densityThreshold);
                if(request.purpose==StateIndexPurpose::Search&&request.cursor)
                    rollups.addBindValue(request.cursor->timeNs);
            }
            if(!request.domainKeys.isEmpty())for(const qint64 domain:request.domainKeys)rollups.addBindValue(domain);
            if(!fineMetadataOnly&&request.purpose==StateIndexPurpose::Search)rollups.addBindValue(pageSize+2);
            const qint64 phaseStartNs=sqlElapsedNs-(fineMetadataOnly?fineUpperBoundSqlNs:0);
            QElapsedTimer queryTimer;queryTimer.start();
            if(!rollups.exec())fail(rollups.lastError().text());
            addElapsed(&sqlElapsedNs,queryTimer);
            QMap<QPair<qint64,qint64>,StateActivityRollup> pendingFinePayloads;
            qint64 finePayloadSqlNs=0;
            for(;;) {
                queryTimer.restart();const bool hasRow=rollups.next();addElapsed(&sqlElapsedNs,queryTimer);
                if(!hasRow)break;
                if(cancel.load(std::memory_order_relaxed)) {rollups.finish();return cancelled();}
                StateActivityRollup rollup;
                if(fineMetadataOnly) {
                    rollup.variableKey=request.variableKey;rollup.valueMode=request.valueMode;
                    rollup.widthNs=fineWidthNs;rollup.domainKey=rollups.value(0).toLongLong();
                    rollup.bucketNs=rollups.value(1).toLongLong();
                    ++result.stats.fineRollupMetadataRowsRead;
                    const QPair<qint64,qint64> key{rollup.domainKey,rollup.bucketNs};
                    if(fineBoundaryBuckets.contains(key)
                        ||coarselyCovered.contains({rollup.domainKey,
                            floorBucket(rollup.bucketNs,coarseWidthNs)}))continue;
                    pendingFinePayloads.insert(key,std::move(rollup));
                    continue;
                } else {
                    rollup=readRollup(rollups,&sqlElapsedNs);
                    if(width==fineWidthNs)++result.stats.fineRollupsRead;
                    else if(width==coarseWidthNs)++result.stats.coarseRollupsRead;
                }
                if(!request.domainKeys.isEmpty()&&!request.domainKeys.contains(rollup.domainKey))continue;
                if(rollup.changeCount<densityThreshold||rollup.firstSequence<request.sequenceFrom
                    ||rollup.lastSequence>request.upperSequence)continue;
                if(request.purpose==StateIndexPurpose::PlotLOD) {
                    if(rollup.bucketNs<request.fromNs
                        ||rollup.bucketNs>request.toNs-rollup.widthNs)continue;
                    const auto& boundaryBucketsForWidth=width==coarseWidthNs
                        ?coarseBoundaryBuckets:fineBoundaryBuckets;
                    if(boundaryBucketsForWidth.contains({rollup.domainKey,rollup.bucketNs}))continue;
                    if(width==fineWidthNs&&coarselyCovered.contains({rollup.domainKey,
                        floorBucket(rollup.bucketNs,coarseWidthNs)}))continue;
                }
                if(fineMetadataOnly) {
                    pendingFinePayloads.insert({rollup.domainKey,rollup.bucketNs},std::move(rollup));
                    continue;
                }
                if(!rollup.hasChange)continue;
                const QPair<qint64,qint64> key{rollup.domainKey,rollup.bucketNs};
                if(request.purpose==StateIndexPurpose::PlotLOD) {
                    if(width==coarseWidthNs)coarseRolledBuckets.insert(key);
                    else fineRolledBuckets.insert(key);
                } else if(request.cursor) {
                    const StateEventKey candidate=request.direction==PageDirection::Forward
                        ?rollup.lastChange:rollup.firstChange;
                    if(!keyWithinCursor(candidate,request.cursor,request.direction))continue;
                }
                if(width==coarseWidthNs)coarselyCovered.insert(key);
                result.rollups.append(std::move(rollup));
            }
            checkIterationError(rollups);rollups.finish();
            if(fineMetadataOnly&&!pendingFinePayloads.isEmpty()) {
                QVector<StateActivityRollup> fineResults;fineResults.reserve(pendingFinePayloads.size());
                auto it=pendingFinePayloads.cbegin();
                while(it!=pendingFinePayloads.cend()) {
                    const qint64 domain=it.key().first;
                    const qint64 firstBucket=it.key().second;
                    constexpr qint64 fineCohortSlots=64;
                    constexpr qint64 fineCohortSpan=(fineCohortSlots-1)*fineWidthNs;
                    const qint64 lastBucket=firstBucket>std::numeric_limits<qint64>::max()-fineCohortSpan
                        ?std::numeric_limits<qint64>::max():firstBucket+fineCohortSpan;
                    auto next=std::next(it);
                    while(next!=pendingFinePayloads.cend()&&next.key().first==domain
                        &&next.key().second<=lastBucket)++next;
                    const int expectedPayloadRows=int(std::distance(it,next));
                    finePayloadQuery.bindValue(0,request.variableKey);finePayloadQuery.bindValue(1,domain);
                    finePayloadQuery.bindValue(2,int(request.valueMode));finePayloadQuery.bindValue(3,fineWidthNs);
                    finePayloadQuery.bindValue(4,firstBucket);finePayloadQuery.bindValue(5,lastBucket);
                    queryTimer.restart();
                    if(!finePayloadQuery.exec())fail(finePayloadQuery.lastError().text());
                    addElapsed(&sqlElapsedNs,queryTimer);addElapsed(&finePayloadSqlNs,queryTimer);
                    int requestedPayloadRows=0;
                    for(;;) {
                        queryTimer.restart();const bool hasPayload=finePayloadQuery.next();
                        addElapsed(&sqlElapsedNs,queryTimer);addElapsed(&finePayloadSqlNs,queryTimer);
                        if(!hasPayload)break;
                        if(cancel.load(std::memory_order_relaxed)) {
                            finePayloadQuery.finish();return cancelled();
                        }
                        const qint64 bucket=finePayloadQuery.value(0).toLongLong();
                        const QByteArray payload=finePayloadQuery.value(5).toByteArray();
                        ++result.stats.fineRollupsRead;
                        const auto header=pendingFinePayloads.constFind({domain,bucket});
                        // The bounded cohort may also cover coarse/boundary
                        // buckets that were deliberately omitted from the
                        // candidate keyset. Count the physical read, then ignore
                        // those rows without changing LOD coverage.
                        if(header==pendingFinePayloads.cend())continue;
                        StateActivityRollup complete=header.value();
                        complete.firstSequence=finePayloadQuery.value(1).toLongLong();
                        complete.lastSequence=finePayloadQuery.value(2).toLongLong();
                        complete.changeCount=finePayloadQuery.value(3).toLongLong();
                        complete.recoveryCount=finePayloadQuery.value(4).toLongLong();
                        readRollupPayload(&complete,payload);++requestedPayloadRows;
                        if(complete.changeCount<fineDensityThreshold
                            ||complete.firstSequence<request.sequenceFrom
                            ||complete.lastSequence>request.upperSequence)continue;
                        fineResults.append(std::move(complete));
                    }
                    checkIterationError(finePayloadQuery);finePayloadQuery.finish();it=next;
                    if(requestedPayloadRows!=expectedPayloadRows)
                        fail(QStringLiteral("fine activity rollup range is incomplete"));
                }
                std::stable_sort(fineResults.begin(),fineResults.end(),[](const auto& left,const auto& right){
                    return std::tie(left.bucketNs,left.domainKey)<std::tie(right.bucketNs,right.domainKey);
                });
                for(auto& rollup:fineResults) {
                    fineRolledBuckets.insert({rollup.domainKey,rollup.bucketNs});
                    result.rollups.append(std::move(rollup));
                }
                result.stats.fineRollupPayloadSqlNs+=finePayloadSqlNs;
            }
            const qint64 phaseSqlNs=sqlElapsedNs-phaseStartNs;
            if(width==coarseWidthNs)result.stats.coarseRollupSqlNs+=phaseSqlNs;
            else if(width==fineWidthNs) {
                result.stats.fineRollupSqlNs+=phaseSqlNs;
                if(fineMetadataOnly)result.stats.fineRollupMetadataSqlNs+=phaseSqlNs-finePayloadSqlNs;
            }
        }

        const bool plotDirectory=request.purpose==StateIndexPurpose::PlotLOD;
        QString blocksSql=plotDirectory
            ?QStringLiteral("SELECT block_index,domain_key,first_time_ns,last_time_ns FROM state_event_block INDEXED BY state_event_sequence WHERE variable_key=? AND value_mode=? AND block_index>=? AND block_index<=? AND last_time_ns>=? AND first_time_ns<=?")
            :QStringLiteral("SELECT block_index,domain_key,first_time_ns,first_sequence,last_time_ns,last_sequence,event_count,boundary_count FROM state_event_block WHERE variable_key=? AND value_mode=? AND block_index>=? AND block_index<=? AND first_sequence<=? AND last_sequence>=? AND last_time_ns>=? AND first_time_ns<=?");
        if(request.cursor&&!plotDirectory) {
            blocksSql+=request.direction==PageDirection::Forward
                ?QStringLiteral(" AND (last_time_ns>? OR (last_time_ns=? AND last_sequence>=?))")
                :QStringLiteral(" AND (first_time_ns<? OR (first_time_ns=? AND first_sequence<=?))");
        }
        if(!request.domainKeys.isEmpty()) {
            QStringList marks;
            for(qsizetype i=0;i<request.domainKeys.size();++i)marks.append(QStringLiteral("?"));
            blocksSql+=QStringLiteral(" AND domain_key IN (")+marks.join(QLatin1Char(','))+QLatin1Char(')');
        }
        if(plotDirectory)blocksSql+=QStringLiteral(" ORDER BY block_index ASC,domain_key ASC");
        else blocksSql+=request.direction==PageDirection::Forward
            ?QStringLiteral(" ORDER BY first_time_ns ASC,first_sequence ASC,block_index ASC,domain_key ASC")
            :QStringLiteral(" ORDER BY last_time_ns DESC,last_sequence DESC,block_index DESC,domain_key DESC");
        QSqlQuery blocks(db);blocks.setForwardOnly(true);blocks.prepare(blocksSql);
        blocks.addBindValue(request.variableKey);blocks.addBindValue(int(request.valueMode));
        blocks.addBindValue(minBlock);blocks.addBindValue(maxBlock);
        if(plotDirectory) {
            blocks.addBindValue(request.fromNs);blocks.addBindValue(request.toNs);
        } else {
            blocks.addBindValue(request.upperSequence);blocks.addBindValue(request.sequenceFrom);
            blocks.addBindValue(request.fromNs);blocks.addBindValue(request.toNs);
        }
        if(request.cursor&&!plotDirectory) {
            blocks.addBindValue(request.cursor->timeNs);blocks.addBindValue(request.cursor->timeNs);
            blocks.addBindValue(request.cursor->sequence);
        }
        if(!request.domainKeys.isEmpty())for(const qint64 domain:request.domainKeys)blocks.addBindValue(domain);
        QElapsedTimer queryTimer;queryTimer.start();
        if(!blocks.exec())fail(blocks.lastError().text());
        addElapsed(&sqlElapsedNs,queryTimer);
        addElapsed(&result.stats.eventDirectorySqlNs,queryTimer);
        QSqlQuery payloadQuery(db);
        payloadQuery.prepare(QStringLiteral("SELECT payload FROM state_event_block WHERE variable_key=? AND block_index=? AND value_mode=? AND domain_key=?"));
        QVector<StateTransitionEvent> candidates;
        candidates.reserve(pageSize+32);
        const auto nextBlock=[&] {
            queryTimer.restart();const bool has=blocks.next();
            addElapsed(&sqlElapsedNs,queryTimer);addElapsed(&result.stats.eventDirectorySqlNs,queryTimer);
            return has;
        };
        bool haveBlock=nextBlock();
        bool safelyStopped=false;
        while(haveBlock) {
            if(cancel.load(std::memory_order_relaxed)) {
                blocks.finish();payloadQuery.finish();return cancelled();
            }
            queryTimer.restart();
            const qint64 block=blocks.value(0).toLongLong();
            const qint64 domain=blocks.value(1).toLongLong();
            const qint64 firstTime=blocks.value(2).toLongLong();
            qint64 firstSequence=0,lastTime=0,lastSequence=0,boundaries=0;
            if(plotDirectory)lastTime=blocks.value(3).toLongLong();
            else {
                firstSequence=blocks.value(3).toLongLong();lastTime=blocks.value(4).toLongLong();
                lastSequence=blocks.value(5).toLongLong();boundaries=blocks.value(7).toLongLong();
            }
            addElapsed(&sqlElapsedNs,queryTimer);addElapsed(&result.stats.eventDirectorySqlNs,queryTimer);
            bool fullySummarized=false;
            bool completeSequenceEnvelope=false;
            if(plotDirectory) {
                const qint64 physicalBlockStart=block*BlockCodec::samplesPerBlock+1;
                completeSequenceEnvelope=physicalBlockStart>=request.sequenceFrom
                    &&(block<maxBlock||request.upperSequence%BlockCodec::samplesPerBlock==0);
            } else {
                completeSequenceEnvelope=boundaries==0&&firstSequence>=request.sequenceFrom
                    &&lastSequence<=request.upperSequence;
            }
            const bool hasBoundary=plotDirectory?boundaryBlocks.contains({block,domain}):boundaries>0;
            if(plotDirectory&&!hasBoundary&&completeSequenceEnvelope
                &&firstTime>=request.fromNs&&lastTime<=request.toNs&&!widths.isEmpty()) {
                const qint64 lastFineBucket=floorBucket(lastTime,fineWidthNs);
                fullySummarized=true;
                for(qint64 fineBucket=floorBucket(firstTime,fineWidthNs);;fineBucket+=fineWidthNs) {
                    const bool coarseCovered=coarseRolledBuckets.contains(
                        {domain,floorBucket(fineBucket,coarseWidthNs)});
                    const bool fineCovered=fineRolledBuckets.contains({domain,fineBucket});
                    if(!coarseCovered&&!fineCovered) {fullySummarized=false;break;}
                    if(fineBucket==lastFineBucket)break;
                    if(fineBucket>std::numeric_limits<qint64>::max()-fineWidthNs) {
                        fullySummarized=false;break;
                    }
                }
            }
            if(fullySummarized) {haveBlock=nextBlock();continue;}
            payloadQuery.bindValue(0,request.variableKey);payloadQuery.bindValue(1,block);
            payloadQuery.bindValue(2,int(request.valueMode));payloadQuery.bindValue(3,domain);
            const qint64 eventPayloadStart=sqlElapsedNs;
            queryTimer.restart();
            if(!payloadQuery.exec())fail(payloadQuery.lastError().text());
            if(!payloadQuery.next())fail(QStringLiteral("state event block disappeared during read"));
            const QByteArray payload=payloadQuery.value(0).toByteArray();
            checkIterationError(payloadQuery);payloadQuery.finish();addElapsed(&sqlElapsedNs,queryTimer);
            result.stats.eventPayloadSqlNs+=sqlElapsedNs-eventPayloadStart;
            ++result.stats.eventBlocksRead;
            const auto decoded=StateIndexCodec::decode(payload);
            result.stats.eventsRead+=decoded.size();
            for(auto event:decoded) {
                if(!eventWithinRequest(event,request)
                    ||!keyWithinCursor(event.key,request.cursor,request.direction))continue;
                if(request.purpose==StateIndexPurpose::PlotLOD
                    &&event.kind==StateEventKind::Change
                    &&(coarseRolledBuckets.contains({event.key.domainKey,
                            floorBucket(event.key.timeNs,coarseWidthNs)})
                        ||fineRolledBuckets.contains({event.key.domainKey,
                            floorBucket(event.key.timeNs,fineWidthNs)})))continue;
                candidates.append(std::move(event));
            }
            if(request.purpose==StateIndexPurpose::Search
                &&candidates.size()>pageSize) {
                std::stable_sort(candidates.begin(),candidates.end(),[&](const auto& left,const auto& right){
                    return request.direction==PageDirection::Forward
                        ?eventKeyLess(left.key,right.key):eventKeyLess(right.key,left.key);
                });
                const StateEventKey boundary=candidates.at(pageSize).key;
                haveBlock=nextBlock();
                if(!haveBlock||nextBlockBoundAfter(blocks,boundary,request.direction)) {
                    safelyStopped=true;break;
                }
            } else haveBlock=nextBlock();
        }
        checkIterationError(blocks);blocks.finish();
        std::stable_sort(candidates.begin(),candidates.end(),[&](const auto& left,const auto& right){
            return request.direction==PageDirection::Forward
                ?eventKeyLess(left.key,right.key):eventKeyLess(right.key,left.key);
        });
        if(request.purpose==StateIndexPurpose::Search&&candidates.size()>pageSize) {
            result.hasMore=true;candidates.resize(pageSize);
        } else if(safelyStopped)result.hasMore=true;
        const QString recordFile=request.recordFile.isEmpty()
            ?normalizedPath(db.databaseName()):normalizedPath(request.recordFile);
        QHash<qint64,Domain> domainCache;
        for(auto& event:candidates) {
            auto it=domainCache.find(event.key.domainKey);
            if(it==domainCache.end()) {
                const qint64 domainReadStart=sqlElapsedNs;
                it=domainCache.insert(event.key.domainKey,readDomain(db,event.key.domainKey,&sqlElapsedNs));
                result.stats.domainHydrationSqlNs+=sqlElapsedNs-domainReadStart;
            }
            event.domain=it.value();event.session=session;event.recordFile=recordFile;
            result.events.append(std::move(event));
        }
        result.availability=StateIndexAvailability::Complete;
        return finishResult();
    } catch(const std::exception& error) {
        result.events.clear();result.rollups.clear();result.boundaryBuckets.clear();result.gapBoundaries.clear();
        if(QString::fromUtf8(error.what())==QStringLiteral("CANCELLED"))
            result.availability=StateIndexAvailability::Cancelled;
        else result.error=QString::fromUtf8(error.what());
        return finishResult();
    }
}
} // namespace VtmHistory::StateTransitionIndex
