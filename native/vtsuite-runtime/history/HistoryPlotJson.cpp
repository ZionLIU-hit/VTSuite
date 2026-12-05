#include "HistoryPlotJson.h"
#include "HistoryPlotRuns.h"
#include "plot/PlotDataSet.h"
#include "core/TelemetryTypes.h"
#include "tm/history/simple/SimpleHistory.h"
#include "tm/history/HistorySql.h"
#include <QJsonArray>
#include <QtEndian>
#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <map>

namespace vtsuite {
namespace {
QString qualityName(int code) {
  switch (static_cast<DataQuality>(code)) {
    case DataQuality::Valid: return QStringLiteral("VALID");
    case DataQuality::Stale: return QStringLiteral("STALE");
    case DataQuality::ParseError: return QStringLiteral("PARSE_ERROR");
    default: return QStringLiteral("INVALID");
  }
}

QString numericText(double value) {
  return std::isfinite(value) ? QString::number(value, 'g', 17) : QString{};
}

QJsonObject plotPoint(const TelemetryPlotSample& s, const QString& id) {
  const auto time = QString::number(s.receiveTimestampNs);
  const auto received = s.originalReceiveTimestampNs == s.receiveTimestampNs
    ? time : QString::number(s.originalReceiveTimestampNs);
  const auto seq = QString::number(s.physicalSequence);
  const QString segment = s.timeSegment.section(QLatin1Char(':'), -1);
  const QString raw = !s.rawExactText.isEmpty() ? s.rawExactText : s.logicalRaw;
  QString engineering = s.exactEngineeringText;
  if (engineering.isEmpty() && s.valid)
    engineering = s.stateIndexEvent && !raw.isEmpty() ? raw : numericText(s.stateNumericValue.value_or(s.engineeringValue));
  QJsonObject point{
    {"time_ns", time}, {"receive_ns", received}, {"session", s.recordingSessionId},
    {"source", s.source}, {"channel", s.channel}, {"clock_domain", s.clockDomain}, {"segment", segment},
    {"sequence", seq}, {"logical_frame", s.logicalFrame}, {"observation_ordinal", s.observationOrdinal},
    {"quality", qualityName(s.qualityCode)}, {"is_valid", s.valid},
    {"raw_value", raw}, {"engineering_value", engineering}, {"display_value", s.stateText.isEmpty() ? engineering : s.stateText},
    {"break_before", s.breakBefore}, {"bucket_projection", s.bucketProjection}
  };
  if (s.bucketProjection || s.stateIndexActivity || s.physicalSequence <= 0) {
    point["sample_identity"] = QJsonValue::Null;
  } else {
    point["sample_identity"] = QJsonObject{{"recordingId", s.recordingSessionId}, {"sessionId", s.recordingSessionId},
      {"telemetryId", id}, {"source", s.source}, {"channel", s.channel}, {"sequence", seq},
      {"logicalFrame", s.logicalFrame}, {"observationOrdinal", s.observationOrdinal}, {"timeNs", time},
      {"segment", segment}, {"clockDomain", s.clockDomain}};
  }
  if (s.productionTimestampNs) point["production_ns"] = QString::number(*s.productionTimestampNs);
  if (s.denseStateActivity) {
    point["dense_state_activity"] = true;
    point["state_transition_count"] = QString::number(s.stateTransitionCount);
    point["state_activity_from_ns"] = QString::number(s.stateActivityFromNs);
    point["state_activity_to_ns"] = QString::number(s.stateActivityToNs);
    point["state_activity_minimum"] = s.stateActivityMinimumExactText.isEmpty()
      ? numericText(s.stateActivityMinimum) : s.stateActivityMinimumExactText;
    point["state_activity_maximum"] = s.stateActivityMaximumExactText.isEmpty()
      ? numericText(s.stateActivityMaximum) : s.stateActivityMaximumExactText;
  }
  return point;
}

// Viewport wire layout is also decoded by history-viewport.ts. Absolute
// nanoseconds and packet keys stay 64-bit. Shared stream names, enum labels
// and sparse high-precision values are stored once instead of per-field JSON.
struct ViewportEncoder {
  static constexpr qsizetype stride = 68;
  QByteArray records;
  QJsonArray streams, labels, overrides, activity;
  std::map<std::array<QString, 4>, quint32> streamNumbers;
  QHash<QString, quint32> labelNumbers;
  std::array<QString, 4> lastStream;
  quint32 streamIndex = 0;
  quint64 lastTime = 0, lastSequence = 0, lastSegment = 0, lastRaw = 0, lastEngineering = 0;
  void append(const TelemetryPlotSample& s, qint64 segment) {
    const auto offset = records.size();
    const auto i = offset / stride;
    records.resizeForOverwrite(offset + stride);
    const std::array<QString,4> stream{s.recordingSessionId, s.source, s.channel, s.clockDomain};
    if (!i || stream != lastStream) {
      const auto it = streamNumbers.find(stream);
      if (it == streamNumbers.cend()) {
        streamIndex = quint32(streams.size());
        streamNumbers.emplace(stream, streamIndex);
        streams.append(QJsonArray{stream[0], stream[1], stream[2], stream[3]});
      } else streamIndex = it->second;
      lastStream = stream;
    }
    auto* bytes = records.data() + offset;
    const auto time = quint64(s.receiveTimestampNs), seq = quint64(s.physicalSequence), domainSegment = quint64(segment);
    qToLittleEndian(time - lastTime, bytes);
    qToLittleEndian(quint64(s.originalReceiveTimestampNs) - time, bytes + 8);
    qToLittleEndian(seq - lastSequence, bytes + 16);
    qToLittleEndian(domainSegment - lastSegment, bytes + 24);
    lastTime = time; lastSequence = seq; lastSegment = domainSegment;
    const double raw = s.rawNumericValue.value_or(std::numeric_limits<double>::quiet_NaN());
    const double engineering = s.stateNumericValue.value_or(s.engineeringValue);
    const auto rawBits = std::bit_cast<quint64>(raw), engineeringBits = std::bit_cast<quint64>(engineering);
    qToLittleEndian(rawBits ^ lastRaw, bytes + 32);
    qToLittleEndian(engineeringBits ^ lastEngineering, bytes + 40);
    lastRaw = rawBits; lastEngineering = engineeringBits;
    qToLittleEndian(streamIndex, bytes + 48);
    qToLittleEndian(qint32(s.logicalFrame), bytes + 52);
    qToLittleEndian(qint32(s.observationOrdinal), bytes + 56);
    bytes[60] = char(int(s.valid) | (int(s.breakBefore) << 1) | (int(s.bucketProjection) << 2)
      | (int(s.stateIndexActivity) << 3) | (int(s.denseStateActivity) << 4));
    bytes[61] = char(s.qualityCode);
    bytes[62] = bytes[63] = 0;
    quint32 label = 0;
    if (!s.stateText.isEmpty()) {
      const auto it = labelNumbers.constFind(s.stateText);
      if (it == labelNumbers.cend()) {
        labels.append(s.stateText); label = quint32(labels.size()); labelNumbers.insert(s.stateText, label);
      } else label = it.value();
    }
    qToLittleEndian(label, bytes + 64);
    if (std::abs(raw) >= 9007199254740992. || std::abs(engineering) >= 9007199254740992.)
      overrides.append(QJsonArray{qint64(i), s.rawExactText, s.exactEngineeringText});
    if (s.denseStateActivity)
      activity.append(QJsonArray{qint64(i), QString::number(s.stateTransitionCount),
        QString::number(s.stateActivityFromNs), QString::number(s.stateActivityToNs),
        s.stateActivityMinimumExactText.isEmpty() ? numericText(s.stateActivityMinimum) : s.stateActivityMinimumExactText,
        s.stateActivityMaximumExactText.isEmpty() ? numericText(s.stateActivityMaximum) : s.stateActivityMaximumExactText});
  }
  QJsonObject finish() const {
    // qCompress has a four-byte Qt size prefix. The browser consumes zlib bytes.
    const QByteArray compressed = records.isEmpty() ? QByteArray{} : qCompress(records, 1).sliced(4);
    return {{"recordCount", qint64(records.size() / stride)}, {"records", QString::fromLatin1(compressed.toBase64())},
      {"streams", streams}, {"labels", labels}, {"exact", overrides}, {"activity", activity}};
  }
};

QJsonObject encodeViewportSeries(const QVector<TelemetryPlotSample>& samples) {
  ViewportEncoder encoder;
  encoder.records.reserve(samples.size() * ViewportEncoder::stride);
  for (const auto& sample : samples) {
    const auto segment = QStringView(sample.timeSegment).sliced(sample.timeSegment.lastIndexOf(QLatin1Char(':')) + 1).toLongLong();
    encoder.append(sample, segment);
  }
  return encoder.finish();
}
}

QJsonObject historyPlotPoint(const TelemetryPlotSample& sample, const QString& id) {
  return plotPoint(sample, id);
}

std::optional<QJsonObject> tryIsolatedHistoryViewport(const QJsonObject& manifest, const QJsonObject& columns,
    const QStringList& ids, qint64 fromNs, qint64 toExclusiveNs, int pixelWidth, const std::atomic_bool& cancel,
    bool summaryOnly) {
  using namespace VtmHistory;
  // At a 10 s cadence the VTM recorder assigns each observation in a series a
  // distinct continuity segment. Each segment has exactly one representative.
  // Stream those observations directly; otherwise use the normal VTM reducer.
  const auto sources = manifest.value("sources").toArray();
  if (sources.size() != 1 || manifest.value("time_basis").toString() != "receive" || ids.isEmpty()) return {};
  // The scatter renderer uses an exact relative nanosecond axis in a Float64Array.
  if (static_cast<long double>(toExclusiveNs) - static_cast<long double>(fromNs) >= 9007199254740992.L)
    return {};
  const auto source = sources.first().toObject();
  if (!source.value("compact_observations").toBool() || source.value("raw_candidate").toBool()) return {};
  const QString path = source.value("file").toString();
  const QString session = source.value("session").toString();
  {
    HistorySql::Connection db(path, true);
    auto last = HistorySql::sql(db.db, QStringLiteral("SELECT MAX(domain_key) FROM domain_dictionary"));
    if (!last.next() || last.value(0).toLongLong() < pixelWidth * 2) return {};
  }
  auto store = SimpleHistory::openObservationFile(path, false);
  store->initialize(session, manifest.value("decoder_fingerprint").toString(), {}, {});
  QVector<qint64> keys;
  QHash<qint64,int> indexes;
  for (const auto& id : ids) {
    auto variable = store->variable(id);
    if (!variable || variable->state) return {};
    indexes.insert(variable->key, keys.size()); keys.append(variable->key);
  }
  QHash<qint64, Domain> domains;
  for (const auto& d : store->domains()) domains.insert(d.key, d);
  QList<ViewportEncoder> encoders(ids.size());
  QVector<QSet<qint64>> seen(ids.size());
  QVector<qsizetype> validCounts(ids.size());
  bool isolated = true;
  store->visit({keys, fromNs, toExclusiveNs - 1, source.value("upper_sequence").toVariant().toLongLong(), false},
    cancel, [&](const Observation& o) {
      const int index = indexes.value(o.variable, -1);
      const auto d = domains.constFind(o.domain);
      if (index < 0 || d == domains.cend() || seen[index].contains(o.domain)
          || o.engineering.kind == ValueKind::Array || o.raw.kind == ValueKind::Array) {
        isolated = false; return false;
      }
      seen[index].insert(o.domain);
      if (summaryOnly) {
        if (o.quality == DataQuality::Valid && o.engineering.kind != ValueKind::Null) ++validCounts[index];
        return true;
      }
      TelemetryPlotSample s;
      s.receiveTimestampNs = o.timeNs; s.originalReceiveTimestampNs = o.receiveNs;
      s.physicalSequence = o.sequence; s.logicalFrame = o.logical; s.observationOrdinal = o.ordinal;
      s.recordingSessionId = session; s.source = d->source; s.channel = d->channel; s.clockDomain = d->clock;
      s.qualityCode = int(o.quality); s.valid = o.quality == DataQuality::Valid && o.engineering.kind != ValueKind::Null;
      if (o.raw.kind != ValueKind::Null) {
        s.rawNumericValue = o.raw.number();
        if (std::abs(*s.rawNumericValue) >= 9007199254740992.) s.rawExactText = o.raw.exactText();
      }
      s.engineeringValue = o.engineering.number();
      if (std::abs(s.engineeringValue) >= 9007199254740992.) s.exactEngineeringText = o.engineering.exactText();
      s.breakBefore = true;
      encoders[index].append(s, qint64(d->segment));
      return true;
    });
  if (!isolated) return {};
  QJsonArray series;
  qint64 total = 0;
  for (int i = 0; i < ids.size(); ++i) {
    auto column = columns.value(ids[i]).toObject();
    if (summaryOnly) {
      const auto n = seen[i].size();
      series.append(QJsonObject{{"variableId",ids[i]},{"name",column.value("name")},{"unit",column.value("unit")},
        {"sourcePointCount",QString::number(n)},{"returnedPointCount",n},{"breakCount",qMax<qsizetype>(0,validCounts[i]-1)},
        {"isolatedCount",validCounts[i]}});
      total += n;
      continue;
    }
    series.append(QJsonObject{{"variableId", ids[i]}, {"name", column.value("name").toString(ids[i])},
      {"unit", column.value("unit").toString()}, {"isolated", true}, {"viewport", encoders[i].finish()}});
  }
  if (summaryOnly) {
    auto gaps=manifest.value("plot_gaps").toArray();
    if (gaps.isEmpty()) gaps=manifest.value("gaps").toArray();
    qsizetype gapCount=0;
    for (const auto& entry:gaps) {
      const auto gap=entry.toObject();
      if (gap.value("from_ns").toVariant().toLongLong()<toExclusiveNs &&
          gap.value("to_ns").toVariant().toLongLong()>fromNs) ++gapCount;
    }
    return QJsonObject{{"status","OK"},{"plotType","time"},{"representation","summary"},{"fromNs",QString::number(fromNs)},
      {"toNs",QString::number(toExclusiveNs)},{"pixelWidth",pixelWidth},{"series",series},
      {"gapCount",gapCount},{"inputPointCount",QString::number(total)},{"returnedPointCount",QString::number(total)}};
  }
  return QJsonObject{{"status","OK"},{"representation","viewport"},{"fromNs", QString::number(fromNs)},
    {"toNs", QString::number(toExclusiveNs)}, {"pixelWidth", pixelWidth}, {"series", series}};
}

QJsonObject historyTimePlotSummary(const VtmPlot::PlotDataSet& data,const QJsonObject& columns,
    const QStringList& ids,qint64 fromNs,qint64 toExclusiveNs,int pixelWidth,const QString& plotType,
    const QHash<QString,qint64>& sourceCounts) {
  QJsonArray series;
  qint64 total=0;
  for (const auto& id : ids) {
    const auto samples=data.samples.constFind(id);
    const auto n=samples==data.samples.cend()?0:samples->size();
    HistoryPlotRuns runs;
    if (samples!=data.samples.cend()) {
      const TelemetryPlotSample* previous=nullptr;
      for (const auto& s:*samples) {
        const bool boundary=s.breakBefore || (previous && (previous->recordingSessionId!=s.recordingSessionId
          || previous->clockDomain!=s.clockDomain || previous->timeSegment!=s.timeSegment
          || previous->source!=s.source || previous->channel!=s.channel));
        runs.add(s.valid,boundary);
        previous=&s;
      }
    }
    const auto column=columns.value(id).toObject();
    QJsonObject item{{"variableId",id},{"name",column.value("name")},{"unit",column.value("unit")},
      {"returnedPointCount",n},{"breakCount",runs.breaks()},{"isolatedCount",runs.isolated}};
    if (sourceCounts.contains(id)) item.insert("sourcePointCount",QString::number(sourceCounts.value(id)));
    series.append(item);
    total+=n;
  }
  const auto gapCount=std::count_if(data.gaps.cbegin(),data.gaps.cend(),[&](const auto& gap) {
    return gap.fromNs<toExclusiveNs && gap.toNs>fromNs;
  });
  QJsonObject result{{"status","OK"},{"plotType",plotType},{"representation","summary"},{"fromNs",QString::number(fromNs)},
    {"toNs",QString::number(toExclusiveNs)},{"pixelWidth",pixelWidth},{"series",series},
    {"returnedPointCount",QString::number(total)},{"gapCount",qint64(gapCount)}};
  qint64 sourceTotal=0;
  for (const auto& id:ids) {
    if (!sourceCounts.contains(id)) return result;
    sourceTotal+=sourceCounts.value(id);
  }
  result.insert("inputPointCount",QString::number(sourceTotal));
  return result;
}

QJsonObject historyPlotJson(const VtmPlot::PlotDataSet& data, const QJsonObject& columns,
                            const QStringList& ids, qint64 fromNs, qint64 toNs, int pixelWidth, bool compactViewport) {
  QJsonArray series, gaps;
  for (const auto& id : ids) {
    const auto details = columns.value(id).toObject();
    const auto meta = data.metadata.value(id);
    const auto it = data.samples.constFind(id);
    QJsonObject item{{"variableId", id}, {"name", details.value("name").toString(meta.label.isEmpty() ? id : meta.label)},
      {"unit", details.value("unit").toString(meta.unit)}, {"state", meta.state}};
    if (compactViewport) {
      item["viewport"] = encodeViewportSeries(it == data.samples.cend() ? QVector<TelemetryPlotSample>{} : it.value());
    } else {
      QJsonArray points;
      if (it != data.samples.cend()) for (const auto& sample : it.value()) points.append(plotPoint(sample, id));
      item["points"] = points;
    }
    series.append(item);
  }
  // The displayed samples already carry all renderer breaks. The full API also
  // exposes each gap's recording and time bounds for callers inspecting them.
  if (compactViewport) return {{"status", "OK"}, {"representation", "viewport"}, {"fromNs", QString::number(fromNs)},
    {"toNs", QString::number(toNs)}, {"pixelWidth", pixelWidth}, {"series", series}, {"gapCount", data.gaps.size()}};
  for (const auto& gap : data.gaps)
    gaps.append(QJsonObject{{"fromNs", QString::number(gap.fromNs)}, {"toNs", QString::number(gap.toNs)},
      {"session", gap.recordingSessionId}, {"source", gap.source}, {"channel", gap.channel},
      {"segment", gap.timeSegment}, {"clockDomain", gap.clockDomain}});
  return {{"status", "OK"}, {"fromNs", QString::number(fromNs)}, {"toNs", QString::number(toNs)},
    {"pixelWidth", pixelWidth}, {"series", series}, {"gaps", gaps}};
}
}
