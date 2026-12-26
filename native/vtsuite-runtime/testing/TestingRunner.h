#pragma once

#include <QJsonObject>
#include <QLockFile>
#include <functional>
#include <memory>

namespace vtsuite {
class DispatchStop;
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
  void setDispatchStop(std::shared_ptr<DispatchStop> stop);
  bool isExecuting() const;
  bool isExecuting(const ResourceScope& scope, const QString& specificationId) const;
  // Run overdue scheduler ticks now. Long review compilation shares this
  // thread and calls it between steps so active runs keep their cadence.
  void serviceDue();
  static bool validExpectationTiming(const QJsonObject& expectation);
  // Retain the queue lock until the snapshot is removed so a new run or queue
  // item cannot acquire this version between checking and unlinking it.
  static std::unique_ptr<QLockFile> guardPublicationRemoval(const ResourceScope&, const QString& id, int revision);
  QJsonObject call(const QString& method, const QJsonObject& parameters, const ResourceScope& scope);

private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
}
