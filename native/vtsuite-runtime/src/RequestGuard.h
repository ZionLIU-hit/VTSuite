#pragma once
#include <atomic>
#include <memory>
#include <QtGlobal>
namespace vtsuite {
class RequestGuard final {
public:
  RequestGuard(std::shared_ptr<std::atomic_bool> cancelled, qint64 deadline);
  ~RequestGuard();
  static void checkpoint();
private:
  static thread_local RequestGuard* active_;
  RequestGuard* previous_;
  std::shared_ptr<std::atomic_bool> cancelled_;
  qint64 deadline_;
  void (*previousCoreCheckpoint_)();
};
}
