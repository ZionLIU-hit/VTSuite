#pragma once

#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QMap>

namespace vtsuite {

// Each id identifies one configured receiver. Raw packets, valid observations
// and samples of required variables have independent ground receive clocks.
class TelemetryHealth {
  struct Channel {
    QString name;
    qint64 rawNs = 0, validNs = 0;
    QHash<int, qint64> variables;
  };
  QMap<QString, Channel> channels;
public:
  void start(const QString& id, const QString& name) {
    channels.insert(id, Channel{name.isEmpty() ? id : name, 0, 0, {}});
  }
  void raw(const QString& id, qint64 ns) {
    const auto it = channels.find(id);
    if (it != channels.end()) it->rawNs = ns;
  }
  void sample(const QString& id, int index, qint64 ns, bool valid) {
    const auto it = channels.find(id);
    if (it == channels.end() || index < 0 || ns <= 0) return;
    auto& last = it->variables[index];
    if (valid) last = it->validNs = ns;
  }
  QJsonObject snapshot(const QMap<int, QString>& required = {}) const {
    QJsonArray rows;
    qint64 raw = 0, valid = 0;
    for (auto it = channels.cbegin(); it != channels.cend(); ++it) {
      raw = qMax(raw, it->rawNs);
      valid = qMax(valid, it->validNs);
      QJsonObject variables;
      for (auto ref = required.cbegin(); ref != required.cend(); ++ref) {
        // Do not blame an unrelated receiver for a field it never carries.
        if (it->variables.contains(ref.key())) variables[ref.value()] = QString::number(it->variables.value(ref.key()));
      }
      rows.append(QJsonObject{{"configurationId", it.key()}, {"name", it->name},
        {"lastRawNs", QString::number(it->rawNs)}, {"lastValidNs", QString::number(it->validNs)},
        {"variableValidNs", variables}});
    }
    return {{"channels", rows}, {"lastRawNs", QString::number(raw)}, {"lastValidNs", QString::number(valid)}};
  }

  // Return only new or changed warnings. A recovery closes the corresponding
  // channel in the live snapshot, retaining the original event for audit.
  static QJsonArray interruptions(QJsonArray rows, qint64 since, qint64 now, int timeoutMs, QJsonObject& open) {
    if (rows.isEmpty()) rows.append(QJsonObject{{"configurationId", ""}, {"name", "未启动"}});
    QJsonObject current;
    QJsonArray events;
    for (const auto& value : rows) {
      auto row = value.toObject();
      const auto id = row.value("configurationId").toString();
      const auto age = [&](const QJsonValue& stamp) {
        return qMax<qint64>(0, now - qMax(since, stamp.toString().toLongLong())) / 1000000;
      };
      const auto ageMs = age(row.value("lastValidNs"));
      QString reason, message;
      if (ageMs >= timeoutMs) {
        const bool raw = age(row.value("lastRawNs")) < timeoutMs;
        reason = raw ? "RAW_ONLY" : "NO_PACKETS";
        message = (raw ? QStringLiteral("通道「%1」有原始包，连续 %2 ms 无有效遥测。")
                       : QStringLiteral("通道「%1」连续 %2 ms 未收到遥测。"))
                    .arg(row.value("name").toString()).arg(ageMs);
      } else {
        const auto variables = row.value("variableValidNs").toObject();
        QStringList stale;
        for (auto it = variables.begin(); it != variables.end(); ++it)
          if (age(it.value()) >= timeoutMs) stale.append(it.key());
        if (stale.isEmpty()) continue;
        reason = "STALE_VARIABLES";
        message = QStringLiteral("通道「%1」有有效帧，但判读变量 %2 未及时更新。")
                    .arg(row.value("name").toString(), stale.join("、"));
        row["staleVariables"] = QJsonArray::fromStringList(stale);
      }
      current[id] = reason;
      if (open.value(id) == reason) continue;
      row["reason"] = reason;
      row["message"] = message;
      events.append(row);
    }
    open = current;
    return events;
  }
};
}
