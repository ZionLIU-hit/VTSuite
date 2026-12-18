#pragma once

#include "Observation.h"
#include <memory>

namespace VtmHistory {
struct ShardSnapshot;

namespace ShardRead {
std::unique_ptr<ObservationCursor> cursor(const std::shared_ptr<ShardSnapshot>& snapshot, const ReadRequest& request,
    PageDirection direction = PageDirection::Forward, std::optional<ObservationPageKey> after = {},
    PageBoundary boundary = PageBoundary::Exclusive, const std::atomic_bool* cancel = nullptr);
bool visitPlot(const std::shared_ptr<ShardSnapshot>& snapshot,const ReadRequest&,const SimplePlot::Window&,
    const std::atomic_bool&,PlotObservationScan&,const std::function<bool(const Observation&,bool)>&);
std::optional<Observation> readExact(const std::shared_ptr<ShardSnapshot>& snapshot,const ReadRequest&,const ObservationPageKey&);
bool hasSamples(const std::shared_ptr<ShardSnapshot>& snapshot, const ReadRequest& request, const std::atomic_bool& cancel);
qint64 count(const std::shared_ptr<ShardSnapshot>& snapshot, const ReadRequest& request, const std::atomic_bool& cancel);
std::pair<qint64,qint64> sampleAndFrameCounts(const std::shared_ptr<ShardSnapshot>& snapshot,
    const ReadRequest& request, const std::atomic_bool& cancel);

} // namespace ShardRead
} // namespace VtmHistory
