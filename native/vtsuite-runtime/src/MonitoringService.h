#pragma once
#include "monitoring/MonitoringSessionManager.h"
#include "monitoring/MonitoringRuntime.h"
#include "monitoring/MonitoringTemplateStore.h"
#include <functional>
#include <map>
#include <memory>
#include "monitoring/MonitoringWorkspaceEventFeed.h"
namespace vtsuite {
class ResourceScope;
using MonitoringEventSink = std::function<void(QJsonObject)>;
class MonitoringService final {
public:
  MonitoringService(const TelemetryStore*, const QString& directory, QString modelId, MonitoringEventSink);
  ~MonitoringService();
  QJsonObject call(const QString&, const QJsonObject&, const ResourceScope&, const QJsonObject& binding,
                   const QJsonObject& recordingContext = {});
  QJsonObject testingCall(const QString&, const QJsonObject&, const QJsonObject& binding);
  void applyBatch(const TelemetryBatch&);
  bool active() const { return sessions_.activeCount() > 0 || !testSessions_.empty(); }
private:
  QJsonObject validation(const MonitoringProfile&, const QJsonObject&) const;
  void bind(MonitoringProfile&, const QJsonObject&) const;
  QJsonObject snapshot(const QString&) const;
  const TelemetryStore* telemetry_;
  MonitoringProfileStore profiles_;
  MonitoringTemplateStore templates_;
  MonitoringSessionManager sessions_;
  MonitoringWorkspaceEventFeed feed_;
  struct TestSession {
    QJsonArray pendingEvents;
    std::unique_ptr<MonitoringRuntime> runtime;
  };
  std::map<QString, std::unique_ptr<TestSession>> testSessions_;
};
}
