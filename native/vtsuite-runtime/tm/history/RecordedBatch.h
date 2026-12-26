#pragma once

#include "TelemetryManager.h"
#include <optional>

namespace VtmHistory {

// Both history evaluators capture batchAppliedDetailed directly into effective.
// Clear it before each decode, including batches with no updates.
inline void applyRecordedBatch(TelemetryManager& manager, TelemetryStore& store,
                               const TelemetryBatch& decoded, std::optional<qint64> receiveNs,
                               TelemetryBatch& effective)
{
    effective = {};
    if (!receiveNs || *receiveNs > 0) {
        manager.applyBatch(decoded);
        return;
    }

    // A recorded zero is a timestamp, not a missing timestamp. Normalize it
    // before evaluating formulas, including updates with decoder fallback time.
    auto recorded = decoded;
    recorded.timestampNs = *receiveNs;
    for (auto& update : recorded.updates) update.timestampNs = *receiveNs;
    QVector<QPair<bool, qint64>> priorValidity;
    priorValidity.reserve(store.size());
    for (int index = 0; index < store.size(); ++index) {
        const auto& runtime = store.runtimeValue(index);
        priorValidity.append({runtime.hasValidSample, runtime.lastValidSampleTimestampNs});
    }
    manager.applyBatch(recorded);

    // Undo the live store's last-valid wall-clock fallback. Formula outputs
    // can be absent from decoded, so iterate the effective updates instead.
    for (const auto& update : effective.updates) {
        const auto index = update.telemetryIndex;
        if (index < 0 || index >= store.size()) continue;
        auto runtime = store.runtimeValue(index);
        runtime.sourceTimestampNs = update.timestampNs;
        runtime.receiveTimestampNs = *receiveNs;
        if (runtime.quality == DataQuality::Valid) {
            runtime.hasValidSample = true;
            runtime.lastValidSampleTimestampNs = *receiveNs;
        } else {
            runtime.hasValidSample = priorValidity.at(index).first;
            runtime.lastValidSampleTimestampNs = priorValidity.at(index).second;
        }
        store.restoreRuntimeValue(index, runtime);
    }
}

} // namespace VtmHistory
