#pragma once
#include "EventStore.h"
#include <QLocalServer>
#include <QHash>
#include <QThread>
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
  void registerCapabilityProvider(const QString& name, const QString& version, CapabilityFactory factory);
  const QJsonObject& bootstrap() const { return bootstrap_; }
private:
  QJsonObject invoke(const QString& method, const QJsonObject& params);
  QJsonObject bootstrap_;
  QThread worker_;
  QObject* executor_;
  std::unique_ptr<EventStore> events_;
  QLocalServer server_;
  QHash<QString, RpcHandler> handlers_;
  QHash<QString, CapabilityFactory> providers_;
  QJsonObject capabilities_;
  QJsonObject mainCapabilities_;
  std::atomic_bool busy_{false};
  bool stopping_{false};
  std::set<std::shared_ptr<std::atomic_bool>> activeTokens_;
};
}
