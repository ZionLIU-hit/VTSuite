#pragma once

#include <QJsonObject>

namespace CounterIncrement {
inline QString mode(const QJsonObject& criterion)
{
    const auto value = criterion.value("increment_mode");
    return value.isUndefined() ? QStringLiteral("exact") : value.toString();
}

inline bool validMode(const QString& mode)
{
    return mode == "exact" || mode == "any" || mode == "none";
}

inline QJsonValue target(const QJsonObject& criterion)
{
    // Older editors stored the count in value. Ignore both representations
    // when the user switches away from a numeric target.
    if (mode(criterion) != "exact") return QJsonValue::Undefined;
    return criterion.contains("increment") ? criterion.value("increment") : criterion.value("value");
}

inline bool matches(const QString& mode, quint64 delta, quint64 target)
{
    if (mode == "any") return delta > 0;
    if (mode == "none") return delta == 0;
    return mode == "exact" && delta == target;
}
}
