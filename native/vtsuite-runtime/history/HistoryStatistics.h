#pragma once

#include "tm/history/simple/Observation.h"
#include <QJsonObject>
#include <QStringList>
#include <atomic>

namespace vtsuite::HistoryStatistics {

QJsonObject makeSampleIdentity(const VtmHistory::Observation& observation,
                               const VtmHistory::Domain& domain,
                               const QJsonObject& source,
                               const QString& variableId);

// Summarize a frozen simple-history result manifest without materializing its
// observations. All returned counts and integer values use decimal strings.
QJsonObject summarize(const QJsonObject& manifest, const QJsonObject& columns,
                      const QString& queryId,
                      qint64 fromNs, qint64 toExclusiveNs,
                      const QStringList& variableIds, const QString& valueMode,
                      const std::atomic_bool& cancellation);

}
