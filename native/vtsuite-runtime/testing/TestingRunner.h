#pragma once

#include <QJsonObject>
#include <functional>
#include <memory>

namespace vtsuite {
class EventStore;
class ResourceScope;
class TcService;
class TmService;

// Construct and destroy on the native TC and EventStore worker thread.
class TestingRunner final {
public:
  using PublicationLoader = std::function<QJsonObject(const ResourceScope&, const QJsonObject&)>;
  using ArchiveAcknowledger = std::function<QJsonObject(const ResourceScope&, const QJsonObject&)>;
  using ArchiveWriter = std::function<QJsonObject(const ResourceScope&, const QJsonObject&, const QJsonObject&)>;

  TestingRunner(TcService&, TmService&, EventStore&, QString operatorSecret,
                PublicationLoader publication, ArchiveWriter archive = {}, ArchiveAcknowledger acknowledgeArchive = {});
  ~TestingRunner();
  bool isExecuting() const;
  QJsonObject call(const QString& method, const QJsonObject& parameters, const ResourceScope& scope);

private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
}
