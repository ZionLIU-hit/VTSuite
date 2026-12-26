#include "ResourceScope.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QSet>
#include <QRegularExpression>
#ifdef Q_OS_WIN
#include <qt_windows.h>
#include <QTimeZone>
#include <QScopeGuard>
#endif
namespace vtsuite {
static void relativeCheck(const QString& relative) {
  require(!QDir::isAbsolutePath(relative) && !relative.contains('\\') && !relative.contains(':') && !relative.contains(QChar(0)), "OUTSIDE_REGISTERED_SCOPE", "资源相对路径无效。");
  if (!relative.isEmpty()) for (const auto& part : relative.split('/')) require(!part.isEmpty() && part != "." && part != "..", "OUTSIDE_REGISTERED_SCOPE", "资源相对路径越界。");
}
static QString checkedRoot(const QJsonObject& source) {
  const QFileInfo info(source.value("absolutePath").toString());
  require(info.isAbsolute() && info.exists(), "SOURCE_MISSING", "登记来源不可访问。");
  require(!info.isSymLink() && !info.isJunction(), "OUTSIDE_REGISTERED_SCOPE", "登记来源不能是符号链接或 Junction。");
  require(source.value("type") == (info.isDir() ? "directory" : "file"), "SOURCE_TYPE_CHANGED", "登记来源类型已改变。");
  return info.canonicalFilePath();
}
ResourceScope::ResourceScope(const QJsonObject& p) {
  interfaceConfigurations = p.value("scope").toObject().value("interfaceConfigurations").toObject();
  const auto scope = p.value("scope").toObject(); modelId = scope.value("modelId").toString(); rootPath = scope.value("rootPath").toString(); sources = scope.value("sources").toArray(); actor = scope.value("actor").toObject();
  require(!modelId.isEmpty() && p.value("modelId").toString() == modelId, "MODEL_SCOPE_DENIED", "请求未关联当前真实型号。");
  for (const auto& key : {"runId", "stepId"}) if (p.value(key).isString()) correlation[key] = p.value(key);
  for (const auto& s : sources) require(s.toObject().value("modelId") == modelId, "MODEL_SCOPE_DENIED", "来源快照包含其他型号。");
}
QJsonObject ResourceScope::source(const QString& sourceId) const {
  for (const auto& value : sources) if (value.toObject().value("id") == sourceId) return value.toObject();
  throw RuntimeError("MODEL_SCOPE_DENIED", "资源来源不属于当前型号。");
}
QString ResourceScope::checkedSourceRoot(const QJsonObject& s) const {
  const auto key = s.value("id").toString();
  if (roots_.contains(key)) return roots_.value(key);
  const auto root = checkedRoot(s); roots_.insert(key, root); return root;
}
QJsonObject ResourceScope::effectiveSource(const QString& actual) const {
  QJsonObject chosen; qsizetype specificity = -1; bool conflict = false;
  for (const auto& value : sources) {
    const auto candidate = value.toObject(); QString root;
    try { root = checkedSourceRoot(candidate); } catch (const RuntimeError&) { continue; }
    const auto relative = QDir(root).relativeFilePath(actual);
    const bool exact = actual.compare(root, Qt::CaseInsensitive) == 0;
    if (!exact && (candidate.value("type") != "directory" || relative == ".." || relative.startsWith("../") || QDir::isAbsolutePath(relative))) continue;
    if (root.size() > specificity) { chosen = candidate; specificity = root.size(); conflict = false; }
    else if (root.size() == specificity && candidate.value("resourceKind").toString("unspecified") != chosen.value("resourceKind").toString("unspecified")) conflict = true;
  }
  if (conflict) chosen["resourceKind"] = "conflict";
  return chosen;
}
QString ResourceScope::resolveKind(const QString& rid, const QString& kind, bool allowDirectory) const {
  const auto actual = resolve(rid, allowDirectory);
  const auto registeredKind = effectiveSource(actual).value("resourceKind").toString("unspecified");
  require(registeredKind != "conflict", "SOURCE_KIND_CONFLICT", "同一路径存在不同资料用途登记，请先在型号库统一用途。");
  require(registeredKind != "unspecified", "RESOURCE_KIND_REQUIRED", "资料尚未分类，请先在型号库设置遥控协议、遥测协议或指令库用途。");
  require(registeredKind == kind, "RESOURCE_KIND_MISMATCH", kind == "tc_protocol" ? "该资料未登记为遥控协议，不能使用遥控协议 API。" : kind == "tm_protocol" ? "该资料未登记为遥测协议，请先在型号库设置资料用途。" : "该资料未登记为指令库，请先在型号库设置资料用途。");
  return actual;
}
namespace {
const QString masterRoot = QStringLiteral("主控导出/");
const QString legacyPrefix = QStringLiteral("VTC-SW-");
}

// The sidecar cannot redirect individual file names or cross a registration:
// it supplies only a validated, absent batch name for an unchanged relative
// path. Cache it in this request's scope, not in the persistent model.
const QHash<QString, QString>& ResourceScope::masterOrigins(const QJsonObject& owner) const {
  const auto sid = owner.value("id").toString();
  const auto cached = masterOrigins_.constFind(sid);
  if (cached != masterOrigins_.cend()) return cached.value();
  const auto root = checkedSourceRoot(owner);
  const auto master = QDir(root).filePath(masterRoot.chopped(1));
  const QFileInfo dir(master);
  QHash<QString, QString> mapping;
  if (dir.isDir() && !dir.isSymLink() && !dir.isJunction()) {
    const QFileInfo sidecar(master + "/.vtc-master.json");
    require(!sidecar.isSymLink() && !sidecar.isJunction(), "OUTSIDE_REGISTERED_SCOPE", "主控导出索引不能是链接。");
    if (sidecar.exists()) {
      require(sidecar.isFile(), "VTC_INDEX_INVALID", "主控导出索引不是普通文件。");
      const auto manifest = QJsonDocument::fromJson(readBounded(sidecar.absoluteFilePath(), 8LL * 1024 * 1024)).object();
      const auto origins = manifest.value("origins").toObject();
      require(manifest.value("schemaVersion") == 1 && !origins.isEmpty(),
              "VTC_INDEX_INVALID", "主控导出目录映射无效。");
      static const QRegularExpression batchPattern(QStringLiteral("\\AVTC-SW-[A-F0-9]{12}\\z"));
      QHash<QString, bool> migrated;
      QSet<QString> seen;
      mapping.reserve(origins.size());
      for (auto it = origins.constBegin(); it != origins.constEnd(); ++it) {
        RequestGuard::checkpoint();
        const auto key = it.key(), batch = it.value().toString();
        relativeCheck(key);
        const auto folded = key.toCaseFolded();
        require((key == "command_catalog.json" || key.endsWith(".bin", Qt::CaseInsensitive))
                && batchPattern.match(batch).hasMatch() && !seen.contains(folded),
                "VTC_INDEX_INVALID", "主控导出目录映射包含无效或重复的文件。");
        for (const auto& part : key.split('/'))
          require(!part.endsWith('.') && !part.endsWith(' '), "VTC_INDEX_INVALID", "主控导出文件名无效。");
        seen.insert(folded);
        if (!migrated.contains(batch)) {
          const QFileInfo original(QDir(root).filePath(batch));
          migrated.insert(batch, !original.exists() && !original.isSymLink() && !original.isJunction());
        }
        if (migrated.value(batch)) mapping.insert(key, batch);
      }
    }
  }
  return masterOrigins_.insert(sid, std::move(mapping)).value();
}

QString ResourceScope::physicalCommandPath(const QJsonObject& owner, const QString& path) const {
  if (!path.startsWith(legacyPrefix) || owner.value("resourceKind") != "command_library"
      || owner.value("type") != "directory") return path;
  const auto split = path.indexOf('/');
  if (split != legacyPrefix.size() + 12) return path;
  const auto child = path.mid(split + 1);
  // No directory aliases: a request for one former batch must never expand
  // into all batches, and a guessed batch prefix must not claim another BIN.
  return masterOrigins(owner).value(child) == path.left(split) ? masterRoot + child : path;
}

QString ResourceScope::stableCommandPath(const QJsonObject& owner, const QString& path) const {
  if (!path.startsWith(masterRoot) || owner.value("resourceKind") != "command_library"
      || owner.value("type") != "directory") return path;
  const auto child = path.mid(masterRoot.size());
  const auto batch = masterOrigins(owner).value(child);
  return batch.isEmpty() ? path : batch + '/' + child;
}

QString ResourceScope::stableCommandId(const QString& rid) const {
  if (rid.isEmpty()) return rid;
  const auto [sid, path] = decode(rid);
  if (!path.startsWith(masterRoot)) return rid;
  const auto stable = stableCommandPath(source(sid), path);
  return stable == path ? rid : id(sid, stable);
}

QString ResourceScope::physicalCommandId(const QString& rid) const {
  if (rid.isEmpty()) return rid;
  const auto [sid, path] = decode(rid);
  if (!path.startsWith(legacyPrefix)) return rid;
  const auto physical = physicalCommandPath(source(sid), path);
  return physical == path ? rid : id(sid, physical);
}

QJsonObject ResourceScope::listedMetadata(const QString& actual, const QString& kind, QJsonObject metadata,
                                          const QJsonObject& owner, const QString& root) const {
  const auto ownerKind = owner.value("resourceKind").toString("unspecified");
  if (ownerKind == "conflict" || (!kind.isEmpty() && ownerKind != kind)) return {};
  const auto ownerId = owner.value("id").toString(); if (ownerId.isEmpty()) return {};
  const auto relative = owner.value("type") == "directory" ? QDir(root).relativeFilePath(actual) : QString();
  if (metadata.isEmpty()) metadata = fileMetadata(actual);
  metadata["resourceId"] = ResourceScope::id(ownerId, stableCommandPath(owner, relative)); metadata["sourceId"] = ownerId; metadata["resourceKind"] = ownerKind; metadata["state"] = "REGISTERED";
  return metadata;
}

QJsonObject ResourceScope::registeredMetadata(const QString& actual, const QString& kind, QJsonObject metadata) const {
  const auto owner = effectiveSource(actual);
  return listedMetadata(actual, kind, std::move(metadata), owner,
                        owner.isEmpty() ? QString{} : checkedSourceRoot(owner));
}

// Resolve persisted references in the current scope, without recursively
// traversing unrelated resources or returning any unrequested files.
QJsonArray ResourceScope::registeredFiles(const QJsonArray& ids, const QStringList& extensions,
    const QString& selectedSource, qint64 deadline, const QString& kind) const {
  QJsonArray result;
  QSet<QString> seen;
  QString root;
#ifdef Q_OS_WIN
  // Batch dense sets of open BINs by their *resolved* parent. Query just
  // this directory, cap scans on unrelated large folders, and retain only
  // requested leaves. No cache survives a list request or feeds a read/send.
  struct LeafStat {
    DWORD attributes;
    quint64 size;
    qint64 millis;
    explicit LeafStat(const WIN32_FIND_DATAW& data)
        : attributes(data.dwFileAttributes),
          size((quint64(data.nFileSizeHigh) << 32) | data.nFileSizeLow),
          millis(((quint64(data.ftLastWriteTime.dwHighDateTime) << 32) | data.ftLastWriteTime.dwLowDateTime) / 10000) {}
  };
  struct Parent {
    QString path;
    QSet<QString> names;
    QHash<QString, LeafStat> listed;
  };
  QHash<QString, Parent> parents;
  struct Leaf { QString parentId, name; };
  QList<Leaf> leaves(ids.size());
  for (qsizetype i = 0; i < ids.size(); ++i) {
    RequestGuard::checkpoint();
    require(!deadline || QDateTime::currentMSecsSinceEpoch() < deadline, "REQUEST_TIMEOUT", "资源元数据查询超时。");
    try {
      auto [sid, relative] = decode(ids.at(i).toString());
      if (relative.startsWith(legacyPrefix)) relative = physicalCommandPath(source(sid), relative);
      const auto split = relative.lastIndexOf('/');
      const auto name = relative.mid(split + 1);
      if (name.contains('*') || name.contains('?') || !name.endsWith(".bin", Qt::CaseInsensitive)) continue;
      const auto parentId = id(sid, split < 0 ? QString() : relative.left(split));
      parents[parentId].names.insert(name);
      leaves[i] = {parentId, name};
    } catch (const RuntimeError& error) {
      if (error.code == "REQUEST_CANCELLED" || error.code == "REQUEST_TIMEOUT") throw;
    }
  }
  const auto scanParent = [&](Parent& parent) {
    if (parent.names.size() < 8) return;
    const auto pattern = QDir::toNativeSeparators(QDir(parent.path).filePath("*.bin"));
    WIN32_FIND_DATAW data{};
    const auto handle = FindFirstFileExW(reinterpret_cast<LPCWSTR>(pattern.utf16()), FindExInfoBasic,
                                        &data, FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
    if (handle == INVALID_HANDLE_VALUE) return;
    const auto cleanup = qScopeGuard([&] { FindClose(handle); });
    auto remaining = parent.names.size() * 3;
    do {
      RequestGuard::checkpoint();
      const auto name = QString::fromWCharArray(data.cFileName);
      if (parent.names.contains(name)) parent.listed.insert(name, LeafStat(data));
    } while (--remaining && parent.listed.size() < parent.names.size() && FindNextFileW(handle, &data));
  };
  // Validate shared ancestors once each. Only use this shortcut for real
  // directory entries with matching long names. Alias and long-path cases
  // retain the canonical resolver; every reparse point is rejected.
  QHash<QString, QString> directories;
  const auto checkedParent = [&](const QString& parentId) -> QString {
    const auto [sid, relative] = decode(parentId);
    const auto owner = source(sid);
    require(owner.value("type") == "directory", "DIRECTORY_REQUIRED", "BIN 需要有效的登记目录。");
    QString path = checkedSourceRoot(owner);
    if (relative.isEmpty()) return path;
    for (const auto& part : relative.split('/')) {
      require(!part.contains('*') && !part.contains('?'), "OUTSIDE_REGISTERED_SCOPE", "资源相对路径无效。");
      const auto next = QDir(path).filePath(part);
      const auto checked = directories.constFind(next);
      if (checked != directories.cend()) { path = *checked; continue; }
      WIN32_FIND_DATAW data{};
      const auto native = QDir::toNativeSeparators(next);
      const auto handle = FindFirstFileW(reinterpret_cast<LPCWSTR>(native.utf16()), &data);
      if (handle != INVALID_HANDLE_VALUE) FindClose(handle);
      if (handle == INVALID_HANDLE_VALUE || part.compare(QString::fromWCharArray(data.cFileName), Qt::CaseInsensitive)) {
        const auto resolved = resolve(parentId, true);
        require(QFileInfo(resolved).isDir(), "DIRECTORY_REQUIRED", "BIN 需要有效的登记目录。");
        return resolved;
      }
      require((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
              !(data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT),
              "OUTSIDE_REGISTERED_SCOPE", "BIN 需要真实的登记目录。");
      path = QDir(path).filePath(QString::fromWCharArray(data.cFileName));
      directories.insert(next, path);
    }
    return path;
  };
  const auto listedFile = [&](const QString& rid, const Leaf& leafKey, QJsonObject& info) -> QString {
    RequestGuard::checkpoint();
    const auto& [parentId, name] = leafKey;
    if (parentId.isEmpty()) return resolve(rid);
    auto& parent = parents[parentId];
    if (parent.path.isEmpty()) {
      parent.path = checkedParent(parentId);
      scanParent(parent);
    }
    auto found = parent.listed.constFind(name);
    const QDir dir(parent.path);
    QString leaf = name;
    if (found == parent.listed.cend()) {
      WIN32_FIND_DATAW data{};
      // Sparse sets, case/short-name aliases and truncated scans still get
      // an exact lookup under the same authorization checks.
      const auto path = QDir::toNativeSeparators(dir.filePath(name));
      const HANDLE handle = FindFirstFileW(reinterpret_cast<LPCWSTR>(path.utf16()), &data);
      if (handle == INVALID_HANDLE_VALUE) {
        if (path.size() >= MAX_PATH) return resolve(rid);
        return {};
      }
      FindClose(handle);
      leaf = QString::fromWCharArray(data.cFileName);
      if (leaf.compare(name, Qt::CaseInsensitive) != 0) return resolve(rid);
      found = parent.listed.insert(leaf, LeafStat(data));
    }
    if (found->attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) return {};
    const auto actual = dir.filePath(leaf);
    info = {{"name",leaf}, {"path",actual}, {"size",double(found->size)}, {"exists",true},
            {"modifiedAt", QDateTime::fromMSecsSinceEpoch(found->millis - 11644473600000LL, QTimeZone::UTC).toString(Qt::ISODateWithMs)},
            {"integrityState","NOT_VERIFIED"}};
    return actual;
  };
#endif
  // Siblings share a directory owner except for explicit file registrations.
  // Keep the normal most-specific-source and conflicting-kind checks for those.
  QSet<QString> fileRoots;
  for (const auto& entry : sources) {
    const auto candidate = entry.toObject();
    if (candidate.value("type") != "file") continue;
    try { fileRoots.insert(checkedSourceRoot(candidate).toCaseFolded()); }
    catch (const RuntimeError&) { /* Offline source. */ }
  }
  QHash<QString, QJsonObject> directoryOwners;
  bool directory = false;
  if (!selectedSource.isEmpty()) {
    const auto selected = source(selectedSource);
    if (selected.value("resourceKind") != kind) return result;
    root = checkedSourceRoot(selected);
    directory = selected.value("type") == "directory";
  }
  for (qsizetype i = 0; i < ids.size(); ++i) {
    const auto value = ids.at(i);
    require(!deadline || QDateTime::currentMSecsSinceEpoch() < deadline, "REQUEST_TIMEOUT", "资源元数据查询超时。");
    try {
      QJsonObject info;
#ifdef Q_OS_WIN
      const auto actual = listedFile(value.toString(), leaves.at(i), info);
      if (actual.isEmpty()) continue;
#else
      const auto actual = resolve(value.toString());
#endif
      const auto key = actual.toCaseFolded();
      if (seen.contains(key) || !extensions.contains(QFileInfo(actual).suffix().toLower())) continue;
      if (!root.isEmpty() && root.compare(actual, Qt::CaseInsensitive) != 0) {
        const auto relative = QDir(root).relativeFilePath(actual);
        if (!directory || relative == ".." || relative.startsWith("../") || QDir::isAbsolutePath(relative)) continue;
      }
      const auto parent = QFileInfo(actual).path();
      QJsonObject owner;
      if (fileRoots.contains(key)) owner = effectiveSource(actual);
      else {
        if (!directoryOwners.contains(parent)) directoryOwners.insert(parent, effectiveSource(parent));
        owner = directoryOwners.value(parent);
      }
      if (owner.isEmpty()) continue;
      const auto metadata = listedMetadata(actual, kind, std::move(info), owner, checkedSourceRoot(owner));
      if (metadata.isEmpty()) continue;
      seen.insert(key);
      result.append(metadata);
    } catch (const RuntimeError& error) {
      if (error.code == "REQUEST_CANCELLED" || error.code == "REQUEST_TIMEOUT") throw;
      // Offline or unregistered files stay persisted but are not actionable.
    }
  }
  return result;
}
QJsonArray ResourceScope::enumerate(const QStringList& extensions, const QString& selectedSource, qint64 deadline, const QString& relativeDirectory, const QString& kind) const {
  QJsonArray result; QSet<QString> seen; int visited = 0;
  // The exact file is more specific than any parent directory. Index it
  // once per listing, including other kinds so conflicting aliases stay
  // excluded. Never share this index with a later read or dispatch.
  QHash<QString, QJsonObject> files;
  bool indexed = false;
  auto indexFiles = [&] {
    if (indexed) return;
    indexed = true;
    for (const auto& row : sources) {
      const auto entry = row.toObject();
      if (entry.value("type") != "file") continue;
      RequestGuard::checkpoint();
      require(!deadline || QDateTime::currentMSecsSinceEpoch() < deadline, "REQUEST_TIMEOUT", "资源元数据查询超时。");
      QString root;
      try { root = checkedSourceRoot(entry); } catch (const RuntimeError&) { continue; }
      if (root.isEmpty()) continue;
      auto& owner = files[root.toCaseFolded()];
      if (owner.isEmpty()) owner = entry;
      else if (owner.value("resourceKind").toString("unspecified") != entry.value("resourceKind").toString("unspecified"))
        owner["resourceKind"] = "conflict";
    }
  };
  for (const auto& value : sources) {
    const auto s = value.toObject(); const auto sid = s.value("id").toString(); if (!selectedSource.isEmpty() && sid != selectedSource) continue;
    if (!kind.isEmpty() && s.value("resourceKind").toString("unspecified") != kind) continue;
    QString root; try { root = checkedSourceRoot(s); } catch (const RuntimeError&) { continue; }
    QList<QPair<QString, int>> directories;
    auto append = [&](const QString& file, const QFileInfo& listed) {
      if (!extensions.contains(QFileInfo(file).suffix().toLower())) return;
      // QDirIterator starts from a canonical directory, never follows
      // symlinks, and supplies real leaf names for regular BIN entries.
      const bool snapshot = kind == "command_library" && listed.isFile();
      const auto actual = snapshot ? file : QFileInfo(file).canonicalFilePath(), key = actual.toCaseFolded();
      if (seen.contains(key)) return;
      QJsonObject info;
      if (snapshot) info = {{"name",listed.fileName()}, {"path",actual}, {"size",double(listed.size())},
          {"modifiedAt",listed.lastModified().toUTC().toString(Qt::ISODateWithMs)}, {"exists",true}, {"integrityState","NOT_VERIFIED"}};
      if (s.value("type") == "file") indexFiles();
      const auto owner = files.value(key);
      const auto metadata = owner.isEmpty() ? registeredMetadata(actual, kind, std::move(info))
        : listedMetadata(actual, kind, std::move(info), owner, actual);
      if (metadata.isEmpty()) return;
      seen.insert(key); result.append(metadata);
    };
    if (s.value("type") == "file") { append(root, {}); continue; }
    const auto scanRoot = relativeDirectory.isEmpty() ? root : resolve(id(sid, relativeDirectory), true); require(QFileInfo(scanRoot).isDir(), "DIRECTORY_REQUIRED", "需要已登记文件夹。"); directories.append({scanRoot, 0});
    while (!directories.isEmpty()) {
      const auto [directory, depth] = directories.takeLast(); require(depth <= 12, "RESOURCE_DEPTH_LIMIT", "资源目录深度超过 12 层，请选择具体子目录。");
      QDirIterator entries(directory, QDir::Files | QDir::Dirs | QDir::NoDotAndDotDot | QDir::NoSymLinks, QDirIterator::NoIteratorFlags);
      while (entries.hasNext()) { entries.next(); const auto f = entries.fileInfo();
        require(++visited <= 50000, "RESOURCE_LIST_LIMIT", "资源超过 50000 项，请指定来源或子目录。"); require(!deadline || QDateTime::currentMSecsSinceEpoch() < deadline, "REQUEST_TIMEOUT", "资源元数据查询超时。");
        if (f.isSymLink() || f.isJunction()) continue;
        if (f.isDir()) { if (!kind.isEmpty() && effectiveSource(f.canonicalFilePath()).value("resourceKind").toString("unspecified") != kind) continue; directories.append({f.absoluteFilePath(), depth + 1}); } else append(f.absoluteFilePath(), f);
      }
    }
  }
  return result;
}
QPair<QString, QString> ResourceScope::decode(const QString& resourceId) {
  require(resourceId.startsWith("vts1.") && resourceId.size() <= 48000, "INVALID_RESOURCE_ID", "需要综合库 resourceId。");
  const auto parts = QJsonDocument::fromJson(QByteArray::fromBase64(resourceId.mid(5).toLatin1(), QByteArray::Base64UrlEncoding | QByteArray::AbortOnBase64DecodingErrors)).array();
  require(parts.size() == 2 && parts[0].isString() && !parts[0].toString().isEmpty() && parts[1].isString(), "INVALID_RESOURCE_ID", "资源标识格式错误。");
  relativeCheck(parts[1].toString()); return {parts[0].toString(), parts[1].toString()};
}
QString ResourceScope::id(const QString& sourceId, const QString& relativePath) {
  return "vts1." + QString::fromLatin1(QJsonDocument(QJsonArray{sourceId, relativePath}).toJson(QJsonDocument::Compact).toBase64(QByteArray::Base64UrlEncoding | QByteArray::OmitTrailingEquals));
}
QString ResourceScope::resolve(const QString& resourceId, bool allowDirectory) const {
  RequestGuard::checkpoint();
  const auto [sid, path] = decode(resourceId); const auto s = source(sid); const auto root = checkedSourceRoot(s);
  const auto relative = physicalCommandPath(s, path);
  require(s.value("type") == "directory" || relative.isEmpty(), "OUTSIDE_REGISTERED_SCOPE", "文件来源不能附加相对路径。");
  QString cursor = root;
  if (!relative.isEmpty()) for (const auto& part : relative.split('/')) { cursor = QDir(cursor).filePath(part); QFileInfo info(cursor); require(!info.isSymLink() && !info.isJunction(), "OUTSIDE_REGISTERED_SCOPE", "不允许通过符号链接或 Junction 访问资源。"); }
  QFileInfo info(cursor); require(info.exists() && (info.isFile() || allowDirectory && info.isDir()), "RESOURCE_NOT_FOUND", "资源不存在或不是允许的文件类型。");
  const auto actual = info.canonicalFilePath();
  if (s.value("type") == "directory") { const auto rel = QDir(root).relativeFilePath(actual); require(rel != ".." && !rel.startsWith("../") && !QDir::isAbsolutePath(rel), "OUTSIDE_REGISTERED_SCOPE", "真实文件超出登记目录。"); }
  return actual;
}
QString ResourceScope::destination(const QString& sid, const QString& relative) const {
  relativeCheck(relative); require(!relative.isEmpty(), "INVALID_ARGUMENT", "需要目标相对文件名。");
  const auto s = source(sid); require(s.value("type") == "directory", "INVALID_ARGUMENT", "目标必须是已登记目录。");
  const auto parentRelative = QFileInfo(relative).path();
  const auto parent = resolve(id(sid, parentRelative == "." ? "" : parentRelative), true);
  require(QFileInfo(parent).isDir(), "INVALID_ARGUMENT", "目标父目录不是文件夹。");
  return QDir(parent).filePath(QFileInfo(relative).fileName());
}
QByteArray readBounded(const QString& path, qint64 maximum) {
  RequestGuard::checkpoint();
  QFile file(path); require(file.open(QIODevice::ReadOnly), "RESOURCE_READ_FAILED", file.errorString());
  require(file.size() <= maximum, "RESOURCE_TOO_LARGE", "文件超出此操作的大小限制，请按范围读取。");
  const auto bytes = file.read(maximum + 1); RequestGuard::checkpoint(); require(bytes.size() <= maximum && file.error() == QFileDevice::NoError, "RESOURCE_READ_FAILED", "文件读取失败或读取过程中变大。"); return bytes;
}
QString fileVersion(const QString& path, qint64 maximum) {
  QFile file(path); require(file.open(QIODevice::ReadOnly), "RESOURCE_READ_FAILED", file.errorString());
  require(file.size() <= maximum, "RESOURCE_TOO_LARGE", "文件超过当前操作大小限制。");
  QCryptographicHash hash(QCryptographicHash::Sha256); qint64 count = 0;
  while (!file.atEnd()) { RequestGuard::checkpoint(); const auto chunk = file.read(1024 * 1024); require(file.error() == QFileDevice::NoError, "RESOURCE_READ_FAILED", file.errorString()); count += chunk.size(); require(count <= maximum, "RESOURCE_TOO_LARGE", "文件读取过程中超过大小限制。"); hash.addData(chunk); }
  return QString::fromLatin1(hash.result().toHex());
}
QJsonObject fileMetadata(const QString& path) { QFileInfo f(path); return {{"name", f.fileName()}, {"path", f.absoluteFilePath()}, {"size", double(f.size())}, {"modifiedAt", f.lastModified().toUTC().toString(Qt::ISODateWithMs)}, {"exists", f.exists()}, {"integrityState", "NOT_VERIFIED"}}; }
}
