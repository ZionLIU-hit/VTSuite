#pragma once

#include "HistoryPairedPlotJson.h"
#include "HistoryPairedWire.h"

#include <QVector>
#include <optional>

namespace vtsuite {

struct ReducedPairedCurve {
  qsizetype sourceCount = 0;
  QVector<CompactPairPoint> points;
};

struct ReducedHistoryPairs {
  QVector<ReducedPairedCurve> curves;
  QVector<PairContext> contexts;
  qint64 readMs = 0;
  qint64 pairMs = 0;
  qint64 reduceMs = 0;
  QJsonObject readDetails;
};

// Synchronously sampled numeric axes have a unique nearest partner at the
// exact same time. Other layouts keep the general VTM matching algorithm.
std::optional<ReducedHistoryPairs> readAlignedHistoryPairs(
    const QJsonObject& manifest, const HistoryPairedPlotRequest& request,
    const std::atomic_bool& cancel);

} // namespace vtsuite
