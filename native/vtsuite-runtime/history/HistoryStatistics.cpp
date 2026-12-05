#include "HistoryStatistics.h"

#include "tm/history/simple/SimpleHistory.h"

#include <QMap>
#include <QJsonArray>
#include <QStringList>

#include <bit>
#include <cmath>
#include <iomanip>
#include <limits>
#include <locale>
#include <sstream>
#include <stdexcept>

namespace vtsuite::HistoryStatistics {
namespace {

using WideInteger = __int128;
using WideUnsigned = unsigned __int128;
constexpr int meanFractionLimit = 18;

using ::DataQuality;
using VtmHistory::Observation;
using VtmHistory::Value;
using VtmHistory::ValueKind;
using VtmHistory::Variable;
using VtmHistory::Domain;

QString qualityName(DataQuality quality)
{
  switch (quality) {
    case DataQuality::Valid: return QStringLiteral("VALID");
    case DataQuality::Stale: return QStringLiteral("STALE");
    case DataQuality::ParseError: return QStringLiteral("PARSE_ERROR");
    default: return QStringLiteral("INVALID");
  }
}

bool scalarValue(const Value& value)
{
  if (value.kind == ValueKind::Signed || value.kind == ValueKind::Unsigned) return true;
  return value.kind == ValueKind::Real && std::isfinite(value.number());
}

long double numberValue(const Value& value)
{
  switch (value.kind) {
    case ValueKind::Signed:
      return static_cast<long double>(std::bit_cast<qint64>(value.bits));
    case ValueKind::Unsigned:
      return static_cast<long double>(value.bits);
    case ValueKind::Real:
      return static_cast<long double>(std::bit_cast<double>(value.bits));
    default:
      return 0;
  }
}

WideInteger integerValue(const Value& value)
{
  if (value.kind == ValueKind::Signed)
    return static_cast<WideInteger>(std::bit_cast<qint64>(value.bits));
  return static_cast<WideInteger>(value.bits);
}

QString wideUnsignedText(WideUnsigned value)
{
  if (value == 0) return QStringLiteral("0");
  QString digits;
  while (value != 0) {
    const unsigned digit = static_cast<unsigned>(value % 10);
    digits.prepend(QChar(ushort('0' + digit)));
    value /= 10;
  }
  return digits;
}

QString exactIntegerMeanText(WideInteger total, quint64 count, bool* exact)
{
  if (!count) {
    if (exact) *exact = false;
    return {};
  }
  const bool negative = total < 0;
  const WideUnsigned magnitude = negative
    ? static_cast<WideUnsigned>(-(total + 1)) + 1
    : static_cast<WideUnsigned>(total);
  const WideUnsigned divisor = static_cast<WideUnsigned>(count);
  const WideUnsigned quotient = magnitude / divisor;
  WideUnsigned remainder = magnitude % divisor;
  QString result = negative && magnitude != 0 ? QStringLiteral("-") : QString{};
  result += wideUnsignedText(quotient);

  QString fraction;
  int digits = 0;
  while (remainder != 0 && digits < meanFractionLimit) {
    remainder *= 10;
    const unsigned digit = static_cast<unsigned>(remainder / divisor);
    fraction.append(QChar(ushort('0' + digit)));
    remainder %= divisor;
    ++digits;
  }
  if (exact) *exact = remainder == 0;
  while (fraction.endsWith(QLatin1Char('0'))) fraction.chop(1);
  if (!fraction.isEmpty()) result += QLatin1Char('.') + fraction;
  return result;
}

int compareValues(const Value& left, const Value& right)
{
  if (left.kind == ValueKind::Signed && right.kind == ValueKind::Signed) {
    const qint64 a = std::bit_cast<qint64>(left.bits);
    const qint64 b = std::bit_cast<qint64>(right.bits);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (left.kind == ValueKind::Unsigned && right.kind == ValueKind::Unsigned)
    return left.bits < right.bits ? -1 : left.bits > right.bits ? 1 : 0;
  if (left.kind == ValueKind::Signed && right.kind == ValueKind::Unsigned) {
    const qint64 a = std::bit_cast<qint64>(left.bits);
    if (a < 0) return -1;
    const quint64 unsignedA = static_cast<quint64>(a);
    return unsignedA < right.bits ? -1 : unsignedA > right.bits ? 1 : 0;
  }
  if (left.kind == ValueKind::Unsigned && right.kind == ValueKind::Signed)
    return -compareValues(right, left);

  const long double a = numberValue(left);
  const long double b = numberValue(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

QString labelFor(const Value& value, const Variable& variable)
{
  bool ok = false;
  const qint64 code = value.exactText().toLongLong(&ok);
  return ok ? variable.enums.value(code, value.exactText()) : value.exactText();
}

struct Extremum {
  Value value;
  QJsonObject identity;
  bool present = false;
};

struct StateCount {
  QString label;
  quint64 count = 0;
};

struct VariableSummary {
  QString name;
  QString unit;
  bool isState = false;
  quint64 sampleCount = 0;
  quint64 validCount = 0;
  quint64 numericCount = 0;
  quint64 qualityValid = 0;
  quint64 qualityStale = 0;
  quint64 qualityParseError = 0;
  quint64 qualityInvalid = 0;
  long double mean = 0;
  WideInteger integerSum = 0;
  bool integerOnly = true;
  Extremum minimum;
  Extremum maximum;
  QMap<QString, StateCount> states;

  void addQuality(DataQuality quality)
  {
    switch (quality) {
      case DataQuality::Valid: ++qualityValid; break;
      case DataQuality::Stale: ++qualityStale; break;
      case DataQuality::ParseError: ++qualityParseError; break;
      default: ++qualityInvalid; break;
    }
  }

  void addNumeric(const Value& value, const Observation& observation, const Domain& domain,
                  const QJsonObject& source, const QString& variableId)
  {
    const bool isInteger = value.kind == ValueKind::Signed || value.kind == ValueKind::Unsigned;
    const quint64 nextCount = numericCount + 1;
    if (integerOnly && isInteger) {
      integerSum += integerValue(value);
    } else {
      if (integerOnly) {
        if (numericCount)
          mean = static_cast<long double>(integerSum) / static_cast<long double>(numericCount);
        integerOnly = false;
      }
      const long double number = numberValue(value);
      mean = numericCount
        ? mean * (static_cast<long double>(numericCount) / static_cast<long double>(nextCount))
            + number / static_cast<long double>(nextCount)
        : number;
    }
    numericCount = nextCount;

    if (!minimum.present || compareValues(value, minimum.value) < 0) {
      minimum = {value, makeSampleIdentity(observation, domain, source, variableId), true};
    }
    if (!maximum.present || compareValues(value, maximum.value) > 0) {
      maximum = {value, makeSampleIdentity(observation, domain, source, variableId), true};
    }
  }
};

QJsonValue extremumJson(const Extremum& extremum)
{
  if (!extremum.present) return QJsonValue(QJsonValue::Null);
  return QJsonObject{
    {QStringLiteral("value"), extremum.value.exactText()},
    {QStringLiteral("sampleIdentity"), extremum.identity},
  };
}

QString meanText(long double value)
{
  std::ostringstream output;
  output.imbue(std::locale::classic());
  output << std::setprecision(std::numeric_limits<long double>::max_digits10) << value;
  return QString::fromStdString(output.str());
}

QJsonObject variableJson(const QString& variableId, const VariableSummary& summary,
                         const QString& valueMode)
{
  QJsonObject qualityCounts{
    {QStringLiteral("VALID"), QString::number(summary.qualityValid)},
    {QStringLiteral("STALE"), QString::number(summary.qualityStale)},
    {QStringLiteral("PARSE_ERROR"), QString::number(summary.qualityParseError)},
    {QStringLiteral("INVALID"), QString::number(summary.qualityInvalid)},
  };
  QJsonArray stateCounts;
  for (auto it = summary.states.cbegin(); it != summary.states.cend(); ++it) {
    stateCounts.append(QJsonObject{
      {QStringLiteral("value"), it.key()},
      {QStringLiteral("label"), it->label},
      {QStringLiteral("count"), QString::number(it->count)},
    });
  }

  QJsonValue mean(QJsonValue::Null);
  bool meanIsExact = false;
  if (!summary.isState && summary.numericCount)
    mean = summary.integerOnly
      ? QJsonValue(exactIntegerMeanText(summary.integerSum, summary.numericCount, &meanIsExact))
      : QJsonValue(meanText(summary.mean));
  return {
    {QStringLiteral("variableId"), variableId},
    {QStringLiteral("name"), summary.name},
    {QStringLiteral("unit"), summary.unit},
    {QStringLiteral("state"), summary.isState},
    {QStringLiteral("valueMode"), valueMode},
    {QStringLiteral("sampleCount"), QString::number(summary.sampleCount)},
    {QStringLiteral("validCount"), QString::number(summary.validCount)},
    {QStringLiteral("invalidCount"), QString::number(summary.sampleCount - summary.validCount)},
    {QStringLiteral("qualityCounts"), qualityCounts},
    {QStringLiteral("numericCount"), QString::number(summary.numericCount)},
    {QStringLiteral("mean"), mean},
    {QStringLiteral("meanIsExact"), meanIsExact},
    {QStringLiteral("meanFractionLimit"), meanFractionLimit},
    {QStringLiteral("minimum"), extremumJson(summary.minimum)},
    {QStringLiteral("maximum"), extremumJson(summary.maximum)},
    {QStringLiteral("stateCounts"), stateCounts},
  };
}

}

QJsonObject makeSampleIdentity(const Observation& observation, const Domain& domain,
                               const QJsonObject& source, const QString& variableId)
{
  const QString session = source.value(QStringLiteral("session")).toString();
  return {
    {QStringLiteral("recordingId"), session},
    {QStringLiteral("sessionId"), session},
    {QStringLiteral("telemetryId"), variableId},
    {QStringLiteral("source"), domain.source},
    {QStringLiteral("channel"), domain.channel},
    {QStringLiteral("sequence"), QString::number(observation.sequence)},
    {QStringLiteral("logicalFrame"), observation.logical},
    {QStringLiteral("observationOrdinal"), observation.ordinal},
    {QStringLiteral("timeNs"), QString::number(observation.timeNs)},
    {QStringLiteral("segment"), QString::number(domain.segment)},
    {QStringLiteral("clockDomain"), domain.clock},
  };
}

QJsonObject summarize(const QJsonObject& manifest, const QJsonObject& columns,
                      const QString& queryId,
                      qint64 fromNs, qint64 toExclusiveNs,
                      const QStringList& variableIds, const QString& valueMode,
                      const std::atomic_bool& cancellation)
{
  if (valueMode != QStringLiteral("raw") && valueMode != QStringLiteral("decoded"))
    throw std::invalid_argument("历史统计值模式只支持 raw 或 decoded。");
  if (fromNs >= toExclusiveNs)
    throw std::invalid_argument("历史统计时间范围无效。");

  QHash<QString, VariableSummary> summaries;
  for (const auto& id : variableIds) {
    VariableSummary summary;
    const auto metadata = columns.value(id).toObject();
    summary.name = metadata.value(QStringLiteral("name")).toString(id);
    summary.unit = metadata.value(QStringLiteral("unit")).toString();
    summary.isState = metadata.value(QStringLiteral("isState")).toBool();
    summaries.insert(id, summary);
  }

  VtmHistory::SimpleHistory::visit(manifest, variableIds, cancellation,
    [&](const Observation& observation, const Variable& variable, const Domain& domain,
        const QJsonObject& source) {
      if (!summaries.contains(variable.id)) return true;
      auto& summary = summaries[variable.id];
      summary.name = variable.name.isEmpty() ? variable.id : variable.name;
      summary.unit = variable.unit;
      summary.isState = variable.state;
      ++summary.sampleCount;
      summary.addQuality(observation.quality);

      const Value& value = valueMode == QStringLiteral("raw")
        ? observation.raw : observation.engineering;
      if (observation.quality != DataQuality::Valid) return true;
      ++summary.validCount;
      if (!scalarValue(value)) return true;
      if (summary.isState) {
        const QString key = value.exactText();
        auto& state = summary.states[key];
        if (state.label.isEmpty()) state.label = labelFor(value, variable);
        ++state.count;
      } else {
      summary.addNumeric(value, observation, domain, source, variable.id);
      }
      return true;
    }, fromNs, toExclusiveNs - 1);

  QJsonArray variables;
  for (const auto& id : variableIds)
    variables.append(variableJson(id, summaries.value(id), valueMode));
  return {
    {QStringLiteral("status"), QStringLiteral("OK")},
    {QStringLiteral("queryId"), queryId},
    {QStringLiteral("fromNs"), QString::number(fromNs)},
    {QStringLiteral("toNs"), QString::number(toExclusiveNs)},
    {QStringLiteral("valueMode"), valueMode},
    {QStringLiteral("variables"), variables},
  };
}

}
