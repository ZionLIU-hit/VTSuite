#include "RequestGuard.h"
#include "RuntimeError.h"
#include <QDateTime>
#include "core/OperationControl.h"
namespace vtsuite {
thread_local RequestGuard* RequestGuard::active_ = nullptr;
RequestGuard::RequestGuard(std::shared_ptr<std::atomic_bool> cancelled, qint64 deadline)
 : previous_(active_), cancelled_(std::move(cancelled)), deadline_(deadline), previousCoreCheckpoint_(vtc::operationCheckpoint) { active_ = this; vtc::operationCheckpoint = &RequestGuard::checkpoint; }
RequestGuard::~RequestGuard() { active_ = previous_; vtc::operationCheckpoint = previousCoreCheckpoint_; }
std::shared_ptr<std::atomic_bool> RequestGuard::cancellation() { return active_ ? active_->cancelled_ : std::make_shared<std::atomic_bool>(false); }
qint64 RequestGuard::deadline() { return active_ ? active_->deadline_ : 0; }
void RequestGuard::checkpoint() {
  if (!active_) return;
  require(!active_->cancelled_->load(), "REQUEST_CANCELLED", "请求已取消；已发出的 UDP 不能撤回。");
  require(!active_->deadline_ || QDateTime::currentMSecsSinceEpoch() < active_->deadline_, "REQUEST_TIMEOUT", "请求已超时，不得自动重发指令。");
}
}
