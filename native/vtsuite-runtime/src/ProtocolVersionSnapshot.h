#pragma once
#include "ResourceScope.h"
#include "RuntimeError.h"
#include <QFileInfo>
#include <QDateTime>
#include <QThreadPool>
#include <future>
#include <chrono>

namespace vtsuite {
// Status display only. Activation, edits and execution still validate the file
// synchronously. Background tasks never borrow a worker or a model.
class ProtocolVersionSnapshot {
  using Clock = std::chrono::steady_clock;
  struct Version {
    QString digest;
    qint64 size = -1;
    QDateTime modified, changed;
  };
  QString path_;
  Version last_;
  std::future<Version> check_;
  Clock::time_point next_{};
public:
  void publish(const QString& path, const QString& digest) {
    path_ = path;
    last_ = Version{digest, -1, {}, {}};
    check_ = {};
    next_ = {};
  }
  QString read(const QString& path, const QString& active) {
    if (path != path_) publish(path, active);
    if (check_.valid() && check_.wait_for(std::chrono::seconds(0)) == std::future_status::ready)
      last_ = check_.get();
    const auto now = Clock::now();
    if (!check_.valid() && now >= next_) {
      next_ = now + std::chrono::seconds(1);
      std::packaged_task<Version()> task([path, old = last_] {
        const QFileInfo info(path);
        Version fresh{{}, info.size(), info.lastModified(), info.metadataChangeTime()};
        if (!old.digest.isEmpty() && old.size == fresh.size && old.modified == fresh.modified && old.changed == fresh.changed)
          return old;
        try { fresh.digest = fileVersion(path); } catch (const RuntimeError&) {}
        return fresh;
      });
      check_ = task.get_future();
      QThreadPool::globalInstance()->start([task = std::move(task)]() mutable { task(); });
    }
    return last_.digest;
  }
  bool refreshing() const { return check_.valid(); }
};
}
