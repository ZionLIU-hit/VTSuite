#pragma once
#include "HistoryService.h"
#include <QJsonObject>
#include <QThread>
#include <memory>
#include <functional>
namespace vtsuite {
class TmWorker;
class TestingWindow;
// The TM worker owns UDP sockets, decoding, current values, and recording.
// Its event loop remains alive while the TC RPC worker serves other requests.
class TmService final {
public:
  explicit TmService(QString stateDirectory, std::function<void(QJsonObject)> eventSink = {}, bool communicationEnabled = true);
  bool communicationEnabled() const { return communicationEnabled_; }
  ~TmService();
  QJsonObject call(const QString& method, const QJsonObject& parameters,
                   const std::shared_ptr<TestingWindow>& window = {});
  static QJsonObject recordingContext(const QString& databasePath, const QJsonObject& rawStatus);
private:
  QString stateDirectory_;
  HistoryService history_;
  QThread thread_;
  TmWorker* worker_;
  const bool communicationEnabled_;
};
}
