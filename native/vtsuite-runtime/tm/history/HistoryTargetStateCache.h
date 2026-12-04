#pragma once
#include "HistoryReplay.h"

// Exact target state, not raw-sample or prefix coverage. Structured rows retain
// per-stream applicability and final-valid history independently of quality.
// Format 2 retains published integer associations. Reads are non-mutating misses
// on corruption; ensure rebuilds only its request-derived sidecar. FIFO eviction
// limits live SQLite pages to 64 MiB, retaining pinned initial/current points.
// Physical allocation/WAL/free pages are reported separately. Required state
// exceeding that budget is retained; optional generation stops explicitly.
namespace HistoryTargetStateCache {
bool eligible(const HistoryQueryRequest& request);
QJsonObject manifest(const HistoryQueryRequest& request);
QJsonObject ensure(const HistoryQueryRequest& request, const QJsonObject& manifest,
                   qint64 targetNs, const std::atomic_bool& cancel,
                   std::function<void(const QString&)> stageObserver = {},
                   bool requireCompleteCheckpoint = false);
bool read(const QJsonObject& manifest, qint64 targetNs, const std::atomic_bool& cancel,
          HistoryReplayPosition* position);
// Pin required rows independently of the file-family lifetime. Each page keeps
// its initial/current point; other completed points remain eligible for trimming.
std::shared_ptr<void> protect(const QJsonObject& manifest, qint64 targetNs, const std::atomic_bool& cancel);
// Returns the nearest strictly earlier complete replay checkpoint whose
// decoder identity and frozen input bounds match the supplied manifest.
bool readNearestCheckpoint(const QJsonObject& manifest, qint64 targetNs,
                           const std::atomic_bool& cancel, QJsonObject* checkpoint);
}
