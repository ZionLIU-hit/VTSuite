#include "ObservationShards.h"
#include "ShardArchive.h"

#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QSqlQuery>
#include <QThread>
#include <QUuid>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <utility>

namespace VtmHistory {
namespace {
using HistorySql::Connection;
using HistorySql::sql;
using HistorySql::fail;

QString rootFor(QSqlDatabase& db)
{
    return HistorySql::databaseConnectionContext(db).databasePath+QStringLiteral(".parts");
}
QString part(const QString& root,qint64 id)
{
    return root+(id ? QStringLiteral("/hot-%1.sqlite").arg(id,8,10,QLatin1Char('0'))
                    : QStringLiteral("/archive.sqlite"));
}
QVariant scalar(QSqlDatabase& db,const QString& text)
{
    auto q=sql(db,text);
    if (!q.next()) fail(QStringLiteral("Missing observation shard metadata"));
    return q.value(0);
}
QString ownerOf(QSqlDatabase& db)
{
    auto value=scalar(db,QStringLiteral("SELECT value FROM observation_metadata WHERE key='shard_owner'")).toString();
    if (QUuid(value).isNull()) fail(QStringLiteral("Invalid observation shard identity"));
    return value;
}
void verify(QSqlDatabase& db,const QString& owner,qint64 id)
{
    auto q=sql(db,QStringLiteral("SELECT owner,id FROM part_identity"));
    if (!q.next() || q.value(0).toString()!=owner || q.value(1).toLongLong()!=id || q.next())
        fail(QStringLiteral("Observation shard does not belong to this recording"));
}
void setup(QSqlDatabase& db)
{
    if (scalar(db,QStringLiteral("PRAGMA journal_mode=WAL")).toString()!=QStringLiteral("wal"))
        fail(QStringLiteral("Observation shards require WAL"));
    sql(db,QStringLiteral("PRAGMA synchronous=FULL"));
    sql(db,QStringLiteral("PRAGMA cache_size=-16384"));
}
void initializePart(const QString& root,const QString& owner,qint64 id,bool standby=false)
{
    const auto path=part(root,id)+(standby?QStringLiteral(".ready"):QString{});
    if (QFileInfo::exists(path)) {
        Connection existing(path,true);
        verify(existing.db,owner,id);
        return;
    }
    // Only publish fully closed, initialized files. An interrupted prepare can
    // never overwrite a previously published shard.
    const auto temp=path+QStringLiteral(".new-")+QUuid::createUuid().toString(QUuid::Id128);
    {
        Connection c(temp);
        sql(c.db,QStringLiteral("BEGIN IMMEDIATE"));
        CompactObservationData::create(c.db);
        sql(c.db,QStringLiteral("CREATE TABLE part_identity(owner TEXT NOT NULL,id INTEGER PRIMARY KEY)"));
        QSqlQuery insert(c.db);
        HistorySql::prepare(insert,QStringLiteral("INSERT INTO part_identity VALUES(?,?)"));
        insert.addBindValue(owner);
        insert.addBindValue(id);
        HistorySql::exec(insert);
        if (!id) sql(c.db,QStringLiteral("CREATE TABLE archived_shard(id INTEGER PRIMARY KEY,"
            "first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,samples INTEGER NOT NULL)"));
        sql(c.db,QStringLiteral("COMMIT"));
        setup(c.db);
    }
    if (!QFile::rename(temp,path)) fail(QStringLiteral("Cannot publish observation shard ")+path);
}

// Serialize opening the archive snapshot with retirement only. No catalog
// mutex is held during archive work, hot appends or consumer iteration.
std::mutex leaseMutex;
QHash<QString,int> readers;
QHash<QString,QString> retired;
void collect(const QString& path,const QString& owner)
{
    const QFileInfo info(path);
    if (!info.isFile() || info.isSymLink() || QFileInfo(info.absolutePath()).isSymLink()) return;
    try {
        // A path may have been replaced since a long-lived cursor was opened.
        const auto id=info.completeBaseName().mid(4).toLongLong();
        if (id<1) return;
        // The last read-only connection leaves WAL/SHM files behind. Let
        // SQLite close them via a writable handle before reclaiming the
        // redundant database. Never unlink a WAL that may still be in use.
        {
            Connection check(path,false);
            verify(check.db,owner,id);
        }
        if (!QFileInfo::exists(path+QStringLiteral("-wal")) &&
            !QFileInfo::exists(path+QStringLiteral("-shm"))) QFile::remove(path);
    } catch (...) { /* Retain on any uncertainty. Reconciled when re-opened. */ }
}
struct ReadLease {
    QStringList paths;
    ~ReadLease()
    {
        for (const auto& path:paths) {
            QString owner;
            {
                std::lock_guard lock(leaseMutex);
                if (--readers[path]==0) {
                    readers.remove(path);
                    owner=retired.take(path);
                }
            }
            if (!owner.isEmpty()) collect(path,owner);
        }
    }
};
struct Job { qint64 id,first,last,samples; };
} // namespace

std::shared_ptr<ShardSnapshot> openShardSnapshot(QSqlDatabase& catalog)
{
    if (!scalar(catalog,QStringLiteral("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='hot_shard')")).toBool())
        return {};
    auto out=std::make_shared<ShardSnapshot>();
    auto lease=std::make_shared<ReadLease>();
    out->lease=lease;
    const auto root=rootFor(catalog);
    std::lock_guard lock(leaseMutex);
    const auto acquire=[&](qint64 id) -> QSqlDatabase& {
        const auto path=part(root,id);
        auto file=std::make_shared<Connection>(path,true,QStringLiteral("observation-shard-reader"));
        auto& db=file->db;
        sql(db,QStringLiteral("PRAGMA mmap_size=67108864"));
        sql(db,QStringLiteral("BEGIN"));
        out->files.push_back(std::move(file));
        if (id) {
            ++readers[path];
            lease->paths.push_back(path);
        }
        return db;
    };
    auto& archive=acquire(0);
    const auto watermark=scalar(archive,QStringLiteral("SELECT ifnull(MAX(id),0) FROM archived_shard")).toLongLong();
    sql(catalog,QStringLiteral("BEGIN"));
    const auto owner=ownerOf(catalog);
    verify(archive,owner,0);
    QSqlQuery hot(catalog);
    HistorySql::prepare(hot,QStringLiteral("SELECT id FROM hot_shard WHERE id>? ORDER BY id"));
    hot.addBindValue(watermark);
    HistorySql::exec(hot);
    qint64 expected=watermark;
    while (hot.next()) {
        const auto id=hot.value(0).toLongLong();
        if (id!=++expected) fail(QStringLiteral("Missing observation shard"));
        verify(acquire(id),owner,id); // first read pins the hot WAL snapshot
    }
    if (hot.lastError().isValid()) fail(hot.lastError());
    return out;
}

void ObservationShards::create(QSqlDatabase& catalog)
{
    const auto root=rootFor(catalog);
    if (!QDir().mkpath(root) || QFileInfo(root).isSymLink() || QFileInfo::exists(part(root,0)))
        fail(QStringLiteral("Cannot create private observation shard directory ")+root);
    const auto owner=QUuid::createUuid().toString();
    QSqlQuery q(catalog);
    HistorySql::prepare(q,QStringLiteral("INSERT INTO observation_metadata VALUES('shard_owner',?)"));
    q.addBindValue(owner);
    HistorySql::exec(q);
    sql(catalog,QStringLiteral("CREATE TABLE hot_shard(id INTEGER PRIMARY KEY,first_sequence INTEGER NOT NULL,"
        "last_sequence INTEGER,samples INTEGER NOT NULL DEFAULT 0)"));
    initializePart(root,owner,0);
}

struct ObservationShards::Impl {
    QSqlDatabase& catalog;
    const QString root,owner;
    const QSet<qint64> states;
    const int limit;
    std::unique_ptr<Connection> hot;
    qint64 id=1,first=1,high=0,complete=0,samples=0,bytes=0,batches=0;
    QElapsedTimer age;
    std::mutex mutex;
    std::condition_variable wake;
    std::deque<Job> pending;
    bool stopping=false;
    qint64 prepareId=0,readyId=0;
    QString failure;
    std::unique_ptr<QThread> thread;

    Impl(QSqlDatabase& db,const QSet<qint64>& variables,int rotation)
        :catalog(db),root(rootFor(db)),owner(ownerOf(db)),states(variables),limit(rotation)
    {
        Connection cold(part(root,0),true);
        verify(cold.db,owner,0);
        const auto watermark=scalar(cold.db,QStringLiteral("SELECT ifnull(MAX(id),0) FROM archived_shard")).toLongLong();
        auto list=sql(db,QStringLiteral("SELECT id,first_sequence,last_sequence,samples FROM hot_shard ORDER BY id"));
        while (list.next()) {
            if (id!=list.value(0).toLongLong() || first!=list.value(1).toLongLong() || hot)
                fail(QStringLiteral("Invalid observation shard sequence"));
            if (list.value(2).isNull()) {
                openHot(false);
                auto stat=sql(hot->db,QStringLiteral("SELECT ifnull(SUM(samples),0),ifnull(MAX(last_sequence),0),"
                    "ifnull(SUM(length(payload)),0) FROM compact_block"));
                if (!stat.next()) fail(QStringLiteral("Cannot restore open observation shard"));
                samples=stat.value(0).toLongLong();
                high=qMax(high,stat.value(1).toLongLong());
                bytes=stat.value(2).toLongLong();
                complete=qMax(complete,scalar(db,QStringLiteral("SELECT ifnull(MAX(last_sequence),0) FROM global_coverage")).toLongLong());
                if (scalar(db,QStringLiteral("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='packet_rejection')")).toBool())
                    complete=qMax(complete,scalar(db,QStringLiteral("SELECT ifnull(MAX(sequence),0) FROM packet_rejection")).toLongLong());
                continue;
            }
            high=complete=list.value(2).toLongLong();
            if (id>watermark || QFileInfo::exists(part(root,id)))
                pending.push_back({id,first,high,list.value(3).toLongLong()});
            ++id;
            first=high+1;
        }
        if (list.lastError().isValid()) fail(list.lastError());
        if (watermark>=id) fail(QStringLiteral("Archive ahead of observation catalog"));
        if (!hot && id==1) openHot(true);
        prepareId=hot?id+1:id;
        thread.reset(QThread::create([this]{run();}));
        thread->start(QThread::LowPriority);
    }
    void openHot(bool create)
    {
        const auto path=part(root,id);
        if (create) {
            bool ready=false;
            {
                std::lock_guard lock(mutex);
                if (readyId==id) { readyId=0; ready=true; }
            }
            if (!ready || !QFile::rename(path+QStringLiteral(".ready"),path))
                initializePart(root,owner,id);
        } else if (!QFileInfo::exists(path)) {
            fail(QStringLiteral("Missing open observation shard"));
        }
        auto next=std::make_unique<Connection>(part(root,id),false,QStringLiteral("derived-observation-writer"));
        verify(next->db,owner,id);
        setup(next->db);
        if (create) {
            QSqlQuery add(catalog);
            HistorySql::prepare(add,QStringLiteral("INSERT INTO hot_shard(id,first_sequence) VALUES(?,?)"));
            add.addBindValue(id);
            add.addBindValue(first);
            HistorySql::exec(add);
        }
        hot=std::move(next);
        age.start();
        {
            std::lock_guard lock(mutex);
            prepareId=id+1;
        }
        wake.notify_one();
    }

    void run()
    {
        std::unique_ptr<Connection> archive;
        for (;;) {
            std::unique_lock lock(mutex);
            wake.wait(lock,[&]{return stopping || !pending.empty() || prepareId;});
            if (!stopping && prepareId) {
                // Never wait on the writer or make it wait on preparation.
                const auto target=std::exchange(prepareId,0);
                const auto stale=std::exchange(readyId,0);
                lock.unlock();
                if (stale) QFile::remove(part(root,stale)+QStringLiteral(".ready"));
                try {
                    initializePart(root,owner,target,true);
                } catch (const std::exception&) {
                    // The foreground can still create the file on demand.
                    continue;
                }
                lock.lock();
                readyId=target;
                continue;
            }
            if (pending.empty()) {
                if (readyId) QFile::remove(part(root,readyId)+QStringLiteral(".ready"));
                return;
            }
            auto job=pending.front();
            lock.unlock();
            try {
                const auto path=part(root,job.id);
                HistorySql::retryTransientLocks([&] {
                    if (!archive) {
                        auto c=std::make_unique<Connection>(part(root,0),false,QStringLiteral("observation-archive"));
                        setup(c->db);
                        verify(c->db,owner,0);
                        archive=std::move(c);
                    }
                    Connection source(path,true);
                    verify(source.db,owner,job.id);
                    archiveSealedShard(source.db,archive->db,job.id,job.first,job.last,states,job.samples);
                });
                // After the cold commit, no new reader can select this hot
                // file. Never hold the snapshot lock while checkpointing it.
                bool inUse=false;
                {
                    std::lock_guard hold(leaseMutex);
                    inUse=readers.contains(path);
                    if (inUse) retired.insert(path,owner);
                }
                if (!inUse) collect(path,owner);
                lock.lock();
                pending.pop_front();
                failure.clear();
            } catch (const std::exception& e) {
                archive.reset();
                lock.lock();
                failure=QString::fromUtf8(e.what());
                // Keep the input and preserve publication order. Do not hold
                // up stop on a persistent disk error or an external lock.
                if (stopping || wake.wait_for(lock,std::chrono::seconds(5),[&]{return stopping;}))
                    return;
            }
        }
    }
    void seal()
    {
        if (!hot || complete<first || complete<high) return;
        QSqlQuery q(catalog);
        HistorySql::prepare(q,QStringLiteral("UPDATE hot_shard SET last_sequence=?,samples=? WHERE id=? AND last_sequence IS NULL"));
        q.addBindValue(complete);
        q.addBindValue(samples);
        q.addBindValue(id);
        HistorySql::exec(q);
        if (q.numRowsAffected()!=1) fail(QStringLiteral("Failed to seal observation shard"));
        hot.reset();
        {
            std::lock_guard lock(mutex);
            pending.push_back({id,first,complete,samples});
        }
        wake.notify_one();
        ++id;
        high=complete;
        first=complete+1;
        samples=bytes=batches=0;
    }
    void join()
    {
        {
            std::lock_guard lock(mutex);
            stopping=true;
        }
        wake.notify_one();
        thread->wait();
    }
    ~Impl() { join(); }
};

ObservationShards::ObservationShards(QSqlDatabase& db,const QSet<qint64>& states,int rotation)
    :impl_(std::make_unique<Impl>(db,states,rotation)) {}
ObservationShards::~ObservationShards()=default;
qint64 ObservationShards::upper() const {return impl_->high;}
qint64 ObservationShards::sealedThrough() const {return impl_->first-1;}
QSqlDatabase& ObservationShards::active()
{
    if (impl_->stopping) fail(QStringLiteral("Observation recording already sealed"));
    if (!impl_->hot) impl_->openHot(true);
    return impl_->hot->db;
}
void ObservationShards::appended(qint64 count,qint64 bytes,qint64 last)
{
    impl_->samples+=count;
    impl_->bytes+=bytes;
    impl_->high=qMax(impl_->high,last);
    ++impl_->batches;
}
void ObservationShards::finalized(qint64 last)
{
    if (last<impl_->first) return;
    active();
    impl_->complete=qMax(impl_->complete,last);
    if (impl_->batches>=impl_->limit || impl_->age.hasExpired(60000) || impl_->bytes>=128*1024*1024)
        impl_->seal();
}
void ObservationShards::finish()
{
    impl_->seal();
    impl_->join();
}
QString ObservationShards::error() const {std::lock_guard lock(impl_->mutex);return impl_->failure;}
qint64 ObservationShards::backlog() const {std::lock_guard lock(impl_->mutex);return qint64(impl_->pending.size());}
} // namespace VtmHistory
