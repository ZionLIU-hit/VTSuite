#pragma once

#include "Observation.h"

#include <QSqlDatabase>
#include <QVector>
#include <atomic>

namespace VtmHistory::StateTransitionIndex {

struct ObservationBlockUpdate {
    qint64 variableKey=0,blockIndex=0;
    QVector<Observation> observations;
};

class Writer final {
public:
    static bool enableForNewRecording(QSqlDatabase& db,bool newObservationSchema,
        const QVector<Variable>& variables,QString* diagnostic);

    // Caller holds the observation append transaction. Values and identities
    // are read only from committed or same-transaction stored V3 blocks.
    static StateIndexWriteStats append(QSqlDatabase& db,
        const QVector<ObservationBlockUpdate>& blocks,const std::atomic_bool& cancel);

    // Rebuild only an already provisioned state-index schema from the
    // persisted typed observation blocks. The caller does not permit legacy
    // schema creation or raw packet re-decoding here.
    static StateIndexWriteStats rebuild(QSqlDatabase& db,const std::atomic_bool& cancel);

    // Called after ordinary observation coverage has been written. It can
    // advance the index watermark, never the other way around.
    static void advanceCoverage(QSqlDatabase& db,const QVector<qint64>& variableKeys,
        Range scanned,qint64 committedRawUpper);
    static void invalidateCoverage(QSqlDatabase& db,const QVector<qint64>& variableKeys,
        const QString& error);
};

class Reader final {
public:
    static StateIndexReadResult read(QSqlDatabase& db,const QString& session,
        const StateIndexReadRequest& request,const std::atomic_bool& cancel);
};

} // namespace VtmHistory::StateTransitionIndex
