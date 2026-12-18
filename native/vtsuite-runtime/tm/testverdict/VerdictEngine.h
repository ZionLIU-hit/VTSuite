#pragma once

#include <functional>

#include "EvidenceStore.h"
#include "RelativeVerdict.h"
#include "TestAlarmManager.h"
#include "TestSpecificationModel.h"

#include <QElapsedTimer>
#include <QHash>
#include <QMap>
#include <QObject>
#include <QSet>
#include <optional>

class VerdictEngine : public QObject
{
    Q_OBJECT
public:
    explicit VerdictEngine(const TelemetryStore* store, QObject* parent = nullptr);

    bool validate(const TestSpecification& specification, QString* error) const;
    // Reuse the same expression evaluator for non-blocking Agent criterion
    // sessions; this never mutates a running verdict engine.
    static QString evaluateScalarValue(double value, const QJsonObject& expression);
    static QJsonObject evaluateExpressionForStore(const TelemetryStore* store,
                                                  const QJsonObject& expression);
    using TestingPacketId = std::function<QString(const QString& sourceId, const QString& packetId)>;
    static QJsonObject validateTestingCriterion(const TelemetryStore& store,
                                                const QJsonObject& criterion,
                                                const TestingPacketId& packetId = {});
    static QJsonObject evaluateTestingCriterion(const TelemetryStore& store,
                                                const QJsonObject& criterion,
                                                const QJsonObject& context = {},
                                                const TestingPacketId& packetId = {});
    static QJsonObject captureTestingBaseline(const TelemetryStore& store,
                                              const QJsonArray& criteria,
                                              qint64 beforeReceiveNs = 0,
                                              const TestingPacketId& packetId = {});
    bool start(const TestSpecification& specification, QString* error);
    bool pause(QString* error);
    bool resume(QString* error);
    bool abort(QString* error);
    // Capture the current valid sample immediately before a VTP command is
    // sent.  The baseline is attached to every DELTA rule for this step and
    // is then consumed by the normal telemetry-batch evaluator.
    bool captureCommandBaseline(const QString& stepId, QJsonObject* result = nullptr,
                                QString* error = nullptr);
    // Establish the VTM-side telemetry sequence watermark after the owning
    // VTC call has explicitly returned sent=true.  Samples observed before
    // this event cannot satisfy a relative expectation.
    bool markCommandSent(const QString& stepId, QJsonObject* result = nullptr,
                         QString* error = nullptr);
    void applyBatch(const TelemetryBatch& batch);
    void setProtocolContext(const QString& name, const QString& version)
    { protocolName_ = name; protocolVersion_ = version; }

    TestRunState state() const { return state_; }
    QString testRunId() const { return testRunId_; }
    QString startedAt() const { return startedAt_; }
    QString protocolName() const { return protocolName_; }
    QString protocolVersion() const { return protocolVersion_; }
    double validDataRatio() const
    { return observedSamples_ == 0 ? 0.0 : static_cast<double>(validSamples_) / observedSamples_; }
    QVector<RuleResult> results() const;
    QVector<TestStepResult> stepResults() const;
    QJsonArray resultsJson() const;
    QJsonArray stepResultsJson() const;
    // Process monitors are evaluated by VTM alongside the sequential rule
    // engine.  They are exposed as a separate collection so clients do not
    // mistake a monitor violation for an ordinary expected-result rule.
    QJsonArray processMonitorStatesJson() const;
    QJsonArray monitorStatesJson() const { return processMonitorStatesJson(); }
    QString currentStepId() const;
    QJsonArray failures() const { return failures_; }
    void setDebugStatus(const QJsonObject& status) { debugStatus_ = status; }
    QJsonObject debugStatus() const { return debugStatus_; }
    bool evidenceCollectionComplete() const;
    QJsonArray alarms() const { return alarmManager_.alarms(); }
    QJsonArray commandGatesJson() const;
    std::optional<QJsonObject> commandGateJson(const QString& gateId) const;
    bool acknowledgeAlarm(const QString& alarmId, const QString& actor)
    { return alarmManager_.acknowledge(alarmId, actor); }
    const TestSpecification& specification() const { return specification_; }

signals:
    void stateChanged(TestRunState state);
    void stepResultChanged(const QString& stepId, TestStepStatus status);
    void ruleResultChanged(const QString& ruleId, VerdictStatus status);
    void monitorStateChanged(const QString& monitorId, ProcessMonitorState state);
    void monitorViolation(const QString& monitorId, const QJsonObject& evidence);
    void alarmCreated(const QString& ruleId);

private:
    enum class Truth { False, True, Indeterminate };
    struct RuntimeRule {
        struct RelativeLeaf {
            QJsonObject expression;
            std::optional<RelativeBaseline> baseline;
            bool commandSent = false;
            quint64 sentSequence = 0;
            qint64 sentTimestampNs = 0;
            bool matched = false;
            QJsonObject evidence;
        };

        QString testCaseId;
        QString stepId;
        int runtimeIndex = -1;
        int stepRuntimeIndex = -1;
        double fluctuationToleranceSeconds = 0.0;
        VerdictRule rule;
        QStringList dependencies;
        RuleResult result;
        bool anchorResolved = false;
        double anchorElapsedSeconds = 0.0;
        bool deadlineScheduled = false;
        qint64 failureTimestampNs = 0;
        bool failureEvidenceComplete = true;
        bool sawValid = false;
        bool sawInvalid = false;
        qint64 firstSatisfiedTimestampNs = 0;
        qint64 continuousSatisfiedStartNs = 0;
        double longestContinuousSatisfiedSeconds = 0.0;
        std::optional<double> failureCandidateStartSeconds;
        std::optional<bool> previousTruth;
        int sequenceIndex = 0;
        std::optional<RelativeBaseline> relativeBaseline;
        bool commandSent = false;
        quint64 sentSequence = 0;
        qint64 sentTimestampNs = 0;
        // A single expected condition may contain several relative leaves
        // (for example two counter_increment criteria plus an equality).
        // Keep independent baseline/waterline state for each leaf while
        // retaining the legacy first-leaf fields above for compatibility.
        QVector<RelativeLeaf> relativeLeaves;
        QHash<QString, qint64> criterionSatisfiedSinceNs;
    };

    struct RuntimeStep {
        QString testCaseId;
        QString stepId;
        TestStepType type = TestStepType::Command;
        double timeoutSeconds = 0.0;
        TimeAnchorDefinition trigger;
        QVector<int> ruleIndices;
        std::optional<double> startedAtSeconds;
        std::optional<double> completedAtSeconds;
        TestStepStatus status = TestStepStatus::Pending;
        QString message;
    };

    struct RuntimeEvent {
        NamedEventDefinition definition;
        QStringList dependencies;
        std::optional<bool> previousTruth;
        std::optional<double> firedAtSeconds;
    };

    struct RuntimeGate {
        QString testCaseId;
        QString stepId;
        CommandGate gate;
        QStringList dependencies;
        CommandGateState state = CommandGateState::Inactive;
        qint64 satisfiedSinceNs = 0;
        qint64 evaluatedAtNs = 0;
        QHash<QString, qint64> criterionSatisfiedSinceNs;
        QJsonObject evidence;
        QString message;
    };

    struct RuntimeProcessMonitor {
        ProcessMonitorRule rule;
        QStringList dependencies;
        // Each monitor owns its own stability clocks.  They must not share
        // the sequential rule clocks because monitor groups live for the
        // whole test run and may use AND/OR independently.
        QHash<QString, qint64> criterionSatisfiedSinceNs;
        ProcessMonitorState state = ProcessMonitorState::Inactive;
        qint64 evaluatedAtNs = 0;
        qint64 activatedAtNs = 0;
        qint64 violationTimestampNs = 0;
        QString currentStepId;
        QJsonObject evidence;
        QString message;
    };

    Truth evaluateExpression(const QJsonObject& expression) const;
    static Truth evaluateScalar(double value, const QJsonObject& expression);
    Truth evaluateStableExpression(const QJsonObject& expression, qint64 timestampNs,
                                   QHash<QString, qint64>* stableSince,
                                   const QString& path, QJsonArray* evidence) const;
    bool validateExpressionAgainstProtocol(const QJsonObject& expression,
                                           const QString& ownerId, QString* error) const;
    void updateClockAnchorsAndEvents(const TelemetryBatch& batch, double elapsedSeconds);
    void resolveStepStarts(double elapsedSeconds);
    void expireStepTimeouts(double elapsedSeconds, qint64 timestampNs);
    void resolveRuleAnchors(double elapsedSeconds, QSet<int>* newlyResolved);
    void updateStepCompletions(double elapsedSeconds);
    std::optional<double> baseAnchorTime(const QString& kind, const QString& reference,
                                         int currentStepIndex) const;
    int previousStepIndex(int stepIndex) const;
    void evaluateRule(RuntimeRule& runtime, double relativeElapsedSeconds,
                      qint64 timestampNs);
    void evaluateRelativeRule(RuntimeRule& runtime, double relativeElapsedSeconds,
                              qint64 timestampNs);
    bool finishFailureAfterTolerance(RuntimeRule& runtime, qint64 timestampNs,
                                     double elapsedSeconds, const QString& message);
    void clearFailureCandidate(RuntimeRule& runtime);
    void evaluateGates(qint64 timestampNs);
    QJsonObject gateJson(const RuntimeGate& runtime) const;
    void evaluateProcessMonitors(qint64 timestampNs);
    QJsonObject processMonitorJson(const RuntimeProcessMonitor& runtime) const;
    QJsonObject processMonitorEvidence(const RuntimeProcessMonitor& runtime,
                                       qint64 timestampNs,
                                       const QJsonObject& activationEvidence,
                                       const QJsonObject& assertionEvidence) const;
    void handleProcessMonitorViolation(RuntimeProcessMonitor& runtime, qint64 timestampNs,
                                       const QJsonObject& evidence);
    void finishRule(RuntimeRule& runtime, VerdictStatus status, qint64 timestampNs,
                    double elapsedSeconds, const QString& message);
    QJsonObject currentEvidence(const RuntimeRule& runtime, qint64 timestampNs) const;
    void recordEvidenceForBatch(const TelemetryBatch& batch);
    void refreshFailureEvidence(qint64 currentTimestampNs);
    bool allRulesTerminal() const;
    double elapsedSeconds() const;
    void setState(TestRunState state);
    void setStepStatus(RuntimeStep& step, TestStepStatus status, const QString& message);

    const TelemetryStore* store_;
    TestSpecification specification_;
    QVector<RuntimeRule> rules_;
    QVector<RuntimeStep> steps_;
    QVector<RuntimeEvent> events_;
    QVector<RuntimeGate> gates_;
    QVector<RuntimeProcessMonitor> processMonitors_;
    QHash<QString, int> gateIndexById_;
    QHash<QString, int> stepIndexById_;
    QHash<QString, int> eventIndexById_;
    QHash<int, QVector<int>> rulesByTelemetryIndex_;
    QVector<int> rulesWithoutDependencies_;
    QMap<double, QVector<int>> deadlineSchedule_;
    QSet<int> trackedTelemetryIndices_;
    QHash<int, QStringList> trackedReferencesByTelemetryIndex_;
    std::optional<double> t0ElapsedSeconds_;
    std::optional<double> firstValidTelemetryElapsedSeconds_;
    QElapsedTimer clock_;
    double elapsedBeforePause_ = 0.0;
    TestRunState state_ = TestRunState::Created;
    QString testRunId_;
    QString startedAt_;
    QString protocolName_;
    QString protocolVersion_;
    quint64 observedSamples_ = 0;
    quint64 validSamples_ = 0;
    EvidenceStore evidenceStore_;
    TestAlarmManager alarmManager_;
    QJsonArray failures_;
    QJsonObject debugStatus_{{QStringLiteral("state"), QStringLiteral("NONE")},
                             {QStringLiteral("case_id"), QString{}},
                             {QStringLiteral("message"), QString{}},
                             {QStringLiteral("result_ref"), QString{}}};
};
