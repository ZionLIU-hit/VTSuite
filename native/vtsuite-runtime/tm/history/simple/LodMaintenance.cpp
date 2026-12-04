#include "LodMaintenance.h"
#include "ObservationLodStore.h"
#include "history/HistorySql.h"

#include <QElapsedTimer>
#include <QFileInfo>
#include <QLockFile>
#include <QThread>
#ifdef Q_OS_WIN
#include <QtCore/qt_windows.h>
#endif
#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <stdexcept>

namespace VtmHistory {
namespace {
qint64 threadCpuNs()
{
#ifdef Q_OS_WIN
    FILETIME created{},exited{},kernel{},user{};
    if (GetThreadTimes(GetCurrentThread(),&created,&exited,&kernel,&user)) {
        const auto ticks=[](FILETIME part) {
            return (quint64(part.dwHighDateTime)<<32)|part.dwLowDateTime;
        };
        return qint64((ticks(kernel)+ticks(user))*100);
    }
#endif
    return -1;
}

struct Job {
    QString file,session,fingerprint,error;
    std::shared_ptr<std::atomic_bool> writerPressure;
    qint64 target=0,processed=0,published=0,rowsRead=0,buckets=0,slices=0,busyNs=0,cpuNs=0;
    qint64 sourceReadNs=0,aggregateNs=0,sidecarWriteNs=0;
    qint64 stateUpper=0,stateRows=0,stateEvents=0,stateIndexNs=0;
    qint64 scannedFence=0;
    bool stopped=false, tailSealed=false;
    qint64 databaseBytes=0,walBytes=0,peakWalBytes=0;
};
}

struct LodMaintenance::Impl {
    mutable std::mutex mutex;
    std::condition_variable changed;
    std::atomic_bool cancel{false};
    std::shared_ptr<Job> current;
    std::deque<std::shared_ptr<Job>> jobs;
    std::unique_ptr<QThread> worker;

    bool pending(const std::shared_ptr<Job>& job) const {
        if (!job || !job->error.isEmpty() || job->target == 0) return false;
        return job->scannedFence < job->target || (job->stopped && !job->tailSealed);
    }

    void run() {
        qint64 buildUpper=0;
        std::shared_ptr<Job> owner;
        std::unique_ptr<ObservationLodBuilder> builder;
        std::unique_lock lock(mutex);
        while (!cancel.load()) {
            std::shared_ptr<Job> job;
            if (pending(current)) job=current;
            else {
                const auto found=std::find_if(jobs.begin(),jobs.end(),[&](const auto& item){return pending(item);});
                if(found!=jobs.end()) job=*found;
            }
            if (!job) {
                if (owner && (owner->tailSealed || !owner->error.isEmpty())) {
                    lock.unlock();
                    builder.reset();
                    owner.reset();
                    lock.lock();
                    continue;
                }
                changed.wait(lock);
                continue;
            }
            if (current && !current->stopped && current->writerPressure && current->writerPressure->load()) {
                changed.wait_for(lock, std::chrono::milliseconds(100));
                continue;
            }
            // Keep each build generation finite even while new packets arrive.
            if(owner!=job||job->scannedFence>=buildUpper)buildUpper=job->target;
            const qint64 upper=buildUpper;
            const bool sealTail=job->stopped && upper==job->target;
            lock.unlock();
            QElapsedTimer timer;timer.start();
            const qint64 cpuStart=threadCpuNs();
            LodBuildResult result;
            try {
                if(owner!=job) {
                    builder.reset();
                    owner.reset();
                    builder=std::make_unique<ObservationLodBuilder>(job->file,job->session,job->fingerprint);
                    owner=job;
                }
                result=builder->buildNext(upper,8192,cancel,sealTail);
            } catch(const std::exception& e) {
                result.error=QString::fromUtf8(e.what());
            }
            const qint64 wall=timer.nsecsElapsed();
            const qint64 cpuEnd=threadCpuNs();
            const qint64 wal=builder?QFileInfo(builder->sidecarPath()+QStringLiteral("-wal")).size():0;
            lock.lock();
            job->processed=qMax(job->processed,result.processedSequence);
            job->rowsRead+=result.rowsRead;
            job->stateUpper=qMax(job->stateUpper,result.stateIndexUpperSequence);
            job->stateRows+=result.stateRowsRead;
            job->stateEvents+=result.stateEventsWritten;
            job->stateIndexNs+=result.stateIndexElapsedNs;
            job->sourceReadNs+=result.sqlReadNs;
            job->aggregateNs+=result.aggregateNs;
            job->sidecarWriteNs+=result.sidecarWriteNs;
            job->databaseBytes=result.sidecarBytes;
            job->walBytes=wal;job->peakWalBytes=qMax(job->peakWalBytes,wal);
            job->buckets+=result.bucketVersionsWritten;
            job->published=qMax(job->published,result.publishedUpper);
            job->error=result.error;
            if(result.complete && result.error.isEmpty()) {
                job->scannedFence=qMax(job->scannedFence,upper);
                if(sealTail) job->tailSealed=true;
            }
            ++job->slices;
            job->busyNs+=wall;
            if(cpuEnd>=0 && cpuStart>=0)job->cpuNs+=cpuEnd-cpuStart;
            else job->cpuNs=-1;
            std::erase_if(jobs,[&](const auto& item){return item!=current&&!pending(item);});
            // Yield between bounded source snapshots. The raw/observation
            // writers have no dependency on this thread or the LOD database.
            changed.wait_for(lock,std::chrono::milliseconds(10),[&]{return cancel.load();});
        }
    }
};

LodMaintenance::LodMaintenance():impl_(std::make_unique<Impl>()) {}
LodMaintenance::~LodMaintenance() {
    {
        std::lock_guard lock(impl_->mutex);
        impl_->cancel.store(true);
    }
    impl_->changed.notify_all();
    if (impl_->worker) impl_->worker->wait();
}

void LodMaintenance::begin(const QString& file,const QString& session,const QString& fingerprint,
                          std::shared_ptr<std::atomic_bool> pressure) {
    std::lock_guard lock(impl_->mutex);
    auto existing=std::find_if(impl_->jobs.begin(),impl_->jobs.end(),
        [&](const auto& j){return j->file==file&&j->session==session&&j->fingerprint==fingerprint;});
    if(existing!=impl_->jobs.end())impl_->current=*existing;
    else {
        auto job=std::make_shared<Job>();
        job->file=file;job->session=session;job->fingerprint=fingerprint;
        impl_->jobs.push_back(job);impl_->current=job;
    }
    impl_->current->stopped=false;
    impl_->current->tailSealed=false;
    impl_->current->error.clear();
    impl_->current->writerPressure=std::move(pressure);
    impl_->changed.notify_one();
    std::erase_if(impl_->jobs,[&](const auto& j){return j!=impl_->current&&!impl_->pending(j);});
}

void LodMaintenance::offer(qint64 upper,bool stopped) {
    if (upper<=0)return;
    std::lock_guard lock(impl_->mutex);
    if(!impl_->current || (!stopped && upper<=impl_->current->target))return;
    impl_->current->stopped |= stopped;
    impl_->current->target=qMax(impl_->current->target,upper);
    if(!impl_->worker) {
        impl_->worker.reset(QThread::create([this]{impl_->run();}));
        impl_->worker->setObjectName(QStringLiteral("History LOD maintenance"));
        impl_->worker->start(QThread::LowestPriority);
    }
    impl_->changed.notify_one();
}

QJsonObject LodMaintenance::status() const {
    std::lock_guard lock(impl_->mutex);
    const auto& j=impl_->current;
    if(!j)return {};
    return {{"source_file",j->file},{"session",j->session},{"fingerprint",j->fingerprint},
            {"target_sequence",QString::number(j->target)},{"published_sequence",QString::number(j->published)},
            {"state_upper",QString::number(j->stateUpper)},{"state_rows",QString::number(j->stateRows)},
            {"state_events",QString::number(j->stateEvents)},{"state_index_ns",QString::number(j->stateIndexNs)},
            {"source_read_ns",QString::number(j->sourceReadNs)},{"aggregate_ns",QString::number(j->aggregateNs)},
            {"sidecar_write_ns",QString::number(j->sidecarWriteNs)},{"tail_sealed",j->tailSealed},{"scanned_fence",QString::number(j->scannedFence)},
            {"observations_read",QString::number(j->rowsRead)},{"buckets_written",QString::number(j->buckets)},
            {"processed_sequence",QString::number(j->processed)},{"database_bytes",QString::number(j->databaseBytes)},
            {"wal_bytes",QString::number(j->walBytes)},{"peak_wal_bytes",QString::number(j->peakWalBytes)},
            {"slices",QString::number(j->slices)},{"elapsed_ns",QString::number(j->busyNs)},
            {"thread_cpu_ns",QString::number(j->cpuNs)},{"error",j->error}};
}

QJsonObject buildHistoryLod(const QString& file) {
    if(!QFileInfo(file).isFile())HistorySql::fail(QStringLiteral("观测库不存在。"));
    QLockFile sourceGuard(HistorySql::recordingFileLockPath(file));
    sourceGuard.setStaleLockTime(0);
    if(!sourceGuard.tryLock())
        HistorySql::fail(QStringLiteral("观测库正由录制或补建任务使用，请在写入结束后执行离线摘要维护。"));
    QString session,fingerprint;
    qint64 upper=0;
    {
        HistorySql::Connection source(file,true);
        auto md=HistorySql::sql(source.db,"SELECT key,value FROM observation_metadata "
            "WHERE key IN ('session','decode_fingerprint','store_schema')");
        bool rowSchema=false;
        while(md.next()) {
            const auto key=md.value(0).toString(),value=md.value(1).toString();
            if(key=="session")session=value;
            if(key=="decode_fingerprint")fingerprint=value;
            if(key=="store_schema")rowSchema=value=="1";
        }
        if(!rowSchema||session.isEmpty()||fingerprint.isEmpty())
            HistorySql::fail(QStringLiteral("文件缺少行式观测库的会话、版本或协议指纹。"));
        auto exists=HistorySql::sql(source.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='packet_rejection'");
        const bool rejected=exists.next();exists.finish();
        QString spans=QStringLiteral("SELECT first_sequence,last_sequence FROM global_coverage");
        if(rejected)spans+=QStringLiteral(" UNION ALL SELECT sequence,sequence FROM packet_rejection");
        auto ranges=HistorySql::sql(source.db,spans+QStringLiteral(" ORDER BY 1"));
        while(ranges.next()) {
            const qint64 first=ranges.value(0).toLongLong();
            if(first>upper+1)break;
            upper=qMax(upper,ranges.value(1).toLongLong());
        }
        if(ranges.lastError().isValid())HistorySql::fail(ranges.lastError());
    }
    QElapsedTimer elapsed;elapsed.start();
    const qint64 cpuStart = threadCpuNs();
    qint64 rows=0,published=0,buckets=0,peakWalBytes=0;
    qint64 readNs=0,aggregateNs=0,writeNs=0;
    const std::atomic_bool cancel{false};
    ObservationLodBuilder builder(file,session,fingerprint);
    bool complete=upper==0;
    qint64 stateRows=0,stateEvents=0,stateUpper=0,stateNs=0;
    while(!complete) {
        const auto r=builder.buildNext(upper,65536,cancel,true);
        if(!r.error.isEmpty())HistorySql::fail(r.error);
        rows+=r.rowsRead;buckets+=r.bucketVersionsWritten;
        stateRows+=r.stateRowsRead;stateEvents+=r.stateEventsWritten;
        stateUpper=r.stateIndexUpperSequence;stateNs+=r.stateIndexElapsedNs;
        complete=r.complete && r.publishedUpper>=upper;
        readNs+=r.sqlReadNs; aggregateNs+=r.aggregateNs; writeNs+=r.sidecarWriteNs;
        peakWalBytes=qMax(peakWalBytes,QFileInfo(builder.sidecarPath()+QStringLiteral("-wal")).size());
        if(!complete && r.publishedUpper<=published && !r.rowsRead && !r.stateRowsRead)
            HistorySql::fail(QStringLiteral("LOD 构建未推进，已保留已发布区间。"));
        published=r.publishedUpper;
    }
    const qint64 cpuEnd = threadCpuNs();
    return {{"session",session},{"source_fence",QString::number(upper)},
        {"thread_cpu_ns",QString::number(cpuStart<0 || cpuEnd<0 ? -1 : cpuEnd-cpuStart)},
        {"database_bytes",QString::number(QFileInfo(builder.sidecarPath()).size())},
        {"peak_wal_bytes",QString::number(peakWalBytes)},
        {"state_rows",QString::number(stateRows)},{"state_events",QString::number(stateEvents)},
        {"state_upper",QString::number(stateUpper)},{"state_index_ns",QString::number(stateNs)},
        {"source_read_ns",QString::number(readNs)},{"aggregate_ns",QString::number(aggregateNs)},
        {"sidecar_write_ns",QString::number(writeNs)},
        {"sidecar",builder.sidecarPath()},{"published_sequence",QString::number(published)},{"observations_read",QString::number(rows)},
        {"buckets_written",QString::number(buckets)},{"elapsed_ms",elapsed.elapsed()}};
}
}
