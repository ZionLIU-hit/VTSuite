#pragma once

#include "Observation.h"

#include <array>
#include <functional>
#include <memory>

namespace VtmHistory {

// Epoch-aligned summary widths. They are an acceleration index only: the
// original observation rows remain authoritative and are used for boundaries,
// unsafe buckets, and any sequence tail beyond the selected LOD snapshot.
inline constexpr std::array<qint64,5> observationLodWidthsNs{
    5000000000LL, 60000000000LL, 300000000000LL, 3600000000000LL, 86400000000000LL
};
inline constexpr qint64 stateObservationCountTimeBucketNs=60000000000LL;
inline constexpr qint64 stateObservationCountSequenceSpan=512;

enum class LodTimeBasis : quint8 { Receive, Production };

using LodTimeRange=ObservationTimeRange;
struct LodGapRange {
    qint64 fromNs=0,toNs=0;
    std::optional<qint64> domainKey;
    qint64 sequence=0;
    qint64 variableKey=0;
    LodTimeBasis timeBasis=LodTimeBasis::Receive;
};

struct LodBuildResult {
    qint64 rowsRead=0;
    qint64 stateRowsRead=0,stateEventsWritten=0,stateRollupsWritten=0;
    qint64 stateIndexElapsedNs=0;
    qint64 bucketVersionsWritten=0;
    qint64 processedSequence=0;
    qint64 publishedUpper=0;
    qint64 stateIndexUpperSequence=0;
    qint64 stateCountUpperSequence=0;
    qint64 workElapsedNs=0;
    qint64 elapsedNs=0,sqlReadNs=0,aggregateNs=0,sidecarWriteNs=0;
    qint64 sidecarBytes=0;
    qint64 openBucketCount=0,dirtyBucketCount=0,rejectionGapCount=0;
    bool complete=false;
    QString error;
};

struct LodReadRequest {
    qint64 variableKey=0;
    qint64 fromNs=0,toNs=0;
    qint64 upperSequence=0;
    qint64 widthNs=0;
    LodTimeBasis timeBasis=LodTimeBasis::Receive;
    QVector<qint64> domainKeys; // Empty means every stream in this recording.
    QVector<LodTimeRange> ranges; // Optional sparse local reads; empty means fromNs..toNs.
    QVector<LodGapRange> gaps; // Rejection/time discontinuities force local detail reads.
};

struct LodBucket {
    qint64 variableKey=0,domainKey=0,widthNs=0;
    qint64 bucketStartNs=0,bucketEndNs=0;
    qint64 count=0,firstSequence=0,lastSequence=0;
    qint64 sourceFence=0;
    bool rawSafe=false,engineeringSafe=false,dirty=false,hasSummary=true;
    // All representatives are actual source observations, with exact typed
    // payloads and stable (sequence, logical, ordinal, domain) identities.
    Observation first,last,minRaw,maxRaw,minEngineering,maxEngineering;
};

struct LodReadResult {
    bool available=false;
    qint64 publishedUpper=0;
    // Latest fully-published snapshot not newer than request.upperSequence.
    // Callers may read only (baseUpper, request.upperSequence] from the source
    // store to include the small not-yet-indexed tail.
    qint64 baseUpper=0;
    qint64 sealedTimeFromNs=0,sealedTimeThroughNs=0;
    qint64 bucketRowsRead=0;
    qint64 elapsedNs=0;
    QString error;
    QVector<LodGapRange> storedGaps;
};

struct LodStateObservationCountRequest {
    qint64 variableKey=0,fromNs=0,toNs=0,upperSequence=0;
};

struct LodStateObservationCountResult {
    bool available=false,exactCountOnly=false;
    qint64 summaryCount=0;
    qint64 sourceCoverageUpper=0,summaryUpperSequence=0;
    qint64 timeBucketWidthNs=stateObservationCountTimeBucketNs;
    // The summary covers complete fixed time buckets wholly inside this
    // half-open interval. exactTimeRanges are the at-most-two edge ranges.
    qint64 fullTimeFromNs=0,fullTimeToExclusiveNs=0;
    QVector<ObservationTimeRange> exactTimeRanges;
    QVector<ObservationTimeRange> unsafeTimeRanges;
    qint64 rowsRead=0,sqlReadNs=0,elapsedNs=0;
    QString error;
};

QString observationLodSidecarPath(const QString& observationStorePath);

// A persistent, resumable builder. Each call reads at most maxRows persisted
// observation records. Fine open-bucket aggregates stay in the builder's
// bounded memory window; the durable cursor advances only through the complete
// source-sequence prefix represented by sealed fine buckets. Coarse open
// aggregates are checkpointed only when a fine bucket seals. Published bucket
// rows are immutable; an unsealed tail is reread after restart.
class ObservationLodBuilder {
public:
    ObservationLodBuilder(QString observationStorePath,QString session,QString fingerprint);
    ~ObservationLodBuilder();
    ObservationLodBuilder(ObservationLodBuilder&&) noexcept;
    ObservationLodBuilder& operator=(ObservationLodBuilder&&) noexcept;
    ObservationLodBuilder(const ObservationLodBuilder&)=delete;
    ObservationLodBuilder& operator=(const ObservationLodBuilder&)=delete;

    LodBuildResult buildNext(qint64 finalizedUpper,int maxRows,const std::atomic_bool& cancel,
        bool sourceStopped=false);
    qint64 publishedUpper() const;
    QString sidecarPath() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// Read-only query handle. It chooses the latest immutable generation at or
// below the frozen sequence fence and reads only the requested variable/time
// buckets. A bucket with unsafe values is returned with its safety flags so
// the plot reader can fall back to that bucket's exact observation rows.
class ObservationLodReader {
public:
    ObservationLodReader(QString observationStorePath,QString session,QString fingerprint);
    ~ObservationLodReader();
    ObservationLodReader(ObservationLodReader&&) noexcept;
    ObservationLodReader& operator=(ObservationLodReader&&) noexcept;
    ObservationLodReader(const ObservationLodReader&)=delete;
    ObservationLodReader& operator=(const ObservationLodReader&)=delete;

    LodReadResult visitBuckets(const LodReadRequest&,const std::atomic_bool& cancel,
        const std::function<bool(const LodBucket&)>& visitor);
    bool stateIndexAvailable() const;
    qint64 stateIndexUpperSequence(qint64 variableKey,StateValueMode mode=StateValueMode::Engineering) const;
    StateIndexReadResult readStateIndex(const StateIndexReadRequest&,const std::atomic_bool& cancel);
    LodStateObservationCountResult stateObservationCount(const LodStateObservationCountRequest&);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace VtmHistory
