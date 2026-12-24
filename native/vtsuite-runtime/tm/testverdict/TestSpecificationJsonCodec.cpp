#include "TestSpecificationJsonCodec.h"
#include "CounterIncrement.h"

#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QSet>
#include <cmath>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

bool parseMode(const QString& text, EvaluationMode* mode)
{
    static const QHash<QString, EvaluationMode> modes{
        {QStringLiteral("first_valid"), EvaluationMode::FirstValid},
        {QStringLiteral("at_time"), EvaluationMode::AtTime},
        {QStringLiteral("at_deadline"), EvaluationMode::AtDeadline},
        {QStringLiteral("eventually"), EvaluationMode::Eventually},
        {QStringLiteral("continuously"), EvaluationMode::Continuously},
        {QStringLiteral("sequence"), EvaluationMode::Sequence},
        {QStringLiteral("never"), EvaluationMode::Never},
        {QStringLiteral("rising_edge"), EvaluationMode::RisingEdge},
        {QStringLiteral("falling_edge"), EvaluationMode::FallingEdge}
    };
    const auto it = modes.constFind(text);
    if (it == modes.constEnd()) return false;
    *mode = it.value();
    return true;
}

bool validAnchor(const QString& text)
{
    static const QSet<QString> anchors{
        QStringLiteral("TestRunStart"), QStringLiteral("T0"),
        QStringLiteral("FirstValidTelemetry"), QStringLiteral("StepStarted"),
        QStringLiteral("StepCompleted"), QStringLiteral("TelemetryCondition"),
        QStringLiteral("NamedEvent")};
    return anchors.contains(text);
}

bool validateExpression(const QJsonObject& expression, QString* error)
{
    static const QSet<QString> operators{
        QStringLiteral("equal"), QStringLiteral("not_equal"),
        QStringLiteral("approximately_equal"), QStringLiteral("approximately_not_equal"),
        QStringLiteral("greater"), QStringLiteral("greater_equal"),
        QStringLiteral("less"), QStringLiteral("less_equal"),
        QStringLiteral("between"), QStringLiteral("outside"),
        QStringLiteral("abs_less_equal"), QStringLiteral("abs_greater"),
        QStringLiteral("all"), QStringLiteral("any"), QStringLiteral("not"),
        QStringLiteral("all_equal"), QStringLiteral("all_abs_less_equal"),
         QStringLiteral("vector_norm_less_equal"), QStringLiteral("max_less_equal"),
         QStringLiteral("min_greater_equal"), QStringLiteral("enum_equal"),
         QStringLiteral("enum_in"), QStringLiteral("delta_equal"),
         QStringLiteral("counter_increment")
    };
    const QString op = expression.value(QStringLiteral("op")).toString();
    if (!operators.contains(op)) {
        return fail(error, QStringLiteral("规则包含不允许的操作符：%1").arg(op));
    }
    if (op == QStringLiteral("all") || op == QStringLiteral("any")) {
        const QJsonArray operands = expression.value(QStringLiteral("operands")).toArray();
        if (operands.isEmpty()) return fail(error, QStringLiteral("逻辑组合 operands 不能为空。"));
        for (const QJsonValue& operand : operands) {
            if (!operand.isObject() || !validateExpression(operand.toObject(), error)) return false;
        }
    } else if (op == QStringLiteral("not")) {
        const QJsonValue operand = expression.value(QStringLiteral("operand"));
        if (!operand.isObject() || !validateExpression(operand.toObject(), error)) return false;
    } else {
        static const QSet<QString> multiOperators{
            QStringLiteral("all_equal"), QStringLiteral("all_abs_less_equal"),
            QStringLiteral("vector_norm_less_equal"), QStringLiteral("max_less_equal"),
            QStringLiteral("min_greater_equal")};
        if (multiOperators.contains(op)) {
            const QJsonArray ids = expression.value(QStringLiteral("telemetry_ids")).toArray();
            if (ids.isEmpty()) return fail(error, QStringLiteral("操作符 %1 的 telemetry_ids 不能为空。")
                                                  .arg(op));
            for (const QJsonValue& id : ids) {
                if (!id.isString() || id.toString().trimmed().isEmpty())
                    return fail(error, QStringLiteral("telemetry_ids 包含空值或非字符串。"));
            }
            if (op != QStringLiteral("all_equal")
                && !expression.value(QStringLiteral("value")).isDouble())
                return fail(error, QStringLiteral("操作符 %1 缺少数字阈值 value。").arg(op));
        } else {
            if (expression.value(QStringLiteral("telemetry_id")).toString().trimmed().isEmpty())
                return fail(error, QStringLiteral("操作符 %1 缺少 telemetry_id。").arg(op));
            if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
                if (!expression.value(QStringLiteral("lower")).isDouble()
                    || !expression.value(QStringLiteral("upper")).isDouble()
                    || expression.value(QStringLiteral("lower")).toDouble()
                        > expression.value(QStringLiteral("upper")).toDouble())
                    return fail(error, QStringLiteral("范围操作符的 lower/upper 非法。"));
            } else if (op == QStringLiteral("enum_in")) {
                const QJsonArray values = expression.value(QStringLiteral("values")).toArray();
                if (values.isEmpty()) return fail(error, QStringLiteral("enum_in 的 values 不能为空。"));
                for (const QJsonValue& value : values)
                    if (!value.isDouble()) return fail(error, QStringLiteral("enum_in values 必须为数字。"));
                const QJsonArray labels = expression.value(QStringLiteral("enum_labels")).toArray();
                if (labels.size() != values.size())
                    return fail(error, QStringLiteral("enum_in 的 enum_labels 必须与 values 一一对应。"));
                for (const QJsonValue& label : labels)
                    if (!label.isString() || label.toString().trimmed().isEmpty())
                        return fail(error, QStringLiteral("enum_in enum_labels 必须为非空字符串。"));
            } else if (op == QStringLiteral("enum_equal")) {
                if (!expression.value(QStringLiteral("value")).isDouble()
                    || expression.value(QStringLiteral("enum_label")).toString().trimmed().isEmpty()) {
                    return fail(error, QStringLiteral("enum_equal 必须同时提供数字 value 和文本 enum_label。"));
                }
            } else if (op == QStringLiteral("approximately_equal")
                       || op == QStringLiteral("approximately_not_equal")) {
                const QJsonValue expected = expression.value(QStringLiteral("value"));
                if (!expected.isDouble() || !std::isfinite(expected.toDouble()))
                    return fail(error, QStringLiteral("≈ 判据必须提供有限数值 value。"));
                const QString mode = expression.value(QStringLiteral("tolerance_mode"))
                    .toString().trimmed().toLower();
                if (mode != QStringLiteral("absolute")
                    && mode != QStringLiteral("percentage")
                    && mode != QStringLiteral("absolute_and_percentage"))
                    return fail(error, QStringLiteral("≈ 判据包含未知误差方式。"));
                const auto validTolerance = [&expression](const QString& key) {
                    const QJsonValue tolerance = expression.value(key);
                    return tolerance.isDouble() && std::isfinite(tolerance.toDouble())
                        && tolerance.toDouble() >= 0.0;
                };
                if ((mode == QStringLiteral("absolute")
                     || mode == QStringLiteral("absolute_and_percentage"))
                    && !validTolerance(QStringLiteral("absolute_tolerance")))
                    return fail(error, QStringLiteral("≈ 判据的绝对误差必须为非负有限数值。"));
                if ((mode == QStringLiteral("percentage")
                     || mode == QStringLiteral("absolute_and_percentage"))
                    && !validTolerance(QStringLiteral("relative_tolerance")))
                    return fail(error, QStringLiteral("≈ 判据的百分比误差必须为非负有限数值。"));
            } else if (op == QStringLiteral("delta_equal")) {
                const QString baselineAnchor = expression.value(QStringLiteral("baseline_anchor"))
                    .toString(QStringLiteral("BeforeCommandSend")).trimmed();
                if (baselineAnchor.compare(QStringLiteral("BeforeCommandSend"), Qt::CaseSensitive) != 0) {
                    return fail(error, QStringLiteral(
                        "delta_equal 只支持 baseline_anchor=BeforeCommandSend。"));
                }
                const QJsonValue delta = expression.contains(QStringLiteral("delta"))
                    ? expression.value(QStringLiteral("delta"))
                    : expression.value(QStringLiteral("expected_delta"));
                if (!delta.isDouble() || !std::isfinite(delta.toDouble()))
                    return fail(error, QStringLiteral("delta_equal 必须提供有限数值 delta。"));
                if (expression.contains(QStringLiteral("wrap_modulus"))) {
                    const QJsonValue modulus = expression.value(QStringLiteral("wrap_modulus"));
                    bool valid = false;
                    if (modulus.isDouble())
                        valid = std::isfinite(modulus.toDouble()) && modulus.toDouble() > 0.0;
                    else if (modulus.isString())
                        modulus.toString().trimmed().toULongLong(&valid, 0);
                    if (!valid)
                        return fail(error, QStringLiteral("delta_equal 的 wrap_modulus 必须为正数。"));
                }
                if (expression.contains(QStringLiteral("telemetry_width_bits"))) {
                    const QJsonValue width = expression.value(QStringLiteral("telemetry_width_bits"));
                    if (!width.isDouble() || width.toInt(-1) <= 0 || width.toInt(-1) > 64)
                        return fail(error, QStringLiteral(
                        "delta_equal 的 telemetry_width_bits 必须位于 1 到 64。"));
                }
            } else if (op == QStringLiteral("counter_increment")) {
                if (!CounterIncrement::validMode(CounterIncrement::mode(expression)))
                    return fail(error, QStringLiteral("计数增加模式必须是 exact、any 或 none。"));
                const QJsonValue increment = CounterIncrement::target(expression);
                if (!increment.isUndefined()) {
                    const double number = increment.toDouble(-1.0);
                    if (!increment.isDouble() || !std::isfinite(number)
                        || number < 1.0 || std::floor(number) != number) {
                        return fail(error, QStringLiteral(
                            "counter_increment 的 increment 必须为正整数。"));
                    }
                }
                if (expression.contains(QStringLiteral("wrap_modulus"))) {
                    const QJsonValue modulus = expression.value(QStringLiteral("wrap_modulus"));
                    bool valid = false;
                    if (modulus.isDouble()) {
                        const double number = modulus.toDouble();
                        valid = std::isfinite(number) && number > 0.0
                            && std::floor(number) == number;
                    } else if (modulus.isString()) {
                        bool parsed = false;
                        const quint64 value = modulus.toString().trimmed()
                            .toULongLong(&parsed, 0);
                        valid = parsed && value > 0;
                    }
                    if (!valid)
                        return fail(error, QStringLiteral(
                            "counter_increment 的 wrap_modulus 必须为正整数。"));
                }
                if (expression.contains(QStringLiteral("telemetry_width_bits"))) {
                    const QJsonValue width = expression.value(QStringLiteral("telemetry_width_bits"));
                    if (!width.isDouble() || width.toInt(-1) <= 0 || width.toInt(-1) > 64)
                        return fail(error, QStringLiteral(
                            "counter_increment 的 telemetry_width_bits 必须位于 1 到 64。"));
                }
            } else if (!expression.value(QStringLiteral("value")).isDouble()) {
                return fail(error, QStringLiteral("操作符 %1 缺少数字 value。").arg(op));
            }
        }
    }
    return true;
}
}

bool TestSpecificationJsonCodec::validateCriterionExpression(const QJsonObject& expression,
                                                             QString* error)
{
    return validateExpression(expression, error);
}

bool TestSpecificationJsonCodec::loadFromFile(
    const QString& filePath, TestSpecification* specification, QString* error)
{
    QFile file(filePath);
    if (!file.open(QIODevice::ReadOnly)) {
        return fail(error, QStringLiteral("无法读取判读准则：%1").arg(file.errorString()));
    }
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        return fail(error, QStringLiteral("判读准则不是合法 JSON：%1")
                               .arg(parseError.errorString()));
    }
    return parse(document.object(), specification, error);
}

bool TestSpecificationJsonCodec::parse(
    const QJsonObject& root, TestSpecification* specification, QString* error)
{
    if (!specification) return fail(error, QStringLiteral("判读准则输出参数为空。"));
    if (root.value(QStringLiteral("schema_version")).toString() != QStringLiteral("1.0")) {
        return fail(error, QStringLiteral("判读准则 schema_version 必须为 1.0。"));
    }
    TestSpecification parsed;
    parsed.specificationId = root.value(QStringLiteral("specification_id")).toString().trimmed();
    parsed.name = root.value(QStringLiteral("name")).toString().trimmed();
    parsed.version = root.value(QStringLiteral("version")).toString().trimmed();
    parsed.sourceDocument = root.value(QStringLiteral("source_document")).toString();
    parsed.t0TelemetryId = root.value(QStringLiteral("t0_telemetry_id"))
        .toString(QStringLiteral("TMK0001")).trimmed();
    parsed.commandExecutionDelaySeconds = root
        .value(QStringLiteral("command_execution_delay_seconds")).toDouble();
    parsed.confirmed = root.value(QStringLiteral("confirmed")).toBool(false);
    if (parsed.specificationId.isEmpty() || parsed.name.isEmpty() || parsed.version.isEmpty()) {
        return fail(error, QStringLiteral("判读准则 ID、名称和版本不能为空。"));
    }
    if (!parsed.confirmed) return fail(error, QStringLiteral("判读准则尚未人工确认。"));
    if (!std::isfinite(parsed.commandExecutionDelaySeconds)
        || parsed.commandExecutionDelaySeconds < 0.0) {
        return fail(error, QStringLiteral("指令执行等待时间必须是非负数。"));
    }
    QSet<QString> ids;
    for (const QJsonValue& eventValue : root.value(QStringLiteral("named_events")).toArray()) {
        if (!eventValue.isObject()) return fail(error, QStringLiteral("named_events 包含非对象项。"));
        const QJsonObject eventObject = eventValue.toObject();
        NamedEventDefinition event;
        event.eventId = eventObject.value(QStringLiteral("event_id")).toString().trimmed();
        event.description = eventObject.value(QStringLiteral("description")).toString();
        event.condition = eventObject.value(QStringLiteral("condition")).toObject();
        event.edge = eventObject.value(QStringLiteral("edge")).toString(QStringLiteral("rising"));
        event.confirmed = eventObject.value(QStringLiteral("confirmed")).toBool(false);
        if (event.eventId.isEmpty() || !event.confirmed
            || (event.edge != QStringLiteral("rising")
                && event.edge != QStringLiteral("falling")
                && event.edge != QStringLiteral("first_true"))) {
            return fail(error, QStringLiteral("命名事件 ID、确认状态或边沿类型非法：%1")
                                   .arg(event.eventId));
        }
        if (!validateExpression(event.condition, error)) return false;
        parsed.namedEvents.append(std::move(event));
    }
    for (const QJsonValue& monitorValue
         : root.value(QStringLiteral("monitor_rules")).toArray()) {
        if (!monitorValue.isObject())
            return fail(error, QStringLiteral("monitor_rules 包含非对象项。"));
        const QJsonObject monitorObject = monitorValue.toObject();
        ProcessMonitorRule monitor;
        monitor.monitorId = monitorObject.value(QStringLiteral("monitor_id"))
            .toString().trimmed();
        monitor.name = monitorObject.value(QStringLiteral("name")).toString().trimmed();
        monitor.confirmed = monitorObject.value(QStringLiteral("confirmed")).toBool(true);
        const QJsonObject activation = monitorObject.value(QStringLiteral("activation"))
            .toObject();
        monitor.activation.mode = activation.value(QStringLiteral("mode"))
            .toString().trimmed().toUpper();
        monitor.activation.condition = activation.value(QStringLiteral("condition"))
            .toObject();
        monitor.assertion = monitorObject.value(QStringLiteral("assertion")).toObject();
        monitor.violationAction = monitorObject.value(QStringLiteral("violation_action"))
            .toString(QStringLiteral("ABORT_TEST")).trimmed().toUpper();
        if (monitor.monitorId.isEmpty() || monitor.name.isEmpty()
            || ids.contains(monitor.monitorId) || !monitor.confirmed) {
            return fail(error, QStringLiteral("过程监视 ID/名称为空、重复或未经确认：%1")
                                   .arg(monitor.monitorId));
        }
        if (monitor.activation.mode != QStringLiteral("ALWAYS")
            && monitor.activation.mode != QStringLiteral("TELEMETRY_CONDITION")) {
            return fail(error, QStringLiteral("过程监视 %1 的 activation.mode 只支持 ALWAYS 或 TELEMETRY_CONDITION。")
                                   .arg(monitor.monitorId));
        }
        if (monitor.activation.mode == QStringLiteral("TELEMETRY_CONDITION")
            && !validateExpression(monitor.activation.condition, error)) return false;
        if (!monitor.assertion.value(QStringLiteral("condition")).isObject()
            || !validateExpression(monitor.condition(), error)) {
            if (error && error->isEmpty())
                *error = QStringLiteral("过程监视 %1 缺少 assertion.condition。")
                    .arg(monitor.monitorId);
            return false;
        }
        if (monitor.violationAction != QStringLiteral("ALARM")
            && monitor.violationAction != QStringLiteral("ABORT_TEST")) {
            return fail(error, QStringLiteral(
                "过程监视 %1 的 violation_action 只支持 ALARM 或 ABORT_TEST。")
                .arg(monitor.monitorId));
        }
        ids.insert(monitor.monitorId);
        parsed.monitorRules.append(std::move(monitor));
    }
    const QJsonArray cases = root.value(QStringLiteral("test_cases")).toArray();
    if (cases.isEmpty() && parsed.monitorRules.isEmpty())
        return fail(error, QStringLiteral("判读准则不包含测试用例或过程监视。"));
    for (const QJsonValue& caseValue : cases) {
        const QJsonObject caseObject = caseValue.toObject();
        TestCase testCase;
        testCase.caseId = caseObject.value(QStringLiteral("case_id")).toString().trimmed();
        testCase.name = caseObject.value(QStringLiteral("name")).toString().trimmed();
        testCase.description = caseObject.value(QStringLiteral("description")).toString();
        if (testCase.caseId.isEmpty() || testCase.name.isEmpty() || ids.contains(testCase.caseId)) {
            return fail(error, QStringLiteral("测试用例 ID/名称为空或 ID 重复。"));
        }
        ids.insert(testCase.caseId);
        for (const QJsonValue& stepValue : caseObject.value(QStringLiteral("steps")).toArray()) {
            const QJsonObject stepObject = stepValue.toObject();
            TestStep step;
            step.stepId = stepObject.value(QStringLiteral("step_id")).toString().trimmed();
            const QString stepTypeText = stepObject.value(QStringLiteral("type"))
                .toString(QStringLiteral("COMMAND"));
            if (!parseTestStepType(stepTypeText, &step.type)) {
                return fail(error, QStringLiteral("步骤 %1 的类型无效：%2")
                               .arg(step.stepId, stepTypeText));
            }
            step.parameters = stepObject.value(QStringLiteral("parameters")).toObject();
            step.timeoutSeconds = stepObject.value(QStringLiteral("timeout_seconds"))
                .toDouble(0.0);
            step.starTimeText = stepObject.value(QStringLiteral("star_time_text")).toString();
            step.relativeTimeText = stepObject.value(QStringLiteral("relative_time_text")).toString();
            step.commandText = stepObject.value(QStringLiteral("command_text")).toString();
            step.operationText = stepObject.value(QStringLiteral("operation_text")).toString();
            step.expectedResultText = stepObject.value(QStringLiteral("expected_result_text")).toString();
            step.fluctuationToleranceSeconds = stepObject
                .value(QStringLiteral("fluctuation_tolerance_seconds")).toDouble();
            const QJsonObject trigger = stepObject.value(QStringLiteral("trigger")).toObject();
            step.trigger.kind = trigger.value(QStringLiteral("time_anchor"))
                .toString(trigger.value(QStringLiteral("anchor"))
                              .toString(QStringLiteral("TestRunStart")));
            step.trigger.reference = trigger.value(QStringLiteral("reference")).toString();
            step.trigger.condition = trigger.value(QStringLiteral("condition")).toObject();
            step.trigger.offsetSeconds = trigger.value(QStringLiteral("offset_seconds")).toDouble();
            if (step.stepId.isEmpty() || ids.contains(step.stepId)) {
                return fail(error, QStringLiteral("测试步骤 ID 为空或重复。"));
            }
            if (!std::isfinite(step.fluctuationToleranceSeconds)
                || step.fluctuationToleranceSeconds < 0.0) {
                return fail(error, QStringLiteral("步骤 %1 的波动容错窗口非法。")
                                       .arg(step.stepId));
            }
            if (!std::isfinite(step.timeoutSeconds) || step.timeoutSeconds < 0.0) {
                return fail(error, QStringLiteral("步骤 %1 的超时时间非法。")
                                       .arg(step.stepId));
            }
            if (!validAnchor(step.trigger.kind)) {
                return fail(error, QStringLiteral("步骤 %1 的触发锚点无效：%2")
                                       .arg(step.stepId, step.trigger.kind));
            }
            if (step.trigger.kind == QStringLiteral("TelemetryCondition")
                && !validateExpression(step.trigger.condition, error)) return false;
            ids.insert(step.stepId);
            for (const QJsonValue& gateValue
                 : stepObject.value(QStringLiteral("command_gates")).toArray()) {
                if (!gateValue.isObject())
                    return fail(error, QStringLiteral("command_gates 包含非对象项。"));
                const QJsonObject gateObject = gateValue.toObject();
                CommandGate gate;
                gate.gateId = gateObject.value(QStringLiteral("gate_id")).toString().trimmed();
                gate.description = gateObject.value(QStringLiteral("description")).toString();
                gate.originalText = gateObject.value(QStringLiteral("original_text")).toString();
                gate.expression = gateObject.value(QStringLiteral("expression")).toObject();
                const QJsonValue stable = gateObject.value(QStringLiteral("stable_for_ms"));
                gate.stableForMs = stable.toInteger(-1);
                gate.confirmed = gateObject.value(QStringLiteral("confirmed")).toBool(false);
                if (gate.gateId.isEmpty() || ids.contains(gate.gateId) || !gate.confirmed
                    || !stable.isDouble() || gate.stableForMs < 0) {
                    return fail(error, QStringLiteral(
                        "发令条件 ID 重复、未确认或 stable_for_ms 非法：%1").arg(gate.gateId));
                }
                if (!validateExpression(gate.expression, error)) return false;
                ids.insert(gate.gateId);
                step.commandGates.append(std::move(gate));
            }
            for (const QJsonValue& ruleValue : stepObject.value(QStringLiteral("rules")).toArray()) {
                const QJsonObject ruleObject = ruleValue.toObject();
                VerdictRule rule;
                rule.ruleId = ruleObject.value(QStringLiteral("rule_id")).toString().trimmed();
                rule.description = ruleObject.value(QStringLiteral("description")).toString();
                rule.originalExpectedResult = ruleObject
                    .value(QStringLiteral("original_expected_result")).toString(step.expectedResultText);
                rule.timeAnchor = ruleObject.value(QStringLiteral("time_anchor"))
                    .toString(QStringLiteral("TestRunStart"));
                rule.anchorReference = ruleObject.value(QStringLiteral("anchor_reference")).toString();
                rule.anchorCondition = ruleObject.value(QStringLiteral("anchor_condition")).toObject();
                rule.anchorOffsetSeconds = ruleObject.value(QStringLiteral("anchor_offset_seconds"))
                    .toDouble();
                if (!validAnchor(rule.timeAnchor)) {
                    return fail(error, QStringLiteral("规则 %1 的 time_anchor 无效：%2")
                                           .arg(rule.ruleId, rule.timeAnchor));
                }
                if (rule.timeAnchor == QStringLiteral("TelemetryCondition")
                    && !validateExpression(rule.anchorCondition, error)) return false;
                if (!parseMode(ruleObject.value(QStringLiteral("evaluation_mode")).toString(),
                               &rule.evaluationMode)) {
                    return fail(error, QStringLiteral("规则 %1 的 evaluation_mode 无效。")
                                           .arg(rule.ruleId));
                }
                const QJsonObject window = ruleObject.value(QStringLiteral("window")).toObject();
                rule.window.startSeconds = window.value(QStringLiteral("start_seconds")).toDouble();
                rule.window.endSeconds = window.value(QStringLiteral("end_seconds")).toDouble();
                rule.expression = ruleObject.value(QStringLiteral("expression")).toObject();
                rule.missingDataPolicy = ruleObject.value(QStringLiteral("missing_data_policy"))
                    .toString(QStringLiteral("Indeterminate"));
                rule.severity = ruleObject.value(QStringLiteral("severity"))
                    .toString(QStringLiteral("Error"));
                rule.alarmPolicy = ruleObject.value(QStringLiteral("alarm_policy"))
                    .toString(QStringLiteral("fail_immediate"));
                const QJsonObject evidence = ruleObject.value(QStringLiteral("evidence_policy")).toObject();
                rule.evidenceBeforeSeconds = evidence.value(QStringLiteral("before_seconds")).toDouble(5.0);
                rule.evidenceAfterSeconds = evidence.value(QStringLiteral("after_seconds")).toDouble(5.0);
                rule.confirmed = ruleObject.value(QStringLiteral("confirmed")).toBool(false);
                const QJsonValue stableFor = ruleObject.value(QStringLiteral("stable_for_ms"));
                if (!stableFor.isUndefined()) {
                    const double stableNumber = stableFor.toDouble(-1.0);
                    if (!stableFor.isDouble() || !std::isfinite(stableNumber)
                        || stableNumber < 0.0 || std::floor(stableNumber) != stableNumber) {
                        return fail(error, QStringLiteral(
                            "规则 %1 的 stable_for_ms 必须是非负整数。")
                                       .arg(rule.ruleId));
                    }
                    rule.stableForMs = stableFor.toInteger();
                }
                if (rule.ruleId.isEmpty() || ids.contains(rule.ruleId) || !rule.confirmed
                    || rule.missingDataPolicy != QStringLiteral("Indeterminate")) {
                    return fail(error, QStringLiteral("规则 ID 重复、未确认或缺测策略非法：%1")
                                           .arg(rule.ruleId));
                }
                static const QSet<QString> alarmPolicies{
                    QStringLiteral("fail_immediate"), QStringLiteral("deadline_fail"),
                    QStringLiteral("fail_and_indeterminate"), QStringLiteral("record_only")};
                if (!alarmPolicies.contains(rule.alarmPolicy)) {
                    return fail(error, QStringLiteral("规则 %1 的 alarm_policy 非法。")
                                           .arg(rule.ruleId));
                }
                static const QSet<QString> severities{
                    QStringLiteral("Info"), QStringLiteral("Warning"),
                    QStringLiteral("Error"), QStringLiteral("Critical")};
                if (!severities.contains(rule.severity)) {
                    return fail(error, QStringLiteral("规则 %1 的 severity 非法。")
                                           .arg(rule.ruleId));
                }
                if (!validateExpression(rule.expression, error)) return false;
                if (rule.evaluationMode == EvaluationMode::Sequence
                    && rule.expression.value(QStringLiteral("operands")).toArray().isEmpty()) {
                    return fail(error, QStringLiteral("时序规则 %1 的 operands 不能为空。")
                                           .arg(rule.ruleId));
                }
                ids.insert(rule.ruleId);
                step.rules.append(std::move(rule));
            }
            testCase.steps.append(std::move(step));
        }
        parsed.testCases.append(std::move(testCase));
    }
    QSet<QString> eventIds;
    for (const NamedEventDefinition& event : parsed.namedEvents) {
        if (ids.contains(event.eventId) || eventIds.contains(event.eventId)) {
            return fail(error, QStringLiteral("命名事件 ID 重复：%1").arg(event.eventId));
        }
        eventIds.insert(event.eventId);
    }
    for (const TestCase& testCase : parsed.testCases) {
        for (const TestStep& step : testCase.steps) {
            if (step.trigger.kind == QStringLiteral("NamedEvent")
                && !eventIds.contains(step.trigger.reference)) {
                return fail(error, QStringLiteral("步骤 %1 引用不存在的命名事件：%2")
                                       .arg(step.stepId, step.trigger.reference));
            }
            for (const VerdictRule& rule : step.rules) {
                if (rule.timeAnchor == QStringLiteral("NamedEvent")
                    && !eventIds.contains(rule.anchorReference)) {
                    return fail(error, QStringLiteral("规则 %1 引用不存在的命名事件：%2")
                                           .arg(rule.ruleId, rule.anchorReference));
                }
            }
        }
    }
    *specification = std::move(parsed);
    if (error) error->clear();
    return true;
}

QStringList TestSpecificationJsonCodec::expressionTelemetryIds(const QJsonObject& expression)
{
    QStringList ids;
    const QString id = expression.value(QStringLiteral("telemetry_id")).toString();
    if (!id.isEmpty()) ids.append(id);
    for (const QJsonValue& value : expression.value(QStringLiteral("telemetry_ids")).toArray()) {
        if (value.isString() && !ids.contains(value.toString())) ids.append(value.toString());
    }
    for (const QJsonValue& operand : expression.value(QStringLiteral("operands")).toArray()) {
        for (const QString& nested : expressionTelemetryIds(operand.toObject())) {
            if (!ids.contains(nested)) ids.append(nested);
        }
    }
    const QJsonValue operand = expression.value(QStringLiteral("operand"));
    if (operand.isObject()) {
        for (const QString& nested : expressionTelemetryIds(operand.toObject())) {
            if (!ids.contains(nested)) ids.append(nested);
        }
    }
    return ids;
}
