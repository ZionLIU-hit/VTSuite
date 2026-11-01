#include "HistoryStore.h"
#include "HistorySql.h"

#include <QJsonDocument>
#include <QJsonArray>
#include <QDir>
#include <QFileInfo>
#include <QDateTime>
#include <QLockFile>
#include <QStorageInfo>
#include <QUuid>
#ifdef Q_OS_WIN
#include <windows.h>
#endif
using namespace HistorySql;

HistoryStore::HistoryStore(QObject* parent) : QObject(parent) {}
HistoryStore::~HistoryStore() { stop(); }
void HistoryStore::setQueueLimits(int packets, qint64 bytes) {
    QMutexLocker lock(&mutex_);
    if (!worker_ || !worker_->isRunning()) { maxPackets_ = qMax(1, packets); maxBytes_ = qMax(qint64(1), bytes); }
}
bool HistoryStore::start(const QString& root, QString* error) {
    if (worker_ && worker_->isRunning()) { if (error) *error = QStringLiteral("历史记录仍在运行或排空。"); return false; }
    stop();
    const auto absolute = QFileInfo(root).absoluteFilePath();
    bool network = absolute.startsWith(QStringLiteral("//")) || absolute.startsWith(QStringLiteral("\\\\"));
#ifdef Q_OS_WIN
    const QString drive = QStorageInfo(absolute).rootPath();
    network = network || GetDriveTypeW(reinterpret_cast<LPCWSTR>(drive.utf16())) == DRIVE_REMOTE;
#endif
    if (root.trimmed().isEmpty() || network) {
        if (error) *error = QStringLiteral("历史库必须使用本机可写目录，不能使用网络共享。"); return false;
    }
    {
        QMutexLocker lock(&mutex_);
        queue_.clear(); sequence_ = accepted_ = committed_ = rejected_ = 0;
        pendingCount_ = pendingBytes_ = peakBytes_ = writeMs_ = checkpointMs_ = walBytes_ = 0;
        error_.clear(); stopping_ = false; state_ = QStringLiteral("STARTING");
        session_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
        path_ = QDir(absolute).filePath(session_ + QStringLiteral(".sqlite")); clock_.start();
    }
    worker_.reset(QThread::create([this, absolute] { run(absolute); }));
    worker_->start();
    QElapsedTimer startup;
    startup.start();
    QMutexLocker lock(&mutex_);
    while (state_ == QStringLiteral("STARTING")) {
        const qint64 remaining = 5000 - startup.elapsed();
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
void HistoryStore::stop() { requestStop(); if (worker_) { worker_->wait(); worker_.reset(); } }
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
            faultText = error_; ready_.wakeAll();
        } else {
            const qint64 sequence=++sequence_;
            queue_.push_back({bytes, source, channel, epoch, sequence, receiveNs, clock_.nsecsElapsed()});
            ++accepted_; ++pendingCount_; pendingBytes_ += bytes.size(); peakBytes_ = qMax(peakBytes_, pendingBytes_);
            acceptedToken={session_,sequence};
            ready_.wakeOne();
        }
    }
    if (!faultText.isEmpty()) emit fault(faultText);
    return acceptedToken;
}
QJsonObject HistoryStore::status() const {
    QMutexLocker lock(&mutex_);
    return {{"schema_version",3},{"state",state_},{"error",error_},{"session_id",session_},
        {"accepted",QString::number(accepted_)},{"committed",QString::number(committed_)},
        {"rejected",QString::number(rejected_)},{"pending",QString::number(pendingCount_)},
        {"queue_bytes",QString::number(pendingBytes_)},{"peak_queue_bytes",QString::number(peakBytes_)},
        {"write_ms",QString::number(writeMs_)},{"checkpoint_ms",QString::number(checkpointMs_)},
        {"wal_bytes",QString::number(walBytes_)},{"sqlite_version",sqliteVersion_},
        {"journal_mode",journalMode_},{"synchronous",synchronous_},{"compile_options",compileOptions_},
        {"receive_time_basis","UTC epoch ns; clock resolution milliseconds"}};
}
void HistoryStore::run(QString root) {
    try {
        if (!QDir().mkpath(root)) fail(QStringLiteral("无法创建历史目录。"));
        QLockFile owner(HistorySql::lockFilePath(QDir(root).filePath(QStringLiteral("writer.lock"))));
        if (!owner.tryLock(0)) fail(QStringLiteral("该历史目录已有写入进程。"));
        Connection c(path_);
        auto version = sql(c.db, QStringLiteral("SELECT sqlite_version()")); version.next();
        const QString versionText = version.value(0).toString();
        const auto parts = versionText.split('.');
        const int number = parts.value(0).toInt()*1000000 + parts.value(1).toInt()*1000 + parts.value(2).toInt();
        if (number < 3051003 && number != 3044006 && number != 3050007)
            fail(QStringLiteral("SQLite 版本不满足 WAL 修复要求：") + versionText);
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
        sql(c.db, QStringLiteral("CREATE TABLE session(id TEXT PRIMARY KEY, state TEXT, started_ns INTEGER, ended_ns INTEGER, rejected INTEGER DEFAULT 0, error TEXT, build TEXT)"));
        sql(c.db, QStringLiteral("CREATE TABLE packet(seq INTEGER PRIMARY KEY, receive_ns INTEGER NOT NULL, monotonic_ns INTEGER NOT NULL, source TEXT NOT NULL, channel TEXT NOT NULL, raw BLOB NOT NULL, raw_length INTEGER NOT NULL)"));
        sql(c.db, QStringLiteral("CREATE INDEX packet_time ON packet(receive_ns,seq)"));
        sql(c.db, QStringLiteral("CREATE INDEX packet_source_time ON packet(source,receive_ns,seq)"));
        sql(c.db, QStringLiteral("CREATE TABLE record_boundary(seq INTEGER PRIMARY KEY,source TEXT NOT NULL,channel TEXT NOT NULL,epoch TEXT NOT NULL)"));
        sql(c.db, QStringLiteral("PRAGMA user_version=3"));
        QSqlQuery session(c.db); session.prepare(QStringLiteral("INSERT INTO session(id,state,started_ns,build) VALUES(?,'RECORDING',?,?)"));
        session.addBindValue(session_); session.addBindValue(QDateTime::currentMSecsSinceEpoch()*1000000LL);
        session.addBindValue(QStringLiteral("VTSuite/") + QString::fromLatin1(VTSUITE_RUNTIME_VERSION)); exec(session);
        {
            QMutexLocker lock(&mutex_); sqliteVersion_ = versionText; journalMode_ = mode; synchronous_ = effectiveSync; compileOptions_ = options;
            if (state_ == QStringLiteral("STARTING")) state_ = QStringLiteral("RECORDING");
            initialized_.wakeAll();
        }
        QHash<QString,QString> epochBySourceChannel;
        QElapsedTimer checkpoint; checkpoint.start();
        for (;;) {
            std::deque<Packet> batch;
            {
                QMutexLocker lock(&mutex_);
                if (queue_.empty() && !stopping_) ready_.wait(&mutex_, 100);
                if (!stopping_ && queue_.size() < 256) ready_.wait(&mutex_, 20);
                while (!queue_.empty() && batch.size() < 256) { batch.push_back(std::move(queue_.front())); queue_.pop_front(); }
                if (batch.empty() && stopping_) break;
            }
            if (batch.empty()) continue;
            QElapsedTimer elapsed; elapsed.start();
            if (!c.db.transaction()) fail(c.db.lastError().text());
            QSqlQuery insert(c.db);
            insert.prepare(QStringLiteral("INSERT INTO packet VALUES(?,?,?,?,?,?,?)"));
            QSqlQuery boundary(c.db);
            boundary.prepare(QStringLiteral("INSERT INTO record_boundary(seq,source,channel,epoch) VALUES(?,?,?,?)"));
            qint64 bytes = 0;
            for (const auto& packet : batch) {
                insert.bindValue(0,packet.sequence); insert.bindValue(1,packet.receiveNs); insert.bindValue(2,packet.monotonicNs);
                insert.bindValue(3,packet.source); insert.bindValue(4,packet.channel);
                insert.bindValue(5,packet.bytes.isNull() ? QByteArray("") : packet.bytes); insert.bindValue(6,packet.bytes.size()); exec(insert); bytes += packet.bytes.size();
                if(!packet.epoch.isEmpty()) {
                    const QString key=packet.source+QChar(0x1f)+packet.channel;
                    auto previous=epochBySourceChannel.constFind(key);
                    if(previous==epochBySourceChannel.cend()||previous.value()!=packet.epoch) {
                        boundary.bindValue(0,packet.sequence);boundary.bindValue(1,packet.source);
                        boundary.bindValue(2,packet.channel);boundary.bindValue(3,packet.epoch);exec(boundary);
                    }
                    epochBySourceChannel.insert(key,packet.epoch);
                }
            }
            if (!c.db.commit()) fail(c.db.lastError().text());
            qint64 committedUpper=0;QString committedSession;
            { QMutexLocker lock(&mutex_); committed_ += batch.size(); pendingCount_ -= batch.size(); pendingBytes_ -= bytes; writeMs_ += elapsed.elapsed(); committedUpper=committed_;committedSession=session_; }
            emit rawCommitted(committedSession,committedUpper);
            if (checkpoint.elapsed() >= 1000) {
                elapsed.restart(); sql(c.db, QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"));
                QMutexLocker lock(&mutex_); checkpointMs_ += elapsed.elapsed(); walBytes_ = QFileInfo(path_ + QStringLiteral("-wal")).size(); checkpoint.restart();
            }
        }
        const auto final = status();
        QSqlQuery finish(c.db); finish.prepare(QStringLiteral("UPDATE session SET state=?,ended_ns=?,rejected=?,error=?"));
        finish.addBindValue(final.value("state").toString() == QStringLiteral("FAULT") ? QStringLiteral("FAULT") : QStringLiteral("CLOSED"));
        finish.addBindValue(QDateTime::currentMSecsSinceEpoch()*1000000LL); finish.addBindValue(final.value("rejected").toString().toLongLong());
        finish.addBindValue(final.value("error").toString()); exec(finish);
        sql(c.db, QStringLiteral("PRAGMA wal_checkpoint(TRUNCATE)"));
        QString finishedSession,finishedState,finishedError;qint64 finishedUpper=0;
        {QMutexLocker lock(&mutex_); if (state_ != QStringLiteral("FAULT")) state_ = QStringLiteral("STOPPED");
            finishedSession=session_;finishedState=state_;finishedError=error_;finishedUpper=committed_;}
        emit recordingFinished(finishedSession,finishedUpper,finishedState,finishedError);
    } catch (const std::exception& e) {
        const QString message = QString::fromUtf8(e.what());
        QString finishedSession;qint64 finishedUpper=0;
        { QMutexLocker lock(&mutex_); state_ = QStringLiteral("FAULT"); error_ = message; stopping_ = true; initialized_.wakeAll();finishedSession=session_;finishedUpper=committed_; }
        emit fault(message);
        emit recordingFinished(finishedSession,finishedUpper,QStringLiteral("FAULT"),message);
    }
}
