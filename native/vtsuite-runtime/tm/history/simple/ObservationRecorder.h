#pragma once

#include "Observation.h"
#include <QElapsedTimer>
#include <array>
#include <atomic>

#include <QObject>
#include <QMutex>
#include <QWaitCondition>
#include <QHash>
#include <QJsonObject>
#include <QThread>
#include <deque>
#include <memory>

class QLockFile;
class HistoryCurrentProtocol;

namespace VtmHistory {

// The worker normally consumes decoded wire updates. When the event queue
// fills, it substitutes committed raw packets for a bounded sequence range.
// Both paths share formula state, one sidecar writer, and the same durable
// raw/packet-completion gates.
class ObservationRecorder final : public QObject
{
    Q_OBJECT
public:
    explicit ObservationRecorder(QObject* parent=nullptr);
    ~ObservationRecorder() override;

    bool start(const QString& root,const QString& session,const QString& fingerprint,
        const QVector<TelemetryDefinition>& definitions,quint64 decodeGeneration,
        QString* error=nullptr,std::shared_ptr<QLockFile> recordingFileGuard={},
        std::shared_ptr<HistoryCurrentProtocol> recoveryProtocol={});
    void setQueueLimits(qint64 bytes,int events); // before start; for deterministic overload testing
    void setWorkerDelayForTesting(int milliseconds); // runtime-adjustable; exercises derived-queue catch-up
    // Same-process history readers use the raw path to avoid competing with a
    // live recorder whose bounded derived queue needs its writer time.
    static bool backpressureActive(const QString& rawRecordingFilePath);
    void packetStarted(const TelemetryRecordToken& token,quint64 decodeGeneration,
        const QString& source,const QString& channel,qint64 receiveNs,const QString& epoch);
    void recordFrame(const TelemetryRecordToken& token,quint64 decodeGeneration,
        int logicalFrame,qint64 receiveNs,QVector<Observation> observations);
    // The live decoder has already produced these wire updates. The recorder
    // worker uses them to rebuild per-source formula state without a second decode.
    void recordDecodedFrame(const TelemetryRecordToken& token,quint64 decodeGeneration,
        int logicalFrame,qint64 receiveNs,TelemetryBatch decodedWireBatch);
    void packetProcessed(const TelemetryRecordToken& token,quint64 decodeGeneration);
    void packetDecodeRejected(const TelemetryRecordToken& token,quint64 decodeGeneration,
        const QVector<TelemetryFrameRejection>& failures);
    void rawCommitted(const QString& session,qint64 committedUpper);
    void stop();
    bool isActive() const;
    bool needsLiveWireBatch(const TelemetryRecordToken& token) const;
    QJsonObject status() const;

signals:
    void failed(const QString& message);
    void stateChanged(const QString& state);

private:
    struct Event {
        enum class Kind { PacketStarted, Frame, DecodedFrame, PacketComplete,
                          PacketRejected, RawCommitted } kind=Kind::Frame;
        TelemetryRecordToken token;
        quint64 generation=0;
        int logicalFrame=0;
        qint64 receiveNs=0;
        qint64 upper=0;
        qint64 accountedBytes=0;
        // steady_clock timestamp for queue and writer age. Receive timestamps
        // can be simulated, delayed, or use a different clock domain.
        qint64 enqueuedMonotonicNs=0;
        QString source,channel,epoch;
        Domain domain;
        QVector<Observation> observations;
        QVector<TelemetryFrameRejection> failures;
        TelemetryBatch decodedBatch;
    };

    struct SourceClockState {
        QString epoch;
        qint64 lastTimeNs=0,thresholdNs=2000000000LL;
        QVector<qint64> cadence;
        quint64 segment=0;
        bool hasPacket=false;
    };
    static QString domainIdentity(const Domain&);
    static qint64 eventBytes(const Event&);
    bool enqueue(Event event);
    void degradeQueueLocked(qint64 firstLost,const QString& reason,QString* notice);
    void updateBackpressureLocked();
    void run(QString path,QString session,QString fingerprint,
        QVector<TelemetryDefinition> definitions,QVector<Variable> variables,
        quint64 generation,std::shared_ptr<HistoryCurrentProtocol> recoveryProtocol);
    void failQueueLocked(const QString& message,QString* emitMessage);

    mutable QMutex mutex_;
    QWaitCondition ready_;
    QWaitCondition initialized_;
    std::unique_ptr<QThread> worker_;
    std::deque<Event> queue_;
    QString maintenanceError_;
    qint64 byteTriggeredCommits_=0;
    QString root_,session_,fingerprint_,rowStorePath_,error_,lastFailure_,state_=QStringLiteral("STOPPED");
    quint64 decodeGeneration_=0;
    qint64 queuedBytes_=0,peakBytes_=0;
    qint64 queuedEventBytes_=0,peakQueuedEventBytes_=0;
    qint64 pendingRawCommitBytes_=0,pendingCoverageBytes_=0,degradedFromSequence_=0;
    qint64 committedUpper_=0,processedUpper_=0,coverageUpper_=0;
    qint64 finalizedUpper_=0,rejectedPackets_=0;
    qint64 convertedRows_=0,storedRows_=0,inFlightBatchRows_=0,lastBatchRows_=0,lastBatchNs_=0;
    qint64 writtenBatches_=0,batchWriteNs_=0;
    qint64 writerLockNs_=0,maxWriterLockNs_=0,busyRetryCount_=0,writerWaitNs_=0;
    qint64 summaryBuildNs_=0,summaryWriteNs_=0;
    qint64 checkpointCount_=0,checkpointBusyCount_=0;
    qint64 checkpointLogFrames_=0,checkpointedFrames_=0;
    qint64 checkpointNoProgressCount_=0;
    qint64 checkpointTotalNs_=0,checkpointMaxNs_=0,walBytes_=0;
    QString checkpointError_;
    QString archiveError_;
    qint64 archiveBacklog_=0;
    bool writingBatch_=false;
    QElapsedTimer writeClock_;
    QJsonObject firstSqliteLock_;
    bool sqliteLockRecoveryActive_=false;
    qint64 sqliteLockRecoveryAttempts_=0,sqliteLockRecoverySuccesses_=0;
    QString sqliteLockRecoveryPhase_,sqliteLockRecoveryError_;
    QJsonObject sqliteLockRecoveryFailure_;
    int walAutoCheckpointPages_=1000;
    qint64 stateIndexEventsWritten_=0,stateIndexBlocksWritten_=0;
    qint64 stateIndexRollupsWritten_=0,stateIndexBytesWritten_=0,stateIndexBuildNs_=0;
    qint64 stateIndexAppendCalls_=0,stateIndexObservationsIndexed_=0;
    qint64 stateIndexEventPayloadReads_=0,stateIndexEventPayloadReadBytes_=0;
    qint64 stateIndexEventPayloadDecodeNs_=0,stateIndexEventPayloadEncodeNs_=0;
    qint64 stateIndexFrontierReads_=0,stateIndexFrontierWrites_=0;
    qint64 stateIndexRollupRowsRead_=0,stateIndexRollupPayloadReadBytes_=0;
    qint64 stateIndexRollupDecodeNs_=0,stateIndexRollupPayloadEncodeNs_=0;
    qint64 stateIndexRollupLookupQueries_=0,stateIndexRollupInserts_=0,stateIndexRollupUpserts_=0;
    qint64 stateIndexSqlStatements_=0,stateIndexSqlNs_=0;
    QString stateIndexError_;
    qint64 maxQueuedBytes_=64*1024*1024;
    int maxQueuedEvents_=65536;
    std::shared_ptr<std::atomic_bool> backpressureState_;
    bool backpressureLatched_=false;
    qint64 highestSeenSequence_=0,catchupFromSequence_=0,catchupCursor_=0,catchupTargetUpper_=0;
    bool catchupReturningToLive_=false;
    qint64 catchupRows_=0,catchupPackets_=0,queueOverrunCount_=0,discardedForCatchup_=0;
    QString catchupError_;
    std::atomic<int> workerDelayForTestingMs_{0};
    bool initializedOk_=false,accepting_=false,stopRequested_=false,faulted_=false,degraded_=false;
    bool stateIndexEnabled_=false;
    enum Stage { StageIdle=0,StageFormulaInit,StageApplyBatch,StageConvert,StageSort,
        StageAppend,StageCoverage,StageCommit,StageEnqueue,StageRejection,StageCheckpoint,StageCount };
    void enterStage(int stage);
    void leaveStage();
    void recordStageLatencyLocked(int stage, qint64 ns);
    QElapsedTimer stageClock_;
    int stage_=StageIdle;
    qint64 stageNs_[StageCount]={};
    qint64 stageCalls_[StageCount]={},stageMaxNs_[StageCount]={};
    std::array<std::array<qint64,32>,StageCount> stageLatencyBins_{};
    qint64 maxStallNs_=0;
    qint64 enqueuedEvents_=0,dequeuedEvents_=0,workerPackets_=0;
    qint64 batchPlanCalls_=0,batchPlanRowsVisited_=0,batchPlanNs_=0;
    qint64 batchPlanMaxNs_=0,batchPlanMaxRows_=0;
    std::array<qint64,32> batchPlanLatencyBins_{};
    qint64 activeEventEnqueuedNs_=0;
    qint64 oldestPendingEnqueuedNs_=0; // Enqueue time of the oldest accepted packet still awaiting publication.
};

} // namespace VtmHistory
