#pragma once
#include <QJsonObject>
#include <QThread>
#include <memory>
namespace vtsuite {
class TmWorker;
// The TM worker owns UDP sockets, decoding, current values, and recording.
// Its event loop remains alive while the TC RPC worker serves other requests.
class TmService final {
public:
  explicit TmService(QString stateDirectory);
  ~TmService();
  QJsonObject call(const QString& method, const QJsonObject& parameters);
private:
  QString stateDirectory_;
  QThread thread_;
  TmWorker* worker_;
};
}
