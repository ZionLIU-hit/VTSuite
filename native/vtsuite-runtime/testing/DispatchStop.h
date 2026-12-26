#pragma once

#include <QString>
#include <mutex>

namespace vtsuite {

// One per Runtime. The IPC thread can latch a stop while the TC worker
// is pacing a single approved transfer. Only the worker touches run/SQL
// state. No lock is held across the journal, the writer or a timer.
class DispatchStop final {
public:
  void bind(const QString& model, const QString& run) {
    std::lock_guard lock(mutex_);
    model_ = model;
    run_ = run;
    sending_ = requested_ = false;
  }
  // The durable intent and every fragment belong to one physical command.
  // The protocol has no abort frame. Never leave an intentional partial
  // transfer, interleave commands, or start the next one after a stop.
  void shutdown() {
    std::lock_guard lock(mutex_);
    closing_ = true;
  }
  bool beginTransfer() {
    std::lock_guard lock(mutex_);
    if (closing_ || requested_) return false;
    sending_ = true;
    return true;
  }
  bool endTransfer() {
    std::lock_guard lock(mutex_);
    sending_ = false;
    return requested_;
  }
  bool request(const QString& model, const QString& run) {
    std::lock_guard lock(mutex_);
    if (run.isEmpty() || run != run_ || model != model_) return false;
    requested_ = true;
    // Outside a transfer, the normal queued control returns final state.
    return sending_;
  }
  bool requested() const {
    std::lock_guard lock(mutex_);
    return closing_ || requested_;
  }
private:
  mutable std::mutex mutex_;
  QString model_, run_;
  bool sending_ = false, requested_ = false, closing_ = false;
};

} // namespace vtsuite
