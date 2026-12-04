#include "HistoryPairedPlotJson.h"

#include "history/HistoryPlotJson.h"
#include "history/simple/SimpleHistory.h"
#include "plot/PlotDataSet.h"

#include <QJsonArray>
#include <QSet>

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <map>
#include <numeric>
#include <optional>
#include <tuple>
#include <stdexcept>

namespace vtsuite {
namespace {

[[noreturn]] void invalidPlot(const QString& message)
{
  throw std::runtime_error(message.toUtf8().constData());
}

qint64 integerValue(const QJsonValue& value, const QString& field, qint64 fallback)
{
  if (value.isUndefined()) return fallback;
  bool ok = false;
  qint64 result = 0;
  if (value.isString()) result = value.toString().toLongLong(&ok);
  else if (value.isDouble()) {
    const double number = value.toDouble();
    if (std::isfinite(number) && std::trunc(number) == number
        && number >= static_cast<double>(std::numeric_limits<qint64>::min())
        && number < static_cast<double>(std::numeric_limits<qint64>::max())) {
      result = qint64(number);
      ok = true;
    }
  }
  if (!ok) invalidPlot(QStringLiteral("绘图参数 %1 必须是十进制整数。%1").arg(field));
  return result;
}

QString valueMode(const QString& value)
{
  if (value == QStringLiteral("raw") || value == QStringLiteral("decoded")) return value;
  invalidPlot(QStringLiteral("绘图值模式只能是 raw 或 decoded。"));
}

QString stringField(const QJsonObject& object, const QString& field)
{
  const auto value = object.value(field).toString().trimmed();
  if (value.isEmpty()) invalidPlot(QStringLiteral("绘图参数 %1 不能为空。").arg(field));
  return value;
}

void appendUnique(QStringList& values, const QString& value)
{
  if (!value.isEmpty() && !values.contains(value)) values.append(value);
}

void requireQueryVariable(const QStringList& allowed, const QString& id)
{
  if (!allowed.contains(id))
    invalidPlot(QStringLiteral("配对绘图变量 %1 不属于当前历史查询。%1").arg(id));
}

qint64 saturatingSubtract(qint64 value, qint64 amount)
{
  return value < std::numeric_limits<qint64>::min() + amount
      ? std::numeric_limits<qint64>::min() : value - amount;
}

qint64 saturatingAdd(qint64 value, qint64 amount)
{
  return value > std::numeric_limits<qint64>::max() - amount
      ? std::numeric_limits<qint64>::max() : value + amount;
}

QString preciseText(double value)
{
  return std::isfinite(value) ? QString::number(value, 'g', 17) : QString{};
}

struct XYZRun {
  int first = 0;
  int last = 0;
  int size() const { return last - first + 1; }
  int minimum() const { return first == last ? 1 : 2; }
};

using XYZCoordinate = std::array<double, 3>;
using XYCoordinate = std::array<double, 2>;

template<typename Point>
XYZCoordinate coordinates(const Point& point)
{
  return {point.x, point.y, point.z};
}

template<typename Point>
XYCoordinate xyCoordinates(const Point& point)
{
  return {point.x, point.y};
}

template<typename Point>
QVector<qsizetype> representativeQuotas(const QVector<QVector<Point>>& trajectories, qsizetype budget)
{
  constexpr qsizetype outerEndpoints = 4;
  qsizetype total = 0;
  qsizetype minimum = 0;
  for (const auto& points : trajectories) {
    total += points.size();
    minimum += qMin(outerEndpoints, points.size());
  }
  const qsizetype extra = qMin(budget, total) - minimum;
  const qsizetype eligible = total - minimum;
  QVector<qsizetype> quotas;
  quotas.reserve(trajectories.size());
  qsizetype remainder = 0;
  for (const auto& points : trajectories) {
    const qsizetype base = qMin(outerEndpoints, points.size());
    const qsizetype preceding = remainder;
    remainder += points.size() - base;
    const auto share = [&](qsizetype amount) {
      return eligible > 0 && extra > 0 ? qsizetype(qint64(extra) * amount / eligible) : 0;
    };
    quotas.append(base + share(remainder) - share(preceding));
  }
  return quotas;
}

template<typename Point>
void appendXYRun(QVector<int>& selected, const QVector<Point>& points,
                 const XYZRun& run, int limit, const std::array<int, 4>& extremes,
                 const std::atomic_bool& cancel)
{
  if (run.size() <= limit) {
    for (int index = run.first; index <= run.last; ++index) selected.append(index);
    return;
  }

  QVector<int> vertices{run.first, run.last};
  for (const int index : extremes) {
    if (vertices.size() < limit && index > run.first && index < run.last && !vertices.contains(index))
      vertices.append(index);
  }

  const int interior = run.size() - 2;
  const int extras = limit - int(vertices.size());
  constexpr int featuresPerBucket = 5; // greatest chord deviation, min/max X and min/max Y
  const int buckets = (extras + featuresPerBucket - 1) / featuresPerBucket;
  for (int bucket = 0; bucket < buckets; ++bucket) {
    const int first = run.first + 1 + int(qint64(interior) * bucket / buckets);
    const int end = run.first + 1 + int(qint64(interior) * (bucket + 1) / buckets);
    const int allocation = int(qint64(extras) * (bucket + 1) / buckets
                               - qint64(extras) * bucket / buckets);
    std::array<int, featuresPerBucket> features;
    features.fill(first);
    const auto left = xyCoordinates(points[first - 1]);
    const auto right = xyCoordinates(points[end]);
    std::array<long double, 2> normalization;
    for (int axis = 0; axis < 2; ++axis)
      normalization[axis] = 1 / std::max(1e-300L,
          std::abs(static_cast<long double>(right[axis]) - left[axis]));
    long double greatestDeviation = -1;
    for (int index = first; index < end; ++index) {
      if ((index & 8191) == 0 && cancel.load(std::memory_order_relaxed))
        invalidPlot(QStringLiteral("绘图已取消。"));
      const auto value = xyCoordinates(points[index]);
      const long double fraction = (index - first + 1) / static_cast<long double>(end - first + 1);
      long double deviation = 0;
      for (int axis = 0; axis < 2; ++axis) {
        const int minimumSlot = 1 + axis * 2;
        const int maximumSlot = minimumSlot + 1;
        if (value[axis] < xyCoordinates(points[features[minimumSlot]])[axis])
          features[minimumSlot] = index;
        if (value[axis] > xyCoordinates(points[features[maximumSlot]])[axis])
          features[maximumSlot] = index;
        const auto expected = std::lerp(static_cast<long double>(left[axis]),
            static_cast<long double>(right[axis]), fraction);
        deviation += std::abs(value[axis] - expected) * normalization[axis];
      }
      if (deviation > greatestDeviation) {
        greatestDeviation = deviation;
        features[0] = index;
      }
    }
    int added = 0;
    for (const int index : features) {
      bool duplicate = false;
      for (int prior = 0; prior < added; ++prior) {
        if (vertices[vertices.size() - 1 - prior] == index) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
      vertices.append(index);
      if (++added == allocation) break;
    }
  }
  std::sort(vertices.begin(), vertices.end());
  vertices.erase(std::unique(vertices.begin(), vertices.end()), vertices.end());
  selected.append(vertices);
}

template<typename Point>
QVector<int> representativeXY(const QVector<Point>& points, qsizetype budget,
                              const std::atomic_bool& cancel)
{
  QVector<int> selected;
  if (points.isEmpty()) return selected;
  QVector<XYZRun> runs;
  std::array<int, 4> extremes{};
  int first = 0;
  qsizetype mandatory = 0;
  for (int index = 0; index < points.size(); ++index) {
    if ((index & 8191) == 0 && cancel.load(std::memory_order_relaxed))
      invalidPlot(QStringLiteral("绘图已取消。"));
    if (index > 0 && points[index].breakBefore) {
      runs.append({first, index - 1});
      mandatory += runs.last().minimum();
      first = index;
    }
    const auto value = xyCoordinates(points[index]);
    for (int axis = 0; axis < 2; ++axis) {
      if (value[axis] < xyCoordinates(points[extremes[axis * 2]])[axis])
        extremes[axis * 2] = index;
      if (value[axis] > xyCoordinates(points[extremes[axis * 2 + 1]])[axis])
        extremes[axis * 2 + 1] = index;
    }
  }
  runs.append({first, int(points.size() - 1)});
  mandatory += runs.last().minimum();

  QVector<int> retained;
  if (mandatory <= budget) {
    retained.resize(runs.size());
    std::iota(retained.begin(), retained.end(), 0);
  } else {
    QSet<int> chosen;
    qsizetype remaining = budget;
    const auto retain = [&](int index) {
      if (!chosen.contains(index) && runs[index].minimum() <= remaining) {
        chosen.insert(index);
        remaining -= runs[index].minimum();
      }
    };
    retain(0);
    retain(int(runs.size() - 1));
    for (const int extreme : extremes) {
      const auto run = std::lower_bound(runs.cbegin(), runs.cend(), extreme,
          [](const XYZRun& candidate, int point) { return candidate.last < point; });
      if (run != runs.cend()) retain(int(run - runs.cbegin()));
    }
    const qsizetype maximumRunCost = mandatory == runs.size() ? 1 : 2;
    for (int phase = 0; phase < 3 && remaining > 0; ++phase) {
      const qsizetype targetCount = qMin(qsizetype(runs.size()),
          qMax<qsizetype>(1, remaining / maximumRunCost));
      for (qsizetype slot = 0; slot < targetCount && remaining > 0; ++slot) {
        const qsizetype at = (qint64(4 * slot + phase + 1) * runs.size()) / (4 * targetCount);
        retain(int(at));
      }
    }
    retained = chosen.values();
    std::sort(retained.begin(), retained.end());
  }

  qsizetype used = 0;
  qsizetype eligible = 0;
  for (const int index : retained) {
    used += runs[index].minimum();
    eligible += runs[index].size() - runs[index].minimum();
  }
  const qsizetype extra = qMin<qsizetype>(budget - used, eligible);
  qsizetype remainder = 0;
  const auto share = [&](qsizetype amount) {
    return eligible > 0 ? qint64(extra) * amount / eligible : 0;
  };
  for (const int index : retained) {
    const auto& run = runs[index];
    const qsizetype preceding = remainder;
    remainder += run.size() - run.minimum();
    const int limit = run.minimum() + int(share(remainder) - share(preceding));
    appendXYRun(selected, points, run, limit, extremes, cancel);
  }
  return selected;
}

template<typename Point>
void appendXYZRun(QVector<int>& selected,const QVector<Point>& points,
                  const XYZRun& run,int limit,const std::array<int,6>& extremes,
                  const std::atomic_bool& cancel)
{
  if (run.size() <= limit) {
    for (int index = run.first; index <= run.last; ++index) selected.append(index);
    return;
  }

  QVector<int> vertices{run.first, run.last};
  for (const int index : extremes) {
    if (vertices.size() < limit && index > run.first && index < run.last && !vertices.contains(index))
      vertices.append(index);
  }

  const int interior = run.size() - 2;
  const int extras = limit - int(vertices.size());
  const int buckets = (extras + 6) / 7;
  for (int bucket = 0; bucket < buckets; ++bucket) {
    const int first = run.first + 1 + int(qint64(interior) * bucket / buckets);
    const int end = run.first + 1 + int(qint64(interior) * (bucket + 1) / buckets);
    const int allocation = int(qint64(extras) * (bucket + 1) / buckets
                               - qint64(extras) * bucket / buckets);
    std::array<int, 7> features;
    features.fill(first);
    const auto left = coordinates(points[first - 1]);
    const auto right = coordinates(points[end]);
    std::array<long double, 3> normalization;
    for (int axis = 0; axis < 3; ++axis)
      normalization[axis] = 1 / std::max(1e-300L,
          std::abs(static_cast<long double>(right[axis]) - left[axis]));
    long double greatestDeviation = -1;
    for (int index = first; index < end; ++index) {
      if ((index & 8191) == 0 && cancel.load(std::memory_order_relaxed))
        invalidPlot(QStringLiteral("绘图已取消。"));
      const auto value = coordinates(points[index]);
      const long double fraction = (index - first + 1) / static_cast<long double>(end - first + 1);
      long double deviation = 0;
      for (int axis = 0; axis < 3; ++axis) {
        if (value[axis] < coordinates(points[features[1 + axis * 2]])[axis]) features[1 + axis * 2] = index;
        if (value[axis] > coordinates(points[features[2 + axis * 2]])[axis]) features[2 + axis * 2] = index;
        const auto expected = std::lerp(static_cast<long double>(left[axis]),
            static_cast<long double>(right[axis]), fraction);
        deviation += std::abs(value[axis] - expected) * normalization[axis];
      }
      if (deviation > greatestDeviation) {
        greatestDeviation = deviation;
        features[0] = index;
      }
    }
    int added = 0;
    for (const int index : features) {
      bool duplicate = false;
      for (int prior = 0; prior < added; ++prior) {
        if (vertices[vertices.size() - 1 - prior] == index) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
      vertices.append(index);
      if (++added == allocation) break;
    }
  }
  std::sort(vertices.begin(), vertices.end());
  vertices.erase(std::unique(vertices.begin(), vertices.end()), vertices.end());
  selected.append(vertices);
}

template<typename Point>
QVector<int> representativeXYZ(const QVector<Point>& points,qsizetype budget,
                               const std::atomic_bool& cancel)
{
  QVector<int> selected;
  if (points.isEmpty()) return selected;
  QVector<XYZRun> runs;
  std::array<int,6> extremes{};
  int first = 0;
  qsizetype mandatory = 0;
  for (int index = 0; index < points.size(); ++index) {
    if ((index & 8191) == 0 && cancel.load(std::memory_order_relaxed))
      invalidPlot(QStringLiteral("绘图已取消。"));
    if (index > 0 && points[index].breakBefore) {
      runs.append({first, index - 1});
      mandatory += runs.last().minimum();
      first = index;
    }
    const auto value = coordinates(points[index]);
    for (int axis = 0; axis < 3; ++axis) {
      if (value[axis] < coordinates(points[extremes[axis * 2]])[axis]) extremes[axis * 2] = index;
      if (value[axis] > coordinates(points[extremes[axis * 2 + 1]])[axis]) extremes[axis * 2 + 1] = index;
    }
  }
  runs.append({first, int(points.size() - 1)});
  mandatory += runs.last().minimum();

  QVector<int> retained;
  if (mandatory <= budget) {
    retained.resize(runs.size());
    std::iota(retained.begin(), retained.end(), 0);
  } else {
    QSet<int> chosen;
    qsizetype remaining = budget;
    const auto retain = [&](int index) {
      if (!chosen.contains(index) && runs[index].minimum() <= remaining) {
        chosen.insert(index);
        remaining -= runs[index].minimum();
      }
    };
    retain(0);
    retain(int(runs.size() - 1));
    for (const int extreme : extremes) {
      const auto run = std::lower_bound(runs.cbegin(), runs.cend(), extreme,
          [](const XYZRun& candidate, int point) { return candidate.last < point; });
      if (run != runs.cend()) retain(int(run - runs.cbegin()));
    }
    const qsizetype maximumRunCost = mandatory == runs.size() ? 1 : 2;
    for (int phase = 0; phase < 3 && remaining > 0; ++phase) {
      const qsizetype targetCount = qMin(qsizetype(runs.size()),
          qMax<qsizetype>(1, remaining / maximumRunCost));
      for (qsizetype slot = 0; slot < targetCount && remaining > 0; ++slot) {
        const qsizetype at = (qint64(4 * slot + phase + 1) * runs.size()) / (4 * targetCount);
        retain(int(at));
      }
    }
    retained = chosen.values();
    std::sort(retained.begin(), retained.end());
  }

  qsizetype used = 0;
  qsizetype eligible = 0;
  for (const int index : retained) {
    used += runs[index].minimum();
    eligible += runs[index].size() - runs[index].minimum();
  }
  const qsizetype extra = qMin<qsizetype>(budget - used, eligible);
  qsizetype remainder = 0;
  const auto share = [&](qsizetype amount) {
    return eligible > 0 ? qint64(extra) * amount / eligible : 0;
  };
  for (const int index : retained) {
    const auto& run = runs[index];
    const qsizetype preceding = remainder;
    remainder += run.size() - run.minimum();
    const int limit = run.minimum() + int(share(remainder) - share(preceding));
    appendXYZRun(selected, points, run, limit, extremes, cancel);
  }
  return selected;
}

struct PairContext {
  QString session,source,channel,clockDomain,segment,timeSegment;
};

struct PairSampleIdentity {
  qint64 timeNs=0,sequence=0;
  int logicalFrame=0,ordinal=0,context=0;
  bool identifiable=false;
};

struct CompactPairPoint {
  qint64 timestampNs=0;
  double x=0,y=0,z=0;
  PairSampleIdentity xIdentity,yIdentity,zIdentity;
  bool breakBefore=false;
};

struct PairChunkState {
  std::optional<CompactPairPoint> last;
  bool pendingBreak=false;
};

class PairContextPool {
public:
  int index(const TelemetryPlotSample& sample) {
    const auto key=std::make_tuple(sample.recordingSessionId,sample.source,sample.channel,
                                   sample.clockDomain,sample.timeSegment);
    const auto found=indexes_.find(key);
    if(found!=indexes_.end())return found->second;
    const int value=contexts_.size();
    indexes_.emplace(key,value);
    contexts_.append({sample.recordingSessionId,sample.source,sample.channel,sample.clockDomain,
                      sample.timeSegment.section(QLatin1Char(':'),-1),sample.timeSegment});
    return value;
  }
  const PairContext& at(int index) const { return contexts_.at(index); }
private:
  std::map<std::tuple<QString,QString,QString,QString,QString>,int> indexes_;
  QVector<PairContext> contexts_;
};

PairSampleIdentity sampleIdentity(const TelemetryPlotSample& sample,PairContextPool& contexts) {
  return {sample.receiveTimestampNs,sample.physicalSequence,sample.logicalFrame,
      sample.observationOrdinal,contexts.index(sample),
      !sample.bucketProjection&&!sample.stateIndexActivity&&sample.physicalSequence>0};
}

CompactPairPoint compactPair(const VtmPlot::PairedPlotPoint& pair,
    const QVector<TelemetryPlotSample>& xSamples,const QVector<TelemetryPlotSample>& ySamples,
    const QVector<TelemetryPlotSample>& zSamples,PairContextPool& contexts) {
  CompactPairPoint point;
  point.timestampNs=pair.timestampNs;point.x=pair.x;point.y=pair.y;point.z=pair.z;
  point.xIdentity=sampleIdentity(xSamples.at(pair.xSampleIndex),contexts);
  point.yIdentity=sampleIdentity(ySamples.at(pair.ySampleIndex),contexts);
  if(pair.zSampleIndex>=0)point.zIdentity=sampleIdentity(zSamples.at(pair.zSampleIndex),contexts);
  point.breakBefore=pair.breakBefore;
  return point;
}

QJsonValue identityJson(const PairSampleIdentity& identity,const QString& telemetryId,
                        const PairContextPool& contexts) {
  if(!identity.identifiable||identity.context<0)return QJsonValue(QJsonValue::Null);
  const auto& context=contexts.at(identity.context);
  return QJsonObject{{"recordingId",context.session},{"sessionId",context.session},
      {"telemetryId",telemetryId},{"source",context.source},{"channel",context.channel},
      {"sequence",QString::number(identity.sequence)},{"logicalFrame",identity.logicalFrame},
      {"observationOrdinal",identity.ordinal},{"timeNs",QString::number(identity.timeNs)},
      {"segment",context.segment},{"clockDomain",context.clockDomain}};
}

QJsonObject pairedJson(const CompactPairPoint& point,const QString& xId,const QString& yId,
                       const PairContextPool& contexts) {
  const auto identity=identityJson(point.yIdentity,yId,contexts);
  const auto& anchor=contexts.at(point.yIdentity.context);
  return {{"timestampNs",QString::number(point.timestampNs)},
      {"xValue",preciseText(point.x)},{"yValue",preciseText(point.y)},
      {"xTimeNs",QString::number(point.xIdentity.timeNs)},
      {"yTimeNs",QString::number(point.yIdentity.timeNs)},
      {"xSampleIdentity",identityJson(point.xIdentity,xId,contexts)},
      {"ySampleIdentity",identity},{"sampleIdentity",identity},
      {"source",anchor.source},{"channel",anchor.channel},{"session",anchor.session},
      {"sequence",QString::number(point.yIdentity.sequence)},
      {"logicalFrame",point.yIdentity.logicalFrame},{"segment",anchor.segment},
      {"clockDomain",anchor.clockDomain},{"breakBefore",point.breakBefore}};
}

QJsonObject pairedJson(const CompactPairPoint& point,const HistoryPairedTrajectory& trajectory,
                       const PairContextPool& contexts) {
  auto result=pairedJson(point,trajectory.xTelemetryId,trajectory.yTelemetryId,contexts);
  const auto identity=identityJson(point.zIdentity,trajectory.zTelemetryId,contexts);
  const auto& anchor=contexts.at(point.zIdentity.context);
  result.insert("zValue",preciseText(point.z));
  result.insert("zTimeNs",QString::number(point.zIdentity.timeNs));
  result.insert("zSampleIdentity",identity);result.insert("sampleIdentity",identity);
  result.insert("source",anchor.source);result.insert("channel",anchor.channel);
  result.insert("session",anchor.session);result.insert("sequence",QString::number(point.zIdentity.sequence));
  result.insert("logicalFrame",point.zIdentity.logicalFrame);result.insert("segment",anchor.segment);
  result.insert("clockDomain",anchor.clockDomain);
  return result;
}

int lastAnchorInView(const QVector<TelemetryPlotSample>& samples,qint64 fromNs,qint64 toNs) {
  const auto end=std::upper_bound(samples.cbegin(),samples.cend(),toNs,
      [](qint64 time,const TelemetryPlotSample& sample){return time<sample.receiveTimestampNs;});
  const auto begin=std::lower_bound(samples.cbegin(),end,fromNs,
      [](const TelemetryPlotSample& sample,qint64 time){return sample.receiveTimestampNs<time;});
  return end==begin?-1:int(end-samples.cbegin())-1;
}

bool chunkBoundaryBreak(const VtmPlot::PlotDataSet& data,const CompactPairPoint& prior,
                        const CompactPairPoint& current,const PairSampleIdentity& priorAnchor,
                        const PairSampleIdentity& currentAnchor,const PairContextPool& contexts) {
  if(priorAnchor.context!=currentAnchor.context)return true;
  const auto& context=contexts.at(currentAnchor.context);
  return VtmPlot::crossesGap(data,prior.timestampNs,current.timestampNs,context.clockDomain,
      context.timeSegment,context.session,context.source,context.channel);
}

} // namespace

HistoryPairedPlotRequest historyPairedPlotRequest(const QJsonObject& parameters,
    const QStringList& queryVariableIds,const QStringList& selectedVariableIds,
    qint64 viewFromNs,qint64 viewToExclusiveNs,qint64 queryFromNs,
    qint64 queryToExclusiveNs,int pixelWidth,quint64 requestGeneration)
{
  if (viewFromNs >= viewToExclusiveNs || queryFromNs >= queryToExclusiveNs
      || viewFromNs < queryFromNs || viewToExclusiveNs > queryToExclusiveNs)
    invalidPlot(QStringLiteral("配对绘图范围必须位于冻结查询范围内。"));

  HistoryPairedPlotRequest request;
  request.plotType = parameters.value(QStringLiteral("plotType")).toString();
  if (request.plotType != QStringLiteral("xy") && request.plotType != QStringLiteral("xyz"))
    invalidPlot(QStringLiteral("配对绘图类型必须是 xy 或 xyz。"));
  request.viewFromNs = viewFromNs;
  request.viewToNs = viewToExclusiveNs - 1;
  request.queryFromNs = queryFromNs;
  request.queryToNs = queryToExclusiveNs - 1;
  request.pixelWidth = qBound(120, pixelWidth, 10000);
  request.requestGeneration = requestGeneration;
  request.panelId = parameters.value(QStringLiteral("panelId")).toString();
  const QString defaultMode = valueMode(parameters.value(QStringLiteral("valueMode")).toString(QStringLiteral("decoded")));
  request.xValueMode = valueMode(parameters.value(QStringLiteral("xValueMode")).toString(defaultMode));
  request.toleranceNs = integerValue(parameters.value(QStringLiteral("toleranceNs")),
                                     QStringLiteral("toleranceNs"), 0);
  if (request.toleranceNs < 0) invalidPlot(QStringLiteral("配对容差不可为负。"));
  request.preserveContinuity = parameters.value(QStringLiteral("preserveContinuity")).toBool(true);
  request.preserveTransitions = parameters.value(QStringLiteral("preserveTransitions")).toBool(false);
  request.interactive = parameters.value(QStringLiteral("representation")).toString()
      == QStringLiteral("interactive");

  for (const auto& id : selectedVariableIds) {
    requireQueryVariable(queryVariableIds, id);
    appendUnique(request.readIds, id);
  }
  const auto valueModes = parameters.value(QStringLiteral("valueModes")).toObject();
  for (auto it = valueModes.begin(); it != valueModes.end(); ++it)
    request.valueModes.insert(it.key(), valueMode(it.value().toString(defaultMode)));

  if (request.plotType == QStringLiteral("xy")) {
    request.xTelemetryId = parameters.value(QStringLiteral("xTelemetryId")).toString().trimmed();
    if (request.xTelemetryId.isEmpty() && !selectedVariableIds.isEmpty())
      request.xTelemetryId = selectedVariableIds.first();
    if (request.xTelemetryId.isEmpty()) invalidPlot(QStringLiteral("XY 绘图需要 X 轴变量。"));
    const auto yValues = parameters.value(QStringLiteral("yTelemetryIds"));
    if (yValues.isArray()) {
      for (const auto& value : yValues.toArray()) {
        if (!value.isString() || value.toString().trimmed().isEmpty())
          invalidPlot(QStringLiteral("XY Y 轴变量列表含有无效项。"));
        appendUnique(request.yTelemetryIds, value.toString().trimmed());
      }
    } else {
      for (const auto& id : selectedVariableIds) if (id != request.xTelemetryId)
        appendUnique(request.yTelemetryIds, id);
    }
    if (request.yTelemetryIds.isEmpty() || request.yTelemetryIds.size() > 100)
      invalidPlot(QStringLiteral("XY 绘图至少需要一个 Y 轴变量。"));
    for (const auto& id : request.yTelemetryIds) {
      const auto yMode = valueModes.value(id).toString(parameters.value("yValueMode").toString(defaultMode));
      request.valueModes.insert(id, valueMode(yMode));
    }
    requireQueryVariable(queryVariableIds, request.xTelemetryId);
    appendUnique(request.readIds, request.xTelemetryId);
    for (const auto& id : request.yTelemetryIds) {
      requireQueryVariable(queryVariableIds, id);
      appendUnique(request.readIds, id);
    }
  } else {
    QJsonArray trajectories = parameters.value(QStringLiteral("trajectories")).toArray();
    if (trajectories.isEmpty()) trajectories = parameters.value(QStringLiteral("trajectories3d")).toArray();
    if (trajectories.isEmpty()) {
      const QString xId = parameters.value(QStringLiteral("xTelemetryId")).toString().trimmed();
      const QString yId = parameters.value(QStringLiteral("yTelemetryId")).toString().trimmed();
      const QString zId = parameters.value(QStringLiteral("zTelemetryId")).toString().trimmed();
      if (!xId.isEmpty() && !yId.isEmpty() && !zId.isEmpty())
        trajectories.append(QJsonObject{{"xTelemetryId", xId}, {"yTelemetryId", yId}, {"zTelemetryId", zId}});
      else if (selectedVariableIds.size() >= 3)
        trajectories.append(QJsonObject{{"xTelemetryId", selectedVariableIds[0]},
          {"yTelemetryId", selectedVariableIds[1]}, {"zTelemetryId", selectedVariableIds[2]}});
    }
    if (trajectories.isEmpty() || trajectories.size() > 200)
      invalidPlot(QStringLiteral("XYZ 绘图需要至少一条且最多 200 条轨迹。"));
    for (const auto& value : trajectories) {
      if (!value.isObject()) invalidPlot(QStringLiteral("XYZ 轨迹必须是对象。"));
      const auto trajectory = value.toObject();
      HistoryPairedTrajectory target;
      target.xTelemetryId = stringField(trajectory, QStringLiteral("xTelemetryId"));
      target.yTelemetryId = stringField(trajectory, QStringLiteral("yTelemetryId"));
      target.zTelemetryId = stringField(trajectory, QStringLiteral("zTelemetryId"));
      target.id = trajectory.value(QStringLiteral("id")).toString();
      if (target.id.isEmpty()) target.id = target.xTelemetryId + QLatin1Char('/')
          + target.yTelemetryId + QLatin1Char('/') + target.zTelemetryId;
      target.xValueMode = valueMode(trajectory.value(QStringLiteral("xValueMode")).toString(defaultMode));
      target.yValueMode = valueMode(trajectory.value(QStringLiteral("yValueMode")).toString(defaultMode));
      target.zValueMode = valueMode(trajectory.value(QStringLiteral("zValueMode")).toString(defaultMode));
      target.toleranceNs = integerValue(trajectory.value(QStringLiteral("toleranceNs")),
                                        QStringLiteral("trajectory.toleranceNs"), request.toleranceNs);
      if (target.toleranceNs < 0) invalidPlot(QStringLiteral("配对容差不可为负。"));
      for (const auto& id : {target.xTelemetryId, target.yTelemetryId, target.zTelemetryId}) {
        requireQueryVariable(queryVariableIds, id);
        appendUnique(request.readIds, id);
      }
      request.valueModes.insert(target.xTelemetryId, target.xValueMode);
      request.valueModes.insert(target.yTelemetryId, target.yValueMode);
      request.valueModes.insert(target.zTelemetryId, target.zValueMode);
      request.trajectories.append(std::move(target));
    }
  }

  qint64 maximumTolerance = request.toleranceNs;
  for (const auto& trajectory : request.trajectories)
    maximumTolerance = qMax(maximumTolerance, trajectory.toleranceNs);
  request.maximumToleranceNs = maximumTolerance;
  request.readFromNs = qMax(request.queryFromNs, saturatingSubtract(viewFromNs, maximumTolerance));
  request.readToNs = qMin(request.queryToNs, saturatingAdd(request.viewToNs, maximumTolerance));
  return request;
}

HistoryPlotWindowRequest historyPairedPlotWindow(const HistoryPairedPlotRequest& request)
{
  HistoryPlotWindowRequest window;
  window.ids = request.readIds;
  window.fromNs = request.readFromNs;
  window.toNs = request.readToNs;
  window.pixelWidth = request.pixelWidth;
  window.requestGeneration = request.requestGeneration;
  window.preserveContinuity = request.preserveContinuity;
  window.preserveTransitions = request.preserveTransitions;
  window.plotType = request.plotType == QStringLiteral("xy") ? VtmPlot::Type::XY : VtmPlot::Type::XYZ;
  HistoryPlotPanelWindowRequest panel;
  panel.panelId = request.panelId;
  panel.ids = request.readIds;
  panel.fromNs = request.readFromNs;
  panel.toNs = request.readToNs;
  panel.hasTimeRange = true;
  panel.pixelWidth = request.pixelWidth;
  panel.plotType = window.plotType;
  panel.valueModes = request.valueModes;
  panel.preserveContinuity = request.preserveContinuity;
  panel.preserveTransitions = request.preserveTransitions;
  window.panels.append(std::move(panel));
  return window;
}

QJsonObject historyPairedPlotJson(const std::shared_ptr<const HistoryQueryDataHandle>& handle,
                                  const QJsonObject& columns,
                                  const HistoryPairedPlotRequest& request,
                                  const std::atomic_bool& cancel)
{
  if(!handle)invalidPlot(QStringLiteral("历史绘图查询句柄不可用。"));
  constexpr qint64 maximumChunkSamples=100000;
  const qint64 estimatedSamples=handle->manifest.value(QStringLiteral("samples"))
      .toString().toLongLong();
  const qint64 chunkCount=qMax<qint64>(1,(estimatedSamples+maximumChunkSamples-1)/maximumChunkSamples);
  const long double span=static_cast<long double>(request.viewToNs)-request.viewFromNs+1;
  const qint64 chunkSpan=qMax<qint64>(1,qint64(std::ceil(span/chunkCount)));
  const auto chunked=[&](qint64 fromNs,qint64 toNs){
    auto chunk=request;
    chunk.viewFromNs=fromNs;chunk.viewToNs=toNs;
    chunk.readFromNs=qMax(chunk.queryFromNs,saturatingSubtract(fromNs,chunk.maximumToleranceNs));
    chunk.readToNs=qMin(chunk.queryToNs,saturatingAdd(toNs,chunk.maximumToleranceNs));
    return chunk;
  };

  QJsonArray seriesMetadata,gaps;
  for(const auto& id:request.readIds){
    const auto column=columns.value(id).toObject();
    seriesMetadata.append(QJsonObject{{"variableId",id},{"name",column.value("name")},
      {"unit",column.value("unit")},{"points",QJsonArray{}}});
  }
  QSet<QString> seenGaps;
  PairContextPool contexts;
  QVector<QVector<CompactPairPoint>> xyPoints;
  QVector<QVector<CompactPairPoint>> xyzPoints;
  QVector<PairChunkState> xyStates,xyzStates;
  if(request.plotType==QStringLiteral("xy")){
    xyPoints.resize(request.yTelemetryIds.size());xyStates.resize(request.yTelemetryIds.size());
  }else{
    xyzPoints.resize(request.trajectories.size());xyzStates.resize(request.trajectories.size());
  }
  const auto appendChunkData=[&](const VtmPlot::PlotDataSet& data,const HistoryPairedPlotRequest& chunk){
    for(const auto& gap:data.gaps){
      const QString key=QStringList{QString::number(gap.fromNs),QString::number(gap.toNs),
        gap.recordingSessionId,gap.source,gap.channel,gap.clockDomain,gap.timeSegment}.join(QChar(0x1f));
      if(seenGaps.contains(key))continue;seenGaps.insert(key);
      gaps.append(QJsonObject{{"fromNs",QString::number(gap.fromNs)},{"toNs",QString::number(gap.toNs)},
        {"session",gap.recordingSessionId},{"source",gap.source},{"channel",gap.channel},
        {"segment",gap.timeSegment},{"clockDomain",gap.clockDomain}});
    }
    if(request.plotType==QStringLiteral("xy")){
      for(qsizetype index=0;index<request.yTelemetryIds.size();++index){
        if(cancel.load(std::memory_order_relaxed))invalidPlot(QStringLiteral("绘图已取消。"));
        const auto& yId=request.yTelemetryIds[index];
        const auto xIt=data.samples.constFind(request.xTelemetryId),yIt=data.samples.constFind(yId);
        if(xIt==data.samples.cend()||yIt==data.samples.cend())continue;
        const auto pairs=VtmPlot::pairedXY(data,request.xTelemetryId,yId,request.toleranceNs,
          VtmPlot::View{chunk.viewFromNs,chunk.viewToNs},request.xValueMode,
          request.valueModes.value(yId,QStringLiteral("decoded")),&cancel);
        auto& output=xyPoints[index];auto& state=xyStates[index];
        int lastPairAnchor=-1;
        for(qsizetype pairIndex=0;pairIndex<pairs.size();++pairIndex){
          const auto& pair=pairs[pairIndex];
          if(pair.xSampleIndex<0||pair.xSampleIndex>=xIt->size()||pair.ySampleIndex<0||pair.ySampleIndex>=yIt->size())continue;
          auto compact=compactPair(pair,xIt.value(),yIt.value(),{},contexts);
          if(pairIndex==0&&state.last){
            const auto& priorContext=contexts.at(state.last->yIdentity.context);
            const auto& currentContext=contexts.at(compact.yIdentity.context);
            compact.breakBefore|=state.pendingBreak||
              state.last->yIdentity.context!=compact.yIdentity.context||
              VtmPlot::crossesGap(data,state.last->timestampNs,compact.timestampNs,
                currentContext.clockDomain,currentContext.timeSegment,currentContext.session,
                currentContext.source,currentContext.channel);
            Q_UNUSED(priorContext);
          }else if(pairIndex==0&&state.pendingBreak)compact.breakBefore=true;
          output.append(compact);state.last=compact;lastPairAnchor=pair.ySampleIndex;
        }
        const int lastAnchor=lastAnchorInView(yIt.value(),chunk.viewFromNs,chunk.viewToNs);
        if(lastAnchor>=0)state.pendingBreak=pairs.isEmpty()||lastPairAnchor<lastAnchor;
      }
      return;
    }
    for(qsizetype index=0;index<request.trajectories.size();++index){
      if(cancel.load(std::memory_order_relaxed))invalidPlot(QStringLiteral("绘图已取消。"));
      const auto& target=request.trajectories.at(index);
      const auto xIt=data.samples.constFind(target.xTelemetryId);
      const auto yIt=data.samples.constFind(target.yTelemetryId);
      const auto zIt=data.samples.constFind(target.zTelemetryId);
      if(xIt==data.samples.cend()||yIt==data.samples.cend()||zIt==data.samples.cend())continue;
      const auto pairs=VtmPlot::pairedXYZ(data,target.xTelemetryId,target.yTelemetryId,
        target.zTelemetryId,target.toleranceNs,VtmPlot::View{chunk.viewFromNs,chunk.viewToNs},
        target.xValueMode,target.yValueMode,target.zValueMode,&cancel,
        request.panelId,VtmPlot::panelMarkScope(data));
      auto& output=xyzPoints[index];auto& state=xyzStates[index];
      int lastPairAnchor=-1;
      for(qsizetype pairIndex=0;pairIndex<pairs.size();++pairIndex){
        const auto& pair=pairs[pairIndex];
        if(pair.xSampleIndex<0||pair.xSampleIndex>=xIt->size()
            ||pair.ySampleIndex<0||pair.ySampleIndex>=yIt->size()
            ||pair.zSampleIndex<0||pair.zSampleIndex>=zIt->size())continue;
        auto compact=compactPair(pair,xIt.value(),yIt.value(),zIt.value(),contexts);
        if(pairIndex==0&&state.last){
          const auto& currentContext=contexts.at(compact.zIdentity.context);
          compact.breakBefore|=state.pendingBreak||
            state.last->zIdentity.context!=compact.zIdentity.context||
            VtmPlot::crossesGap(data,state.last->timestampNs,compact.timestampNs,
              currentContext.clockDomain,currentContext.timeSegment,currentContext.session,
              currentContext.source,currentContext.channel);
        }else if(pairIndex==0&&state.pendingBreak)compact.breakBefore=true;
        output.append(compact);state.last=compact;lastPairAnchor=pair.zSampleIndex;
      }
      const int lastAnchor=lastAnchorInView(zIt.value(),chunk.viewFromNs,chunk.viewToNs);
      if(lastAnchor>=0)state.pendingBreak=pairs.isEmpty()||lastPairAnchor<lastAnchor;
    }
  };

  qint64 chunksRead=0;
  for(qint64 from=request.viewFromNs;from<=request.viewToNs;){
    if(cancel.load(std::memory_order_relaxed))invalidPlot(QStringLiteral("绘图已取消。"));
    const qint64 to=qMin(request.viewToNs,saturatingAdd(from,chunkSpan-1));
    const auto chunk=chunked(from,to);
    const auto data=HistoryPlotDataReader::readWindow(handle,historyPairedPlotWindow(chunk),cancel);
    if(data)appendChunkData(*data,chunk);
    ++chunksRead;
    if(to==request.viewToNs)break;
    from=to+1;
  }

  QJsonArray series;
  for(const auto& id:request.readIds){
    const auto column=columns.value(id).toObject();
    series.append(QJsonObject{{"variableId",id},{"name",column.value("name")},
      {"unit",column.value("unit")},{"points",QJsonArray{}}});
  }
  QJsonObject result{{"status","OK"},{"plotType",request.plotType},
    {"fromNs",QString::number(request.viewFromNs)},
    {"toNs",QString::number(request.viewToNs+1)},{"pixelWidth",request.pixelWidth},
    {"series",series},{"gaps",gaps},{"chunksRead",chunksRead},
    {"readFromNs",QString::number(request.readFromNs)},
    {"readToNs",QString::number(request.readToNs)},
    {"pairingToleranceNs",QString::number(request.maximumToleranceNs)}};

  if(request.plotType==QStringLiteral("xy")){
    const qsizetype budget=request.interactive?VtmPlot::xyzInteractiveBudget:VtmPlot::xyzSettledBudget;
    const auto quotas=representativeQuotas(xyPoints,budget);
    QJsonArray pairedSeries;
    qint64 inputCount=0,outputCount=0;
    for(qsizetype index=0;index<request.yTelemetryIds.size();++index){
      const auto& id=request.yTelemetryIds.at(index);const auto column=columns.value(id).toObject();
      const auto& pointsIn=xyPoints[index];inputCount+=pointsIn.size();
      const auto retained=representativeXY(pointsIn,quotas.value(index),cancel);
      QJsonArray points;
      for(const int pointIndex:retained){
        if(cancel.load(std::memory_order_relaxed))invalidPlot(QStringLiteral("绘图已取消。"));
        if(pointIndex>=0&&pointIndex<pointsIn.size())
          points.append(pairedJson(pointsIn[pointIndex],request.xTelemetryId,id,contexts));
      }
      outputCount+=points.size();
      pairedSeries.append(QJsonObject{{"variableId",id},{"xVariableId",request.xTelemetryId},
        {"name",column.value("name")},{"unit",column.value("unit")},{"points",points},
        {"sourcePointCount",pointsIn.size()},{"returnedPointCount",points.size()},
        {"toleranceNs",QString::number(request.toleranceNs)}});
    }
    result["pairedSeries"]=pairedSeries;
    result["inputPointCount"]=QString::number(inputCount);
    result["returnedPointCount"]=QString::number(outputCount);
    result["representativeBudget"]=qint64(budget);
    result["representation"]=request.interactive?QStringLiteral("xy-interactive"):QStringLiteral("xy-settled");
  }else{
    const qsizetype budget=request.interactive?VtmPlot::xyzInteractiveBudget:VtmPlot::xyzSettledBudget;
    const auto quotas=representativeQuotas(xyzPoints,budget);QJsonArray trajectories; qint64 inputCount=0,outputCount=0;
    for(qsizetype index=0;index<request.trajectories.size();++index){
      const auto& target=request.trajectories.at(index);const auto& pointsIn=xyzPoints[index];inputCount+=pointsIn.size();
      const auto retained=representativeXYZ(pointsIn,quotas.value(index),cancel);QJsonArray points;
      for(const int pointIndex:retained){
        if(cancel.load(std::memory_order_relaxed))invalidPlot(QStringLiteral("绘图已取消。"));
        if(pointIndex>=0&&pointIndex<pointsIn.size())points.append(pairedJson(pointsIn[pointIndex],target,contexts));
      }
      outputCount+=points.size();
      const auto xColumn=columns.value(target.xTelemetryId).toObject();
      const auto yColumn=columns.value(target.yTelemetryId).toObject();
      const auto zColumn=columns.value(target.zTelemetryId).toObject();
      trajectories.append(QJsonObject{{"id",target.id},{"xVariableId",target.xTelemetryId},
        {"yVariableId",target.yTelemetryId},{"zVariableId",target.zTelemetryId},
        {"xName",xColumn.value("name")},{"yName",yColumn.value("name")},{"zName",zColumn.value("name")},
        {"points",points},{"sourcePointCount",pointsIn.size()},{"returnedPointCount",points.size()},
        {"toleranceNs",QString::number(target.toleranceNs)}});
    }
    result["trajectories"]=trajectories;result["inputPointCount"]=QString::number(inputCount);
    result["returnedPointCount"]=QString::number(outputCount);result["representativeBudget"]=qint64(budget);
    result["representation"]=request.interactive?QStringLiteral("xyz-interactive"):QStringLiteral("xyz-settled");
  }
  return result;
}

} // namespace vtsuite
