#pragma once
#include "core/TelemetryTypes.h"
#include <QByteArray>
#include <QString>
#include <QVector>
#include <QJsonObject>
#include <atomic>
#include <functional>
#include <limits>
#include <memory>
#include <span>
#include <optional>
#include <QStringList>

namespace VtmHistory {
enum class ValueKind : quint8 { Null, Signed, Unsigned, Real, Array };
// Native integer bits (including UInt64) or IEEE-754 bits. Text is presentation.
struct Value {
    ValueKind kind=ValueKind::Null;
    quint64 bits=0;
    QByteArray array; // versioned typed numeric elements, never display strings
    static Value signedInteger(qint64 value);
    static Value unsignedInteger(quint64 value);
    static Value real(double value);
    double number() const;
    QString exactText() const;
    bool operator==(const Value&) const = default;
};
struct Variable {
    qint64 key=0;
    QString id,name,unit;
    TelemetryDataType type=TelemetryDataType::Float64;
    int bitWidth=0;
    bool state=false;
    QMap<qint64,QString> enums;
};
struct Domain {qint64 key=0;QString source,channel,clock;quint64 segment=0;};
// Session and current decode fingerprint belong to the database, not each row.
struct Observation {
    qint64 variable=0,timeNs=0,receiveNs=0,sequence=0,domain=0;
    int logical=0,ordinal=0;
    std::optional<qint64> productionNs;
    Value raw,engineering;
    DataQuality quality=DataQuality::Invalid;
    TelemetryApplicability applicability=TelemetryApplicability::Unknown;
    bool operator==(const Observation&) const = default;
};
// A replay-only in-memory decoder state. It is scoped to one replay worker and
// is never written as observation coverage or to the user's recording/cache.
struct ReplayStreamState {
    QString recordFile,session,source,channel,epoch;
    Domain domain;
    qint64 lastTimeNs=std::numeric_limits<qint64>::min();
    qint64 lastSequence=0,segmentStartSequence=0,gapThresholdNs=2000000000LL;
    QVector<qint64> cadenceNs;
    QStringList variableIds;
    QVector<TelemetryRuntimeValue> runtimeValues;
};
struct ReplaySourceState {
    QString recordFile,session;
    qint64 upperSequence=0,throughSequence=0;
    bool receiveMonotonic=true;
    QStringList decoderIds;
};
struct ReplayStateSample {
    QString recordFile,session;
    Observation observation;
    Variable variable;
    Domain domain;
};
struct ReplayDecodeState {
    QString protocolIdentity,decodeFingerprint;
    quint64 protocolGeneration=0;
    qint64 targetNs=0,upperSequence=0,throughSequence=0;
    QStringList variableIds,decoderIds;
    bool receiveMonotonic=true,complete=false;
    QVector<ReplaySourceState> sources;
    QVector<ReplayStreamState> streams;
    QVector<ReplayStateSample> latestSamples,latestValidSamples;
    QJsonObject streamBoundaries,lastFrameTimes,diagnostics;
};
struct Range {qint64 first=0,last=0;};
struct ReadRequest {
    QVector<qint64> variables;
    qint64 fromNs=0,toNs=0,upperSequence=0;
    bool productionTime=false;
    qint64 bucketNs=0; // frameCount only: exact display groups; full reads stay raw.
    QVector<qint64> domains; // Optional exact state domains for latestByDomain.
};
enum class PageDirection : quint8 { Forward, Reverse };
enum class PageBoundary : quint8 { Exclusive, IncludeEqualFrame, IncludeEqualTime };
enum class StateValueMode : quint8 { Engineering, Raw };
enum class StateEventKind : quint8 { Baseline, Change, Break, Recovery };
struct StateEventKey {
    qint64 timeNs=0,sequence=0;
    int logical=0,ordinal=0;
    qint64 domainKey=0;
    bool operator==(const StateEventKey&) const = default;
};
struct StateTransitionEvent {
    StateEventKey key,previousKey;
    StateEventKind kind=StateEventKind::Change;
    StateValueMode valueMode=StateValueMode::Engineering;
    Value previousValue,currentValue;
    bool hasPreviousKey=false,hasPreviousValue=false,hasCurrentValue=false;
    // Runtime lookup context, hydrated from the source/domain dictionaries;
    // never serialized once per transition.
    QString recordFile,session;
    Domain domain;
};
struct StateActivityRollup {
    qint64 variableKey=0,domainKey=0,widthNs=0,bucketNs=0;
    // Sequence extent includes both changes and recoveries. A frozen query
    // must skip a rollup that contains any observation beyond its upper fence.
    qint64 firstSequence=0,lastSequence=0;
    qint64 changeCount=0,recoveryCount=0;
    StateValueMode valueMode=StateValueMode::Engineering;
    StateEventKey firstChange,lastChange;
    Value firstValue,lastValue,minimumValue,maximumValue;
    StateEventKey minimumValueAt,maximumValueAt;
    bool hasChange=false,hasValidRange=false;
};
struct StateIndexWriteStats {
    qint64 eventsWritten=0,blocksWritten=0,rollupsWritten=0,bytesWritten=0,buildNs=0;
    qint64 appendCalls=0,observationsIndexed=0;
    qint64 eventPayloadReads=0,eventPayloadReadBytes=0,eventPayloadDecodeNs=0,eventPayloadEncodeNs=0;
    qint64 frontierReads=0,frontierWrites=0;
    qint64 rollupRowsRead=0,rollupPayloadReadBytes=0,rollupDecodeNs=0;
    qint64 rollupPayloadEncodeNs=0,rollupLookupQueries=0,rollupInserts=0,rollupUpserts=0;
    qint64 indexSqlStatements=0,indexSqlNs=0;
    QString error;
};
enum class StateIndexPurpose : quint8 { Search, PlotLOD };
enum class StateIndexAvailability : quint8 { Unavailable, Complete, Cancelled };
struct StateIndexReadRequest {
    qint64 variableKey=0,fromNs=0,toNs=0,sequenceFrom=1,upperSequence=0;
    QString recordFile;
    QVector<qint64> domainKeys;
    QString timeBasis=QStringLiteral("receive");
    StateValueMode valueMode=StateValueMode::Engineering;
    StateIndexPurpose purpose=StateIndexPurpose::Search;
    PageDirection direction=PageDirection::Forward;
    std::optional<StateEventKey> cursor;
    int pageSize=128,pixelWidth=1200;
};
struct StateIndexReadStats {
    qint64 eventBlocksRead=0,eventsRead=0,fineRollupsRead=0,coarseRollupsRead=0;
    qint64 exactObservationBlocksRead=0,exactObservationBytesRead=0,sqlReadNs=0;
    qint64 fineRollupMetadataRowsRead=0,coarseRollupSqlNs=0;
    qint64 fineRollupSqlNs=0,fineRollupMetadataSqlNs=0,fineRollupPayloadSqlNs=0;
    qint64 boundaryScanSqlNs=0,eventDirectorySqlNs=0,eventPayloadSqlNs=0;
    qint64 validationSqlNs=0,coverageSqlNs=0,domainHydrationSqlNs=0,snapshotSqlNs=0;
    // Inclusive Reader wall time, including typed payload decompression,
    // sorting and result construction. sqlReadNs is separately accumulated
    // around SQLite execution/fetch and payload extraction.
    qint64 readerElapsedNs=0;
};
struct StateIndexBucketKey {
    qint64 domainKey=0,widthNs=0,bucketNs=0;
    bool operator==(const StateIndexBucketKey&) const = default;
};
struct StateIndexReadResult {
    StateIndexAvailability availability=StateIndexAvailability::Unavailable;
    QVector<StateTransitionEvent> events;
    QVector<StateActivityRollup> rollups;
    // PlotLOD buckets containing a Baseline, Break or Recovery. Those buckets
    // stay on exact event data even when neighboring buckets use a rollup.
    QVector<StateIndexBucketKey> boundaryBuckets;
    StateIndexReadStats stats;
    bool hasMore=false;
    QString error;
};
struct ObservationReadStats {qint64 blocksRead=0,payloadBytesRead=0,sqlReadNs=0;};
struct ObservationPageKey {
    qint64 timeNs=0,sequence=0;
    int logical=0;
    std::optional<int> ordinal;
};
enum class Backend { SQLite, DuckDB };
struct WriteStats {qint64 observations=0,batches=0,writeNs=0,bytes=0;};
class ObservationCursor {
public:
    virtual ~ObservationCursor()=default;
    virtual QVector<Observation> next(int limit)=0;
};
class ObservationStore {
public:
    virtual ~ObservationStore()=default;
    virtual void initialize(const QString& session,const QString& fingerprint,
        const QVector<Variable>& variables,const QVector<Domain>& domains)=0;
    virtual QVector<Variable> variables()=0;
    // Resolve only one stable telemetry ID through the dictionary's existing
    // unique ID key. Interactive page reads must not decode the full catalog.
    virtual std::optional<Variable> variable(const QString& id)=0;
    virtual QVector<Domain> domains()=0;
    // Assign under the backend's write transaction; callers must not allocate
    // domain keys from a stale maximum while live recording is appending.
    virtual qint64 internDomain(const Domain& identity)=0;
    // Owns one transaction. Nothing beyond committedRawUpper is accepted.
    // Incomplete batches are durable but never declare scan coverage.
    virtual void append(std::span<const Observation> rows,qint64 committedRawUpper)=0;
    virtual void markCoverage(const QVector<qint64>& variables,Range scanned,qint64 committedRawUpper)=0;
    // Backends with a compact global scan watermark override this. The default
    // keeps candidate implementations correct while they add an optimized form.
    virtual void markAllCoverage(Range scanned,qint64 committedRawUpper) {
        QVector<qint64> keys;
        const auto all=variables();
        keys.reserve(all.size());
        for(const auto& variable:all) keys.append(variable.key);
        markCoverage(keys,scanned,committedRawUpper);
    }
    virtual QVector<Range> coverage(qint64 variable,qint64 upperSequence)=0;
    // Latest true observation per variable/domain in a fully covered prefix.
    // This is a state read only; absence is meaningful only when coverage has
    // independently proved the requested physical range complete.
    virtual QVector<Observation> latestByDomain(const ReadRequest&,bool validOnly=false)=0;
    virtual void visit(const ReadRequest&,const std::atomic_bool& cancel,
        const std::function<bool(const Observation&)>& visitor)=0;
    // Read one variable as a keyset page ordered by time, sequence, frame,
    // ordinal, and variable key. Multi-variable callers merge these streams.
    virtual QVector<Observation> readPage(const ReadRequest&,
        const std::optional<Observation>& after,int limit)=0;
    // Directional keyset pages use the same typed rows as visit().
    // includeEqualFrame is for a neighboring frozen source whose session tie
    // sorts on the requested side of the cursor; it includes the complete
    // (time, sequence, logical frame) group without replaying earlier rows.
    virtual QVector<Observation> readDirectedPage(const ReadRequest&,
        const std::optional<ObservationPageKey>& cursor,int limit,
        PageDirection direction,PageBoundary boundary=PageBoundary::Exclusive)=0;
    // Exact identity lookup used to hydrate a plot marker before stepping.
    virtual std::optional<Observation> readExact(const ReadRequest&,
        const ObservationPageKey& identity)=0;
    // One forward stream for complete export. The store outlives its cursor.
    // Engines can retain a native query rather than re-sort every keyset page.
    virtual std::unique_ptr<ObservationCursor> cursor(const ReadRequest&);
    // Return the exact timestamp group, or the neighboring groups inside the
    // request window. Implementations use the variable/time index, never a full scan.
    virtual QVector<Observation> nearest(const ReadRequest&,qint64 targetNs)=0;
    virtual qint64 count(const ReadRequest&)=0;
    // Count distinct physical/logical frames containing at least one selected
    // variable observation in the request range; samples from sibling IDs are
    // one frame, while two logical frames in one raw packet remain distinct.
    virtual qint64 frameCount(const ReadRequest&)=0;
    // Derived transition indexes are optional. Stores without a complete
    // index return Unavailable and callers must use exact typed observations.
    // A successful result covers the whole requested frozen sequence bound.
    virtual bool enableStateIndexForNewRecording() { return false; }
    virtual StateIndexReadResult readStateIndex(const StateIndexReadRequest&,
        const std::atomic_bool&) {
        return {};
    }
    virtual StateIndexWriteStats stateIndexStatistics() const { return {}; }
    // Explicitly rebuild derived state indexes from already persisted typed
    // observations. Existing stores without state-index tables stay untouched.
    virtual StateIndexWriteStats rebuildStateIndex(const std::atomic_bool&) {
        StateIndexWriteStats result;
        result.error=QStringLiteral("该存储后端不支持状态索引重建。");
        return result;
    }
    virtual ObservationReadStats observationReadStatistics() const { return {}; }
    // Per-bucket summaries of the stored observations. A long-window plot may
    // use them instead of decoding every block; stores without them report
    // unavailable and the caller keeps the exact row path.
    struct BucketRow {
        qint64 variable=0,bucketNs=0,count=0,validCount=0;
        qint64 firstTimeNs=0,lastTimeNs=0,firstSequence=0,lastSequence=0;
        qint64 minTimeNs=0,maxTimeNs=0;
        double minValue=0,maxValue=0;
        qint64 domainKey=-1;
    };
    virtual bool hasBuckets() const { return false; }
    virtual bool visitBuckets(const ReadRequest&,qint64 widthNs,const std::atomic_bool& cancel,
        const std::function<bool(const BucketRow&)>& visitor) { return false; }
    virtual void checkpoint()=0;
    virtual WriteStats statistics() const=0;
};
// DuckDB is an explicit diagnostic candidate; production selects one backend.
std::unique_ptr<ObservationStore> openSQLite(const QString& path,bool writable=true);
std::unique_ptr<ObservationStore> openDuckDB(const QString& path,bool writable=true);
bool duckDBAvailable(QString* reason=nullptr);
Variable variableFromDefinition(const TelemetryDefinition&,qint64 key);
Observation observationFromRuntime(const TelemetryDefinition&,const TelemetryRuntimeValue&,
    qint64 key,qint64 sequence,int logical,int ordinal,qint64 receiveNs,qint64 domain);
}
