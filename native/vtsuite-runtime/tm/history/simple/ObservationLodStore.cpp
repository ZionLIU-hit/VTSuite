#include "ObservationLodStore.h"

#include "StateTransitionCore.h"
#include "StateIndexCodec.h"
#include "StateTransitionIndex.h"
#include "history/HistorySql.h"

#include <QDataStream>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QLockFile>
#include <QMutex>
#include <QMutexLocker>
#include <QSqlError>
#include <QSqlQuery>
#include <QVariant>
#include <QtEndian>

#include <algorithm>
#include <limits>
#include <map>
#include <optional>
#include <stdexcept>
#include <tuple>

namespace VtmHistory {
namespace {
constexpr int lodSchemaVersion=4;
constexpr qint64 eventTimeLatenessNs=5000000000LL;
constexpr qint64 openWorkCheckpointMs=5000;
constexpr quint32 aggregateMagic=0x3141474c; // LGA1, little endian.

[[noreturn]] void lodFail(const QString& message)
{
    HistorySql::fail(QStringLiteral("Observation LOD: ")+message);
}

[[noreturn]] void lodFail(const QSqlError& error)
{
    HistorySql::fail(QStringLiteral("Observation LOD: ")+error.text());
}

void exec(QSqlDatabase& db,const QString& statement)
{
    auto query=HistorySql::sql(db,statement);
    query.finish();
}

bool tableExists(QSqlDatabase& db,const QString& name)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"));
    query.addBindValue(name);
    if(!query.exec())lodFail(query.lastError());
    const bool found=query.next();
    if(!found&&query.lastError().isValid())lodFail(query.lastError());
    query.finish();return found;
}

QString readMeta(QSqlDatabase& db,const QString& key)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT value FROM lod_metadata WHERE key=?"));
    query.addBindValue(key);
    if(!query.exec())lodFail(query.lastError());
    const QString result=query.next()?query.value(0).toString():QString{};
    if(query.lastError().isValid())lodFail(query.lastError());
    query.finish();return result;
}

void writeMeta(QSqlDatabase& db,const QString& key,const QString& value)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("INSERT INTO lod_metadata(key,value) VALUES(?,?) "
                                 "ON CONFLICT(key) DO UPDATE SET value=excluded.value"));
    query.addBindValue(key);query.addBindValue(value);
    if(!query.exec())lodFail(query.lastError());
}

QString readObservationMeta(QSqlDatabase& db,const QString& key)
{
    QSqlQuery query(db);query.prepare(QStringLiteral("SELECT value FROM observation_metadata WHERE key=?"));
    query.addBindValue(key);if(!query.exec())lodFail(query.lastError());
    const QString value=query.next()?query.value(0).toString():QString{};
    if(query.lastError().isValid())lodFail(query.lastError());query.finish();return value;
}

void writeObservationMeta(QSqlDatabase& db,const QString& key,const QString& value)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value"));
    query.addBindValue(key);query.addBindValue(value);
    if(!query.exec())lodFail(query.lastError());
}

qint64 bucketStart(qint64 timeNs,qint64 widthNs)
{
    qint64 quotient=timeNs/widthNs;
    if(timeNs<0&&timeNs%widthNs) --quotient;
    if(quotient>(std::numeric_limits<qint64>::max)()/widthNs
        ||quotient<(std::numeric_limits<qint64>::min)()/widthNs)
        lodFail(QStringLiteral("timestamp is outside the supported bucket range"));
    return quotient*widthNs;
}

qint64 bucketEnd(qint64 start,qint64 width)
{
    if(start>(std::numeric_limits<qint64>::max)()-width)
        return (std::numeric_limits<qint64>::max)();
    return start+width;
}

qint64 bucketWatermark(qint64 maxTime,qint64 width,bool sourceStopped)
{
    if(maxTime==(std::numeric_limits<qint64>::min)())return maxTime;
    if(sourceStopped)return bucketEnd(bucketStart(maxTime,width),width);
    const qint64 delayed=maxTime<(std::numeric_limits<qint64>::min)()+eventTimeLatenessNs
        ?(std::numeric_limits<qint64>::min)():maxTime-eventTimeLatenessNs;
    return bucketStart(delayed,width);
}

qint64 eventTime(const Observation& observation,LodTimeBasis basis)
{
    if(basis==LodTimeBasis::Production) return observation.productionNs.value_or(
        (std::numeric_limits<qint64>::min)());
    return observation.timeNs;
}

bool rowOrderLess(const Observation& left,const Observation& right,LodTimeBasis basis)
{
    const qint64 leftTime=eventTime(left,basis),rightTime=eventTime(right,basis);
    if(leftTime!=rightTime)return leftTime<rightTime;
    if(left.sequence!=right.sequence)return left.sequence<right.sequence;
    if(left.logical!=right.logical)return left.logical<right.logical;
    return left.ordinal<right.ordinal;
}

void writeValue(QDataStream& stream,const Value& value)
{
    stream<<quint8(value.kind)<<quint64(value.bits)<<value.array;
}

void writeRepresentative(QDataStream& stream,const Observation& observation)
{
    stream<<qint64(observation.variable)<<qint64(observation.timeNs)
        <<qint64(observation.receiveNs)<<qint64(observation.sequence)<<qint32(observation.logical)
        <<qint32(observation.ordinal)<<qint64(observation.domain)
        <<quint8(observation.productionNs.has_value());
    if(observation.productionNs)stream<<qint64(*observation.productionNs);
    writeValue(stream,observation.raw);writeValue(stream,observation.engineering);
    stream<<qint32(observation.quality)<<qint32(observation.applicability);
    if(stream.status()!=QDataStream::Ok)lodFail(QStringLiteral("failed to encode a typed observation"));
}

// Decode the sealed little-endian payload directly. Its scalar prefix is
// fixed width, while arrays retain QDataStream Qt_6_0's length and null flag.
bool readLodValue(const char*& p,const char* end,Value& value)
{
    if (end-p<13) return false;
    const quint8 kind=quint8(*p);
    if (kind>quint8(ValueKind::Array)) return false;
    value.kind=ValueKind(kind);
    value.bits=qFromLittleEndian<quint64>(p+1);
    const auto length=qFromLittleEndian<quint32>(p+9);
    p+=13;
    if (length==std::numeric_limits<quint32>::max()) return true;
    if (quint64(end-p)<length) return false;
    value.array=QByteArray(p,length);
    p+=length;
    return true;
}

bool readRepresentative(const char*& p,const char* end,Observation& row)
{
    if (end-p<49) return false;
    row.variable=qFromLittleEndian<qint64>(p);
    row.timeNs=qFromLittleEndian<qint64>(p+8);
    row.receiveNs=qFromLittleEndian<qint64>(p+16);
    row.sequence=qFromLittleEndian<qint64>(p+24);
    row.logical=qFromLittleEndian<qint32>(p+32);
    row.ordinal=qFromLittleEndian<qint32>(p+36);
    row.domain=qFromLittleEndian<qint64>(p+40);
    const quint8 hasProduction=quint8(p[48]);
    p+=49;
    if (hasProduction) {
        if (hasProduction!=1 || end-p<8) return false;
        row.productionNs=qFromLittleEndian<qint64>(p);
        p+=8;
    }
    if (!readLodValue(p,end,row.raw) || !readLodValue(p,end,row.engineering) || end-p<8) return false;
    row.quality=DataQuality(qFromLittleEndian<qint32>(p));
    row.applicability=TelemetryApplicability(qFromLittleEndian<qint32>(p+4));
    p+=8;
    return true;
}

struct BucketKey {
    qint64 variable=0,domain=0,width=0,bucket=0;
    LodTimeBasis basis=LodTimeBasis::Receive;
    bool operator==(const BucketKey&)const=default;
};
size_t qHash(const BucketKey& key,size_t seed=0)
{
    return qHashMulti(seed,key.variable,key.domain,key.width,key.bucket,int(key.basis));
}

// The row reducer sees each stream in timestamp/identity order and keeps
// the earliest observation on equal extrema. Bucket folding must agree even
// when packet order differs or equal extrema come from different child bins.
bool preferredExtreme(const Observation& candidate,const Observation& current,
                      LodTimeBasis basis,Value Observation::*member,bool maximum)
{
    const int cmp=StateTransitionCore::compareValues(candidate.*member,current.*member);
    return cmp==0 ? rowOrderLess(candidate,current,basis) : (maximum ? cmp>0 : cmp<0);
}

struct Aggregate {
    qint64 count=0,minSequence=0,maxSequence=0;
    bool rawSafe=true,engineeringSafe=true,hasRaw=false,hasEngineering=false;
    Observation first,last,minRaw,maxRaw,minEngineering,maxEngineering;

    void add(const Observation& row,LodTimeBasis basis)
    {
        if(count==0) {
            first=last=row;minSequence=maxSequence=row.sequence;count=1;
        } else {
            if (row.applicability != first.applicability) rawSafe=engineeringSafe=false;
            if(rowOrderLess(row,first,basis))first=row;
            if(rowOrderLess(last,row,basis))last=row;
            minSequence=qMin(minSequence,row.sequence);maxSequence=qMax(maxSequence,row.sequence);
            ++count;
        }
        const bool applicable=row.quality==DataQuality::Valid
            &&row.applicability!=TelemetryApplicability::NotApplicable;
        const bool rawComparable=applicable&&StateTransitionCore::isComparableValue(row.raw);
        const bool engineeringComparable=applicable&&StateTransitionCore::isComparableValue(row.engineering);
        if(!rawComparable)rawSafe=false;
        else if(!hasRaw){minRaw=maxRaw=row;hasRaw=true;}
        else {
            if(preferredExtreme(row,minRaw,basis,&Observation::raw,false))minRaw=row;
            if(preferredExtreme(row,maxRaw,basis,&Observation::raw,true))maxRaw=row;
        }
        if(!engineeringComparable)engineeringSafe=false;
        else if(!hasEngineering){minEngineering=maxEngineering=row;hasEngineering=true;}
        else {
            if(preferredExtreme(row,minEngineering,basis,&Observation::engineering,false))minEngineering=row;
            if(preferredExtreme(row,maxEngineering,basis,&Observation::engineering,true))maxEngineering=row;
        }
    }

    void merge(const Aggregate& other,LodTimeBasis basis)
    {
        if(other.count<=0)return;
        if(count<=0){*this=other;return;}
        if (other.first.applicability != first.applicability) rawSafe=engineeringSafe=false;
        if(rowOrderLess(other.first,first,basis))first=other.first;
        if(rowOrderLess(last,other.last,basis))last=other.last;
        minSequence=qMin(minSequence,other.minSequence);maxSequence=qMax(maxSequence,other.maxSequence);
        count+=other.count;rawSafe=rawSafe&&other.rawSafe;engineeringSafe=engineeringSafe&&other.engineeringSafe;
        if(other.hasRaw) {
            if(!hasRaw){minRaw=other.minRaw;maxRaw=other.maxRaw;hasRaw=true;}
            else {
                if(preferredExtreme(other.minRaw,minRaw,basis,&Observation::raw,false))minRaw=other.minRaw;
                if(preferredExtreme(other.maxRaw,maxRaw,basis,&Observation::raw,true))maxRaw=other.maxRaw;
            }
        }
        if(other.hasEngineering) {
            if(!hasEngineering){minEngineering=other.minEngineering;maxEngineering=other.maxEngineering;hasEngineering=true;}
            else {
                if(preferredExtreme(other.minEngineering,minEngineering,basis,&Observation::engineering,false))minEngineering=other.minEngineering;
                if(preferredExtreme(other.maxEngineering,maxEngineering,basis,&Observation::engineering,true))maxEngineering=other.maxEngineering;
            }
        }
    }
};

QByteArray encodeAggregate(const Aggregate& aggregate)
{
    // Most monotonic buckets use the very same observations for first/min
    // and last/max in both value modes. Encode each representative once.
    const Observation* roles[]{&aggregate.first, &aggregate.last, &aggregate.minRaw,
        &aggregate.maxRaw, &aggregate.minEngineering, &aggregate.maxEngineering};
    std::array<const Observation*,6> unique{};
    quint8 roleIndex[6]{};
    quint8 uniqueCount=0;
    for (int i=0; i<6; ++i) {
        const auto& row=*roles[i];
        quint8 j=0;
        while (j<uniqueCount) {
            const auto& other=*unique[j];
            if (row.variable==other.variable && row.domain==other.domain && row.sequence==other.sequence &&
                row.logical==other.logical && row.ordinal==other.ordinal) break;
            ++j;
        }
        if (j==uniqueCount) unique[uniqueCount++]=&row;
        roleIndex[i]=j;
    }
    QByteArray bytes;
    bytes.reserve(48+uniqueCount*112);
    QDataStream stream(&bytes,QIODevice::WriteOnly);
    stream.setVersion(QDataStream::Qt_6_0);
    stream.setByteOrder(QDataStream::LittleEndian);
    stream<<aggregateMagic<<aggregate.count<<aggregate.minSequence<<aggregate.maxSequence
        <<quint8(aggregate.rawSafe)<<quint8(aggregate.engineeringSafe)
        <<quint8(aggregate.hasRaw)<<quint8(aggregate.hasEngineering)<<uniqueCount;
    for (auto index : roleIndex) stream<<index;
    for (quint8 i=0; i<uniqueCount; ++i) writeRepresentative(stream,*unique[i]);
    return bytes;
}

bool decodeAggregate(const QByteArray& bytes, Aggregate* aggregate)
{
    const char* p=bytes.constData();
    const char* end=p+bytes.size();
    if (end-p<39 || qFromLittleEndian<quint32>(p)!=aggregateMagic) return false;
    Aggregate result;
    result.count=qFromLittleEndian<qint64>(p+4);
    result.minSequence=qFromLittleEndian<qint64>(p+12);
    result.maxSequence=qFromLittleEndian<qint64>(p+20);
    const quint8 count=quint8(p[32]);
    if (count==0 || count>6 || result.count<1 || result.minSequence<1 ||
        result.maxSequence<result.minSequence) return false;
    for (int flag=28;flag<32;++flag) if (quint8(p[flag])>1) return false;
    result.rawSafe=p[28];
    result.engineeringSafe=p[29];
    result.hasRaw=p[30];
    result.hasEngineering=p[31];
    const auto* indices=reinterpret_cast<const quint8*>(p+33);
    for (int i=0;i<6;++i) if (indices[i]>=count) return false;
    p+=39;
    std::array<Observation,6> unique;
    for (quint8 i=0; i<count; ++i)
        if (!readRepresentative(p,end,unique[i])) return false;
    if (p!=end) return false;
    Observation* targets[]{&result.first,&result.last,&result.minRaw,&result.maxRaw,
                           &result.minEngineering,&result.maxEngineering};
    for (int i=0;i<6;++i) *targets[i]=unique[indices[i]];
    *aggregate=std::move(result);
    return true;
}



struct StreamKey {qint64 variable=0,domain=0;bool operator==(const StreamKey&)const=default;};
size_t qHash(const StreamKey& key,size_t seed=0){return qHashMulti(seed,key.variable,key.domain);}

struct LastStreamSample {qint64 sequence=0,timeNs=0;int logical=0;QString channel;std::optional<qint64> productionNs;};

struct StateCountKey {
    qint64 variable=0,domain=0,timeBucket=0,sequenceBlock=0;
    bool operator==(const StateCountKey&)const=default;
};
size_t qHash(const StateCountKey& key,size_t seed=0)
{return qHashMulti(seed,key.variable,key.domain,key.timeBucket,key.sequenceBlock);}

struct StateCountAggregate {
    qint64 count=0,minTimeNs=(std::numeric_limits<qint64>::max)();
    qint64 maxTimeNs=(std::numeric_limits<qint64>::min)();
    qint64 minSequence=0,maxSequence=0;
    bool unsafeState=false;
    void add(const Observation& row) {
        ++count;minTimeNs=qMin(minTimeNs,row.timeNs);maxTimeNs=qMax(maxTimeNs,row.timeNs);
        if(!minSequence||row.sequence<minSequence)minSequence=row.sequence;
        maxSequence=qMax(maxSequence,row.sequence);
        unsafeState|=row.quality!=DataQuality::Valid
            ||row.applicability!=TelemetryApplicability::Applicable;
    }
    void merge(const StateCountAggregate& other) {
        if(other.count<=0)return;
        count+=other.count;minTimeNs=qMin(minTimeNs,other.minTimeNs);maxTimeNs=qMax(maxTimeNs,other.maxTimeNs);
        if(!minSequence||other.minSequence<minSequence)minSequence=other.minSequence;
        maxSequence=qMax(maxSequence,other.maxSequence);
        unsafeState|=other.unsafeState;
    }
};

bool rejectionBetween(const LastStreamSample& previous,const Observation& current,
    const ObservationRejection& rejection,const QString& channel)
{
    if(rejection.frame.channel!=channel)return false;
    const auto before=[](qint64 seq,int logical,qint64 otherSeq,int otherLogical) {
        return seq!=otherSeq?seq<otherSeq:logical<otherLogical;
    };
    if(rejection.frame.logicalFrame<=0) {
        return previous.sequence<rejection.sequence&&rejection.sequence<current.sequence;
    }
    // Rejection logicalFrame is one-based, like stored Observation.logical.
    return before(previous.sequence,previous.logical,rejection.sequence,rejection.frame.logicalFrame)
        &&!before(current.sequence,current.logical,rejection.sequence,rejection.frame.logicalFrame);
}

} // namespace

QString observationLodSidecarPath(const QString& observationStorePath)
{
    return HistoryCacheCoordinator::canonicalFile(observationStorePath)+QStringLiteral(".lod-v1.sqlite");
}

struct ObservationLodBuilder::Impl {
    QString sourcePath,sidecarPath,session,fingerprint;
    std::unique_ptr<ObservationStore> source;
    // Close SQLite before releasing the sidecar's writer lease.
    std::unique_ptr<QLockFile> writerLock;
    std::unique_ptr<HistorySql::Connection> connection;
    QHash<BucketKey,Aggregate> work;
    QSet<BucketKey> uncheckpointedWorkKeys;
    QSet<BucketKey> savedFineWork;
    QHash<StreamKey,LastStreamSample> lastByStream;
    QHash<StreamKey,LastStreamSample> unpersistedStreamFrontiers;
    QHash<StateCountKey,StateCountAggregate> stateCountWork;
    QVector<Variable> variables;
    QSet<qint64> stateVariables;
    QVector<qint64> stateVariableKeys;
    QHash<qint64,Domain> domains;
    qint64 durableSequence=0,scanSequence=0,scanCursorSequence=0;
    qint64 receiveDurableSequence=0,productionDurableSequence=0;
    qint64 stateScanSequence=0,stateCountScanSequence=0;
    qint64 stateCountSequence=0;
    ObservationSequenceCursor scanCursor;
    ObservationSequenceCursor stateScanCursor,stateCountScanCursor;
    bool stateIndexEnabled=false,stateCountEnabled=false;
    QString stateIndexError;
    qint64 maxReceive=(std::numeric_limits<qint64>::min)();
    qint64 maxProduction=(std::numeric_limits<qint64>::min)();
    qint64 minReceive=(std::numeric_limits<qint64>::max)();
    qint64 minProduction=(std::numeric_limits<qint64>::max)();
    QElapsedTimer openWorkCheckpointTimer;

    Impl(QString observationPath,QString sessionId,QString decodeFingerprint)
        :sourcePath(QFileInfo(observationPath).absoluteFilePath()),
         sidecarPath(observationLodSidecarPath(sourcePath)),session(std::move(sessionId)),
         fingerprint(std::move(decodeFingerprint))
    {
        if(session.isEmpty()||fingerprint.isEmpty())lodFail(QStringLiteral("session and fingerprint are required"));
        source=openExistingRowSQLite(sourcePath,session,fingerprint);
        if(!source)lodFail(QStringLiteral("source is not a matching row observation store"));
        if(!source->supportsSequenceRead())lodFail(QStringLiteral("source does not support bounded row-sequence reads"));
        variables=source->variables();
        for(const auto& variable:variables)if(variable.state) {
            stateVariables.insert(variable.key);stateVariableKeys.append(variable.key);
        }
        for(const auto& domain:source->domains())domains.insert(domain.key,domain);
        if(!QDir().mkpath(QFileInfo(sidecarPath).absolutePath()))lodFail(QStringLiteral("cannot create LOD directory"));
        writerLock=std::make_unique<QLockFile>(HistorySql::recordingFileLockPath(sidecarPath));
        writerLock->setStaleLockTime(0);
        if(!writerLock->tryLock(0))lodFail(QStringLiteral("another LOD writer already owns this sidecar"));
        connection=std::make_unique<HistorySql::Connection>(sidecarPath,false);
        auto& db=connection->db;
        exec(db,QStringLiteral("PRAGMA journal_mode=WAL"));
        exec(db,QStringLiteral("PRAGMA synchronous=NORMAL"));
        exec(db,QStringLiteral("PRAGMA wal_autocheckpoint=1000"));
        initializeSchema(db);
        initializeStateSidecar(db);
        initializeWork(db);
        initializeStateCountWork(db);
        openWorkCheckpointTimer.start();
    }

    void initializeSchema(QSqlDatabase& db)
    {
        if(!tableExists(db,QStringLiteral("lod_metadata"))) {
            HistorySql::sql(db,QStringLiteral("BEGIN IMMEDIATE"));
            try {
                exec(db,QStringLiteral("CREATE TABLE lod_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE lod_generation(width_ns INTEGER NOT NULL,time_basis INTEGER NOT NULL,upper_sequence INTEGER NOT NULL,sealed_from_ns INTEGER NOT NULL,sealed_through_ns INTEGER NOT NULL,PRIMARY KEY(width_ns,time_basis,upper_sequence)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE lod_bucket(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,width_ns INTEGER NOT NULL,time_basis INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,source_fence INTEGER NOT NULL,count INTEGER NOT NULL,min_sequence INTEGER NOT NULL,max_sequence INTEGER NOT NULL,raw_safe INTEGER NOT NULL,engineering_safe INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(variable_key,domain_key,width_ns,time_basis,bucket_ns)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX lod_bucket_time ON lod_bucket(variable_key,width_ns,time_basis,bucket_ns,domain_key)"));
                exec(db,QStringLiteral("CREATE TABLE lod_work_bucket(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,width_ns INTEGER NOT NULL,time_basis INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,aggregate BLOB NOT NULL,PRIMARY KEY(variable_key,domain_key,width_ns,time_basis,bucket_ns)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX lod_work_sequence ON lod_work_bucket(width_ns,time_basis,bucket_ns)"));
                exec(db,QStringLiteral("CREATE TABLE lod_dirty_bucket(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,width_ns INTEGER NOT NULL,time_basis INTEGER NOT NULL,bucket_ns INTEGER NOT NULL,first_sequence INTEGER NOT NULL,PRIMARY KEY(variable_key,domain_key,width_ns,time_basis,bucket_ns)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX lod_dirty_sequence ON lod_dirty_bucket(width_ns,time_basis,bucket_ns,first_sequence)"));
                exec(db,QStringLiteral("CREATE INDEX lod_dirty_time ON lod_dirty_bucket(variable_key,width_ns,time_basis,bucket_ns,domain_key)"));
                exec(db,QStringLiteral("CREATE TABLE lod_rejection(sequence INTEGER NOT NULL,logical_frame INTEGER NOT NULL,channel TEXT NOT NULL,byte_offset INTEGER NOT NULL,byte_length INTEGER NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(sequence,logical_frame)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX lod_rejection_channel_sequence ON lod_rejection(channel,sequence,logical_frame)"));
                exec(db,QStringLiteral("CREATE TABLE lod_rejection_gap(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,time_basis INTEGER NOT NULL,from_ns INTEGER NOT NULL,to_ns INTEGER NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(variable_key,domain_key,time_basis,sequence,from_ns,to_ns)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX lod_rejection_gap_time ON lod_rejection_gap(variable_key,time_basis,from_ns,to_ns,sequence)"));
                exec(db,QStringLiteral("CREATE TABLE lod_stream_frontier(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,sequence INTEGER NOT NULL,logical_frame INTEGER NOT NULL,time_ns INTEGER NOT NULL,production_ns INTEGER,channel TEXT NOT NULL,PRIMARY KEY(variable_key,domain_key)) WITHOUT ROWID"));
                writeMeta(db,QStringLiteral("schema_version"),QString::number(lodSchemaVersion));
                writeMeta(db,QStringLiteral("session"),session);
                writeMeta(db,QStringLiteral("fingerprint"),fingerprint);
                writeMeta(db,QStringLiteral("scan_sequence"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_cursor_sequence"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_sequence_receive"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_sequence_production"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_logical"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_variable"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_ordinal"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_valid"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_max_receive"),QString::number((std::numeric_limits<qint64>::min)()));
                writeMeta(db,QStringLiteral("scan_max_production"),QString::number((std::numeric_limits<qint64>::min)()));
                writeMeta(db,QStringLiteral("scan_min_receive"),QString::number((std::numeric_limits<qint64>::max)()));
                writeMeta(db,QStringLiteral("scan_min_production"),QString::number((std::numeric_limits<qint64>::max)()));
                if(!db.commit())lodFail(db.lastError());
            } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        } else {
            const QString version=readMeta(db,QStringLiteral("schema_version"));
            if((version!=QString::number(lodSchemaVersion)&&version!=QStringLiteral("3"))
                ||readMeta(db,QStringLiteral("session"))!=session
                ||readMeta(db,QStringLiteral("fingerprint"))!=fingerprint)
                lodFail(QStringLiteral("sidecar schema/session/fingerprint does not match the source"));
        }
        const QString sequence=readMeta(db,QStringLiteral("scan_sequence"));
        bool ok=false;durableSequence=sequence.toLongLong(&ok);if(!ok)lodFail(QStringLiteral("invalid scan cursor"));
        const QString cursorText=readMeta(db,QStringLiteral("scan_cursor_sequence"));
        scanCursorSequence=cursorText.isEmpty()?durableSequence:cursorText.toLongLong(&ok);
        if(!ok)lodFail(QStringLiteral("invalid durable LOD scan cursor"));
        scanSequence=scanCursorSequence;scanCursor.sequence=scanSequence;scanCursor.logical=readMeta(db,QStringLiteral("scan_logical")).toInt();
        scanCursor.variable=readMeta(db,QStringLiteral("scan_variable")).toLongLong();
        scanCursor.ordinal=readMeta(db,QStringLiteral("scan_ordinal")).toInt();
        scanCursor.valid=readMeta(db,QStringLiteral("scan_valid"))==QStringLiteral("1");
        maxReceive=readMeta(db,QStringLiteral("scan_max_receive")).toLongLong();
        maxProduction=readMeta(db,QStringLiteral("scan_max_production")).toLongLong();
        minReceive=readMeta(db,QStringLiteral("scan_min_receive")).toLongLong();
        minProduction=readMeta(db,QStringLiteral("scan_min_production")).toLongLong();
        receiveDurableSequence=readMeta(db,QStringLiteral("scan_sequence_receive")).toLongLong();
        productionDurableSequence=readMeta(db,QStringLiteral("scan_sequence_production")).toLongLong();
        if(!receiveDurableSequence&&!productionDurableSequence&&durableSequence>0)
            receiveDurableSequence=productionDurableSequence=durableSequence;
    }

    void initializeStateSidecar(QSqlDatabase& db)
    {
        if(!tableExists(db,QStringLiteral("observation_metadata"))) {
            if(!db.transaction())lodFail(db.lastError());
            try {
                exec(db,QStringLiteral("CREATE TABLE observation_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE variable_dictionary(variable_key INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,unit TEXT NOT NULL,type INTEGER NOT NULL,bit_width INTEGER NOT NULL,state INTEGER NOT NULL,enums_json TEXT NOT NULL)"));
                exec(db,QStringLiteral("CREATE TABLE domain_dictionary(domain_key INTEGER PRIMARY KEY,source TEXT NOT NULL,channel TEXT NOT NULL,clock TEXT NOT NULL,segment INTEGER NOT NULL,UNIQUE(source,channel,clock,segment))"));
                exec(db,QStringLiteral("CREATE TABLE observation_block(variable_key INTEGER NOT NULL,block_index INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(variable_key,block_index)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE variable_coverage(variable_key INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,PRIMARY KEY(variable_key,first_sequence,last_sequence)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE global_coverage(first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,PRIMARY KEY(first_sequence,last_sequence)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE TABLE IF NOT EXISTS state_observation_count(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,time_bucket_ns INTEGER NOT NULL,sequence_block INTEGER NOT NULL,source_fence INTEGER NOT NULL,count INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_sequence INTEGER NOT NULL,max_sequence INTEGER NOT NULL,unsafe_state INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(variable_key,domain_key,time_bucket_ns,sequence_block)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX IF NOT EXISTS state_observation_count_lookup ON state_observation_count(variable_key,time_bucket_ns,source_fence,domain_key)"));
                exec(db,QStringLiteral("CREATE TABLE IF NOT EXISTS state_observation_count_work(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,time_bucket_ns INTEGER NOT NULL,sequence_block INTEGER NOT NULL,count INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_sequence INTEGER NOT NULL,max_sequence INTEGER NOT NULL,unsafe_state INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(variable_key,domain_key,time_bucket_ns,sequence_block)) WITHOUT ROWID"));
                exec(db,QStringLiteral("CREATE INDEX IF NOT EXISTS state_observation_count_work_sequence ON state_observation_count_work(sequence_block,variable_key,time_bucket_ns)"));
                writeObservationMeta(db,QStringLiteral("session"),session);
                writeObservationMeta(db,QStringLiteral("state_index_session"),session);
                QSqlQuery insertVariable(db);
                insertVariable.prepare(QStringLiteral("INSERT INTO variable_dictionary(variable_key,id,name,unit,type,bit_width,state,enums_json) VALUES(?,?,?,?,?,?,?,?)"));
                for(const auto& variable:variables) {
                    insertVariable.bindValue(0,variable.key);insertVariable.bindValue(1,variable.id);
                    insertVariable.bindValue(2,variable.name);insertVariable.bindValue(3,variable.unit);
                    insertVariable.bindValue(4,int(variable.type));insertVariable.bindValue(5,variable.bitWidth);
                    insertVariable.bindValue(6,variable.state?1:0);insertVariable.bindValue(7,QStringLiteral("[]"));
                    if(!insertVariable.exec())lodFail(insertVariable.lastError());insertVariable.finish();
                }
                QSqlQuery insertDomain(db);
                insertDomain.prepare(QStringLiteral("INSERT INTO domain_dictionary(domain_key,source,channel,clock,segment) VALUES(?,?,?,?,?)"));
                for(const auto& domain:domains) {
                    insertDomain.bindValue(0,domain.key);insertDomain.bindValue(1,domain.source);
                    insertDomain.bindValue(2,domain.channel);insertDomain.bindValue(3,domain.clock);
                    insertDomain.bindValue(4,qulonglong(domain.segment));
                    if(!insertDomain.exec())lodFail(insertDomain.lastError());insertDomain.finish();
                }
                writeMeta(db,QStringLiteral("state_scan_sequence"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("state_count_scan_sequence"),QStringLiteral("0"));
                writeMeta(db,QStringLiteral("state_index_error"),QStringLiteral(""));
                if(!db.commit())lodFail(db.lastError());
            } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        } else if(readObservationMeta(db,QStringLiteral("state_index_session"))!=session) {
            lodFail(QStringLiteral("state index session does not match the source"));
        }

        exec(db,QStringLiteral("CREATE TABLE IF NOT EXISTS state_observation_count(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,time_bucket_ns INTEGER NOT NULL,sequence_block INTEGER NOT NULL,source_fence INTEGER NOT NULL,count INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_sequence INTEGER NOT NULL,max_sequence INTEGER NOT NULL,unsafe_state INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(variable_key,domain_key,time_bucket_ns,sequence_block)) WITHOUT ROWID"));
        exec(db,QStringLiteral("CREATE INDEX IF NOT EXISTS state_observation_count_lookup ON state_observation_count(variable_key,time_bucket_ns,source_fence,domain_key)"));
        exec(db,QStringLiteral("CREATE TABLE IF NOT EXISTS state_observation_count_work(variable_key INTEGER NOT NULL,domain_key INTEGER NOT NULL,time_bucket_ns INTEGER NOT NULL,sequence_block INTEGER NOT NULL,count INTEGER NOT NULL,min_time_ns INTEGER NOT NULL,max_time_ns INTEGER NOT NULL,min_sequence INTEGER NOT NULL,max_sequence INTEGER NOT NULL,unsafe_state INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(variable_key,domain_key,time_bucket_ns,sequence_block)) WITHOUT ROWID"));
        exec(db,QStringLiteral("CREATE INDEX IF NOT EXISTS state_observation_count_work_sequence ON state_observation_count_work(sequence_block,variable_key,time_bucket_ns)"));
        const auto columnExists=[&](const QString& table,const QString& column) {
            QSqlQuery columns(db);if(!columns.exec(QStringLiteral("PRAGMA table_info(%1)").arg(table)))lodFail(columns.lastError());
            bool found=false;while(columns.next())if(columns.value(1).toString()==column){found=true;break;}
            columns.finish();return found;
        };
        if(!columnExists(QStringLiteral("state_observation_count"),QStringLiteral("unsafe_state")))
            exec(db,QStringLiteral("ALTER TABLE state_observation_count ADD COLUMN unsafe_state INTEGER NOT NULL DEFAULT 1"));
        if(!columnExists(QStringLiteral("state_observation_count_work"),QStringLiteral("unsafe_state")))
            exec(db,QStringLiteral("ALTER TABLE state_observation_count_work ADD COLUMN unsafe_state INTEGER NOT NULL DEFAULT 1"));

        const auto diagnostic=StateTransitionIndex::Writer::enableForNewRecording(
            db,true,variables,&stateIndexError);
        const QString currentVersion=readMeta(db,QStringLiteral("schema_version"));
        if(currentVersion!=QString::number(lodSchemaVersion)) {
            if(!db.transaction())lodFail(db.lastError());
            try {
                writeMeta(db,QStringLiteral("schema_version"),QString::number(lodSchemaVersion));
                if(!db.commit())lodFail(db.lastError());
            } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        }
        if(readMeta(db,QStringLiteral("state_count_sequence")).isEmpty())
            writeMeta(db,QStringLiteral("state_count_sequence"),QStringLiteral("0"));
        stateCountSequence=readMeta(db,QStringLiteral("state_count_sequence")).toLongLong();
        if(readMeta(db,QStringLiteral("state_count_scan_sequence")).isEmpty())
            writeMeta(db,QStringLiteral("state_count_scan_sequence"),QStringLiteral("0"));
        stateCountScanSequence=readMeta(db,QStringLiteral("state_count_scan_sequence")).toLongLong();
        if(!stateCountScanSequence&&stateCountSequence>0) {
            stateCountScanSequence=stateCountSequence;
            writeMeta(db,QStringLiteral("state_count_scan_sequence"),QString::number(stateCountScanSequence));
        }
        stateCountScanCursor.sequence=stateCountScanSequence;
        stateCountScanCursor.valid=stateCountScanSequence>0;
        const QString stateCursor=readMeta(db,QStringLiteral("state_scan_sequence"));
        bool ok=false;stateScanSequence=stateCursor.toLongLong(&ok);
        if(!ok)lodFail(QStringLiteral("invalid state LOD source cursor"));
        stateScanCursor.sequence=stateScanSequence;stateScanCursor.valid=stateScanSequence>0;
        stateIndexEnabled=diagnostic&&!stateVariableKeys.isEmpty();
        stateCountEnabled=!stateVariableKeys.isEmpty()&&tableExists(db,QStringLiteral("state_observation_count"))
            &&tableExists(db,QStringLiteral("state_observation_count_work"));
        if(!stateIndexEnabled&&!stateIndexError.isEmpty())writeObservationMeta(db,QStringLiteral("state_index_error"),stateIndexError);
    }

    void initializeWork(QSqlDatabase& db)
    {
        QSqlQuery query(db);query.setForwardOnly(true);
        if(!query.exec(QStringLiteral("SELECT variable_key,domain_key,width_ns,time_basis,bucket_ns,aggregate FROM lod_work_bucket")))
            lodFail(query.lastError());
        while(query.next()) {
            BucketKey key{query.value(0).toLongLong(),query.value(1).toLongLong(),
                query.value(2).toLongLong(),query.value(4).toLongLong(),LodTimeBasis(query.value(3).toInt())};
            Aggregate aggregate;
            if(!decodeAggregate(query.value(5).toByteArray(),&aggregate))lodFail(QStringLiteral("invalid resumable work aggregate"));
            work.insert(key,std::move(aggregate));
            if(key.width==observationLodWidthsNs.front()) savedFineWork.insert(key);
        }
        if(query.lastError().isValid())lodFail(query.lastError());query.finish();
        QSqlQuery streams(db);streams.setForwardOnly(true);
        if(!streams.exec(QStringLiteral("SELECT variable_key,domain_key,sequence,logical_frame,time_ns,production_ns,channel FROM lod_stream_frontier")))
            lodFail(streams.lastError());
        while(streams.next()) {
            const StreamKey key{streams.value(0).toLongLong(),streams.value(1).toLongLong()};
            LastStreamSample previous{streams.value(2).toLongLong(),streams.value(4).toLongLong(),
                streams.value(3).toInt(),streams.value(6).toString(),{}};
            if(!streams.value(5).isNull())previous.productionNs=streams.value(5).toLongLong();
            lastByStream.insert(key,std::move(previous));
        }
        if(streams.lastError().isValid())lodFail(streams.lastError());streams.finish();
    }

    void initializeStateCountWork(QSqlDatabase& db)
    {
        if(!tableExists(db,QStringLiteral("state_observation_count_work")))return;
        QSqlQuery query(db);query.setForwardOnly(true);
        if(!query.exec(QStringLiteral("SELECT variable_key,domain_key,time_bucket_ns,sequence_block,count,min_time_ns,max_time_ns,min_sequence,max_sequence,unsafe_state FROM state_observation_count_work")))
            lodFail(query.lastError());
        while(query.next()) {
            StateCountKey key{query.value(0).toLongLong(),query.value(1).toLongLong(),
                query.value(2).toLongLong(),query.value(3).toLongLong()};
            StateCountAggregate aggregate;aggregate.count=query.value(4).toLongLong();
            aggregate.minTimeNs=query.value(5).toLongLong();aggregate.maxTimeNs=query.value(6).toLongLong();
            aggregate.minSequence=query.value(7).toLongLong();aggregate.maxSequence=query.value(8).toLongLong();
            aggregate.unsafeState=query.value(9).toBool();
            stateCountWork.insert(key,aggregate);
        }
        if(query.lastError().isValid())lodFail(query.lastError());query.finish();
    }

    void writeDomainDictionary(QSqlDatabase& db,const QVector<Domain>& updates)
    {
        if(updates.isEmpty())return;
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT OR IGNORE INTO domain_dictionary(domain_key,source,channel,clock,segment) VALUES(?,?,?,?,?)"));
        for(const auto& domain:updates) {
            insert.bindValue(0,domain.key);insert.bindValue(1,domain.source);
            insert.bindValue(2,domain.channel);insert.bindValue(3,domain.clock);
            insert.bindValue(4,qulonglong(domain.segment));
            if(!insert.exec())lodFail(insert.lastError());insert.finish();
        }
    }

    void copyStateCoverage(QSqlDatabase& db,qint64 upper)
    {
        QSqlQuery globalInsert(db);
        globalInsert.prepare(QStringLiteral("INSERT OR IGNORE INTO global_coverage(first_sequence,last_sequence) VALUES(?,?)"));
        for(const auto& range:source->globalCoverage(upper)) {
            globalInsert.bindValue(0,range.first);globalInsert.bindValue(1,range.last);
            if(!globalInsert.exec())lodFail(globalInsert.lastError());globalInsert.finish();
        }
        QSqlQuery variableInsert(db);
        variableInsert.prepare(QStringLiteral("INSERT OR IGNORE INTO variable_coverage(variable_key,first_sequence,last_sequence) VALUES(?,?,?)"));
        for(const qint64 variable:stateVariableKeys)for(const auto& range:source->coverage(variable,upper)) {
            variableInsert.bindValue(0,variable);variableInsert.bindValue(1,range.first);variableInsert.bindValue(2,range.last);
            if(!variableInsert.exec())lodFail(variableInsert.lastError());variableInsert.finish();
        }
    }

    qint64 writeStateCounts(QSqlDatabase& db,const ObservationSequenceBatch& batch,qint64 stateFence)
    {
        QHash<StateCountKey,StateCountAggregate> delta; qint64 stateRows=0;
        for(const auto& row:batch.rows)if(stateVariables.contains(row.variable)) {
            ++stateRows;
            const StateCountKey key{row.variable,row.domain,bucketStart(row.timeNs,stateObservationCountTimeBucketNs),
                (row.sequence-1)/stateObservationCountSequenceSpan};
            delta[key].add(row);
        }
        QSet<StateCountKey> changed;
        for(auto it=delta.cbegin();it!=delta.cend();++it) {
            stateCountWork[it.key()].merge(it.value());changed.insert(it.key());
        }
        QSqlQuery workUpsert(db);
        workUpsert.prepare(QStringLiteral("INSERT INTO state_observation_count_work(variable_key,domain_key,time_bucket_ns,sequence_block,count,min_time_ns,max_time_ns,min_sequence,max_sequence,unsafe_state) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,domain_key,time_bucket_ns,sequence_block) DO UPDATE SET count=excluded.count,min_time_ns=excluded.min_time_ns,max_time_ns=excluded.max_time_ns,min_sequence=excluded.min_sequence,max_sequence=excluded.max_sequence,unsafe_state=MAX(state_observation_count_work.unsafe_state,excluded.unsafe_state)"));
        for(const auto& key:changed) {
            const auto& value=stateCountWork.value(key);
            workUpsert.bindValue(0,key.variable);workUpsert.bindValue(1,key.domain);
            workUpsert.bindValue(2,key.timeBucket);workUpsert.bindValue(3,key.sequenceBlock);
            workUpsert.bindValue(4,value.count);workUpsert.bindValue(5,value.minTimeNs);
            workUpsert.bindValue(6,value.maxTimeNs);workUpsert.bindValue(7,value.minSequence);
            workUpsert.bindValue(8,value.maxSequence);workUpsert.bindValue(9,value.unsafeState?1:0);
            if(!workUpsert.exec())lodFail(workUpsert.lastError());workUpsert.finish();
        }
        QVector<StateCountKey> completed;
        for(auto it=stateCountWork.cbegin();it!=stateCountWork.cend();++it) {
            const qint64 blockEnd=(it.key().sequenceBlock+1)*stateObservationCountSequenceSpan;
            if(blockEnd<=stateFence)completed.append(it.key());
        }
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT OR IGNORE INTO state_observation_count(variable_key,domain_key,time_bucket_ns,sequence_block,source_fence,count,min_time_ns,max_time_ns,min_sequence,max_sequence,unsafe_state) VALUES(?,?,?,?,?,?,?,?,?,?,?)"));
        QSqlQuery remove(db);
        remove.prepare(QStringLiteral("DELETE FROM state_observation_count_work WHERE variable_key=? AND domain_key=? AND time_bucket_ns=? AND sequence_block=?"));
        for(const auto& key:completed) {
            const auto& value=stateCountWork.value(key);
            const qint64 blockEnd=(key.sequenceBlock+1)*stateObservationCountSequenceSpan;
            insert.bindValue(0,key.variable);insert.bindValue(1,key.domain);insert.bindValue(2,key.timeBucket);
            insert.bindValue(3,key.sequenceBlock);insert.bindValue(4,blockEnd);insert.bindValue(5,value.count);
            insert.bindValue(6,value.minTimeNs);insert.bindValue(7,value.maxTimeNs);
            insert.bindValue(8,value.minSequence);insert.bindValue(9,value.maxSequence);
            insert.bindValue(10,value.unsafeState?1:0);
            if(!insert.exec())lodFail(insert.lastError());insert.finish();
            remove.bindValue(0,key.variable);remove.bindValue(1,key.domain);remove.bindValue(2,key.timeBucket);
            remove.bindValue(3,key.sequenceBlock);
            if(!remove.exec())lodFail(remove.lastError());remove.finish();
            stateCountWork.remove(key);
        }
        stateCountSequence=qMax(stateCountSequence,
            (stateFence/stateObservationCountSequenceSpan)*stateObservationCountSequenceSpan);
        writeMeta(db,QStringLiteral("state_count_sequence"),QString::number(stateCountSequence));
        return stateRows;
    }

    bool buildStateCountsNext(qint64 upper,int maxRows,const std::atomic_bool& cancel,
        LodBuildResult* output)
    {
        if(!output||!stateCountEnabled||stateVariableKeys.isEmpty())return true;
        if(upper<=stateCountScanSequence) {
            output->stateCountUpperSequence=stateCountSequence;return true;
        }
        const bool allStateVariables=stateVariableKeys.size()>700;
        const auto batch=source->readSequenceBatch(upper,stateCountScanCursor.valid
            ?std::optional<ObservationSequenceCursor>(stateCountScanCursor):std::nullopt,
            maxRows,allStateVariables?QVector<qint64>{}:stateVariableKeys,allStateVariables);
        if(cancel.load(std::memory_order_relaxed))return false;
        const qint64 stateFence=batch.exhausted?upper:
            (batch.rows.isEmpty()?stateCountScanSequence:batch.last.sequence);
        QSqlDatabase& db=connection->db;
        if(!db.transaction())lodFail(db.lastError());
        try {
            output->stateRowsRead+=writeStateCounts(db,batch,stateFence);
            stateCountScanSequence=stateFence;
            if(batch.exhausted)stateCountScanSequence=upper;
            stateCountScanCursor=batch.rows.isEmpty()?stateCountScanCursor:batch.last;
            stateCountScanCursor.sequence=stateCountScanSequence;
            if(stateCountScanSequence>0)stateCountScanCursor.valid=true;
            writeMeta(db,QStringLiteral("state_count_scan_sequence"),QString::number(stateCountScanSequence));
            if(!db.commit())lodFail(db.lastError());
        } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        output->stateCountUpperSequence=stateCountSequence;
        return batch.exhausted;
    }

    bool buildStateNext(qint64 upper,int maxRows,const std::atomic_bool& cancel,
        LodBuildResult* output,const ObservationSequenceBatch* sharedBatch=nullptr,
        qint64 sharedAfterSequence=0)
    {
        if(!output||!stateIndexEnabled||stateVariableKeys.isEmpty())return true;
        if(upper<=stateScanSequence) {
            output->stateIndexUpperSequence=stateScanSequence;return true;
        }
        QElapsedTimer timer;timer.start();
        std::optional<ObservationSequenceBatch> ownedBatch;
        const ObservationSequenceBatch* batchPointer=nullptr;
        if(sharedBatch&&stateScanSequence==sharedAfterSequence)batchPointer=sharedBatch;
        else {
            const bool allStateVariables=stateVariableKeys.size()>700;
            ownedBatch=source->readSequenceBatch(upper,stateScanCursor.valid
                ?std::optional<ObservationSequenceCursor>(stateScanCursor):std::nullopt,
                maxRows,allStateVariables?QVector<qint64>{}:stateVariableKeys,allStateVariables);
            batchPointer=&*ownedBatch;
        }
        const auto& batch=*batchPointer;
        if(cancel.load(std::memory_order_relaxed))return false;
        const qint64 lastSequence=batch.rows.isEmpty()?stateScanSequence:batch.last.sequence;
        const qint64 stateFence=batch.exhausted?upper:lastSequence;
        QHash<qint64,QVector<Observation>> byVariable;
        for(const auto& row:batch.rows)if(stateVariables.contains(row.variable)) {
            byVariable[row.variable].append(row);
        }
        QVector<StateTransitionIndex::ObservationBlockUpdate> updates;updates.reserve(byVariable.size());
        for(auto it=byVariable.begin();it!=byVariable.end();++it)
            updates.append({it.key(),0,std::move(it.value())});

        auto& db=connection->db;
        if(!db.transaction())lodFail(db.lastError());
        bool stateUsable=true;
        try {
            const bool domainMissing=std::any_of(batch.rows.cbegin(),batch.rows.cend(),[&](const auto& row){
                return !domains.contains(row.domain);
            });
            if(domainMissing) {
                for(const auto& domain:source->domains())domains.insert(domain.key,domain);
                const auto currentDomains=source->domains();writeDomainDictionary(db,currentDomains);
            }
            if(!updates.isEmpty()) {
                exec(db,QStringLiteral("SAVEPOINT lod_state_batch"));
                try {
                    const auto stats=StateTransitionIndex::Writer::append(db,updates,cancel);
                    output->stateEventsWritten+=stats.eventsWritten;
                    output->stateRollupsWritten+=stats.rollupsWritten;
                    exec(db,QStringLiteral("RELEASE SAVEPOINT lod_state_batch"));
                } catch(const std::exception& error) {
                    exec(db,QStringLiteral("ROLLBACK TO SAVEPOINT lod_state_batch"));
                    exec(db,QStringLiteral("RELEASE SAVEPOINT lod_state_batch"));
                    stateIndexError=QString::fromUtf8(error.what());
                    StateTransitionIndex::Writer::invalidateCoverage(db,stateVariableKeys,stateIndexError);
                    writeObservationMeta(db,QStringLiteral("state_index_error"),stateIndexError);
                    stateIndexEnabled=false;stateUsable=false;
                }
            }
            if(stateUsable) {
                copyStateCoverage(db,stateFence);
                if(stateFence>stateScanSequence) {
                    const Range scanned{stateScanSequence+1,stateFence};
                    StateTransitionIndex::Writer::advanceCoverage(db,stateVariableKeys,scanned,upper);
                    StateTransitionIndex::Writer::advanceCoverage(db,{},scanned,upper);
                }
            }
            output->stateRowsRead+=writeStateCounts(db,batch,stateFence);
            stateScanSequence=stateFence;
            if(batch.exhausted)stateScanSequence=upper;
            stateScanCursor=batch.rows.isEmpty()?stateScanCursor:batch.last;
            stateScanCursor.sequence=stateScanSequence;
            if(stateScanSequence>0)stateScanCursor.valid=true;
            writeMeta(db,QStringLiteral("state_scan_sequence"),QString::number(stateScanSequence));
            stateCountScanSequence=stateFence;
            if(batch.exhausted)stateCountScanSequence=upper;
            stateCountScanCursor=batch.rows.isEmpty()?stateCountScanCursor:batch.last;
            stateCountScanCursor.sequence=stateCountScanSequence;
            if(stateCountScanSequence>0)stateCountScanCursor.valid=true;
            writeMeta(db,QStringLiteral("state_count_scan_sequence"),QString::number(stateCountScanSequence));
            if(!db.commit())lodFail(db.lastError());
        } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        output->stateIndexUpperSequence=stateScanSequence;
        output->stateCountUpperSequence=stateCountSequence;
        output->stateIndexElapsedNs+=timer.nsecsElapsed();
        return batch.exhausted;
    }

    static QString basisColumn(LodTimeBasis basis){return basis==LodTimeBasis::Receive?QStringLiteral("scan_max_receive"):QStringLiteral("scan_max_production");}

    void storeRejected(QSqlDatabase& db,const QVector<ObservationRejection>& rejected)
    {
        if(rejected.isEmpty())return;
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT OR IGNORE INTO lod_rejection(sequence,logical_frame,channel,byte_offset,byte_length,reason) VALUES(?,?,?,?,?,?)"));
        for(const auto& rejection:rejected) {
            insert.bindValue(0,rejection.sequence);insert.bindValue(1,rejection.frame.logicalFrame);
            insert.bindValue(2,rejection.frame.channel);insert.bindValue(3,rejection.frame.offset);
            insert.bindValue(4,rejection.frame.length);insert.bindValue(5,rejection.frame.reason);
            if(!insert.exec())lodFail(insert.lastError());insert.finish();
        }
    }

    void markDirty(QSqlDatabase& db,const BucketKey& key,qint64 sequence)
    {
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT OR IGNORE INTO lod_dirty_bucket(variable_key,domain_key,width_ns,time_basis,bucket_ns,first_sequence) VALUES(?,?,?,?,?,?)"));
        insert.addBindValue(key.variable);insert.addBindValue(key.domain);insert.addBindValue(key.width);
        insert.addBindValue(int(key.basis));insert.addBindValue(key.bucket);insert.addBindValue(sequence);
        if(!insert.exec())lodFail(insert.lastError());
    }

    void storeGap(QSqlDatabase& db,qint64 variable,qint64 domain,LodTimeBasis basis,
        qint64 fromNs,qint64 toNs,qint64 sequence)
    {
        if(toNs<=fromNs) {
            if(fromNs==(std::numeric_limits<qint64>::max)())return;
            toNs=fromNs+1;
        }
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT OR IGNORE INTO lod_rejection_gap(variable_key,domain_key,time_basis,from_ns,to_ns,sequence) VALUES(?,?,?,?,?,?)"));
        insert.addBindValue(variable);insert.addBindValue(domain);insert.addBindValue(int(basis));
        insert.addBindValue(fromNs);insert.addBindValue(toNs);insert.addBindValue(sequence);
        if(!insert.exec())lodFail(insert.lastError());
    }

    void detectRejectionGaps(const Observation& row,
        const QHash<QString,QVector<ObservationRejection>>& rejectedByChannel,
        QHash<StreamKey,LastStreamSample>* currentLast,QVector<LodGapRange>* newGaps)
    {
        const StreamKey key{row.variable,row.domain};
        const auto domain=domains.constFind(row.domain);
        if(domain==domains.cend())return;
        const auto previous=currentLast->constFind(key);
        if(previous!=currentLast->cend()) {
            const auto channel= rejectedByChannel.constFind(domain->channel);
            if(channel!=rejectedByChannel.cend()) {
            for(const auto& rejection:channel.value()) {
                if(!rejectionBetween(*previous,row,rejection,domain->channel))continue;
                for(const LodTimeBasis basis:{LodTimeBasis::Receive,LodTimeBasis::Production}) {
                    if(basis==LodTimeBasis::Production&&(!previous->productionNs||!row.productionNs))continue;
                    const qint64 left=basis==LodTimeBasis::Receive?previous->timeNs:*previous->productionNs;
                    const qint64 right=basis==LodTimeBasis::Receive?row.timeNs:*row.productionNs;
                    qint64 from=qMin(left,right),to=qMax(left,right);
                    if(from==to&&from<(std::numeric_limits<qint64>::max)())++to;
                    newGaps->append({from,to,row.domain,rejection.sequence,row.variable,basis});
                }
            }
            }
        }
        LastStreamSample current{row.sequence,row.timeNs,row.logical,domain->channel,row.productionNs};
        currentLast->insert(key,current);
    }

    void updateMaxTimes(const Observation& row,qint64* receiveMax,qint64* productionMax,
        qint64* receiveMin,qint64* productionMin)
    {
        *receiveMax=qMax(*receiveMax,row.timeNs);*receiveMin=qMin(*receiveMin,row.timeNs);
        if(row.productionNs) {
            *productionMax=qMax(*productionMax,*row.productionNs);
            *productionMin=qMin(*productionMin,*row.productionNs);
        }
    }

    bool writeBucket(QSqlDatabase& db,QSqlQuery& insert,const BucketKey& key,const Aggregate& aggregate)
    {
        insert.bindValue(0,key.variable);insert.bindValue(1,key.domain);
        insert.bindValue(2,key.width);insert.bindValue(3,int(key.basis));
        insert.bindValue(4,key.bucket);insert.bindValue(5,aggregate.maxSequence);
        insert.bindValue(6,aggregate.count);insert.bindValue(7,aggregate.minSequence);
        insert.bindValue(8,aggregate.maxSequence);
        insert.bindValue(9,aggregate.rawSafe && aggregate.hasRaw);
        insert.bindValue(10,aggregate.engineeringSafe && aggregate.hasEngineering);
        const QByteArray payload=encodeAggregate(aggregate);
        insert.bindValue(11,payload);
        if(!insert.exec()) lodFail(insert.lastError());
        const bool inserted=insert.numRowsAffected()==1;
        insert.finish();
        if (!inserted) {
            QSqlQuery existing(db);
            existing.prepare(QStringLiteral("SELECT payload FROM lod_bucket WHERE variable_key=? AND domain_key=? "
                "AND width_ns=? AND time_basis=? AND bucket_ns=?"));
            existing.addBindValue(key.variable); existing.addBindValue(key.domain);
            existing.addBindValue(key.width); existing.addBindValue(int(key.basis)); existing.addBindValue(key.bucket);
            HistorySql::exec(existing);
            if (!existing.next()) lodFail(QStringLiteral("missing sealed LOD bucket"));
            const bool different=existing.value(0).toByteArray()!=payload;
            existing.finish();
            // A sealed key can be encountered again when resuming. Never
            // merge the same child twice. An unmatched payload requires an
            // exact read for this interval and its enclosing resolutions.
            if (different) {
                for (const auto width:observationLodWidthsNs) {
                    if (width>=key.width) markDirty(db,{key.variable,key.domain,width,bucketStart(key.bucket,width),key.basis},aggregate.minSequence);
                }
            }
        }
        return inserted;
    }

    qint64 safePrefix(LodTimeBasis basis,qint64 width,qint64 scannedSequence) const
    {
        qint64 firstOpen=(std::numeric_limits<qint64>::max)();
        for(auto it=work.cbegin();it!=work.cend();++it)
            if(it.key().basis==basis&&(it.key().width==width
                ||(width>observationLodWidthsNs.front()&&it.key().width==observationLodWidthsNs.front())))
                firstOpen=qMin(firstOpen,it->minSequence);
        return firstOpen==(std::numeric_limits<qint64>::max)()?scannedSequence:qMax<qint64>(0,firstOpen-1);
    }

    qint64 safeForSeal(LodTimeBasis basis,qint64 width,qint64 scannedSequence,
        qint64 through,qint64 baseThrough) const
    {
        qint64 firstUnsealed=(std::numeric_limits<qint64>::max)();
        for(auto it=work.cbegin();it!=work.cend();++it) {
            const auto& key=it.key();if(key.basis!=basis)continue;
            const bool base=key.width==observationLodWidthsNs.front();
            const bool target=key.width==width;
            if(!base&&!target)continue;
            const qint64 timeThrough=base?baseThrough:through;
            if(bucketEnd(key.bucket,key.width)<=timeThrough)continue;
            firstUnsealed=qMin(firstUnsealed,it->minSequence);
        }
        return firstUnsealed==(std::numeric_limits<qint64>::max)()
            ?scannedSequence:qMax<qint64>(0,firstUnsealed-1);
    }

    void flushWorkSnapshot(QSqlDatabase& db,const QSet<BucketKey>& changed)
    {
        QSqlQuery upsert(db);
        upsert.prepare(QStringLiteral("INSERT INTO lod_work_bucket(variable_key,domain_key,width_ns,time_basis,bucket_ns,aggregate) VALUES(?,?,?,?,?,?) ON CONFLICT(variable_key,domain_key,width_ns,time_basis,bucket_ns) DO UPDATE SET aggregate=excluded.aggregate"));
        for(const auto& key:changed) {
            const auto found=work.constFind(key);if(found==work.cend())continue;
            upsert.bindValue(0,key.variable);upsert.bindValue(1,key.domain);upsert.bindValue(2,key.width);
            upsert.bindValue(3,int(key.basis));upsert.bindValue(4,key.bucket);upsert.bindValue(5,encodeAggregate(*found));
            if(!upsert.exec())lodFail(upsert.lastError());upsert.finish();
            if(key.width==observationLodWidthsNs.front()) savedFineWork.insert(key);
        }
    }

    qint64 publish(QSqlDatabase& db,qint64 scannedSequence,bool sourceStopped,
        const QHash<QPair<qint64,int>,qint64>& priorWatermark,QSet<BucketKey>* workChanged)
    {
        QSqlQuery insert(db);
        insert.prepare(QStringLiteral("INSERT INTO lod_bucket(variable_key,domain_key,width_ns,time_basis,"
            "bucket_ns,source_fence,count,min_sequence,max_sequence,raw_safe,engineering_safe,payload) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(variable_key,domain_key,width_ns,time_basis,bucket_ns) DO NOTHING"));
        QSqlQuery remove(db);
        remove.prepare(QStringLiteral("DELETE FROM lod_work_bucket WHERE variable_key=? AND domain_key=? "
            "AND width_ns=? AND time_basis=? AND bucket_ns=?"));
        const auto keyOrder=[](const BucketKey& left,const BucketKey& right) {
            return std::tie(left.variable,left.domain,left.bucket)<std::tie(right.variable,right.domain,right.bucket);
        };
        qint64 sealedRows=0;
        for(const LodTimeBasis basis:{LodTimeBasis::Receive,LodTimeBasis::Production}) {
            const qint64 maxTime=basis==LodTimeBasis::Receive?maxReceive:maxProduction;
            const qint64 minTime=basis==LodTimeBasis::Receive?minReceive:minProduction;
            // The source read builds only the 5 s base. Coarser scales are
            // folded from sealed base buckets, so a high-cardinality input
            // touches each variable per base interval, not once per level per
            // packet batch.
            const qint64 baseWidth=observationLodWidthsNs.front();
            qint64 baseThrough=bucketWatermark(maxTime,baseWidth,sourceStopped);
            const qint64 baseSafe=safeForSeal(basis,baseWidth,scannedSequence,baseThrough,baseThrough);
            QVector<BucketKey> sealBase;
            for(auto it=work.cbegin();it!=work.cend();++it) {
                const auto& key=it.key();
                if(key.basis==basis&&key.width==baseWidth
                    &&bucketEnd(key.bucket,baseWidth)<=baseThrough&&it->maxSequence<=baseSafe)
                    sealBase.append(key);
            }
            std::sort(sealBase.begin(),sealBase.end(),keyOrder);
            for(const auto& key:sealBase) {
                const Aggregate baseAggregate=work.value(key);
                const bool inserted=writeBucket(db,insert,key,baseAggregate);
                if(inserted) ++sealedRows;
                for(const qint64 ancestor:observationLodWidthsNs) {
                    if(ancestor<=baseWidth || !inserted)continue;
                    const BucketKey parent{key.variable,key.domain,ancestor,bucketStart(key.bucket,ancestor),basis};
                    auto open=work.find(parent);
                    const qint64 previousSeal=priorWatermark.value({ancestor,int(basis)},0);
                    if(bucketEnd(parent.bucket,ancestor)<=previousSeal&&open==work.end()) {
                        markDirty(db,parent,baseAggregate.maxSequence);
                        continue;
                    }
                    if(open==work.end())open=work.insert(parent,Aggregate{});
                    open->merge(baseAggregate,basis);workChanged->insert(parent);
                    uncheckpointedWorkKeys.insert(parent);
                }
                // A checkpoint can contain this open fine bucket. Drop it in
                // the same transaction as sealing so restart cannot fold it
                // into a parent for a second time.
                if (savedFineWork.remove(key)) {
                    remove.bindValue(0,key.variable); remove.bindValue(1,key.domain);
                    remove.bindValue(2,key.width); remove.bindValue(3,int(basis)); remove.bindValue(4,key.bucket);
                    if (!remove.exec()) lodFail(remove.lastError());
                    remove.finish();
                }
                work.remove(key);
            }

            for(qsizetype level=1;level<qsizetype(observationLodWidthsNs.size());++level) {
                const qint64 width=observationLodWidthsNs[size_t(level)];
                qint64 through=bucketWatermark(maxTime,width,sourceStopped);
                const qint64 safe=safeForSeal(basis,width,scannedSequence,through,baseThrough);
                QVector<BucketKey> seal;
                for(auto it=work.cbegin();it!=work.cend();++it) {
                    const auto& key=it.key();
                    if(key.basis==basis&&key.width==width
                        &&bucketEnd(key.bucket,width)<=through&&it->maxSequence<=safe)
                        seal.append(key);
                }
                std::sort(seal.begin(),seal.end(),keyOrder);
                for(const auto& key:seal) {
                    if(writeBucket(db,insert,key,work.value(key))) ++sealedRows;
                    remove.bindValue(0,key.variable);remove.bindValue(1,key.domain);remove.bindValue(2,width);
                    remove.bindValue(3,int(basis));remove.bindValue(4,key.bucket);
                    if(!remove.exec())lodFail(remove.lastError());
                    remove.finish();
                    work.remove(key);
                }
            }
            for(const qint64 width:observationLodWidthsNs) {
                qint64 through=bucketWatermark(maxTime,width,sourceStopped);
                const qint64 base=safePrefix(basis,width,scannedSequence);
                qint64 minOpen=(std::numeric_limits<qint64>::max)();
                for(auto it=work.cbegin();it!=work.cend();++it)
                    if(it.key().basis==basis&&it.key().width==width)minOpen=qMin(minOpen,it.key().bucket);
                if(minOpen!=(std::numeric_limits<qint64>::max)())through=qMin(through,minOpen);
                QSqlQuery generation(db);
                generation.prepare(QStringLiteral("INSERT INTO lod_generation(width_ns,time_basis,upper_sequence,sealed_from_ns,sealed_through_ns) VALUES(?,?,?,?,?) ON CONFLICT(width_ns,time_basis,upper_sequence) DO UPDATE SET sealed_from_ns=excluded.sealed_from_ns,sealed_through_ns=excluded.sealed_through_ns"));
                generation.addBindValue(width);generation.addBindValue(int(basis));generation.addBindValue(base);
                generation.addBindValue(minTime==(std::numeric_limits<qint64>::max)()?0:bucketStart(minTime,width));
                generation.addBindValue(through);
                if(!generation.exec())lodFail(generation.lastError());
                writeMeta(db,QStringLiteral("sealed_%1_%2").arg(width).arg(int(basis)),QString::number(through));
                writeMeta(db,QStringLiteral("base_%1_%2").arg(width).arg(int(basis)),QString::number(base));
            }
        }
        return sealedRows;
    }

    qint64 storedPublishedUpper(QSqlDatabase& db) const
    {
        bool ok=false;const qint64 value=readMeta(db,QStringLiteral("scan_sequence")).toLongLong(&ok);
        return ok?value:0;
    }

    LodBuildResult buildNext(qint64 finalizedUpper,int maxRows,const std::atomic_bool& cancel,bool sourceStopped)
    {
        QElapsedTimer total;total.start();
        LodBuildResult result;result.publishedUpper=storedPublishedUpper(connection->db);
        result.processedSequence=scanSequence;
        if(finalizedUpper<0||maxRows<1){result.error=QStringLiteral("invalid upper fence or row budget");return result;}
        maxRows=qBound(1,maxRows,1000000);
        if(finalizedUpper<scanSequence) {
            const qint64 oldIndexScan=stateScanSequence,oldCountScan=stateCountScanSequence;
            bool stateComplete=!stateIndexEnabled||finalizedUpper<=stateScanSequence
                ||buildStateNext(finalizedUpper,maxRows,cancel,&result);
            bool countComplete=!stateCountEnabled||finalizedUpper<=stateCountScanSequence;
            if(!countComplete&&stateCountScanSequence==oldCountScan)
                countComplete=buildStateCountsNext(finalizedUpper,maxRows,cancel,&result);
            else if(!countComplete&&stateScanSequence!=oldIndexScan)
                countComplete=stateCountScanSequence>=finalizedUpper;
            result.complete=stateComplete&&countComplete;result.processedSequence=scanSequence;
            result.stateIndexUpperSequence=stateScanSequence;
            result.stateCountUpperSequence=stateCountSequence;
            result.publishedUpper=storedPublishedUpper(connection->db);return result;
        }
        if(cancel.load(std::memory_order_relaxed)){result.error=QStringLiteral("cancelled");return result;}

        QElapsedTimer readTimer;readTimer.start();
        const auto batch=source->readSequenceBatch(finalizedUpper,scanCursor.valid
            ?std::optional<ObservationSequenceCursor>(scanCursor):std::nullopt,maxRows);
        const qint64 readNs=readTimer.nsecsElapsed();
        result.rowsRead=batch.rows.size();
        if(cancel.load(std::memory_order_relaxed)){result.error=QStringLiteral("cancelled");return result;}

        const qint64 previousSequence=scanSequence;
        const qint64 oldIndexScan=stateScanSequence,oldCountScan=stateCountScanSequence;
        const bool stateComplete=!stateIndexEnabled||finalizedUpper<=stateScanSequence
            ||buildStateNext(finalizedUpper,maxRows,cancel,&result,&batch,previousSequence);
        result.stateIndexUpperSequence=stateScanSequence;
        bool countComplete=!stateCountEnabled||finalizedUpper<=stateCountScanSequence;
        if(!countComplete&&stateCountScanSequence==oldCountScan)
            countComplete=buildStateCountsNext(finalizedUpper,maxRows,cancel,&result);
        else if(!countComplete&&stateScanSequence!=oldIndexScan)
            countComplete=stateCountScanSequence>=finalizedUpper;
        result.stateCountUpperSequence=stateCountSequence;
        if(cancel.load(std::memory_order_relaxed)){result.error=QStringLiteral("cancelled");return result;}
        qint64 lastScanned=previousSequence;
        ObservationSequenceCursor last=scanCursor;
        if(!batch.rows.isEmpty()){last=batch.last;lastScanned=batch.last.sequence;}
        const qint64 finalizedScan=batch.exhausted?finalizedUpper:lastScanned;
        const qint64 rejectionUpper=batch.exhausted?finalizedUpper:lastScanned;
        const auto rejections=previousSequence<rejectionUpper
            ?source->rejectionDetails(previousSequence+1,rejectionUpper):QVector<ObservationRejection>{};
        QHash<QString,QVector<ObservationRejection>> rejectedByChannel;
        for(const auto& rejection:rejections)rejectedByChannel[rejection.frame.channel].append(rejection);
        bool refreshDomains=false;
        for(const auto& row:batch.rows)if(!domains.contains(row.domain)){refreshDomains=true;break;}
        if(refreshDomains)for(const auto& domain:source->domains())domains.insert(domain.key,domain);
        QHash<QString,qint64> previousByChannel;
        for(const auto& row:batch.rows) {
            const auto domain=domains.constFind(row.domain);
            const auto previous=lastByStream.constFind({row.variable,row.domain});
            if(domain==domains.cend()||previous==lastByStream.cend())continue;
            auto found=previousByChannel.find(domain->channel);
            if(found==previousByChannel.end())previousByChannel.insert(domain->channel,previous->sequence);
            else found.value()=qMin(found.value(),previous->sequence);
        }
        // Rejections can be recorded in a prior bounded slice before a later
        // successful observation brackets them. Read only the sparse rejection
        // rows for active physical channels, never all packets or all variables.
        for(auto it=previousByChannel.cbegin();it!=previousByChannel.cend();++it) {
            if(it.value()>lastScanned)continue;
            QSqlQuery prior(connection->db);
            prior.prepare(QStringLiteral("SELECT sequence,logical_frame,channel,byte_offset,byte_length,reason FROM lod_rejection WHERE channel=? AND sequence BETWEEN ? AND ? ORDER BY sequence,logical_frame"));
            prior.addBindValue(it.key());prior.addBindValue(it.value());prior.addBindValue(lastScanned);
            if(!prior.exec())lodFail(prior.lastError());
            while(prior.next()) {
                ObservationRejection rejection;rejection.sequence=prior.value(0).toLongLong();
                rejection.frame.logicalFrame=prior.value(1).toInt();rejection.frame.channel=prior.value(2).toString();
                rejection.frame.offset=prior.value(3).toInt();rejection.frame.length=prior.value(4).toInt();
                rejection.frame.reason=prior.value(5).toString();
                rejectedByChannel[rejection.frame.channel].append(std::move(rejection));
            }
            if(prior.lastError().isValid())lodFail(prior.lastError());prior.finish();
        }
        for(auto& entries:rejectedByChannel) {
            std::sort(entries.begin(),entries.end(),[](const auto& a,const auto& b){
                return std::tie(a.sequence,a.frame.logicalFrame)<std::tie(b.sequence,b.frame.logicalFrame);
            });
            entries.erase(std::unique(entries.begin(),entries.end(),[](const auto& a,const auto& b){
                return a.sequence==b.sequence&&a.frame.logicalFrame==b.frame.logicalFrame;
            }),entries.end());
        }
        QHash<BucketKey,Aggregate> delta;
        QSet<BucketKey> changed;
        QVector<QPair<BucketKey,qint64>> dirtyMarkers;
        QVector<LodGapRange> newGaps;
        auto workingLastByStream=lastByStream;
        qint64 workingMaxReceive=maxReceive,workingMaxProduction=maxProduction;
        qint64 workingMinReceive=minReceive,workingMinProduction=minProduction;
        QHash<QPair<qint64,int>,qint64> priorWatermark;
        for(const LodTimeBasis basis:{LodTimeBasis::Receive,LodTimeBasis::Production})
            for(const qint64 width:observationLodWidthsNs) {
                bool present=false;
                const qint64 saved=readMeta(connection->db,QStringLiteral("sealed_%1_%2")
                    .arg(width).arg(int(basis))).toLongLong(&present);
                priorWatermark.insert({width,int(basis)},present?saved:(std::numeric_limits<qint64>::min)());
            }
        qint64 aggregateNs=0;
        QElapsedTimer aggregateTimer;aggregateTimer.start();
        QSqlDatabase& db=connection->db;
        for(const auto& row:batch.rows) {
            if(cancel.load(std::memory_order_relaxed)){result.error=QStringLiteral("cancelled");return result;}
            updateMaxTimes(row,&workingMaxReceive,&workingMaxProduction,
                           &workingMinReceive,&workingMinProduction);
            detectRejectionGaps(row,rejectedByChannel,&workingLastByStream,&newGaps);
            if(const auto domain=domains.constFind(row.domain);domain!=domains.cend())
                unpersistedStreamFrontiers[{row.variable,row.domain}]=
                    {row.sequence,row.timeNs,row.logical,domain->channel,row.productionNs};
            for(const LodTimeBasis basis:{LodTimeBasis::Receive,LodTimeBasis::Production}) {
                const qint64 basisFence=basis==LodTimeBasis::Receive
                    ?receiveDurableSequence:productionDurableSequence;
                // The two time bases can seal at different rates. A restart
                // scans from their minimum durable sequence, so do not fold a
                // replayed observation into a basis already sealed past it.
                if(row.sequence<=basisFence)continue;
                const qint64 time=eventTime(row,basis);
                if(time==(std::numeric_limits<qint64>::min)()||stateVariables.contains(row.variable))continue;
                for(const qint64 width:{observationLodWidthsNs.front()}) {
                    const qint64 start=bucketStart(time,width);
                    const BucketKey key{row.variable,row.domain,width,start,basis};
                    const qint64 watermark=priorWatermark.value({width,int(basis)},0);
                    if(bucketEnd(start,width)<=watermark&&!work.contains(key)) {
                        dirtyMarkers.append({key,row.sequence});
                        for(const qint64 ancestor:observationLodWidthsNs)if(ancestor>width)
                            dirtyMarkers.append({BucketKey{row.variable,row.domain,ancestor,bucketStart(time,ancestor),basis},row.sequence});
                        continue;
                    }
                    auto found=delta.find(key);
                    if(found==delta.end())found=delta.insert(key,Aggregate{});
                    found.value().add(row,basis);changed.insert(key);
                }
            }
        }
        aggregateNs=aggregateTimer.nsecsElapsed();
        if(cancel.load(std::memory_order_relaxed)){result.error=QStringLiteral("cancelled");return result;}
        for(auto it=delta.cbegin();it!=delta.cend();++it) {
            auto existing=work.find(it.key());
            if(existing==work.end())work.insert(it.key(),it.value());
            else existing->merge(it.value(),it.key().basis);
            uncheckpointedWorkKeys.insert(it.key());
        }
        // Work updates and scan cursor are committed together. A restart can
        // resume at scanSequence without duplicating or losing open buckets.
        QElapsedTimer writeTimer;writeTimer.start();
        if(!db.transaction())lodFail(db.lastError());
        qint64 sealedWrites=0;
        try {
            storeRejected(db,rejections);
            for(const auto& dirty:dirtyMarkers)markDirty(db,dirty.first,dirty.second);
            for(const auto& gap:newGaps)
                storeGap(db,gap.variableKey,gap.domainKey.value_or(-1),
                    gap.timeBasis,gap.fromNs,gap.toNs,gap.sequence);
            scanCursor=last;scanSequence=finalizedScan;
            if(batch.exhausted){scanCursor.sequence=finalizedUpper;scanCursor.valid=true;scanSequence=finalizedUpper;}
            maxReceive=workingMaxReceive;maxProduction=workingMaxProduction;
            minReceive=workingMinReceive;minProduction=workingMinProduction;
            lastByStream=std::move(workingLastByStream);
            sealedWrites=publish(db,scanSequence,sourceStopped&&batch.exhausted,priorWatermark,&changed);
            receiveDurableSequence=safePrefix(LodTimeBasis::Receive,observationLodWidthsNs.front(),scanSequence);
            productionDurableSequence=safePrefix(LodTimeBasis::Production,observationLodWidthsNs.front(),scanSequence);
            durableSequence=qMin(receiveDurableSequence,productionDurableSequence);
            writeMeta(db,QStringLiteral("scan_sequence_receive"),QString::number(receiveDurableSequence));
            writeMeta(db,QStringLiteral("scan_sequence_production"),QString::number(productionDurableSequence));
            writeMeta(db,QStringLiteral("scan_sequence"),QString::number(durableSequence));
            const bool checkpointOpenState=(sourceStopped&&batch.exhausted)
                ||sealedWrites>0
                ||durableSequence>scanCursorSequence
                ||openWorkCheckpointTimer.elapsed()>=openWorkCheckpointMs;
            QVector<StreamKey> frontiersToForget;
            if(checkpointOpenState) {
                QSet<BucketKey> checkpointKeys=uncheckpointedWorkKeys;
                checkpointKeys.unite(changed);
                flushWorkSnapshot(db,checkpointKeys);
                writeMeta(db,QStringLiteral("scan_cursor_sequence"),QString::number(scanSequence));
                writeMeta(db,QStringLiteral("scan_logical"),QString::number(scanCursor.logical));
                writeMeta(db,QStringLiteral("scan_variable"),QString::number(scanCursor.variable));
                writeMeta(db,QStringLiteral("scan_ordinal"),QString::number(scanCursor.ordinal));
                writeMeta(db,QStringLiteral("scan_valid"),scanCursor.valid?QStringLiteral("1"):QStringLiteral("0"));
                writeMeta(db,QStringLiteral("scan_max_receive"),QString::number(maxReceive));
                writeMeta(db,QStringLiteral("scan_max_production"),QString::number(maxProduction));
                writeMeta(db,QStringLiteral("scan_min_receive"),QString::number(minReceive));
                writeMeta(db,QStringLiteral("scan_min_production"),QString::number(minProduction));
                QSqlQuery upsertFrontier(db);
                upsertFrontier.prepare(QStringLiteral("INSERT INTO lod_stream_frontier(variable_key,domain_key,sequence,logical_frame,time_ns,production_ns,channel) VALUES(?,?,?,?,?,?,?) ON CONFLICT(variable_key,domain_key) DO UPDATE SET sequence=excluded.sequence,logical_frame=excluded.logical_frame,time_ns=excluded.time_ns,production_ns=excluded.production_ns,channel=excluded.channel"));
                for(auto it=unpersistedStreamFrontiers.cbegin();it!=unpersistedStreamFrontiers.cend();++it) {
                    const auto& durableLast=it.value();
                    if(durableLast.sequence>scanSequence)continue;
                    upsertFrontier.bindValue(0,it.key().variable);upsertFrontier.bindValue(1,it.key().domain);
                    upsertFrontier.bindValue(2,durableLast.sequence);upsertFrontier.bindValue(3,durableLast.logical);
                    upsertFrontier.bindValue(4,durableLast.timeNs);
                    if(durableLast.productionNs)upsertFrontier.bindValue(5,*durableLast.productionNs);else upsertFrontier.bindValue(5,QVariant{});
                    upsertFrontier.bindValue(6,durableLast.channel);
                    if(!upsertFrontier.exec())lodFail(upsertFrontier.lastError());
                    upsertFrontier.finish();
                    frontiersToForget.append(it.key());
                }
            }
            if(!db.commit())lodFail(db.lastError());
            for(const auto& key:frontiersToForget)unpersistedStreamFrontiers.remove(key);
            if(checkpointOpenState) {
                uncheckpointedWorkKeys.clear();
                scanCursorSequence=scanSequence;
                openWorkCheckpointTimer.restart();
            }
        } catch(...) {HistorySql::rollbackOrFail(db);throw;}
        result.workElapsedNs=total.nsecsElapsed();
        result.processedSequence=scanSequence;
        result.publishedUpper=durableSequence;
        result.complete=batch.exhausted&&stateComplete&&countComplete;
        result.bucketVersionsWritten=sealedWrites;
        result.sidecarBytes=QFileInfo(sidecarPath).size();
        result.openBucketCount=work.size();
        result.sqlReadNs=readNs;result.aggregateNs=aggregateNs;result.sidecarWriteNs=writeTimer.nsecsElapsed();
        result.elapsedNs=total.nsecsElapsed();
        return result;
    }
};

ObservationLodBuilder::ObservationLodBuilder(QString observationStorePath,QString session,QString fingerprint)
    :impl_(std::make_unique<Impl>(std::move(observationStorePath),std::move(session),std::move(fingerprint))){}
ObservationLodBuilder::~ObservationLodBuilder()=default;
ObservationLodBuilder::ObservationLodBuilder(ObservationLodBuilder&&)noexcept=default;
ObservationLodBuilder& ObservationLodBuilder::operator=(ObservationLodBuilder&&)noexcept=default;
LodBuildResult ObservationLodBuilder::buildNext(qint64 upper,int maxRows,const std::atomic_bool& cancel,bool sourceStopped)
{return impl_?impl_->buildNext(upper,maxRows,cancel,sourceStopped):LodBuildResult{.error=QStringLiteral("moved-from LOD builder")};}
qint64 ObservationLodBuilder::publishedUpper()const{return impl_?impl_->storedPublishedUpper(impl_->connection->db):0;}
QString ObservationLodBuilder::sidecarPath()const{return impl_?impl_->sidecarPath:QString{};}

struct ObservationLodReader::Impl {
    QString sidecarPath,session,fingerprint;
    std::unique_ptr<HistorySql::Connection> connection;
    std::unique_ptr<HistorySql::Connection> stateConnection;
    bool available=false,stateAvailable=false,hasDirty=false,hasRejections=false;
    Impl(QString observationPath,QString sessionId,QString decodeFingerprint)
        :sidecarPath(observationLodSidecarPath(observationPath)),session(std::move(sessionId)),fingerprint(std::move(decodeFingerprint))
    {
        if(!QFileInfo::exists(sidecarPath)||session.isEmpty()||fingerprint.isEmpty())return;
        connection=std::make_unique<HistorySql::Connection>(sidecarPath,true);
        QSqlDatabase& db=connection->db;
        // Keep generation, dirty markers and buckets on a single read-only
        // snapshot while the independent maintenance writer publishes.
        if(!db.transaction()) lodFail(db.lastError());
        if(!tableExists(db,QStringLiteral("lod_metadata")))return;
        const QString version=readMeta(db,QStringLiteral("schema_version"));
        available=(version==QString::number(lodSchemaVersion)||version==QStringLiteral("3"))
            &&readMeta(db,QStringLiteral("session"))==session
            &&readMeta(db,QStringLiteral("fingerprint"))==fingerprint;
        if (available) {
            auto q=HistorySql::sql(db,QStringLiteral(
                "SELECT EXISTS(SELECT 1 FROM lod_dirty_bucket),EXISTS(SELECT 1 FROM lod_rejection_gap)"));
            if (!q.next()) lodFail(q.lastError());
            hasDirty=q.value(0).toBool();
            hasRejections=q.value(1).toBool();
        }
        stateConnection=std::make_unique<HistorySql::Connection>(sidecarPath,true);
        QSqlDatabase& stateDb=stateConnection->db;
        stateAvailable=tableExists(stateDb,QStringLiteral("state_index_coverage"))
            &&tableExists(stateDb,QStringLiteral("state_event_block"))
            &&tableExists(stateDb,QStringLiteral("state_activity_rollup"))
            &&readObservationMeta(stateDb,QStringLiteral("state_index_schema"))
                ==QStringLiteral("3")
            &&readObservationMeta(stateDb,QStringLiteral("session"))==session;
    }

    qint64 stateUpper(qint64 variable,StateValueMode mode) const
    {
        if(!stateAvailable||!stateConnection||variable<=0)return 0;
        QSqlQuery variableQuery(stateConnection->db);
        variableQuery.prepare(QStringLiteral("SELECT covered_upper_sequence,complete,error FROM state_index_coverage WHERE variable_key=? AND value_mode=?"));
        variableQuery.addBindValue(variable);variableQuery.addBindValue(int(mode));
        if(!variableQuery.exec())lodFail(variableQuery.lastError());
        if(!variableQuery.next()){variableQuery.finish();return 0;}
        const qint64 variableUpper=variableQuery.value(0).toLongLong();
        const bool variableComplete=variableQuery.value(1).toBool()&&variableQuery.value(2).toString().isEmpty();
        variableQuery.finish();if(!variableComplete)return 0;
        QSqlQuery globalQuery(stateConnection->db);
        if(!globalQuery.exec(QStringLiteral("SELECT covered_upper_sequence,complete,error FROM state_index_coverage WHERE variable_key=-1 AND value_mode=-1")))
            lodFail(globalQuery.lastError());
        if(!globalQuery.next()){globalQuery.finish();return 0;}
        const qint64 globalUpper=globalQuery.value(0).toLongLong();
        const bool globalComplete=globalQuery.value(1).toBool()&&globalQuery.value(2).toString().isEmpty();
        globalQuery.finish();return globalComplete?qMin(variableUpper,globalUpper):0;
    }

    StateIndexFrontier readStateFrontier(qint64 variable,StateValueMode mode) const
    {
        StateIndexFrontier frontier;
        if(!stateAvailable||!stateConnection||variable<=0)return frontier;
        QSqlQuery query(stateConnection->db);
        query.prepare(QStringLiteral("SELECT frontier_present,frontier_time_ns,frontier_sequence,frontier_logical,frontier_ordinal,frontier_domain_key,frontier_valid,frontier_value_bits FROM state_index_coverage WHERE variable_key=? AND value_mode=?"));
        query.addBindValue(variable);query.addBindValue(int(mode));
        if(!query.exec())lodFail(query.lastError());
        if(query.next()) {
            frontier.present=query.value(0).toBool();
            frontier.key={query.value(1).toLongLong(),query.value(2).toLongLong(),
                query.value(3).toInt(),query.value(4).toInt(),query.value(5).toLongLong()};
            frontier.valid=query.value(6).toBool();
            if(frontier.valid) {
                QDataStream stream(query.value(7).toByteArray());
                stream.setByteOrder(QDataStream::BigEndian);stream.setVersion(QDataStream::Qt_6_0);
                if(!StateIndexCodec::readValue(stream,&frontier.value)||!stream.atEnd())
                    lodFail(QStringLiteral("invalid LOD state-index typed frontier"));
            }
        }
        if(query.lastError().isValid())lodFail(query.lastError());query.finish();return frontier;
    }

    StateIndexReadResult readState(const StateIndexReadRequest& request,const std::atomic_bool& cancel)
    {
        StateIndexReadResult result;
        result.coveredUpperSequence=stateUpper(request.variableKey,request.valueMode);
        result.frontier=readStateFrontier(request.variableKey,request.valueMode);
        if(!stateAvailable||result.coveredUpperSequence<request.upperSequence)return result;
        result=StateTransitionIndex::Reader::read(stateConnection->db,session,request,cancel);
        result.coveredUpperSequence=stateUpper(request.variableKey,request.valueMode);
        result.frontier=readStateFrontier(request.variableKey,request.valueMode);
        if(result.availability!=StateIndexAvailability::Complete||cancel.load(std::memory_order_relaxed))return result;

        QElapsedTimer boundaryTimer;boundaryTimer.start();
        QSqlQuery gaps(stateConnection->db);
        gaps.prepare(QStringLiteral("SELECT domain_key,from_ns,to_ns,sequence FROM lod_rejection_gap "
            "WHERE variable_key=? AND time_basis=? AND sequence<=? AND from_ns<=? AND to_ns>=? ORDER BY from_ns"));
        gaps.addBindValue(request.variableKey);gaps.addBindValue(int(LodTimeBasis::Receive));
        gaps.addBindValue(request.upperSequence);gaps.addBindValue(request.toNs);gaps.addBindValue(request.fromNs);
        if(!gaps.exec())lodFail(gaps.lastError());
        while(gaps.next()) {
            const qint64 domain=gaps.value(0).toLongLong();
            if(!request.domainKeys.isEmpty()&&!request.domainKeys.contains(domain))continue;
            const LodGapRange gap{gaps.value(1).toLongLong(),gaps.value(2).toLongLong(),domain,
                gaps.value(3).toLongLong(),request.variableKey,LodTimeBasis::Receive};
            result.gapBoundaries.append({gap.fromNs,gap.toNs,domain,gap.sequence});
            for(const qint64 width:{observationLodWidthsNs[0],observationLodWidthsNs[1]}) {
                QSqlQuery activity(stateConnection->db);
                activity.prepare(QStringLiteral("SELECT domain_key,bucket_ns FROM state_activity_rollup "
                    "WHERE variable_key=? AND domain_key=? AND value_mode=? AND width_ns=? "
                    "AND bucket_ns<? AND bucket_ns+?>? AND first_sequence<=? AND last_sequence>=? ORDER BY bucket_ns"));
                activity.addBindValue(request.variableKey);activity.addBindValue(domain);
                activity.addBindValue(int(request.valueMode));activity.addBindValue(width);
                activity.addBindValue(gap.toNs);activity.addBindValue(width);activity.addBindValue(gap.fromNs);
                activity.addBindValue(request.upperSequence);activity.addBindValue(request.sequenceFrom);
                if(!activity.exec())lodFail(activity.lastError());
                while(activity.next()) {
                    const StateIndexBucketKey key{domain,width,activity.value(1).toLongLong()};
                    if(!result.boundaryBuckets.contains(key))result.boundaryBuckets.append(key);
                }
                if(activity.lastError().isValid())lodFail(activity.lastError());activity.finish();
            }
        }
        if(gaps.lastError().isValid())lodFail(gaps.lastError());gaps.finish();
        const qint64 extraNs=boundaryTimer.nsecsElapsed();
        result.stats.sqlReadNs+=extraNs;result.stats.readerElapsedNs+=extraNs;
        return result;
    }

    LodStateObservationCountResult readStateCount(const LodStateObservationCountRequest& request)
    {
        QElapsedTimer timer;timer.start();LodStateObservationCountResult result;
        if(!stateAvailable||!stateConnection||request.variableKey<=0||request.fromNs>request.toNs
            ||request.upperSequence<1||!tableExists(stateConnection->db,QStringLiteral("state_observation_count")))
            return result;
        QSqlDatabase& db=stateConnection->db;
        bool ok=false;const qint64 countCoverage=readMeta(db,QStringLiteral("state_count_sequence")).toLongLong(&ok);
        if(!ok)return result;
        result.sourceCoverageUpper=readMeta(db,QStringLiteral("state_count_scan_sequence")).toLongLong();
        if(result.sourceCoverageUpper<1)return result;
        result.summaryUpperSequence=qMin(request.upperSequence,qMin(countCoverage,result.sourceCoverageUpper));
        result.summaryUpperSequence=(result.summaryUpperSequence/stateObservationCountSequenceSpan)
            *stateObservationCountSequenceSpan;
        result.available=true;

        if(result.summaryUpperSequence<stateObservationCountSequenceSpan) {
            result.exactCountOnly=true;result.exactTimeRanges.append({request.fromNs,request.toNs});
            result.elapsedNs=timer.nsecsElapsed();return result;
        }

        const qint64 width=stateObservationCountTimeBucketNs;
        const qint64 firstBucket=bucketStart(request.fromNs,width);
        const qint64 fullFrom=request.fromNs==firstBucket?firstBucket:bucketEnd(firstBucket,width);
        const qint64 fullTo=bucketStart(request.toNs,width);
        if(fullFrom<fullTo) {
            result.fullTimeFromNs=fullFrom;result.fullTimeToExclusiveNs=fullTo;
            if(request.fromNs<fullFrom) {
                const qint64 leftTo=qMin(request.toNs,fullFrom-1);
                if(request.fromNs<=leftTo)result.exactTimeRanges.append({request.fromNs,leftTo});
            }
            if(request.toNs>=fullTo) {
                const qint64 rightFrom=qMax(request.fromNs,fullTo);
                if(rightFrom<=request.toNs)result.exactTimeRanges.append({rightFrom,request.toNs});
            }
            QElapsedTimer sqlTimer;sqlTimer.start();
            QSqlQuery sum(db);
            sum.prepare(QStringLiteral("SELECT time_bucket_ns,SUM(count),MAX(unsafe_state) FROM state_observation_count "
                "WHERE variable_key=? AND time_bucket_ns>=? AND time_bucket_ns<? AND source_fence<=? "
                "GROUP BY time_bucket_ns ORDER BY time_bucket_ns"));
            sum.addBindValue(request.variableKey);sum.addBindValue(fullFrom);sum.addBindValue(fullTo);
            sum.addBindValue(result.summaryUpperSequence);
            if(!sum.exec())lodFail(sum.lastError());
            while(sum.next()) {
                const qint64 timeBucket=sum.value(0).toLongLong();
                ++result.rowsRead;
                if(sum.value(2).toBool()) {
                    const LodTimeRange unsafeRange{timeBucket,bucketEnd(timeBucket,width)-1};
                    result.unsafeTimeRanges.append(unsafeRange);result.exactTimeRanges.append(unsafeRange);
                } else result.summaryCount+=sum.value(1).toLongLong();
            }
            if(sum.lastError().isValid())lodFail(sum.lastError());sum.finish();
            result.sqlReadNs+=sqlTimer.nsecsElapsed();
        } else {
            result.exactTimeRanges.append({request.fromNs,request.toNs});
        }
        std::sort(result.exactTimeRanges.begin(),result.exactTimeRanges.end(),[](const auto& a,const auto& b){
            return a.fromNs!=b.fromNs?a.fromNs<b.fromNs:a.toNs<b.toNs;
        });
        QVector<ObservationTimeRange> merged;
        for(const auto& range:result.exactTimeRanges) {
            if(!merged.isEmpty()&&range.fromNs<=merged.last().toNs+1)
                merged.last().toNs=qMax(merged.last().toNs,range.toNs);
            else merged.append(range);
        }
        result.exactTimeRanges.swap(merged);
        result.elapsedNs=timer.nsecsElapsed();return result;
    }

    LodReadResult visit(const LodReadRequest& request, const std::atomic_bool& cancel,
                        const std::function<bool(const LodBucket&)>& visitor)
    {
        QElapsedTimer timer;
        timer.start();
        LodReadResult result;
        result.available = available;
        if (!available || request.widthNs <= 0 || request.variableKey <= 0 ||
            request.upperSequence < 1 || request.fromNs > request.toNs) return result;
        auto& db = connection->db;
        const auto checkCancel = [&] {
            if (cancel.load(std::memory_order_relaxed)) HistorySql::fail(QStringLiteral("CANCELLED"));
        };
        checkCancel();
        QSqlQuery latest(db);
        latest.prepare(QStringLiteral("SELECT upper_sequence,sealed_from_ns,sealed_through_ns FROM lod_generation "
            "WHERE width_ns=? AND time_basis=? AND upper_sequence<=? ORDER BY upper_sequence DESC LIMIT 1"));
        latest.addBindValue(request.widthNs);
        latest.addBindValue(int(request.timeBasis));
        latest.addBindValue(request.upperSequence);
        HistorySql::exec(latest);
        if (latest.next()) {
            result.baseUpper = latest.value(0).toLongLong();
            result.sealedTimeFromNs = latest.value(1).toLongLong();
            result.sealedTimeThroughNs = latest.value(2).toLongLong();
        }
        if (latest.lastError().isValid()) lodFail(latest.lastError());
        latest.finish();
        result.publishedUpper = readMeta(db, QStringLiteral("scan_sequence")).toLongLong();
        if (!result.baseUpper) return result;

        QVector<LodTimeRange> ranges=request.ranges;
        if (ranges.isEmpty()) ranges.append({request.fromNs,request.toNs});
        QVector<LodTimeRange> aligned;
        for (const auto& r : std::as_const(ranges)) {
            if (r.fromNs > r.toNs) lodFail(QStringLiteral("reversed LOD range"));
            const qint64 lo = qMax(r.fromNs,request.fromNs), hi = qMin(r.toNs,request.toNs);
            if (lo <= hi) aligned.append({bucketStart(lo,request.widthNs),bucketStart(hi,request.widthNs)});
        }
        std::sort(aligned.begin(),aligned.end(),[](auto a,auto b){ return a.fromNs < b.fromNs; });
        QVector<LodTimeRange> spans;
        for (const auto& r : std::as_const(aligned)) {
            if (!spans.isEmpty() && r.fromNs <= bucketEnd(spans.last().toNs,request.widthNs))
                spans.last().toNs = qMax(spans.last().toNs,r.toNs);
            else spans.append(r);
        }
        // A rejected frame is a boundary only for the corresponding stream.
        // Index intervals once for this request, before visiting any bucket.
        QHash<qint64,QVector<LodTimeRange>> gapsByDomain;
        auto addGap = [&](const LodGapRange& gap) {
            if (gap.sequence <= request.upperSequence)
                gapsByDomain[gap.domainKey.value_or(0)].append({gap.fromNs,gap.toNs});
        };
        for (const auto& gap : request.gaps) addGap(gap);
        if (hasRejections) {
            QSqlQuery gaps(db);
            gaps.prepare(QStringLiteral("SELECT domain_key,from_ns,to_ns,sequence FROM lod_rejection_gap "
                "WHERE variable_key=? AND time_basis=? AND from_ns<=? AND to_ns>=? AND sequence<=? ORDER BY from_ns"));
            gaps.addBindValue(request.variableKey);
            gaps.addBindValue(int(request.timeBasis));
            gaps.addBindValue(request.toNs);
            gaps.addBindValue(request.fromNs);
            gaps.addBindValue(request.upperSequence);
            HistorySql::exec(gaps);
            while (gaps.next()) {
                checkCancel();
                const auto domain=gaps.value(0).toLongLong();
                if (!request.domainKeys.isEmpty() && !request.domainKeys.contains(domain)) continue;
                LodGapRange gap{gaps.value(1).toLongLong(),gaps.value(2).toLongLong(),domain,gaps.value(3).toLongLong(),request.variableKey,request.timeBasis};
                result.storedGaps.append(gap);
                addGap(gap);
            }
            if (gaps.lastError().isValid()) lodFail(gaps.lastError());
            gaps.finish();
        }
        for (auto& entries : gapsByDomain) {
            std::sort(entries.begin(),entries.end(),[](auto a,auto b){ return a.fromNs < b.fromNs; });
            QVector<LodTimeRange> merged;
            for (const auto& entry : std::as_const(entries)) {
                if (!merged.isEmpty() && entry.fromNs <= merged.last().toNs)
                    merged.last().toNs = qMax(merged.last().toNs,entry.toNs);
                else merged.append(entry);
            }
            entries.swap(merged);
        }
        auto intersectsGap = [&](qint64 domain,qint64 from,qint64 end) {
            const auto found = gapsByDomain.constFind(domain);
            if (found == gapsByDomain.cend()) return false;
            const auto it = std::lower_bound(found->cbegin(),found->cend(),from,
                [](const LodTimeRange& gap,qint64 start){return gap.toNs < start;});
            return it != found->cend() && it->fromNs < end;
        };

        // The ranges CTE is the outer loop. Each range seeks directly into
        // this variable's time index. Dirty-only rows represent late arrivals
        // in formerly empty buckets and must also cause a local exact read.
        constexpr qsizetype batchSize=96;
        for (qsizetype offset=0; offset<spans.size(); offset+=batchSize) {
            checkCancel();
            const qsizetype end = qMin(spans.size(),offset+batchSize);
            QStringList placeholders;
            for (qsizetype i=offset; i<end; ++i) placeholders.append(QStringLiteral("(?,?)"));
            const QString withRanges=QStringLiteral("WITH spans(lo,hi) AS (VALUES %1) ").arg(placeholders.join(QLatin1Char(',')));
            const QString sql=withRanges+(hasDirty ? QStringLiteral(
                "SELECT b.domain_key,b.bucket_ns,b.source_fence,b.min_sequence,b.max_sequence,b.count,b.payload,"
                "coalesce(d.first_sequence<=?,0) FROM spans CROSS JOIN lod_bucket b INDEXED BY lod_bucket_time "
                "LEFT JOIN lod_dirty_bucket d USING(variable_key,domain_key,width_ns,time_basis,bucket_ns) "
                "WHERE b.variable_key=? AND b.width_ns=? AND b.time_basis=? AND b.bucket_ns BETWEEN spans.lo AND spans.hi "
                "AND b.min_sequence<=? "
                "UNION ALL SELECT d.domain_key,d.bucket_ns,0,d.first_sequence,d.first_sequence,0,NULL,1 "
                "FROM spans CROSS JOIN lod_dirty_bucket d INDEXED BY lod_dirty_time "
                "WHERE d.variable_key=? AND d.width_ns=? AND d.time_basis=? AND d.bucket_ns BETWEEN spans.lo AND spans.hi "
                "AND d.first_sequence<=? AND NOT EXISTS(SELECT 1 FROM lod_bucket b WHERE "
                "(b.variable_key,b.domain_key,b.width_ns,b.time_basis,b.bucket_ns)="
                "(d.variable_key,d.domain_key,d.width_ns,d.time_basis,d.bucket_ns)) "
                ) : QStringLiteral(
                "SELECT b.bucket_ns,b.payload "
                "FROM spans CROSS JOIN lod_bucket b INDEXED BY lod_bucket_time "
                "WHERE b.variable_key=? AND b.width_ns=? AND b.time_basis=? "
                "AND b.bucket_ns BETWEEN spans.lo AND spans.hi AND b.min_sequence<=?"));
            QSqlQuery query(db);
            query.setForwardOnly(true);
            query.prepare(sql);
            for (qsizetype i=offset;i<end;++i) {
                query.addBindValue(spans[i].fromNs);
                query.addBindValue(spans[i].toNs);
            }
            if (hasDirty) query.addBindValue(request.upperSequence);
            const int arms=hasDirty ? 2 : 1;
            for (int arm=0;arm<arms;++arm) {
                query.addBindValue(request.variableKey);
                query.addBindValue(request.widthNs);
                query.addBindValue(int(request.timeBasis));
                query.addBindValue(request.upperSequence);
            }
            HistorySql::exec(query);
            while (query.next()) {
                checkCancel();
                LodBucket bucket;
                Aggregate summary;
                bucket.variableKey=request.variableKey;
                bucket.widthNs=request.widthNs;
                if (!hasDirty) {
                    // The typed payload already contains the sequence extent,
                    // count and domain. Avoid converting the same fields a
                    // second time through the Qt SQL driver on the hot path.
                    bucket.bucketStartNs=query.value(0).toLongLong();
                    if (!decodeAggregate(query.value(1).toByteArray(),&summary)) lodFail(QStringLiteral("invalid LOD bucket payload"));
                    bucket.domainKey=summary.first.domain;
                    bucket.count=summary.count;
                    bucket.firstSequence=summary.minSequence;
                    bucket.lastSequence=bucket.sourceFence=summary.maxSequence;
                } else {
                    bucket.domainKey=query.value(0).toLongLong();
                    bucket.bucketStartNs=query.value(1).toLongLong();
                    bucket.sourceFence=query.value(2).toLongLong();
                    bucket.firstSequence=query.value(3).toLongLong();
                    bucket.lastSequence=query.value(4).toLongLong();
                    bucket.count=query.value(5).toLongLong();
                    bucket.hasSummary=bucket.count>0;
                    bucket.dirty=query.value(7).toBool();
                }
                if (!request.domainKeys.isEmpty() && !request.domainKeys.contains(bucket.domainKey)) continue;
                bucket.bucketEndNs=bucketEnd(bucket.bucketStartNs,bucket.widthNs);
                bucket.dirty |= bucket.sourceFence>result.baseUpper ||
                    bucket.lastSequence>request.upperSequence || bucket.bucketStartNs<result.sealedTimeFromNs ||
                    bucket.bucketEndNs>result.sealedTimeThroughNs ||
                    intersectsGap(bucket.domainKey,bucket.bucketStartNs,bucket.bucketEndNs) ||
                    intersectsGap(0,bucket.bucketStartNs,bucket.bucketEndNs);
                if (!bucket.dirty) {
                    if (hasDirty && !decodeAggregate(query.value(6).toByteArray(),&summary))
                        lodFail(QStringLiteral("invalid LOD bucket payload"));
                    bucket.rawSafe=summary.rawSafe && summary.hasRaw;
                    bucket.engineeringSafe=summary.engineeringSafe && summary.hasEngineering;
                    bucket.first=std::move(summary.first);
                    bucket.last=std::move(summary.last);
                    bucket.minRaw=std::move(summary.minRaw);
                    bucket.maxRaw=std::move(summary.maxRaw);
                    bucket.minEngineering=std::move(summary.minEngineering);
                    bucket.maxEngineering=std::move(summary.maxEngineering);
                }
                ++result.bucketRowsRead;
                if (!visitor(bucket)) {
                    result.elapsedNs=timer.nsecsElapsed();
                    return result;
                }
            }
            if (query.lastError().isValid()) lodFail(query.lastError());
        }
        result.elapsedNs=timer.nsecsElapsed();
        return result;
    }
};

LodReadResult ObservationStore::visitBuckets(const LodReadRequest&,const std::atomic_bool&,
    const std::function<bool(const LodBucket&)>&)
{
    return {};
}

ObservationLodReader::ObservationLodReader(QString observationStorePath,QString session,QString fingerprint)
    :impl_(std::make_unique<Impl>(std::move(observationStorePath),std::move(session),std::move(fingerprint))){}
ObservationLodReader::~ObservationLodReader()=default;
ObservationLodReader::ObservationLodReader(ObservationLodReader&&)noexcept=default;
ObservationLodReader& ObservationLodReader::operator=(ObservationLodReader&&)noexcept=default;
LodReadResult ObservationLodReader::visitBuckets(const LodReadRequest& request,const std::atomic_bool& cancel,
    const std::function<bool(const LodBucket&)>& visitor)
{return impl_?impl_->visit(request,cancel,visitor):LodReadResult{};}
bool ObservationLodReader::stateIndexAvailable()const{return impl_&&impl_->stateAvailable;}
qint64 ObservationLodReader::stateIndexUpperSequence(qint64 variableKey,StateValueMode mode)const
{return impl_?impl_->stateUpper(variableKey,mode):0;}
StateIndexReadResult ObservationLodReader::readStateIndex(const StateIndexReadRequest& request,
    const std::atomic_bool& cancel)
{return impl_?impl_->readState(request,cancel):StateIndexReadResult{};}
LodStateObservationCountResult ObservationLodReader::stateObservationCount(
    const LodStateObservationCountRequest& request)
{return impl_?impl_->readStateCount(request):LodStateObservationCountResult{};}

} // namespace VtmHistory
