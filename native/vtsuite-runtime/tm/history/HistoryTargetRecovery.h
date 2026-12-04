#pragma once
#include "HistoryQuery.h"
#include "TelemetryTypes.h"
#include <QJsonObject>
#include <QJsonArray>
#include <QVector>

struct HistoryTargetObservation {
    int definitionIndex = -1;
    TelemetryRuntimeValue value;
    QString recordFile, session, source, channel, clockDomain;
    qint64 sequence = 0, receiveNs = 0;
    int logicalFrame = 0;
    quint64 segment = 0;
};

struct HistoryTargetDecoderCheckpoint {
    QString recordFile, session;
    qint64 sequence = 0, receiveNs = 0;
    QString scope; // Query's ordered complete plan definition identity.
    QJsonObject checkpoint; // Existing prior_state / scope_ids / contexts contract.
};

struct HistoryTargetRecoveryResult {
    // Latest actual observations, with the complete final-valid ledger restored.
    QVector<HistoryTargetObservation> observations;
    QVector<HistoryTargetObservation> priorValidObservations;
    QVector<HistoryTargetDecoderCheckpoint> decoderCheckpoints;
    QJsonObject streamBoundaries, lastFrameTimes;
    QJsonObject diagnostics;
    // Versioned, identity-bound complete state used only by the replay target
    // cache. Unlike query decoder checkpoints it also retains observation
    // identities, stream/session boundaries and the final-valid ledger.
    QJsonObject fullStateCheckpoint;
    QJsonArray priorValidCheckpoint;
    qint64 targetNs = 0;
};

class HistoryTargetRecovery final {
public:
    // Worker-local single-target prototype. Uses only the current protocol and
    // original read-only raw packets. It neither creates cache coverage nor
    // takes a live telemetry store. All catalog entries are recovered together.
    static HistoryTargetRecoveryResult recover(const HistoryQueryRequest& fixedRequest,
                                               qint64 targetNs,
                                               const std::atomic_bool& cancel,
                                               const std::function<void(const QString&)>& stageObserver = {},
                                               const QJsonObject& priorFullStateCheckpoint = {});
};
