#include "HistoryAlignedPairs.h"

#include "HistoryPairedReduction.h"
#include "history/HistoryPlotMemory.h"
#include "history/simple/CompactPairedInput.h"
#include "plot/PlotDataSet.h"

#include <QElapsedTimer>
#include <QJsonArray>
#include <QThread>
#include <cmath>
#include <future>
#include <limits>
#include <vector>

namespace vtsuite {
namespace {

using VtmHistory::CompactPairedColumn;
using VtmHistory::CompactPairedObservation;
using VtmHistory::ValueKind;

struct Axis {
  const CompactPairedColumn* column = nullptr;
  bool rawMode = false;

  // PlotDataSet::numericValue uses physical state codes, including in decoded
  // mode. Raw scalars remain drawable when engineering quality is invalid.
  double coordinate(const CompactPairedObservation& sample) const {
    const auto raw = sample.raw();
    const auto engineering = sample.engineering();
    if (rawMode) {
      if (raw.kind != ValueKind::Null && raw.kind != ValueKind::Array) return raw.number();
      if (column->state && raw.kind == ValueKind::Null && sample.quality == DataQuality::Valid &&
          engineering.kind == ValueKind::Real) {
        const double code=engineering.number();
        if (std::abs(code) <= 9007199254740992.0 && std::trunc(code) == code) return code;
      }
    } else if (sample.quality == DataQuality::Valid && engineering.kind != ValueKind::Null &&
               engineering.kind != ValueKind::Array) {
      if (column->state && raw.kind != ValueKind::Null && raw.kind != ValueKind::Array)
        return raw.number();
      return engineering.number();
    }
    return std::numeric_limits<double>::quiet_NaN();
  }
};

struct Vertex {
  double x,y,z;
  int row;
  bool breakBefore;
};

struct AlignedCurve {
  Axis x,y,z;
  QVector<Vertex> vertices;
  bool aligned = true;
  ReducedPairedCurve result;
};

void checkCancelled(const std::atomic_bool& cancel) {
  if (cancel.load(std::memory_order_relaxed)) throw std::runtime_error("绘图已取消。");
}

template<typename Function>
void eachCurve(std::vector<AlignedCurve>& curves, bool parallel, const Function& function) {
  const int count = int(curves.size());
  const int workers = parallel ? std::clamp(QThread::idealThreadCount(),1,std::min(count,8)) : 1;
  if (workers == 1) {
    for (int i=0; i<count; ++i) function(curves[i], i);
    return;
  }
  std::atomic<int> next{0};
  const auto work = [&] {
    for (int i=next.fetch_add(1); i<count; i=next.fetch_add(1)) function(curves[i], i);
  };
  std::vector<std::future<void>> jobs;
  for (int i=1; i<workers; ++i) jobs.emplace_back(std::async(std::launch::async, work));
  work();
  for (auto& job : jobs) job.get();
}

template<bool ThreeAxes>
bool gather(AlignedCurve& curve, const std::atomic_bool& cancel) {
  const auto& xs=curve.x.column->observations;
  const auto& ys=curve.y.column->observations;
  const auto& anchors=ThreeAxes ? curve.z.column->observations : ys;
  const auto count=anchors.size();
  if (xs.size()!=count || ys.size()!=count || count>std::numeric_limits<int>::max()) return false;
  curve.vertices.reserve(count);
  bool interrupted=false;
  int lastContext=-1;
  for (int row=0; row<count; ++row) {
    if ((row & 8191)==0) checkCancelled(cancel);
    const auto& a=anchors[row];
    const auto& x=xs[row];
    const auto& y=ys[row];
    // Unique, zero-distance same-context matches win at any nonnegative
    // tolerance. Delegate duplicates, gaps and asynchronously sampled axes.
    if ((row && a.timeNs<=anchors[row-1].timeNs) || a.timeNs!=x.timeNs || a.context!=x.context ||
        (ThreeAxes && (a.timeNs!=y.timeNs || a.context!=y.context))) return false;
    const double vx=curve.x.coordinate(x), vy=curve.y.coordinate(y);
    const double vz=ThreeAxes ? curve.z.coordinate(a) : 0.;
    if (!std::isfinite(vx) || !std::isfinite(vy) || !std::isfinite(vz)) {
      interrupted=true;
      continue;
    }
    curve.vertices.append({vx,vy,vz,row,interrupted || (lastContext>=0 && a.context!=lastContext)});
    lastContext=a.context;
    interrupted=false;
  }
  return true;
}

PairSampleIdentity identity(const CompactPairedObservation& sample) {
  return {sample.timeNs,sample.sequence,sample.logicalFrame,sample.observationOrdinal,sample.context,sample.sequence>0};
}

template<int Dimensions>
void reduce(AlignedCurve& curve, qsizetype quota, const std::atomic_bool& cancel) {
  auto& output=curve.result;
  output.sourceCount=curve.vertices.size();
  const auto selected=paired_plot::representativeIndices<Dimensions>(curve.vertices,quota,cancel);
  output.points.reserve(selected.size());
  for (const int index : selected) {
    const auto& point=curve.vertices.at(index);
    const auto row=point.row;
    const auto& x=curve.x.column->observations.at(row);
    const auto& y=curve.y.column->observations.at(row);
    CompactPairPoint saved;
    saved.timestampNs=x.timeNs;
    saved.x=point.x; saved.y=point.y; saved.z=point.z;
    saved.xIdentity=identity(x); saved.yIdentity=identity(y);
    if constexpr(Dimensions==3) saved.zIdentity=identity(curve.z.column->observations.at(row));
    saved.breakBefore=point.breakBefore;
    output.points.append(saved);
  }
}

} // namespace

std::optional<ReducedHistoryPairs> readAlignedHistoryPairs(
    const QJsonObject& manifest, const HistoryPairedPlotRequest& request, const std::atomic_bool& cancel) {
  if (!manifest.value("plot_gaps").toArray().isEmpty() || !manifest.value("gaps").toArray().isEmpty())
    return std::nullopt;

  const bool xyz=request.plotType==QStringLiteral("xyz");
  QStringList axisIds;
  if (xyz) {
    for (const auto& track : request.trajectories)
      axisIds << track.xTelemetryId << track.yTelemetryId << track.zTelemetryId;
  } else {
    axisIds=request.yTelemetryIds;
    axisIds.prepend(request.xTelemetryId);
  }
  axisIds.removeDuplicates();

  QElapsedTimer timer;
  timer.start();
  const auto input=VtmHistory::readCompactPairedInput(manifest,axisIds,request.viewFromNs,request.viewToNs,cancel);
  if (!input) return std::nullopt;
  ReducedHistoryPairs result;
  result.readMs=timer.restart();
  result.readDetails={{"rows",input->decodedRows},{"blocks",input->blocksRead},{"bytes",input->payloadBytesRead},
    {"metadataMs",input->metadataNs/1e6},{"contextsMs",input->contextNs/1e6},
    {"blockVisitMs",input->blockVisitNs/1e6},{"decodeAndAppendMs",input->decodeAndAppendNs/1e6}};
  QHash<QString,const CompactPairedColumn*> byId;
  for (const auto& column : input->columns) byId.insert(column.telemetryId,&column);
  for (const auto& id : axisIds) if (!byId.contains(id)) return std::nullopt;
  const auto axis=[&](const QString& id,const QString& mode){return Axis{byId.value(id),mode==QStringLiteral("raw")};};
  std::vector<AlignedCurve> curves;
  if (xyz) {
    for (const auto& track : request.trajectories) {
      AlignedCurve curve;
      curve.x=axis(track.xTelemetryId,track.xValueMode);
      curve.y=axis(track.yTelemetryId,track.yValueMode);
      curve.z=axis(track.zTelemetryId,track.zValueMode);
      curves.emplace_back(std::move(curve));
    }
  } else {
    for (const auto& y : request.yTelemetryIds) {
      AlignedCurve curve;
      curve.x=axis(request.xTelemetryId,request.xValueMode);
      curve.y=axis(y,request.valueModes.value(y));
      curves.emplace_back(std::move(curve));
    }
  }
  if (curves.empty()) return std::nullopt;
  qint64 vertexCapacity=0;
  for (const auto& curve : curves)
    vertexCapacity+=(xyz?curve.z:curve.y).column->observations.size();
  if (vertexCapacity>HistoryPlotMemory::limitBytes/qint64(sizeof(Vertex))) return std::nullopt;
  HistoryPlotMemory::Reservation geometryMemory;
  {
    QMutexLocker lock(&HistoryPlotMemory::mutex);
    const auto bytes=vertexCapacity*qint64(sizeof(Vertex));
    if (bytes>HistoryPlotMemory::limitBytes-HistoryPlotMemory::usedBytes) return std::nullopt;
    geometryMemory.addLocked(bytes);
  }
  const bool parallel=input->decodedRows>=100000;
  eachCurve(curves,parallel,[&](AlignedCurve& curve,int) {
    curve.aligned=xyz?gather<true>(curve,cancel):gather<false>(curve,cancel);
  });
  QVector<qsizetype> counts;
  for (const auto& curve : curves) {
    if (!curve.aligned) return std::nullopt;
    counts.append(curve.vertices.size());
  }
  result.pairMs=timer.restart();
  const auto budget=request.interactive?VtmPlot::xyzInteractiveBudget:VtmPlot::xyzSettledBudget;
  const auto quotas=paired_plot::curveBudgets(counts,budget);
  eachCurve(curves,parallel,[&](AlignedCurve& curve,int index) {
    if (xyz) reduce<3>(curve,quotas.at(index),cancel);
    else reduce<2>(curve,quotas.at(index),cancel);
  });
  for (auto& curve : curves) result.curves.append(std::move(curve.result));
  result.contexts.reserve(input->contexts.size());
  for (const auto& context : input->contexts) {
    const auto segment=QString::number(context.domain.segment);
    result.contexts.append({context.session,context.domain.source,context.domain.channel,context.domain.clock,
                            segment,context.session+QLatin1Char(':')+segment});
  }
  result.reduceMs=timer.elapsed();
  return result;
}

} // namespace vtsuite
