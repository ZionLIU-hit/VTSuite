#pragma once

#include "RequestGuard.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include <QCryptographicHash>
#include <QDir>
#include <QFileInfo>
#include <QLockFile>
#include <QSaveFile>
#include <QTemporaryDir>

namespace vtsuite {

// An empty expected version means create-only, never "overwrite anything".
// Stage the expensive serialization and write before taking the shared TC/TM
// lock. Publish the digest of our own bytes, even if another edit follows.
inline QString commitProtocol(const QString& target, const QByteArray& bytes,
                              const QString& expectedVersion = {},
                              const QString& existsCode = QStringLiteral("RESOURCE_EXISTS")) {
  RequestGuard::checkpoint();
  const QFileInfo info(target);
  const auto parent = info.dir().canonicalPath();
  require(!parent.isEmpty() && !info.isSymLink(), "PROTOCOL_SAVE_FAILED", "协议目录不存在或目标是链接。");
  const auto file = QDir(parent).filePath(info.fileName());
  const auto version = QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
  QSaveFile out(file);
  require(out.open(QIODevice::WriteOnly) && out.write(bytes) == bytes.size(), "PROTOCOL_SAVE_FAILED", out.errorString());
  QLockFile lock(file + ".vtsuite-write.lock");
  lock.setStaleLockTime(0);
  require(lock.tryLock(2000), "VERSION_CONFLICT", "其他窗口正在提交此协议，请重新读取后再保存。");
  RequestGuard::checkpoint();
  const QFileInfo current(file);
  require(!current.isSymLink() && info.dir().canonicalPath() == parent, "VERSION_CONFLICT", "协议位置已变化。");
  if (expectedVersion.isEmpty()) {
    require(!current.exists(), existsCode, "协议目标已存在，未覆盖。");
  } else {
    require(current.isFile() && fileVersion(file) == expectedVersion, "VERSION_CONFLICT", "协议已变化，请重新读取后再保存。");
  }
  RequestGuard::checkpoint();
  require(out.commit(), "PROTOCOL_SAVE_FAILED", out.errorString());
  return version;
}

// Adapters that require a filename write to an isolated staging directory.
// They cannot replace the selected destination before the version check.
template<class Writer>
QString commitProtocolExport(const QString& target, const QString& expectedVersion,
                             const QString& existsCode, Writer write) {
  QTemporaryDir staging(QFileInfo(target).dir().filePath(".vtsuite-export-XXXXXX"));
  require(staging.isValid(), "PROTOCOL_EXPORT_FAILED", staging.errorString());
  const auto path = staging.filePath(QFileInfo(target).fileName());
  write(path);
  return commitProtocol(target, readBounded(path, 64LL * 1024 * 1024), expectedVersion, existsCode);
}

}
