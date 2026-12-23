#pragma once
#include <QJsonObject>
#include <QJsonArray>
#include <QHash>
namespace vtsuite {
class ResourceScope final {
public:
  explicit ResourceScope(const QJsonObject& parameters);
  QString modelId;
  QString rootPath;
  QJsonArray sources;
  QJsonObject actor;
  QJsonObject correlation;
  QJsonObject interfaceConfigurations;
  QString resolve(const QString& resourceId, bool allowDirectory = false) const;
  QString resolveKind(const QString& resourceId, const QString& resourceKind, bool allowDirectory = false) const;
  // The merged directory owns the files; references keep their original batch IDs.
  QString stableCommandId(const QString& resourceId) const;
  QString physicalCommandId(const QString& resourceId) const;
  QString destination(const QString& sourceId, const QString& relativePath) const;
  QJsonObject source(const QString& sourceId) const;
  QJsonArray registeredFiles(const QJsonArray& ids, const QStringList& extensions, const QString& sourceId, qint64 deadlineUtcMs, const QString& resourceKind) const;
  QJsonArray enumerate(const QStringList& extensions, const QString& sourceId = {}, qint64 deadlineUtcMs = 0, const QString& relativeDirectory = {}, const QString& resourceKind = {}) const;
  static QString id(const QString& sourceId, const QString& relativePath);
  static QPair<QString, QString> decode(const QString& resourceId);
private:
  const QHash<QString, QString>& masterOrigins(const QJsonObject& owner) const;
  QString physicalCommandPath(const QJsonObject& owner, const QString& path) const;
  QString stableCommandPath(const QJsonObject& owner, const QString& path) const;
  QJsonObject listedMetadata(const QString& actual, const QString& kind, QJsonObject metadata,
                             const QJsonObject& owner, const QString& root) const;
  QJsonObject registeredMetadata(const QString& actual, const QString& kind, QJsonObject metadata = {}) const;
  QString checkedSourceRoot(const QJsonObject& source) const;
  QJsonObject effectiveSource(const QString& canonicalPath) const;
  mutable QHash<QString, QString> roots_;
  mutable QHash<QString, QHash<QString, QString>> masterOrigins_;
};
QString fileVersion(const QString& file, qint64 maxSize = 64 * 1024 * 1024);
QByteArray readBounded(const QString& file, qint64 maximum);
QJsonObject fileMetadata(const QString& file);
}
