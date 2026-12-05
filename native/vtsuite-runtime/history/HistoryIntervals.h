#pragma once

#include <QJsonObject>
#include <QString>
#include <atomic>

namespace vtsuite::HistoryIntervals {

QJsonObject find(const QJsonObject& manifest, const QJsonObject& columns,
                 const QString& queryId, const QString& variableId,
                 qint64 fromNs, qint64 toExclusiveNs, const QString& valueMode,
                 const QJsonObject& condition, qint64 minDurationNs,
                 int limit, const QJsonObject& afterCursor,
                 const std::atomic_bool& cancellation);

}
