#pragma once

#include "MonitoringProfile.h"
#include "MonitoringProfileStore.h"
#include "testverdict/TelemetryCalculation.h"

#include <QElapsedTimer>
#include <QObject>
#include <QTimer>
#include <functional>

#include <QHash>
#include <QSet>

class TelemetryStore;
struct TelemetryBatch;

class MonitoringRuntime final : public QObject
{
    Q_OBJECT
public:
    MonitoringRuntime(const TelemetryStore* telemetry,
                      MonitoringProfileStore* profileStore,
                      QObject* parent = nullptr);

    MonitoringSessionState sessionState() const { return sessionState_; }
    const MonitoringProfile& profile() const { return profile_; }
    QString sessionId() const { return sessionId_; }
    QString startedAt() const { return startedAt_; }
    MonitoringSession currentSession() const;
    QJsonObject completionPolicy() const;
    QJsonObject eventArchiveStatus() const;
    QString persistenceFailureEventId() const { return persistenceFailureEventId_; }
    qint64 elapsedMs() const;
    QJsonArray events() const { return events_; }
    QVector<MonitoringRuleSnapshot> snapshots() const;
    int activeAlarmCount() const;
    QVector<MonitoringUpdateReminder> updateReminders() const;
    QList<int> updateReminderTelemetryIndices() const { return reminderEntries_.keys(); }
    quint64 lastEvaluatedRuleCount() const { return lastEvaluatedRuleCount_; }
    quint64 totalEvaluatedRuleCount() const { return totalEvaluatedRuleCount_; }
    void resetEvaluationStats() { lastEvaluatedRuleCount_ = 0; totalEvaluatedRuleCount_ = 0; }

    bool start(const MonitoringProfile& profile, QString* error = nullptr,
               const QJsonObject& completionPolicy = {});
    // A test-owned session executes finite intervals once. Standalone monitoring
    // retains its normal rearm lifecycle; explicit legacy repeats remain supported.
    void setEmbeddedTestSession(bool embedded) { embeddedTestSession_ = embedded; }
    void setEventContext(const QJsonObject& context) { eventContext_ = context; }
    void setEventContextProvider(std::function<QJsonObject()> provider)
    { eventContextProvider_ = provider; }
    bool signalStepsCompleted(QString* error = nullptr);
    bool allRulesCompleted() const;
    bool pause(QString* error = nullptr);
    bool resume(QString* error = nullptr);
    bool stop(QString* error = nullptr);
    bool finishTestSession(const QString& reason, QString* error);
    bool complete(const QString& reason, QString* error = nullptr);
    bool completedNormally() const { return completedNormally_; }
    QString completionReason() const { return completionReason_; }
    bool acknowledge(const QString& alarmEventId, QString* error = nullptr);
    void evaluateNow();
    // Call synchronously after TelemetryManager applies the complete effective
    // batch, before a later batch can replace its values in TelemetryStore.
    void evaluateAppliedBatch(const TelemetryBatch& batch);

signals:
    void sessionStateChanged(MonitoringSessionState state);
    void ruleStateChanged(const QString& ruleId, MonitoringRuleState state);
    void eventRecorded(const QJsonObject& event);
    void persistenceError(const QString& message);
    void snapshotChanged();

private:
    struct RuleClock
    {
        QString groupId;
        MonitoringRuleState state = MonitoringRuleState::Inactive;
        bool startConditionLatched = false;
        bool intervalStarted = false;
        bool intervalEnded = false;
        bool requirementSatisfied = false;
        bool sawDeterminateAssertion = false;
        bool hadConfirmedAlarm = false;
        QString holdResult() const {
            if (hadConfirmedAlarm) return QStringLiteral("FAIL");
            return sawDeterminateAssertion ? QStringLiteral("PASS") : QStringLiteral("INDETERMINATE");
        }
        bool waitingForRearm = false;
        bool alarmOpen = false;
        bool notifyActive = false;
        bool acknowledged = false;
        bool eventOpen = false;
        bool rearmSawEndCondition = false;
        QString startTruth = QStringLiteral("INDETERMINATE");
        QString endTruth = QStringLiteral("INDETERMINATE");
        QString assertionTruth = QStringLiteral("INDETERMINATE");
        QString lastRecordedAssertionTruth = QStringLiteral("INDETERMINATE");
        QString abnormalTruth = QStringLiteral("INDETERMINATE");
        QString indeterminateReason;
        QString cycleId;
        quint64 cycleIndex = 0;
        QString cycleStartObservedAtUtc;
        QString cycleEnteredAtUtc;
        QString cycleEndedAtUtc;
        QString cycleEndReason;
        QString cycleResult;
        QString cycleStartEventId;
        QString activeEventId;
        QString alarmEventId;
        struct SampleBaseline {
            quint64 sequence = 0;
            double value = 0;
            qint64 timestampNs = 0;
            QString context;
        };
        struct IncrementBaseline {
            quint64 sequence;
            quint64 raw;
            qint64 timestampNs;
            QString context;
        };
        QHash<QString, IncrementBaseline> increments;
        QHash<QString, SampleBaseline> counterBaselines;
        QHash<QString, QJsonObject> counterDetails;
        QHash<QString, SampleBaseline> enumBaselines;
        QHash<QString, qint64> changeEventLastRecordedAtNs;
        QHash<QString, quint64> entrySequences;
        QString entryContext;
        qint64 entrySinceMs = -1;
        QHash<QString, quint64> triggerSequences;
        qint64 startConditionReachedAtMs = -1;
        qint64 startConditionObservedAtUtcMs = 0;
        qint64 intervalStartedAtMs = -1;
        qint64 intervalDurationMs = -1;
        qint64 continuousSinceMs = -1;
        qint64 startBoundarySinceMs = -1;
        qint64 endBoundarySinceMs = -1;
        qint64 abnormalSinceMs = -1;
        qint64 recoverySinceMs = -1;
        qint64 abnormalObservedAtUtcMs = 0;
        qint64 recoveryObservedAtUtcMs = 0;
        QJsonObject abnormalObservedEvidence;
        QJsonObject recoveryObservedEvidence;
        QJsonObject cycleEvidence;
        QJsonObject evidence;
    };

    qint64 activeClockMs() const;
    void evaluateRule(const MonitoringRule& rule, RuleClock* clock, qint64 nowMs);
    QString expressionState(const QJsonObject& expression,
                            const MonitoringRule& rule) const;
    TelemetryCalculationResult calculationValue(const MonitoringCriterion& criterion) const;
    void captureIncrements(const MonitoringRule& rule, RuleClock* clock,
                           const QVector<MonitoringCriterion>& criteria, qint64 nowUtcMs) const;
    QString evaluateCriteria(const MonitoringRule& rule,
                             const QVector<MonitoringCriterion>& criteria,
                             const QString& logic, qint64 nowUtcMs,
                             const RuleClock* clock, bool requirePostStart,
                             QJsonObject* details) const;
    void recordValueChanges(const MonitoringRule& rule, RuleClock* clock,
                            qint64 nowUtcMs);
    bool criteriaAreFresh(const MonitoringRule& rule,
                          const QVector<MonitoringCriterion>& criteria,
                          qint64 nowUtcMs, const RuleClock* clock,
                          bool requirePostStart, QJsonObject* details) const;
    QJsonObject evidenceFor(const MonitoringRule& rule, const QString& truth,
                            const QString& startTruth, const QString& endTruth,
                            bool intervalStarted, bool intervalEnded,
                            const QJsonObject& timing = {},
                            const QString& indeterminateReason = {},
                            quint64 cycleIndex = 0,
                            const QString& cycleId = {}) const;
    void setRuleState(const QString& ruleId, RuleClock* clock,
                      MonitoringRuleState state);
    QString recordEvent(const QString& kind, const MonitoringRule* rule,
                        const RuleClock* clock, const QJsonObject& evidence,
                        const QString& relatedEventId = {},
                        const QString& observedAtUtc = {},
                        const QString& confirmedAtUtc = {},
                        const QString& cycleId = {}, quint64 cycleIndex = 0);
    QString recordFailure(const MonitoringRule& rule, const RuleClock* clock,
                          const QJsonObject& evidence);
    void loadEvents(const QString& profileId);
    void configureUpdateReminder();
    bool refreshUpdateReminder();
    void evaluateRules(const QSet<int>* changedIndices, bool publishSnapshot);
    void evaluateRuleIds(const QSet<QString>* ruleIds, bool publishSnapshot);
    void evaluateTimedRules();
    void configureRuleDependencies();
    void beginCycle(const MonitoringRule& rule, RuleClock* clock,
                    qint64 nowMs, const QString& observedAtUtc);
    void finishCycle(const MonitoringRule& rule, RuleClock* clock,
                     const QString& result, const QString& reason,
                     const QJsonObject& evidence,
                     const QString& observedAtUtc = {},
                     const QString& confirmedAtUtc = {});
    QString criteriaReason(const QJsonObject& details) const;
    QString utcFromNanoseconds(qint64 timestampNs) const;
    qint64 latestCriteriaTimestampNs(const QVector<MonitoringCriterion>& criteria) const;
    bool ruleIsTimeDependent(const MonitoringRule& rule) const;
    void evaluateCompletionPolicy();
    bool closeSession(bool normalCompletion, const QString& reason,
                      QString* error);
    void syncUpdateReminderEvents(const QVector<MonitoringUpdateReminder>& current);
    void closeUpdateReminderEvents(const QString& reason);

    struct ReminderRuleDependencies { QSet<int> waiting; QSet<int> active; };
    struct ReminderEntry { qint64 activatedAtNs = 0; QSet<QString> ruleIds; bool notApplicable = false; };
    struct ActiveUpdateReminderEvent {
        QString eventId;
        int telemetryIndex = -1;
        QString ruleId;
    };
    QHash<QString, ReminderRuleDependencies> reminderRules_;
    QHash<int, ReminderEntry> reminderEntries_;
    QHash<QString, ActiveUpdateReminderEvent> activeUpdateReminderEvents_;
    bool reminderDependenciesDirty_ = false;
    QString reminderSignature_;
    QHash<int, QSet<QString>> reverseRuleDependencies_;
    QHash<QString, const MonitoringRule*> rulesById_;
    QSet<QString> timeDependentRuleIds_;
    quint64 lastEvaluatedRuleCount_ = 0;
    quint64 totalEvaluatedRuleCount_ = 0;

    const TelemetryStore* telemetry_ = nullptr;
    MonitoringProfileStore* profileStore_ = nullptr;
    QTimer timer_;
    QElapsedTimer clock_;
    qint64 pausedAtMs_ = 0;
    qint64 accumulatedPauseMs_ = 0;
    MonitoringSessionState sessionState_ = MonitoringSessionState::Stopped;
    MonitoringProfile profile_;
    QJsonObject eventContext_;
    std::function<QJsonObject()> eventContextProvider_;
    QString persistenceFailureEventId_;
    QString persistenceError_;
    QString sessionId_;
    QString startedAt_;
    QHash<QString, RuleClock> ruleClocks_;
    bool snapshotDirty_ = false;
    bool embeddedTestSession_ = false;
    bool stepsCompleted_ = false;
    QString completionMode_ = QStringLiteral("SESSION_END");
    QString completionRuleId_;
    QString completionReason_;
    qint64 completionDurationMs_ = 0;
    qint64 stepsCompletedAtMs_ = -1;
    int completionUnresolvedRuleCount_ = 0;
    bool completedNormally_ = false;
    QJsonArray events_;
    QHash<QString, quint64> sessionStartSequences_;
    struct CalculationCache {
        QVector<quint64> sequences;
        QString context;
        TelemetryCalculationResult result;
    };
    mutable QHash<QString, CalculationCache> calculationCache_;
};
