#pragma once

#include "VerdictEngine.h"
#include "core/TelemetryStore.h"

#include <chrono>
#include <functional>
#include <optional>
#include <QJsonArray>
#include <QSet>
#include <exception>
#include <limits>
#include <utility>

namespace vtsuite {

// Owned by one runner phase, accessed only on the TM thread. Reduce the
// ordered stream in place: neither the telemetry store nor a backlog of
// frames crosses threads. Each read consumes at most one interruption.
class TestingWindow final {
public:
  using PacketId = VerdictEngine::TestingPacketId;
  using Clock = std::chrono::steady_clock;
  // Kept separate from UTC sample age. Deterministic replays can advance
  // the clock without sleeping, including several batches within one ms.
  explicit TestingWindow(std::function<Clock::time_point()> clock = Clock::now)
      : clock_(std::move(clock)) {}

  static QJsonObject evaluate(const TelemetryStore& store, const QJsonArray& criteria,
                              QJsonObject context, bool any, const PacketId& packetId, qint64 nowNs) {
    context["now_ns"] = QString::number(nowNs);
    QJsonArray results;
    bool decisive = false, unknown = false;
    for (const auto& criterion : criteria) {
      const auto result = VerdictEngine::evaluateTestingCriterion(store, criterion.toObject(), context, packetId);
      const auto state = result.value("state");
      decisive |= any ? state == "TRUE" : state == "FALSE";
      unknown |= state != "TRUE" && state != "FALSE";
      results.append(result);
    }
    const auto state = decisive ? (any ? "TRUE" : "FALSE")
                                : unknown ? "INDETERMINATE" : (any ? "FALSE" : "TRUE");
    return {{"status", "OK"}, {"results", results}, {"state", state}};
  }

  bool subscribed() const { return subscribed_; }
  bool intact(quint64 generation, quint64 receiverEpoch, quint64 sequence) const {
    return !gap_ && generation_ == generation && receiverEpoch_ == receiverEpoch && sequence_ == sequence;
  }

  void bind(const TelemetryStore& store, quint64 generation, quint64 receiverEpoch, quint64 sequence,
            const QJsonArray& criteria, const QJsonObject& context, bool any, PacketId packetId) {
    generation_ = generation;
    receiverEpoch_ = receiverEpoch;
    sequence_ = sequence;
    criteria_ = criteria;
    context_ = context;
    primed_ = context.value("awaiting_baseline").toBool();
    any_ = any;
    packetId_ = std::move(packetId);
    for (const auto& criterion : criteria_) {
      const auto parsed = VerdictEngine::validateTestingCriterion(store, criterion.toObject(), packetId_);
      for (const auto& ref : parsed.value("references").toArray())
        indices_.insert(store.indexForReference(ref.toString()));
    }
    subscribed_ = true;
  }

  // An expired value may be replaced before the next runner tick. Evaluate
  // the old store at that boundary so a refresh cannot conceal a stale gap.
  void beforeBatch(const TelemetryStore& store, quint64 generation, quint64 receiverEpoch,
                   quint64 sequence, qint64 nowNs) {
    if (!intact(generation, receiverEpoch, sequence)) { gap_ = true; return; }
    if (matched_.has_value() && nowNs / NsPerMs >= nextExpiryMs_) observeBatch(store, nowNs);
  }
  void afterBatch(const TelemetryStore& store, const QSet<int>& changed, quint64 sequence, qint64 nowNs) {
    if (gap_ || !sequence || sequence != sequence_ + 1) { gap_ = true; return; }
    sequence_ = sequence;
    if (!indices_.intersects(changed)) return;
    if (context_.value("awaiting_baseline").toBool()) {
      // Latch the first valid sample on the TM thread. Two rapid samples
      // between scheduler ticks must not turn the second into the baseline.
      try {
        const auto fresh = VerdictEngine::captureTestingBaseline(store, criteria_, 0, packetId_);
        auto baseline = context_.value("baseline").toObject();
        const auto rows = fresh.value("baseline").toObject();
        for (auto it = rows.begin(); it != rows.end(); ++it)
          if (!baseline.contains(it.key())) baseline.insert(it.key(), it.value());
        context_["baseline"] = baseline;
        bool missing = false;
        for (const auto& item : fresh.value("diagnostics").toArray())
          missing |= !baseline.contains(item.toObject().value("telemetry_id").toString());
        context_["awaiting_baseline"] = missing;
      } catch (const std::exception&) { gap_ = true; return; }
    }
    if (!primed_) observeBatch(store, nowNs);
  }
  QJsonObject read(const TelemetryStore& store, qint64 nowNs) {
    // A start delay must not count as part of the stability interval.
    primed_ = false;
    auto result = observe(store, nowNs);
    if (matched_.has_value()) {
      result["continuousNs"] = QString::number(std::chrono::duration_cast<std::chrono::nanoseconds>(clock_() - *matched_).count());
      result["continuousStartNs"] = QString::number(matchedUtcNs_);
    }
    if (!interruption_.isEmpty()) result["interruption"] = std::exchange(interruption_, QJsonObject{});
    return result;
  }

private:
  static constexpr qint64 NsPerMs = 1000000;
  // A bad condition must fail its own run without unwinding the UDP callback.
  void observeBatch(const TelemetryStore& store, qint64 nowNs) {
    try { observe(store, nowNs); }
    catch (const std::exception&) { gap_ = true; }
  }
  QJsonObject observe(const TelemetryStore& store, qint64 nowNs) {
    auto result = evaluate(store, criteria_, context_, any_, packetId_, nowNs);
    if (result.value("state") != "TRUE") {
      if (matched_.has_value()) {
        interruption_ = result;
        interruption_["timeNs"] = QString::number(nowNs);
        matched_.reset();
      }
      return result;
    }
    if (!matched_.has_value()) {
      matched_ = clock_();
      matchedUtcNs_ = nowNs;
    }
    nextExpiryMs_ = std::numeric_limits<qint64>::max();
    for (const auto& value : result.value("results").toArray()) {
      if (value.toObject().value("state") != "TRUE") continue;
      for (const auto& diagnostic : value.toObject().value("diagnostics").toArray()) {
        const auto row = diagnostic.toObject();
        if (row.value("reason") != "READY") continue;
        const auto age = row.value("max_age_ms").toInteger();
        const auto received = row.value("receive_time_ns").toString().toLongLong() / NsPerMs;
        if (age > 0 && received > 0 && age < std::numeric_limits<qint64>::max() - received)
          nextExpiryMs_ = qMin(nextExpiryMs_, received + age + 1);
      }
    }
    return result;
  }

  bool subscribed_ = false, any_ = false, gap_ = false, primed_ = false;
  quint64 generation_ = 0, receiverEpoch_ = 0, sequence_ = 0;
  QJsonArray criteria_;
  QJsonObject context_, interruption_;
  QSet<int> indices_;
  PacketId packetId_;
  std::function<Clock::time_point()> clock_;
  std::optional<Clock::time_point> matched_;
  qint64 matchedUtcNs_ = 0;
  qint64 nextExpiryMs_ = 0;
};

}
