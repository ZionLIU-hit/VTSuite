#include "RecordingCleanup.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "history/HistorySql.h"
#include <QFile>
#include <QJsonDocument>
#include <QSysInfo>
#include <QStorageInfo>
#include <QSet>
#include <memory>
#include <vector>
#ifdef Q_OS_WIN
#include <windows.h>
#else
#include <signal.h>
#include <cerrno>
#endif

namespace vtsuite {
namespace {
const QString writer = QStringLiteral(".writer.lock");
const QString suffix = QStringLiteral(".sqlite");
const QString side = QStringLiteral(".observations-v2");
enum class Outcome { Skip, Unlocked, Removed };

bool regular(const QString& path) {
  const QFileInfo info(path);
  if (!info.isFile() || info.isSymLink() || info.isJunction()) return false;
#ifdef Q_OS_WIN
  const auto native = HistorySql::lockFilePath(path);
  const auto handle = CreateFileW(reinterpret_cast<LPCWSTR>(native.utf16()), FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return false;
  BY_HANDLE_FILE_INFORMATION details{};
  const bool ok = GetFileInformationByHandle(handle, &details) && details.nNumberOfLinks == 1
    && !(details.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT);
  CloseHandle(handle);
  return ok;
#else
  return true;
#endif
}

bool localDirectory(const QString& path) {
  const QFileInfo info(path);
  if (!info.isDir() || info.isSymLink() || info.isJunction() || path.startsWith("//")) return false;
#ifdef Q_OS_WIN
  const auto root = QStorageInfo(path).rootPath();
  if (root.isEmpty() || GetDriveTypeW(reinterpret_cast<LPCWSTR>(root.utf16())) == DRIVE_REMOTE) return false;
#endif
  return true;
}

// A timestamp alone is never proof of a dead writer. Refuse unknown and remote owners.
bool deadOwner(const QString& path) {
  if (!regular(path)) return false;
  QLockFile lock(HistorySql::lockFilePath(path));
  qint64 pid = 0;
  QString host, app;
  if (!lock.getLockInfo(&pid,&host,&app) || pid <= 0 || pid > INT_MAX || host.isEmpty()
      || host.compare(QSysInfo::machineHostName(),Qt::CaseInsensitive) != 0
      || (app != "vtsuite-runtime" && app != "vtsuite-runtime.exe")) return false;
#ifdef Q_OS_WIN
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, DWORD(pid));
  if (!process) return GetLastError() == ERROR_INVALID_PARAMETER;
  CloseHandle(process);
  return false;
#else
  return ::kill(pid_t(pid), 0) == -1 && errno == ESRCH;
#endif
}

bool validSnapshot(const QString& path) {
  if (!regular(path)) return false;
  QFile file(path);
  if (file.size() > 64*1024*1024 || !file.open(QIODevice::ReadOnly)) return false;
  const auto json = QJsonDocument::fromJson(file.readAll()).object();
  return (json.value("documentType") == "vtm.protocol-set" && json.value("sources").isArray())
    || (json.value("telemetry").isArray() && (json.contains("protocolId") || json.value("documentType") == "vtm.telemetry-protocol"));
}

bool intact(QSqlDatabase& db) {
  auto check = HistorySql::sql(db,"PRAGMA quick_check(1)");
  return check.next() && check.value(0).toString() == "ok" && !check.next() && !check.lastError().isValid();
}

bool emptyRaw(const QString& file, const QString& id, bool interrupted) {
  HistorySql::Connection connection(file,true);
  auto& db = connection.db;
  HistorySql::sql(db,"PRAGMA trusted_schema=OFF");
  auto result = HistorySql::sql(db,
    "SELECT id,state,ended_ns,rejected,error,build FROM session WHERE NOT EXISTS(SELECT 1 FROM packet)"
    " AND NOT EXISTS(SELECT 1 FROM record_boundary) AND (SELECT count(*) FROM session)=1"
    " AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table'"
    " AND name NOT IN ('session','packet','record_boundary','observation_sidecar_v2'))");
  if (!result.next() || result.value(0).toString()!=id || result.value(3).toLongLong()!=0
      || !result.value(4).toString().isEmpty() || !result.value(5).toString().startsWith("VTSuite/")) return false;
  const auto state = result.value(1).toString();
  if (interrupted ? (state!="RECORDING" || !result.value(2).isNull()) : state!="CLOSED") return false;
  result.finish();
  // Legacy recordings predate the automatic flag. Only recover them after a proven writer crash.
  auto columns = HistorySql::sql(db,"SELECT 1 FROM pragma_table_info('session') WHERE name='automatic'");
  if (columns.next()) {
    auto origin = HistorySql::sql(db,"SELECT automatic FROM session");
    if (!origin.next() || origin.value(0).toInt()!=1) return false;
  } else if (!interrupted || columns.lastError().isValid()) return false;
  return intact(db);
}

// Extend the existing zero-packet automatic-session rule only. Refuse
// unknown files, a published range, an in-flight WAL or any stored sample.
bool emptyShards(QSqlDatabase& db,const QString& file,const QString& id,QStringList& parts) {
  const auto root=file+".parts";
  if (!localDirectory(root)) return false;
  auto meta=HistorySql::sql(db,
    "SELECT value,(SELECT value FROM observation_metadata WHERE key='session') "
    "FROM observation_metadata WHERE key='shard_owner' "
    "AND (SELECT value FROM observation_metadata WHERE key='store_schema')='3' "
    "AND (SELECT count(*) FROM hot_shard)=1 "
    "AND EXISTS(SELECT 1 FROM hot_shard WHERE id=1 AND first_sequence=1 AND last_sequence IS NULL AND samples=0) "
    "AND NOT EXISTS(SELECT 1 FROM global_coverage) AND NOT EXISTS(SELECT 1 FROM variable_coverage) "
    "AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN "
    "('observation_metadata','variable_dictionary','domain_dictionary','hot_shard','variable_coverage','global_coverage'))");
  if (!meta.next() || meta.value(1).toString()!=id || QUuid(meta.value(0).toString()).isNull()) return false;
  const auto owner=meta.value(0).toString();
  meta.finish();
  const QDir dir(root);
  const QStringList names{"archive.sqlite","hot-00000001.sqlite"};
  for (const auto& name:dir.entryList(QDir::AllEntries|QDir::NoDotAndDotDot|QDir::Hidden|QDir::System)) {
    if (!regular(dir.filePath(name))) return false;
    if (names.contains(name)) continue;
    if ((!name.endsWith("-wal") && !name.endsWith("-shm")) || !names.contains(name.chopped(4))) return false;
  }
  for (int i=0;i<names.size();++i) {
    const auto path=dir.filePath(names[i]);
    if (!regular(path)) return false;
    HistorySql::Connection c(path,true);
    HistorySql::sql(c.db,"PRAGMA trusted_schema=OFF");
    auto identity=HistorySql::sql(c.db,
      "SELECT owner,id FROM part_identity WHERE NOT EXISTS(SELECT 1 FROM compact_block) "
      "AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN "
      "('part_identity','compact_block','archived_shard'))");
    if (!identity.next() || identity.value(0).toString()!=owner || identity.value(1).toInt()!=i ||
        identity.next() || identity.lastError().isValid()) return false;
    if (!i) {
      auto published=HistorySql::sql(c.db,"SELECT 1 FROM archived_shard LIMIT 1");
      if (published.next() || published.lastError().isValid()) return false;
    }
    if (!intact(c.db)) return false;
    parts.append(path);
  }
  return intact(db);
}

bool emptyObservations(const QString& file, const QString& id,QStringList& parts) {
  HistorySql::Connection connection(file,true);
  auto& db=connection.db;
  HistorySql::sql(db,"PRAGMA trusted_schema=OFF");
  if (QFileInfo::exists(file+".parts")) return emptyShards(db,file,id,parts);
  auto result = HistorySql::sql(db,
    "SELECT value FROM observation_metadata WHERE key='session' AND NOT EXISTS(SELECT 1 FROM compact_block)"
    " AND NOT EXISTS(SELECT 1 FROM global_coverage) AND NOT EXISTS(SELECT 1 FROM variable_coverage)"
    " AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN"
    " ('observation_metadata','variable_dictionary','domain_dictionary','compact_block','variable_coverage','global_coverage'))");
  if (!result.next() || result.value(0).toString()!=id) return false;
  result.finish();
  return intact(db);
}

// Rename every component first. If a reader still holds any file, restore the others.
bool retire(const QStringList& files) {
  const QString tag = ".empty-" + QUuid::createUuid().toString(QUuid::Id128);
  QStringList staged;
  for (const auto& path : files) {
    if (!regular(path) || !QFile::rename(path,path+tag)) {
      for (auto it=staged.crbegin(); it!=staged.crend(); ++it)
        if (!QFile::rename(*it+tag,*it)) qWarning() << "Could not restore empty recording component" << *it+tag;
      return false;
    }
    staged.append(path);
  }
  for (const auto& path : staged)
    if (!QFile::remove(path+tag)) qWarning() << "Could not retire empty recording component" << path+tag;
  return true;
}

Outcome clean(const QString& raw, const QString& alternate, bool recovery) {
  const QFileInfo info(raw);
  const auto root = info.absolutePath(), id = info.completeBaseName();
  if (QUuid(id).isNull() || QUuid(id).toString(QUuid::WithoutBraces)!=id || info.fileName()!=id+suffix
      || !localDirectory(root) || !regular(raw)) return Outcome::Skip;
  const auto protocol = QDir(root).filePath(id + ".protocol.json");
  QStringList databases{raw};
  for (const auto& directory : {root,alternate}) {
    if (directory.isEmpty()) continue;
    if (directory!=root && QFileInfo::exists(QDir(directory).filePath(info.fileName()))) return Outcome::Skip;
    const auto folder = QDir(directory).filePath(side);
    if (!QFileInfo::exists(folder)) continue;
    if (!localDirectory(folder)) return Outcome::Skip;
    const auto candidate = QDir(folder).filePath(info.fileName());
    if (QFileInfo(candidate).isSymLink()) return Outcome::Skip;
    if (!QFileInfo::exists(candidate)) {
      for (const auto& ext : {"-wal","-shm","-journal",".writer.lock"})
        if (QFileInfo::exists(candidate+ext)) return Outcome::Skip;
    } else {
      if (databases.size()!=1 || !regular(candidate)) return Outcome::Skip;
      databases.append(candidate);
    }
  }
  bool stale = false;
  for (const auto& path : databases) {
    if (QFileInfo::exists(path+writer)) {
      if (!recovery || !deadOwner(path+writer)) return Outcome::Skip;
      stale = true;
    }
    for (const auto& ext : {"-wal","-shm"}) {
      const QFileInfo companion(path+ext);
      if (companion.isSymLink() || (companion.exists() && !regular(path+ext))) return Outcome::Skip;
    }
    if (QFileInfo::exists(path+"-journal") || QFileInfo::exists(path+".lock-diagnostic.json")) return Outcome::Skip;
  }
  if ((recovery && !stale) || !validSnapshot(protocol)) return Outcome::Skip;
  // Acquire the real writer guards in raw -> derived order. Qt reclaims only stale owners.
  std::vector<std::unique_ptr<QLockFile>> guards;
  for (const auto& path : databases) {
    auto guard = std::make_unique<QLockFile>(HistorySql::recordingFileLockPath(path));
    guard->setStaleLockTime(0);
    if (!guard->tryLock(0)) return Outcome::Skip;
    guards.push_back(std::move(guard));
  }
  const auto retained = recovery ? Outcome::Unlocked : Outcome::Skip;
  try {
    if (!emptyRaw(raw,id,recovery)) return retained;
    QStringList parts;
    if (databases.size()>1 && !emptyObservations(databases.last(),id,parts)) return retained;
    const auto partsDir=databases.last()+".parts";
    databases.append(parts);
    QStringList files{protocol};
    for (const auto& path : databases) {
      files.append(path);
      for (const auto& ext : {"-wal","-shm"})
        if (QFileInfo::exists(path+ext)) files.append(path+ext);
    }
    if (retire(files)) {
      if (!parts.isEmpty()) QDir().rmdir(partsDir);
      return Outcome::Removed;
    }
  } catch (const std::exception& e) {
    qWarning() << "Retaining unverified recording" << id << e.what();
  }
  return retained;
}
}

bool removeEmptyAutomaticRecording(const QString& databasePath) {
  return clean(databasePath,{},false)==Outcome::Removed;
}

QJsonObject recoverRecordings(const ResourceScope& scope) {
  require(scope.actor.value("kind")=="ui","OPERATOR_REQUIRED","只允许工作台检查录制锁。");
  int removed=0, unlocked=0;
  for (const auto& value : scope.sources) {
    const auto source=value.toObject();
    if (source.value("category")!="试验数据" || source.value("type")!="directory") continue;
    QString root;
    try { root=scope.resolve(ResourceScope::id(source.value("id").toString(),{}),true); }
    catch (const RuntimeError&) { continue; }
    if (!localDirectory(root)) continue;
    const auto managed=QDir(root).filePath("database");
    QStringList folders{root};
    if (localDirectory(managed)) folders.append(managed);
    QSet<QString> candidates;
    for (const auto& folder : folders) {
      for (const auto& dir : {folder,QDir(folder).filePath(side)}) {
        if (!localDirectory(dir)) continue;
        for (const auto& lock : QDir(dir).entryList({"*.sqlite.writer.lock"},QDir::Files|QDir::NoSymLinks)) {
          const auto name=lock.chopped(writer.size());
          if (!QUuid(QFileInfo(name).completeBaseName()).isNull()) candidates.insert(name);
        }
      }
    }
    for (const auto& name : candidates) {
      for (const auto& folder : folders) {
        const QString other=folders.size()==2 ? (folder==root ? managed : root) : QString{};
        const auto outcome=clean(QDir(folder).filePath(name),other,true);
        if (outcome==Outcome::Removed) ++removed;
        if (outcome==Outcome::Unlocked) ++unlocked;
      }
    }
    for (const auto& folder : folders) {
      const auto lock=QDir(folder).filePath("writer.lock");
      if (!deadOwner(lock)) continue;
      QLockFile guard(HistorySql::lockFilePath(lock));
      guard.setStaleLockTime(0);
      if (guard.tryLock(0)) ++unlocked;
    }
  }
  return {{"status","OK"},{"removed",removed},{"unlocked",unlocked}};
}
}
