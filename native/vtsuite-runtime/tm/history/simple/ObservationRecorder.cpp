#include "ObservationRecorder.h"

#include "SimpleHistory.h"
#include "core/TelemetryManager.h"
#include "core/TelemetryStore.h"
#include "history/HistoryCacheCoordinator.h"
#include "history/HistorySql.h"

#include <QDateTime>
#include <QElapsedTimer>
#include <QDebug>
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QMap>
#include <QSaveFile>
#include <QScopeGuard>
#include <QSet>
#include <QThread>
#include <QSqlQuery>
#include <QSqlError>

#include <algorithm>
#include <bit>
#include <chrono>
#include <condition_variable>
#include <exception>
#include <functional>
#include <future>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace VtmHistory {
namespace {
constexpr qint64 maxCommitBatchRows=49152;
constexpr qint64 maxReplayPacketsPerSlice=96;
constexpr qint64 maxCommitBatchBytes=8*1024*1024;
constexpr qint64 commitIntervalMs=750;
constexpr qint64 walCheckpointMs=5000;
constexpr qint64 writerPressureHighBytes=16*1024*1024;
constexpr qint64 writerPressureLowBytes=8*1024*1024;

std::mutex writerPressureRegistryMutex;
QHash<QString,std::weak_ptr<std::atomic_bool>> writerPressureRegistry;

QString rawRecordingKey(const QString& path)
{
    QString result=HistoryCacheCoordinator::canonicalFile(path);
#ifdef Q_OS_WIN
    result=result.toCaseFolded();
#endif
    return QDir::cleanPath(result);
}

void registerWriterPressure(const QString& path,const std::shared_ptr<std::atomic_bool>& state)
{
    if(path.isEmpty()||!state)return;
    std::lock_guard<std::mutex> lock(writerPressureRegistryMutex);
    writerPressureRegistry.insert(rawRecordingKey(path),state);
}

void unregisterWriterPressure(const QString& path,const std::shared_ptr<std::atomic_bool>& state)
{
    if(path.isEmpty()||!state)return;
    std::lock_guard<std::mutex> lock(writerPressureRegistryMutex);
    const QString key=rawRecordingKey(path);
    const auto found=writerPressureRegistry.find(key);
    if(found!=writerPressureRegistry.end()) {
        const auto registered=found.value().lock();
        if(!registered||registered==state)writerPressureRegistry.erase(found);
    }
}

qint64 observationPayloadBytes(const Observation& row)
{
    // Vector capacity accounts the Observation objects; this value accounts
    // only dynamically owned payload bytes.
    return row.raw.array.capacity()+row.engineering.array.capacity();
}

qint64 rejectionBytes(const QVector<TelemetryFrameRejection>& failures)
{
    qint64 bytes=qint64(failures.capacity())*sizeof(TelemetryFrameRejection);
    for(const auto& failure:failures)
        bytes+=qint64(failure.channel.capacity()+failure.reason.capacity())*sizeof(QChar);
    return bytes;
}

QString observationPath(const QString& root,const QString& session,const QString& fingerprint)
{
    return SimpleHistory::rowObservationFile(root,session,fingerprint);
}

std::unique_ptr<ObservationStore> openObservationStore(const QString& path)
{
    return createShardedObservationStore(path);
}

// The recorder alone submits work. SQLite connection ownership (including
// destruction and the lock observer) stays on this thread. Only append can
// overlap conversion; all other operations are barriers, with no job backlog.
class ObservationWriteWorker final {
public:
    void start(std::unique_ptr<ObservationStore>& store,
               std::function<void(const HistorySql::SqlFailure&)> observeLock)
    {
        thread_=std::thread([this,&store,observeLock=std::move(observeLock)] {
            HistorySql::ScopedLockObserver observer(observeLock);
            for(;;) {
                std::packaged_task<void()> work;
                {
                    std::unique_lock lock(mutex_);
                    changed_.wait(lock,[&]{return stopping_||task_.valid();});
                    if(!task_.valid())break;
                    work=std::move(task_);
                }
                work(); // Propagate exceptions, including transient locks, via get().
            }
            store.reset();
        });
    }

    bool started() const {return thread_.joinable();}

    template<class F>
    std::future<void> submit(F&& operation)
    {
        std::packaged_task<void()> task(std::forward<F>(operation));
        auto result=task.get_future();
        {
            std::lock_guard lock(mutex_);
            if(task_.valid())throw std::logic_error("Observation writer already has a pending task");
            task_=std::move(task);
        }
        changed_.notify_one();
        return result;
    }

    template<class F>
    void call(F&& operation) {submit(std::forward<F>(operation)).get();}

    ~ObservationWriteWorker()
    {
        if(!thread_.joinable())return;
        {
            std::lock_guard lock(mutex_);
            stopping_=true;
        }
        changed_.notify_one();
        thread_.join();
    }

private:
    std::mutex mutex_;
    std::condition_variable changed_;
    std::packaged_task<void()> task_;
    bool stopping_=false;
    std::thread thread_;
};

class PassiveWalCheckpointWorker final {
public:
    using Statistics=ObservationWalCheckpointStats;

    ~PassiveWalCheckpointWorker() { stop(false); }

    void start(const QString& path,
        std::function<void(const Statistics&)> publishStats,
        std::function<void(const HistorySql::SqlFailure&)> observeLock)
    {
        publishStats_=std::move(publishStats);
        thread_=std::thread([this,path,observeLock=std::move(observeLock)] {
            HistorySql::ScopedLockObserver observer(observeLock);
            run(path);
        });
        std::unique_lock lock(mutex_);
        if(!changed_.wait_for(lock,std::chrono::seconds(5),[this]{return ready_;})) {
            lock.unlock();
            stop(false);
            HistorySql::fail(QStringLiteral("等待 WAL checkpoint 维护连接初始化超时。"));
        }
        if(!startupError_.isEmpty()) {
            const QString error=startupError_;
            lock.unlock();
            stop(false);
            HistorySql::fail(QStringLiteral("WAL checkpoint 维护连接初始化失败：%1").arg(error));
        }
    }

    void stop(bool finalCheckpoint)
    {
        if(!thread_.joinable())return;
        {
            std::lock_guard lock(mutex_);
            stopping_=true;
            finalCheckpoint_=finalCheckpoint;
        }
        changed_.notify_one();
        thread_.join();
    }

    Statistics statistics() const
    {
        std::lock_guard lock(mutex_);
        return stats_;
    }

    QString activeOperation() const
    {
        switch(activeOperation_.load(std::memory_order_relaxed)) {
        case 1: return QStringLiteral("PASSIVE");
        case 2: return QStringLiteral("RESTART");
        default: return QStringLiteral("idle");
        }
    }

private:
    void run(const QString& path)
    {
        try {
            HistorySql::Connection connection(path,false,QStringLiteral("observation_checkpoint"));
            HistorySql::sql(connection.db,QStringLiteral("PRAGMA wal_autocheckpoint=0"));
            HistorySql::sql(connection.db,QStringLiteral("PRAGMA synchronous=NORMAL"));
            // A RESTART attempt yields immediately to active writers or pinned readers.
            HistorySql::sql(connection.db,QStringLiteral("PRAGMA busy_timeout=0"));
            HistorySql::retryTransientLocks([&] {
                auto schemaProbe=HistorySql::sql(connection.db,
                    QStringLiteral("SELECT value FROM observation_metadata WHERE key='session'"));
                if(!schemaProbe.next()) {
                    if(schemaProbe.lastError().isValid())HistorySql::fail(schemaProbe.lastError(),schemaProbe,"step");
                    HistorySql::fail(QStringLiteral(
                        "WAL checkpoint maintenance connection could not read observation metadata."));
                }
            });
            {
                std::lock_guard lock(mutex_);
                ready_=true;
            }
            changed_.notify_all();

            qint64 previousLog=-1,previousCheckpointed=-1;
            int consecutiveNoProgress=0;
            for(;;) {
                bool shouldStop=false;
                {
                    std::unique_lock lock(mutex_);
                    changed_.wait_for(lock,std::chrono::milliseconds(walCheckpointMs),
                        [this]{return stopping_;});
                    shouldStop=stopping_;
                    if(shouldStop&&!finalCheckpoint_)break;
                }

                // Flush the large WAL snapshot without excluding concurrent writers.
                // Once it is backfilled, RESTART can finish the small remaining tail
                // and let the next write reuse the WAL from its beginning.
                for(int pass=0;pass<2;++pass) {
                    const bool restart=pass==1;
                    QElapsedTimer timer;timer.start();
                    qint64 busy=0,logFrames=0,checkpointedFrames=0;
                    QString failure;
                    try {
                        activeOperation_.store(pass+1,std::memory_order_relaxed);
                        const auto idle=qScopeGuard([&]{activeOperation_.store(0,std::memory_order_relaxed);});
                        auto query=HistorySql::sql(connection.db,restart
                            ?QStringLiteral("PRAGMA wal_checkpoint(RESTART)")
                            :QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"));
                        if(!query.next()) {
                            if(query.lastError().isValid())HistorySql::fail(query.lastError(),query,"step");
                            HistorySql::fail(QStringLiteral("wal_checkpoint returned no row"));
                        }
                        busy=query.value(0).toLongLong();
                        logFrames=query.value(1).toLongLong();
                        checkpointedFrames=query.value(2).toLongLong();
                        if(!busy&&(logFrames<0||checkpointedFrames<0))
                            HistorySql::fail(QStringLiteral(
                                "wal_checkpoint returned invalid frame counters (%1,%2).")
                                .arg(logFrames).arg(checkpointedFrames));
                        if(query.lastError().isValid())HistorySql::fail(query.lastError(),query,"step");
                    } catch(const std::exception& exception) {
                        failure=QString::fromUtf8(exception.what());
                    }
                    const qint64 elapsed=timer.nsecsElapsed();
                    const QFileInfo walInfo(path+QStringLiteral("-wal"));
                    const qint64 walBytes=walInfo.exists()?walInfo.size():0;
                    const bool madeProgress=checkpointedFrames>previousCheckpointed
                        ||logFrames<previousLog;
                    if(failure.isEmpty()&&logFrames>checkpointedFrames&&!madeProgress)
                        ++consecutiveNoProgress;
                    else if(madeProgress||logFrames<=checkpointedFrames)
                        consecutiveNoProgress=0;
                    {
                        std::lock_guard lock(mutex_);
                        ++stats_.calls;
                        stats_.busy+=busy;
                        stats_.logFrames=logFrames;
                        stats_.checkpointedFrames=checkpointedFrames;
                        stats_.totalNs+=elapsed;
                        stats_.maxNs=qMax(stats_.maxNs,elapsed);
                        stats_.walBytes=walBytes;
                        if(!failure.isEmpty()) {
                            stats_.error=failure;
                        } else if(walBytes>=256LL*1024*1024&&consecutiveNoProgress>=3) {
                            stats_.error=QStringLiteral(
                                "WAL checkpoint made no progress for %1 passes; WAL is %2 bytes (log=%3 checkpointed=%4).")
                                .arg(consecutiveNoProgress).arg(walBytes).arg(logFrames).arg(checkpointedFrames);
                        } else if((madeProgress||logFrames<=checkpointedFrames)
                                  &&stats_.error.startsWith(QStringLiteral("WAL checkpoint made no progress"))) {
                            stats_.error.clear();
                        }
                        if(failure.isEmpty()&&logFrames>checkpointedFrames&&!madeProgress)
                            ++stats_.noProgress;
                        else if(madeProgress&&logFrames==checkpointedFrames)
                            stats_.noProgress=0;
                    }
                    if(publishStats_)publishStats_(statistics());
                    previousLog=logFrames;
                    previousCheckpointed=checkpointedFrames;
                    if(shouldStop || !failure.isEmpty() || busy || logFrames<=0 ||
                       logFrames!=checkpointedFrames)
                        break;
                }
                if(shouldStop)break;
            }
        } catch(const std::exception& exception) {
            {
                std::lock_guard lock(mutex_);
                const QString failure=QString::fromUtf8(exception.what());
                if(!ready_)startupError_=failure;
                stats_.error=failure;
                ready_=true;
            }
            changed_.notify_all();
            if(publishStats_)publishStats_(statistics());
        }
    }

    mutable std::mutex mutex_;
    std::condition_variable changed_;
    std::thread thread_;
    bool ready_=false,finalCheckpoint_=false,stopping_=false;
    QString startupError_;
    std::atomic<int> activeOperation_{0};
    Statistics stats_;
    std::function<void(const Statistics&)> publishStats_;
};

class DerivedLockRecoveryExhausted final : public std::runtime_error
{
public:
    DerivedLockRecoveryExhausted(const HistorySql::TransientLockError& error,QString phase)
        : std::runtime_error(error.what()),phase(std::move(phase)),
          failure(static_cast<const HistorySql::SqlFailure&>(error).diagnosticJson()) {}

    QString phase;
    QJsonObject failure;
};
}

ObservationRecorder::ObservationRecorder(QObject* parent):QObject(parent) {}

bool ObservationRecorder::backpressureActive(const QString& rawRecordingFilePath)
{
    if(rawRecordingFilePath.isEmpty())return false;
    std::lock_guard<std::mutex> lock(writerPressureRegistryMutex);
    const QString key=rawRecordingKey(rawRecordingFilePath);
    auto found=writerPressureRegistry.find(key);
    if(found==writerPressureRegistry.end())return false;
    const auto state=found.value().lock();
    if(!state) {
        writerPressureRegistry.erase(found);
        return false;
    }
    return state->load(std::memory_order_acquire);
}

void ObservationRecorder::updateBackpressureLocked()
{
    const bool catchupPending=catchupFromSequence_>0
        &&catchupCursor_<catchupTargetUpper_;
    if(faulted_||state_==QStringLiteral("STOPPED")) {
        backpressureLatched_=false;
    } else if(degraded_||catchupPending||queuedBytes_>=writerPressureHighBytes
        ||qint64(queue_.size())>=qMax(1,maxQueuedEvents_/4)) {
        backpressureLatched_=true;
    } else if(queuedBytes_<=writerPressureLowBytes
        &&qint64(queue_.size())<=maxQueuedEvents_/8) {
        backpressureLatched_=false;
    }
    if(backpressureState_)backpressureState_->store(backpressureLatched_,std::memory_order_release);
}

void ObservationRecorder::setQueueLimits(qint64 bytes,int events)
{
    QMutexLocker lock(&mutex_);
    if(worker_&&worker_->isRunning())return;
    maxQueuedBytes_=qMax<qint64>(1,bytes);
    maxQueuedEvents_=qMax(1,events);
}

void ObservationRecorder::setWorkerDelayForTesting(int milliseconds)
{
    workerDelayForTestingMs_.store(qMax(0,milliseconds),std::memory_order_release);
}

ObservationRecorder::~ObservationRecorder()
{
    stop();
}

bool ObservationRecorder::start(const QString& root,const QString& session,
    const QString& fingerprint,const QVector<TelemetryDefinition>& definitions,
    quint64 decodeGeneration,QString* error,std::shared_ptr<QLockFile> recordingFileGuard,
    std::shared_ptr<HistoryCurrentProtocol> recoveryProtocol)
{
    stop();
    auto reject=[&](const QString& message) {
        {QMutexLocker lock(&mutex_);error_=message;lastFailure_=message;state_=QStringLiteral("FAILED");}
        if(error)*error=message;
        emit failed(message);
        return false;
    };
    if(root.trimmed().isEmpty()||session.trimmed().isEmpty()||fingerprint.trimmed().isEmpty()) {
        return reject(QStringLiteral("派生观测录制缺少目录、session 或解码指纹。"));
    }

    const QVector<Variable> variables=SimpleHistory::variables(definitions);
    if(variables.isEmpty()) {
        return reject(QStringLiteral("当前协议没有可登记的遥测变量。"));
    }

    QString path;
    try {path=observationPath(root,session,fingerprint);}
    catch(const std::exception& exception) {
        return reject(QString::fromUtf8(exception.what()));
    }
    const QString rawPath=QDir(QFileInfo(root).absoluteFilePath()).filePath(session+QStringLiteral(".sqlite"));
    auto pressureState=std::make_shared<std::atomic_bool>(false);

    {
        QMutexLocker lock(&mutex_);
        queue_.clear();
        root_=root;session_=session;fingerprint_=fingerprint;decodeGeneration_=decodeGeneration;
        rowStorePath_=path;
        backpressureState_=pressureState;
        error_.clear();maintenanceError_.clear();byteTriggeredCommits_=0;state_=QStringLiteral("STARTING");queuedBytes_=peakBytes_=0;
        queuedEventBytes_=peakQueuedEventBytes_=pendingRawCommitBytes_=pendingCoverageBytes_=degradedFromSequence_=0;
        committedUpper_=processedUpper_=coverageUpper_=finalizedUpper_=rejectedPackets_=0;
        convertedRows_=inFlightBatchRows_=lastBatchRows_=lastBatchNs_=0;
        storedRows_=0;
        writtenBatches_=batchWriteNs_=0;
        batchPlanCalls_=batchPlanRowsVisited_=batchPlanNs_=0;
        batchPlanMaxNs_=batchPlanMaxRows_=0;
        batchPlanLatencyBins_.fill(0);
        activeEventEnqueuedNs_=oldestPendingEnqueuedNs_=0;
        enqueuedEvents_=dequeuedEvents_=workerPackets_=0;
        writerLockNs_=maxWriterLockNs_=busyRetryCount_=writerWaitNs_=0;
        summaryBuildNs_=summaryWriteNs_=0;
        checkpointCount_=checkpointBusyCount_=checkpointLogFrames_=checkpointedFrames_=0;
        checkpointNoProgressCount_=0;
        checkpointTotalNs_=checkpointMaxNs_=walBytes_=0;
        walAutoCheckpointPages_=-1;
        checkpointError_.clear();
        archiveError_.clear();archiveBacklog_=0;writingBatch_=false;
        firstSqliteLock_={};
        sqliteLockRecoveryActive_=false;
        sqliteLockRecoveryAttempts_=sqliteLockRecoverySuccesses_=0;
        sqliteLockRecoveryPhase_.clear();sqliteLockRecoveryError_.clear();
        sqliteLockRecoveryFailure_={};
        stateIndexEventsWritten_=stateIndexBlocksWritten_=stateIndexRollupsWritten_=0;
        stateIndexBytesWritten_=stateIndexBuildNs_=0;
        stateIndexAppendCalls_=stateIndexObservationsIndexed_=0;
        stateIndexEventPayloadReads_=stateIndexEventPayloadReadBytes_=0;
        stateIndexEventPayloadDecodeNs_=stateIndexEventPayloadEncodeNs_=0;
        stateIndexFrontierReads_=stateIndexFrontierWrites_=0;
        stateIndexRollupRowsRead_=stateIndexRollupPayloadReadBytes_=0;
        stateIndexRollupDecodeNs_=stateIndexRollupPayloadEncodeNs_=0;
        stateIndexRollupLookupQueries_=stateIndexRollupInserts_=0;
        stateIndexRollupUpserts_=stateIndexSqlStatements_=stateIndexSqlNs_=0;
        stateIndexError_.clear();
        std::fill(std::begin(stageNs_),std::end(stageNs_),0);
        std::fill(std::begin(stageCalls_),std::end(stageCalls_),0);
        std::fill(std::begin(stageMaxNs_),std::end(stageMaxNs_),0);
        for(auto& histogram:stageLatencyBins_)histogram.fill(0);
        stage_=StageIdle;maxStallNs_=0;
        initializedOk_=false;accepting_=true;stopRequested_=false;faulted_=false;degraded_=false;
        highestSeenSequence_=catchupFromSequence_=catchupCursor_=catchupTargetUpper_=0;
        catchupReturningToLive_=false;
        discardedForCatchup_=catchupRows_=catchupPackets_=queueOverrunCount_=0;catchupError_.clear();
        backpressureLatched_=false;updateBackpressureLocked();
    }
    registerWriterPressure(rawPath,pressureState);
    worker_=std::unique_ptr<QThread>(QThread::create([this,path,session,fingerprint,definitions,variables,decodeGeneration,
        fileGuard=std::move(recordingFileGuard),recoveryProtocol=std::move(recoveryProtocol)]() mutable {
        const auto guard=std::move(fileGuard);
        run(path,session,fingerprint,definitions,variables,decodeGeneration,std::move(recoveryProtocol));
    }));
    worker_->start();

    QElapsedTimer timeout;timeout.start();
    QMutexLocker lock(&mutex_);
    while(state_==QStringLiteral("STARTING")) {
        const qint64 remaining=5000-timeout.elapsed();
        if(remaining<=0||!initialized_.wait(&mutex_,static_cast<unsigned long>(remaining))) {
            accepting_=false;stopRequested_=true;ready_.wakeAll();
            const QString message=QStringLiteral("等待派生观测库初始化超时。");
            if(error)*error=message;
            lock.unlock();emit failed(message);stop();return false;
        }
    }
    if(!initializedOk_) {
        const QString message=error_.isEmpty()?QStringLiteral("派生观测库初始化失败。"):error_;
        if(error)*error=message;
        lock.unlock();stop();return false;
    }
    if(error)error->clear();
    return true;
}

QString ObservationRecorder::domainIdentity(const Domain& domain)
{
    return domain.source+QChar(0x1f)+domain.channel+QChar(0x1f)+domain.clock
        +QChar(0x1f)+QString::number(domain.segment);
}

qint64 ObservationRecorder::eventBytes(const Event& event)
{
    qint64 bytes=sizeof(Event)+event.token.sessionId.size()*qsizetype(sizeof(QChar))
        +event.source.size()*qsizetype(sizeof(QChar))
        +event.channel.size()*qsizetype(sizeof(QChar))
        +event.epoch.size()*qsizetype(sizeof(QChar))
        +event.domain.source.size()*qsizetype(sizeof(QChar))
        +event.domain.channel.size()*qsizetype(sizeof(QChar))
        +event.domain.clock.size()*qsizetype(sizeof(QChar));
    bytes+=rejectionBytes(event.failures);
    bytes+=qint64(event.observations.capacity())*sizeof(Observation);
    for(const auto& row:event.observations)bytes+=observationPayloadBytes(row);
    if(event.kind==Event::Kind::DecodedFrame) {
        bytes+=event.decodedBatch.conditionApplicability.size()
            *qint64(sizeof(int)+sizeof(TelemetryApplicability));
        const auto& batch=event.decodedBatch;
        bytes+=(batch.observation.sourceId.size()+batch.observation.streamEpoch.size()
            +batch.observation.clockDomain.size()+batch.sourceChannel.size()
            +batch.rawRecord.sessionId.size())*qsizetype(sizeof(QChar));
        bytes+=qint64(batch.updates.capacity())*sizeof(TelemetryUpdate);
        for(const auto& update:batch.updates) {
            bytes+=update.rawBytes.capacity()+update.sourceRawBytes.capacity()
                +update.rawInteger.size()*qsizetype(sizeof(QChar))
                +update.logicalRawHex.size()*qsizetype(sizeof(QChar))
                +qint64(update.rawArray.capacity())*sizeof(double)
                +qint64(update.rawIntegerArray.capacity()+update.logicalRawHexArray.capacity())*sizeof(QString);
            for(const auto& value:update.rawIntegerArray)bytes+=value.size()*qsizetype(sizeof(QChar));
            for(const auto& value:update.logicalRawHexArray)bytes+=value.size()*qsizetype(sizeof(QChar));
        }
    }
    return bytes;
}

void ObservationRecorder::failQueueLocked(const QString& message,QString* emitMessage)
{
    if(faulted_)return;
    faulted_=true;accepting_=false;stopRequested_=true;state_=QStringLiteral("FAILED");error_=message;lastFailure_=message;
    queue_.clear();queuedBytes_=0;queuedEventBytes_=0;
    updateBackpressureLocked();
    if(emitMessage)*emitMessage=message;
    ready_.wakeAll();initialized_.wakeAll();
}

void ObservationRecorder::degradeQueueLocked(qint64 firstLost,const QString& reason,QString* notice)
{
    if(faulted_||degraded_)return;
    const bool entering=catchupFromSequence_==0;
    if(entering) {
        catchupFromSequence_=firstLost;
        catchupCursor_=finalizedUpper_;
        state_=QStringLiteral("CATCHING_UP");
    } else {
        // Conversion can overrun on an earlier, already dequeued packet.
        catchupFromSequence_=qMin(catchupFromSequence_,firstLost);
    }
    catchupTargetUpper_=qMax(catchupTargetUpper_,qMax(highestSeenSequence_,firstLost));
    catchupReturningToLive_=false;
    ++queueOverrunCount_;
    // The consumer releases replaced events outside mutex_. A full queue
    // therefore costs the UDP callback only a scalar high-water update.
    if(entering) {
        lastFailure_=QStringLiteral("%1，起始包 %2，已转入原始记录追赶。").arg(reason).arg(firstLost);
        error_=lastFailure_;
        if(notice)*notice=lastFailure_;
    }
    updateBackpressureLocked();
    ready_.wakeAll();
}

bool ObservationRecorder::enqueue(Event event)
{
    QElapsedTimer enqueueTimer;
    enqueueTimer.start();
    QString failure;
    {
        QMutexLocker lock(&mutex_);
        if(!accepting_||faulted_||event.token.sessionId!=session_||!event.token.isValid())return false;
        const auto latency=qScopeGuard([&]{recordStageLatencyLocked(StageEnqueue,enqueueTimer.nsecsElapsed());});
        highestSeenSequence_=qMax(highestSeenSequence_,event.token.sequence);
        if(!event.enqueuedMonotonicNs)event.enqueuedMonotonicNs=
            std::chrono::duration_cast<std::chrono::nanoseconds>(
                std::chrono::steady_clock::now().time_since_epoch()).count();
        if((event.kind==Event::Kind::PacketStarted||event.kind==Event::Kind::Frame
            ||event.kind==Event::Kind::DecodedFrame
            ||event.kind==Event::Kind::PacketComplete
            ||event.kind==Event::Kind::PacketRejected)
            &&event.generation!=decodeGeneration_) {
            failQueueLocked(QStringLiteral("解码协议代次在录制期间发生变化；已停止派生观测写入。"),&failure);
        } else if(catchupFromSequence_>0 && event.token.sequence>=catchupFromSequence_
                  && (!catchupReturningToLive_ || event.token.sequence<=catchupTargetUpper_)) {
            // Recover this packet from committed raw data. Retaining its live
            // copy would refill the queue and fragment the recovery writes.
            catchupTargetUpper_=qMax(catchupTargetUpper_,event.token.sequence);
            ready_.wakeOne();
            return true;
        } else if(event.token.sequence<=catchupCursor_) {
            // A late frame/terminal callback can arrive after raw recovery.
            return true;
        } else {
            if(event.kind==Event::Kind::Frame) {
                const bool identityMismatch=std::any_of(event.observations.cbegin(),event.observations.cend(),
                    [&](const Observation& row) {
                        return row.sequence!=event.token.sequence||row.logical!=event.logicalFrame
                            ||row.variable<0||row.ordinal<0;
                    });
                if(identityMismatch) {
                    failQueueLocked(QStringLiteral("派生样本身份与其原始报文 token 不一致。"),&failure);
                }
            } else if(event.kind==Event::Kind::DecodedFrame
                &&(!event.decodedBatch.rawRecord.isValid()
                    ||event.decodedBatch.rawRecord!=event.token
                    ||event.decodedBatch.logicalFrameOrdinal!=event.logicalFrame
                    ||event.decodedBatch.decodeGeneration!=event.generation)) {
                failQueueLocked(QStringLiteral("已解码帧身份与其原始报文 token 不一致。"),&failure);
            }
            if(failure.isEmpty()) {
                event.accountedBytes=eventBytes(event);
                // Leave working space for the replay packet while retaining future live events.
                const qint64 replayReserve=catchupFromSequence_>0
                    ?qMin<qint64>(8LL*1024*1024,maxQueuedBytes_/2):0;
                const qint64 liveBudget=maxQueuedBytes_-replayReserve;
                if(int(queue_.size())>=maxQueuedEvents_||event.accountedBytes>liveBudget
                    ||queuedBytes_>liveBudget-event.accountedBytes) {
                    degradeQueueLocked(event.token.sequence,QStringLiteral("派生观测入队达到容量"),&failure);
                } else {
                    queuedBytes_+=event.accountedBytes;peakBytes_=qMax(peakBytes_,queuedBytes_);
                    queuedEventBytes_+=event.accountedBytes;
                    peakQueuedEventBytes_=qMax(peakQueuedEventBytes_,queuedEventBytes_);
                    ++enqueuedEvents_;
                    queue_.push_back(std::move(event));
                    updateBackpressureLocked();
                    ready_.wakeOne();
                }
            }
        }
    }
    if(!failure.isEmpty())emit failed(failure);
    return failure.isEmpty();
}

void ObservationRecorder::packetStarted(const TelemetryRecordToken& token,
    quint64 decodeGeneration,const QString& source,const QString& channel,
    qint64 receiveNs,const QString& epoch)
{
    Event event;event.kind=Event::Kind::PacketStarted;event.token=token;
    event.generation=decodeGeneration;event.source=source;event.channel=channel;
    event.receiveNs=receiveNs;event.epoch=epoch;enqueue(std::move(event));
}

void ObservationRecorder::recordFrame(const TelemetryRecordToken& token,
    quint64 decodeGeneration,int logicalFrame,qint64 receiveNs,
    QVector<Observation> observations)
{
    if(observations.isEmpty())return;
    Event event;event.kind=Event::Kind::Frame;event.token=token;event.generation=decodeGeneration;
    event.logicalFrame=logicalFrame;event.receiveNs=receiveNs;event.observations=std::move(observations);
    enqueue(std::move(event));
}

void ObservationRecorder::recordDecodedFrame(const TelemetryRecordToken& token,
    quint64 decodeGeneration,int logicalFrame,qint64 receiveNs,TelemetryBatch decodedWireBatch)
{
    Event event;event.kind=Event::Kind::DecodedFrame;event.token=token;
    event.generation=decodeGeneration;event.logicalFrame=logicalFrame;event.receiveNs=receiveNs;
    event.decodedBatch=std::move(decodedWireBatch);enqueue(std::move(event));
}

void ObservationRecorder::packetProcessed(const TelemetryRecordToken& token,quint64 decodeGeneration)
{
    Event event;event.kind=Event::Kind::PacketComplete;event.token=token;
    event.generation=decodeGeneration;enqueue(std::move(event));
}

void ObservationRecorder::packetDecodeRejected(const TelemetryRecordToken& token,
    quint64 decodeGeneration,const QVector<TelemetryFrameRejection>& failures)
{
    Event event;event.kind=Event::Kind::PacketRejected;event.token=token;
    event.failures=failures;
    event.generation=decodeGeneration;enqueue(std::move(event));
}

void ObservationRecorder::rawCommitted(const QString& session,qint64 committedUpper)
{
    if(session.isEmpty()||committedUpper<1)return;
    {
        QMutexLocker lock(&mutex_);
        if(session!=session_)return;
        committedUpper_=qMax(committedUpper_,committedUpper);
        if(!faulted_)ready_.wakeOne();
    }
}

void ObservationRecorder::stop()
{
    QThread* thread=nullptr;
    QString rawPath;
    std::shared_ptr<std::atomic_bool> pressureState;
    {
        QMutexLocker lock(&mutex_);
        accepting_=false;stopRequested_=true;ready_.wakeAll();thread=worker_.get();
        if(!root_.isEmpty()&&!session_.isEmpty())rawPath=QDir(QFileInfo(root_).absoluteFilePath()).filePath(session_+QStringLiteral(".sqlite"));
        pressureState=backpressureState_;
    }
    if(thread)thread->wait();
    worker_.reset();
    {
        QMutexLocker lock(&mutex_);
        if(state_!=QStringLiteral("FAILED")&&state_!=QStringLiteral("DEGRADED"))
            state_=QStringLiteral("STOPPED");
        if(pressureState)pressureState->store(false,std::memory_order_release);
        backpressureLatched_=false;
    }
    unregisterWriterPressure(rawPath,pressureState);
}

bool ObservationRecorder::isActive() const
{
    QMutexLocker lock(&mutex_);return state_==QStringLiteral("STARTING")||state_==QStringLiteral("RECORDING")
        ||state_==QStringLiteral("CATCHING_UP");
}

bool ObservationRecorder::needsLiveWireBatch(const TelemetryRecordToken& token) const
{
    QMutexLocker lock(&mutex_);
    return accepting_ && !faulted_ && token.isValid() && token.sessionId==session_
        && (!catchupFromSequence_ || catchupReturningToLive_)
        && token.sequence>catchupTargetUpper_ && token.sequence>catchupCursor_;
}

void ObservationRecorder::enterStage(int stage)
{
    QMutexLocker lock(&mutex_);
    stage_=stage;
    stageClock_.start();
}

void ObservationRecorder::leaveStage()
{
    QMutexLocker lock(&mutex_);
    if(stage_==StageIdle)return;
    const qint64 ns=stageClock_.nsecsElapsed();
    recordStageLatencyLocked(stage_,ns);
    if(ns>maxStallNs_)maxStallNs_=ns;
    stage_=StageIdle;
}

void ObservationRecorder::recordStageLatencyLocked(int stage,qint64 ns)
{
    stageNs_[stage]+=ns;
    ++stageCalls_[stage];
    stageMaxNs_[stage]=qMax(stageMaxNs_[stage],ns);
    const int bin=qBound(0,int(std::bit_width(quint64(qMax<qint64>(1,ns))))-1,31);
    ++stageLatencyBins_[stage][size_t(bin)];
}

QJsonObject ObservationRecorder::status() const
{
    QMutexLocker lock(&mutex_);
    const qint64 now=std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    const qint64 queuedAge=queue_.empty()?0:
        qMax<qint64>(0,(now-queue_.front().enqueuedMonotonicNs)/1000000);
    const auto percentileNs=[&](int percent) {
        qint64 count=0;
        for (qint64 bin:batchPlanLatencyBins_) count+=bin;
        if (!count) return qint64(0);
        const qint64 target=(count*percent+99)/100;
        qint64 cumulative=0;
        for (size_t index=0;index<batchPlanLatencyBins_.size();++index) {
            cumulative+=batchPlanLatencyBins_[index];
            if (cumulative>=target)
                return index+1==batchPlanLatencyBins_.size()?batchPlanMaxNs_:qint64(1)<<(index+1);
        }
        return batchPlanMaxNs_;
    };
    QJsonArray planLatencyHistogram;
    for (size_t index=0;index<batchPlanLatencyBins_.size();++index)
        if (batchPlanLatencyBins_[index])
            planLatencyHistogram.append(QJsonArray{qint64(1)<<index,
                index+1==batchPlanLatencyBins_.size()?batchPlanMaxNs_:qint64(1)<<(index+1),batchPlanLatencyBins_[index]});
    const auto stagePercentileNs=[&](int stage,int percent) {
        const auto& bins=stageLatencyBins_[stage];
        qint64 count=0;
        for(qint64 bin:bins)count+=bin;
        if(!count)return qint64(0);
        const qint64 target=(count*percent+99)/100;
        qint64 cumulative=0;
        for(size_t index=0;index<bins.size();++index) {
            cumulative+=bins[index];
            if(cumulative>=target)return index+1==bins.size()?stageMaxNs_[stage]:qint64(1)<<(index+1);
        }
        return stageMaxNs_[stage];
    };
    QJsonObject stageLatency;
    const auto addStage=[&](int stage,const QString& name) {
        stageLatency.insert(name,QJsonObject{
            {"calls",QString::number(stageCalls_[stage])},
            {"total_ns",QString::number(stageNs_[stage])},
            {"average_ns",QString::number(stageCalls_[stage]?stageNs_[stage]/stageCalls_[stage]:0)},
            {"p95_upper_ns",QString::number(stagePercentileNs(stage,95))},
            {"p99_upper_ns",QString::number(stagePercentileNs(stage,99))},
            {"max_ns",QString::number(stageMaxNs_[stage])}});
    };
    addStage(StageFormulaInit,QStringLiteral("formula_init"));
    addStage(StageEnqueue,QStringLiteral("enqueue_including_lock"));
    addStage(StageApplyBatch,QStringLiteral("formula_apply"));
    addStage(StageConvert,QStringLiteral("observation_convert"));
    addStage(StageSort,QStringLiteral("sort"));
    addStage(StageAppend,QStringLiteral("sqlite_append"));
    addStage(StageCoverage,QStringLiteral("coverage"));
    addStage(StageRejection,QStringLiteral("rejection"));
    addStage(StageCheckpoint,QStringLiteral("checkpoint"));
    addStage(StageCommit,QStringLiteral("commit"));
    return {{QStringLiteral("state"),state_},{QStringLiteral("session_id"),session_},
        {QStringLiteral("row_store_path"),rowStorePath_},
        {QStringLiteral("error"),error_},{QStringLiteral("last_failure"),lastFailure_},
        {QStringLiteral("maintenance_error"),maintenanceError_},
        {QStringLiteral("byte_triggered_commits"),QString::number(byteTriggeredCommits_)},
        {QStringLiteral("committed_upper"),QString::number(committedUpper_)},
        {QStringLiteral("processed_upper"),QString::number(processedUpper_)},
        {QStringLiteral("finalized_upper"),QString::number(finalizedUpper_)},
        {QStringLiteral("rejected_packets"),QString::number(rejectedPackets_)},
        {QStringLiteral("coverage_upper"),QString::number(coverageUpper_)},
        {QStringLiteral("converted_rows"),QString::number(convertedRows_)},
        {QStringLiteral("stored_rows"),QString::number(storedRows_)},
        {QStringLiteral("in_flight_batch_rows"),QString::number(inFlightBatchRows_)},
        {QStringLiteral("last_batch_rows"),QString::number(lastBatchRows_)},
        {QStringLiteral("last_batch_ns"),QString::number(lastBatchNs_)},
        {QStringLiteral("written_batches"),QString::number(writtenBatches_)},
        {QStringLiteral("batch_write_ns"),QString::number(batchWriteNs_)},
        {QStringLiteral("sqlite_writer_lock_ns"),QString::number(writerLockNs_)},
        {QStringLiteral("sqlite_writer_wait_ns"),QString::number(writerWaitNs_)},
        {QStringLiteral("sqlite_writer_lock_max_ns"),QString::number(maxWriterLockNs_)},
        {QStringLiteral("sqlite_busy_retry_count"),QString::number(busyRetryCount_)},
        {QStringLiteral("sqlite_summary_build_ns"),QString::number(summaryBuildNs_)},
        {QStringLiteral("sqlite_summary_write_ns"),QString::number(summaryWriteNs_)},
        {QStringLiteral("checkpoint_count"),QString::number(checkpointCount_)},
        {QStringLiteral("checkpoint_busy_count"),QString::number(checkpointBusyCount_)},
        {QStringLiteral("checkpoint_log_frames"),QString::number(checkpointLogFrames_)},
        {QStringLiteral("checkpointed_frames"),QString::number(checkpointedFrames_)},
        {QStringLiteral("checkpoint_no_progress_count"),QString::number(checkpointNoProgressCount_)},
        {QStringLiteral("checkpoint_total_ns"),QString::number(checkpointTotalNs_)},
        {QStringLiteral("checkpoint_max_ns"),QString::number(checkpointMaxNs_)},
        {QStringLiteral("checkpoint_error"),checkpointError_},
        {QStringLiteral("archive_error"),archiveError_},
        {QStringLiteral("archive_backlog"),QString::number(archiveBacklog_)},
        {QStringLiteral("first_sqlite_lock"),firstSqliteLock_},
        {QStringLiteral("sqlite_lock_recovery_active"),sqliteLockRecoveryActive_},
        {QStringLiteral("sqlite_lock_recovery_attempts"),QString::number(sqliteLockRecoveryAttempts_)},
        {QStringLiteral("sqlite_lock_recovery_successes"),QString::number(sqliteLockRecoverySuccesses_)},
        {QStringLiteral("sqlite_lock_recovery_phase"),sqliteLockRecoveryPhase_},
        {QStringLiteral("sqlite_lock_recovery_error"),sqliteLockRecoveryError_},
        {QStringLiteral("sqlite_lock_recovery_failure"),sqliteLockRecoveryFailure_},
        {QStringLiteral("wal_bytes"),QString::number(walBytes_)},
        {QStringLiteral("wal_autocheckpoint_pages"),QString::number(walAutoCheckpointPages_)},
        {QStringLiteral("state_index_enabled"),stateIndexEnabled_},
        {QStringLiteral("stage"),writingBatch_?StageAppend:stage_},
        {QStringLiteral("stage_ms"),QString::number(writingBatch_?writeClock_.nsecsElapsed()/1000000:
            (stage_==StageIdle?qint64(0):stageClock_.nsecsElapsed()/1000000))},
        {QStringLiteral("max_stall_ms"),QString::number(maxStallNs_/1000000)},
        {QStringLiteral("stage_formula_init_ns"),QString::number(stageNs_[StageFormulaInit])},
        {QStringLiteral("stage_apply_batch_ns"),QString::number(stageNs_[StageApplyBatch])},
        {QStringLiteral("stage_convert_ns"),QString::number(stageNs_[StageConvert])},
        {QStringLiteral("stage_sort_ns"),QString::number(stageNs_[StageSort])},
        {QStringLiteral("stage_append_ns"),QString::number(stageNs_[StageAppend])},
        {QStringLiteral("stage_coverage_ns"),QString::number(stageNs_[StageCoverage])},
        {QStringLiteral("stage_latency"),stageLatency},
        {QStringLiteral("enqueued_events"),QString::number(enqueuedEvents_)},
        {QStringLiteral("queued_events"),QString::number(queue_.size())},
        {QStringLiteral("dequeued_events"),QString::number(dequeuedEvents_)},
        {QStringLiteral("live_events_replaced_by_raw"),QString::number(discardedForCatchup_)},
        {QStringLiteral("worker_packets"),QString::number(workerPackets_)},
        {QStringLiteral("batch_plan_calls"),QString::number(batchPlanCalls_)},
        {QStringLiteral("batch_plan_rows_visited"),QString::number(batchPlanRowsVisited_)},
        {QStringLiteral("batch_plan_ns"),QString::number(batchPlanNs_)},
        {QStringLiteral("batch_plan_max_ns"),QString::number(batchPlanMaxNs_)},
        {QStringLiteral("batch_plan_p95_upper_ns"),QString::number(percentileNs(95))},
        {QStringLiteral("batch_plan_p99_upper_ns"),QString::number(percentileNs(99))},
        {QStringLiteral("batch_plan_max_rows_visited"),QString::number(batchPlanMaxRows_)},
        {QStringLiteral("batch_plan_latency_histogram_ns"),planLatencyHistogram},
        {QStringLiteral("queued_event_oldest_age_ms"),QString::number(queuedAge)},
        {QStringLiteral("writer_event_oldest_age_ms"),QString::number(
            activeEventEnqueuedNs_?qMax<qint64>(0,(now-activeEventEnqueuedNs_)/1000000):0)},
        {QStringLiteral("pending_oldest_age_ms"),QString::number(
            oldestPendingEnqueuedNs_?qMax<qint64>(0,(now-oldestPendingEnqueuedNs_)/1000000):0)},
        {QStringLiteral("state_index_error"),stateIndexError_},
        {QStringLiteral("state_index_events_written"),QString::number(stateIndexEventsWritten_)},
        {QStringLiteral("state_index_blocks_written"),QString::number(stateIndexBlocksWritten_)},
        {QStringLiteral("state_index_rollups_written"),QString::number(stateIndexRollupsWritten_)},
        {QStringLiteral("state_index_payload_bytes_written"),QString::number(stateIndexBytesWritten_)},
        {QStringLiteral("state_index_build_ns"),QString::number(stateIndexBuildNs_)},
        {QStringLiteral("state_index_append_calls"),QString::number(stateIndexAppendCalls_)},
        {QStringLiteral("state_index_observations_indexed"),QString::number(stateIndexObservationsIndexed_)},
        {QStringLiteral("state_index_event_payload_reads"),QString::number(stateIndexEventPayloadReads_)},
        {QStringLiteral("state_index_event_payload_read_bytes"),QString::number(stateIndexEventPayloadReadBytes_)},
        {QStringLiteral("state_index_event_payload_decode_ns"),QString::number(stateIndexEventPayloadDecodeNs_)},
        {QStringLiteral("state_index_event_payload_encode_ns"),QString::number(stateIndexEventPayloadEncodeNs_)},
        {QStringLiteral("state_index_frontier_reads"),QString::number(stateIndexFrontierReads_)},
        {QStringLiteral("state_index_frontier_writes"),QString::number(stateIndexFrontierWrites_)},
        {QStringLiteral("state_index_rollup_rows_read"),QString::number(stateIndexRollupRowsRead_)},
        {QStringLiteral("state_index_rollup_payload_read_bytes"),QString::number(stateIndexRollupPayloadReadBytes_)},
        {QStringLiteral("state_index_rollup_decode_ns"),QString::number(stateIndexRollupDecodeNs_)},
        {QStringLiteral("state_index_rollup_payload_encode_ns"),QString::number(stateIndexRollupPayloadEncodeNs_)},
        {QStringLiteral("state_index_rollup_lookup_queries"),QString::number(stateIndexRollupLookupQueries_)},
        {QStringLiteral("state_index_rollup_inserts"),QString::number(stateIndexRollupInserts_)},
        {QStringLiteral("state_index_rollup_upserts"),QString::number(stateIndexRollupUpserts_)},
        {QStringLiteral("state_index_sql_statements"),QString::number(stateIndexSqlStatements_)},
        {QStringLiteral("state_index_sql_ns"),QString::number(stateIndexSqlNs_)},
        {QStringLiteral("queued_bytes"),QString::number(queuedBytes_)},
        {QStringLiteral("peak_queued_bytes"),QString::number(peakBytes_)},
        {QStringLiteral("queued_unprocessed_bytes"),QString::number(queuedEventBytes_)},
        {QStringLiteral("peak_queued_unprocessed_bytes"),QString::number(peakQueuedEventBytes_)},
        {QStringLiteral("pending_raw_commit_bytes"),QString::number(pendingRawCommitBytes_)},
        {QStringLiteral("awaiting_raw_commit_packets"),QString::number(
            qMax<qint64>(0,processedUpper_-committedUpper_))},
        {QStringLiteral("uncovered_committed_packets"),QString::number(
            qMax<qint64>(0,committedUpper_-finalizedUpper_+rejectedPackets_))},
        {QStringLiteral("pending_coverage_bytes"),QString::number(pendingCoverageBytes_)},
        {QStringLiteral("degraded_from_sequence"),degradedFromSequence_>0
            ?QString::number(degradedFromSequence_):QString()},
        {QStringLiteral("writer_backpressure_active"),backpressureLatched_},
        {QStringLiteral("writer_backpressure_high_bytes"),QString::number(writerPressureHighBytes)},
        {QStringLiteral("writer_backpressure_low_bytes"),QString::number(writerPressureLowBytes)},
        {QStringLiteral("catchup_active"),state_==QStringLiteral("CATCHING_UP")},
        {QStringLiteral("unfinalized_committed_packets"),QString::number(qMax<qint64>(0,committedUpper_-finalizedUpper_))},
        {QStringLiteral("catchup_from_sequence"),catchupFromSequence_>0?QString::number(catchupFromSequence_):QString()},
        {QStringLiteral("catchup_cursor"),QString::number(catchupCursor_)},
        {QStringLiteral("catchup_target_upper"),QString::number(catchupTargetUpper_)},
        {QStringLiteral("catchup_rows"),QString::number(catchupRows_)},
        {QStringLiteral("catchup_packets"),QString::number(catchupPackets_)},
        {QStringLiteral("catchup_error"),catchupError_},
        {QStringLiteral("queue_overrun_count"),QString::number(queueOverrunCount_)}};
}

void ObservationRecorder::run(QString path,QString session,QString fingerprint,
    QVector<TelemetryDefinition> definitions,QVector<Variable> variables,
    quint64 generation,std::shared_ptr<HistoryCurrentProtocol> recoveryProtocol)
{
    const quint64 recoveryProtocolGeneration=recoveryProtocol?recoveryProtocol->generation():generation;
    std::unique_ptr<ObservationStore> store;
    PassiveWalCheckpointWorker checkpointWorker;
    const QString diagnosticPath=path+QStringLiteral(".lock-diagnostic.json");
    const auto observeLock=[this,session,path,diagnosticPath,&checkpointWorker](const HistorySql::SqlFailure& failure) {
        QJsonObject snapshot;
        {
            QMutexLocker lock(&mutex_);
            if(!firstSqliteLock_.isEmpty())return;
            snapshot=failure.diagnosticJson();
            snapshot.insert(QStringLiteral("utc"),QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
            snapshot.insert(QStringLiteral("session_id"),session);
            snapshot.insert(QStringLiteral("thread_id"),QString::number(quintptr(QThread::currentThreadId())));
            snapshot.insert(QStringLiteral("observation_path"),path);
            snapshot.insert(QStringLiteral("recording_state"),state_);
            snapshot.insert(QStringLiteral("recording_stage"),writingBatch_?StageAppend:stage_);
            snapshot.insert(QStringLiteral("queue_events"),qint64(queue_.size()));
            snapshot.insert(QStringLiteral("queued_bytes"),QString::number(queuedBytes_));
            snapshot.insert(QStringLiteral("in_flight_batch_rows"),QString::number(inFlightBatchRows_));
            snapshot.insert(QStringLiteral("processed_upper"),QString::number(processedUpper_));
            snapshot.insert(QStringLiteral("raw_committed_upper"),QString::number(committedUpper_));
            snapshot.insert(QStringLiteral("finalized_upper"),QString::number(finalizedUpper_));
            snapshot.insert(QStringLiteral("coverage_upper"),QString::number(coverageUpper_));
            snapshot.insert(QStringLiteral("checkpoint_log_frames"),QString::number(checkpointLogFrames_));
            snapshot.insert(QStringLiteral("checkpointed_frames"),QString::number(checkpointedFrames_));
            snapshot.insert(QStringLiteral("checkpoint_busy_count"),QString::number(checkpointBusyCount_));
            snapshot.insert(QStringLiteral("checkpoint_error"),checkpointError_);
            snapshot.insert(QStringLiteral("checkpoint_active_operation"),checkpointWorker.activeOperation());
            firstSqliteLock_=snapshot;
        }
        // Keep the failure callback free of disk I/O while SQLite still holds
        // transaction locks. The event owns its snapshot across session changes.
        QMetaObject::invokeMethod(this,[snapshot,diagnosticPath] {
            QSaveFile file(diagnosticPath);
            const QByteArray json=QJsonDocument(snapshot).toJson();
            if(!file.open(QIODevice::WriteOnly)||file.write(json)!=json.size()||!file.commit())
                qWarning().noquote()<<"SQLite lock diagnostic:"<<file.errorString()<<json.trimmed();
        },Qt::QueuedConnection);
    };
    HistorySql::ScopedLockObserver lockObserver(observeLock);
    ObservationWriteWorker writer;
    const auto readWriteStats=[&] {
        WriteStats totals{};
        if(writer.started())writer.call([&] {
            if(!store)return;
            totals=store->statistics();
            const auto error=store->archiveError();
            const auto backlog=store->archiveBacklog();
            QMutexLocker lock(&mutex_);
            archiveError_=error;
            archiveBacklog_=backlog;
        });
        return totals;
    };
    try {
        const QString sidecarDirectory=QFileInfo(path).absolutePath();
        if(!QDir().mkpath(sidecarDirectory))
            HistorySql::fail(QStringLiteral("无法创建观测数据库目录：%1").arg(sidecarDirectory));
        // Writable row stores own the sidecar writer lease and release it only
        // after their SQLite connection closes.
        writer.start(store,observeLock);
        writer.call([&] {
            store=openObservationStore(path);
            store->initialize(session,fingerprint,variables,{});
            store->setWalAutoCheckpointPages(0);
        });
        const auto publishCheckpointStats=[this](const ObservationWalCheckpointStats& walStats) {
            QMutexLocker lock(&mutex_);
            checkpointCount_=walStats.calls;
            checkpointBusyCount_=walStats.busy;
            checkpointLogFrames_=walStats.logFrames;
            checkpointedFrames_=walStats.checkpointedFrames;
            checkpointNoProgressCount_=walStats.noProgress;
            checkpointTotalNs_=walStats.totalNs;
            checkpointMaxNs_=walStats.maxNs;
            walBytes_=walStats.walBytes;
            checkpointError_=walStats.error;
        };
        checkpointWorker.start(path,publishCheckpointStats,observeLock);
        {QMutexLocker lock(&mutex_);walAutoCheckpointPages_=0;}
        struct FormulaContext {
            explicit FormulaContext(const QVector<TelemetryDefinition>& definitions)
            {
                QString error;QStringList formulaErrors;
                if(!telemetry.initialize(definitions,&error)
                    ||!manager.configureFormulas(&formulaErrors)) {
                    if(error.isEmpty())error=formulaErrors.join(QLatin1Char('\n'));
                    HistorySql::fail(error);
                }
                QObject::connect(&manager,&TelemetryManager::batchAppliedDetailed,&manager,
                    [this](const TelemetryBatch& batch,qint64){effective=batch;},Qt::DirectConnection);
            }
            TelemetryStore telemetry;
            TelemetryManager manager{&telemetry};
            TelemetryBatch effective;
            qint64 domainKey=-1;
        };
        const auto publishWriteStats=[&] {
            const auto stats=readWriteStats();
            QMutexLocker lock(&mutex_);
            storedRows_=stats.observations;
            writtenBatches_=stats.batches;
            batchWriteNs_=stats.writeNs;
            writerLockNs_=stats.writerLockNs;
            writerWaitNs_=stats.writerWaitNs;
            maxWriterLockNs_=stats.maxWriterLockNs;
            busyRetryCount_=stats.busyRetryCount;
            summaryBuildNs_=stats.summaryBuildNs;
            summaryWriteNs_=stats.summaryWriteNs;
        };
        const auto retryOnWriter=[this](const QString& phase,const auto& operation) {
            try {
                operation();
                return;
            } catch(const HistorySql::TransientLockError& first) {
                const auto firstFailure=static_cast<const HistorySql::SqlFailure&>(first).diagnosticJson();
                {
                    QMutexLocker lock(&mutex_);
                    sqliteLockRecoveryActive_=true;
                    sqliteLockRecoveryPhase_=phase;
                    sqliteLockRecoveryError_=QString::fromUtf8(first.what());
                    sqliteLockRecoveryFailure_=firstFailure;
                    ++sqliteLockRecoveryAttempts_;
                }
            }
            try {
                // RowObservationStore already performs its normal 5 second
                // SQLite wait and two whole-transaction retries. This one
                // additional whole-operation replay is bounded to one window.
                operation();
            } catch(const HistorySql::TransientLockError& exhausted) {
                QJsonObject failure=static_cast<const HistorySql::SqlFailure&>(exhausted).diagnosticJson();
                failure.insert(QStringLiteral("recovery_phase"),phase);
                {
                    QMutexLocker lock(&mutex_);
                    sqliteLockRecoveryActive_=false;
                    sqliteLockRecoveryPhase_=phase;
                    sqliteLockRecoveryError_=QString::fromUtf8(exhausted.what());
                    sqliteLockRecoveryFailure_=failure;
                }
                throw DerivedLockRecoveryExhausted(exhausted,phase);
            } catch(...) {
                QMutexLocker lock(&mutex_);
                sqliteLockRecoveryActive_=false;
                throw;
            }
            {
                QMutexLocker lock(&mutex_);
                sqliteLockRecoveryActive_=false;
                ++sqliteLockRecoverySuccesses_;
            }
        };
        std::future<void> inFlight;
        const auto retryDerivedStoreOperation=[&](const QString& phase,const auto& operation) {
            writer.call([&]{retryOnWriter(phase,operation);});
        };
        QHash<QString,qint64> domainKeys;
        QVector<Domain> initialDomains;
        retryDerivedStoreOperation(QStringLiteral("load_domains"),[&]{initialDomains=store->domains();});
        for(const auto& domain:initialDomains)
            domainKeys.insert(domainIdentity(domain),domain.key);
        {
            QMutexLocker lock(&mutex_);
            if(session_!=session||fingerprint_!=fingerprint)HistorySql::fail("recorder session changed during initialization");
            stateIndexEnabled_=false;
            initializedOk_=true;state_=QStringLiteral("RECORDING");initialized_.wakeAll();
        }
        emit stateChanged(QStringLiteral("RECORDING"));

        QMap<qint64,QVector<Observation>> pendingRows;
        QMap<qint64,qint64> pendingBytesBySequence;
        QMap<qint64,QVector<TelemetryFrameRejection>> pendingRejections;
        QMap<qint64,qint64> pendingSinceNs;
        QSet<qint64> completedOutOfOrder;
        QHash<qint64,Domain> domainBySequence;
        QHash<QString,SourceClockState> sourceClocks;
        qint64 processedUpper=0,committedUpper=0,finalizedUpper=0;
        qint64 pendingObservationCount=0;
        QSet<qint64> persistedDomains;
        for(const auto& domain:initialDomains)persistedDomains.insert(domain.key);
        QHash<QString,qint64> variableKeys;
        for(const auto& variable:variables)variableKeys.insert(variable.id,variable.key);
        std::map<QString,std::unique_ptr<FormulaContext>> formulaContexts;
        struct BatchSegment {
            qint64 sequence=0,rows=0,payloadBytes=0;
        };
        struct BatchPlan {
            // pendingRows is already ordered. Keep one compact entry per
            // sequence rather than two per-row tree lookups.
            QVector<BatchSegment> segments;
            qint64 rows=0,bytes=0;
            bool full=false;
        };
        // With small configured budgets, leave room for queued events and
        // conversion while this batch waits for its normal commit interval.
        const qint64 batchByteLimit=qMax<qint64>(1,qMin(maxCommitBatchBytes,maxQueuedBytes_/4));
        QElapsedTimer lastBatchTimer;lastBatchTimer.start();
        QElapsedTimer batchPlanPublishTimer;batchPlanPublishTimer.start();
        qint64 batchPlanCalls=0,batchPlanRowsVisited=0,batchPlanNs=0;
        qint64 batchPlanMaxNs=0,batchPlanMaxRows=0;
        std::array<qint64,32> batchPlanLatencyBins{};
        auto makeBatchPlan=[&](qint64 ready) {
            QElapsedTimer timer;timer.start();
            BatchPlan plan;
            qint64 visited=0;
            const auto finish=[&] {
                const qint64 elapsed=timer.nsecsElapsed();
                ++batchPlanCalls;
                batchPlanRowsVisited+=visited;
                batchPlanNs+=elapsed;
                batchPlanMaxNs=qMax(batchPlanMaxNs,elapsed);
                batchPlanMaxRows=qMax(batchPlanMaxRows,visited);
                const int latencyBin=qBound(0,int(std::bit_width(quint64(qMax<qint64>(1,elapsed))))-1,31);
                ++batchPlanLatencyBins[size_t(latencyBin)];
                return plan;
            };
            for(auto it=pendingRows.upperBound(finalizedUpper);
                it!=pendingRows.cend()&&it.key()<=ready;++it) {
                const QVector<Observation>& rows=it.value();
                if(rows.isEmpty())continue;
                const qint64 sequence=it.key();
                for(const auto& row:rows) {
                    ++visited;
                    const qint64 payloadBytes=observationPayloadBytes(row);
                    const qint64 rowBytes=qint64(sizeof(Observation))+payloadBytes;
                    if(plan.rows>0&&(plan.rows>=maxCommitBatchRows
                        ||rowBytes>batchByteLimit-plan.bytes)) {
                        plan.full=true;
                        return finish();
                    }
                    ++plan.rows;plan.bytes+=rowBytes;
                    if(plan.segments.isEmpty()||plan.segments.last().sequence!=sequence)
                        plan.segments.append(BatchSegment{sequence,0,0});
                    auto& segment=plan.segments.last();
                    ++segment.rows;
                    segment.payloadBytes+=payloadBytes;
                    if(plan.rows>=maxCommitBatchRows||plan.bytes>=batchByteLimit) {
                        plan.full=true;
                        return finish();
                    }
                }
            }
            return finish();
        };
        const auto coverageTarget=[&](qint64 ready) {
            if(ready<=finalizedUpper)return finalizedUpper;
            for(auto it=pendingRows.upperBound(finalizedUpper);
                it!=pendingRows.cend()&&it.key()<=ready;++it) {
                if(!it.value().isEmpty())return qMax(finalizedUpper,it.key()-1);
            }
            return ready;
        };
        const qint64 minimumFullBatchBytes=qMin(batchByteLimit,maxCommitBatchRows*qint64(sizeof(Observation)));
        // The worker retains immutable QVector snapshots, not copies of their
        // Observation buffers. Keep the original charges and rows until commit.
        // On unwind, finish the operation before releasing its captures.
        BatchPlan activePlan;
        const auto drainOnExit=qScopeGuard([&] { if(inFlight.valid())inFlight.wait(); });
        const auto finishBatch=[&] {
            if(!inFlight.valid())return;
            inFlight.get();
            const auto& plan=activePlan;
            for(const auto& segment:std::as_const(plan.segments)) {
                auto rows=pendingRows.find(segment.sequence);
                if(rows==pendingRows.end()||rows.value().size()<segment.rows)
                    HistorySql::fail(QStringLiteral("已提交观测批次对应的队列行不存在。"));
                const qint64 oldCapacity=rows.value().capacity();
                rows.value().remove(0,int(segment.rows));
                rows.value().squeeze();
                const qint64 capacityReleased=qMax<qint64>(0,oldCapacity-rows.value().capacity())
                    *qint64(sizeof(Observation));
                const qint64 releasedBytes=segment.payloadBytes+capacityReleased;
                auto pendingBytes=pendingBytesBySequence.find(segment.sequence);
                if(pendingBytes!=pendingBytesBySequence.end()) {
                    pendingBytes.value()=qMax<qint64>(0,pendingBytes.value()-releasedBytes);
                    if(pendingBytes.value()==0)pendingBytesBySequence.erase(pendingBytes);
                }
                {
                    QMutexLocker lock(&mutex_);
                    queuedBytes_=qMax<qint64>(0,queuedBytes_-releasedBytes);
                    pendingCoverageBytes_=qMax<qint64>(0,pendingCoverageBytes_-releasedBytes);
                    updateBackpressureLocked();
                }
                if(rows.value().isEmpty())pendingRows.erase(rows);
            }
            {
                QMutexLocker lock(&mutex_);
                inFlightBatchRows_=0;
                updateBackpressureLocked();
            }
            pendingObservationCount=qMax<qint64>(0,pendingObservationCount-plan.rows);
            activePlan={};
            lastBatchTimer.restart();
        };
        auto appendOneBatch=[&](qint64 ready,bool force) {
            if (!force && lastBatchTimer.elapsed()<commitIntervalMs) {
                QMutexLocker lock(&mutex_);
                // This includes the allocated capacity of *all* pending rows
                // and their payloads. The ready prefix can only be smaller.
                // Neither size trigger can fire below this bound.
                if (pendingCoverageBytes_<minimumFullBatchBytes) return false;
            }
            BatchPlan plan=makeBatchPlan(ready);
            if(plan.rows<=0)return false;
            const bool due=force||plan.full||lastBatchTimer.elapsed()>=commitIntervalMs;
            if(!due)return false;

            QVector<QVector<Observation>> owners;
            owners.reserve(plan.segments.size());
            for(const auto& segment:std::as_const(plan.segments)) {
                const auto rows=pendingRows.constFind(segment.sequence);
                if(rows==pendingRows.cend()||rows.value().size()<segment.rows)
                    HistorySql::fail(QStringLiteral("观测批次候选行已变化。"));
                for(qint64 index=0;index<segment.rows;++index)
                    if(!persistedDomains.contains(rows.value().at(index).domain))
                        HistorySql::fail(QStringLiteral("观测引用了未登记的来源域。"));
                owners.append(rows.value());
            }
            activePlan=std::move(plan);
            {
                QMutexLocker lock(&mutex_);
                inFlightBatchRows_=lastBatchRows_=activePlan.rows;
                writingBatch_=true;
                writeClock_.start();
            }
            inFlight=writer.submit([&,owners=std::move(owners),rawUpper=committedUpper]() mutable {
                const auto complete=qScopeGuard([&] {
                    // Release snapshots before signaling completion. Removing a
                    // prefix in finishBatch must never detach a shared buffer.
                    owners.clear();
                    QMutexLocker lock(&mutex_);
                    lastBatchNs_=writeClock_.nsecsElapsed();
                    recordStageLatencyLocked(StageAppend,lastBatchNs_);
                    maxStallNs_=qMax(maxStallNs_,lastBatchNs_);
                    writingBatch_=false;
                    ready_.wakeAll();
                });
                QVector<std::span<const Observation>> segments;
                segments.reserve(owners.size());
                auto segment=activePlan.segments.cbegin();
                for(const auto& rows:std::as_const(owners)) {
                    segments.append(std::span<const Observation>(rows.constData(),size_t(segment->rows)));
                    ++segment;
                }
                retryOnWriter(QStringLiteral("append"),[&] {
                    store->appendSegments({segments.constData(),size_t(segments.size())},rawUpper);
                });
            });
            // Replay and stop use the same ordered synchronous barrier. Live
            // conversion continues until the next store operation or pressure.
            if(force)finishBatch();
            return true;
        };
        auto advanceCoverage=[&](qint64 ready) {
            qint64 target=coverageTarget(ready);
            if(target<=finalizedUpper)return false;
            const qint64 first=finalizedUpper+1;
            auto failure=pendingRejections.begin();
            const bool rejected=failure!=pendingRejections.end()&&failure.key()==first;
            enterStage(rejected?StageRejection:StageCoverage);
            if(rejected) {
                // Independent successful frames of this packet have already been
                // flushed. Publish its terminal failure instead of full coverage.
                target=first;
                retryDerivedStoreOperation(QStringLiteral("mark_rejection"),[&] {
                    store->markPacketRejected(first,failure.value(),committedUpper);
                });
                pendingRejections.erase(failure);
            } else {
                if(failure!=pendingRejections.end())target=qMin(target,failure.key()-1);
                retryDerivedStoreOperation(QStringLiteral("mark_coverage"),[&] {
                    store->markAllCoverage({first,target},committedUpper);
                });
            }
            leaveStage();
            finalizedUpper=target;
            while(!pendingSinceNs.isEmpty()&&pendingSinceNs.firstKey()<=finalizedUpper)
                pendingSinceNs.erase(pendingSinceNs.begin());
            {
                QMutexLocker lock(&mutex_);
                finalizedUpper_=target;
                oldestPendingEnqueuedNs_=pendingSinceNs.isEmpty()?0:pendingSinceNs.first();
                if(rejected)++rejectedPackets_;
                else if(coverageUpper_==first-1)coverageUpper_=target;
            }
            // Empty packets and fully committed rows may leave an accounting
            // entry with zero bytes; discard only entries whose rows are gone.
            for(auto it=pendingBytesBySequence.begin();it!=pendingBytesBySequence.end()
                &&it.key()<=finalizedUpper;) {
                const auto rows=pendingRows.constFind(it.key());
                if(rows!=pendingRows.cend()&&!rows.value().isEmpty()){++it;continue;}
                const qint64 unused=it.value();
                if(unused>0) {
                    QMutexLocker lock(&mutex_);
                    queuedBytes_=qMax<qint64>(0,queuedBytes_-unused);
                    pendingCoverageBytes_=qMax<qint64>(0,pendingCoverageBytes_-unused);
                    updateBackpressureLocked();
                }
                it=pendingBytesBySequence.erase(it);
            }
            return true;
        };
        const auto refreshCommittedUpper=[&] {
            qint64 newestCommitted=committedUpper;
            {
                QMutexLocker lock(&mutex_);
                newestCommitted=qMax(newestCommitted,committedUpper_);
            }
            if(newestCommitted<=committedUpper)return false;
            qint64 bytesNowReady=0;
            for(auto it=pendingBytesBySequence.upperBound(committedUpper);
                it!=pendingBytesBySequence.cend()&&it.key()<=newestCommitted;++it)
                bytesNowReady+=it.value();
            committedUpper=newestCommitted;
            {
                QMutexLocker lock(&mutex_);
                pendingRawCommitBytes_=qMax<qint64>(0,pendingRawCommitBytes_-bytesNowReady);
                committedUpper_=qMax(committedUpper_,newestCommitted);
            }
            return true;
        };
        const auto safeReadyUpper=[&] {
            qint64 ready=qMin(processedUpper,committedUpper);
            qint64 incompleteSequence=0;
            {QMutexLocker lock(&mutex_);incompleteSequence=degradedFromSequence_;}
            if(incompleteSequence>0)ready=qMin(ready,incompleteSequence-1);
            return qMax<qint64>(0,ready);
        };
        const auto accountConverted=[&](const Event& event,qint64 addedBytes,qint64 addedRows) {
            const qint64 sequence=event.token.sequence;
            pendingBytesBySequence[sequence]+=addedBytes;
            QString warning;
            {
                QMutexLocker lock(&mutex_);
                if(faulted_)return;
                convertedRows_+=addedRows;
                queuedBytes_+=addedBytes-event.accountedBytes;
                pendingCoverageBytes_+=addedBytes;
                if(sequence>committedUpper)pendingRawCommitBytes_+=addedBytes;
                if(queuedBytes_<=maxQueuedBytes_) {
                    peakBytes_=qMax(peakBytes_,queuedBytes_);
                    updateBackpressureLocked();
                    return;
                }
                degradeQueueLocked(sequence,QStringLiteral("解码观测展开后超过有界内存容量"),&warning);
            }
            if(!warning.isEmpty())emit failed(warning);
        };
        // Formula stores and source clocks belong to this worker for the whole
        // session. A partially consumed packet retains its already applied frames.
        int lastAppliedOrdinal=0;
        quint64 wireBatchSequence=0,sequenceStartBatch=0;
        QHash<QString,SimpleHistory::RawWireChannelClockState> wireChannelClocks;
        const auto applyEvent=[&](Event& event,bool& storeOperationThisCycle) {
            switch(event.kind) {
            case Event::Kind::PacketStarted: {
                lastAppliedOrdinal=0;
                sequenceStartBatch=wireBatchSequence;
                auto& channelClock=wireChannelClocks[event.channel];
                channelClock.channel=event.channel;
                if(channelClock.hasPacket && channelClock.lastTimeNs>event.receiveNs)++channelClock.timeSegment;
                channelClock.hasPacket=true;
                channelClock.lastTimeNs=event.receiveNs;
                pendingSinceNs.insert(event.token.sequence,event.enqueuedMonotonicNs);
                if(pendingSinceNs.firstKey()==event.token.sequence) {
                    QMutexLocker lock(&mutex_);
                    oldestPendingEnqueuedNs_=event.enqueuedMonotonicNs;
                }
                const QString clockKey=event.source+QChar(0x1f)+event.channel;
                auto& clock=sourceClocks[clockKey];
                bool boundary=clock.hasPacket&&clock.epoch!=event.epoch;
                if(clock.hasPacket) {
                    const qint64 delta=event.receiveNs-clock.lastTimeNs;
                    const bool timeBoundary=delta<0||delta>clock.thresholdNs;
                    boundary=boundary||timeBoundary;
                    if(!timeBoundary&&delta>0&&clock.cadence.size()<64) {
                        clock.cadence.append(delta);
                        if(clock.cadence.size()==64) {
                            auto sorted=clock.cadence;std::sort(sorted.begin(),sorted.end());
                            clock.thresholdNs=qMax<qint64>(2000000000LL,sorted[32]*10);
                        }
                    }
                }
                if(boundary)++clock.segment;
                clock.epoch=event.epoch;clock.lastTimeNs=event.receiveNs;clock.hasPacket=true;
                Domain domain;domain.source=event.source;domain.channel=event.channel;
                domain.clock=clockKey;domain.segment=clock.segment;
                const QString identity=domainIdentity(domain);
                auto existing=domainKeys.constFind(identity);
                if(existing==domainKeys.cend()) {
                    finishBatch();
                    retryDerivedStoreOperation(QStringLiteral("intern_domain"),[&] {
                        domain.key=store->internDomain(domain);
                    });
                    domainKeys.insert(identity,domain.key);
                    storeOperationThisCycle=true;
                } else domain.key=existing.value();
                persistedDomains.insert(domain.key);
                domainBySequence.insert(event.token.sequence,domain);
                auto& formula=formulaContexts[clockKey];
                if(!formula) {
                    enterStage(StageFormulaInit);
                    formula=std::make_unique<FormulaContext>(definitions);
                    leaveStage();
                } else if(formula->domainKey!=domain.key) {
                    formula->telemetry.resetRuntimeValues();
                    QStringList formulaErrors;
                    if(!formula->manager.configureFormulas(&formulaErrors))
                        HistorySql::fail(formulaErrors.join(QLatin1Char('\n')));
                }
                formula->domainKey=domain.key;
                {QMutexLocker lock(&mutex_);queuedBytes_=qMax<qint64>(0,queuedBytes_-event.accountedBytes);}
                break;
            }
            case Event::Kind::Frame: {
                if(event.generation!=generation)
                    HistorySql::fail(QStringLiteral("解码代次不匹配的帧进入观测录制。"));
                const auto domain=domainBySequence.constFind(event.token.sequence);
                if(domain==domainBySequence.cend())
                    HistorySql::fail(QStringLiteral("观测帧先于其原始包边界到达。"));
                auto& rows=pendingRows[event.token.sequence];
                const auto oldCapacity=rows.capacity();
                qint64 storedBytes=0;
                const qint64 addedRows=event.observations.size();
                for(auto& row:event.observations) {
                    row.domain=domain->key;
                    storedBytes+=observationPayloadBytes(row);
                    rows.append(std::move(row));
                }
                pendingObservationCount+=addedRows;
                storedBytes+=qint64(rows.capacity()-oldCapacity)*sizeof(Observation);
                event.observations={};
                accountConverted(event,storedBytes,addedRows);
                break;
            }
            case Event::Kind::DecodedFrame: {
                if(event.generation!=generation)
                    HistorySql::fail(QStringLiteral("解码代次不匹配的线值帧进入观测录制。"));
                const auto domain=domainBySequence.constFind(event.token.sequence);
                if(domain==domainBySequence.cend())
                    HistorySql::fail(QStringLiteral("线值帧先于其原始包边界到达。"));
                const QString sourceKey=domain->source+QChar(0x1f)+domain->channel;
                const auto formulaIt=formulaContexts.find(sourceKey);
                if(formulaIt==formulaContexts.end()||formulaIt->second->domainKey!=domain->key)
                    HistorySql::fail(QStringLiteral("观测公式上下文与原始来源域不匹配。"));
                auto& formula=*formulaIt->second;
                {
                    TelemetryBatch wire=std::move(event.decodedBatch);
                    wireBatchSequence=wire.batchSequence;
                    lastAppliedOrdinal=event.logicalFrame;
                    wire.timestampNs=event.receiveNs;
                    wire.rawRecord=event.token;
                    wire.logicalFrameOrdinal=event.logicalFrame;
                    wire.decodeGeneration=event.generation;
                    enterStage(StageApplyBatch);
                    formula.manager.applyBatch(wire);
                    leaveStage();
                }
                enterStage(StageConvert);
                auto& rows=pendingRows[event.token.sequence];
                QSet<int> seen;
                const auto oldCapacity=rows.capacity();
                rows.reserve(rows.size()+formula.effective.updates.size());
                qint64 storedBytes=0,addedRows=0;
                for(const auto& update:formula.effective.updates) {
                    const int index=update.telemetryIndex;
                    if(index<0||index>=definitions.size()||seen.contains(index))continue;
                    seen.insert(index);
                    const auto& definition=definitions.at(index);
                    const auto key=variableKeys.constFind(definition.id);
                    if(key==variableKeys.cend())continue;
                    auto observation=observationFromRuntime(definition,
                        formula.telemetry.runtimeValue(index),key.value(),event.token.sequence,
                        event.logicalFrame,0,event.receiveNs,domain->key);
                    observation.applicability=formula.effective.conditionApplicability.value(index,
                        TelemetryApplicability::Applicable);
                    if(observation.applicability==TelemetryApplicability::NotApplicable)continue;
                    storedBytes+=observationPayloadBytes(observation);
                    rows.append(std::move(observation));
                    ++pendingObservationCount;++addedRows;
                }
                storedBytes+=qint64(rows.capacity()-oldCapacity)*sizeof(Observation);
                formula.effective={};
                leaveStage();
                accountConverted(event,storedBytes,addedRows);
                break;
            }
            case Event::Kind::PacketRejected:
            case Event::Kind::PacketComplete: {
                const qint64 sequence=event.token.sequence;
                if(sequence>processedUpper)completedOutOfOrder.insert(sequence);
                while(completedOutOfOrder.remove(processedUpper+1))++processedUpper;
                domainBySequence.remove(sequence);
                auto rows=pendingRows.find(sequence);
                if(rows!=pendingRows.end()&&rows.value().isEmpty())pendingRows.erase(rows);
                qint64 retained=0;
                if(event.kind==Event::Kind::PacketRejected) {
                    // Only the failure list survives this event. Its charge is
                    // released when the raw-commit-gated record is durable.
                    retained=sizeof(sequence)+sizeof(event.failures)+rejectionBytes(event.failures);
                    pendingRejections.insert(sequence,std::move(event.failures));
                    pendingBytesBySequence[sequence]+=retained;
                }
                {
                    QMutexLocker lock(&mutex_);
                    ++workerPackets_;
                    processedUpper_=processedUpper;
                    queuedBytes_=qMax<qint64>(0,queuedBytes_-event.accountedBytes+retained);
                    pendingCoverageBytes_+=retained;
                    if(sequence>committedUpper)pendingRawCommitBytes_+=retained;
                }
                break;
            }
            case Event::Kind::RawCommitted:
                break;
            }
        };

        SimpleHistory::RawWireReplayState replay;
        qint64 markedFrom=0,markedThrough=0;
        QString episodeReason;
        QElapsedTimer markerTimer,stopCatchupTimer;
        const QString rawFile=QDir(root_).absoluteFilePath(session+QStringLiteral(".sqlite"));
        const auto makeReplaySeed=[&](qint64 first) {
            SimpleHistory::RawWireReplayState seed;
            seed.recordFile=QFileInfo(QDir::cleanPath(rawFile)).absoluteFilePath();
            seed.session=session;
            seed.protocolIdentity=recoveryProtocol->identity();
            seed.protocolGeneration=recoveryProtocolGeneration;
            seed.decodeFingerprint=fingerprint;
            seed.cursor=first-1;
            seed.batchSequence=domainBySequence.contains(first)?sequenceStartBatch:wireBatchSequence;
            seed.channelClocks=wireChannelClocks.values();
            QSet<QString> added;
            QVector<Domain> domains;
            retryDerivedStoreOperation(QStringLiteral("replay_load_domains"),[&] {
                domains=store->domains();
            });
            for(const auto& domain:domains) {
                if(added.contains(domain.clock))continue;
                const auto clock=sourceClocks.constFind(domain.clock);
                if(clock==sourceClocks.cend())continue;
                SimpleHistory::RawWireStreamState stream;
                stream.channel=domain.channel;stream.source=domain.source;
                stream.epoch=clock->epoch;stream.hasPacket=clock->hasPacket;
                stream.lastTimeNs=clock->lastTimeNs;
                seed.streams.append(stream);added.insert(domain.clock);
            }
            return seed;
        };
        const auto replayPacket=[&](const SimpleHistory::RawWirePacketReplay& packet) {
            const auto token=packet.token;
            const bool partial=domainBySequence.contains(token.sequence);
            const int skip=partial?lastAppliedOrdinal:0;
            bool changed=false;
            Event started;
            started.kind=Event::Kind::PacketStarted;started.token=token;started.generation=generation;
            started.source=packet.packet.source;started.channel=packet.packet.channel;
            started.receiveNs=packet.packet.receiveNs;started.epoch=packet.epoch;
            started.enqueuedMonotonicNs=std::chrono::duration_cast<std::chrono::nanoseconds>(
                std::chrono::steady_clock::now().time_since_epoch()).count();
            if(!partial)applyEvent(started,changed);
            for(const auto& batch:packet.frames) {
                if(batch.logicalFrameOrdinal<=skip)continue;
                Event frame;frame.kind=Event::Kind::DecodedFrame;frame.token=token;frame.generation=generation;
                frame.logicalFrame=batch.logicalFrameOrdinal;frame.receiveNs=batch.timestampNs;
                frame.decodedBatch=batch;
                applyEvent(frame,changed);
            }
            Event terminal;
            terminal.kind=packet.failures.isEmpty()?Event::Kind::PacketComplete:Event::Kind::PacketRejected;
            terminal.token=token;terminal.generation=generation;terminal.failures=packet.failures;
            applyEvent(terminal,changed);
            {
                QMutexLocker lock(&mutex_);
                ++catchupPackets_;
                catchupRows_+=pendingRows.value(token.sequence).size();
            }
            return true;
        };
        QElapsedTimer drainTimer,statsTimer;
        statsTimer.start();
        bool drainTimerStarted=false;
        for(;;) {
            Event event;bool haveEvent=false,discardEvent=false;
            qint64 lostFrom=0,replayFence=0;
            bool stopNow=false;
            {
                QMutexLocker lock(&mutex_);
                if(queue_.empty()&&!stopRequested_&&!faulted_&&!catchupFromSequence_
                   &&(!inFlight.valid()||writingBatch_))
                    ready_.wait(&mutex_,100);
                if(faulted_)break;
                lostFrom=catchupFromSequence_;replayFence=catchupTargetUpper_;stopNow=stopRequested_;
                if(!queue_.empty()&&(!lostFrom || queue_.front().token.sequence<=replayFence)) {
                    discardEvent=lostFrom && queue_.front().token.sequence>=lostFrom;
                    event=std::move(queue_.front());queue_.pop_front();haveEvent=!discardEvent;
                    if(discardEvent)++discardedForCatchup_;
                    else ++dequeuedEvents_;
                    queuedEventBytes_=qMax<qint64>(0,queuedEventBytes_-event.accountedBytes);
                    activeEventEnqueuedNs_=event.enqueuedMonotonicNs;
                    updateBackpressureLocked();
                }
            }

            // Before replay, drain or heavy memory pressure, wait for the
            // previous append. Otherwise keep applying ordered live frames.
            bool committedBatch=false;
            if(inFlight.valid()) {
                bool barrier=false;
                {
                    QMutexLocker lock(&mutex_);
                    barrier=!writingBatch_||lostFrom||stopNow||queuedBytes_>=maxQueuedBytes_*3/4;
                }
                if(barrier) {
                    finishBatch();
                    committedBatch=true;
                }
            }
            if(discardEvent) {
                const auto charge=event.accountedBytes;
                event=Event{};
                QMutexLocker lock(&mutex_);
                queuedBytes_-=charge;
                continue;
            }
            const auto priorReplayCursor=replay.cursor;
            const auto priorFinalized=finalizedUpper;
            bool storeOperationThisCycle=false;
            if(haveEvent) {
                const int delay=workerDelayForTestingMs_.load(std::memory_order_acquire);
                if(delay>0)QThread::msleep(static_cast<unsigned long>(delay));
                applyEvent(event,storeOperationThisCycle);
            }

            const bool committedAdvanced=refreshCommittedUpper();
            if(inFlight.valid()) {
                QMutexLocker lock(&mutex_);
                activeEventEnqueuedNs_=0;
                continue; // Do not advance coverage across a pending append.
            }
            if(lostFrom) {
                if(markedFrom!=lostFrom || (markedThrough!=replayFence && markerTimer.elapsed()>=1000)) {
                    {QMutexLocker lock(&mutex_);episodeReason=lastFailure_;}
                    retryDerivedStoreOperation(QStringLiteral("mark_recovery_gap"),[&] {
                        store->setRecoveryGap(lostFrom,replayFence,episodeReason);
                    });
                    markedFrom=lostFrom;markedThrough=replayFence;markerTimer.start();
                }
                if(stopNow&&!stopCatchupTimer.isValid())stopCatchupTimer.start();
                QString unavailable;
                if(stopNow && stopCatchupTimer.elapsed()>10000)
                    unavailable=QStringLiteral("停收后追赶持续无进展，仍有未完整处理的原始包。");
                if(!haveEvent && finalizedUpper>=lostFrom-1 && unavailable.isEmpty()) {
                    if(!recoveryProtocol)unavailable=QStringLiteral("缺少该会话的解码协议，无法安全追赶。");
                    else {
                        if(replay.recordFile.isEmpty())replay=makeReplaySeed(lostFrom);
                        const qint64 end=qMin(qMin(committedUpper,replayFence),replay.cursor+maxReplayPacketsPerSlice);
                        if(end>replay.cursor) {
                            // Process at most one packet before checking the writer's
                            // memory budget again; publication still goes through the
                            // same completed-packet and raw-commit gates.
                            const std::atomic_bool cancel{false};
                            const auto result=SimpleHistory::visitRawWireRange(QDir::cleanPath(rawFile),session,
                                recoveryProtocol,recoveryProtocolGeneration,fingerprint,replay.cursor+1,lostFrom,end,cancel,
                                [&](const auto& packet) {
                                    {QMutexLocker lock(&mutex_);if(faulted_)return false;}
                                    if(!replayPacket(packet))return false;
                                    const auto ready=safeReadyUpper();
                                    bool pressure=false;
                                    {QMutexLocker lock(&mutex_);pressure=queuedBytes_>maxQueuedBytes_*3/4;}
                                    while(appendOneBatch(ready,pressure))finishBatch();
                                    advanceCoverage(ready);
                                    return true;
                                },{},&replay);
                            if(!result.complete)unavailable=result.error;
                            {QMutexLocker lock(&mutex_);catchupCursor_=replay.cursor;}
                        }
                    }
                }
                if(!unavailable.isEmpty()) {
                    {QMutexLocker lock(&mutex_);if(faulted_)break;}
                    retryDerivedStoreOperation(QStringLiteral("mark_unavailable_gap"),[&] {
                        store->setRecoveryGap(finalizedUpper+1,qMax(replayFence,committedUpper),unavailable);
                    });
                    std::deque<Event> abandoned;
                    {
                        QMutexLocker lock(&mutex_);
                        catchupError_=error_=lastFailure_=unavailable;
                        degradedFromSequence_=finalizedUpper+1;
                        degraded_=true;accepting_=false;state_=QStringLiteral("DEGRADED");
                        abandoned.swap(queue_);
                    }
                    abandoned.clear();pendingRows.clear();pendingRejections.clear();
                    pendingBytesBySequence.clear();pendingSinceNs.clear();pendingObservationCount=0;
                    QMutexLocker lock(&mutex_);
                    queuedEventBytes_=queuedBytes_=pendingCoverageBytes_=pendingRawCommitBytes_=0;
                    oldestPendingEnqueuedNs_=activeEventEnqueuedNs_=0;
                    break;
                }
            }
            if(!storeOperationThisCycle) {
                const qint64 ready=safeReadyUpper();
                if(advanceCoverage(ready)) {
                    storeOperationThisCycle=true;
                } else {
                    bool force=false;
                    bool bytePressure=false;
                    {QMutexLocker lock(&mutex_);
                        force=stopRequested_ || (lostFrom && !haveEvent);
                        bytePressure=pendingCoverageBytes_-pendingRawCommitBytes_
                            >=qMax<qint64>(1,maxQueuedBytes_/8);
                    }
                    storeOperationThisCycle=appendOneBatch(ready,force);
                    if(storeOperationThisCycle&&bytePressure) {
                        QMutexLocker lock(&mutex_);
                        ++byteTriggeredCommits_;
                    }
                }
            }
            bool stopping=false;
            bool noQueuedEvents=false;
            {
                QMutexLocker lock(&mutex_);
                stopping=stopRequested_;
                noQueuedEvents=queue_.empty();
            }
            if(!inFlight.valid()&&(committedBatch||storeOperationThisCycle||statsTimer.elapsed()>=1000)) {
                publishWriteStats();
                statsTimer.restart();
            }
            if(batchPlanPublishTimer.elapsed()>=1000||stopping&&noQueuedEvents) {
                QMutexLocker lock(&mutex_);
                batchPlanCalls_=batchPlanCalls;
                batchPlanRowsVisited_=batchPlanRowsVisited;
                batchPlanNs_=batchPlanNs;
                batchPlanMaxNs_=batchPlanMaxNs;
                batchPlanMaxRows_=batchPlanMaxRows;
                batchPlanLatencyBins_=batchPlanLatencyBins;
                batchPlanPublishTimer.restart();
            }
            if (haveEvent) {
                QMutexLocker lock(&mutex_);
                activeEventEnqueuedNs_=0;
            }

            if(lostFrom) {
                // After stop the producer fence is fixed. Drain all recoverable
                // work through that fence. Only a sustained lack of progress
                // should terminate a drain with an explicit gap.
                if(stopNow && (haveEvent || committedAdvanced || finalizedUpper!=priorFinalized
                               || replay.cursor!=priorReplayCursor || storeOperationThisCycle))
                    stopCatchupTimer.restart();
                bool finished=false;
                {
                    QMutexLocker lock(&mutex_);
                    // At the live edge hold the fence fixed so continuous
                    // input does not prevent an orderly return to live batches.
                    if(!stopNow && replay.cursor>=lostFrom
                        && catchupTargetUpper_-replay.cursor<=maxReplayPacketsPerSlice)
                        catchupReturningToLive_=true;
                    if(finalizedUpper>=catchupTargetUpper_ && replay.cursor>=catchupTargetUpper_) {
                        catchupFromSequence_=catchupTargetUpper_=0;
                        catchupReturningToLive_=false;
                        state_=QStringLiteral("RECORDING");error_.clear();catchupError_.clear();
                        updateBackpressureLocked();finished=true;
                    } else if(!haveEvent&&!storeOperationThisCycle && !faulted_ &&
                              (committedUpper<=replay.cursor || committedUpper<lostFrom)) {
                        ready_.wait(&mutex_,10);
                    }
                }
                if(finished) {
                    if(markedThrough!=replay.cursor)
                        retryDerivedStoreOperation(QStringLiteral("close_recovered_gap"),[&] {
                            store->setRecoveryGap(markedFrom,replay.cursor,episodeReason);
                        });
                    retryDerivedStoreOperation(QStringLiteral("clear_recovery_gap"),[&] {
                        store->setRecoveryGap(0,0,{});
                    });
                    replay={};markedFrom=markedThrough=0;stopCatchupTimer.invalidate();
                    emit stateChanged(QStringLiteral("RECORDING"));
                }
                continue;
            }
            if(stopping&&noQueuedEvents&&!inFlight.valid()) {
                qint64 terminalFailure=0;
                {QMutexLocker lock(&mutex_);terminalFailure=degradedFromSequence_;}
                qint64 required=qMin(processedUpper,committedUpper);
                if(terminalFailure>0)required=qMin(required,terminalFailure-1);
                bool pendingThroughRequired=false;
                for(auto it=pendingRows.cbegin();it!=pendingRows.cend()
                    &&it.key()<=required;++it) {
                    if(!it.value().isEmpty()){pendingThroughRequired=true;break;}
                }
                const bool allRawPacketsProcessed=processedUpper==committedUpper;
                const bool complete=finalizedUpper>=required&&!pendingThroughRequired
                    &&(terminalFailure>0||allRawPacketsProcessed);
                if(complete)break;
                const bool progressThisCycle=haveEvent||committedAdvanced||storeOperationThisCycle;
                if(progressThisCycle) {
                    drainTimerStarted=false;
                    continue;
                }
                if(!drainTimerStarted){drainTimer.start();drainTimerStarted=true;}
                if(drainTimer.elapsed()>=10000)
                    HistorySql::fail(QStringLiteral(
                        "停止观测录制超时：原始提交与已处理报文未能排空。committed=%1 processed=%2 finalized=%3")
                        .arg(committedUpper).arg(processedUpper).arg(finalizedUpper));
                QMutexLocker lock(&mutex_);
                if(stopRequested_&&queue_.empty())ready_.wait(&mutex_,100);
            }
        }

        finishBatch();
        writer.call([&]{store->sealOpenBlocks();});
        checkpointWorker.stop(true);
        const auto totals=readWriteStats();
        const auto walTotals=checkpointWorker.statistics();
        QString finalState;
        {
            QMutexLocker lock(&mutex_);
            storedRows_=totals.observations;
            writtenBatches_=totals.batches;
            batchWriteNs_=totals.writeNs;
            writerLockNs_=totals.writerLockNs;
            writerWaitNs_=totals.writerWaitNs;
            maxWriterLockNs_=totals.maxWriterLockNs;
            busyRetryCount_=totals.busyRetryCount;
            summaryBuildNs_=totals.summaryBuildNs;
            summaryWriteNs_=totals.summaryWriteNs;
            checkpointCount_=walTotals.calls;
            checkpointBusyCount_=walTotals.busy;
            checkpointLogFrames_=walTotals.logFrames;
            checkpointedFrames_=walTotals.checkpointedFrames;
            checkpointNoProgressCount_=walTotals.noProgress;
            checkpointTotalNs_=walTotals.totalNs;
            checkpointMaxNs_=walTotals.maxNs;
            walBytes_=walTotals.walBytes;
            checkpointError_=walTotals.error;
            if(!faulted_&&!degraded_)state_=QStringLiteral("STOPPED");
            finalState=state_;
            initialized_.wakeAll();
        }
        emit stateChanged(finalState);
    } catch(const DerivedLockRecoveryExhausted& exception) {
        const QString message=QString::fromUtf8(exception.what());
        const QString reason=exception.failure.value(QStringLiteral("error_text")).toString();
        const QString announced=QStringLiteral(
            "派生观测 SQLite 锁恢复窗口耗尽，已停止派生写入；原始 UDP/SQLite 仍继续。阶段：%1；原因：%2")
            .arg(exception.phase,reason.isEmpty()?message:reason);
        // Do not issue another write (including a recovery-gap marker) while
        // the known external SQLite lock still prevents safe derived writes.
        checkpointWorker.stop(false);
        const WriteStats totals=readWriteStats();
        const ObservationWalCheckpointStats walTotals=checkpointWorker.statistics();
        {
            QMutexLocker lock(&mutex_);
            storedRows_=totals.observations;
            writtenBatches_=totals.batches;
            batchWriteNs_=totals.writeNs;
            writerLockNs_=totals.writerLockNs;
            writerWaitNs_=totals.writerWaitNs;
            maxWriterLockNs_=totals.maxWriterLockNs;
            busyRetryCount_=totals.busyRetryCount;
            summaryBuildNs_=totals.summaryBuildNs;
            summaryWriteNs_=totals.summaryWriteNs;
            checkpointCount_=walTotals.calls;
            checkpointBusyCount_=walTotals.busy;
            checkpointLogFrames_=walTotals.logFrames;
            checkpointedFrames_=walTotals.checkpointedFrames;
            checkpointNoProgressCount_=walTotals.noProgress;
            checkpointTotalNs_=walTotals.totalNs;
            checkpointMaxNs_=walTotals.maxNs;
            walBytes_=walTotals.walBytes;
            if(!walTotals.error.isEmpty())checkpointError_=walTotals.error;
            sqliteLockRecoveryActive_=false;
            faulted_=false;degraded_=true;accepting_=false;stopRequested_=true;
            state_=QStringLiteral("DEGRADED");
            error_=announced;lastFailure_=announced;catchupError_=announced;
            const qint64 firstUncovered=qMax<qint64>(1,finalizedUpper_+1);
            if(degradedFromSequence_<=0||firstUncovered<degradedFromSequence_)
                degradedFromSequence_=firstUncovered;
            queue_.clear();
            queuedEventBytes_=queuedBytes_=pendingRawCommitBytes_=pendingCoverageBytes_=0;
            inFlightBatchRows_=0;
            oldestPendingEnqueuedNs_=activeEventEnqueuedNs_=0;
            updateBackpressureLocked();
            initialized_.wakeAll();ready_.wakeAll();
        }
        emit failed(announced);emit stateChanged(QStringLiteral("DEGRADED"));
    } catch(const std::exception& exception) {
        const QString message=QString::fromUtf8(exception.what());
        const QString announced=QStringLiteral("观测行录制失败：%1").arg(message);
        checkpointWorker.stop(true);
        const WriteStats totals=readWriteStats();
        const ObservationWalCheckpointStats walTotals = checkpointWorker.statistics();
        {
            QMutexLocker lock(&mutex_);
            storedRows_=totals.observations;
            writtenBatches_=totals.batches;
            batchWriteNs_=totals.writeNs;
            writerLockNs_=totals.writerLockNs;
            writerWaitNs_=totals.writerWaitNs;
            maxWriterLockNs_=totals.maxWriterLockNs;
            busyRetryCount_=totals.busyRetryCount;
            summaryBuildNs_=totals.summaryBuildNs;
            summaryWriteNs_=totals.summaryWriteNs;
            checkpointCount_=walTotals.calls;
            checkpointBusyCount_=walTotals.busy;
            checkpointLogFrames_=walTotals.logFrames;
            checkpointedFrames_=walTotals.checkpointedFrames;
            checkpointNoProgressCount_=walTotals.noProgress;
            checkpointTotalNs_=walTotals.totalNs;
            checkpointMaxNs_=walTotals.maxNs;
            walBytes_=walTotals.walBytes;
            if(!walTotals.error.isEmpty())checkpointError_=walTotals.error;
            faulted_=true;degraded_=false;accepting_=false;stopRequested_=true;
            writingBatch_=false;inFlightBatchRows_=0;
            state_=QStringLiteral("FAILED");
            error_=announced;lastFailure_=announced;
            if(degradedFromSequence_<=0)degradedFromSequence_=finalizedUpper_+1;
            initializedOk_=false;initialized_.wakeAll();ready_.wakeAll();
        }
        emit failed(announced);emit stateChanged(QStringLiteral("FAILED"));
    }
}

} // namespace VtmHistory
