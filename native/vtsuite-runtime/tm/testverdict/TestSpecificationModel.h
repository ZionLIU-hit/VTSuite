#pragma once

#include <QJsonObject>
#include <QString>
#include <QVector>

enum class VerdictStatus
{
    Pending, Evaluating, Pass, Fail, Indeterminate, Skipped, NotExecuted, Error
};

enum class TestRunState
{
    Created, Validated, Running, Paused, Completed, Aborted, Error
};

enum class EvaluationMode
{
    FirstValid, AtTime, AtDeadline, Eventually, Continuously, Sequence,
    Never, RisingEdge, FallingEdge
};

inline QString verdictStatusString(VerdictStatus status)
{
    switch (status) {
    case VerdictStatus::Pending: return QStringLiteral("Pending");
    case VerdictStatus::Evaluating: return QStringLiteral("Evaluating");
    case VerdictStatus::Pass: return QStringLiteral("Pass");
    case VerdictStatus::Fail: return QStringLiteral("Fail");
    case VerdictStatus::Indeterminate: return QStringLiteral("Indeterminate");
    case VerdictStatus::Skipped: return QStringLiteral("Skipped");
    case VerdictStatus::NotExecuted: return QStringLiteral("NotExecuted");
    case VerdictStatus::Error: return QStringLiteral("Error");
    }
    return QStringLiteral("Error");
}

// 面向界面的中文名称。英文状态码由 verdictStatusString() 保持稳定，
// 继续用于 JSON 报告、审计记录和 Agent API。
inline QString verdictStatusDisplayName(VerdictStatus status)
{
    switch (status) {
    case VerdictStatus::Pending: return QStringLiteral("待判定");
    case VerdictStatus::Evaluating: return QStringLiteral("判定中");
    case VerdictStatus::Pass: return QStringLiteral("通过");
    case VerdictStatus::Fail: return QStringLiteral("失败");
    case VerdictStatus::Indeterminate: return QStringLiteral("无法判定");
    case VerdictStatus::Skipped: return QStringLiteral("已跳过");
    case VerdictStatus::NotExecuted: return QStringLiteral("未执行");
    case VerdictStatus::Error: return QStringLiteral("错误");
    }
    return QStringLiteral("错误");
}

inline QString testRunStateString(TestRunState state)
{
    switch (state) {
    case TestRunState::Created: return QStringLiteral("Created");
    case TestRunState::Validated: return QStringLiteral("Validated");
    case TestRunState::Running: return QStringLiteral("Running");
    case TestRunState::Paused: return QStringLiteral("Paused");
    case TestRunState::Completed: return QStringLiteral("Completed");
    case TestRunState::Aborted: return QStringLiteral("Aborted");
    case TestRunState::Error: return QStringLiteral("Error");
    }
    return QStringLiteral("Error");
}

inline QString testRunStateDisplayName(TestRunState state)
{
    switch (state) {
    case TestRunState::Created: return QStringLiteral("已创建");
    case TestRunState::Validated: return QStringLiteral("已验证");
    case TestRunState::Running: return QStringLiteral("运行中");
    case TestRunState::Paused: return QStringLiteral("已暂停");
    case TestRunState::Completed: return QStringLiteral("已完成");
    case TestRunState::Aborted: return QStringLiteral("已终止");
    case TestRunState::Error: return QStringLiteral("错误");
    }
    return QStringLiteral("错误");
}

inline QString evaluationModeString(EvaluationMode mode)
{
    switch (mode) {
    case EvaluationMode::FirstValid: return QStringLiteral("first_valid");
    case EvaluationMode::AtTime: return QStringLiteral("at_time");
    case EvaluationMode::AtDeadline: return QStringLiteral("at_deadline");
    case EvaluationMode::Eventually: return QStringLiteral("eventually");
    case EvaluationMode::Continuously: return QStringLiteral("continuously");
    case EvaluationMode::Sequence: return QStringLiteral("sequence");
    case EvaluationMode::Never: return QStringLiteral("never");
    case EvaluationMode::RisingEdge: return QStringLiteral("rising_edge");
    case EvaluationMode::FallingEdge: return QStringLiteral("falling_edge");
    }
    return QStringLiteral("first_valid");
}

inline QString evaluationModeDisplayName(EvaluationMode mode)
{
    switch (mode) {
    case EvaluationMode::FirstValid: return QStringLiteral("首个有效值");
    case EvaluationMode::AtTime: return QStringLiteral("指定时刻");
    case EvaluationMode::AtDeadline: return QStringLiteral("截止时刻");
    case EvaluationMode::Eventually: return QStringLiteral("窗口内至少一次满足");
    case EvaluationMode::Continuously: return QStringLiteral("窗口内持续满足");
    case EvaluationMode::Sequence: return QStringLiteral("依次满足");
    case EvaluationMode::Never: return QStringLiteral("窗口内从不满足");
    case EvaluationMode::RisingEdge: return QStringLiteral("上升沿");
    case EvaluationMode::FallingEdge: return QStringLiteral("下降沿");
    }
    return QStringLiteral("首个有效值");
}

struct TimeWindow
{
    double startSeconds = 0.0;
    double endSeconds = 0.0;
};

struct TimeAnchorDefinition
{
    QString kind = QStringLiteral("TestRunStart");
    QString reference;
    QJsonObject condition;
    double offsetSeconds = 0.0;
};

struct NamedEventDefinition
{
    QString eventId;
    QString description;
    QJsonObject condition;
    QString edge = QStringLiteral("rising");
    bool confirmed = false;
};

// A process monitor is independent from the sequential step rules.  VTM owns
// its activation and assertion evaluation for the complete test lifetime.
// The wire shape deliberately mirrors the specification contract:
// activation.mode is ALWAYS or TELEMETRY_CONDITION and assertion.condition is
// the executable expression.
struct ProcessMonitorActivation
{
    QString mode = QStringLiteral("ALWAYS");
    QJsonObject condition;
};

enum class ProcessMonitorState
{
    Inactive,
    Active,
    Violated
};

inline QString processMonitorStateString(ProcessMonitorState state)
{
    switch (state) {
    case ProcessMonitorState::Inactive: return QStringLiteral("INACTIVE");
    case ProcessMonitorState::Active: return QStringLiteral("ACTIVE");
    case ProcessMonitorState::Violated: return QStringLiteral("VIOLATED");
    }
    return QStringLiteral("INACTIVE");
}

struct ProcessMonitorRule
{
    QString monitorId;
    QString name;
    ProcessMonitorActivation activation;
    QJsonObject assertion;
    QString violationAction = QStringLiteral("ABORT_TEST");
    bool confirmed = false;

    QJsonObject condition() const
    {
        return assertion.contains(QStringLiteral("condition"))
            ? assertion.value(QStringLiteral("condition")).toObject() : assertion;
    }
};

struct VerdictRule
{
    QString ruleId;
    QString description;
    QString originalExpectedResult;
    QString timeAnchor = QStringLiteral("TestRunStart");
    QString anchorReference;
    QJsonObject anchorCondition;
    double anchorOffsetSeconds = 0.0;
    EvaluationMode evaluationMode = EvaluationMode::FirstValid;
    TimeWindow window;
    QJsonObject expression;
    QString missingDataPolicy = QStringLiteral("Indeterminate");
    QString severity = QStringLiteral("Error");
    QString alarmPolicy = QStringLiteral("fail_immediate");
    double evidenceBeforeSeconds = 5.0;
    double evidenceAfterSeconds = 5.0;
    // Optional stability requirement for eventually-style rules.  A value of
    // zero preserves the historical "one satisfying sample is enough"
    // behavior; positive values require one uninterrupted true interval.
    qint64 stableForMs = 0;
    bool confirmed = false;
};

// 测试步骤的执行意图。Word 中的“指令/操作/预期结果”不再作为唯一的
// 运行语义，编辑器和运行监视器都使用这个稳定的步骤类型。
enum class TestStepType
{
    Command,
    Wait,
    Verdict,
    Delay,
    End
};

inline QString testStepTypeString(TestStepType type)
{
    switch (type) {
    case TestStepType::Command: return QStringLiteral("COMMAND");
    case TestStepType::Wait: return QStringLiteral("WAIT");
    case TestStepType::Verdict: return QStringLiteral("VERDICT");
    case TestStepType::Delay: return QStringLiteral("DELAY");
    case TestStepType::End: return QStringLiteral("END");
    }
    return QStringLiteral("COMMAND");
}

inline QString testStepTypeDisplayName(TestStepType type)
{
    switch (type) {
    case TestStepType::Command: return QStringLiteral("指令");
    case TestStepType::Wait: return QStringLiteral("等待");
    case TestStepType::Verdict: return QStringLiteral("判读");
    case TestStepType::Delay: return QStringLiteral("延时");
    case TestStepType::End: return QStringLiteral("结束");
    }
    return QStringLiteral("指令");
}

inline bool parseTestStepType(const QString& value, TestStepType* type)
{
    const QString normalized = value.trimmed().toUpper();
    if (normalized == QStringLiteral("COMMAND")) {
        if (type) *type = TestStepType::Command;
    } else if (normalized == QStringLiteral("WAIT")) {
        if (type) *type = TestStepType::Wait;
    } else if (normalized == QStringLiteral("VERDICT")) {
        if (type) *type = TestStepType::Verdict;
    } else if (normalized == QStringLiteral("DELAY")) {
        if (type) *type = TestStepType::Delay;
    } else if (normalized == QStringLiteral("END")) {
        if (type) *type = TestStepType::End;
    } else {
        return false;
    }
    return true;
}

enum class CommandGateState { Inactive, Waiting, Ready, Blocked, Invalid };

inline QString commandGateStateString(CommandGateState state)
{
    switch (state) {
    case CommandGateState::Inactive: return QStringLiteral("INACTIVE");
    case CommandGateState::Waiting: return QStringLiteral("WAITING");
    case CommandGateState::Ready: return QStringLiteral("READY");
    case CommandGateState::Blocked: return QStringLiteral("BLOCKED");
    case CommandGateState::Invalid: return QStringLiteral("INVALID");
    }
    return QStringLiteral("INVALID");
}

struct CommandGate
{
    QString gateId;
    QString description;
    QString originalText;
    QJsonObject expression;
    qint64 stableForMs = 0;
    bool confirmed = false;
};

struct TestStep
{
    QString stepId;
    TestStepType type = TestStepType::Command;
    QJsonObject parameters;
    double timeoutSeconds = 0.0;
    QString starTimeText;
    QString relativeTimeText;
    QString commandText;
    QString operationText;
    QString expectedResultText;
    double fluctuationToleranceSeconds = 0.0;
    TimeAnchorDefinition trigger;
    QVector<VerdictRule> rules;
    QVector<CommandGate> commandGates;
};

enum class TestStepStatus
{
    Pending,
    Running,
    Pass,
    Fail,
    Indeterminate,
    Skipped,
    Error
};

inline QString testStepStatusString(TestStepStatus status)
{
    switch (status) {
    case TestStepStatus::Pending: return QStringLiteral("Pending");
    case TestStepStatus::Running: return QStringLiteral("Running");
    case TestStepStatus::Pass: return QStringLiteral("Pass");
    case TestStepStatus::Fail: return QStringLiteral("Fail");
    case TestStepStatus::Indeterminate: return QStringLiteral("Indeterminate");
    case TestStepStatus::Skipped: return QStringLiteral("Skipped");
    case TestStepStatus::Error: return QStringLiteral("Error");
    }
    return QStringLiteral("Error");
}

inline QString testStepStatusDisplayName(TestStepStatus status)
{
    switch (status) {
    case TestStepStatus::Pending: return QStringLiteral("待执行");
    case TestStepStatus::Running: return QStringLiteral("执行中");
    case TestStepStatus::Pass: return QStringLiteral("通过");
    case TestStepStatus::Fail: return QStringLiteral("失败");
    case TestStepStatus::Indeterminate: return QStringLiteral("无法判定");
    case TestStepStatus::Skipped: return QStringLiteral("已跳过");
    case TestStepStatus::Error: return QStringLiteral("错误");
    }
    return QStringLiteral("错误");
}

struct TestStepResult
{
    QString testCaseId;
    QString stepId;
    TestStepType type = TestStepType::Command;
    TestStepStatus status = TestStepStatus::Pending;
    double startedAtSeconds = 0.0;
    double completedAtSeconds = 0.0;
    QString message;
};

struct TestCase
{
    QString caseId;
    QString name;
    QString description;
    QVector<TestStep> steps;
};

struct TestSpecification
{
    QString specificationId;
    QString name;
    QString version;
    QString sourceDocument;
    QString t0TelemetryId = QStringLiteral("TMK0001");
    double commandExecutionDelaySeconds = 0.0;
    bool confirmed = false;
    QVector<NamedEventDefinition> namedEvents;
    QVector<ProcessMonitorRule> monitorRules;
    QVector<TestCase> testCases;
};

struct RuleResult
{
    QString testCaseId;
    QString stepId;
    QString ruleId;
    QString description;
    VerdictStatus status = VerdictStatus::Pending;
    qint64 evaluatedAtNs = 0;
    double elapsedSeconds = 0.0;
    double anchorElapsedSeconds = 0.0;
    QJsonObject evidence;
    QString message;
};
