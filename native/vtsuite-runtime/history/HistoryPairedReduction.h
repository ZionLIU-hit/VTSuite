#pragma once

#include <QSet>
#include <QVector>
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cfloat>
#include <numeric>
#include <stdexcept>

namespace vtsuite::paired_plot {

#if defined(__GNUC__) && (defined(__i386__) || defined(__x86_64__)) && LDBL_MANT_DIG == 64
// The Qt request thread and std::async workers may inherit different x87
// precision controls. Compute chord deviations at the declared long-double
// precision on both, including for UInt64 channels above 2^53.
class ScopedExtendedPrecision {
public:
  ScopedExtendedPrecision() {
    asm volatile("fnstcw %0" : "=m"(previous_));
    const unsigned short extended=previous_|0x0300;
    asm volatile("fldcw %0" : : "m"(extended) : "memory");
  }
  ~ScopedExtendedPrecision() { asm volatile("fldcw %0" : : "m"(previous_) : "memory"); }
  ScopedExtendedPrecision(const ScopedExtendedPrecision&)=delete;
  ScopedExtendedPrecision& operator=(const ScopedExtendedPrecision&)=delete;
private:
  unsigned short previous_;
};
#endif

struct Run {
  int first;
  int last;
  int size() const { return last - first + 1; }
  int minimum() const { return first == last ? 1 : 2; }
};

template<int Dimensions, typename Point>
std::array<double,Dimensions> coordinates(const Point& point) {
  if constexpr (Dimensions == 2) return {point.x, point.y};
  else return {point.x, point.y, point.z};
}

// Share the VTM drawing budget across curves while reserving their endpoints.
inline QVector<qsizetype> curveBudgets(const QVector<qsizetype>& counts, qsizetype budget)
{
  constexpr qsizetype outerEndpoints = 4;
  qsizetype total = 0;
  qsizetype minimum = 0;
  for (const qsizetype count : counts) {
    total += count;
    minimum += qMin(outerEndpoints, count);
  }
  const qsizetype extra = qMin(budget, total) - minimum;
  const qsizetype eligible = total - minimum;
  QVector<qsizetype> quotas;
  quotas.reserve(counts.size());
  qsizetype remainder = 0;
  for (const qsizetype count : counts) {
    const qsizetype base = qMin(outerEndpoints, count);
    const qsizetype preceding = remainder;
    remainder += count - base;
    const auto share = [&](qsizetype amount) {
      return eligible > 0 && extra > 0 ? qsizetype(qint64(extra) * amount / eligible) : 0;
    };
    quotas.append(base + share(remainder) - share(preceding));
  }
  return quotas;
}

// Keep original sample indices. Endpoints and extrema survive both the global
// run allocation and the local chord-deviation/axis-extrema selection.
template<int Dimensions, typename Points>
void appendRun(QVector<int>& selected,const Points& points,
                  const Run& run,int limit,const std::array<int,2*Dimensions>& extremes,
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
  constexpr int Features = 2 * Dimensions + 1;
  const int buckets = (extras + Features - 1) / Features;
  for (int bucket = 0; bucket < buckets; ++bucket) {
    const int first = run.first + 1 + int(qint64(interior) * bucket / buckets);
    const int end = run.first + 1 + int(qint64(interior) * (bucket + 1) / buckets);
    const int allocation = int(qint64(extras) * (bucket + 1) / buckets
                               - qint64(extras) * bucket / buckets);
    std::array<int, Features> features;
    features.fill(first);
    const auto left = coordinates<Dimensions>(points[first - 1]);
    const auto right = coordinates<Dimensions>(points[end]);
    std::array<long double, Dimensions> normalization;
    for (int axis = 0; axis < Dimensions; ++axis)
      normalization[axis] = 1 / std::max(1e-300L,
          std::abs(static_cast<long double>(right[axis]) - left[axis]));
    long double greatestDeviation = -1;
    for (int index = first; index < end; ++index) {
      if ((index & 8191) == 0 && cancel.load(std::memory_order_relaxed))
        throw std::runtime_error("绘图已取消。");
      const auto value = coordinates<Dimensions>(points[index]);
      const long double fraction = (index - first + 1) / static_cast<long double>(end - first + 1);
      long double deviation = 0;
      for (int axis = 0; axis < Dimensions; ++axis) {
        if (value[axis] < coordinates<Dimensions>(points[features[1 + axis * 2]])[axis]) features[1 + axis * 2] = index;
        if (value[axis] > coordinates<Dimensions>(points[features[2 + axis * 2]])[axis]) features[2 + axis * 2] = index;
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

template<int Dimensions, typename Points>
QVector<int> representativeIndices(const Points& points,qsizetype budget,
                               const std::atomic_bool& cancel)
{
#if defined(__GNUC__) && (defined(__i386__) || defined(__x86_64__)) && LDBL_MANT_DIG == 64
  const ScopedExtendedPrecision precision;
#endif
  QVector<int> selected;
  if (points.size() <= budget) {
    selected.resize(points.size());
    std::iota(selected.begin(), selected.end(), 0);
    return selected;
  }
  QVector<Run> runs;
  std::array<int,2*Dimensions> extremes{};
  int first = 0;
  qsizetype mandatory = 0;
  for (int index = 0; index < points.size(); ++index) {
    if ((index & 8191) == 0 && cancel.load(std::memory_order_relaxed))
      throw std::runtime_error("绘图已取消。");
    if (index > 0 && points[index].breakBefore) {
      runs.append({first, index - 1});
      mandatory += runs.last().minimum();
      first = index;
    }
    const auto value = coordinates<Dimensions>(points[index]);
    for (int axis = 0; axis < Dimensions; ++axis) {
      if (value[axis] < coordinates<Dimensions>(points[extremes[axis * 2]])[axis]) extremes[axis * 2] = index;
      if (value[axis] > coordinates<Dimensions>(points[extremes[axis * 2 + 1]])[axis]) extremes[axis * 2 + 1] = index;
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
          [](const Run& candidate, int point) { return candidate.last < point; });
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
    appendRun<Dimensions>(selected, points, run, limit, extremes, cancel);
  }
  return selected;
}

} // namespace vtsuite::paired_plot
