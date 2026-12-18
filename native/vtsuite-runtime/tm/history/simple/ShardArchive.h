#pragma once

#include <QSet>
#include <QSqlDatabase>

namespace VtmHistory {

// Both connections belong to the archive worker. The sealed input is immutable.
// Rollback leaves the entire hot shard readable and eligible for another attempt.
void archiveSealedShard(QSqlDatabase& hot,QSqlDatabase& cold,qint64 shardId,
                        qint64 firstSequence,qint64 lastSequence,
                        const QSet<qint64>& states,qint64 expectedSamples);

} // namespace VtmHistory
