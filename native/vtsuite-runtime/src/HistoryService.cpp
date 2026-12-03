#include "HistoryService.h"
#include "RequestGuard.h"
#include "history/HistoryQuery.h"
#include "history/oracle/OracleConnection.h"
#include "history/oracle/OracleHistory.h"
#include "history/oracle/TdmHistory.h"
#include <QCryptographicHash>
#include <QDateTime>
#include <QFile>
#include <QMutexLocker>
#include <QRegularExpression>
#include <QTemporaryDir>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <limits>
#include <map>
#include <stdexcept>
#include <tuple>

namespace vtsuite {
namespace {
using namespace VtmOracle;
using namespace VtmOracle::History;

class HistoryError final : public std::runtime_error {
public:
  explicit HistoryError(const QString& message)
      : std::runtime_error(message.toUtf8().constData()) {}
};

[[noreturn]] void fail(const QString& message) { throw HistoryError(message); }

void checkpoint(const std::shared_ptr<std::atomic_bool>& cancellation) {
  RequestGuard::checkpoint();
  if (cancellation && cancellation->load(std::memory_order_relaxed))
    fail(QStringLiteral("查询已取消。"));
}

QString stringField(const QJsonObject& value, const char* key, bool required = true) {
  const auto field = value.value(QLatin1String(key));
  if (!field.isString() || (required && field.toString().trimmed().isEmpty()))
    fail(QStringLiteral("历史查询参数 %1 无效。").arg(QLatin1String(key)));
  return field.toString().trimmed();
}

qint64 integerField(const QJsonObject& value, const char* key) {
  const auto field = value.value(QLatin1String(key));
  bool ok = false;
  qint64 result = 0;
  if (field.isString()) result = field.toString().toLongLong(&ok);
  else if (field.isDouble()) {
    const double numeric = field.toDouble();
    if (std::isfinite(numeric) && std::trunc(numeric) == numeric
        && numeric >= double(std::numeric_limits<qint64>::min())
        && numeric <= double(std::numeric_limits<qint64>::max())) {
      result = qint64(numeric);
      ok = true;
    }
  }
  if (!ok) fail(QStringLiteral("历史查询参数 %1 必须是十进制整数。").arg(QLatin1String(key)));
  return result;
}

QStringList stringArray(const QJsonValue& value, const QString& name, int maximum, bool allowEmpty = false) {
  if (!value.isArray()) fail(QStringLiteral("%1 必须是数组。").arg(name));
  QStringList items;
  for (const auto& entry : value.toArray()) {
    if (!entry.isString() || entry.toString().trimmed().isEmpty())
      fail(QStringLiteral("%1 含有空项或无效项。").arg(name));
    const auto item = entry.toString().trimmed();
    if (!items.contains(item)) items.append(item);
  }
  if ((!allowEmpty && items.isEmpty()) || items.size() > maximum)
    fail(QStringLiteral("%1 数量无效，最多为 %2 项。").arg(name).arg(maximum));
  return items;
}

struct ConnectionInput {
  QString dsn, user, password, identity;
  QTimeZone archiveZone;
};

ConnectionInput connectionInput(const QJsonValue& value, bool probing = false) {
  if (!value.isObject()) fail(QStringLiteral("请提供 Oracle DSN 和只读账号设置。"));
  const auto object = value.toObject();
  ConnectionInput input;
  input.dsn = stringField(object, "dsn", !probing);
  input.user = stringField(object, "user", !probing);
  if (!object.value("password").isString())
    fail(QStringLiteral("Oracle 密码参数无效。"));
  input.password = object.value("password").toString();
  if ((!probing || !input.dsn.isEmpty()) && !OracleConnection::isDataSourceName(input.dsn))
    fail(QStringLiteral("Oracle DSN 需为 64 位 ODBC 中登记的数据源名称。"));
  const QString timeZoneId = object.value("timeZone").toString().trimmed();
  input.archiveZone = timeZoneId.isEmpty() ? QTimeZone::systemTimeZone()
                                           : QTimeZone(timeZoneId.toUtf8());
  if (!input.archiveZone.isValid()) fail(QStringLiteral("TDM 归档时区无效。"));
  const auto identityMaterial = input.dsn.toUtf8() + QByteArray(1, '\0')
    + input.user.toUtf8() + QByteArray(1, '\0') + input.archiveZone.id();
  input.identity = QString::fromLatin1(
      QCryptographicHash::hash(identityMaterial, QCryptographicHash::Sha256).toHex());
  return input;
}

QString sourceType(const QString& value) {
  if (value == "tdm" || value == "native" || value == "current") return value;
  fail(QStringLiteral("历史来源类型只支持 native、tdm 或 current。"));
}

QJsonArray sourceList(const QString& type) {
  return type == "tdm" ? TdmHistory::tasks() : VtmOracle::History::sessions();
}

QJsonObject cataloguePage(const char* label, const QJsonArray& catalogue, const QJsonObject& parameters) {
  const qint64 requestedOffset = parameters.contains("afterCursor")
    ? integerField(parameters, "afterCursor") : parameters.value("offset").toInt();
  const auto offset = std::clamp<qint64>(requestedOffset, 0, catalogue.size());
  const int limit = qBound(1, parameters.value("limit").toInt(500), 1000);
  qsizetype bytes = 1024;
  auto end = offset;
  QJsonArray items;
  for (; end < catalogue.size() && items.size() < limit; ++end) {
    const QJsonValue item = catalogue.at(end);
    const auto size = QJsonDocument(item.toObject()).toJson(QJsonDocument::Compact).size() + 1;
    if (bytes + size > 700 * 1024) {
      if (items.isEmpty()) fail(QStringLiteral("单项归档目录数据超过传输上限。"));
      break;
    }
    items.append(item);
    bytes += size;
  }
  const auto next = end < catalogue.size() ? QJsonValue(int(end)) : QJsonValue(QJsonValue::Null);
  return {{"status", "OK"}, {QLatin1String(label), items}, {"total", int(catalogue.size())},
    {"nextOffset", next}, {"nextCursor", next.isNull() ? next : QJsonValue(QString::number(end))}};
}

QJsonObject normalizeVariable(QJsonObject variable, const QString& type, const QString& sourceId) {
  variable["sourceType"] = type;
  variable["sourceId"] = sourceId;
  const auto telemetryId = variable.value("id").toString();
  variable["telemetryId"] = telemetryId;
  if (type != "tdm") variable["id"] = archiveVariableId(sourceId, telemetryId);
  if (!variable.contains("typeId") && variable.contains("type"))
    variable["typeId"] = variable.value("type");
  if (!variable.contains("bitWidth") && variable.contains("bit_width"))
    variable["bitWidth"] = variable.value("bit_width");
  if (!variable.contains("isState") && variable.contains("state"))
    variable["isState"] = variable.value("state");
  if (!variable.contains("isState") && variable.contains("has_enum"))
    variable["isState"] = variable.value("has_enum");
  if (!variable.contains("enums") && variable.contains("enum"))
    variable["enums"] = variable.value("enum");
  return variable;
}

QString qualityText(int value) {
  switch (DataQuality(value)) {
    case DataQuality::Valid: return QStringLiteral("VALID");
    case DataQuality::Stale: return QStringLiteral("STALE");
    case DataQuality::ParseError: return QStringLiteral("PARSE_ERROR");
    default: return QStringLiteral("INVALID");
  }
}

struct PlotCandidate {
  qint64 timeNs = 0;
  QString session, source, channel, telemetryId, numericValue;
  QJsonObject point;
  bool valid = false;
};

auto plotOrder(const PlotCandidate& point) {
  return std::tuple{point.timeNs, point.session, point.source, point.channel,
    point.telemetryId, point.point.value("sequence").toString(),
    point.point.value("logical_frame").toInt()};
}

struct PlotBucket {
  bool occupied = false;
  int pixel = -1;
  PlotCandidate first, last, low, high;
  QVector<PlotCandidate> markers;
};

bool numericLess(const PlotCandidate& left, const PlotCandidate& right) {
  bool leftOk = false, rightOk = false;
  const auto leftUnsigned = left.numericValue.toULongLong(&leftOk);
  const auto rightUnsigned = right.numericValue.toULongLong(&rightOk);
  if (leftOk && rightOk) return leftUnsigned < rightUnsigned;
  const auto leftInteger = left.numericValue.toLongLong(&leftOk);
  const auto rightInteger = right.numericValue.toLongLong(&rightOk);
  if (leftOk && rightOk) return leftInteger < rightInteger;
  const auto leftValue = left.numericValue.toDouble(&leftOk);
  const auto rightValue = right.numericValue.toDouble(&rightOk);
  if (leftOk && rightOk) return leftValue < rightValue;
  return left.numericValue < right.numericValue;
}

QJsonObject rowPage(QJsonObject manifest, qint64 offset, int limit,
                    const std::shared_ptr<std::atomic_bool>& cancellation) {
  QJsonArray rows;
  QJsonArray columns;
  const auto ids = manifest.value("ids").toArray();
  const auto definitions = manifest.value("definitions").toObject();
  for (const auto& value : ids) {
    const auto id = value.toString();
    const auto definition = definitions.value(id).toObject();
    columns.append(QJsonObject{{"id", id}, {"name", definition.value("name")},
      {"telemetryId", definition.value("telemetryId")}, {"sourceId", definition.value("sourceId")},
      {"unit", definition.value("unit")}, {"dataType", definition.value("data_type")}});
  }
  constexpr int maxPageJsonBytes = 700 * 1024;
  int pageBytes = QJsonDocument(columns).toJson(QJsonDocument::Compact).size() + 1024;
  bool byteLimited = false;
  const QString sampling = manifest.value("sampling").toString(QStringLiteral("raw"));
  const int fetchLimit = limit + 1;
  VtmOracle::History::rows(manifest, false, *cancellation,
      [&](const QJsonObject& oracleRow) {
        checkpoint(cancellation);
        const QJsonObject context = oracleRow.value("frame_context").toObject();
        QJsonObject values = oracleRow.value("cells").toObject();
        for (auto it = values.begin(); it != values.end(); ++it) {
          auto cell = it.value().toObject();
          cell["raw"] = cell.value("raw_value");
          cell["engineering"] = cell.value("engineering_value");
          cell["display"] = cell.value("display_value");
          cell["quality_text"] = qualityText(cell.value("quality").toInt());
          it.value() = cell;
        }
        QJsonObject row{
          {"rowId", oracleRow.value("row_id")},
          {"timeNs", oracleRow.value("time_ns")},
          {"source", context.value("source")},
          {"channel", context.value("channel")},
          {"session", context.value("session")},
          {"sequence", context.value("sequence")},
          {"frame", context.value("logical_frame")},
          {"frameId", context.value("logical_frame_id")},
          {"clockDomain", oracleRow.value("clock_domain")},
          {"timeSegment", oracleRow.value("time_segment")},
          {"values", values}
        };
        const int rowBytes = QJsonDocument(row).toJson(QJsonDocument::Compact).size();
        if (pageBytes + rowBytes > maxPageJsonBytes) {
          if (rows.isEmpty())
            fail(QStringLiteral("单行历史结果超过分页字节上限，请减少所选变量数量。"));
          byteLimited = true;
          return false;
        }
        pageBytes += rowBytes;
        rows.append(row);
        return rows.size() < fetchLimit;
      }, offset, fetchLimit);

  const bool hasMore = byteLimited || rows.size() > limit;
  if (rows.size() > limit) rows.removeLast();

  const qint64 nextOffset = offset + rows.size();
  const bool exactTotal = sampling == "raw" && !manifest.value("view_limited").toBool();
  const qint64 total = manifest.value("rows").toString().toLongLong();
  return {{"status", "OK"}, {"columns", columns}, {"rows", rows},
    {"offset", QString::number(offset)}, {"nextOffset", QString::number(nextOffset)},
    {"nextCursor", QString::number(nextOffset)}, {"hasMore", hasMore},
    {"totalRows", exactTotal ? QJsonValue(QString::number(total)) : QJsonValue(QJsonValue::Null)},
    {"sampling", sampling},
    {"totalSamples", manifest.value("samples")},
    {"partial", manifest.value("live_partial").toBool()},
    {"warnings", manifest.value("warnings")}};
}

} // namespace

QJsonObject HistoryService::plot(const QueryHandle& handle, const QJsonObject& parameters,
                                 const QString& queryId,
                                 const std::shared_ptr<std::atomic_bool>& cancellation) {
  const auto requestedIds = parameters.value("variableIds").isUndefined()
    ? handle.variableIds
    : stringArray(parameters.value("variableIds"), QStringLiteral("绘图变量"), 100);
  for (const auto& id : requestedIds)
    if (!handle.variableIds.contains(id)) fail(QStringLiteral("绘图变量不属于当前历史查询。"));
  const auto type = parameters.value("plotType").toString(QStringLiteral("time"));
  if (type != "time" && type != "step" && type != "xy" && type != "xyz")
    fail(QStringLiteral("历史绘图类型无效。"));
  const int width = qBound(1, parameters.value("pixelWidth").toInt(1200), 4000);
  constexpr int maxPlotPoints = 3000;
  const int maxBucketsPerVariable = qMax(1, qMin(width,
      maxPlotPoints / qMax(1, requestedIds.size() * 8)));
  const qint64 fromNs = parameters.contains("fromNs")
    ? qMax(handle.fromNs, integerField(parameters, "fromNs")) : handle.fromNs;
  const qint64 toNs = parameters.contains("toNs")
    ? qMin(handle.toNs, integerField(parameters, "toNs")) : handle.toNs;
  if (fromNs > toNs) fail(QStringLiteral("绘图时间范围无效。"));
  const QString valueMode = parameters.value("valueMode").toString(QStringLiteral("decoded"));
  if (valueMode != "decoded" && valueMode != "raw")
    fail(QStringLiteral("绘图值模式只支持解码值或源码。"));

  std::map<QString, PlotBucket> buckets;
  QHash<QString, int> bucketCounts;
  QHash<QString, bool> previousValid;
  QHash<QString, QString> previousState;
  qint64 outputCandidates = 0;
  bool truncated = false;
  VtmOracle::History::visit(handle.manifest, requestedIds, *cancellation,
      [&](const VtmOracle::History::Sample& sample) {
        checkpoint(cancellation);
        const long double span = static_cast<long double>(toNs) - static_cast<long double>(fromNs);
        const long double relative = static_cast<long double>(sample.timeNs) - static_cast<long double>(fromNs);
        const int pixel = span <= 0 ? 0 : qBound(0, int(relative * width / span), width - 1);
        const QString streamKey = sample.telemetryId + QLatin1Char('\0') + sample.session
          + QLatin1Char('\0') + sample.source + QLatin1Char('\0') + sample.channel
          + QLatin1Char('\0') + QString::number(sample.segment) + QLatin1Char('\0')
          + QString::number(pixel);
        PlotCandidate candidate;
        candidate.timeNs = sample.timeNs;
        candidate.session = sample.session;
        candidate.source = sample.source;
        candidate.channel = sample.channel;
        candidate.telemetryId = sample.telemetryId;
        candidate.numericValue = valueMode == "raw" ? sample.rawValue : sample.engineeringText;
        bool numericOk = false;
        candidate.numericValue.toDouble(&numericOk);
        candidate.valid = sample.numericValid && numericOk;
        const auto quality = static_cast<int>(sample.quality);
        candidate.point = {
          {"receiveNs", QString::number(sample.receiveNs)},
          {"timeNs", QString::number(sample.timeNs)},
          {"session", sample.session},
          {"source", sample.source}, {"channel", sample.channel},
          {"sequence", QString::number(sample.sequence)},
          {"frame", sample.logicalFrame}, {"ordinal", sample.observationOrdinal},
          {"timeSegment", sample.session + ':' + QString::number(sample.segment)},
          {"raw", sample.rawValue}, {"engineering", sample.engineeringText},
          {"quality", qualityText(quality)}
        };
        const QString streamId = sample.telemetryId + QLatin1Char('\0') + sample.session
          + QLatin1Char('\0') + sample.source + QLatin1Char('\0') + sample.channel
          + QLatin1Char('\0') + QString::number(sample.segment);
        const bool hadPrevious = previousValid.contains(streamId);
        const bool wasValid = previousValid.value(streamId);
        const bool transition = type == "step" && candidate.valid && wasValid
          && previousState.value(streamId) != candidate.numericValue;
        if (!candidate.valid && (!hadPrevious || wasValid)) candidate.point["breakBefore"] = true;
        if (transition) candidate.point["stateTransition"] = true;
        previousValid.insert(streamId, candidate.valid);
        if (candidate.valid) previousState.insert(streamId, candidate.numericValue);
        auto bucketIt = buckets.find(streamKey);
        if (bucketIt == buckets.end()) {
          const int count = bucketCounts.value(sample.telemetryId);
          if (count >= maxBucketsPerVariable) {
            truncated = true;
            return true;
          }
          bucketCounts.insert(sample.telemetryId, count + 1);
          bucketIt = buckets.emplace(streamKey, PlotBucket{}).first;
        }
        auto& bucket = bucketIt->second;
        if (!bucket.occupied || bucket.pixel != pixel) {
          bucket = {};
          bucket.occupied = true;
          bucket.pixel = pixel;
          bucket.first = bucket.last = candidate;
          if (candidate.valid) bucket.low = bucket.high = candidate;
        } else {
          bucket.last = candidate;
          if ((candidate.point.value("breakBefore").toBool()
                || candidate.point.value("stateTransition").toBool())) {
            if (bucket.markers.size() < 4) bucket.markers.append(candidate);
            else truncated = true;
          }
          if (candidate.valid) {
            if (!bucket.low.valid || numericLess(candidate, bucket.low)) bucket.low = candidate;
            if (!bucket.high.valid || numericLess(bucket.high, candidate)) bucket.high = candidate;
          }
        }
        if (buckets.size() * 4 > 200000) {
          truncated = true;
          return false;
        }
        return true;
      }, fromNs, toNs);

  QHash<QString, QVector<PlotCandidate>> byVariable;
  for (const auto& [key, bucket] : buckets) {
    Q_UNUSED(key);
    QVector<PlotCandidate> selected{bucket.first};
    if (bucket.low.valid) selected.append(bucket.low);
    if (bucket.high.valid) selected.append(bucket.high);
    selected += bucket.markers;
    selected.append(bucket.last);
    std::stable_sort(selected.begin(), selected.end(), [](const auto& left, const auto& right) {
      return plotOrder(left) < plotOrder(right);
    });
    QString previousIdentity;
    for (const auto& point : selected) {
      const QString identity = point.session + QLatin1Char('|')
        + point.point.value("sequence").toString() + QLatin1Char('|')
        + QString::number(point.point.value("frame").toInt()) + QLatin1Char('|')
        + QString::number(point.point.value("ordinal").toInt());
      if (identity == previousIdentity) continue;
      previousIdentity = identity;
      byVariable[point.telemetryId].append(point);
      ++outputCandidates;
    }
  }
  const auto definitions = handle.manifest.value("definitions").toObject();
  QJsonArray series;
  for (const auto& id : requestedIds) {
    const auto definition = definitions.value(id).toObject();
    QJsonArray points;
    const auto values = byVariable.value(id);
    for (const auto& candidate : values) points.append(candidate.point);
    series.append(QJsonObject{{"variableId", id}, {"name", definition.value("name")},
      {"unit", definition.value("unit")}, {"points", points}});
  }
  return {{"status", "OK"}, {"queryId", queryId}, {"plotType", type},
    {"valueMode", valueMode}, {"fromNs", QString::number(fromNs)},
    {"toNs", QString::number(toNs)}, {"pixelWidth", width},
    {"series", series}, {"truncated", truncated},
    {"pointCount", QString::number(outputCandidates)},
    {"timeBasis", QStringLiteral("receive")}};
}

void HistoryService::clearScope(const QString& scopeId) {
  QMutexLocker lock(&mutex_);
  for (auto it = queries_.begin(); it != queries_.end();) {
    if (it->scopeId == scopeId) it = queries_.erase(it);
    else ++it;
  }
}

QJsonObject HistoryService::call(const QString& method, const QJsonObject& parameters,
                                 const std::shared_ptr<std::atomic_bool>& cancellation) {
  auto token = cancellation ? cancellation : std::make_shared<std::atomic_bool>(false);
  checkpoint(token);
  const auto scopeId = stringField(parameters, "scopeId");
  const auto connection = connectionInput(parameters.value("connection"), method == "tm.history.diagnose");
  ScopedCredentials credentials(connection.dsn, connection.user, connection.password);
  TdmHistory::ScopedArchiveZone archiveZone(connection.archiveZone);

  try {
    {
      const qint64 now = QDateTime::currentMSecsSinceEpoch();
      QMutexLocker lock(&mutex_);
      for (auto it = queries_.begin(); it != queries_.end();) {
        if (now - it->openedAtMs > 30 * 60 * 1000) it = queries_.erase(it);
        else ++it;
      }
    }
    checkpoint(token);
    if (method == "tm.history.diagnose") {
      auto result = OracleConnection::diagnose(connection.dsn, connection.user, connection.password);
      result["status"] = "OK";
      result["archiveTimeZone"] = QString::fromLatin1(connection.archiveZone.id());
      result["qtQodbcAvailable"] = QSqlDatabase::isDriverAvailable(QStringLiteral("QODBC"));
      result["dataSources"] = QJsonArray::fromStringList(OracleConnection::availableDataSources());
      return result;
    }
    if (method == "tm.history.sources") {
      const auto type = sourceType(stringField(parameters, "sourceType"));
      const auto requiredProtocolHash = parameters.value("protocolHash").toString().trimmed();
      if (type == "current" && requiredProtocolHash.isEmpty())
        fail(QStringLiteral("使用当前协议查询需要该协议的解码版本标识。"));
      auto sources = sourceList(type);
      QJsonArray items;
      for (const auto& entry : sources) {
        checkpoint(token);
        auto source = entry.toObject();
        if (type == "current" && (requiredProtocolHash.isEmpty()
            || source.value("protocol_hash").toString() != requiredProtocolHash)) continue;
        const QString id = source.value("session").toString();
        if (id.isEmpty()) continue;
        source["id"] = id;
        source["sourceType"] = type == "current" ? QStringLiteral("current") : type;
        source["name"] = source.value("name").toString(id);
        if (!source.contains("startedNs"))
          source["startedNs"] = source.value("start_ns").isUndefined()
            ? source.value("min_receive_ns") : source.value("start_ns");
        if (!source.contains("endedNs"))
          source["endedNs"] = source.value("end_ns").isUndefined()
            ? source.value("max_receive_ns") : source.value("end_ns");
        source["timeZone"] = QString::fromLatin1(connection.archiveZone.id());
        items.append(source);
      }
      auto result = cataloguePage("sources", items, parameters);
      result["sourceType"] = type;
      result["archiveTimeZone"] = QString::fromLatin1(connection.archiveZone.id());
      return result;
    }
    if (method == "tm.history.variables") {
      const auto type = sourceType(stringField(parameters, "sourceType"));
      const auto sourceId = stringField(parameters, "sourceId");
      if (type == "tdm" && !sourceId.startsWith("tdm:"))
        fail(QStringLiteral("TDM 参数目录需要选择旧 TDM 试验。"));
      if (type != "tdm" && sourceId.startsWith("tdm:"))
        fail(QStringLiteral("该来源属于 TDM，请使用 TDM 参数目录。"));
      const auto variables = VtmOracle::History::variables(sourceId);
      QJsonArray output;
      for (const auto& value : variables) output.append(normalizeVariable(value.toObject(), type, sourceId));
      auto result = cataloguePage("variables", output, parameters);
      result["sourceId"] = sourceId;
      result["sourceType"] = type;
      return result;
    }
    if (method == "tm.history.bounds") {
      const auto type = sourceType(stringField(parameters, "sourceType"));
      const auto sourceId = stringField(parameters, "sourceId");
      const auto fromNs = integerField(parameters, "fromNs");
      const auto endExclusiveNs = integerField(parameters, "toNs");
      if (fromNs >= endExclusiveNs) fail(QStringLiteral("开始时间必须早于结束时间。"));
      const auto toNs = endExclusiveNs - 1;
      QJsonArray frozen;
      if (type == "tdm") {
        frozen = TdmHistory::bounds(sourceId, fromNs, toNs);
      } else {
        HistoryQueryRequest request;
        request.recordFile = sourceId;
        request.fromNs = fromNs;
        request.toNs = toNs;
        frozen = VtmOracle::History::bounds(request);
      }
      return {{"status", "OK"}, {"sourceType", type}, {"sources", frozen},
        {"hasData", !frozen.isEmpty()}, {"fromNs", QString::number(fromNs)},
        {"toNs", QString::number(endExclusiveNs)},
        {"archiveTimeZone", QString::fromLatin1(connection.archiveZone.id())}};
    }
    if (method == "tm.history.open") {
      const auto type = sourceType(stringField(parameters, "sourceType"));
      const auto fromNs = integerField(parameters, "fromNs");
      const auto endExclusiveNs = integerField(parameters, "toNs");
      if (fromNs >= endExclusiveNs) fail(QStringLiteral("开始时间必须早于结束时间。"));
      const auto toNs = endExclusiveNs - 1;
      const auto ids = stringArray(parameters.value("variableIds"), QStringLiteral("已选遥测"), 100);
      const auto selectedSources = parameters.value("sourceIds").isUndefined()
        ? QStringList{} : stringArray(parameters.value("sourceIds"), QStringLiteral("录制或试验"), 100, true);
      const auto requiredProtocolHash = parameters.value("protocolHash").toString().trimmed();
      if (type == "current" && requiredProtocolHash.isEmpty())
        fail(QStringLiteral("使用当前协议查询需要该协议的解码版本标识。"));
      QJsonArray frozen;
      if (type == "tdm") {
        if (selectedSources.size() != 1 || !selectedSources.first().startsWith("tdm:"))
          fail(QStringLiteral("旧 TDM 查询一次选择一个试验。"));
        frozen = TdmHistory::bounds(selectedSources.first(), fromNs, toNs);
      } else {
        HistoryQueryRequest boundsRequest;
        boundsRequest.fromNs = fromNs;
        boundsRequest.toNs = toNs;
        const auto allBounds = VtmOracle::History::bounds(boundsRequest);
        const QSet<QString> wanted(selectedSources.cbegin(), selectedSources.cend());
        for (const auto& entry : allBounds) {
          const auto source = entry.toObject();
          const auto id = source.value("session").toString();
          if (!selectedSources.isEmpty() && !wanted.contains(id)) continue;
          if (type == "current" && (requiredProtocolHash.isEmpty()
              || source.value("protocol_hash").toString() != requiredProtocolHash)) continue;
          frozen.append(source);
        }
      }
      if (frozen.isEmpty())
        fail(QStringLiteral("所选时间范围没有可读取的已归档数据。"));
      HistoryQueryRequest request;
      request.fromNs = fromNs;
      request.toNs = toNs;
      request.ids = ids;
      request.timeBasis = QStringLiteral("receive");
      const auto sampleLimit = parameters.value("maxSamples").toVariant().toLongLong();
      request.maxSamples = sampleLimit > 0 ? qMin<qint64>(sampleLimit, 100000000) : 100000000;
      request.useFixedBounds = true;
      request.fixedBounds = frozen;
      request.samplesOnly = parameters.value("viewMode").toString() == "samples";
      if (request.samplesOnly && type == "tdm")
        fail(QStringLiteral("旧 TDM 当前以完整帧结果查询。"));

      const QString queryId = QUuid::createUuid().toString(QUuid::WithoutBraces);
      QTemporaryDir directory;
      if (!directory.isValid()) fail(QStringLiteral("无法建立短期查询描述目录。"));
      const auto manifestPath = directory.filePath(queryId + ".json");
      QJsonObject manifest;
      try {
        manifest = VtmOracle::History::run(request, manifestPath, *token);
      } catch (const std::exception&) {
        checkpoint(token);
        throw;
      }
      checkpoint(token);
      if (!QFile::remove(manifestPath)) fail(QStringLiteral("无法清理短期查询描述。"));
      auto firstView = manifest;
      const auto sampling = parameters.value("sampling").toString(QStringLiteral("raw"));
      if (sampling != "raw" && sampling != "second")
        fail(QStringLiteral("历史采样模式只支持原始采样或每秒末次。"));
      firstView["sampling"] = sampling;
      auto result = rowPage(firstView, 0, qBound(1, parameters.value("firstPageSize").toInt(100), 500), token);

      {
        QMutexLocker lock(&mutex_);
        qsizetype sameScope = 0;
        for (const auto& item : queries_) if (item.scopeId == scopeId) ++sameScope;
        if (sameScope >= 16) fail(QStringLiteral("当前工作区已有过多历史查询，请关闭不使用的结果页。"));
        if (queries_.size() >= 128) fail(QStringLiteral("历史查询服务已达到并发查询上限，请关闭不使用的结果页。"));
        QueryHandle handle;
        handle.id = queryId;
        handle.scopeId = scopeId;
        handle.connectionIdentity = connection.identity;
        handle.sourceType = type;
        handle.variableIds = ids;
        handle.fromNs = fromNs;
        handle.toNs = toNs;
        handle.manifest = manifest;
        handle.openedAtMs = QDateTime::currentMSecsSinceEpoch();
        queries_.insert(queryId, std::move(handle));
      }
      result["queryId"] = queryId;
      result["sourceType"] = type;
      QStringList frozenSourceIds;
      for (const auto& source : frozen)
        frozenSourceIds.append(source.toObject().value("session").toString());
      result["sourceIds"] = QJsonArray::fromStringList(frozenSourceIds);
      result["fromNs"] = QString::number(fromNs);
      result["toNs"] = QString::number(endExclusiveNs);
      result["partial"] = manifest.value("live_partial").toBool();
      result["warnings"] = manifest.value("warnings");
      result["diagnostics"] = QJsonArray{};
      return result;
    }

    if (method == "tm.history.page" || method == "tm.history.plot"
        || method == "tm.history.sample" || method == "tm.history.packet" || method == "tm.history.change"
        || method == "tm.history.close") {
      const auto queryId = stringField(parameters, "queryId");
      QueryHandle handle;
      {
        QMutexLocker lock(&mutex_);
        auto found = queries_.find(queryId);
        if (found == queries_.end()) fail(QStringLiteral("历史查询已关闭或已过期，请重新查询。"));
        handle = *found;
        found->openedAtMs = QDateTime::currentMSecsSinceEpoch();
      }
      if (handle.scopeId != scopeId) fail(QStringLiteral("历史查询不属于当前型号工作区。"));
      if (handle.connectionIdentity != connection.identity)
        fail(QStringLiteral("Oracle 连接已改变，请重新查询后再读取结果。"));
      checkpoint(token);

      if (method == "tm.history.close") {
        QMutexLocker lock(&mutex_);
        queries_.remove(queryId);
        return {{"status", "OK"}, {"closed", true}, {"queryId", queryId}};
      }
      if (method == "tm.history.page") {
        const qint64 offset = parameters.contains("afterCursor")
          ? integerField(parameters, "afterCursor") : 0;
        const int limit = qBound(1, parameters.value("limit").toInt(100), 1000);
        const QString sampling = parameters.value("sampling").toString(QStringLiteral("raw"));
        if (sampling != "raw" && sampling != "second")
          fail(QStringLiteral("历史采样模式只支持原始采样或每秒末次。"));
        auto manifest = handle.manifest;
        manifest["sampling"] = sampling;
        if (parameters.contains("variableIds")) {
          const auto ids = stringArray(parameters.value("variableIds"), QStringLiteral("视窗变量"), 100);
          for (const auto& id : ids)
            if (!handle.variableIds.contains(id)) fail(QStringLiteral("视窗变量不属于当前历史查询。"));
          manifest["ids"] = QJsonArray::fromStringList(ids);
          manifest["view_limited"] = true;
        }
        if (parameters.contains("fromNs") || parameters.contains("toNs")) {
          const auto from = integerField(parameters, "fromNs");
          const auto end = integerField(parameters, "toNs");
          if (end <= from || from < handle.fromNs || end - 1 > handle.toNs)
            fail(QStringLiteral("视窗时间须位于冻结的原查询范围内。"));
          manifest["from_ns"] = QString::number(from);
          manifest["to_ns"] = QString::number(end - 1);
          manifest["view_limited"] = true;
        }
        auto result = rowPage(manifest, offset, limit, token);
        result["queryId"] = queryId;
        return result;
      }
      if (method == "tm.history.change") {
        const auto variableId = stringField(parameters, "variableId");
        if (!handle.variableIds.contains(variableId)) fail(QStringLiteral("参数不属于当前历史查询。"));
        const auto direction = stringField(parameters, "direction");
        if (direction != "next" && direction != "previous") fail(QStringLiteral("变化搜索方向无效。"));
        const auto anchor = integerField(parameters, "anchorNs");
        const auto cursor = parameters.value("anchorSample").toObject();
        const auto sampleIdentity = [](const Sample& point) {
          return std::make_tuple(point.timeNs, point.session, point.sequence, point.logicalFrame, point.observationOrdinal);
        };
        const auto anchorIdentity = std::make_tuple(anchor, cursor.value("session").toString(),
          cursor.value("sequence").toString().toLongLong(), cursor.value("logical_frame").toInt(), cursor.value("ordinal").toInt());
        const bool raw = parameters.value("valueMode") == "raw";
        bool validThreshold = true;
        const auto threshold = parameters.contains("threshold")
          ? parameters.value("threshold").toString().toDouble(&validThreshold) : 0.0;
        if (!validThreshold || !std::isfinite(threshold) || threshold < 0)
          fail(QStringLiteral("最小变化幅度须为非负数。"));
        std::map<std::tuple<QString, QString, QString, QString, quint64>, Sample> previous;
        QJsonObject found;
        VtmOracle::History::visit(handle.manifest, {variableId}, *token, [&](const Sample& sample) {
          checkpoint(token);
          const bool before = cursor.isEmpty() ? sample.timeNs < anchor : sampleIdentity(sample) < anchorIdentity;
          const bool after = cursor.isEmpty() ? sample.timeNs > anchor : sampleIdentity(sample) > anchorIdentity;
          if (direction == "previous" && !before) return false;
          const auto stream = std::make_tuple(sample.session, sample.source, sample.channel, sample.clockDomain, sample.segment);
          const auto value = raw ? sample.rawValue : sample.engineeringText;
          if (sample.quality != DataQuality::Valid || value.isEmpty()) {
            previous.erase(stream);
            return true;
          }
          const auto prior = previous.find(stream);
          if (prior != previous.end()) {
            const auto before = raw ? prior->second.rawValue : prior->second.engineeringText;
            bool changed = value != before;
            if (changed && threshold > 0) {
              const auto a = before.toStdString(), b = value.toStdString();
              char *endA = nullptr, *endB = nullptr;
              const long double left = std::strtold(a.c_str(), &endA), right = std::strtold(b.c_str(), &endB);
              changed = endA != a.c_str() && *endA == 0 && endB != b.c_str() && *endB == 0
                && std::isfinite(left) && std::isfinite(right) && std::abs(right - left) >= threshold;
            }
            if (changed && (direction == "previous" || after)) {
              found = {{"before", HistoryIndexedResult::resultSample(prior->second, handle.manifest)},
                {"after", HistoryIndexedResult::resultSample(sample, handle.manifest)}};
              if (direction == "next") return false;
            }
          }
          previous.insert_or_assign(stream, sample);
          return true;
        });
        return {{"status", "OK"}, {"queryId", queryId}, {"change", found.isEmpty() ? QJsonValue(QJsonValue::Null) : QJsonValue(found)}};
      }
      if (method == "tm.history.packet") {
        const auto session = stringField(parameters, "sessionId");
        const auto sequence = integerField(parameters, "sequence");
        const auto sources = handle.manifest.value("sources").toArray();
        const bool member = std::any_of(sources.cbegin(), sources.cend(), [&](const QJsonValue& sourceValue) {
              const auto source = sourceValue.toObject();
              return source.value("session").toString() == session
                && sequence >= 1
                && sequence <= source.value("upper_sequence").toString().toLongLong();
            });
        if (!member) fail(QStringLiteral("该物理报文不属于当前查询冻结的来源范围。"));
        const auto packet = VtmOracle::History::rawPacket(handle.manifest, session, sequence);
        QString packetHex = packet.value("datagram_hex").toString();
        packetHex.remove(QRegularExpression(QStringLiteral("\\s")));
        return {{"status", "OK"}, {"queryId", queryId},
          {"packet", packet}, {"session", session}, {"sequence", QString::number(sequence)},
          {"byteCount", QString::number(packetHex.size() / 2)}};
      }
      if (method == "tm.history.sample") {
        const auto variableId = stringField(parameters, "variableId");
        if (!handle.variableIds.contains(variableId))
          fail(QStringLiteral("参数不属于当前历史查询。"));
        const auto targetNs = integerField(parameters, "targetNs");
        QJsonArray points;
        const QStringList ids{variableId};
        if (handle.sourceType == "tdm") {
          struct Neighbors { std::optional<VtmOracle::History::Sample> before, after; };
          std::map<QString, Neighbors> nearest;
          const auto keyOf = [](const VtmOracle::History::Sample& sample) {
            return QString::fromUtf8(QJsonDocument(QJsonArray{sample.session, sample.source,
              sample.channel, sample.clockDomain, QString::number(sample.segment)})
              .toJson(QJsonDocument::Compact));
          };
          VtmOracle::TdmHistory::forEachSample(handle.manifest.value("sources").toArray(),
              ids, handle.fromNs, handle.toNs, *token, [&](const auto& sample) {
                checkpoint(token);
                auto& neighbor = nearest[keyOf(sample)];
                if (sample.timeNs <= targetNs
                    && (!neighbor.before || sample.timeNs >= neighbor.before->timeNs))
                  neighbor.before = sample;
                if (sample.timeNs >= targetNs
                    && (!neighbor.after || sample.timeNs < neighbor.after->timeNs))
                  neighbor.after = sample;
                return true;
              });
          std::vector<VtmOracle::History::Sample> selected;
          for (const auto& [key, neighbor] : nearest) {
            Q_UNUSED(key);
            if (neighbor.before) selected.push_back(*neighbor.before);
            if (neighbor.after && (!neighbor.before
                || std::tie(neighbor.after->session, neighbor.after->sequence,
                    neighbor.after->logicalFrame, neighbor.after->observationOrdinal)
                  != std::tie(neighbor.before->session, neighbor.before->sequence,
                    neighbor.before->logicalFrame, neighbor.before->observationOrdinal)))
              selected.push_back(*neighbor.after);
            if (selected.size() >= 200) break;
          }
          std::sort(selected.begin(), selected.end(), [](const auto& left, const auto& right) {
            return std::tie(left.timeNs, left.session, left.sequence,
                left.logicalFrame, left.observationOrdinal)
              < std::tie(right.timeNs, right.session, right.sequence,
                right.logicalFrame, right.observationOrdinal);
          });
          for (const auto& sample : selected)
            points.append(HistoryIndexedResult::resultSample(sample, handle.manifest));
        } else {
          VtmOracle::History::visit(handle.manifest, ids, *token, [&](const auto& sample) {
            if (points.size() >= 200) return false;
            points.append(HistoryIndexedResult::resultSample(sample, handle.manifest));
            return true;
          }, handle.fromNs, handle.toNs, targetNs);
        }
        return {{"status", "OK"}, {"queryId", queryId},
          {"variableId", variableId}, {"targetNs", QString::number(targetNs)},
          {"samples", points}};
      }
      return plot(handle, parameters, queryId, token);
    }
    fail(QStringLiteral("未知历史查询 Native 方法。"));
  } catch (const HistoryError& error) {
    throw std::runtime_error(error.what());
  } catch (const std::exception&) {
    checkpoint(token);
    // ODBC errors can include the complete connection string. The detailed
    // connection check returns only allow-listed vendor codes.
    throw std::runtime_error("Oracle 历史读取失败。请运行连接诊断并核对只读授权。");
  }
}

}
