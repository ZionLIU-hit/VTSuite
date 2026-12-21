#include "HistoryStore.h"
#include "HistorySql.h"
#include "RawPacketCodec.h"
#include "RecordingWriterPriority.h"
#include <QJsonDocument>
#include <QJsonArray>
#include <QDir>
#include <QFileInfo>
#include <QDateTime>
#include <QLockFile>
#include <QStorageInfo>
#include <QSaveFile>
#include <QUuid>
#ifdef Q_OS_WIN
#include <windows.h>
#endif
using namespace HistorySql;
namespace {
// Commit raw packets together. FULL synchronous mode makes each transaction
// incur a durable flush, so waking for every packet defeats batching.
constexpr qsizetype rawBatchPackets = 2048;
constexpr qint64 rawBatchWaitMs = 20;
void passiveCheckpoint(QSqlDatabase& database,qint64* busyCount)
{
    QSqlQuery query(database);
    if(!query.exec(QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"))){
        if(isBusyOrLocked(query.lastError())){
            const auto context=HistorySql::databaseConnectionContext(database);
            HistorySql::makeSqlFailure(query.lastError(),context.databasePath,context.role,
                QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"),QStringLiteral("exec"),
                QStringLiteral("inactive"));
            if(busyCount)++*busyCount;
            query.finish();
            return;
        }
        HistorySql::fail(query.lastError(),database,QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"),
                         QStringLiteral("exec"),QStringLiteral("inactive"));
    }
    if(!query.next()) {
        if(query.lastError().isValid()&&isBusyOrLocked(query.lastError())) {
            const auto context=HistorySql::databaseConnectionContext(database);
            HistorySql::makeSqlFailure(query.lastError(),context.databasePath,context.role,
                QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"),QStringLiteral("step"),
                QStringLiteral("inactive"));
            if(busyCount)++*busyCount;
            query.finish();
            return;
        }
        if(query.lastError().isValid())
            HistorySql::fail(query.lastError(),query,QStringLiteral("step"),QStringLiteral("inactive"));
        HistorySql::fail(QStringLiteral("PASSIVE checkpoint returned no status row."));
    }
    if(query.value(0).toInt()!=0&&busyCount)++*busyCount;
    query.finish();
}
}

HistoryStore::HistoryStore(QObject* parent) : QObject(parent) {}
HistoryStore::~HistoryStore() { stop(); }
void HistoryStore::rememberFailureLocked(const QString& message) {
    const QJsonObject priorSqlFailure=lastFailure_.value(QStringLiteral("sqlite_lock_failure")).toObject();
    lastFailure_={{QStringLiteral("error"),message},
        {QStringLiteral("session_id"),session_},
        {QStringLiteral("accepted"),QString::number(accepted_)},
        {QStringLiteral("committed"),QString::number(committed_)},
        {QStringLiteral("pending"),QString::number(pendingCount_)},
        {QStringLiteral("rejected"),QString::number(rejected_)}};
    if(!priorSqlFailure.isEmpty())lastFailure_.insert(QStringLiteral("sqlite_lock_failure"),priorSqlFailure);
}
void HistoryStore::setQueueLimits(int packets, qint64 bytes) {
    QMutexLocker lock(&mutex_);
    if (!worker_ || !worker_->isRunning()) { maxPackets_ = qMax(1, packets); maxBytes_ = qMax(qint64(1), bytes); }
}
bool HistoryStore::start(const QString& root, QString* error, bool separateObservations, Origin origin) {
    if (worker_ && worker_->isRunning()) { if (error) *error = QStringLiteral("历史记录仍在运行或排空。"); return false; }
    stop();
    const auto failStart=[&](const QString& message) {
        {QMutexLocker lock(&mutex_);error_=message;rememberFailureLocked(message);}
        if(error)*error=message;
        return false;
    };
    const auto absolute = QFileInfo(root).absoluteFilePath();
    bool network = absolute.startsWith(QStringLiteral("//")) || absolute.startsWith(QStringLiteral("\\\\"));
#ifdef Q_OS_WIN
    const QString drive = QStorageInfo(absolute).rootPath();
    network = network || GetDriveTypeW(reinterpret_cast<LPCWSTR>(drive.utf16())) == DRIVE_REMOTE;
#endif
    if (root.trimmed().isEmpty() || network)
        return failStart(QStringLiteral("历史库必须使用本机可写目录，不能使用网络共享。"));
    {
        QMutexLocker lock(&mutex_);
        queue_.clear(); sequence_ = accepted_ = committed_ = rejected_ = 0;
        pendingCount_ = pendingBytes_ = peakBytes_ = writeMs_ = checkpointMs_ = walBytes_ = 0;
        busyRetryCount_ = checkpointBusyCount_ = writerWaitNs_ = 0;
        error_.clear(); stopping_ = false; state_ = QStringLiteral("STARTING");
        session_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
        path_ = QDir(absolute).filePath(session_ + QStringLiteral(".sqlite")); clock_.start();
    }
    worker_.reset(QThread::create([this, absolute, separateObservations, origin] { run(absolute, separateObservations, origin); }));
    worker_->start();
    QElapsedTimer startup;
    startup.start();
    QMutexLocker lock(&mutex_);
    while (state_ == QStringLiteral("STARTING")) {
        const qint64 remaining = 10000 - startup.elapsed();
        if (remaining <= 0 || !initialized_.wait(&mutex_, static_cast<unsigned long>(remaining))) {
            lock.unlock();
            stop();
            if (error) *error = QStringLiteral("等待历史数据库初始化超时；UDP 数据源未启动。");
            return false;
        }
    }
    if (state_ != QStringLiteral("RECORDING")) {
        const QString startupError = error_;
        lock.unlock();
        stop();
        if (error) *error = startupError.isEmpty()
            ? QStringLiteral("历史数据库未能进入记录状态。") : startupError;
        return false;
    }
    return true;
}
void HistoryStore::requestStop() {
    QMutexLocker lock(&mutex_); stopping_ = true;
    if (state_ == QStringLiteral("RECORDING") || state_ == QStringLiteral("STARTING")) state_ = QStringLiteral("DRAINING");
    ready_.wakeAll();
}
void HistoryStore::stop() {
    requestStop();
    if (worker_) { worker_->wait(); worker_.reset(); }
    QMutexLocker lock(&mutex_);
    recordingFileGuard_.reset();
}
std::shared_ptr<QLockFile> HistoryStore::recordingFileGuard() const {
    QMutexLocker lock(&mutex_);
    return recordingFileGuard_;
}
bool HistoryStore::append(const QByteArray& bytes, const QString& source, const QString& channel, qint64 receiveNs) {
    return appendWithToken(bytes,source,channel,receiveNs).isValid();
}
TelemetryRecordToken HistoryStore::appendWithToken(const QByteArray& bytes,const QString& source,
    const QString& channel,qint64 receiveNs,const QString& epoch) {
    QString faultText;
    TelemetryRecordToken acceptedToken;
    {
        QMutexLocker lock(&mutex_);
        if (state_ == QStringLiteral("STOPPED") || (stopping_ && state_ != QStringLiteral("FAULT"))) return {};
        if (state_ == QStringLiteral("FAULT")) { ++rejected_; return {}; }
        if (pendingCount_ >= maxPackets_ || pendingBytes_ + bytes.size() > maxBytes_) {
            ++rejected_; state_ = QStringLiteral("FAULT"); stopping_ = true;
            error_ = QStringLiteral("历史记录出现缺口：写入队列达到上限；请停止后检查诊断。");
            faultText = error_; rememberFailureLocked(error_); ready_.wakeAll();
        } else {
            const qint64 sequence=++sequence_;
            queue_.push_back({bytes, source, channel, epoch, sequence, receiveNs, clock_.nsecsElapsed()});
            ++accepted_; ++pendingCount_; pendingBytes_ += bytes.size(); peakBytes_ = qMax(peakBytes_, pendingBytes_);
            acceptedToken={session_,sequence};
            if(queue_.size()==1 || queue_.size()==rawBatchPackets) ready_.wakeOne();
        }
    }
    if (!faultText.isEmpty()) emit fault(faultText);
    return acceptedToken;
}
QJsonObject HistoryStore::status() const {
    QMutexLocker lock(&mutex_);
    return {{"schema_version",4},{"state",state_},{"error",error_},
        {"last_failure",lastFailure_},{"session_id",session_},
        {"accepted",QString::number(accepted_)},{"committed",QString::number(committed_)},
        {"rejected",QString::number(rejected_)},{"pending",QString::number(pendingCount_)},
        {"queue_bytes",QString::number(pendingBytes_)},{"peak_queue_bytes",QString::number(peakBytes_)},
        {"write_ms",QString::number(writeMs_)},{"checkpoint_ms",QString::number(checkpointMs_)},
        {"busy_retry_count",QString::number(busyRetryCount_)},
        {"writer_priority_wait_ns",QString::number(writerWaitNs_)},
        {"checkpoint_busy_count",QString::number(checkpointBusyCount_)},
        {"wal_bytes",QString::number(walBytes_)},{"sqlite_version",sqliteVersion_},
        {"journal_mode",journalMode_},{"synchronous",synchronous_},{"compile_options",compileOptions_},
        {"receive_time_basis","UTC epoch ns; clock resolution milliseconds"}};
}
void HistoryStore::run(QString root, bool separateObservations, Origin origin) {
    try {
        const QString diagnosticPath=path_+QStringLiteral(".lock-diagnostic.json");
        ScopedLockObserver lockObserver([this,diagnosticPath](const SqlFailure& failure) {
            QJsonObject snapshot;
            QMutexLocker lock(&mutex_);
            QJsonObject diagnostic=failure.diagnosticJson();
            diagnostic.insert(QStringLiteral("thread_id"),QString::number(quintptr(QThread::currentThreadId())));
            diagnostic.insert(QStringLiteral("session_id"),session_);
            diagnostic.insert(QStringLiteral("accepted"),QString::number(accepted_));
            diagnostic.insert(QStringLiteral("committed"),QString::number(committed_));
            diagnostic.insert(QStringLiteral("pending"),QString::number(pendingCount_));
            diagnostic.insert(QStringLiteral("rejected"),QString::number(rejected_));
            diagnostic.insert(QStringLiteral("recording_state"),state_);
            diagnostic.insert(QStringLiteral("checkpoint_busy_count"),QString::number(checkpointBusyCount_));
            diagnostic.insert(QStringLiteral("wal_bytes"),QString::number(walBytes_));
            lastFailure_.insert(QStringLiteral("sqlite_lock_failure"),diagnostic);
            snapshot=diagnostic;
            lock.unlock();
            QMetaObject::invokeMethod(this,[snapshot,diagnosticPath] {
                QSaveFile file(diagnosticPath);
                const QByteArray json=QJsonDocument(snapshot).toJson();
                if(!file.open(QIODevice::WriteOnly)||file.write(json)!=json.size()||!file.commit())
                    qWarning().noquote()<<"Raw SQLite lock diagnostic:"<<file.errorString()<<json.trimmed();
            },Qt::QueuedConnection);
        });
        if (!QDir().mkpath(root)) fail(QStringLiteral("无法创建历史目录。"));
        QLockFile owner(HistorySql::lockFilePath(QDir(root).filePath(QStringLiteral("writer.lock"))));
        if (!owner.tryLock(0)) fail(QStringLiteral("该历史目录已有写入进程。"));
        auto fileGuard=std::make_shared<QLockFile>(recordingFileLockPath(path_));
        fileGuard->setStaleLockTime(0); // A long recording is still an active owner.
        if(!fileGuard->tryLock(0))fail(QStringLiteral("该历史数据库已有写入进程。"));
        Connection c(path_,false,QStringLiteral("raw-recording-writer"));
        RecordingWriterPriority writerPriority(path_);
        auto version = sql(c.db, QStringLiteral("SELECT sqlite_version()")); version.next();
        const QString versionText = version.value(0).toString();
        version.finish();
        const auto parts = versionText.split('.');
        const int number = parts.value(0).toInt()*1000000 + parts.value(1).toInt()*1000 + parts.value(2).toInt();
        if (number < 3051003 && number != 3044006 && number != 3050007)
            fail(QStringLiteral("SQLite 版本不满足 WAL 修复要求：") + versionText);
        // A 4 KiB leaf fits only three incompressible 1 KiB packets plus metadata.
        // Choose the page size while this new file is still empty, before WAL.
        sql(c.db, QStringLiteral("PRAGMA page_size=16384"));
        auto wal = sql(c.db, QStringLiteral("PRAGMA journal_mode=WAL")); wal.next();
        const auto mode = wal.value(0).toString(); wal.finish();
        if (mode != QStringLiteral("wal")) fail(QStringLiteral("无法启用 WAL。"));
        sql(c.db, QStringLiteral("PRAGMA synchronous=FULL"));
        auto sync = sql(c.db, QStringLiteral("PRAGMA synchronous")); sync.next();
        const int effectiveSync = sync.value(0).toInt(); sync.finish();
        if (effectiveSync != 2) fail(QStringLiteral("synchronous=FULL 未生效。"));
        sql(c.db, QStringLiteral("PRAGMA wal_autocheckpoint=0"));
        QJsonArray options; auto opt = sql(c.db, QStringLiteral("PRAGMA compile_options"));
        while (opt.next()) options.append(opt.value(0).toString()); opt.finish();
        sql(c.db, QStringLiteral("CREATE TABLE session(id TEXT PRIMARY KEY, state TEXT, started_ns INTEGER, ended_ns INTEGER, rejected INTEGER DEFAULT 0, error TEXT, build TEXT, automatic INTEGER NOT NULL DEFAULT 0)"));
        sql(c.db, QStringLiteral("CREATE TABLE packet(seq INTEGER PRIMARY KEY, receive_ns INTEGER NOT NULL, monotonic_ns INTEGER NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, raw BLOB NOT NULL, raw_length INTEGER NOT NULL)"));
        // seq is the INTEGER PRIMARY KEY (rowid) and is already the
        // tie-breaker in this index for packets with the same timestamp.
        sql(c.db, QStringLiteral("CREATE INDEX packet_time ON packet(receive_ns)"));
        sql(c.db, QStringLiteral("CREATE TABLE record_boundary(seq INTEGER PRIMARY KEY,source TEXT NOT NULL,channel TEXT NOT NULL,epoch TEXT NOT NULL)"));
        if (separateObservations) {
            // Distinguish a missing sidecar from an old raw-only recording.
            sql(c.db, QStringLiteral("CREATE TABLE observation_sidecar_v2(marker INTEGER PRIMARY KEY)"));
        }
        sql(c.db, QStringLiteral("PRAGMA user_version=4"));
        QSqlQuery session(c.db); session.prepare(QStringLiteral("INSERT INTO session(id,state,started_ns,build,automatic) VALUES(?,'RECORDING',?,?,?)"));
        session.addBindValue(session_); session.addBindValue(QDateTime::currentMSecsSinceEpoch()*1000000LL);
        session.addBindValue(QStringLiteral("VTSuite/") + QStringLiteral(VTSUITE_RUNTIME_VERSION));
        session.addBindValue(origin == Origin::Automatic ? 1 : 0); exec(session);
        {
            QMutexLocker lock(&mutex_); recordingFileGuard_=fileGuard; sqliteVersion_ = versionText; journalMode_ = mode; synchronous_ = effectiveSync; compileOptions_ = options;
            if (state_ == QStringLiteral("STARTING")) state_ = QStringLiteral("RECORDING");
            initialized_.wakeAll();
        }
        QHash<QString,QString> epochBySourceChannel;
        QElapsedTimer checkpoint; checkpoint.start();
        qint64 checkpointBusyCount=0;
        for (;;) {
            std::deque<Packet> batch;
            {
                QMutexLocker lock(&mutex_);
                if (queue_.empty() && !stopping_) ready_.wait(&mutex_, 100);
                if (!stopping_ && !queue_.empty() && queue_.size() < rawBatchPackets) {
                    QElapsedTimer gather;
                    gather.start();
                    while (!stopping_ && queue_.size() < rawBatchPackets) {
                        const auto remaining = rawBatchWaitMs - gather.elapsed();
                        if (remaining <= 0) break;
                        ready_.wait(&mutex_, static_cast<unsigned long>(remaining));
                    }
                }
                while (!queue_.empty() && batch.size() < rawBatchPackets) {
                    batch.push_back(std::move(queue_.front()));
                    queue_.pop_front();
                }
                if (batch.empty() && stopping_) break;
            }
            if (batch.empty()) continue;
            QElapsedTimer elapsed; elapsed.start();
            qint64 bytes = 0;
            for (const auto& packet : batch) bytes += packet.bytes.size();
            {
                QElapsedTimer writerWait;writerWait.start();
                const auto turn=writerPriority.acquire(true);
                {QMutexLocker lock(&mutex_);writerWaitNs_+=writerWait.nsecsElapsed();}
                HistorySql::retryTransientLocks([&] {
                    // A retry replays this entire batch after rollback. Do not
                    // advance the in-memory epoch map until SQLite commits.
                    QHash<QString, QString> proposedEpochs = epochBySourceChannel;
                    if (!c.db.transaction())
                        HistorySql::fail(c.db.lastError(),c.db,QStringLiteral("BEGIN"),
                            QStringLiteral("exec"),QStringLiteral("inactive"));
                    ScopedTransactionState transactionState(QStringLiteral("active"));
                    try {
                        QSqlQuery insert(c.db);
                        insert.prepare(QStringLiteral("INSERT INTO packet VALUES(?,?,?,?,?,?,?)"));
                        QSqlQuery boundary(c.db);
                        boundary.prepare(QStringLiteral("INSERT INTO record_boundary(seq,source,channel,epoch) VALUES(?,?,?,?)"));
                        for (const auto& packet : batch) {
                            insert.bindValue(0,packet.sequence); insert.bindValue(1,packet.receiveNs); insert.bindValue(2,packet.monotonicNs);
                            insert.bindValue(3,packet.source); insert.bindValue(4,packet.channel);
                            const auto stored=RawPacketCodec::encode(packet.bytes);
                            insert.bindValue(5,stored.isNull() ? QByteArray("") : stored); insert.bindValue(6,packet.bytes.size());
                            exec(insert);
                            if(!packet.epoch.isEmpty()) {
                                const QString key=packet.source+QChar(0x1f)+packet.channel;
                                auto previous=proposedEpochs.constFind(key);
                                if(previous==proposedEpochs.cend()||previous.value()!=packet.epoch) {
                                    boundary.bindValue(0,packet.sequence);boundary.bindValue(1,packet.source);
                                    boundary.bindValue(2,packet.channel);boundary.bindValue(3,packet.epoch);exec(boundary);
                                }
                                proposedEpochs.insert(key,packet.epoch);
                            }
                        }
                        if (!c.db.commit())
                            HistorySql::fail(c.db.lastError(),c.db,QStringLiteral("COMMIT"),
                                QStringLiteral("exec"),QStringLiteral("active"));
                    } catch (...) {
                        // In SQLite, a BUSY COMMIT leaves the transaction active.
                        // Roll it back before considering a replay of its inserts.
                        HistorySql::rollbackOrFail(c.db);
                        throw;
                    }
                    epochBySourceChannel.swap(proposedEpochs);
                }, [&] {
                    QMutexLocker lock(&mutex_);
                    ++busyRetryCount_;
                });
            }
            qint64 committedUpper=0;QString committedSession;
            { QMutexLocker lock(&mutex_); committed_ += batch.size(); pendingCount_ -= batch.size(); pendingBytes_ -= bytes; writeMs_ += elapsed.elapsed(); committedUpper=committed_;committedSession=session_; }
            emit rawCommitted(committedSession,committedUpper);
            if (checkpoint.elapsed() >= 1000) {
                elapsed.restart();
                passiveCheckpoint(c.db,&checkpointBusyCount);
                QMutexLocker lock(&mutex_);
                checkpointBusyCount_=checkpointBusyCount;
                checkpointMs_ += elapsed.elapsed();
                walBytes_ = QFileInfo(path_ + QStringLiteral("-wal")).size();
                checkpoint.restart();
            }
        }
        const auto final = status();
        {
            const auto turn=writerPriority.acquire(true);
            HistorySql::retryTransientLocks([&] {
                QSqlQuery finish(c.db);
                finish.prepare(QStringLiteral("UPDATE session SET state=?,ended_ns=?,rejected=?,error=?"));
                finish.addBindValue(final.value("state").toString() == QStringLiteral("FAULT") ? QStringLiteral("FAULT") : QStringLiteral("CLOSED"));
                finish.addBindValue(QDateTime::currentMSecsSinceEpoch()*1000000LL);
                finish.addBindValue(final.value("rejected").toString().toLongLong());
                finish.addBindValue(final.value("error").toString());
                exec(finish);
            },[&] { QMutexLocker lock(&mutex_); ++busyRetryCount_; });
        }
        // The observation writer may still be committing the final raw batch.
        // A blocking truncate checkpoint can lock it out during this drain.
        // SQLite cleans up the WAL when the last connection closes.
        passiveCheckpoint(c.db,&checkpointBusyCount);
        {QMutexLocker lock(&mutex_);checkpointBusyCount_=checkpointBusyCount;}
        QString finishedSession,finishedState,finishedError;qint64 finishedUpper=0;
        {QMutexLocker lock(&mutex_); if (state_ != QStringLiteral("FAULT")) state_ = QStringLiteral("STOPPED");
            finishedSession=session_;finishedState=state_;finishedError=error_;finishedUpper=committed_;}
        emit recordingFinished(finishedSession,finishedUpper,finishedState,finishedError);
    } catch (const std::exception& e) {
        const QString message = QString::fromUtf8(e.what());
        QString finishedSession;qint64 finishedUpper=0;
        { QMutexLocker lock(&mutex_); state_ = QStringLiteral("FAULT"); error_ = message;
            rememberFailureLocked(message);stopping_ = true; initialized_.wakeAll();finishedSession=session_;finishedUpper=committed_; }
        emit fault(message);
        emit recordingFinished(finishedSession,finishedUpper,QStringLiteral("FAULT"),message);
    }
}
