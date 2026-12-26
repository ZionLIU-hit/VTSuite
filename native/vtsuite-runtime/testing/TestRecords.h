#pragma once

#include <QJsonObject>

namespace vtsuite {
class ResourceScope;

// The terminal run and its publication remain the evidence of record.
// Later dispositions are stored separately and merged only when read.
class TestRecords final {
public:
  static bool retryArchive(const ResourceScope& scope, const QString& id, const QString& digest);
  QJsonObject archive(const ResourceScope& scope, const QJsonObject& run, const QJsonObject& publication) const;
  QJsonObject acknowledge(const ResourceScope& scope, const QJsonObject& parameters) const;
  QJsonObject remove(const ResourceScope& scope, const QJsonObject& parameters) const;
  QJsonObject call(const QString& method, const QJsonObject& parameters, const ResourceScope& scope) const;
};
}
