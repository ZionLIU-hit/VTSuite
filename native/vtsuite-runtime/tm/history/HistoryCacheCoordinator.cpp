#include "HistoryCacheCoordinator.h"
#include "HistorySql.h"
#include <QDateTime>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLockFile>
#include <QMutex>
#include <QMutexLocker>
#include <QHash>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QStandardPaths>
#include <QStorageInfo>
#include <QUuid>
#include <QSqlDatabase>
#include <QSqlQuery>
#include <QVector>
#include <limits>
#include <stdexcept>
#include <vector>
#ifdef Q_OS_WIN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace {
QMutex configurationMutex;
QString configuredDirectory;
QString testDirectory;
HistoryCacheCoordinator::Clock injectedClock;
QMutex usageMutex;
QHash<QString,qint64> pendingActualUse;
QHash<QString,qint64> persistedActualUse;
QHash<QString,QStringList> knownUseClosures;
QMutex diskReservationMutex;
qint64 reservedDiskBytes = 0;
constexpr qint64 defaultDiskBudget = 8LL * 1024 * 1024 * 1024;
constexpr qint64 defaultMinimumAvailable = 1024LL * 1024 * 1024;
struct DiskReservation {
    qint64 bytes = 0;
    QString destination;
    ~DiskReservation() { QMutexLocker lock(&diskReservationMutex); reservedDiskBytes -= bytes; }
};
QString usageKey(const QString& file) {
#ifdef Q_OS_WIN
    return file.toCaseFolded();
#else
    return file;
#endif
}
QString directory() {
    QMutexLocker guard(&configurationMutex);
    if(!testDirectory.isEmpty())return testDirectory;
    return configuredDirectory.isEmpty()?QDir(QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation)).filePath("history-cache"):configuredDirectory;
}
qint64 now() { QMutexLocker guard(&configurationMutex);return injectedClock?injectedClock():QDateTime::currentMSecsSinceEpoch(); }
QString path(const QString& value) {
    const auto absolute=QDir::cleanPath(QFileInfo(value).absoluteFilePath());
    QString ancestor=absolute;QStringList tail;
    for(;;) {
        const QFileInfo info(ancestor);QString canonical;
#ifdef Q_OS_WIN
        // Qt's canonicalFilePath may retain NTFS junction names. The supported
        // current deployment and releases directory must share one identity.
        const auto native=HistorySql::lockFilePath(ancestor);
        HANDLE handle=CreateFileW(reinterpret_cast<LPCWSTR>(native.utf16()),0,
            FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,nullptr,OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,nullptr);
        if(handle!=INVALID_HANDLE_VALUE) {
            constexpr DWORD flags=FILE_NAME_NORMALIZED|VOLUME_NAME_DOS;
            const DWORD required=GetFinalPathNameByHandleW(handle,nullptr,0,flags);
            if(required) {
                QString finalName(int(required),QChar('\0'));
                const DWORD written=GetFinalPathNameByHandleW(handle,reinterpret_cast<LPWSTR>(finalName.data()),required,flags);
                if(written&&written<required) {
                    finalName.resize(int(written));
                    if(finalName.startsWith("\\\\?\\UNC\\",Qt::CaseInsensitive))finalName="\\\\"+finalName.mid(8);
                    else if(finalName.startsWith("\\\\?\\"))finalName.remove(0,4);
                    canonical=finalName.replace('\\','/');
                }
            }
            CloseHandle(handle);
        }
#else
        canonical=info.canonicalFilePath();
#endif
        if(!canonical.isEmpty())return QDir::cleanPath(canonical+(tail.isEmpty()?QString():"/"+tail.join('/'))).replace('\\','/');
        const auto parent=info.absolutePath();if(parent==ancestor||parent.isEmpty())return QString(absolute).replace('\\','/');
        tail.prepend(info.fileName());ancestor=parent;
    }
}
bool equalPath(const QString& a,const QString& b) {
#ifdef Q_OS_WIN
    return a.compare(b,Qt::CaseInsensitive)==0;
#else
    return a==b;
#endif
}
bool within(const QString& file,const QString& root) {
#ifdef Q_OS_WIN
    return file.startsWith(root+'/',Qt::CaseInsensitive);
#else
    return file.startsWith(root+'/');
#endif
}
QString baseFamily(QString file) {for(const auto& suffix:QStringList{"-wal","-shm","-journal"})if(file.endsWith(suffix)){file.chop(suffix.size());break;}return path(file);}
qint64 directoryBytes(const QString& directory) {
    qint64 total=0;
    QDirIterator iterator(directory,QDir::Files|QDir::Hidden|QDir::NoSymLinks,QDirIterator::Subdirectories);
    while(iterator.hasNext()) {
        iterator.next();const qint64 bytes=iterator.fileInfo().size();
        if(bytes>0&&total>std::numeric_limits<qint64>::max()-bytes)return std::numeric_limits<qint64>::max();
        total+=qMax<qint64>(0,bytes);
    }
    return total;
}
QString columnarDirectory(const QString& file) {return file+QStringLiteral(".columns-v3");}
qint64 familyBytes(const QString& file) {
    qint64 total=0;for(const auto& suffix:QStringList{"","-wal","-shm","-journal"}) {
        const qint64 bytes=QFileInfo(file+suffix).size();
        if(bytes>0&&total>std::numeric_limits<qint64>::max()-bytes)return std::numeric_limits<qint64>::max();
        total+=qMax<qint64>(0,bytes);
    }
    const qint64 columns=directoryBytes(columnarDirectory(file));
    if(columns>0&&total>std::numeric_limits<qint64>::max()-columns)return std::numeric_limits<qint64>::max();
    return total+columns;
}
qint64 number(const QJsonObject& item,const char* key) {return item.value(key).toString().toLongLong();}
[[noreturn]] void fail(const QString& value) {throw std::runtime_error(value.toUtf8().constData());}
struct Ledger {
    QString dir;
    QLockFile gate;
    QJsonObject data;
    bool changed=false;
    Ledger():dir(directory()),gate(HistorySql::lockFilePath(QDir(dir).filePath("ledger.lock"))) {
        if(!QDir().mkpath(dir))fail("无法建立历史缓存账本目录。");
        gate.setStaleLockTime(0);
        if(!gate.tryLock(5000))fail("历史缓存管理正在被其他进程使用，请稍后重试。");
        QFile input(QDir(dir).filePath("ledger.json"));
        if(input.exists()) {
            if(!input.open(QIODevice::ReadOnly))fail("无法读取历史缓存账本。");
            QJsonParseError error;data=QJsonDocument::fromJson(input.readAll(),&error).object();
            if(error.error!=QJsonParseError::NoError||data.isEmpty())fail("历史缓存账本损坏，已停止自动清理。");
        } else {data={{"schema",1},{"automatic",true},{"days",15},{"roots",QJsonArray{}},{"items",QJsonArray{}}};changed=true;}
    }
    void save() {
        if(!changed)return;
        QSaveFile output(QDir(dir).filePath("ledger.json"));
        if(!output.open(QIODevice::WriteOnly)||output.write(QJsonDocument(data).toJson())<0||!output.commit())fail("历史缓存账本保存失败，已停止清理。");
        changed=false;
    }
};
int findItem(const QJsonArray& items,const QString& file) {
    for(int i=0;i<items.size();++i)if(equalPath(items.at(i).toObject().value("path").toString(),file))return i;
    return -1;
}
QString rootFor(const QJsonObject& data,const QString& file) {
    for(const auto& entry:data.value("roots").toArray()) {
        const auto root=entry.toString();if(within(file,QDir(root).filePath(".history-index")))return root;
    }return {};
}
QString inferredRoot(const QString& file) {const int offset=file.indexOf("/.history-index/");return offset<0?QString():file.left(offset);}
QString category(const QString& file) {
    const auto name=QFileInfo(file).fileName();
    if(name.contains(".invalid-"))return "quarantine";
    if(name=="catalog.sqlite")return "catalog";
    if(name=="target-state-v2.sqlite")return "target-state";
    if(file.contains("/raw-image-v1/")&&name.endsWith(".sqlite"))return "image-sample-chunks";
    if(file.contains("/packet-routes-v1/")&&name.endsWith(".bin"))return "route";
    if(name.startsWith("physical-")&&name.endsWith(".sqlite"))return "physical";
    static const QRegularExpression sample("^[A-Za-z0-9_-]+-s[0-9]+\\.sqlite$");
    if(sample.match(name).hasMatch()&&!file.contains("/results/"))return "sample-state-checkpoint";
    // An unregistered result or atomic residue does not prove ownership.
    return "unclassified";
}
bool removable(const QJsonObject& item) {
    const auto type=item.value("type").toString();
    return item.value("owned").toBool()&&type!="catalog"&&type!="unclassified";
}
void addRoot(Ledger& ledger,const QString& root) {
    auto roots=ledger.data.value("roots").toArray();for(const auto& value:roots)if(equalPath(value.toString(),root))return;
    roots.append(root);ledger.data.insert("roots",roots);ledger.changed=true;
}
int ensureItem(Ledger& ledger,const QString& file,const QString& explicitType={}) {
    auto items=ledger.data.value("items").toArray();int index=findItem(items,file);
    if(index<0) {
        const auto root=rootFor(ledger.data,file);const auto type=explicitType.isEmpty()?category(file):explicitType;
        const bool owned=!explicitType.isEmpty()||(!root.isEmpty()&&type!="unclassified");
        qint64 nextGeneration=qMax<qint64>(1,number(ledger.data,"next_generation"));
        for(const auto& value:items)nextGeneration=qMax(nextGeneration,number(value.toObject(),"generation")+1);
        ledger.data.insert("next_generation",QString::number(nextGeneration+1));
        QJsonObject item{{"id",QUuid::createUuid().toString(QUuid::WithoutBraces)},{"path",file},{"root",root},{"type",type},{"owned",owned},
            {"created_ms",QString::number(now())},{"last_used_ms",QString::number(now())},{"last_used_basis","registered conservatively; filesystem mtime is not usage"},
            {"generation",QString::number(nextGeneration)},{"state","READY"},{"dependencies",QJsonArray{}},{"bytes",QString::number(familyBytes(file))}};
        items.append(item);index=items.size()-1;ledger.data.insert("items",items);ledger.changed=true;
    } else if(!explicitType.isEmpty()) {
        auto item=items.at(index).toObject();
        if(item.value("type").toString()!=explicitType||!item.value("owned").toBool()) {
            item.insert("type",explicitType);item.insert("owned",true);item.insert("root",rootFor(ledger.data,file));
            items[index]=item;ledger.data.insert("items",items);ledger.changed=true;
        }
    }return index;
}
void scan(Ledger& ledger) {
    for(const auto& value:ledger.data.value("roots").toArray()) {
        const auto indexRoot=QDir(value.toString()).filePath(".history-index");
        QDirIterator iterator(indexRoot,QDir::Files|QDir::Hidden|QDir::NoSymLinks,QDirIterator::Subdirectories);
        while(iterator.hasNext()) {
            QString normalized=path(iterator.next());normalized.replace('\\','/');
            const int columnar=normalized.indexOf(QStringLiteral(".columns-v3/"),Qt::CaseInsensitive);
            if(columnar>=0)ensureItem(ledger,normalized.left(columnar));
            else ensureItem(ledger,baseFamily(normalized));
        }
    }
    auto items=ledger.data.value("items").toArray();
    for(int i=0;i<items.size();++i) {
        auto item=items.at(i).toObject();const auto file=item.value("path").toString();const auto bytes=familyBytes(file);
        // A completed cache removed by its own session cleanup cannot revive an
        // old coverage proof when a new file is later created at the same path.
        if(number(item,"bytes")>0&&bytes==0
            &&!QFileInfo::exists(file)&&!QFileInfo::exists(file+"-wal")&&!QFileInfo::exists(file+"-shm")
            &&!QFileInfo::exists(file+"-journal")&&!QFileInfo::exists(columnarDirectory(file))
            &&item.value("state").toString()=="READY") {
            item.insert("state","REMOVED");item.insert("generation",QString::number(number(item,"generation")+1));ledger.changed=true;
        }
        if(number(item,"bytes")!=bytes){item.insert("bytes",QString::number(bytes));ledger.changed=true;}
        // Interrupted evictions retain their invalid generation, even with leftovers.
        if(item.value("state").toString()=="EVICTING") {
            const bool remaining=QFileInfo::exists(file)||QFileInfo::exists(file+"-wal")
                ||QFileInfo::exists(file+"-shm")||QFileInfo::exists(file+"-journal")
                ||QFileInfo::exists(columnarDirectory(file));
            item.insert("state",remaining?"DELETE_FAILED":"REMOVED");
            item.insert("error",remaining?QString("上次清理中断，仍有文件留存；可安全重试。"):QString());ledger.changed=true;
        }
        items[i]=item;
    }ledger.data.insert("items",items);
}
QString leaseDirectory(const Ledger& ledger,const QJsonObject& item) {return QDir(ledger.dir).filePath("leases/"+item.value("id").toString());}
int users(const Ledger& ledger,const QJsonObject& item) {
    int count=0;const auto location=leaseDirectory(ledger,item);
    for(const auto& file:QDir(location).entryList({"*.lock"},QDir::Files)) {
        QLockFile probe(HistorySql::lockFilePath(QDir(location).filePath(file)));probe.setStaleLockTime(0);
        if(probe.tryLock(0))probe.unlock();else ++count;
    }return count;
}
// Ownership gates file deletion, not removal of metadata for absent atomic
// writer residues. Prune only facts whose invalid generation is no
// longer needed by a valid result. Invalidated results remain invalidated even
// after their removed source entry is compacted.
void compactRemoved(Ledger& ledger) {
    const auto items=ledger.data.value("items").toArray();
    QSet<QString> dependencies;
    for(const auto& value:items) {
        const auto item=value.toObject();
        if(item.value("state").toString()!="READY" || !QFileInfo::exists(item.value("path").toString()))continue;
        for(const auto& entry:item.value("dependencies").toArray())
            dependencies.insert(usageKey(entry.toObject().value("path").toString()));
    }
    QJsonArray kept;QStringList removedKeys;
    for(const auto& value:items) {
        const auto item=value.toObject();const auto file=item.value("path").toString();
        const auto key=usageKey(file);
        if(item.value("state").toString()=="EVICTING" || familyBytes(file)!=0
            || QFileInfo::exists(file) || QFileInfo::exists(file+"-wal")
            || QFileInfo::exists(file+"-shm") || QFileInfo::exists(file+"-journal")
            || QFileInfo::exists(columnarDirectory(file))
            || users(ledger,item) || dependencies.contains(key)) {kept.append(item);continue;}
        const auto location=leaseDirectory(ledger,item);
        // users() has removed stale lock files. Only empty credential folders
        // are disposable; a failed directory removal is left for a later scan.
        QDir().rmdir(location);
        removedKeys.append(key);ledger.changed=true;
    }
    ledger.data.insert("items",kept);
    if(!removedKeys.isEmpty()) {
        QMutexLocker guard(&usageMutex);
        for(const auto& key:removedKeys){pendingActualUse.remove(key);persistedActualUse.remove(key);knownUseClosures.remove(key);}
        for(auto it=knownUseClosures.begin();it!=knownUseClosures.end();) {
            bool stale=false;for(const auto& file:it.value())if(removedKeys.contains(usageKey(file))){stale=true;break;}
            if(stale)it=knownUseClosures.erase(it);else ++it;
        }
    }
    QDir().rmdir(QDir(ledger.dir).filePath("leases"));
}
struct Owner {std::vector<std::unique_ptr<QLockFile>> locks;QStringList paths;bool published=false;~Owner();};
QStringList closure(const Ledger& ledger,QStringList files) {
    const auto items=ledger.data.value("items").toArray();
    for(int i=0;i<files.size();++i) {
        const int index=findItem(items,files.at(i));if(index<0)continue;
        for(const auto& dependency:items.at(index).toObject().value("dependencies").toArray()) {
            const auto child=dependency.toObject().value("path").toString();if(!child.isEmpty()&&!files.contains(child))files.append(child);
        }
    }return files;
}
void flushUse(Ledger& ledger,const QStringList& files,bool force=false) {
    auto items=ledger.data.value("items").toArray();QMutexLocker pendingGuard(&usageMutex);
    for(const auto& file:files) {
        const int index=findItem(items,file);if(index<0)continue;auto item=items.at(index).toObject();
        const auto pending=pendingActualUse.constFind(usageKey(file));if(pending==pendingActualUse.cend())continue;
        const auto actual=qMax(*pending,number(item,"last_used_ms"));
        persistedActualUse[usageKey(file)]=qMax(persistedActualUse.value(usageKey(file)),number(item,"last_used_ms"));
        // Coalesce actual accesses rather than writing a ledger per sample.
        if((force||actual-number(item,"last_used_ms")>=60000)
            &&(actual!=number(item,"last_used_ms")||item.value("last_used_basis").toString()!="actual task read/use")) {
            item.insert("last_used_ms",QString::number(actual));item.insert("last_used_basis","actual task read/use");items[index]=item;ledger.changed=true;
            persistedActualUse[usageKey(file)]=actual;
        }
    }ledger.data.insert("items",items);
}
void markUse(Ledger& ledger,const QStringList& files) {
    const auto instant=now();
    {QMutexLocker pendingGuard(&usageMutex);for(const auto& file:files)pendingActualUse[usageKey(file)]=qMax(instant,pendingActualUse.value(usageKey(file),instant));}
    flushUse(ledger,files);
}
Owner::~Owner() {
    if(!published)return;
    // Releasing an idle tab is not an access. Persist only timestamps recorded
    // by acquire/touch/commit, retaining exact sub-minute final actual use.
    try {Ledger ledger;flushUse(ledger,paths,true);ledger.save();}catch(const std::exception&){}
}
void removeCatalogResult(const QJsonObject& item) {
    const auto root=item.value("root").toString();if(root.isEmpty())return;
    const auto catalog=QDir(root).filePath(".history-index/catalog.sqlite");if(!QFileInfo::exists(catalog))return;
    const QString connection="cache-retention-"+QUuid::createUuid().toString();
    {auto db=QSqlDatabase::addDatabase("QSQLITE",connection);db.setDatabaseName(catalog);db.setConnectOptions("QSQLITE_BUSY_TIMEOUT=1000");
      if(db.open()) {
          const auto results=path(QDir(root).filePath(".history-index/results"));QVector<qint64> ids;
          QSqlQuery entries(db);if(entries.exec("SELECT id,file FROM query_result"))while(entries.next()) {
              const auto candidate=path(entries.value(1).toString());
              if(within(candidate,results)&&equalPath(candidate,item.value("path").toString()))ids.append(entries.value(0).toLongLong());
          }
          entries.finish();for(const auto id:ids){QSqlQuery remove(db);remove.prepare("DELETE FROM query_result WHERE id=?");remove.addBindValue(id);remove.exec();}
      }db.close();}
    QSqlDatabase::removeDatabase(connection);
}
bool erase(Ledger& ledger,int index,QString* error) {
    auto items=ledger.data.value("items").toArray();auto item=items.at(index).toObject();const auto file=item.value("path").toString();
    if(!removable(item)||(!item.value("root").toString().isEmpty()&&!within(file,QDir(item.value("root").toString()).filePath(".history-index")))) {
        if(error)*error="文件归属未确认或不属于派生缓存；没有删除。";return false;
    }
    if(users(ledger,item)){if(error)*error="缓存仍被查询、绘图、报告、回放或其他 VTM 使用。";return false;}
    // Every dependent future reader acquires the source closure. Before removal,
    // revoke idle result membership and all coverage generations atomically.
    for(int i=0;i<items.size();++i) {
        auto dependent=items.at(i).toObject();bool uses=false;
        for(const auto& value:dependent.value("dependencies").toArray())if(equalPath(value.toObject().value("path").toString(),file))uses=true;
        if(uses) {
            if(users(ledger,dependent)){if(error)*error="关联结果仍被使用。";return false;}
            dependent.insert("state","INVALIDATED");dependent.insert("generation",QString::number(number(dependent,"generation")+1));items[i]=dependent;
        }
    }
    item.insert("state","EVICTING");item.insert("generation",QString::number(number(item,"generation")+1));items[index]=item;
    ledger.data.insert("items",items);ledger.changed=true;ledger.save();
    QStringList failures;
    QFile main(file);
    if(main.exists()&&!main.remove())failures.append(main.fileName()+": "+main.errorString());
    // A surviving main may still need committed data in its WAL. Never remove
    // any sidecar after a failed main removal, even when that sidecar is idle.
    // Only a confirmed absent main makes the remaining family disposable.
    if(!QFileInfo::exists(file)) {
        for(const auto& suffix:QStringList{"-wal","-shm","-journal"}) {
            QFile member(file+suffix);if(member.exists()&&!member.remove())failures.append(member.fileName()+": "+member.errorString());
        }
        const auto columns=columnarDirectory(file);
        if(QFileInfo::exists(columns)&&!QDir(columns).removeRecursively())
            failures.append(columns+": 列式缓存目录删除失败。");
    }
    const auto remaining=familyBytes(file);item.insert("bytes",QString::number(remaining));
    const bool removed=remaining==0&&!QFileInfo::exists(file)&&!QFileInfo::exists(file+"-wal")
        &&!QFileInfo::exists(file+"-shm")&&!QFileInfo::exists(file+"-journal")
        &&!QFileInfo::exists(columnarDirectory(file));
    item.insert("state",removed?"REMOVED":"DELETE_FAILED");item.insert("error",failures.join('\n'));
    items=ledger.data.value("items").toArray();items[index]=item;ledger.data.insert("items",items);ledger.changed=true;ledger.save();
    if(removed&&item.value("type").toString()=="result")removeCatalogResult(item);
    if(error)*error=item.value("error").toString();return removed;
}
QJsonObject summary(Ledger& ledger) {
    QJsonArray items=ledger.data.value("items").toArray(),visible,roots; QJsonObject byType; qint64 total=0,busy=0,expired=0,failed=0,unknown=0;
    const auto age=qint64(ledger.data.value("days").toInt(15))*86400000LL;
    for(const auto& value:items) {
        auto item=value.toObject();const auto bytes=number(item,"bytes");const int count=users(ledger,item);const bool candidate=removable(item)&&now()-number(item,"last_used_ms")>=age&&!count;
        item.insert("users",count);item.insert("expired",candidate);total+=bytes;if(count)busy+=bytes;
        if(candidate)expired+=bytes;if(item.value("state").toString()=="DELETE_FAILED")failed+=bytes;if(!item.value("owned").toBool())unknown+=bytes;
        const auto type=item.value("type").toString();byType.insert(type,QString::number(byType.value(type).toString().toLongLong()+bytes));
        visible.append(item);
    }
    for(const auto& value:ledger.data.value("roots").toArray()) {qint64 bytes=0;for(const auto& row:visible)if(equalPath(row.toObject().value("root").toString(),value.toString()))bytes+=number(row.toObject(),"bytes");roots.append(QJsonObject{{"path",value},{"bytes",QString::number(bytes)}});}
    qint64 coordinatorBytes=0;QDirIterator coordinator(ledger.dir,QDir::Files|QDir::Hidden|QDir::NoSymLinks,QDirIterator::Subdirectories);
    while(coordinator.hasNext()){coordinator.next();coordinatorBytes+=coordinator.fileInfo().size();}
    QJsonObject useEntries;
    {QMutexLocker guard(&usageMutex);useEntries={{"pending",pendingActualUse.size()},{"persisted",persistedActualUse.size()},{"closures",knownUseClosures.size()}};}
    return {{"usage_map_entries",useEntries},{"automatic",ledger.data.value("automatic")},{"days",ledger.data.value("days")},{"actual_bytes",QString::number(total+coordinatorBytes)},
        {"bytes_by_type",byType},{"disk_budget_bytes",ledger.data.contains("disk_budget_bytes")?ledger.data.value("disk_budget_bytes"):QJsonValue(QString::number(defaultDiskBudget))},
        {"minimum_available_bytes",ledger.data.contains("minimum_available_bytes")?ledger.data.value("minimum_available_bytes"):QJsonValue(QString::number(defaultMinimumAvailable))},
        {"resource_bytes",QString::number(total)},{"coordinator_bytes",QString::number(coordinatorBytes)},{"coordinator_directory",ledger.dir},
        {"in_use_bytes",QString::number(busy)},{"expired_bytes",QString::number(expired)},{"failed_bytes",QString::number(failed)},
        {"unclassified_bytes",QString::number(unknown)},{"items",visible},{"roots",roots},{"granularity","recording session file families; not per telemetry or per row"}};
}
QJsonObject collect(bool all,Ledger* existing=nullptr) {
    // Reuse an already-held ledger when the caller (admitDisk) owns the gate:
    // constructing a second Ledger here would tryLock the same ledger.lock from
    // the same process and fail after 5s with "被其他进程使用".
    std::unique_ptr<Ledger> owned;if(!existing)owned=std::make_unique<Ledger>();
    Ledger& ledger=existing?*existing:*owned;scan(ledger);ledger.save();qint64 expected=0,reclaimed=0;QJsonArray failures;
    const auto initial=ledger.data.value("items").toArray();const auto age=qint64(ledger.data.value("days").toInt(15))*86400000LL;
    for(int i=0;i<initial.size();++i) {
        const auto item=initial.at(i).toObject();const bool temporary=item.value("type").toString()=="temporary";
        if(!removable(item)||users(ledger,item)||(!all&&!temporary&&(!ledger.data.value("automatic").toBool(true)||now()-number(item,"last_used_ms")<age)))continue;
        const auto before=familyBytes(item.value("path").toString());expected+=before;QString reason;if(!erase(ledger,i,&reason))failures.append(QJsonObject{{"path",item.value("path")},{"reason",reason}});
        reclaimed+=qMax<qint64>(0,before-familyBytes(item.value("path").toString()));
    }
    scan(ledger);compactRemoved(ledger);ledger.save();auto result=summary(ledger);result.insert("expected_reclaimed_bytes",QString::number(expected));
    result.insert("actual_reclaimed_bytes",QString::number(reclaimed));result.insert("cleanup_failures",failures);return result;
}
}

namespace HistoryCacheCoordinator {
QString canonicalFile(const QString& file) {return file.isEmpty()?QString():path(file);}
void configureForTests(const QString& value,Clock clock) {{QMutexLocker guard(&configurationMutex);testDirectory=value;injectedClock=std::move(clock);}QMutexLocker pendingGuard(&usageMutex);pendingActualUse.clear();persistedActualUse.clear();knownUseClosures.clear();}
void configureLedgerDirectory(const QString& value) {
    {QMutexLocker guard(&configurationMutex);configuredDirectory=value;}
    configureForTests({});
}
void registerRoot(const QString& root) {if(root.isEmpty())return;Ledger ledger;addRoot(ledger,path(root));ledger.save();}
void registerTemporary(const QString& file) {Ledger ledger;ensureItem(ledger,path(file),"temporary");ledger.save();}
Lease acquire(const QStringList& requested) {
    if(requested.isEmpty())return {};
    Ledger ledger;QStringList files;
    for(const auto& value:requested)if(!value.isEmpty()) {
        const auto file=baseFamily(value);
        if(!files.contains(file))files.append(file);ensureItem(ledger,file);
    }
    files=closure(ledger,files);auto owner=std::make_shared<Owner>();auto items=ledger.data.value("items").toArray();
    for(const auto& file:files) {
        const int index=ensureItem(ledger,file);items=ledger.data.value("items").toArray();const auto item=items.at(index).toObject();
        const auto state=item.value("state").toString();
        if(item.value("type").toString()=="result"||!item.value("dependencies").toArray().isEmpty()) {
            if(state!="READY"||!QFileInfo::exists(file))fail("历史查询缓存已失效，请重新执行查询。");
            for(const auto& value:item.value("dependencies").toArray()) {const auto dependency=value.toObject();const auto source=dependency.value("path").toString();const int sourceIndex=findItem(items,source);
                if(sourceIndex<0||items.at(sourceIndex).toObject().value("generation")!=dependency.value("generation")||items.at(sourceIndex).toObject().value("state").toString()!="READY"||!QFileInfo::exists(source))fail("历史查询依赖的样本缓存已失效，请重新执行查询。");}
        }
        if(state=="EVICTING"||state=="DELETE_FAILED"||state=="INVALIDATED")fail("历史缓存已失效或正在清理，请重新执行查询。");
        if(state=="REMOVED") {auto restored=item;restored.insert("state","READY");restored.insert("last_used_ms",QString::number(now()));items[index]=restored;ledger.data.insert("items",items);ledger.changed=true;}
        const auto leaseDir=leaseDirectory(ledger,item);if(!QDir().mkpath(leaseDir))fail("无法建立历史缓存使用凭证。");
        auto lock=std::make_unique<QLockFile>(HistorySql::lockFilePath(QDir(leaseDir).filePath(QUuid::createUuid().toString(QUuid::WithoutBraces)+".lock")));lock->setStaleLockTime(0);
        if(!lock->tryLock(0))fail("无法锁定历史缓存使用凭证。");owner->locks.push_back(std::move(lock));owner->paths.append(file);
    }
    {QMutexLocker pendingGuard(&usageMutex);for(const auto& requestedFile:requested)if(!requestedFile.isEmpty()) {
        const auto file=baseFamily(requestedFile);knownUseClosures.insert(usageKey(file),closure(ledger,{file}));
    }}
    markUse(ledger,files);ledger.save();owner->published=true;return owner;
}
void registerResult(const QString& file,const QJsonObject& manifest,bool completedWrite) {
    Ledger ledger;const auto normalized=path(file);const auto root=rootFor(ledger.data,normalized);
    const auto prior=ledger.data.value("items").toArray();const int priorIndex=findItem(prior,normalized);
    if(!completedWrite&&priorIndex>=0&&!prior.at(priorIndex).toObject().value("dependencies").toArray().isEmpty())return;
    const int index=ensureItem(ledger,normalized,root.isEmpty()?"temporary":"result");QJsonArray dependencies;
    for(const auto& value:manifest.value("sources").toArray()) {const auto sourceText=value.toObject().value("file").toString();if(sourceText.isEmpty())continue;const auto source=path(sourceText);const int sourceIndex=ensureItem(ledger,source);const auto item=ledger.data.value("items").toArray().at(sourceIndex).toObject();dependencies.append(QJsonObject{{"path",source},{"generation",item.value("generation")}});}
    const auto compact=manifest.value("compact_file").toString();
    if(manifest.value("compact_raw_image").toBool()&&!compact.isEmpty()) {
        const auto source=path(compact);
        if(!equalPath(source,normalized)) {
            const int sourceIndex=ensureItem(ledger,source);const auto sourceItem=ledger.data.value("items").toArray().at(sourceIndex).toObject();
            dependencies.append(QJsonObject{{"path",source},{"generation",sourceItem.value("generation")}});
        }
    }
    auto items=ledger.data.value("items").toArray();auto item=items.at(index).toObject();item.insert("dependencies",dependencies);item.insert("state","READY");item.insert("last_used_ms",QString::number(now()));item.insert("bytes",QString::number(familyBytes(normalized)));items[index]=item;ledger.data.insert("items",items);ledger.changed=true;ledger.save();
}
Lease acquireResult(const QString& file) {
    // Membership cannot revive itself merely because a sample family was rebuilt.
    {Ledger ledger;const auto normalized=path(file);const auto items=ledger.data.value("items").toArray();const int index=findItem(items,normalized);
     if(!QFileInfo::exists(normalized))fail("历史查询缓存文件不存在，请重新执行查询。");
     if(index>=0) {const auto item=items.at(index).toObject();if(item.value("state").toString()!="READY")fail("历史查询缓存已失效，请重新执行查询。");
       for(const auto& value:item.value("dependencies").toArray()) {const auto dependency=value.toObject();const int sourceIndex=findItem(items,dependency.value("path").toString());
         if(sourceIndex<0||items.at(sourceIndex).toObject().value("state").toString()!="READY"||items.at(sourceIndex).toObject().value("generation")!=dependency.value("generation")||!QFileInfo::exists(dependency.value("path").toString()))fail("历史查询依赖的样本缓存已失效，请重新执行查询。");}
     }}
    return acquire({file});
}
void touch(const QStringList& requested) {
    QStringList files;const auto instant=now();bool needsLedger=false;
    {QMutexLocker pendingGuard(&usageMutex);for(const auto& input:requested) {
        const auto file=baseFamily(input);auto actual=knownUseClosures.value(usageKey(file));if(actual.isEmpty()){actual.append(file);needsLedger=true;}
        for(const auto& resource:actual)if(!files.contains(resource))files.append(resource);
    }
    for(const auto& file:files){const auto key=usageKey(file);pendingActualUse[key]=qMax(instant,pendingActualUse.value(key,instant));
        if(!persistedActualUse.contains(key)||pendingActualUse.value(key)-persistedActualUse.value(key)>=60000)needsLedger=true;}}
    if(!needsLedger)return;
    Ledger ledger;files=closure(ledger,files);markUse(ledger,files);ledger.save();
}
quint64 generation(const QString& file) {Ledger ledger;const int index=ensureItem(ledger,baseFamily(file));const auto result=number(ledger.data.value("items").toArray().at(index).toObject(),"generation");ledger.save();return quint64(result);}
bool isCurrent(const QString& file,quint64 expected) {Ledger ledger;const auto items=ledger.data.value("items").toArray();const int index=findItem(items,baseFamily(file));if(index<0)return false;const auto item=items.at(index).toObject();return item.value("state").toString()=="READY"&&quint64(number(item,"generation"))==expected&&QFileInfo::exists(item.value("path").toString());}
void setRetention(bool enabled,int days) {Ledger ledger;ledger.data.insert("automatic",enabled);ledger.data.insert("days",qMax(1,days));ledger.changed=true;ledger.save();}
QJsonObject settings(){Ledger ledger;return {{"automatic",ledger.data.value("automatic")},{"days",ledger.data.value("days")}};}
QJsonObject snapshot(){Ledger ledger;scan(ledger);compactRemoved(ledger);ledger.save();return summary(ledger);}
QJsonObject collectExpired(){return collect(false);}
QJsonObject collectIdle(){return collect(true);}
bool retire(const QString& file,QString* error) {Ledger ledger;const auto normalized=baseFamily(file);const auto items=ledger.data.value("items").toArray();const int index=findItem(items,normalized);if(index<0){if(error)*error="缓存尚未登记，不能自动删除。";return false;}const bool removed=erase(ledger,index,error);compactRemoved(ledger);ledger.save();return removed;}
bool hasOtherUsers(const QString& file,const Lease& ownLease) {Ledger ledger;const auto items=ledger.data.value("items").toArray();const int index=findItem(items,baseFamily(file));if(index<0)return false;const int count=users(ledger,items.at(index).toObject());return count>(ownLease?1:0);}
bool withUnsharedFamily(const QString& file,const Lease& ownLease,const std::function<void()>& mutation) {Ledger ledger;const auto items=ledger.data.value("items").toArray();const int index=findItem(items,baseFamily(file));if(index<0||users(ledger,items.at(index).toObject())>(ownLease?1:0))return false;mutation();return true;}
void setDiskBudget(qint64 totalBytes,qint64 minimumAvailableBytes) {
    Ledger ledger;ledger.data.insert("disk_budget_bytes",QString::number(qMax<qint64>(1,totalBytes)));
    ledger.data.insert("minimum_available_bytes",QString::number(qMax<qint64>(0,minimumAvailableBytes)));
    ledger.changed=true;ledger.save();
}
namespace {
bool admitDisk(Ledger& ledger,qint64 estimate,const QString& destination,qint64 reservations,QString* reason) {
    // Actual allocated files, including WAL/SHM and unclassified derived files,
    // count against the quota. A scan is not a read/use and does not renew age.
    scan(ledger);ledger.save();
    const auto ownedBytes=[&] {
        qint64 bytes=0;
        for(const auto& value:ledger.data.value("items").toArray()) {
            const auto item=value.toObject();
            if(!item.value("root").toString().isEmpty() || (item.value("owned").toBool()&&item.value("type").toString()=="temporary"))
                bytes+=number(item,"bytes");
        }
        return bytes;
    };
    const auto limit=ledger.data.contains("disk_budget_bytes")?number(ledger.data,"disk_budget_bytes"):defaultDiskBudget;
    const auto minimum=ledger.data.contains("minimum_available_bytes")?number(ledger.data,"minimum_available_bytes"):defaultMinimumAvailable;
    estimate=qMax<qint64>(0,estimate);
    qint64 bytes=ownedBytes();
    // Over budget: evict expired derived caches (unused >= retention days, no
    // live users) first, then re-check the quota instead of failing outright.
    if(bytes>limit || reservations>limit-bytes || estimate>limit-bytes-reservations) {
        collect(false,&ledger);
        scan(ledger);ledger.save();
        bytes=ownedBytes();
    }
    if(bytes>limit || reservations>limit-bytes || estimate>limit-bytes-reservations) {
        if(reason)*reason=QStringLiteral("共享历史派生缓存容量不足（已用 %1 MiB，预留 %2 MiB，额度 %3 MiB）；已停止新增准备，已有缓存仍可读取，原始记录未修改。")
            .arg(bytes/1048576).arg((reservations+estimate)/1048576).arg(limit/1048576);
        return false;
    }
    QStringList locations;
    if(!destination.isEmpty())locations.append(QFileInfo(destination).absolutePath());
    else for(const auto& value:ledger.data.value("roots").toArray())locations.append(value.toString());
    locations.append(QDir::tempPath());
    for(auto location:locations) {
        while(!QFileInfo::exists(location)) {const auto parent=QFileInfo(location).absolutePath();if(parent==location)break;location=parent;}
        QStorageInfo storage(location);
        if(storage.isValid()&&storage.isReady()&&(storage.bytesAvailable()<minimum
            || estimate+reservations>storage.bytesAvailable()-minimum)) {
            if(reason)*reason=QStringLiteral("历史缓存所在磁盘可用空间不足（需要保留 %1 MiB）；已停止新增准备，原始记录未修改。").arg(minimum/1048576);
            return false;
        }
    }
    if(reason)reason->clear();return true;
}
}
bool diskWriteAllowed(qint64 estimate,const QString& destination,QString* reason) {
    QMutexLocker guard(&diskReservationMutex);Ledger ledger;
    return admitDisk(ledger,estimate,destination,reservedDiskBytes,reason);
}
DiskLease reserveDisk(qint64 estimate,const QString& destination,QString* reason) {
    QMutexLocker guard(&diskReservationMutex);Ledger ledger;estimate=qMax<qint64>(0,estimate);
    if(!admitDisk(ledger,estimate,destination,reservedDiskBytes,reason))return {};
    auto owner=std::make_shared<DiskReservation>();owner->bytes=estimate;owner->destination=destination;reservedDiskBytes+=estimate;return owner;
}
bool resizeDiskReservation(const DiskLease& reservation,qint64 estimate,QString* reason) {
    if(!reservation){if(reason)*reason=QStringLiteral("历史缓存写入预留已释放。");return false;}
    auto owner=std::static_pointer_cast<DiskReservation>(reservation);
    QMutexLocker guard(&diskReservationMutex);Ledger ledger;estimate=qMax<qint64>(0,estimate);
    if(!admitDisk(ledger,estimate,owner->destination,reservedDiskBytes-owner->bytes,reason))return false;
    reservedDiskBytes+=estimate-owner->bytes;owner->bytes=estimate;return true;
}
bool optionalPreparationAllowed(qint64 estimate){return diskWriteAllowed(estimate);}
}
