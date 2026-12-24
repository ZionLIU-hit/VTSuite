#include "VerdictEngine.h"
#include "TelemetryCalculation.h"
#include "core/TelemetryRawComparison.h"

#include "TestSpecificationJsonCodec.h"
#include "application/ServiceTypes.h"

#include <QDateTime>
#include <QJsonArray>
#include <QJsonDocument>
#include <QSet>
#include <QUuid>
#include <QtMath>
#include <algorithm>
#include <cmath>
#include <functional>
#include <limits>

namespace {
bool terminal(VerdictStatus status)
{
    return status == VerdictStatus::Pass || status == VerdictStatus::Fail
        || status == VerdictStatus::Indeterminate || status == VerdictStatus::Skipped
        || status == VerdictStatus::NotExecuted || status == VerdictStatus::Error;
}

bool approximatelyEqual(double left, double right)
{
    const double scale = qMax(1.0, qMax(qAbs(left), qAbs(right)));
    return qAbs(left - right) <= 1.0e-9 * scale;
}

bool validAnchorKind(const QString& kind)
{
    static const QSet<QString> kinds{
        QStringLiteral("TestRunStart"), QStringLiteral("T0"),
        QStringLiteral("FirstValidTelemetry"), QStringLiteral("StepStarted"),
        QStringLiteral("StepCompleted"), QStringLiteral("TelemetryCondition"),
        QStringLiteral("NamedEvent")};
    return kinds.contains(kind);
}

QString monitorOperatorText(const QString& operation)
{
    const QString op = operation.trimmed().toLower();
    if (op == QStringLiteral("equal") || op == QStringLiteral("enum_equal")) return QStringLiteral("=");
    if (op == QStringLiteral("not_equal") || op == QStringLiteral("enum_not_equal")) return QStringLiteral("≠");
    if (op == QStringLiteral("greater")) return QStringLiteral(">");
    if (op == QStringLiteral("greater_equal")) return QStringLiteral("≥");
    if (op == QStringLiteral("less")) return QStringLiteral("<");
    if (op == QStringLiteral("less_equal")) return QStringLiteral("≤");
    if (op == QStringLiteral("approximately_equal")) return QStringLiteral("≈");
    if (op == QStringLiteral("approximately_not_equal")) return QStringLiteral("≉");
    return operation.trimmed();
}

QString monitorValueText(const QJsonValue& value)
{
    if (value.isUndefined() || value.isNull()) return QStringLiteral("未提供");
    if (value.isBool()) return value.toBool() ? QStringLiteral("true") : QStringLiteral("false");
    if (value.isDouble()) return QString::number(value.toDouble(), 'g', 15);
    if (value.isString()) return value.toString();
    if (value.isArray()) return QString::fromUtf8(
        QJsonDocument(value.toArray()).toJson(QJsonDocument::Compact));
    return QString::fromUtf8(QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact));
}

QJsonObject monitorFirstCriterion(const QJsonObject& condition)
{
    if (condition.contains(QStringLiteral("telemetry_id"))) return condition;
    if (condition.value(QStringLiteral("operand")).isObject()) {
        const QJsonObject nested = monitorFirstCriterion(
            condition.value(QStringLiteral("operand")).toObject());
        if (!nested.isEmpty()) return nested;
    }
    for (const QJsonValue& value : condition.value(QStringLiteral("conditions")).toArray()) {
        const QJsonObject nested = monitorFirstCriterion(value.toObject());
        if (!nested.isEmpty()) return nested;
    }
    for (const QJsonValue& value : condition.value(QStringLiteral("operands")).toArray()) {
        const QJsonObject nested = monitorFirstCriterion(value.toObject());
        if (!nested.isEmpty()) return nested;
    }
    return {};
}

QJsonObject monitorCriterionByTelemetryId(const QJsonObject& condition,
                                          const QString& telemetryId)
{
    if (telemetryId.isEmpty()) return {};
    if (condition.value(QStringLiteral("telemetry_id")).toString()
            .compare(telemetryId, Qt::CaseInsensitive) == 0) return condition;
    if (condition.value(QStringLiteral("operand")).isObject()) {
        const QJsonObject nested = monitorCriterionByTelemetryId(
            condition.value(QStringLiteral("operand")).toObject(), telemetryId);
        if (!nested.isEmpty()) return nested;
    }
    for (const QString& key : {QStringLiteral("conditions"), QStringLiteral("operands")}) {
        for (const QJsonValue& value : condition.value(key).toArray()) {
            const QJsonObject nested = monitorCriterionByTelemetryId(value.toObject(), telemetryId);
            if (!nested.isEmpty()) return nested;
        }
    }
    return {};
}

QJsonObject monitorViolatedCriterion(const QJsonObject& evidence)
{
    const QJsonObject condition = evidence.value(QStringLiteral("assertion_condition")).toObject();
    const QJsonArray stability = evidence.value(QStringLiteral("assertion_evidence")).toObject()
        .value(QStringLiteral("criterion_stability")).toArray();
    for (const QJsonValue& value : stability) {
        const QJsonObject item = value.toObject();
        if (item.value(QStringLiteral("state")).toString().compare(
                QStringLiteral("FALSE"), Qt::CaseInsensitive) != 0) continue;
        const QJsonObject criterion = monitorCriterionByTelemetryId(
            condition, item.value(QStringLiteral("telemetry_id")).toString());
        if (!criterion.isEmpty()) return criterion;
    }
    return monitorFirstCriterion(condition);
}

QString monitorCriterionText(const QJsonObject& evidence)
{
    const QJsonObject criterion = monitorViolatedCriterion(evidence);
    const QString evidenceTelemetryId = evidence.value(QStringLiteral("telemetry_id")).toString().trimmed();
    const QString operation = criterion.value(QStringLiteral("op")).toString().trimmed();
    const QString criterionTelemetryId = criterion.value(QStringLiteral("telemetry_id")).toString().trimmed();
    const QString telemetry = criterionTelemetryId.isEmpty() ? evidenceTelemetryId : criterionTelemetryId;
    const QString symbol = monitorOperatorText(operation);
    const QJsonValue limit = evidence.value(QStringLiteral("limit"));
    const QString right = monitorValueText(limit);
    if (telemetry.isEmpty()) return QStringLiteral("组合条件");
    return operation.isEmpty() ? telemetry
                               : QStringLiteral("%1 %2 %3").arg(telemetry, symbol, right);
}

QJsonValue monitorCurrentValue(const QJsonObject& evidence)
{
    if (evidence.contains(QStringLiteral("actual_value"))
        && !evidence.value(QStringLiteral("actual_value")).isNull()
        && !evidence.value(QStringLiteral("actual_value")).isUndefined())
        return evidence.value(QStringLiteral("actual_value"));
    const QString telemetryId = monitorViolatedCriterion(evidence)
        .value(QStringLiteral("telemetry_id")).toString();
    const QJsonArray actual = evidence.value(QStringLiteral("actual")).toArray();
    for (const QJsonValue& value : actual) {
        const QJsonObject item = value.toObject();
        if ((telemetryId.isEmpty() && actual.size() == 1)
            || item.value(QStringLiteral("id")).toString().compare(
                telemetryId, Qt::CaseInsensitive) == 0)
            return item.value(QStringLiteral("value"));
    }
    return QJsonValue(QJsonValue::Undefined);
}

QString monitorViolationReason(const ProcessMonitorRule& rule, const QJsonObject& evidence,
                               const QString& action)
{
    const QString name = rule.name.trimmed().isEmpty() ? rule.monitorId : rule.name.trimmed();
    const QString actionText = action == QStringLiteral("ALARM")
        ? QStringLiteral("告警，测试继续") : QStringLiteral("立即终止测试");
    return QStringLiteral("过程监视“%1”违规：判据 %2；当前值 %3；动作：%4。")
        .arg(name, monitorCriterionText(evidence),
             monitorValueText(monitorCurrentValue(evidence)), actionText);
}
}

VerdictEngine::VerdictEngine(const TelemetryStore* store, QObject* parent)
    : QObject(parent), store_(store), evidenceStore_(15.0, 1000)
{
    evidenceStore_.setStore(store);
}

QJsonObject VerdictEngine::evaluateExpressionForStore(const TelemetryStore* store,
                                                       const QJsonObject& expression)
{
    if (!store) {
        return {{QStringLiteral("state"), QStringLiteral("INDETERMINATE")},
                {QStringLiteral("matched"), false}};
    }
    VerdictEngine evaluator(store);
    const Truth truth = evaluator.evaluateExpression(expression);
    const QString state = truth == Truth::True ? QStringLiteral("TRUE")
        : truth == Truth::False ? QStringLiteral("FALSE") : QStringLiteral("INDETERMINATE");
    return {{QStringLiteral("state"), state},
            {QStringLiteral("matched"), truth == Truth::True}};
}

bool VerdictEngine::validate(const TestSpecification& specification, QString* error) const
{
    if (!specification.confirmed) {
        if (error) *error = QStringLiteral("只能执行已经人工确认的判读准则。");
        return false;
    }
    if (!std::isfinite(specification.commandExecutionDelaySeconds)
        || specification.commandExecutionDelaySeconds < 0.0) {
        if (error) *error = QStringLiteral("指令执行等待时间必须是非负数。");
        return false;
    }
    int ruleCount = 0;
    int gateCount = 0;
    int monitorCount = 0;
    QSet<QString> eventIds;
    QSet<QString> stepIds;
    QSet<QString> gateIds;
    QSet<QString> monitorIds;
    bool needsT0 = false;
    for (const TestCase& testCase : specification.testCases)
        for (const TestStep& step : testCase.steps) stepIds.insert(step.stepId);
    for (const NamedEventDefinition& event : specification.namedEvents) {
        if (event.eventId.isEmpty() || eventIds.contains(event.eventId) || !event.confirmed) {
            if (error) *error = QStringLiteral("命名事件 ID 为空、重复或未经确认：%1")
                                    .arg(event.eventId);
            return false;
        }
        if (!validateExpressionAgainstProtocol(event.condition, event.eventId, error)) return false;
        eventIds.insert(event.eventId);
    }
    for (const ProcessMonitorRule& monitor : specification.monitorRules) {
        ++monitorCount;
        const QString monitorId = monitor.monitorId.trimmed();
        const QString mode = monitor.activation.mode.trimmed().toUpper();
        const QString action = monitor.violationAction.trimmed().toUpper();
        if (monitorId.isEmpty() || monitor.name.trimmed().isEmpty()
            || monitorIds.contains(monitorId) || gateIds.contains(monitorId)
            || stepIds.contains(monitorId) || eventIds.contains(monitorId)) {
            if (error) *error = QStringLiteral("过程监视 ID/名称为空或重复：%1")
                                    .arg(monitorId);
            return false;
        }
        if (mode != QStringLiteral("ALWAYS")
            && mode != QStringLiteral("TELEMETRY_CONDITION")) {
            if (error) *error = QStringLiteral(
                "过程监视 %1 的 activation.mode 只支持 ALWAYS 或 TELEMETRY_CONDITION。")
                                    .arg(monitorId);
            return false;
        }
        if (mode == QStringLiteral("TELEMETRY_CONDITION")
            && !validateExpressionAgainstProtocol(monitor.activation.condition,
                                                   monitorId, error)) return false;
        const QJsonObject assertionCondition = monitor.condition();
        if (assertionCondition.isEmpty()
            || !validateExpressionAgainstProtocol(assertionCondition, monitorId, error)) {
            if (error && error->isEmpty()) *error = QStringLiteral(
                "过程监视 %1 缺少 assertion.condition。").arg(monitorId);
            return false;
        }
        if (action != QStringLiteral("ALARM")
            && action != QStringLiteral("ABORT_TEST")) {
            if (error) *error = QStringLiteral(
                "过程监视 %1 的 violation_action 只支持 ALARM 或 ABORT_TEST。").arg(monitorId);
            return false;
        }
        monitorIds.insert(monitorId);
    }
    for (const TestCase& testCase : specification.testCases) {
        for (const TestStep& step : testCase.steps) {
            if (!std::isfinite(step.fluctuationToleranceSeconds)
                || step.fluctuationToleranceSeconds < 0.0) {
                if (error) *error = QStringLiteral("步骤 %1 的波动容错窗口非法。")
                                        .arg(step.stepId);
                return false;
            }
            if (!std::isfinite(step.timeoutSeconds) || step.timeoutSeconds < 0.0) {
                if (error) *error = QStringLiteral("步骤 %1 的超时时间非法。")
                                        .arg(step.stepId);
                return false;
            }
            if (!validAnchorKind(step.trigger.kind)) {
                if (error) *error = QStringLiteral("步骤 %1 的触发锚点无效：%2")
                                        .arg(step.stepId, step.trigger.kind);
                return false;
            }
            if (step.trigger.kind == QStringLiteral("T0")) needsT0 = true;
            if (step.trigger.kind == QStringLiteral("NamedEvent")
                && !eventIds.contains(step.trigger.reference)) {
                if (error) *error = QStringLiteral("步骤 %1 引用不存在的命名事件：%2")
                                        .arg(step.stepId, step.trigger.reference);
                return false;
            }
            if ((step.trigger.kind == QStringLiteral("StepStarted")
                 || step.trigger.kind == QStringLiteral("StepCompleted"))
                && !step.trigger.reference.isEmpty()
                && !stepIds.contains(step.trigger.reference)) {
                if (error) *error = QStringLiteral("步骤 %1 引用不存在的步骤：%2")
                                        .arg(step.stepId, step.trigger.reference);
                return false;
            }
            if (step.trigger.kind == QStringLiteral("TelemetryCondition")
                && !validateExpressionAgainstProtocol(step.trigger.condition,
                                                      step.stepId, error)) return false;
            for (const CommandGate& gate : step.commandGates) {
                ++gateCount;
                if (gate.gateId.isEmpty() || gateIds.contains(gate.gateId)
                    || monitorIds.contains(gate.gateId) || !gate.confirmed
                    || gate.stableForMs < 0) {
                    if (error) *error = QStringLiteral("发令条件 %1 未确认或稳定时长非法。")
                                            .arg(gate.gateId);
                    return false;
                }
                if (!validateExpressionAgainstProtocol(gate.expression, gate.gateId, error))
                    return false;
                gateIds.insert(gate.gateId);
            }
            for (const VerdictRule& rule : step.rules) {
                ++ruleCount;
                if (monitorIds.contains(rule.ruleId)) {
                    if (error) *error = QStringLiteral("规则 ID 与过程监视 ID 重复：%1")
                                            .arg(rule.ruleId);
                    return false;
                }
                if (!rule.confirmed) {
                    if (error) *error = QStringLiteral("规则 %1 尚未确认。").arg(rule.ruleId);
                    return false;
                }
                if (rule.window.startSeconds < 0.0
                    || rule.window.endSeconds < rule.window.startSeconds) {
                    if (error) *error = QStringLiteral("规则 %1 的时间窗口非法。").arg(rule.ruleId);
                    return false;
                }
                if (rule.stableForMs < 0) {
                    if (error) *error = QStringLiteral(
                        "规则 %1 的 stable_for_ms 必须是非负整数。")
                                            .arg(rule.ruleId);
                    return false;
                }
                if (rule.evidenceBeforeSeconds < 0.0 || rule.evidenceAfterSeconds < 0.0
                    || rule.evidenceBeforeSeconds + rule.evidenceAfterSeconds > 15.0) {
                    if (error) *error = QStringLiteral(
                        "规则 %1 的证据窗口必须非负且总长度不超过 15 秒。")
                                            .arg(rule.ruleId);
                    return false;
                }
                if (rule.timeAnchor == QStringLiteral("T0")) needsT0 = true;
                if (!validAnchorKind(rule.timeAnchor)) {
                    if (error) *error = QStringLiteral("规则 %1 的时间锚点无效：%2")
                                            .arg(rule.ruleId, rule.timeAnchor);
                    return false;
                }
                if (rule.timeAnchor == QStringLiteral("NamedEvent")
                    && !eventIds.contains(rule.anchorReference)) {
                    if (error) *error = QStringLiteral("规则 %1 引用不存在的命名事件：%2")
                                            .arg(rule.ruleId, rule.anchorReference);
                    return false;
                }
                if ((rule.timeAnchor == QStringLiteral("StepStarted")
                     || rule.timeAnchor == QStringLiteral("StepCompleted"))
                    && !rule.anchorReference.isEmpty()
                    && !stepIds.contains(rule.anchorReference)) {
                    if (error) *error = QStringLiteral("规则 %1 引用不存在的步骤：%2")
                                            .arg(rule.ruleId, rule.anchorReference);
                    return false;
                }
                if (!validateExpressionAgainstProtocol(rule.expression, rule.ruleId, error))
                    return false;
                if (rule.timeAnchor == QStringLiteral("TelemetryCondition")
                    && !validateExpressionAgainstProtocol(rule.anchorCondition,
                                                          rule.ruleId, error)) return false;
            }
        }
    }
    if (needsT0) {
        const int index = store_->indexForId(specification.t0TelemetryId);
        if (index < 0 || !store_->definition(index).enabled) {
            if (error) *error = QStringLiteral("T0 锚点要求已启用的仿真时间遥测：%1")
                                    .arg(specification.t0TelemetryId);
            return false;
        }
    }
    if (ruleCount == 0 && gateCount == 0 && monitorCount == 0) {
        if (error) *error = QStringLiteral("判读准则中没有可执行规则、发令条件或过程监视。");
        return false;
    }
    if (error) error->clear();
    return true;
}

bool VerdictEngine::start(const TestSpecification& specification, QString* error)
{
    if (state_ == TestRunState::Running || state_ == TestRunState::Paused) {
        if (error) *error = QStringLiteral("已有测试运行处于活动状态。");
        return false;
    }
    if (!validate(specification, error)) return false;
    specification_ = specification;
    rules_.clear();
    steps_.clear();
    events_.clear();
    gates_.clear();
    processMonitors_.clear();
    gateIndexById_.clear();
    stepIndexById_.clear();
    eventIndexById_.clear();
    rulesByTelemetryIndex_.clear();
    rulesWithoutDependencies_.clear();
    deadlineSchedule_.clear();
    trackedTelemetryIndices_.clear();
    trackedReferencesByTelemetryIndex_.clear();
    t0ElapsedSeconds_.reset();
    firstValidTelemetryElapsedSeconds_.reset();
    failures_ = {};
    debugStatus_ = {{QStringLiteral("state"), QStringLiteral("NONE")},
                    {QStringLiteral("case_id"), QString{}},
                    {QStringLiteral("message"), QString{}},
                    {QStringLiteral("result_ref"), QString{}}};
    evidenceStore_.clear();
    alarmManager_.clear();
    testRunId_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
    startedAt_ = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    observedSamples_ = 0;
    validSamples_ = 0;
    const auto trackReference = [this](const QString& id) {
        const int telemetryIndex = store_->indexForReference(id);
        if (telemetryIndex < 0) return;
        trackedTelemetryIndices_.insert(telemetryIndex);
        QStringList& references = trackedReferencesByTelemetryIndex_[telemetryIndex];
        if (!references.contains(id)) references.append(id);
    };
    for (const NamedEventDefinition& definition : specification_.namedEvents) {
        RuntimeEvent event;
        event.definition = definition;
        event.dependencies = TestSpecificationJsonCodec::expressionTelemetryIds(
            definition.condition);
        events_.append(std::move(event));
        eventIndexById_.insert(definition.eventId, events_.size() - 1);
        for (const QString& id : events_.last().dependencies) trackReference(id);
    }
    for (const ProcessMonitorRule& definition : specification_.monitorRules) {
        RuntimeProcessMonitor runtime;
        runtime.rule = definition;
        runtime.rule.activation.mode = definition.activation.mode.trimmed().toUpper();
        runtime.rule.violationAction = definition.violationAction.trimmed().toUpper();
        runtime.dependencies = TestSpecificationJsonCodec::expressionTelemetryIds(
            definition.activation.condition);
        for (const QString& id : TestSpecificationJsonCodec::expressionTelemetryIds(
                 definition.condition())) {
            if (!runtime.dependencies.contains(id)) runtime.dependencies.append(id);
        }
        for (const QString& id : runtime.dependencies) trackReference(id);
        if (runtime.rule.activation.mode == QStringLiteral("ALWAYS")) {
            runtime.state = ProcessMonitorState::Active;
            runtime.activatedAtNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
            runtime.message = QStringLiteral("过程监视已生效。");
        } else {
            runtime.state = ProcessMonitorState::Inactive;
            runtime.message = QStringLiteral("等待遥测生效条件。");
        }
        runtime.evidence = {{QStringLiteral("activation_condition"),
                             runtime.rule.activation.condition},
                            {QStringLiteral("assertion"), runtime.rule.assertion},
                            {QStringLiteral("state"),
                             processMonitorStateString(runtime.state)}};
        processMonitors_.append(std::move(runtime));
    }
    for (const TestCase& testCase : specification_.testCases) {
        for (const TestStep& step : testCase.steps) {
            RuntimeStep runtimeStep;
            runtimeStep.testCaseId = testCase.caseId;
            runtimeStep.stepId = step.stepId;
            runtimeStep.type = step.type;
            runtimeStep.timeoutSeconds = step.timeoutSeconds;
            runtimeStep.trigger = step.trigger;
            steps_.append(std::move(runtimeStep));
            const int stepIndex = steps_.size() - 1;
            stepIndexById_.insert(step.stepId, stepIndex);
            for (const QString& id
                 : TestSpecificationJsonCodec::expressionTelemetryIds(step.trigger.condition)) {
                trackReference(id);
            }
            for (const CommandGate& gate : step.commandGates) {
                RuntimeGate runtime;
                runtime.testCaseId = testCase.caseId;
                runtime.stepId = step.stepId;
                runtime.gate = gate;
                runtime.dependencies = TestSpecificationJsonCodec::expressionTelemetryIds(
                    gate.expression);
                runtime.state = CommandGateState::Waiting;
                gateIndexById_.insert(gate.gateId, gates_.size());
                gates_.append(std::move(runtime));
                for (const QString& id : gates_.last().dependencies) trackReference(id);
            }
            for (const VerdictRule& rule : step.rules) {
                RuntimeRule runtime;
                runtime.testCaseId = testCase.caseId;
                runtime.stepId = step.stepId;
                runtime.stepRuntimeIndex = stepIndex;
                runtime.fluctuationToleranceSeconds = step.fluctuationToleranceSeconds;
                runtime.rule = rule;
                for (const QJsonObject& expression
                     : RelativeVerdictEvaluator::relativeLeaves(rule.expression)) {
                    RuntimeRule::RelativeLeaf leaf;
                    leaf.expression = expression;
                    runtime.relativeLeaves.append(std::move(leaf));
                }
                runtime.dependencies = TestSpecificationJsonCodec::expressionTelemetryIds(
                    rule.expression);
                for (const QString& id
                     : TestSpecificationJsonCodec::expressionTelemetryIds(rule.anchorCondition)) {
                    if (!runtime.dependencies.contains(id)) runtime.dependencies.append(id);
                }
                runtime.result.testCaseId = testCase.caseId;
                runtime.result.stepId = step.stepId;
                runtime.result.ruleId = rule.ruleId;
                runtime.result.description = rule.description;
                rules_.append(std::move(runtime));
                const int runtimeIndex = rules_.size() - 1;
                rules_.last().runtimeIndex = runtimeIndex;
                steps_[stepIndex].ruleIndices.append(runtimeIndex);
                if (rules_.last().dependencies.isEmpty()) {
                    rulesWithoutDependencies_.append(runtimeIndex);
                } else {
                    for (const QString& id : rules_.last().dependencies) {
                        const int telemetryIndex = store_->indexForReference(id);
                        rulesByTelemetryIndex_[telemetryIndex].append(runtimeIndex);
                        trackReference(id);
                    }
                }
            }
        }
    }
    elapsedBeforePause_ = 0.0;
    clock_.start();
    setState(TestRunState::Validated);
    setState(TestRunState::Running);
    resolveStepStarts(0.0);
    QSet<int> initiallyResolved;
    resolveRuleAnchors(0.0, &initiallyResolved);
    if (error) error->clear();
    return true;
}

bool VerdictEngine::pause(QString* error)
{
    if (state_ != TestRunState::Running) {
        if (error) *error = QStringLiteral("测试运行不处于 Running 状态。");
        return false;
    }
    elapsedBeforePause_ = elapsedSeconds();
    // 暂停期间没有连续遥测证据；未就绪条件恢复后必须重新累计稳定时长。
    for (RuntimeGate& gate : gates_) {
        if (gate.state == CommandGateState::Ready) continue;
        gate.satisfiedSinceNs = 0;
        gate.state = CommandGateState::Waiting;
        gate.message = QStringLiteral("测试运行暂停，稳定计时已清零。");
    }
    setState(TestRunState::Paused);
    if (error) error->clear();
    return true;
}

bool VerdictEngine::resume(QString* error)
{
    if (state_ != TestRunState::Paused) {
        if (error) *error = QStringLiteral("测试运行不处于 Paused 状态。");
        return false;
    }
    clock_.restart();
    setState(TestRunState::Running);
    if (error) error->clear();
    return true;
}

bool VerdictEngine::abort(QString* error)
{
    if (state_ != TestRunState::Running && state_ != TestRunState::Paused) {
        if (error) *error = QStringLiteral("没有活动测试运行。");
        return false;
    }
    const double elapsed = elapsedSeconds();
    const qint64 timestamp = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    for (RuntimeRule& runtime : rules_) {
        if (terminal(runtime.result.status)) continue;
        const RuntimeStep& step = steps_.at(runtime.stepRuntimeIndex);
        const VerdictStatus status = !step.startedAtSeconds.has_value()
            ? VerdictStatus::Skipped
            : (runtime.result.status == VerdictStatus::Evaluating
                   ? VerdictStatus::Indeterminate : VerdictStatus::NotExecuted);
        finishRule(runtime, status, timestamp, elapsed,
                   status == VerdictStatus::Skipped
                       ? QStringLiteral("测试终止前未进入该步骤。")
                       : (status == VerdictStatus::NotExecuted
                              ? QStringLiteral("测试终止前规则尚未执行。")
                       : QStringLiteral("测试终止时证据不足。")));
    }
    for (RuntimeStep& step : steps_) {
        if (step.completedAtSeconds.has_value()) continue;
        if (!step.startedAtSeconds.has_value()) {
            setStepStatus(step, TestStepStatus::Skipped, QStringLiteral("测试终止前未开始。"));
        } else {
            step.completedAtSeconds = elapsed;
            setStepStatus(step, TestStepStatus::Error, QStringLiteral("测试被操作者终止。"));
        }
    }
    setState(TestRunState::Aborted);
    if (error) error->clear();
    return true;
}

bool VerdictEngine::captureCommandBaseline(const QString& stepId, QJsonObject* result,
                                           QString* error)
{
    if (state_ != TestRunState::Running) {
        if (error) *error = QStringLiteral("只有 Running 状态可以捕获发令前基准。 ");
        return false;
    }
    const QString requestedStep = stepId.trimmed();
    QJsonArray baselines;
    bool found = false;
    const qint64 nowNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    for (RuntimeRule& runtime : rules_) {
        if (runtime.stepId != requestedStep || runtime.relativeLeaves.isEmpty()) continue;
        found = true;
        int leafIndex = 0;
        for (RuntimeRule::RelativeLeaf& leaf : runtime.relativeLeaves) {
            const qint64 maxAgeMs = leaf.expression
                .value(QStringLiteral("max_age_ms")).toInteger(1000);
            RelativeBaseline baseline;
            QString baselineError;
            if (!RelativeVerdictEvaluator::captureBaseline(
                    *store_, leaf.expression.value(QStringLiteral("telemetry_id")).toString(),
                    maxAgeMs, &baseline, &baselineError)) {
                if (error) *error = baselineError;
                return false;
            }
            leaf.baseline = baseline;
            if (!runtime.relativeBaseline.has_value()) runtime.relativeBaseline = baseline;
            baselines.append(QJsonObject{
                {QStringLiteral("rule_id"), runtime.rule.ruleId},
                {QStringLiteral("step_id"), runtime.stepId},
                {QStringLiteral("leaf_index"), leafIndex++},
                {QStringLiteral("telemetry_id"), leaf.expression.value(
                    QStringLiteral("telemetry_id")).toString()},
                {QStringLiteral("baseline_anchor"), QStringLiteral("BeforeCommandSend")},
                {QStringLiteral("baseline_value"), baseline.rawValue},
                {QStringLiteral("baseline_timestamp_ns"), baseline.timestampNs},
                {QStringLiteral("baseline_quality"), dataQualityString(baseline.quality)},
                {QStringLiteral("baseline_sequence"), static_cast<qint64>(baseline.sequence)},
                {QStringLiteral("captured_at_ns"), nowNs}});
        }
    }
    if (!found) {
        if (error) *error = QStringLiteral("步骤 %1 没有 relative 规则。 ").arg(requestedStep);
        return false;
    }
    if (result) *result = {{QStringLiteral("test_run_id"), testRunId_},
                           {QStringLiteral("step_id"), requestedStep},
                           {QStringLiteral("baseline_anchor"), QStringLiteral("BeforeCommandSend")},
                           {QStringLiteral("baselines"), baselines}};
    if (error) error->clear();
    return true;
}

bool VerdictEngine::markCommandSent(const QString& stepId, QJsonObject* result,
                                    QString* error)
{
    if (state_ != TestRunState::Running) {
        if (error) *error = QStringLiteral("只有 Running 状态可以标记 command sent。 ");
        return false;
    }
    const QString requestedStep = stepId.trimmed();
    QJsonArray marks;
    bool found = false;
    for (RuntimeRule& runtime : rules_) {
        if (runtime.stepId != requestedStep || runtime.relativeLeaves.isEmpty()) continue;
        found = true;
        int leafIndex = 0;
        for (RuntimeRule::RelativeLeaf& leaf : runtime.relativeLeaves) {
            if (!leaf.baseline.has_value()) {
                if (error) *error = QStringLiteral("步骤 %1 尚未捕获 BeforeCommandSend 基准。 ")
                    .arg(requestedStep);
                return false;
            }
            const QString telemetryId = leaf.expression
                .value(QStringLiteral("telemetry_id")).toString().trimmed();
            RelativeSample current;
            current.telemetryId = telemetryId;
            if (!store_->referenceValue(telemetryId, &current.engineeringValue,
                                        &current.rawValue, &current.quality,
                                        &current.sourceTimestampNs,
                                        &current.receiveTimestampNs, &current.sequence)) {
                if (error) *error = QStringLiteral("无法读取 command-sent 水位：%1。 ")
                    .arg(telemetryId);
                return false;
            }
            leaf.commandSent = true;
            leaf.sentSequence = current.sequence;
            leaf.sentTimestampNs = current.sourceTimestampNs > 0
                ? current.sourceTimestampNs : current.receiveTimestampNs;
            if (!runtime.commandSent) {
                runtime.commandSent = true;
                runtime.sentSequence = leaf.sentSequence;
                runtime.sentTimestampNs = leaf.sentTimestampNs;
            }
            marks.append(QJsonObject{
                {QStringLiteral("rule_id"), runtime.rule.ruleId},
                {QStringLiteral("step_id"), runtime.stepId},
                {QStringLiteral("leaf_index"), leafIndex++},
                {QStringLiteral("telemetry_id"), telemetryId},
                {QStringLiteral("command_sent"), true},
                {QStringLiteral("sent_sequence"), static_cast<qint64>(leaf.sentSequence)},
                {QStringLiteral("sent_timestamp_ns"), leaf.sentTimestampNs}});
        }
    }
    if (!found) {
        if (error) *error = QStringLiteral("步骤 %1 没有 relative 规则。 ").arg(requestedStep);
        return false;
    }
    if (result) *result = {{QStringLiteral("test_run_id"), testRunId_},
                           {QStringLiteral("step_id"), requestedStep},
                           {QStringLiteral("marks"), marks}};
    if (error) error->clear();
    return true;
}

void VerdictEngine::applyBatch(const TelemetryBatch& batch)
{
    const qint64 timestamp = batch.timestampNs != 0
        ? batch.timestampNs : QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    if (state_ != TestRunState::Running) {
        if (state_ == TestRunState::Completed || state_ == TestRunState::Aborted) {
            recordEvidenceForBatch(batch);
            refreshFailureEvidence(timestamp);
        }
        return;
    }
    const double elapsed = elapsedSeconds();
    QSet<int> changedIndices;
    for (const TelemetryUpdate& update : batch.updates) changedIndices.insert(update.telemetryIndex);
    QStringList changedTrackedIds;
    for (int telemetryIndex : changedIndices) {
        if (trackedTelemetryIndices_.contains(telemetryIndex)) {
            for (const QString& reference
                 : trackedReferencesByTelemetryIndex_.value(telemetryIndex)) {
                if (!changedTrackedIds.contains(reference)) changedTrackedIds.append(reference);
                double value = 0.0;
                DataQuality quality = DataQuality::Invalid;
                quint64 sequence = 0;
                if (store_->referenceValue(reference, &value, nullptr, &quality,
                                            nullptr, nullptr, &sequence)) {
                    ++observedSamples_;
                    if (quality == DataQuality::Valid && sequence > 0) ++validSamples_;
                }
            }
        }
    }
    evidenceStore_.record(changedTrackedIds);
    refreshFailureEvidence(timestamp);
    // Process monitors are owned by VTM and run before any sequential gate or
    // expected-result evaluation.  ABORT_TEST stops the run immediately;
    // ALARM records the violation and lets later rules observe the batch.
    evaluateProcessMonitors(timestamp);
    if (state_ != TestRunState::Running) return;
    updateClockAnchorsAndEvents(batch, elapsed);
    evaluateGates(timestamp);
    resolveStepStarts(elapsed);
    expireStepTimeouts(elapsed, timestamp);
    QSet<int> affectedRules;
    for (int telemetryIndex : changedIndices) {
        const auto it = rulesByTelemetryIndex_.constFind(telemetryIndex);
        if (it == rulesByTelemetryIndex_.constEnd()) continue;
        for (int ruleIndex : it.value()) affectedRules.insert(ruleIndex);
    }
    for (int ruleIndex : rulesWithoutDependencies_) affectedRules.insert(ruleIndex);
    QSet<int> newlyResolved;
    resolveRuleAnchors(elapsed, &newlyResolved);
    affectedRules.unite(newlyResolved);
    while (!deadlineSchedule_.isEmpty() && deadlineSchedule_.firstKey() <= elapsed) {
        const QVector<int> due = deadlineSchedule_.take(deadlineSchedule_.firstKey());
        for (int ruleIndex : due) affectedRules.insert(ruleIndex);
    }
    for (int ruleIndex : affectedRules) {
        RuntimeRule& runtime = rules_[ruleIndex];
        if (terminal(runtime.result.status) || !runtime.anchorResolved) continue;
        const double relativeElapsed = elapsed - runtime.anchorElapsedSeconds;
        evaluateRule(runtime, relativeElapsed, timestamp);
    }
    updateStepCompletions(elapsed);
    resolveStepStarts(elapsed);
    resolveRuleAnchors(elapsed, nullptr);
    // 含发令条件的 run 是与 VTController 同步的长生命周期运行：即使全部 gate
    // READY 也保持 Running，确保拉取端有机会消费粘滞状态；由操作者显式 abort 结束。
    if (gates_.isEmpty() && allRulesTerminal()) setState(TestRunState::Completed);
}

void VerdictEngine::expireStepTimeouts(double elapsed, qint64 timestamp)
{
    for (RuntimeStep& step : steps_) {
        if (step.timeoutSeconds <= 0.0 || !step.startedAtSeconds.has_value()
            || step.completedAtSeconds.has_value()
            || elapsed + 1.0e-9 < *step.startedAtSeconds + step.timeoutSeconds) {
            continue;
        }
        step.message = QStringLiteral("步骤执行超时（超过 %1 秒）。")
                           .arg(step.timeoutSeconds, 0, 'f', 3);
        for (const int ruleIndex : step.ruleIndices) {
            RuntimeRule& runtime = rules_[ruleIndex];
            if (terminal(runtime.result.status)) continue;
            finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                       step.message);
        }
    }
}

QJsonObject VerdictEngine::processMonitorEvidence(
    const RuntimeProcessMonitor& runtime, qint64 timestamp,
    const QJsonObject& activationEvidence,
    const QJsonObject& assertionEvidence) const
{
    QJsonArray actual;
    for (const QString& id : runtime.dependencies) {
        double engineering = 0.0;
        double raw = 0.0;
        DataQuality quality = DataQuality::Invalid;
        qint64 sourceTimestamp = 0;
        qint64 receiveTimestamp = 0;
        quint64 sequence = 0;
        if (!store_->referenceValue(id, &engineering, &raw, &quality,
                                    &sourceTimestamp, &receiveTimestamp, &sequence)) {
            actual.append(QJsonObject{{QStringLiteral("id"), id},
                                      {QStringLiteral("quality"),
                                       dataQualityString(DataQuality::Invalid)},
                                      {QStringLiteral("value"), QJsonValue(QJsonValue::Null)},
                                      {QStringLiteral("raw_value"), QJsonValue(QJsonValue::Null)},
                                      {QStringLiteral("sequence"), 0}});
            continue;
        }
        QJsonObject value{{QStringLiteral("id"), id},
                          {QStringLiteral("value"), engineering},
                          {QStringLiteral("raw_value"), raw},
                          {QStringLiteral("quality"), dataQualityString(quality)},
                          {QStringLiteral("source_timestamp_ns"), sourceTimestamp},
                          {QStringLiteral("receive_timestamp_ns"), receiveTimestamp},
                          {QStringLiteral("sequence"), static_cast<qint64>(sequence)}};
        const int index = store_->indexForReference(id);
        if (index >= 0) {
            const TelemetryRuntimeValue& runtimeValue = store_->runtimeValue(index);
            value.insert(QStringLiteral("raw_hex"), QString::fromLatin1(
                runtimeValue.rawBytes.toHex().toUpper()));
            value.insert(QStringLiteral("source_raw_hex"), QString::fromLatin1(
                runtimeValue.sourceRawBytes.toHex().toUpper()));
        }
        actual.append(value);
    }

    const QString currentStep = currentStepId();
    QString currentStepStatus;
    for (const RuntimeStep& step : steps_) {
        if (step.stepId == currentStep) {
            currentStepStatus = testStepStatusString(step.status);
            break;
        }
    }
    const QJsonObject assertionCondition = runtime.rule.condition();
    const QJsonValue limit = assertionCondition.contains(QStringLiteral("value"))
        ? assertionCondition.value(QStringLiteral("value"))
        : QJsonValue(assertionCondition);
    QJsonObject evidence{
        {QStringLiteral("monitor_id"), runtime.rule.monitorId},
        {QStringLiteral("monitor_name"), runtime.rule.name},
        {QStringLiteral("telemetry_id"), runtime.dependencies.size() == 1
             ? QJsonValue(runtime.dependencies.first()) : QJsonValue(QJsonValue::Undefined)},
        {QStringLiteral("telemetry_ids"), QJsonArray::fromStringList(runtime.dependencies)},
        {QStringLiteral("limit"), limit},
        {QStringLiteral("assertion_condition"), assertionCondition},
        {QStringLiteral("actual"), actual},
        {QStringLiteral("actual_value"), actual.size() == 1
             ? actual.first().toObject().value(QStringLiteral("value"))
             : QJsonValue(QJsonValue::Undefined)},
        {QStringLiteral("timestamp_ns"), timestamp},
        {QStringLiteral("timestamp"), QDateTime::fromMSecsSinceEpoch(
             timestamp / 1000000LL, Qt::UTC).toString(Qt::ISODateWithMs)},
        {QStringLiteral("current_step"), currentStep},
        {QStringLiteral("current_step_status"), currentStepStatus},
        {QStringLiteral("command_state"), currentStepStatus},
        {QStringLiteral("activation_condition"), runtime.rule.activation.condition},
        {QStringLiteral("activation_evidence"), activationEvidence},
        {QStringLiteral("assertion"), runtime.rule.assertion},
        {QStringLiteral("assertion_evidence"), assertionEvidence},
        {QStringLiteral("violation_action"), runtime.rule.violationAction}};
    return evidence;
}

void VerdictEngine::handleProcessMonitorViolation(RuntimeProcessMonitor& runtime,
                                                  qint64 timestamp,
                                                  const QJsonObject& evidence)
{
    runtime.state = ProcessMonitorState::Violated;
    runtime.violationTimestampNs = timestamp;
    const QString action = runtime.rule.violationAction.trimmed().toUpper().isEmpty()
        ? QStringLiteral("ABORT_TEST") : runtime.rule.violationAction.trimmed().toUpper();
    QJsonObject recordedEvidence = evidence;
    const QJsonObject violatedCriterion = monitorViolatedCriterion(evidence);
    recordedEvidence.insert(QStringLiteral("violation_action"), action);
    recordedEvidence.insert(QStringLiteral("criterion"), violatedCriterion);
    if (!violatedCriterion.value(QStringLiteral("telemetry_id")).toString().isEmpty())
        recordedEvidence.insert(QStringLiteral("telemetry_id"),
                                violatedCriterion.value(QStringLiteral("telemetry_id")));
    recordedEvidence.insert(QStringLiteral("criterion_text"), monitorCriterionText(evidence));
    recordedEvidence.insert(QStringLiteral("current_value"), monitorCurrentValue(evidence));
    const QString reason = monitorViolationReason(runtime.rule, recordedEvidence, action);
    recordedEvidence.insert(QStringLiteral("reason"), reason);
    runtime.evidence = recordedEvidence;
    runtime.message = reason;
    const bool shouldAbort = action != QStringLiteral("ALARM");
    if (shouldAbort) {
        const QJsonObject failure{
            {QStringLiteral("test_run_id"), testRunId_},
            {QStringLiteral("failure_type"), QStringLiteral("PROCESS_MONITOR_VIOLATION")},
            {QStringLiteral("monitor_id"), runtime.rule.monitorId},
            {QStringLiteral("monitor_name"), runtime.rule.name},
            {QStringLiteral("rule_id"), runtime.rule.monitorId},
            {QStringLiteral("step_id"), currentStepId()},
            {QStringLiteral("severity"), QStringLiteral("Critical")},
            {QStringLiteral("violation_action"), action},
            {QStringLiteral("failure_timestamp_ns"), timestamp},
            {QStringLiteral("evidence"), recordedEvidence},
            {QStringLiteral("activation_condition"), runtime.rule.activation.condition},
            {QStringLiteral("assertion"), runtime.rule.assertion}};
        failures_.append(failure);
    }
    const QString severity = shouldAbort ? QStringLiteral("Critical") : QStringLiteral("Warning");
    if (alarmManager_.createOnce(testRunId_, {}, currentStepId(), runtime.rule.monitorId,
                                 severity, runtime.message, timestamp, recordedEvidence)) {
        emit alarmCreated(runtime.rule.monitorId);
    }
    emit monitorStateChanged(runtime.rule.monitorId, runtime.state);
    emit monitorViolation(runtime.rule.monitorId, recordedEvidence);
    if (shouldAbort) {
        QString ignored;
        abort(&ignored);
    }
}

void VerdictEngine::evaluateProcessMonitors(qint64 timestamp)
{
    for (RuntimeProcessMonitor& runtime : processMonitors_) {
        if (runtime.state == ProcessMonitorState::Violated) continue;
        runtime.evaluatedAtNs = timestamp;
        runtime.currentStepId = currentStepId();
        const QString mode = runtime.rule.activation.mode.trimmed().toUpper();
        const Truth activationTruth = mode == QStringLiteral("ALWAYS")
            ? Truth::True : evaluateExpression(runtime.rule.activation.condition);
        const QJsonObject activationEvidence{
            {QStringLiteral("mode"), mode},
            {QStringLiteral("condition"), runtime.rule.activation.condition},
            {QStringLiteral("state"), activationTruth == Truth::True
                 ? QStringLiteral("TRUE")
                 : activationTruth == Truth::False
                     ? QStringLiteral("FALSE") : QStringLiteral("INDETERMINATE")},
            {QStringLiteral("evaluated_at_ns"), timestamp}};
        if (activationTruth != Truth::True) {
            runtime.criterionSatisfiedSinceNs.clear();
            if (runtime.state != ProcessMonitorState::Inactive) {
                runtime.state = ProcessMonitorState::Inactive;
                emit monitorStateChanged(runtime.rule.monitorId, runtime.state);
            }
            runtime.message = activationTruth == Truth::False
                ? QStringLiteral("遥测生效条件未满足。")
                : QStringLiteral("遥测生效条件暂时无法判定。" );
            runtime.evidence = processMonitorEvidence(
                runtime, timestamp, activationEvidence, QJsonObject{
                    {QStringLiteral("state"), QStringLiteral("NOT_EVALUATED")}});
            continue;
        }

        if (runtime.state == ProcessMonitorState::Inactive) {
            runtime.state = ProcessMonitorState::Active;
            runtime.activatedAtNs = timestamp;
            emit monitorStateChanged(runtime.rule.monitorId, runtime.state);
        }
        // Keep the instantaneous truth as the safety decision: a leaf that
        // is true but still inside its stable_for_ms window is WAITING, not a
        // violation.  The stable evaluator is used in parallel only to retain
        // per-leaf stability evidence for the monitor UI and audit record.
        QJsonArray criterionStability;
        const Truth stableTruth = evaluateStableExpression(
            runtime.rule.condition(), timestamp, &runtime.criterionSatisfiedSinceNs,
            QStringLiteral("root"), &criterionStability);
        const Truth assertionTruth = evaluateExpression(runtime.rule.condition());
        const QString stableState = stableTruth == Truth::True
            ? QStringLiteral("TRUE")
            : assertionTruth == Truth::False
                ? QStringLiteral("FALSE")
                : stableTruth == Truth::Indeterminate
                    ? QStringLiteral("INDETERMINATE") : QStringLiteral("WAITING");
        const QJsonObject assertionEvidence{
            {QStringLiteral("condition"), runtime.rule.condition()},
            {QStringLiteral("state"), assertionTruth == Truth::True
                 ? QStringLiteral("TRUE")
                 : assertionTruth == Truth::False
                     ? QStringLiteral("FALSE") : QStringLiteral("INDETERMINATE")},
            {QStringLiteral("stable_state"), stableState},
            {QStringLiteral("criterion_stability"), criterionStability},
            {QStringLiteral("evaluated_at_ns"), timestamp}};
        runtime.evidence = processMonitorEvidence(
            runtime, timestamp, activationEvidence, assertionEvidence);
        if (assertionTruth == Truth::False) {
            handleProcessMonitorViolation(runtime, timestamp, runtime.evidence);
            if (state_ != TestRunState::Running) return;
            continue;
        }
        runtime.message = assertionTruth == Truth::True
            ? QStringLiteral("过程监视持续满足。")
            : QStringLiteral("过程监视等待有效遥测样本。" );
    }
}

void VerdictEngine::evaluateGates(qint64 timestamp)
{
    for (RuntimeGate& runtime : gates_) {
        if (runtime.state == CommandGateState::Ready) continue; // 同一 run 内粘滞。
        runtime.evaluatedAtNs = timestamp;
        QJsonArray criterionEvidence;
        const Truth truth = evaluateStableExpression(
            runtime.gate.expression, timestamp,
            &runtime.criterionSatisfiedSinceNs, QStringLiteral("root"),
            &criterionEvidence);
        if (truth == Truth::Indeterminate) {
            runtime.state = CommandGateState::Invalid;
            runtime.satisfiedSinceNs = 0;
            runtime.message = QStringLiteral("遥测缺失、质量无效或表达式不可判定。");
            runtime.evidence = {{QStringLiteral("expected"), runtime.gate.expression},
                                {QStringLiteral("criterion_stability"), criterionEvidence}};
            continue;
        }
        if (truth == Truth::False) {
            runtime.state = CommandGateState::Waiting;
            runtime.satisfiedSinceNs = 0;
            runtime.message = QStringLiteral("发令条件尚未满足。");
            runtime.evidence = {{QStringLiteral("expected"), runtime.gate.expression},
                                {QStringLiteral("criterion_stability"), criterionEvidence}};
            continue;
        }
        if (runtime.satisfiedSinceNs <= 0) runtime.satisfiedSinceNs = timestamp;
        const qint64 stableMs = qMax<qint64>(0, (timestamp - runtime.satisfiedSinceNs) / 1000000LL);
        runtime.evidence = {{QStringLiteral("expected"), runtime.gate.expression},
                            {QStringLiteral("criterion_stability"), criterionEvidence},
                            {QStringLiteral("stable_elapsed_ms"), stableMs}};
        if (stableMs >= runtime.gate.stableForMs) {
            runtime.state = CommandGateState::Ready;
            runtime.message = QStringLiteral("条件已连续满足 %1 ms。")
                                  .arg(runtime.gate.stableForMs);
        } else {
            runtime.state = CommandGateState::Waiting;
            runtime.message = QStringLiteral("条件已满足，等待稳定时长 %1/%2 ms。")
                                  .arg(stableMs).arg(runtime.gate.stableForMs);
        }
    }
}

QJsonObject VerdictEngine::processMonitorJson(
    const RuntimeProcessMonitor& runtime) const
{
    const bool active = runtime.state == ProcessMonitorState::Active
        && (state_ == TestRunState::Running || state_ == TestRunState::Paused);
    QJsonObject output{
        {QStringLiteral("monitor_id"), runtime.rule.monitorId},
        {QStringLiteral("name"), runtime.rule.name},
        {QStringLiteral("activation"), QJsonObject{
            {QStringLiteral("mode"), runtime.rule.activation.mode},
            {QStringLiteral("condition"), runtime.rule.activation.condition}}},
        {QStringLiteral("assertion"), runtime.rule.assertion},
        {QStringLiteral("violation_action"), runtime.rule.violationAction},
        {QStringLiteral("state"), processMonitorStateString(runtime.state)},
        {QStringLiteral("status"), processMonitorStateString(runtime.state)},
        {QStringLiteral("active"), active},
        {QStringLiteral("violated"), runtime.state == ProcessMonitorState::Violated},
        {QStringLiteral("evaluated_at_ns"), runtime.evaluatedAtNs},
        {QStringLiteral("activated_at_ns"), runtime.activatedAtNs},
        {QStringLiteral("violation_timestamp_ns"), runtime.violationTimestampNs},
        {QStringLiteral("current_step"), runtime.currentStepId.isEmpty()
             ? currentStepId() : runtime.currentStepId},
        {QStringLiteral("message"), runtime.message},
        {QStringLiteral("evidence"), runtime.evidence}};
    return output;
}

QJsonArray VerdictEngine::processMonitorStatesJson() const
{
    QJsonArray output;
    for (const RuntimeProcessMonitor& runtime : processMonitors_)
        output.append(processMonitorJson(runtime));
    if (processMonitors_.isEmpty() && state_ == TestRunState::Created) {
        for (const ProcessMonitorRule& monitor : specification_.monitorRules) {
            RuntimeProcessMonitor runtime;
            runtime.rule = monitor;
            runtime.rule.activation.mode = monitor.activation.mode.trimmed().toUpper();
            runtime.rule.violationAction = monitor.violationAction.trimmed().toUpper();
            runtime.message = QStringLiteral("测试运行尚未启动。 ");
            output.append(processMonitorJson(runtime));
        }
    }
    return output;
}

QJsonObject VerdictEngine::gateJson(const RuntimeGate& runtime) const
{
    CommandGateState exposed = runtime.state;
    bool ready = false;
    QString message = runtime.message;
    if (!failures_.isEmpty() || debugStatus_.value(QStringLiteral("state")).toString()
            != QStringLiteral("NONE")) {
        exposed = CommandGateState::Blocked;
        message = QStringLiteral("判读失败已触发 Debug Agent，发令条件保持阻塞。%1")
                      .arg(debugStatus_.value(QStringLiteral("message")).toString());
    } else if (state_ == TestRunState::Created || state_ == TestRunState::Validated) {
        exposed = CommandGateState::Inactive;
        message = QStringLiteral("测试运行尚未启动。");
    } else if (state_ == TestRunState::Paused) {
        exposed = CommandGateState::Waiting;
        message = QStringLiteral("测试运行已暂停，不允许触发发令。");
    } else if (state_ == TestRunState::Completed || state_ == TestRunState::Aborted
               || state_ == TestRunState::Error) {
        exposed = CommandGateState::Blocked;
        message = QStringLiteral("测试运行已结束，发令条件已阻塞。");
    } else {
        ready = exposed == CommandGateState::Ready;
    }
    const bool allRulesTerminal = !rules_.isEmpty()
        && std::all_of(rules_.cbegin(), rules_.cend(), [](const RuntimeRule& rule) {
            return terminal(rule.result.status);
        });
    QJsonObject verdict{{QStringLiteral("state"), !failures_.isEmpty()
                             ? QStringLiteral("FAIL")
                             : (allRulesTerminal ? QStringLiteral("PASS")
                                                 : QStringLiteral("UNKNOWN"))}};
    if (!failures_.isEmpty()) {
        const QJsonObject latest = failures_.last().toObject();
        verdict.insert(QStringLiteral("rule_id"), latest.value(QStringLiteral("rule_id")));
        verdict.insert(QStringLiteral("step_id"), latest.value(QStringLiteral("step_id")));
        verdict.insert(QStringLiteral("message"), QStringLiteral("测试判读不通过。"));
    }
    return {{QStringLiteral("schema_version"), QStringLiteral("1.0")},
            {QStringLiteral("specification_id"), specification_.specificationId},
            {QStringLiteral("specification_version"), specification_.version},
            {QStringLiteral("test_run_id"), testRunId_},
            {QStringLiteral("run_state"), testRunStateString(state_)},
            {QStringLiteral("test_case_id"), runtime.testCaseId},
            {QStringLiteral("step_id"), runtime.stepId},
            {QStringLiteral("gate_id"), runtime.gate.gateId},
            {QStringLiteral("description"), runtime.gate.description},
            {QStringLiteral("state"), commandGateStateString(exposed)},
            {QStringLiteral("ready"), ready},
            {QStringLiteral("evaluated_at_ns"), runtime.evaluatedAtNs},
            {QStringLiteral("stable_for_ms"), runtime.gate.stableForMs},
            {QStringLiteral("message"), message},
            {QStringLiteral("verdict"), verdict},
            {QStringLiteral("debug"), debugStatus_},
            {QStringLiteral("evidence"), runtime.evidence}};
}

QJsonArray VerdictEngine::commandGatesJson() const
{
    QJsonArray output;
    for (const RuntimeGate& gate : gates_) output.append(gateJson(gate));
    if (gates_.isEmpty() && state_ == TestRunState::Created) {
        for (const TestCase& testCase : specification_.testCases)
            for (const TestStep& step : testCase.steps)
                for (const CommandGate& gate : step.commandGates) {
                    RuntimeGate runtime;
                    runtime.testCaseId = testCase.caseId;
                    runtime.stepId = step.stepId;
                    runtime.gate = gate;
                    output.append(gateJson(runtime));
                }
    }
    return output;
}

std::optional<QJsonObject> VerdictEngine::commandGateJson(const QString& gateId) const
{
    const auto it = gateIndexById_.constFind(gateId);
    if (it != gateIndexById_.cend()) return gateJson(gates_.at(it.value()));
    for (const TestCase& testCase : specification_.testCases)
        for (const TestStep& step : testCase.steps)
            for (const CommandGate& gate : step.commandGates)
                if (gate.gateId == gateId) {
                    RuntimeGate runtime;
                    runtime.testCaseId = testCase.caseId;
                    runtime.stepId = step.stepId;
                    runtime.gate = gate;
                    return gateJson(runtime);
                }
    return std::nullopt;
}

void VerdictEngine::recordEvidenceForBatch(const TelemetryBatch& batch)
{
    QStringList references;
    for (const TelemetryUpdate& update : batch.updates) {
        for (const QString& reference
             : trackedReferencesByTelemetryIndex_.value(update.telemetryIndex)) {
            if (!references.contains(reference)) references.append(reference);
        }
    }
    evidenceStore_.record(references);
}

void VerdictEngine::refreshFailureEvidence(qint64 currentTimestamp)
{
    for (RuntimeRule& runtime : rules_) {
        if (runtime.failureTimestampNs <= 0 || runtime.failureEvidenceComplete) continue;
        QJsonObject refreshed = currentEvidence(runtime, runtime.failureTimestampNs);
        const QJsonObject original = runtime.result.evidence;
        refreshed.insert(QStringLiteral("actual"), original.value(QStringLiteral("actual")));
        const qint64 requiredEnd = runtime.failureTimestampNs
            + static_cast<qint64>(runtime.rule.evidenceAfterSeconds * 1.0e9);
        runtime.failureEvidenceComplete = currentTimestamp >= requiredEnd;
        refreshed.insert(QStringLiteral("collection_complete"), runtime.failureEvidenceComplete);
        runtime.result.evidence = refreshed;
        for (qsizetype index = 0; index < failures_.size(); ++index) {
            QJsonObject failure = failures_.at(index).toObject();
            if (failure.value(QStringLiteral("rule_id")).toString() != runtime.rule.ruleId) continue;
            failure.insert(QStringLiteral("evidence"), refreshed);
            failure.insert(QStringLiteral("actual"), refreshed.value(QStringLiteral("actual")));
            failures_[index] = failure;
            break;
        }
    }
}

bool VerdictEngine::evidenceCollectionComplete() const
{
    for (const RuntimeRule& runtime : rules_) {
        if (runtime.failureTimestampNs > 0 && !runtime.failureEvidenceComplete) return false;
    }
    return true;
}

QVector<RuleResult> VerdictEngine::results() const
{
    QVector<RuleResult> output;
    output.reserve(rules_.size());
    for (const RuntimeRule& runtime : rules_) output.append(runtime.result);
    return output;
}

QVector<TestStepResult> VerdictEngine::stepResults() const
{
    QVector<TestStepResult> output;
    output.reserve(steps_.size());
    for (const RuntimeStep& step : steps_) {
        TestStepResult result;
        result.testCaseId = step.testCaseId;
        result.stepId = step.stepId;
        result.type = step.type;
        result.status = step.status;
        result.startedAtSeconds = step.startedAtSeconds.value_or(0.0);
        result.completedAtSeconds = step.completedAtSeconds.value_or(0.0);
        result.message = step.message;
        output.append(std::move(result));
    }
    return output;
}

QJsonArray VerdictEngine::stepResultsJson() const
{
    QJsonArray values;
    for (const TestStepResult& result : stepResults()) {
        values.append(QJsonObject{
            {QStringLiteral("test_case_id"), result.testCaseId},
            {QStringLiteral("step_id"), result.stepId},
            {QStringLiteral("type"), testStepTypeString(result.type)},
            {QStringLiteral("status"), testStepStatusString(result.status)},
            {QStringLiteral("started_at_seconds"), result.startedAtSeconds},
            {QStringLiteral("completed_at_seconds"), result.completedAtSeconds},
            {QStringLiteral("message"), result.message}});
    }
    return values;
}

QString VerdictEngine::currentStepId() const
{
    for (const RuntimeStep& step : steps_)
        if (step.status == TestStepStatus::Running) return step.stepId;
    return {};
}

QJsonArray VerdictEngine::resultsJson() const
{
    QJsonArray values;
    for (const RuntimeRule& runtime : rules_) {
        values.append(QJsonObject{
            {QStringLiteral("test_case_id"), runtime.result.testCaseId},
            {QStringLiteral("step_id"), runtime.result.stepId},
            {QStringLiteral("rule_id"), runtime.result.ruleId},
            {QStringLiteral("description"), runtime.result.description},
            {QStringLiteral("original_expected_result"), runtime.rule.originalExpectedResult},
            {QStringLiteral("evaluation_mode"), evaluationModeString(runtime.rule.evaluationMode)},
            {QStringLiteral("stable_for_ms"), runtime.rule.stableForMs},
            {QStringLiteral("alarm_policy"), runtime.rule.alarmPolicy},
            {QStringLiteral("time_anchor"), runtime.rule.timeAnchor},
            {QStringLiteral("anchor_reference"), runtime.rule.anchorReference},
            {QStringLiteral("anchor_resolved"), runtime.anchorResolved},
            {QStringLiteral("anchor_elapsed_seconds"), runtime.result.anchorElapsedSeconds},
            {QStringLiteral("time_window"), QJsonObject{
                {QStringLiteral("start_seconds"), runtime.rule.window.startSeconds},
                {QStringLiteral("end_seconds"), runtime.rule.window.endSeconds}}},
            {QStringLiteral("structured_rule"), runtime.rule.expression},
            {QStringLiteral("status"), verdictStatusString(runtime.result.status)},
            {QStringLiteral("evaluated_at_ns"), runtime.result.evaluatedAtNs},
            {QStringLiteral("elapsed_seconds"), runtime.result.elapsedSeconds},
            {QStringLiteral("message"), runtime.result.message},
            {QStringLiteral("evidence"), runtime.result.evidence}
        });
    }
    return values;
}

bool VerdictEngine::validateExpressionAgainstProtocol(
    const QJsonObject& expression, const QString& ownerId, QString* error) const
{
    const QStringList ids = TestSpecificationJsonCodec::expressionTelemetryIds(expression);
    for (const QString& id : ids) {
        const int index = store_->indexForReference(id);
        if (index < 0) {
            if (error) *error = QStringLiteral("%1 引用不存在的遥测 ID：%2").arg(ownerId, id);
            return false;
        }
        if (!store_->definition(index).enabled) {
            if (error) *error = QStringLiteral("%1 引用了未启用遥测：%2").arg(ownerId, id);
            return false;
        }
    }
    const QString op = expression.value(QStringLiteral("op")).toString();
    if (op == QStringLiteral("enum_equal") || op == QStringLiteral("enum_in")) {
        const QString id = expression.value(QStringLiteral("telemetry_id")).toString();
        const int index = store_->indexForReference(id);
        if (index < 0 || store_->definition(index).enumMapping.isEmpty()) {
            if (error) *error = QStringLiteral("%1 的枚举规则必须引用配置了对查值的遥测：%2")
                                    .arg(ownerId, id);
            return false;
        }
        const QMap<qint64, QString>& mapping = store_->definition(index).enumMapping;
        const auto validatePair = [&](const QJsonValue& numberValue,
                                      const QString& label) -> bool {
            const double number = numberValue.toDouble();
            const qint64 code = qRound64(number);
            return approximatelyEqual(number, static_cast<double>(code))
                && mapping.contains(code) && mapping.value(code) == label;
        };
        if (op == QStringLiteral("enum_equal")) {
            const QJsonValue number = expression.value(QStringLiteral("value"));
            const QString label = expression.value(QStringLiteral("enum_label")).toString();
            if (!validatePair(number, label)) {
                if (error) *error = QStringLiteral("%1 的枚举数值/文本与协议不一致：%2=%3 (%4)")
                                        .arg(ownerId, id)
                                        .arg(number.toDouble(), 0, 'g', 15).arg(label);
                return false;
            }
        } else {
            const QJsonArray values = expression.value(QStringLiteral("values")).toArray();
            const QJsonArray labels = expression.value(QStringLiteral("enum_labels")).toArray();
            if (values.size() != labels.size()) {
                if (error) *error = QStringLiteral("%1 的 enum_in 数值和文本数量不一致。")
                                        .arg(ownerId);
                return false;
            }
            for (qsizetype i = 0; i < values.size(); ++i) {
                if (!validatePair(values.at(i), labels.at(i).toString())) {
                    if (error) *error = QStringLiteral("%1 的枚举候选与协议不一致：%2=%3 (%4)")
                                            .arg(ownerId, id)
                                            .arg(values.at(i).toDouble(), 0, 'g', 15)
                                            .arg(labels.at(i).toString());
                    return false;
                }
            }
        }
    }
    if (RelativeVerdictEvaluator::isRelativeLeaf(expression)) {
        const QString baselineAnchor = expression.value(QStringLiteral("baseline_anchor"))
            .toString(QStringLiteral("BeforeCommandSend")).trimmed();
        if (baselineAnchor != QStringLiteral("BeforeCommandSend")) {
            if (error) *error = QStringLiteral(
                "%1 的 relative 规则只支持 baseline_anchor=BeforeCommandSend。")
                .arg(ownerId);
            return false;
        }
        const QString telemetryId = expression.value(QStringLiteral("telemetry_id"))
            .toString().trimmed();
        const int telemetryIndex = store_->indexForReference(telemetryId);
        if (telemetryIndex < 0) {
            if (error) *error = QStringLiteral("%1 引用不存在的 relative 遥测：%2")
                .arg(ownerId, telemetryId);
            return false;
        }
        const TelemetryDefinition& definition = store_->definition(telemetryIndex);
        const bool unsignedCounter = definition.dataType == TelemetryDataType::UInt8
            || definition.dataType == TelemetryDataType::UInt16
            || definition.dataType == TelemetryDataType::UInt32
            || definition.dataType == TelemetryDataType::UInt64
            || definition.dataType == TelemetryDataType::UInt8Array
            || definition.dataType == TelemetryDataType::UInt16Array
            || definition.dataType == TelemetryDataType::UInt32Array;
        if (unsignedCounter && RelativeVerdictEvaluator::explicitModulus(expression) == 0
            && expression.value(QStringLiteral("telemetry_width_bits")).toInt(0) == 0
            && RelativeVerdictEvaluator::modulusFromDefinition(definition) == 0) {
            if (error) *error = QStringLiteral(
                "%1 的 unsigned relative 计数器无法推导模数，请显式提供 wrap_modulus。")
                .arg(ownerId);
            return false;
        }
        if (RelativeVerdictEvaluator::isCounterIncrement(expression) && !CounterIncrement::validMode(CounterIncrement::mode(expression))) {
            if (error) *error = QStringLiteral("计数增加模式必须是 exact、any 或 none。");
            return false;
        }
        if (RelativeVerdictEvaluator::isCounterIncrement(expression) && CounterIncrement::mode(expression) == "exact") {
            const double increment = CounterIncrement::target(expression).toDouble(1.0);
            if (!std::isfinite(increment) || increment < 1.0
                || std::floor(increment) != increment) {
                if (error) *error = QStringLiteral(
                    "%1 的 counter_increment increment 必须为正整数。")
                    .arg(ownerId);
                return false;
            }
            const quint64 modulus = RelativeVerdictEvaluator::modulus(expression, definition);
            if (modulus != 0 && increment >= static_cast<double>(modulus)) {
                if (error) *error = QStringLiteral(
                    "%1 的 counter_increment 无法仅通过最终循环值确认精确增加次数：increment=%2，modulus=%3。")
                    .arg(ownerId).arg(increment, 0, 'g', 12).arg(modulus);
                return false;
            }
        }
    }
    for (const QJsonValue& operand : expression.value(QStringLiteral("operands")).toArray()) {
        if (!validateExpressionAgainstProtocol(operand.toObject(), ownerId, error)) return false;
    }
    if (expression.value(QStringLiteral("operand")).isObject()
        && !validateExpressionAgainstProtocol(
            expression.value(QStringLiteral("operand")).toObject(), ownerId, error)) return false;
    return true;
}

void VerdictEngine::updateClockAnchorsAndEvents(
    const TelemetryBatch& batch, double elapsed)
{
    if (!firstValidTelemetryElapsedSeconds_.has_value()) {
        for (const TelemetryUpdate& update : batch.updates) {
            if (update.telemetryIndex >= 0 && update.telemetryIndex < store_->size()) {
                const TelemetryRuntimeValue& value = store_->runtimeValue(update.telemetryIndex);
                if (value.updateSequence > 0 && value.quality == DataQuality::Valid) {
                    firstValidTelemetryElapsedSeconds_ = elapsed;
                    break;
                }
            }
        }
    }
    if (!t0ElapsedSeconds_.has_value()) {
        const int index = store_->indexForId(specification_.t0TelemetryId);
        if (index >= 0) {
            const TelemetryRuntimeValue& value = store_->runtimeValue(index);
            if (value.updateSequence > 0 && value.quality == DataQuality::Valid) {
                t0ElapsedSeconds_ = elapsed - value.engineeringValue;
            }
        }
    }
    for (RuntimeEvent& event : events_) {
        if (event.firedAtSeconds.has_value()) continue;
        const Truth truth = evaluateExpression(event.definition.condition);
        if (truth == Truth::Indeterminate) continue;
        const bool current = truth == Truth::True;
        bool fired = event.definition.edge == QStringLiteral("first_true") && current;
        if (event.previousTruth.has_value()) {
            if (event.definition.edge == QStringLiteral("rising"))
                fired = !*event.previousTruth && current;
            else if (event.definition.edge == QStringLiteral("falling"))
                fired = *event.previousTruth && !current;
        }
        event.previousTruth = current;
        if (fired) event.firedAtSeconds = elapsed;
    }
}

int VerdictEngine::previousStepIndex(int stepIndex) const
{
    if (stepIndex <= 0 || stepIndex >= steps_.size()) return -1;
    const QString& testCaseId = steps_.at(stepIndex).testCaseId;
    for (int index = stepIndex - 1; index >= 0; --index) {
        if (steps_.at(index).testCaseId == testCaseId) return index;
    }
    return -1;
}

std::optional<double> VerdictEngine::baseAnchorTime(
    const QString& kind, const QString& reference, int currentStepIndex) const
{
    if (kind == QStringLiteral("TestRunStart")) return 0.0;
    if (kind == QStringLiteral("T0")) return t0ElapsedSeconds_;
    if (kind == QStringLiteral("FirstValidTelemetry"))
        return firstValidTelemetryElapsedSeconds_;
    if (kind == QStringLiteral("NamedEvent")) {
        const int index = eventIndexById_.value(reference, -1);
        return index >= 0 ? events_.at(index).firedAtSeconds : std::optional<double>{};
    }
    if (kind == QStringLiteral("StepStarted")) {
        int index = reference.isEmpty() ? currentStepIndex : stepIndexById_.value(reference, -1);
        if (index < 0) return {};
        if (index == currentStepIndex && !steps_.at(index).startedAtSeconds.has_value())
            return 0.0; // 兼容 Word 草稿中“步骤开始”作为立即启动触发器。
        return steps_.at(index).startedAtSeconds;
    }
    if (kind == QStringLiteral("StepCompleted")) {
        const int index = reference.isEmpty() ? previousStepIndex(currentStepIndex)
                                              : stepIndexById_.value(reference, -1);
        return index >= 0 ? steps_.at(index).completedAtSeconds : std::optional<double>{};
    }
    return {};
}

void VerdictEngine::resolveStepStarts(double elapsed)
{
    bool progressed = true;
    while (progressed) {
        progressed = false;
        for (int index = 0; index < steps_.size(); ++index) {
            RuntimeStep& step = steps_[index];
            if (step.startedAtSeconds.has_value()) continue;
            std::optional<double> base;
            if (step.trigger.kind == QStringLiteral("TelemetryCondition")) {
                if (evaluateExpression(step.trigger.condition) == Truth::True) base = elapsed;
            } else {
                base = baseAnchorTime(step.trigger.kind, step.trigger.reference, index);
            }
            if (!base.has_value()) continue;
            const double start = *base + step.trigger.offsetSeconds;
            if (elapsed + 1.0e-9 < start) continue;
            step.startedAtSeconds = start;
            setStepStatus(step, TestStepStatus::Running,
                          QStringLiteral("步骤已开始，等待其判读规则完成。"));
            if (step.ruleIndices.isEmpty()) {
                step.completedAtSeconds = elapsed;
                setStepStatus(step, TestStepStatus::Pass,
                              QStringLiteral("步骤无需判读规则，已完成。"));
            }
            progressed = true;
        }
    }
}

void VerdictEngine::resolveRuleAnchors(double elapsed, QSet<int>* newlyResolved)
{
    for (int index = 0; index < rules_.size(); ++index) {
        RuntimeRule& runtime = rules_[index];
        if (runtime.anchorResolved || terminal(runtime.result.status)) continue;
        if (!steps_.at(runtime.stepRuntimeIndex).startedAtSeconds.has_value()) continue;
        std::optional<double> base;
        if (runtime.rule.timeAnchor == QStringLiteral("TelemetryCondition")) {
            if (evaluateExpression(runtime.rule.anchorCondition) == Truth::True) base = elapsed;
        } else {
            base = baseAnchorTime(runtime.rule.timeAnchor, runtime.rule.anchorReference,
                                  runtime.stepRuntimeIndex);
        }
        if (!base.has_value()) continue;
        const double commandReadyAt = *steps_.at(runtime.stepRuntimeIndex).startedAtSeconds
            + specification_.commandExecutionDelaySeconds;
        runtime.anchorElapsedSeconds = qMax(
            *base + runtime.rule.anchorOffsetSeconds, commandReadyAt);
        runtime.result.anchorElapsedSeconds = runtime.anchorElapsedSeconds;
        runtime.anchorResolved = true;
        const double scheduledSeconds = runtime.rule.evaluationMode == EvaluationMode::AtTime
            ? runtime.rule.window.startSeconds : runtime.rule.window.endSeconds;
        if (scheduledSeconds > 0.0) {
            deadlineSchedule_[runtime.anchorElapsedSeconds + scheduledSeconds].append(index);
            runtime.deadlineScheduled = true;
        }
        if (newlyResolved) newlyResolved->insert(index);
    }
}

void VerdictEngine::updateStepCompletions(double elapsed)
{
    for (RuntimeStep& step : steps_) {
        if (!step.startedAtSeconds.has_value() || step.completedAtSeconds.has_value()) continue;
        bool complete = true;
        bool failed = false;
        bool indeterminate = false;
        for (int ruleIndex : step.ruleIndices) {
            if (!terminal(rules_.at(ruleIndex).result.status)) {
                complete = false;
                break;
            }
            const VerdictStatus status = rules_.at(ruleIndex).result.status;
            failed = failed || status == VerdictStatus::Fail || status == VerdictStatus::Error;
            indeterminate = indeterminate || status == VerdictStatus::Indeterminate;
        }
        if (complete) {
            step.completedAtSeconds = elapsed;
            if (failed) {
                const QString message = step.message.contains(QStringLiteral("超时"))
                    ? step.message : QStringLiteral("步骤中存在失败或错误判读规则。");
                setStepStatus(step, TestStepStatus::Fail, message);
            } else if (indeterminate) {
                setStepStatus(step, TestStepStatus::Indeterminate,
                              QStringLiteral("步骤完成，但至少一条规则无法判定。"));
            } else {
                setStepStatus(step, TestStepStatus::Pass,
                              QStringLiteral("步骤中的判读规则均已通过。"));
            }
        }
    }
}

VerdictEngine::Truth VerdictEngine::evaluateExpression(const QJsonObject& expression) const
{
    const QString op = expression.value(QStringLiteral("op")).toString();
    // Adjacent-sample operands require MonitoringRuntime's session baseline.
    if (op == QStringLiteral("counter_delta")) return Truth::Indeterminate;
    const auto sampleValue = [this](const QString& id, double* value) -> bool {
        DataQuality quality = DataQuality::Invalid;
        quint64 sequence = 0;
        return store_->referenceValue(id, value, nullptr, &quality, nullptr, nullptr, &sequence)
            && quality == DataQuality::Valid && sequence > 0;
    };
    if (op == QStringLiteral("all") || op == QStringLiteral("any")) {
        bool sawIndeterminate = false;
        const QJsonArray operands = expression.value(QStringLiteral("operands")).toArray();
        for (const QJsonValue& value : operands) {
            const Truth result = evaluateExpression(value.toObject());
            if (op == QStringLiteral("all") && result == Truth::False) return Truth::False;
            if (op == QStringLiteral("any") && result == Truth::True) return Truth::True;
            if (result == Truth::Indeterminate) sawIndeterminate = true;
        }
        if (sawIndeterminate) return Truth::Indeterminate;
        return op == QStringLiteral("all") ? Truth::True : Truth::False;
    }
    if (op == QStringLiteral("not")) {
        const Truth result = evaluateExpression(expression.value(QStringLiteral("operand")).toObject());
        if (result == Truth::Indeterminate) return result;
        return result == Truth::True ? Truth::False : Truth::True;
    }
    QStringList ids;
    for (const QJsonValue& value : expression.value(QStringLiteral("telemetry_ids")).toArray()) {
        ids.append(value.toString());
    }
    if (!ids.isEmpty()) {
        QVector<double> values;
        for (const QString& id : ids) {
            double value = 0.0;
            if (!sampleValue(id, &value)) return Truth::Indeterminate;
            values.append(value);
        }
        const double threshold = expression.value(QStringLiteral("value")).toDouble();
        if (op == QStringLiteral("all_equal")) {
            const double expected = expression.contains(QStringLiteral("value"))
                ? threshold : values.first();
            for (double value : values) if (!approximatelyEqual(value, expected)) return Truth::False;
            return Truth::True;
        }
        if (op == QStringLiteral("all_abs_less_equal")) {
            for (double value : values) if (qAbs(value) > threshold) return Truth::False;
            return Truth::True;
        }
        if (op == QStringLiteral("vector_norm_less_equal")) {
            double squared = 0.0;
            for (double value : values) squared += value * value;
            return std::sqrt(squared) <= threshold ? Truth::True : Truth::False;
        }
        if (op == QStringLiteral("max_less_equal")) {
            return *std::max_element(values.cbegin(), values.cend()) <= threshold
                ? Truth::True : Truth::False;
        }
        if (op == QStringLiteral("min_greater_equal")) {
            return *std::min_element(values.cbegin(), values.cend()) >= threshold
                ? Truth::True : Truth::False;
        }
    }
    if (expression.value(QStringLiteral("value_source")).toString() == QStringLiteral("RAW")) {
        const int index = store_->indexForReference(expression.value(QStringLiteral("telemetry_id")).toString());
        if (index < 0) return Truth::Indeterminate;
        const auto& sample = store_->runtimeValue(index);
        quint64 actual = 0, target = 0, lower = 0, upper = 0;
        if (sample.quality != DataQuality::Valid || sample.updateSequence == 0 || !telemetryLogicalRawBits(sample, &actual))
            return Truth::Indeterminate;
        bool matched = false;
        if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
            if (!parseTelemetryRawLiteral(expression.value("raw_lower").toString(), &lower)
                || !parseTelemetryRawLiteral(expression.value("raw_upper").toString(), &upper) || lower > upper)
                return Truth::Indeterminate;
            matched = actual >= lower && actual <= upper;
            if (op == QStringLiteral("outside")) matched = !matched;
        } else {
            if (!parseTelemetryRawLiteral(expression.value("raw_target").toString(), &target)) return Truth::Indeterminate;
            if (op == "equal") matched = actual == target;
            else if (op == "not_equal") matched = actual != target;
            else if (op == "greater") matched = actual > target;
            else if (op == "greater_equal") matched = actual >= target;
            else if (op == "less") matched = actual < target;
            else if (op == "less_equal") matched = actual <= target;
            else return Truth::Indeterminate;
        }
        return matched ? Truth::True : Truth::False;
    }
    double value = 0.0;
    if (expression.value("calculation").isObject()) {
        const auto calculated = evaluateTelemetryCalculation(store_, expression.value("calculation").toObject());
        if (!calculated.valid) return Truth::Indeterminate;
        value = calculated.value;
    } else if (!sampleValue(expression.value(QStringLiteral("telemetry_id")).toString(), &value)) {
        return Truth::Indeterminate;
    }
    return evaluateScalar(value, expression);
}

QString VerdictEngine::evaluateScalarValue(double value, const QJsonObject& expression)
{
    const auto truth = evaluateScalar(value, expression);
    return truth == Truth::True ? QStringLiteral("TRUE") : truth == Truth::False
        ? QStringLiteral("FALSE") : QStringLiteral("INDETERMINATE");
}

VerdictEngine::Truth VerdictEngine::evaluateScalar(double value, const QJsonObject& expression)
{
    if (!std::isfinite(value)) return Truth::Indeterminate;
    const QString op = expression.value("op").toString();
    const double expected = expression.value(QStringLiteral("value")).toDouble();
    if (op == QStringLiteral("equal") || op == QStringLiteral("enum_equal")) {
        return approximatelyEqual(value, expected) ? Truth::True : Truth::False;
    }
    if (op == QStringLiteral("not_equal")) {
        return !approximatelyEqual(value, expected) ? Truth::True : Truth::False;
    }
    if (op == QStringLiteral("approximately_equal")
        || op == QStringLiteral("approximately_not_equal")) {
        const QString mode = expression.value(QStringLiteral("tolerance_mode"))
            .toString().trimmed().toLower();
        const double absoluteTolerance = expression
            .value(QStringLiteral("absolute_tolerance")).toDouble(-1.0);
        const double relativeTolerance = expression
            .value(QStringLiteral("relative_tolerance")).toDouble(-1.0);
        double allowedDifference = -1.0;
        if (mode == QStringLiteral("absolute")
            && std::isfinite(absoluteTolerance) && absoluteTolerance >= 0.0) {
            allowedDifference = absoluteTolerance;
        } else if (mode == QStringLiteral("percentage")
                   && std::isfinite(relativeTolerance) && relativeTolerance >= 0.0) {
            allowedDifference = qAbs(expected) * relativeTolerance;
        } else if (mode == QStringLiteral("absolute_and_percentage")
                   && std::isfinite(absoluteTolerance) && absoluteTolerance >= 0.0
                   && std::isfinite(relativeTolerance) && relativeTolerance >= 0.0) {
            allowedDifference = absoluteTolerance + qAbs(expected) * relativeTolerance;
        }
        if (!std::isfinite(allowedDifference) || allowedDifference < 0.0)
            return Truth::Indeterminate;
        const bool insideTolerance = qAbs(value - expected) <= allowedDifference;
        const bool matched = op == QStringLiteral("approximately_not_equal")
            ? !insideTolerance : insideTolerance;
        return matched ? Truth::True : Truth::False;
    }
    if (op == QStringLiteral("greater")) return value > expected ? Truth::True : Truth::False;
    if (op == QStringLiteral("greater_equal")) return value >= expected ? Truth::True : Truth::False;
    if (op == QStringLiteral("less")) return value < expected ? Truth::True : Truth::False;
    if (op == QStringLiteral("less_equal")) return value <= expected ? Truth::True : Truth::False;
    if (op == QStringLiteral("abs_less_equal")) return qAbs(value) <= expected ? Truth::True : Truth::False;
    if (op == QStringLiteral("abs_greater")) return qAbs(value) > expected ? Truth::True : Truth::False;
    if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
        const bool inside = value >= expression.value(QStringLiteral("lower")).toDouble()
            && value <= expression.value(QStringLiteral("upper")).toDouble();
        return (op == QStringLiteral("between") ? inside : !inside) ? Truth::True : Truth::False;
    }
    if (op == QStringLiteral("enum_in")) {
        for (const QJsonValue& allowed : expression.value(QStringLiteral("values")).toArray()) {
            if (approximatelyEqual(value, allowed.toDouble())) return Truth::True;
        }
        return Truth::False;
    }
    return Truth::Indeterminate;
}

VerdictEngine::Truth VerdictEngine::evaluateStableExpression(
    const QJsonObject& expression, qint64 timestampNs,
    QHash<QString, qint64>* stableSince, const QString& path,
    QJsonArray* evidence) const
{
    const QString op = expression.value(QStringLiteral("op"))
        .toString().trimmed().toLower();
    if (op == QStringLiteral("all") || op == QStringLiteral("any")) {
        bool sawFalse = false;
        bool sawTrue = false;
        bool sawIndeterminate = false;
        const QJsonArray operands = expression.value(QStringLiteral("operands")).toArray();
        for (int index = 0; index < operands.size(); ++index) {
            const Truth child = operands.at(index).isObject()
                ? evaluateStableExpression(
                    operands.at(index).toObject(), timestampNs, stableSince,
                    QStringLiteral("%1.%2").arg(path).arg(index), evidence)
                : Truth::Indeterminate;
            sawFalse = sawFalse || child == Truth::False;
            sawTrue = sawTrue || child == Truth::True;
            sawIndeterminate = sawIndeterminate || child == Truth::Indeterminate;
        }
        if (op == QStringLiteral("all")) {
            if (sawFalse) return Truth::False;
            return sawIndeterminate ? Truth::Indeterminate : Truth::True;
        }
        if (sawTrue) return Truth::True;
        return sawIndeterminate ? Truth::Indeterminate : Truth::False;
    }

    const Truth instant = evaluateExpression(expression);
    const qint64 requiredMs = qMax<qint64>(
        0, expression.value(QStringLiteral("stable_for_ms")).toInteger(0));
    if (instant != Truth::True) {
        if (stableSince) stableSince->remove(path);
        if (evidence) evidence->append(QJsonObject{
            {QStringLiteral("path"), path},
            {QStringLiteral("telemetry_id"), expression.value(QStringLiteral("telemetry_id"))},
            {QStringLiteral("state"), instant == Truth::False
                 ? QStringLiteral("FALSE") : QStringLiteral("INDETERMINATE")},
            {QStringLiteral("stable_for_ms"), requiredMs},
            {QStringLiteral("stable_elapsed_ms"), 0}});
        return instant;
    }
    if (stableSince && !stableSince->contains(path)) stableSince->insert(path, timestampNs);
    const qint64 elapsedMs = stableSince ? qMax<qint64>(
        0, (timestampNs - stableSince->value(path)) / 1000000LL) : 0;
    const bool ready = elapsedMs >= requiredMs;
    if (evidence) evidence->append(QJsonObject{
        {QStringLiteral("path"), path},
        {QStringLiteral("telemetry_id"), expression.value(QStringLiteral("telemetry_id"))},
        {QStringLiteral("state"), ready ? QStringLiteral("TRUE") : QStringLiteral("WAITING")},
        {QStringLiteral("stable_for_ms"), requiredMs},
        {QStringLiteral("stable_elapsed_ms"), elapsedMs}});
    return ready ? Truth::True : Truth::False;
}

bool VerdictEngine::finishFailureAfterTolerance(
    RuntimeRule& runtime, qint64 timestamp, double elapsed, const QString& message)
{
    const double tolerance = runtime.fluctuationToleranceSeconds;
    if (tolerance <= 0.0) {
        finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed, message);
        return true;
    }
    if (!runtime.failureCandidateStartSeconds.has_value()) {
        runtime.failureCandidateStartSeconds = elapsed;
        deadlineSchedule_[runtime.anchorElapsedSeconds + elapsed + tolerance]
            .append(runtime.runtimeIndex);
    }
    const double abnormalSeconds = qMax(0.0, elapsed - *runtime.failureCandidateStartSeconds);
    if (abnormalSeconds + 1.0e-9 >= tolerance) {
        finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                   QStringLiteral("%1 异常连续达到波动容错窗口 %2 秒。")
                       .arg(message).arg(tolerance, 0, 'g', 12));
        return true;
    }
    runtime.result.message = QStringLiteral("检测到暂时异常，正在等待波动容错窗口：%1/%2 秒。")
        .arg(abnormalSeconds, 0, 'g', 12).arg(tolerance, 0, 'g', 12);
    return false;
}

void VerdictEngine::clearFailureCandidate(RuntimeRule& runtime)
{
    runtime.failureCandidateStartSeconds.reset();
}

void VerdictEngine::evaluateRule(RuntimeRule& runtime, double elapsed, qint64 timestamp)
{
    if (elapsed < runtime.rule.window.startSeconds) return;
    runtime.result.status = VerdictStatus::Evaluating;
    const bool deadline = runtime.rule.window.endSeconds > 0.0
        && elapsed >= runtime.rule.window.endSeconds;
    if (RelativeVerdictEvaluator::containsRelativeLeaves(runtime.rule.expression)) {
        evaluateRelativeRule(runtime, elapsed, timestamp);
        return;
    }
    if (runtime.rule.evaluationMode == EvaluationMode::Sequence) {
        const QJsonArray operands = runtime.rule.expression.value(QStringLiteral("operands")).toArray();
        if (runtime.sequenceIndex < operands.size()) {
            const Truth truth = evaluateExpression(operands.at(runtime.sequenceIndex).toObject());
            if (truth == Truth::True) ++runtime.sequenceIndex;
            else if (truth == Truth::Indeterminate) runtime.sawInvalid = true;
        }
        if (runtime.sequenceIndex >= operands.size()) {
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("时序条件按顺序满足。"));
        } else if (deadline) {
            finishRule(runtime, runtime.sawInvalid ? VerdictStatus::Indeterminate : VerdictStatus::Fail,
                       timestamp, elapsed, QStringLiteral("截止时间前未完成条件序列。"));
        }
        return;
    }
    QJsonArray criterionEvidence;
    const Truth truth = evaluateStableExpression(
        runtime.rule.expression, timestamp,
        &runtime.criterionSatisfiedSinceNs, QStringLiteral("root"),
        &criterionEvidence);
    runtime.result.evidence.insert(QStringLiteral("criterion_stability"),
                                   criterionEvidence);
    if (truth == Truth::Indeterminate) runtime.sawInvalid = true;
    else runtime.sawValid = true;
    if (truth == Truth::True) {
        if (runtime.firstSatisfiedTimestampNs <= 0)
            runtime.firstSatisfiedTimestampNs = timestamp;
        if (runtime.continuousSatisfiedStartNs <= 0)
            runtime.continuousSatisfiedStartNs = timestamp;
        runtime.longestContinuousSatisfiedSeconds = qMax(
            runtime.longestContinuousSatisfiedSeconds,
            (timestamp - runtime.continuousSatisfiedStartNs) / 1.0e9);
    } else if (runtime.continuousSatisfiedStartNs > 0) {
        runtime.longestContinuousSatisfiedSeconds = qMax(
            runtime.longestContinuousSatisfiedSeconds,
            (timestamp - runtime.continuousSatisfiedStartNs) / 1.0e9);
        runtime.continuousSatisfiedStartNs = 0;
    }

    switch (runtime.rule.evaluationMode) {
    case EvaluationMode::FirstValid:
        if (truth == Truth::Indeterminate) {
            finishRule(runtime, VerdictStatus::Indeterminate, timestamp, elapsed,
                       QStringLiteral("首帧数据缺失或质量无效。"));
        } else if (truth == Truth::True) {
            clearFailureCandidate(runtime);
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("首个有效样本满足条件。"));
        } else {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("有效样本不满足条件。"));
        }
        break;
    case EvaluationMode::AtTime:
        if (truth == Truth::Indeterminate) {
            finishRule(runtime, VerdictStatus::Indeterminate, timestamp, elapsed,
                       QStringLiteral("指定判读时刻数据无效。"));
        } else if (truth == Truth::True) {
            clearFailureCandidate(runtime);
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("指定判读时刻满足条件。"));
        } else {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("指定判读时刻不满足条件。"));
        }
        break;
    case EvaluationMode::AtDeadline:
        if (!deadline && runtime.rule.window.endSeconds > 0.0) return;
        if (truth == Truth::Indeterminate) {
            finishRule(runtime, VerdictStatus::Indeterminate, timestamp, elapsed,
                       QStringLiteral("截止判读时刻数据无效。"));
        } else if (truth == Truth::True) {
            clearFailureCandidate(runtime);
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("截止判读时刻满足条件。"));
        } else {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("截止判读时刻不满足条件。"));
        }
        break;
    case EvaluationMode::Eventually:
        if (truth == Truth::True) {
            const qint64 stableElapsedMs = runtime.continuousSatisfiedStartNs > 0
                ? qMax<qint64>(0, (timestamp - runtime.continuousSatisfiedStartNs) / 1000000LL)
                : 0;
            if (runtime.rule.stableForMs <= 0
                || stableElapsedMs >= runtime.rule.stableForMs) {
                finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                           runtime.rule.stableForMs <= 0
                               ? QStringLiteral("在时间窗口内满足条件。")
                               : QStringLiteral("条件连续满足达到 stable_for_ms。"));
            } else if (deadline) {
                finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                           QStringLiteral("截止时间前条件未连续满足 stable_for_ms。"));
            } else {
                runtime.result.message = QStringLiteral(
                    "条件已满足，正在等待连续稳定时长：%1/%2 ms。")
                    .arg(stableElapsedMs).arg(runtime.rule.stableForMs);
            }
        } else if (deadline) {
            finishRule(runtime, runtime.sawValid ? VerdictStatus::Fail : VerdictStatus::Indeterminate,
                       timestamp, elapsed, QStringLiteral("截止时间前未满足条件。"));
        }
        break;
    case EvaluationMode::Continuously:
        if (truth == Truth::False) {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("连续保持条件被中断。"));
        } else if (truth == Truth::True) {
            clearFailureCandidate(runtime);
        }
        if (!terminal(runtime.result.status) && deadline
            && !runtime.failureCandidateStartSeconds.has_value()) {
            finishRule(runtime, runtime.sawInvalid ? VerdictStatus::Indeterminate : VerdictStatus::Pass,
                       timestamp, elapsed, QStringLiteral("连续保持窗口结束。"));
        }
        break;
    case EvaluationMode::Never:
        if (truth == Truth::True) {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("禁止条件在窗口内发生。"));
        } else if (truth == Truth::False) {
            clearFailureCandidate(runtime);
        }
        if (!terminal(runtime.result.status) && deadline
            && !runtime.failureCandidateStartSeconds.has_value()) {
            finishRule(runtime, runtime.sawInvalid ? VerdictStatus::Indeterminate : VerdictStatus::Pass,
                       timestamp, elapsed, QStringLiteral("禁止条件在窗口内未发生。"));
        }
        break;
    case EvaluationMode::RisingEdge:
    case EvaluationMode::FallingEdge: {
        if (truth != Truth::Indeterminate) {
            const bool current = truth == Truth::True;
            if (runtime.previousTruth.has_value()) {
                const bool matched = runtime.rule.evaluationMode == EvaluationMode::RisingEdge
                    ? (!*runtime.previousTruth && current) : (*runtime.previousTruth && !current);
                if (matched) {
                    finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                               QStringLiteral("检测到目标边沿。"));
                }
            }
            runtime.previousTruth = current;
        }
        if (!terminal(runtime.result.status) && deadline) {
            finishRule(runtime, runtime.sawValid ? VerdictStatus::Fail : VerdictStatus::Indeterminate,
                       timestamp, elapsed, QStringLiteral("截止时间前未检测到目标边沿。"));
        }
        break;
    }
    case EvaluationMode::Sequence:
        break;
    }
}

void VerdictEngine::evaluateRelativeRule(RuntimeRule& runtime, double elapsed,
                                         qint64 timestamp)
{
    const bool deadline = runtime.rule.window.endSeconds > 0.0
        && elapsed >= runtime.rule.window.endSeconds;
    if (runtime.relativeLeaves.isEmpty()) {
        finishRule(runtime, VerdictStatus::Error, timestamp, elapsed,
                   QStringLiteral("relative 规则缺少可执行叶子。 "));
        return;
    }

    bool waitingForFreshSample = false;
    bool sawUsableRelativeSample = false;
    QJsonArray relativeEvidence;
    QJsonArray criterionEvidence;
    int relativeLeafIndex = 0;
    const auto applyCriterionStability = [&](const QJsonObject& expression,
                                             Truth instant,
                                             const QString& path) {
        const qint64 requiredMs = RelativeVerdictEvaluator::isRelativeLeaf(expression)
            ? 0 : qMax<qint64>(0, expression.value(
                  QStringLiteral("stable_for_ms")).toInteger(0));
        if (instant != Truth::True) {
            runtime.criterionSatisfiedSinceNs.remove(path);
            criterionEvidence.append(QJsonObject{
                {QStringLiteral("path"), path},
                {QStringLiteral("telemetry_id"), expression.value(QStringLiteral("telemetry_id"))},
                {QStringLiteral("state"), instant == Truth::False
                     ? QStringLiteral("FALSE") : QStringLiteral("INDETERMINATE")},
                {QStringLiteral("stable_for_ms"), requiredMs},
                {QStringLiteral("stable_elapsed_ms"), 0}});
            return instant;
        }
        if (!runtime.criterionSatisfiedSinceNs.contains(path))
            runtime.criterionSatisfiedSinceNs.insert(path, timestamp);
        const qint64 stableMs = qMax<qint64>(0,
            (timestamp - runtime.criterionSatisfiedSinceNs.value(path)) / 1000000LL);
        const bool ready = stableMs >= requiredMs;
        criterionEvidence.append(QJsonObject{
            {QStringLiteral("path"), path},
            {QStringLiteral("telemetry_id"), expression.value(QStringLiteral("telemetry_id"))},
            {QStringLiteral("state"), ready ? QStringLiteral("TRUE") : QStringLiteral("WAITING")},
            {QStringLiteral("stable_for_ms"), requiredMs},
            {QStringLiteral("stable_elapsed_ms"), stableMs}});
        return ready ? Truth::True : Truth::False;
    };
    std::function<Truth(const QJsonObject&, const QString&)> evaluateComposite;
    evaluateComposite = [&](const QJsonObject& expression, const QString& path) -> Truth {
        if (RelativeVerdictEvaluator::isRelativeLeaf(expression)) {
            if (relativeLeafIndex >= runtime.relativeLeaves.size()) {
                waitingForFreshSample = true;
                return Truth::Indeterminate;
            }
            RuntimeRule::RelativeLeaf& leaf =
                runtime.relativeLeaves[relativeLeafIndex++];
            if (leaf.matched) {
                relativeEvidence.append(leaf.evidence);
                return applyCriterionStability(expression, Truth::True, path);
            }
            if (!leaf.baseline.has_value() || !leaf.commandSent) {
                waitingForFreshSample = true;
                return Truth::Indeterminate;
            }
            const QString telemetryId = expression
                .value(QStringLiteral("telemetry_id")).toString().trimmed();
            const int telemetryIndex = store_->indexForReference(telemetryId);
            if (telemetryIndex < 0) {
                runtime.result.message = QStringLiteral("相对判读遥测不存在：%1。 ")
                    .arg(telemetryId);
                return Truth::Indeterminate;
            }
            RelativeSample observed;
            observed.telemetryId = telemetryId;
            if (!store_->referenceValue(telemetryId, &observed.engineeringValue,
                                        &observed.rawValue, &observed.quality,
                                        &observed.sourceTimestampNs,
                                        &observed.receiveTimestampNs, &observed.sequence)) {
                waitingForFreshSample = true;
                return Truth::Indeterminate;
            }
            observed.timestampNs = observed.sourceTimestampNs > 0
                ? observed.sourceTimestampNs : observed.receiveTimestampNs;
            const RelativeEvaluation evaluation = RelativeVerdictEvaluator::evaluate(
                expression, *leaf.baseline, observed,
                store_->definition(telemetryIndex), leaf.sentSequence);
            leaf.evidence = evaluation.toJson(*leaf.baseline);
            relativeEvidence.append(leaf.evidence);
            if (evaluation.waitingForFreshSample) waitingForFreshSample = true;
            if (evaluation.usable) sawUsableRelativeSample = true;
            runtime.result.message = evaluation.message;
            if (evaluation.matched) leaf.matched = true;
            const Truth instant = evaluation.matched ? Truth::True
                : evaluation.usable ? Truth::False : Truth::Indeterminate;
            return applyCriterionStability(expression, instant, path);
        }
        const QString op = expression.value(QStringLiteral("op")).toString()
            .trimmed().toLower();
        if (op == QStringLiteral("all") || op == QStringLiteral("any")) {
            bool sawIndeterminate = false;
            bool sawTrue = false;
            bool sawFalse = false;
            // Evaluate every child even after a decisive child so each
            // relative leaf gets its own evidence and remains aligned with
            // its captured baseline.
            const QJsonArray operands = expression.value(QStringLiteral("operands")).toArray();
            for (int index = 0; index < operands.size(); ++index) {
                const QJsonValue value = operands.at(index);
                const Truth child = value.isObject()
                    ? evaluateComposite(value.toObject(),
                        QStringLiteral("%1.%2").arg(path).arg(index))
                    : Truth::Indeterminate;
                sawIndeterminate = sawIndeterminate || child == Truth::Indeterminate;
                sawTrue = sawTrue || child == Truth::True;
                sawFalse = sawFalse || child == Truth::False;
            }
            if (op == QStringLiteral("all")) {
                if (sawFalse) return Truth::False;
                return sawIndeterminate ? Truth::Indeterminate : Truth::True;
            }
            if (sawTrue) return Truth::True;
            return sawIndeterminate ? Truth::Indeterminate : Truth::False;
        }
        if (op == QStringLiteral("not")) {
            const QJsonValue value = expression.value(QStringLiteral("operand"));
            const Truth child = value.isObject()
                ? evaluateComposite(value.toObject(), path + QStringLiteral(".not"))
                : Truth::Indeterminate;
            if (child == Truth::Indeterminate) return child;
            return child == Truth::True ? Truth::False : Truth::True;
        }
        return applyCriterionStability(expression, evaluateExpression(expression), path);
    };

    const Truth truth = evaluateComposite(runtime.rule.expression, QStringLiteral("root"));
    QJsonObject evidence;
    if (runtime.relativeLeaves.size() == 1
        && RelativeVerdictEvaluator::isRelativeLeaf(runtime.rule.expression)
        && relativeEvidence.size() == 1) {
        evidence = relativeEvidence.first().toObject();
    } else {
        evidence = {{QStringLiteral("op"), QStringLiteral("relative_all")},
                    {QStringLiteral("relative_leaves"), relativeEvidence},
                    {QStringLiteral("criterion_stability"), criterionEvidence},
                    {QStringLiteral("matched"), truth == Truth::True},
                    {QStringLiteral("waiting_for_fresh_sample"), waitingForFreshSample}};
    }
    runtime.result.evidence = evidence;
    if (truth == Truth::Indeterminate) {
        if (waitingForFreshSample)
            runtime.result.message = QStringLiteral("等待所有发令后的新鲜遥测样本。 ");
        if (deadline) {
            finishRule(runtime, VerdictStatus::Indeterminate, timestamp, elapsed,
                       waitingForFreshSample
                           ? QStringLiteral("截止前未收到所有发令后的新鲜遥测样本。 ")
                           : runtime.result.message);
        }
        return;
    }

    if (truth == Truth::True) {
        runtime.sawValid = runtime.sawValid || sawUsableRelativeSample;
        if (runtime.firstSatisfiedTimestampNs <= 0)
            runtime.firstSatisfiedTimestampNs = timestamp;
        if (runtime.continuousSatisfiedStartNs <= 0)
            runtime.continuousSatisfiedStartNs = timestamp;
        runtime.longestContinuousSatisfiedSeconds = qMax(
            runtime.longestContinuousSatisfiedSeconds,
            (timestamp - runtime.continuousSatisfiedStartNs) / 1.0e9);
    } else {
        runtime.sawValid = runtime.sawValid || sawUsableRelativeSample;
        if (runtime.continuousSatisfiedStartNs > 0) {
            runtime.longestContinuousSatisfiedSeconds = qMax(
                runtime.longestContinuousSatisfiedSeconds,
                (timestamp - runtime.continuousSatisfiedStartNs) / 1.0e9);
            runtime.continuousSatisfiedStartNs = 0;
        }
    }

    switch (runtime.rule.evaluationMode) {
    case EvaluationMode::FirstValid:
    case EvaluationMode::AtTime:
    case EvaluationMode::AtDeadline:
        if (truth == Truth::True) {
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("相对判据满足预期。 "));
        } else if (deadline || runtime.rule.evaluationMode != EvaluationMode::AtDeadline) {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("相对判据不满足预期。"));
        }
        break;
    case EvaluationMode::Eventually: {
        if (truth == Truth::True) {
            const qint64 stableElapsedMs = runtime.continuousSatisfiedStartNs > 0
                ? qMax<qint64>(0, (timestamp - runtime.continuousSatisfiedStartNs) / 1000000LL)
                : 0;
            if (runtime.rule.stableForMs <= 0
                || stableElapsedMs >= runtime.rule.stableForMs) {
                finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                           QStringLiteral("相对判据满足预期。 "));
            } else if (deadline) {
                finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                           QStringLiteral("截止时间前相对判据未连续满足 stable_for_ms。"));
            } else {
                runtime.result.message = QStringLiteral(
                    "相对判据已满足，正在等待连续稳定时长：%1/%2 ms。")
                    .arg(stableElapsedMs).arg(runtime.rule.stableForMs);
            }
        } else if (deadline) {
            finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                       QStringLiteral("截止前相对判据未满足预期。 "));
        }
        break;
    }
    case EvaluationMode::Continuously:
        if (truth == Truth::False) {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("相对判据被中断。"));
        } else if (!terminal(runtime.result.status) && deadline
                   && !runtime.failureCandidateStartSeconds.has_value()) {
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("相对判据连续保持窗口结束。"));
        }
        break;
    case EvaluationMode::Never:
        if (truth == Truth::True) {
            finishFailureAfterTolerance(runtime, timestamp, elapsed,
                                        QStringLiteral("禁止的相对判据发生。"));
        } else if (!terminal(runtime.result.status) && deadline
                   && !runtime.failureCandidateStartSeconds.has_value()) {
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("禁止的相对判据在窗口内未发生。"));
        }
        break;
    case EvaluationMode::RisingEdge:
    case EvaluationMode::FallingEdge:
        if (!runtime.previousTruth.has_value()) {
            runtime.previousTruth = truth == Truth::True;
        } else {
            const bool current = truth == Truth::True;
            const bool matched = runtime.rule.evaluationMode == EvaluationMode::RisingEdge
                ? (!*runtime.previousTruth && current) : (*runtime.previousTruth && !current);
            runtime.previousTruth = current;
            if (matched) finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                                    QStringLiteral("检测到相对判据目标边沿。"));
        }
        if (!terminal(runtime.result.status) && deadline)
            finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                       QStringLiteral("截止前未检测到相对判据目标边沿。"));
        break;
    case EvaluationMode::Sequence:
        // Relative leaves inside a sequence are evaluated as a composite
        // boolean criterion; sequence authoring remains unsupported here.
        if (truth == Truth::True)
            finishRule(runtime, VerdictStatus::Pass, timestamp, elapsed,
                       QStringLiteral("相对判据满足预期。 "));
        else if (deadline)
            finishRule(runtime, VerdictStatus::Fail, timestamp, elapsed,
                       QStringLiteral("截止前相对判据未满足预期。 "));
        break;
    }
}

void VerdictEngine::finishRule(RuntimeRule& runtime, VerdictStatus status, qint64 timestamp,
                               double elapsed, const QString& message)
{
    if (terminal(runtime.result.status)) return;
    runtime.result.status = status;
    runtime.result.evaluatedAtNs = timestamp;
    runtime.result.elapsedSeconds = elapsed;
    runtime.result.message = message;
    if (!(RelativeVerdictEvaluator::containsRelativeLeaves(runtime.rule.expression)
          && !runtime.result.evidence.isEmpty())) {
        runtime.result.evidence = currentEvidence(runtime, timestamp);
    }
    if (status == VerdictStatus::Fail) {
        runtime.failureTimestampNs = timestamp;
        runtime.failureEvidenceComplete = runtime.rule.evidenceAfterSeconds <= 0.0;
        runtime.result.evidence.insert(QStringLiteral("collection_complete"),
                                       runtime.failureEvidenceComplete);
        QString commandText;
        QString operationText;
        for (const TestCase& testCase : specification_.testCases) {
            for (const TestStep& step : testCase.steps) {
                if (step.stepId == runtime.stepId) {
                    commandText = step.commandText;
                    operationText = step.operationText;
                    break;
                }
            }
        }
        const auto contextTelemetry = [this](const QString& id) -> QJsonObject {
            const int index = store_->indexForId(id);
            if (index < 0) return {};
            const TelemetryRuntimeValue& value = store_->runtimeValue(index);
            return {{QStringLiteral("id"), id},
                    {QStringLiteral("value"), value.engineeringValue},
                    {QStringLiteral("raw_hex"), QString::fromLatin1(
                        value.rawBytes.toHex().toUpper())},
                    {QStringLiteral("source_raw_hex"), QString::fromLatin1(
                        value.sourceRawBytes.toHex().toUpper())},
                    {QStringLiteral("quality"), dataQualityString(value.quality)},
                    {QStringLiteral("sequence"), static_cast<qint64>(value.updateSequence)}};
        };
        QJsonArray qualities;
        QJsonArray sequences;
        for (const QJsonValue& value
             : runtime.result.evidence.value(QStringLiteral("actual")).toArray()) {
            const QJsonObject actual = value.toObject();
            qualities.append(QJsonObject{{QStringLiteral("id"), actual.value(QStringLiteral("id"))},
                                         {QStringLiteral("quality"), actual.value(QStringLiteral("quality"))}});
            sequences.append(QJsonObject{{QStringLiteral("id"), actual.value(QStringLiteral("id"))},
                                         {QStringLiteral("sequence"), actual.value(QStringLiteral("sequence"))}});
        }
        QJsonObject failure{
            {QStringLiteral("test_run_id"), testRunId_},
            {QStringLiteral("test_case_id"), runtime.testCaseId},
            {QStringLiteral("step_id"), runtime.stepId},
            {QStringLiteral("rule_id"), runtime.rule.ruleId},
            {QStringLiteral("severity"), runtime.rule.severity},
            {QStringLiteral("alarm_policy"), runtime.rule.alarmPolicy},
            {QStringLiteral("original_expected_result"), runtime.rule.originalExpectedResult},
            {QStringLiteral("structured_rule"), runtime.rule.expression},
            {QStringLiteral("failure_timestamp_ns"), timestamp},
            {QStringLiteral("expected"), runtime.rule.expression},
            {QStringLiteral("actual"), runtime.result.evidence.value(QStringLiteral("actual"))},
            {QStringLiteral("data_quality"), qualities},
            {QStringLiteral("telemetry_sequence"), sequences},
            {QStringLiteral("protocol_name"), protocolName_},
            {QStringLiteral("protocol_version"), protocolVersion_},
            {QStringLiteral("test_specification_version"), specification_.version},
            {QStringLiteral("current_mode"), contextTelemetry(QStringLiteral("TMK0002"))},
            {QStringLiteral("current_fault"), contextTelemetry(QStringLiteral("TMK0003"))},
            {QStringLiteral("related_command"), commandText},
            {QStringLiteral("related_operation"), operationText},
            {QStringLiteral("evidence"), runtime.result.evidence}
        };
        failures_.append(failure);
    }
    const bool createAlarm = (status == VerdictStatus::Fail
                              && runtime.rule.alarmPolicy != QStringLiteral("record_only"))
        || (status == VerdictStatus::Indeterminate
            && runtime.rule.alarmPolicy == QStringLiteral("fail_and_indeterminate"));
    if (createAlarm
        && alarmManager_.createOnce(testRunId_, runtime.testCaseId, runtime.stepId,
                                    runtime.rule.ruleId, runtime.rule.severity, message,
                                    timestamp, runtime.result.evidence)) {
        emit alarmCreated(runtime.rule.ruleId);
    }
    emit ruleResultChanged(runtime.rule.ruleId, status);
}

QJsonObject VerdictEngine::currentEvidence(const RuntimeRule& runtime, qint64 timestamp) const
{
    QJsonArray current;
    for (const QString& id : runtime.dependencies) {
        double engineering = 0.0, raw = 0.0;
        DataQuality quality = DataQuality::Invalid;
        qint64 sourceTimestamp = 0, receiveTimestamp = 0;
        quint64 sequence = 0;
        if (!store_->referenceValue(id, &engineering, &raw, &quality,
                                    &sourceTimestamp, &receiveTimestamp, &sequence)) continue;
        const int telemetryIndex = store_->indexForReference(id);
        const TelemetryRuntimeValue& runtimeValue = store_->runtimeValue(telemetryIndex);
        current.append(QJsonObject{
            {QStringLiteral("id"), id},
            {QStringLiteral("value"), engineering},
            {QStringLiteral("raw_value"), raw},
            {QStringLiteral("raw_hex"), QString::fromLatin1(
                runtimeValue.rawBytes.toHex().toUpper())},
            {QStringLiteral("source_raw_hex"), QString::fromLatin1(
                runtimeValue.sourceRawBytes.toHex().toUpper())},
            {QStringLiteral("quality"), dataQualityString(quality)},
            {QStringLiteral("source_timestamp_ns"), sourceTimestamp},
            {QStringLiteral("receive_timestamp_ns"), receiveTimestamp},
            {QStringLiteral("sequence"), static_cast<qint64>(sequence)}
        });
    }
    const QJsonObject windowSamples = evidenceStore_.window(
        runtime.dependencies, timestamp, runtime.rule.evidenceBeforeSeconds,
        runtime.rule.evidenceAfterSeconds);
    QJsonObject statistics;
    for (const QString& id : runtime.dependencies) {
        const QJsonArray samples = windowSamples.value(id).toArray();
        double minimum = std::numeric_limits<double>::infinity();
        double maximum = -std::numeric_limits<double>::infinity();
        double finalValue = 0.0;
        int validCount = 0;
        int invalidCount = 0;
        for (const QJsonValue& sampleValue : samples) {
            const QJsonObject sample = sampleValue.toObject();
            if (sample.value(QStringLiteral("quality")).toString() == QStringLiteral("valid")) {
                const double value = sample.value(QStringLiteral("value")).toDouble();
                minimum = qMin(minimum, value);
                maximum = qMax(maximum, value);
                finalValue = value;
                ++validCount;
            } else {
                ++invalidCount;
            }
        }
        statistics.insert(id, QJsonObject{
            {QStringLiteral("minimum"), validCount > 0 ? QJsonValue(minimum) : QJsonValue(QJsonValue::Null)},
            {QStringLiteral("maximum"), validCount > 0 ? QJsonValue(maximum) : QJsonValue(QJsonValue::Null)},
            {QStringLiteral("final_value"), validCount > 0 ? QJsonValue(finalValue) : QJsonValue(QJsonValue::Null)},
            {QStringLiteral("valid_sample_count"), validCount},
            {QStringLiteral("invalid_sample_count"), invalidCount}});
    }
    const qint64 startNs = timestamp
        - static_cast<qint64>(runtime.rule.evidenceBeforeSeconds * 1.0e9);
    const qint64 endNs = timestamp
        + static_cast<qint64>(runtime.rule.evidenceAfterSeconds * 1.0e9);
    double continuousSatisfiedSeconds = runtime.longestContinuousSatisfiedSeconds;
    if (runtime.continuousSatisfiedStartNs > 0 && timestamp >= runtime.continuousSatisfiedStartNs) {
        continuousSatisfiedSeconds = qMax(
            continuousSatisfiedSeconds,
            (timestamp - runtime.continuousSatisfiedStartNs) / 1.0e9);
    }
    return {
        {QStringLiteral("expected"), runtime.rule.expression},
        {QStringLiteral("actual"), current},
        {QStringLiteral("window"), QJsonObject{
            {QStringLiteral("start_timestamp_ns"), startNs},
            {QStringLiteral("failure_timestamp_ns"), timestamp},
            {QStringLiteral("end_timestamp_ns"), endNs},
            {QStringLiteral("before_seconds"), runtime.rule.evidenceBeforeSeconds},
            {QStringLiteral("after_seconds"), runtime.rule.evidenceAfterSeconds}}},
        {QStringLiteral("window_statistics"), statistics},
        {QStringLiteral("timing_policy"), QJsonObject{
            {QStringLiteral("command_execution_delay_seconds"),
             specification_.commandExecutionDelaySeconds},
            {QStringLiteral("fluctuation_tolerance_seconds"),
             runtime.fluctuationToleranceSeconds}}},
        {QStringLiteral("first_satisfied_timestamp_ns"),
         runtime.firstSatisfiedTimestampNs > 0
             ? QJsonValue(runtime.firstSatisfiedTimestampNs)
             : QJsonValue(QJsonValue::Null)},
        {QStringLiteral("continuous_satisfied_seconds"), continuousSatisfiedSeconds},
        {QStringLiteral("collection_complete"), runtime.rule.evidenceAfterSeconds <= 0.0},
        {QStringLiteral("curve_reference"), QStringLiteral("rule-result://%1/%2/evidence/window_samples")
             .arg(testRunId_, runtime.rule.ruleId)},
        {QStringLiteral("window_samples"), windowSamples}
    };
}

bool VerdictEngine::allRulesTerminal() const
{
    if (rules_.isEmpty()) return false;
    for (const RuntimeRule& runtime : rules_) {
        if (!terminal(runtime.result.status)) return false;
    }
    return true;
}

double VerdictEngine::elapsedSeconds() const
{
    if (state_ == TestRunState::Paused) return elapsedBeforePause_;
    return elapsedBeforePause_ + (clock_.isValid() ? clock_.elapsed() / 1000.0 : 0.0);
}

void VerdictEngine::setState(TestRunState state)
{
    if (state_ == state) return;
    state_ = state;
    if (state_ == TestRunState::Completed || state_ == TestRunState::Aborted
        || state_ == TestRunState::Error) {
        for (RuntimeProcessMonitor& monitor : processMonitors_) {
            if (monitor.state != ProcessMonitorState::Active) continue;
            monitor.state = ProcessMonitorState::Inactive;
            monitor.message = QStringLiteral("测试运行已结束，过程监视已停止。 ");
            emit monitorStateChanged(monitor.rule.monitorId, monitor.state);
        }
    }
    emit stateChanged(state);
}

void VerdictEngine::setStepStatus(RuntimeStep& step, TestStepStatus status,
                                  const QString& message)
{
    if (step.status == status && step.message == message) return;
    step.status = status;
    step.message = message;
    emit stepResultChanged(step.stepId, status);
}
