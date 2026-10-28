#pragma once
#include "EventStore.h"
#include <QLocalServer>
#include <QHash>
#include <functional>
namespace vtsuite {
using RpcHandler = std::function<QJsonObject(const QString&, const QJsonObject&)>;
class RpcServer final : public QObject {
public:
  RpcServer(QJsonObject bootstrap, EventStore& events);
  void listen();
  void registerCapability(const QString& name, const QString& version, RpcHandler handler);
  const QJsonObject& bootstrap() const { return bootstrap_; }
private:
  QJsonObject invoke(const QString& method, const QJsonObject& params);
  QJsonObject bootstrap_;
  EventStore& events_;
  QLocalServer server_;
  QHash<QString, RpcHandler> handlers_;
  QJsonObject capabilities_;
};
}
