#pragma once

#include <QJsonObject>
#include <QString>
#include <QVector>
#include <QStringList>

#include <optional>

struct MonitoringCriterion
{
    QString criterionId;
    QString telemetryId;
    QString telemetryName;
    QString telemetryType;
    QString op = QStringLiteral("greater_equal");
    double value = 0.0;
    double lower = 0.0;
    double upper = 0.0;
    QString toleranceMode = QStringLiteral("none");
    double absoluteTolerance = 0.0;
    double relativeTolerance = 0.0;
    QString valueLabel;
    // Quick-add drafts may intentionally omit a target until the user enters it.
    // Legacy criteria without this property are considered configured by the codec.
    bool targetConfigured = true;
    QString valueSource = QStringLiteral("ENGINEERING");
    QString rawTarget;
    QString rawLower;
    QString rawUpper;

    // An empty calculation means the ordinary single-telemetry operand.
    QJsonObject calculation;
    QString counterResetPolicy = QStringLiteral("REBASE");
    int counterWrapBits = 0;
    QString deltaOperator = QStringLiteral("less_equal");

    // STANDARD retains the existing comparison semantics. CHANGE_EVENT observes
    // adjacent valid samples. PLOT_ONLY only binds a stream for charting.
    QString contentType = QStringLiteral("STANDARD");
    std::optional<double> minimumDelta;
    std::optional<qint64> minimumEventIntervalMs;
    // Per-reference semantic protocol fields captured when the profile is bound.
    // Display-only fields such as name and description are intentionally omitted.
    QJsonObject telemetryDefinitionSnapshot;
    QString incrementMode = QStringLiteral("exact");

    QJsonObject expression() const;
    QStringList telemetryIds() const;
};

QString createMonitoringId(const QString& prefix);
QStringList monitoringTelemetryIds(const QJsonObject& expression);
QString monitoringEventClass(const QJsonObject& event);
bool monitoringEventIsNewAlarm(const QJsonObject& event);
bool monitoringEventIsImportant(const QJsonObject& event);
bool monitoringEventNeedsAcknowledgement(const QJsonObject& event);

struct MonitoringTiming
{
    qint64 startDelayMs = 0;
    qint64 continuousSatisfactionMs = 0;
    qint64 abnormalConfirmMs = 0;
    qint64 recoveryConfirmMs = 0;
    std::optional<qint64> maximumDataAgeMs;
};

struct MonitoringBoundaryTiming {
    qint64 delayMs = 0;
    qint64 deadlineMs = -1;
    qint64 holdMs = 0;
    bool configured = false;
};

struct MonitoringRule
{
    QString ruleId;
    QString name;
    QString description;
    bool enabled = true;
    QString severity = QStringLiteral("WARNING");
    QString alarmAction = QStringLiteral("ALARM");
    QString intervalStartType = QStringLiteral("IMMEDIATE");
    qint64 intervalEntryWindowMs = 500;
    QString intervalStartLogic = QStringLiteral("AND");
    QVector<MonitoringCriterion> intervalStartCriteria;
    QString intervalEndType = QStringLiteral("SESSION_END");
    qint64 intervalDurationMs = 50000;
    QString intervalEndLogic = QStringLiteral("AND");
    QVector<MonitoringCriterion> intervalEndCriteria;
    QString requirement = QStringLiteral("REACH");
    bool plotOnly() const { return requirement == QStringLiteral("PLOT_ONLY"); }
    // Read-only compatibility input. New profiles leave this empty; runtime mode
    // is always derived from requirement after codec migration.
    QString usage;
    // Read-only compatibility input. Runtime only honors the legacy REACH+REENTER
    // combination through legacyReachReenter.
    QString repeatPolicy = QStringLiteral("ONCE");
    bool legacyReachReenter = false;
    // UI hint only. Runtime interval behavior comes from the explicit interval fields.
    QString intervalPreset = QStringLiteral("CUSTOM");
    // HOLD keeps its original behavior unless explicitly configured to alarm
    // when the complete assertion group is satisfied.
    QString alarmDirection = QStringLiteral("WHEN_FALSE");
    QString assertionLogic = QStringLiteral("AND");
    QVector<MonitoringCriterion> assertionCriteria;
    MonitoringTiming timing;
    MonitoringBoundaryTiming legacyStartTiming, legacyEndTiming;
    QJsonObject report; // Presentation preferences only, never consulted by the evaluator.
};

QString monitoringRuleUsage(const MonitoringRule& rule);
QString monitoringRuleMode(const MonitoringRule& rule);
bool monitoringRuleRecordsChanges(const MonitoringRule& rule);
QString monitoringRuleIntervalPreset(const MonitoringRule& rule);

struct MonitoringGroup
{
    QString groupId;
    QString name;
    QVector<MonitoringRule> rules;
};

struct MonitoringProfile
{
    struct UpdateReminder
    {
        bool enabled = false;
        double thresholdSeconds = 10.0;
    };
    QString profileId;
    QString name;
    QString description;
    QString version = QStringLiteral("1.0");
    QJsonObject telemetryProtocol;
    QVector<MonitoringGroup> groups;
    QJsonObject metadata;
    UpdateReminder updateReminder;
};

struct MonitoringUpdateReminder
{
    int telemetryIndex = -1;
    QString telemetryId;
    QString telemetryName;
    qint64 elapsedMs = 0;
    QStringList ruleIds;
};

enum class MonitoringSessionState
{
    Stopped,
    Running,
    Paused
};

enum class MonitoringRuleState
{
    Inactive,
    AwaitingSatisfaction,
    Passed,
    Failed,
    IntervalEnded,
    Normal,
    ViolationPending,
    ViolationLogged,
    Alarm,
    Prompt,
    EventActive,
    RecoveryPending,
    Indeterminate,
    Paused,
    Stopped
};

struct MonitoringSession
{
    QString sessionId;
    QString profileId;
    QString startedAtUtc;
    MonitoringSessionState state = MonitoringSessionState::Stopped;
    qint64 activeElapsedMs = 0;
};

struct MonitoringEvent
{
    QString eventId;
    QString profileId;
    QString sessionId;
    QString monitorId;
    QString groupId;
    QString ruleName;
    QString kind;
    QString severity;
    QString alarmAction;
    QString eventClass = QStringLiteral("EVENT");
    QString occurredAtUtc;
    QString observedAtUtc;
    QString confirmedAtUtc;
    QString recordedAtUtc;
    QString cycleId;
    quint64 cycleIndex = 0;
    QString startedAtUtc;
    QString recoveredAtUtc;
    QString relatedEventId;
    bool acknowledged = false;
    bool active = false;
    QJsonObject evidence;

    QJsonObject toJsonObject() const;
};

inline QString monitoringSessionStateText(MonitoringSessionState state)
{
    switch (state) {
    case MonitoringSessionState::Stopped: return QStringLiteral("STOPPED");
    case MonitoringSessionState::Running: return QStringLiteral("RUNNING");
    case MonitoringSessionState::Paused: return QStringLiteral("PAUSED");
    }
    return QStringLiteral("STOPPED");
}

inline QString monitoringRuleStateText(MonitoringRuleState state)
{
    switch (state) {
    case MonitoringRuleState::Inactive: return QStringLiteral("INACTIVE");
    case MonitoringRuleState::AwaitingSatisfaction: return QStringLiteral("AWAITING_SATISFACTION");
    case MonitoringRuleState::Passed: return QStringLiteral("PASSED");
    case MonitoringRuleState::Failed: return QStringLiteral("FAILED");
    case MonitoringRuleState::IntervalEnded: return QStringLiteral("INTERVAL_ENDED");
    case MonitoringRuleState::Normal: return QStringLiteral("NORMAL");
    case MonitoringRuleState::ViolationPending: return QStringLiteral("VIOLATION_PENDING");
    case MonitoringRuleState::ViolationLogged: return QStringLiteral("VIOLATION_LOGGED");
    case MonitoringRuleState::Alarm: return QStringLiteral("ALARM");
    case MonitoringRuleState::Prompt: return QStringLiteral("PROMPT");
    case MonitoringRuleState::EventActive: return QStringLiteral("EVENT_ACTIVE");
    case MonitoringRuleState::RecoveryPending: return QStringLiteral("RECOVERY_PENDING");
    case MonitoringRuleState::Indeterminate: return QStringLiteral("INDETERMINATE");
    case MonitoringRuleState::Paused: return QStringLiteral("PAUSED");
    case MonitoringRuleState::Stopped: return QStringLiteral("STOPPED");
    }
    return QStringLiteral("INDETERMINATE");
}

inline QString monitoringSessionDisplayName(MonitoringSessionState state)
{
    switch (state) {
    case MonitoringSessionState::Stopped: return QStringLiteral("未运行");
    case MonitoringSessionState::Running: return QStringLiteral("运行中");
    case MonitoringSessionState::Paused: return QStringLiteral("已暂停");
    }
    return QStringLiteral("未运行");
}

inline QString monitoringRuleStateDisplayName(MonitoringRuleState state)
{
    switch (state) {
    case MonitoringRuleState::Inactive: return QStringLiteral("未生效");
    case MonitoringRuleState::AwaitingSatisfaction: return QStringLiteral("等待判读");
    case MonitoringRuleState::Passed: return QStringLiteral("通过");
    case MonitoringRuleState::Failed: return QStringLiteral("失败");
    case MonitoringRuleState::IntervalEnded: return QStringLiteral("区间结束");
    case MonitoringRuleState::Normal: return QStringLiteral("正常");
    case MonitoringRuleState::ViolationPending: return QStringLiteral("异常确认中");
    case MonitoringRuleState::ViolationLogged: return QStringLiteral("仅记录违规");
    case MonitoringRuleState::Alarm: return QStringLiteral("告警");
    case MonitoringRuleState::Prompt: return QStringLiteral("提示");
    case MonitoringRuleState::EventActive: return QStringLiteral("事件进行中");
    case MonitoringRuleState::RecoveryPending: return QStringLiteral("恢复确认中");
    case MonitoringRuleState::Indeterminate: return QStringLiteral("无法判定");
    case MonitoringRuleState::Paused: return QStringLiteral("已暂停");
    case MonitoringRuleState::Stopped: return QStringLiteral("已停止");
    }
    return QStringLiteral("无法判定");
}

struct MonitoringRuleSnapshot
{
    QString ruleId;
    QString groupId;
    QString mode;
    // Compatibility-derived view for consumers being migrated to mode.
    QString usage;
    QString repeatPolicy = QStringLiteral("ONCE");
    QString intervalPreset = QStringLiteral("CUSTOM");
    MonitoringRuleState state = MonitoringRuleState::Inactive;
    bool intervalStarted = false;
    bool intervalEnded = false;
    bool requirementSatisfied = false;
    QString startTruth = QStringLiteral("INDETERMINATE");
    QString endTruth = QStringLiteral("INDETERMINATE");
    QString assertionTruth = QStringLiteral("INDETERMINATE");
    QString alarmDirection = QStringLiteral("WHEN_FALSE");
    QString abnormalTruth = QStringLiteral("INDETERMINATE");
    QString indeterminateReason;
    QString indeterminateReasonText;
    QString cycleId;
    quint64 cycleIndex = 0;
    QString cycleEnteredAtUtc;
    QString cycleEndedAtUtc;
    QString cycleEndReason;
    QString cycleResult;
    bool waitingForRearm = false;
    QJsonObject cycleEvidence;
    qint64 intervalElapsedMs = 0;
    qint64 intervalRemainingMs = -1;
    bool activeAlarm = false;
    bool activeEvent = false;
    bool acknowledged = false;
    QString alarmEventId;
    QJsonObject latestEvidence;
};
