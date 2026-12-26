#pragma once
#include "EventStore.h"
#include "testing/DispatchStop.h"
#include <QLocalServer>
#include <QHash>
#include <QThread>
#include <QMutex>
#include <memory>
#include <atomic>
#include <set>
#include <functional>
namespace vtsuite {
using RpcHandler = std::function<QJsonObject(const QString&, const QJsonObject&)>;
using CapabilityFactory = std::function<RpcHandler(EventStore&)>;
class RpcServer final : public QObject {
public:
  explicit RpcServer(QJsonObject bootstrap);
  ~RpcServer();
  void listen();
  void requestShutdown(const char* reason);
  void appendEvent(QJsonObject event);
  void registerCapabilityProvider(const QString& name, const QString& version, CapabilityFactory factory);
  std::shared_ptr<DispatchStop> dispatchStop() const { return stop_; }
  const QJsonObject& bootstrap() const { return bootstrap_; }
private:
  friend struct RpcTestConnection;
  void attachConnection(QLocalSocket* socket);
  QJsonObject invoke(const QString& method, const QJsonObject& params);
  const std::shared_ptr<DispatchStop> stop_ = std::make_shared<DispatchStop>();
  QJsonObject bootstrap_;
  QThread worker_;
  QObject* executor_;
  QThread tmRpcWorker_;
  QObject* tmExecutor_;
  QThread tmReadRpcWorker_;
  QObject* tmReadExecutor_;
  QThread historyRpcWorker_;
  QObject* historyExecutor_;
  QThread exportWorker_;
  QObject* exportExecutor_;
  QThread testRecordWorker_;
  QObject* testRecordExecutor_;
  QMutex tmHandlerMutex_;
  RpcHandler tmHandler_;
  std::unique_ptr<EventStore> events_;
  QLocalServer server_;
  bool listening_{false};
  QHash<QString, RpcHandler> handlers_;
  QHash<QString, CapabilityFactory> providers_;
  QJsonObject capabilities_;
  QJsonObject mainCapabilities_;
  QHash<QString,QJsonObject> tmOperations_;
  std::atomic_int busy_{0};
  bool stopping_{false};
  std::set<std::shared_ptr<std::atomic_bool>> activeTokens_;
};
}
