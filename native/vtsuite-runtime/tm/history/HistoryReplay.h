#pragma once
#include "HistoryQuery.h"
#include "core/TelemetryStore.h"
#include "HistoryTargetRecovery.h"
#include "history/simple/Observation.h"
#include <QJsonArray>
#include <QHash>
#include <QSet>
#include <QMap>
#include <functional>

struct HistoryReplayPosition {
    // Travels with queued/copy results so a closing page cannot release its
    // process allocation reservation before consumers finish using the state.
    std::shared_ptr<void> resourceOwner;
    QJsonArray samples;
    // Only observations crossed by this accepted forward advance; random seek
    // recovery is state, never a source of plot history.
    QJsonArray traversedSamples;
    QJsonArray traversedGaps;
    qint64 timeNs = 0;
    qint64 samplesRead = 0;
    bool gap = false;
    bool incremental = false;
    QString moveIntent;
    QJsonObject streamBoundaries;
    QJsonObject lastFrameTimes;
    QSet<QString> resetStreams;
    QJsonObject diagnostics;
    QVector<HistoryTargetObservation> recoveredObservations;
};

enum class HistoryReplayMoveIntent { StepForward, StepBackward, Playback, Jump };

// Worker-owned rolling observations and complete block-entry states. A prepared
// block is reusable in either direction without decoding or inverse formulas.
class HistoryReplayCursor {
public:
    HistoryReplayCursor(HistoryQueryRequest request, QString samplesFile, QString replayFile,
                        std::shared_ptr<VtmHistory::ReplayDecodeState> initialState = {});
    ~HistoryReplayCursor();
    HistoryReplayPosition seek(const QString& timeline, qint64 timeNs, const std::atomic_bool& cancel);
    HistoryReplayPosition advance(qint64 timeNs, const std::atomic_bool& cancel);
    HistoryReplayPosition move(const QString& timeline, qint64 timeNs, HistoryReplayMoveIntent intent, const std::atomic_bool& cancel);
    void setWorkingSetBudget(qint64 bytes);
    void setStageObserver(std::function<void(const QString&)> observer);
    void setPlotTelemetryIds(const QSet<QString>& ids);
    void prefetch(const std::atomic_bool& cancel,bool coveredOnly=false,
                  const std::function<void(qint64,qint64)>& rangeReady = {});
    QJsonObject diagnostics() const;
private:
    HistoryReplayPosition moveBlock(const QString& timeline, qint64 time, HistoryReplayMoveIntent intent,
                                    const std::atomic_bool& cancel);
    struct State;
    std::unique_ptr<State> state_;
};

// A replay cache belongs to one fixed QueryRequest; no live store or transport
// is accepted by this interface. All functions run on the caller's worker.
class HistoryReplay {
public:
    static QJsonObject prepareInitial(const HistoryQueryRequest& fixedRequest,
                                     const QString& samplesFile, const std::atomic_bool& cancel,
                                     std::shared_ptr<VtmHistory::ReplayDecodeState>* initialState = nullptr,
                                     const std::function<void(const QJsonObject&)>& progress = {});
    static HistoryQueryRequest initialRequest(const HistoryQueryRequest& fixedRequest);
    static QJsonObject build(const QString& samplesFile, const QString& replayFile,
                             const QString& timeBasis, const std::atomic_bool& cancel,
                             const QJsonArray& recordedGaps = {},
                             std::optional<qint64> selectedFrom = {},
                             std::optional<qint64> selectedTo = {},
                             const QJsonArray& fixedBounds = {});
    static HistoryReplayPosition seek(const QString& replayFile, const QString& timeline,
                                      qint64 timeNs, const std::atomic_bool& cancel,
                                      const VtmHistory::ReplayDecodeState* initialState = nullptr);
    static HistoryReplayPosition advance(const QString& replayFile, const QString& timeline,
                                         qint64 currentNs, qint64 nextNs,
                                         const std::atomic_bool& cancel,
                                         const VtmHistory::ReplayDecodeState* initialState = nullptr);
    static QJsonObject ensureWindow(const HistoryQueryRequest& fixedRequest,
                                   const QString& samplesFile, const QString& replayFile,
                                   qint64 fromNs, qint64 toNs, const std::atomic_bool& cancel,
                                   bool allowPreparation=true,HistoryQueryPlanCache* reusablePlan=nullptr,
                                   const std::function<void(const QJsonObject&)>& diagnosticProgress = {},
                                   VtmHistory::ReplayDecodeState* replayState = nullptr);
    static QJsonObject prepareInterval(const HistoryQueryRequest& fixedRequest,
                                      const QString& samplesFile, const QString& replayFile,
                                      const std::atomic_bool& cancel,
                                      const std::function<void(const QJsonObject&)>& diagnosticProgress = {},
                                      HistoryQueryPlanCache* reusablePlan = nullptr);
    static QJsonObject ensureState(const HistoryQueryRequest& fixedRequest,
                                  const QString& samplesFile, const QString& replayFile,
                                  qint64 targetNs, const std::atomic_bool& cancel,
                                  const std::function<void(const QString&)>& stageObserver = {},
                                  VtmHistory::ReplayDecodeState* replayState = nullptr);
    static QJsonObject prepareCheckpoint(const HistoryQueryRequest& fixedRequest,qint64 targetNs,
                                         const std::atomic_bool& cancel,
                                         const std::function<void(const QString&)>& stageObserver = {});
    static qint64 baselineStart(qint64 timeNs);
};

class ReplayTelemetryStore {
public:
    TelemetryStore* telemetry() { return &store_; }
    const QJsonArray& samples() const { return samples_; }
    void setProtocol(const std::shared_ptr<HistoryCurrentProtocol>& protocol, quint64 generation);
    static QString referenceForSample(const QJsonObject& sample);
    void restore(const HistoryReplayPosition& position);
    void apply(const HistoryReplayPosition& position);
    void clear();
    const QSet<int>& changedIndices() const { return changedIndices_; }
private:
    TelemetryStore store_;
    std::shared_ptr<HistoryCurrentProtocol> protocol_;
    quint64 protocolGeneration_ = 0;
    QJsonArray samples_;
    QJsonArray catalogSamples_;
    QHash<QString,QJsonObject> streamSamples_;
    QHash<QString,QString> streamBoundaries_;
    QHash<QString,QSet<QString>> streamKeys_;
    QHash<int,QSet<QString>> indexKeys_;
    QMap<qint64,QSet<int>> expiry_;
    QHash<int,qint64> expiryByIndex_;
    QSet<int> validIndices_, changedIndices_, canonicalRawIndices_;
};
