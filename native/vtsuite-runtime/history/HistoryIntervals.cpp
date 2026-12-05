#include "HistoryIntervals.h"

#include "HistoryStatistics.h"
#include "tm/history/simple/SimpleHistory.h"

#include <QMap>
#include <QVector>

#include <bit>
#include <cmath>
#include <map>
#include <optional>
#include <stdexcept>
#include <tuple>

namespace vtsuite::HistoryIntervals {
namespace {

using ::DataQuality;
using VtmHistory::Domain;
using VtmHistory::Observation;
using VtmHistory::Value;
using VtmHistory::ValueKind;
using VtmHistory::Variable;

struct Condition {
  QString kind;
  QString operation;
  QString expectedText;
  Value expected;
};

struct Gap {
  qint64 fromNs = 0;
  qint64 toNs = 0;
  QString session;
  QString source;
  QString channel;
  QString clock;
  QString timeSegment;
};

struct ActiveInterval {
  Observation first;
  Observation last;
  Domain domain;
  QJsonObject source;
  QString startValue;
  QString lastValue;
  bool leftCensored = false;
};

using WideDuration = __int128;

struct Interval {
  qint64 startNs = 0;
  qint64 endNs = 0;
  QString durationNs;
  QJsonObject startIdentity;
  QJsonObject lastIdentity;
  QJsonValue endIdentity = QJsonValue(QJsonValue::Null);
  QString startValue;
  QString lastValue;
  QString endReason;
  bool leftCensored = false;
  bool rightCensored = false;
};

using SortKey = std::tuple<qint64, QString, qint64, int, int, QString, QString, QString, quint64>;
using ContextKey = std::tuple<QString, QString, QString, QString, QString, quint64>;
using StreamKey = std::tuple<QString, QString, QString, QString, QString>;

[[noreturn]] void fail(const QString& message)
{
  throw std::runtime_error(message.toUtf8().constData());
}

Value parseNumericValue(const QString& text)
{
  const QString value = text.trimmed();
  if (value.isEmpty()) fail(QStringLiteral("数值条件缺少比较值。"));
  if (value.contains(QLatin1Char('.')) || value.contains(QLatin1Char('e'), Qt::CaseInsensitive)) {
    bool ok = false;
    const double parsed = value.toDouble(&ok);
    if (!ok || !std::isfinite(parsed)) fail(QStringLiteral("数值条件不是有限数值。"));
    return Value::real(parsed);
  }
  if (value.startsWith(QLatin1Char('-'))) {
    bool ok = false;
    const qint64 parsed = value.toLongLong(&ok);
    if (!ok) fail(QStringLiteral("有符号整数条件无效。"));
    return Value::signedInteger(parsed);
  }
  bool ok = false;
  const quint64 unsignedValue = value.toULongLong(&ok);
  if (ok) return Value::unsignedInteger(unsignedValue);
  fail(QStringLiteral("无符号整数条件无效。"));
}

int compareIntegerToReal(const Value& integer, double real)
{
  if (integer.kind == ValueKind::Signed) {
    const qint64 value = std::bit_cast<qint64>(integer.bits);
    const double lower = -std::ldexp(1.0, 63), upper = std::ldexp(1.0, 63);
    if (real < lower) return 1;
    if (real >= upper) return -1;
    double whole = 0;
    const double fraction = std::modf(real, &whole);
    const qint64 floorValue = static_cast<qint64>(whole);
    if (value < floorValue) return -1;
    if (value > floorValue) return 1;
    return fraction > 0 ? -1 : fraction < 0 ? 1 : 0;
  }
  if (integer.kind == ValueKind::Unsigned) {
    if (real < 0) return 1;
    const double upper = std::ldexp(1.0, 64);
    if (real >= upper) return -1;
    double whole = 0;
    const double fraction = std::modf(real, &whole);
    const quint64 floorValue = static_cast<quint64>(whole);
    if (integer.bits < floorValue) return -1;
    if (integer.bits > floorValue) return 1;
    return fraction > 0 ? -1 : 0;
  }
  const double value = integer.number();
  return value < real ? -1 : value > real ? 1 : 0;
}

int compareValues(const Value& left, const Value& right)
{
  if (left.kind == ValueKind::Signed && right.kind == ValueKind::Signed) {
    const qint64 a = std::bit_cast<qint64>(left.bits), b = std::bit_cast<qint64>(right.bits);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (left.kind == ValueKind::Unsigned && right.kind == ValueKind::Unsigned)
    return left.bits < right.bits ? -1 : left.bits > right.bits ? 1 : 0;
  if (left.kind == ValueKind::Signed && right.kind == ValueKind::Unsigned) {
    const qint64 a = std::bit_cast<qint64>(left.bits);
    if (a < 0) return -1;
    const quint64 converted = static_cast<quint64>(a);
    return converted < right.bits ? -1 : converted > right.bits ? 1 : 0;
  }
  if (left.kind == ValueKind::Unsigned && right.kind == ValueKind::Signed)
    return -compareValues(right, left);
  if ((left.kind == ValueKind::Signed || left.kind == ValueKind::Unsigned) && right.kind == ValueKind::Real)
    return compareIntegerToReal(left, std::bit_cast<double>(right.bits));
  if (left.kind == ValueKind::Real && (right.kind == ValueKind::Signed || right.kind == ValueKind::Unsigned))
    return -compareIntegerToReal(right, std::bit_cast<double>(left.bits));
  const double a = std::bit_cast<double>(left.bits), b = std::bit_cast<double>(right.bits);
  return a < b ? -1 : a > b ? 1 : 0;
}

QString valueLabel(const Value& value, const Variable& variable)
{
  const QString exact = value.exactText();
  bool ok = false;
  const qint64 code = exact.toLongLong(&ok);
  return ok ? variable.enums.value(code, exact) : exact;
}

bool conditionMatches(const Value& value, const Variable& variable, const Condition& condition)
{
  if (condition.kind == QStringLiteral("state")) {
    return value.exactText() == condition.expectedText
      || valueLabel(value, variable) == condition.expectedText;
  }
  const int compared = compareValues(value, condition.expected);
  if (condition.operation == QStringLiteral("lt")) return compared < 0;
  if (condition.operation == QStringLiteral("lte")) return compared <= 0;
  if (condition.operation == QStringLiteral("eq")) return compared == 0;
  if (condition.operation == QStringLiteral("gte")) return compared >= 0;
  if (condition.operation == QStringLiteral("gt")) return compared > 0;
  return false;
}

Condition parseCondition(const QJsonObject& input, bool stateVariable)
{
  Condition condition;
  condition.kind = input.value(QStringLiteral("kind")).toString();
  condition.operation = input.value(QStringLiteral("operator")).toString();
  condition.expectedText = input.value(QStringLiteral("value")).toString();
  if (condition.kind == QStringLiteral("state")) {
    if (!stateVariable) fail(QStringLiteral("状态相等条件只能用于状态或枚举变量。"));
    if (condition.operation != QStringLiteral("eq"))
      fail(QStringLiteral("状态条件目前只支持 eq。"));
    if (condition.expectedText.isEmpty()) fail(QStringLiteral("状态条件缺少状态码或标签。"));
    return condition;
  }
  if (condition.kind != QStringLiteral("numeric") || stateVariable)
    fail(QStringLiteral("数值比较条件只能用于数值变量，状态变量请使用 state 条件。"));
  if (condition.operation != QStringLiteral("lt") && condition.operation != QStringLiteral("lte")
      && condition.operation != QStringLiteral("eq") && condition.operation != QStringLiteral("gte")
      && condition.operation != QStringLiteral("gt"))
    fail(QStringLiteral("数值区间条件运算符无效。"));
  condition.expected = parseNumericValue(condition.expectedText);
  return condition;
}

qint64 jsonInteger(const QJsonValue& value, bool* ok)
{
  if (value.isString()) return value.toString().toLongLong(ok);
  if (value.isDouble()) {
    const double numeric = value.toDouble();
    if (std::isfinite(numeric) && std::trunc(numeric) == numeric
        && numeric >= static_cast<double>(std::numeric_limits<qint64>::min())
        && numeric < static_cast<double>(std::numeric_limits<qint64>::max())) {
      if (ok) *ok = true;
      return static_cast<qint64>(numeric);
    }
  }
  if (ok) *ok = false;
  return 0;
}

QVector<Gap> manifestGaps(const QJsonObject& manifest)
{
  QVector<Gap> gaps;
  auto recorded = manifest.value(QStringLiteral("plot_gaps")).toArray();
  if (recorded.isEmpty()) recorded = manifest.value(QStringLiteral("gaps")).toArray();
  for (const auto& value : recorded) {
    const auto object = value.toObject();
    bool fromOk = false, toOk = false;
    Gap gap;
    gap.fromNs = jsonInteger(object.value(QStringLiteral("from_ns")), &fromOk);
    gap.toNs = jsonInteger(object.value(QStringLiteral("to_ns")), &toOk);
    if (!fromOk || !toOk || gap.fromNs >= gap.toNs) continue;
    gap.session = object.value(QStringLiteral("session")).toString(
      object.value(QStringLiteral("recording_session_id")).toString());
    gap.source = object.value(QStringLiteral("source")).toString();
    gap.channel = object.value(QStringLiteral("channel")).toString();
    gap.clock = object.value(QStringLiteral("clock_domain")).toString();
    gap.timeSegment = object.value(QStringLiteral("time_segment")).toString();
    gaps.append(gap);
  }
  return gaps;
}

bool matchesGap(const QVector<Gap>& gaps, qint64 previousTime,
                const Observation& next, const Domain& domain,
                const QJsonObject& source)
{
  const QString session = source.value(QStringLiteral("session")).toString();
  for (const auto& gap : gaps) {
    if (!gap.session.isEmpty() && gap.session != session) continue;
    if (!gap.source.isEmpty() && gap.source != domain.source) continue;
    if (!gap.channel.isEmpty() && gap.channel != domain.channel) continue;
    if (!gap.clock.isEmpty() && gap.clock != domain.clock) continue;
    if (!gap.timeSegment.isEmpty()
        && gap.timeSegment != session + QLatin1Char(':') + QString::number(domain.segment)) continue;
    if (previousTime < gap.toNs && next.timeNs > gap.fromNs) return true;
  }
  return false;
}

QJsonObject identityFor(const Observation& sample, const Domain& domain,
                        const QJsonObject& source, const QString& variableId)
{
  return HistoryStatistics::makeSampleIdentity(sample, domain, source, variableId);
}

SortKey sortKey(const QJsonObject& identity)
{
  return {identity.value(QStringLiteral("timeNs")).toString().toLongLong(),
    identity.value(QStringLiteral("sessionId")).toString(),
    identity.value(QStringLiteral("sequence")).toString().toLongLong(),
    identity.value(QStringLiteral("logicalFrame")).toInt(),
    identity.value(QStringLiteral("observationOrdinal")).toInt(),
    identity.value(QStringLiteral("source")).toString(),
    identity.value(QStringLiteral("channel")).toString(),
    identity.value(QStringLiteral("clockDomain")).toString(),
    identity.value(QStringLiteral("segment")).toString().toULongLong()};
}

QJsonObject intervalJson(const Interval& interval)
{
  return {
    {QStringLiteral("startNs"), QString::number(interval.startNs)},
    {QStringLiteral("endNs"), QString::number(interval.endNs)},
    {QStringLiteral("durationNs"), interval.durationNs},
    {QStringLiteral("startValue"), interval.startValue},
    {QStringLiteral("lastValue"), interval.lastValue},
    {QStringLiteral("startSampleIdentity"), interval.startIdentity},
    {QStringLiteral("lastSampleIdentity"), interval.lastIdentity},
    {QStringLiteral("endSampleIdentity"), interval.endIdentity},
    {QStringLiteral("endReason"), interval.endReason},
    {QStringLiteral("leftCensored"), interval.leftCensored},
    {QStringLiteral("rightCensored"), interval.rightCensored},
  };
}

QString durationText(WideDuration duration)
{
  if (duration <= 0) return QStringLiteral("0");
  unsigned __int128 value = static_cast<unsigned __int128>(duration);
  QString digits;
  while (value) {
    const unsigned digit = static_cast<unsigned>(value % 10);
    digits.prepend(QChar(ushort('0' + digit)));
    value /= 10;
  }
  return digits;
}

}

QJsonObject find(const QJsonObject& manifest, const QJsonObject& columns,
                 const QString& queryId, const QString& variableId,
                 qint64 fromNs, qint64 toExclusiveNs, const QString& valueMode,
                 const QJsonObject& conditionObject, qint64 minDurationNs,
                 int limit, const QJsonObject& afterCursor,
                 const std::atomic_bool& cancellation)
{
  if (valueMode != QStringLiteral("raw") && valueMode != QStringLiteral("decoded"))
    fail(QStringLiteral("历史区间值模式只支持 raw 或 decoded。"));
  if (fromNs >= toExclusiveNs || minDurationNs < 0)
    fail(QStringLiteral("历史区间时间范围或最短持续时间无效。"));
  if (limit < 1 || limit > 200) fail(QStringLiteral("历史区间 limit 必须在 1 到 200 之间。"));
  if (!manifest.value(QStringLiteral("ids")).toArray().contains(variableId))
    fail(QStringLiteral("区间变量不属于当前冻结历史查询。"));
  const auto variableMetadata = columns.value(variableId).toObject();
  const int rawType = variableMetadata.value(QStringLiteral("type")).toInt(-1);
  const bool stateVariable = variableMetadata.value(QStringLiteral("isState")).toBool()
    || rawType == int(TelemetryDataType::Boolean) || rawType == int(TelemetryDataType::Enum)
    || rawType == int(TelemetryDataType::BitField);
  const Condition condition = parseCondition(conditionObject, stateVariable);
  const QVector<Gap> gaps = manifestGaps(manifest);

  std::optional<SortKey> after;
  if (!afterCursor.isEmpty()) {
    if (afterCursor.value(QStringLiteral("telemetryId")).toString() != variableId)
      fail(QStringLiteral("历史区间分页游标变量无效。"));
    bool timeOk = false, sequenceOk = false, segmentOk = false;
    bool logicalOk = false, ordinalOk = false;
    const qint64 cursorTime = afterCursor.value(QStringLiteral("timeNs")).toString().toLongLong(&timeOk);
    afterCursor.value(QStringLiteral("sequence")).toString().toLongLong(&sequenceOk);
    afterCursor.value(QStringLiteral("segment")).toString().toULongLong(&segmentOk);
    afterCursor.value(QStringLiteral("logicalFrame")).toVariant().toInt(&logicalOk);
    afterCursor.value(QStringLiteral("observationOrdinal")).toVariant().toInt(&ordinalOk);
    const QString session = afterCursor.value(QStringLiteral("sessionId")).toString();
    const QString recordingId = afterCursor.value(QStringLiteral("recordingId")).toString();
    if (!timeOk || !sequenceOk || !segmentOk || !logicalOk || !ordinalOk
        || session.isEmpty() || session != recordingId || cursorTime < fromNs || cursorTime >= toExclusiveNs
        || afterCursor.value(QStringLiteral("source")).toString().isEmpty()
        || afterCursor.value(QStringLiteral("channel")).toString().isEmpty()
        || afterCursor.value(QStringLiteral("clockDomain")).toString().isEmpty())
      fail(QStringLiteral("历史区间分页游标样本身份无效。"));
    bool belongsToQuery = false;
    for (const auto& sourceValue : manifest.value(QStringLiteral("sources")).toArray()) {
      if (sourceValue.toObject().value(QStringLiteral("session")).toString() == session) {
        belongsToQuery = true;
        break;
      }
    }
    if (!belongsToQuery) fail(QStringLiteral("历史区间分页游标录制不属于此查询。"));
    after = sortKey(afterCursor);
  }

  using CandidateMap = std::map<SortKey, Interval>;
  CandidateMap selected;
  const int candidateCapacity = limit + 1;
  const auto offer = [&](Interval interval) {
    const SortKey key = sortKey(interval.startIdentity);
    if (after && key <= *after) return;
    selected.insert_or_assign(key, std::move(interval));
    if (static_cast<int>(selected.size()) > candidateCapacity) selected.erase(std::prev(selected.end()));
  };

  std::map<ContextKey, ActiveInterval> active;
  std::map<ContextKey, qint64> lastValidTime;
  std::map<StreamKey, quint64> lastSegment;
  const auto close = [&](const ContextKey& key, qint64 endNs, const QString& reason,
                         const QJsonObject& endIdentity, bool rightCensored) {
    const auto it = active.find(key);
    if (it == active.end()) return;
    const auto& value = it->second;
    Interval interval;
    interval.startNs = value.first.timeNs;
    interval.endNs = qMax(interval.startNs, endNs);
    const WideDuration duration = static_cast<WideDuration>(interval.endNs)
      - static_cast<WideDuration>(interval.startNs);
    interval.durationNs = durationText(duration);
    interval.startIdentity = identityFor(value.first, value.domain, value.source, variableId);
    interval.lastIdentity = identityFor(value.last, value.domain, value.source, variableId);
    interval.endIdentity = endIdentity.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(endIdentity);
    interval.startValue = value.startValue;
    interval.lastValue = value.lastValue;
    interval.endReason = reason;
    interval.leftCensored = value.leftCensored;
    interval.rightCensored = rightCensored;
    if (duration >= static_cast<WideDuration>(minDurationNs)) offer(std::move(interval));
    active.erase(it);
  };

  VtmHistory::SimpleHistory::visit(manifest, {variableId}, cancellation,
    [&](const Observation& observation, const Variable& variable, const Domain& domain,
        const QJsonObject& source) {
      if (cancellation.load(std::memory_order_relaxed)) return false;
      const QString session = source.value(QStringLiteral("session")).toString();
      const QString record = source.value(QStringLiteral("record_file")).toString();
      const ContextKey context{record, session, domain.source, domain.channel, domain.clock, domain.segment};
      const StreamKey stream{record, session, domain.source, domain.channel, domain.clock};
      auto& latest = lastSegment[stream];
      latest = std::max(latest, domain.segment);
      auto activeIt = active.find(context);
      const auto previous = lastValidTime.find(context);
      if (previous != lastValidTime.end() && matchesGap(gaps, previous->second, observation, domain, source)) {
        close(context, previous->second, QStringLiteral("gap"), {}, true);
        lastValidTime.erase(previous);
        activeIt = active.end();
      }

      const Value& sample = valueMode == QStringLiteral("raw") ? observation.raw : observation.engineering;
      const bool valid = observation.quality == DataQuality::Valid
        && (sample.kind == ValueKind::Signed || sample.kind == ValueKind::Unsigned
            || (sample.kind == ValueKind::Real && std::isfinite(sample.number())));
      const bool matched = valid && conditionMatches(sample, variable, condition);
      if (!matched) {
        if (activeIt != active.end()) {
          const auto boundary = identityFor(observation, domain, source, variableId);
          const QString reason = valid ? QStringLiteral("condition") : QStringLiteral("invalid");
          close(context, observation.timeNs, reason, boundary, !valid);
        }
        if (valid) lastValidTime[context] = observation.timeNs;
        else lastValidTime.erase(context);
        return true;
      }

      const QString display = valueMode == QStringLiteral("decoded")
        ? valueLabel(sample, variable) : sample.exactText();
      if (activeIt == active.end()) {
        const bool leftCensored = lastValidTime.find(context) == lastValidTime.end();
        active.emplace(context, ActiveInterval{observation, observation, domain, source,
          display, display, leftCensored});
      } else {
        activeIt->second.last = observation;
        activeIt->second.lastValue = display;
      }
      lastValidTime[context] = observation.timeNs;
      return true;
    }, fromNs, toExclusiveNs - 1);
  if (cancellation.load(std::memory_order_relaxed))
    fail(QStringLiteral("历史区间查询已取消。"));

  for (auto it = active.begin(); it != active.end();) {
    const auto key = it->first;
    const auto lastNs = it->second.last.timeNs;
    const auto& domain = it->second.domain;
    const StreamKey stream{std::get<0>(key), std::get<1>(key), domain.source, domain.channel, domain.clock};
    const bool endedBySegment = domain.segment < lastSegment.at(stream);
    ++it;
    close(key, lastNs, endedBySegment ? QStringLiteral("segment") : QStringLiteral("query_end"),
      {}, true);
  }

  const bool hasMore = static_cast<int>(selected.size()) > limit;
  QJsonArray intervals;
  QJsonValue nextCursor(QJsonValue::Null);
  auto it = selected.cbegin();
  for (int index = 0; index < limit && it != selected.cend(); ++index, ++it) {
    const QJsonObject value = intervalJson(it->second);
    intervals.append(value);
    nextCursor = value.value(QStringLiteral("startSampleIdentity"));
  }
  if (!hasMore) nextCursor = QJsonValue(QJsonValue::Null);

  return {
    {QStringLiteral("status"), QStringLiteral("OK")},
    {QStringLiteral("queryId"), queryId},
    {QStringLiteral("variableId"), variableId},
    {QStringLiteral("valueMode"), valueMode},
    {QStringLiteral("condition"), conditionObject},
    {QStringLiteral("fromNs"), QString::number(fromNs)},
    {QStringLiteral("toNs"), QString::number(toExclusiveNs)},
    {QStringLiteral("minDurationNs"), QString::number(minDurationNs)},
    {QStringLiteral("intervals"), intervals},
    {QStringLiteral("hasMore"), hasMore},
    {QStringLiteral("nextCursor"), nextCursor},
  };
}

}
