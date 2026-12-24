#include "MonitoringProfileCodec.h"
#include "testverdict/CounterIncrement.h"
#include "core/TelemetryRawComparison.h"

#include <QJsonArray>
#include <QSet>

#include <algorithm>
#include <cmath>
#include <limits>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

QJsonArray criteriaToJson(const QVector<MonitoringCriterion>& criteria,
                          bool recordChanges = false)
{
    QJsonArray array;
    for (const MonitoringCriterion& criterion : criteria) {
        QJsonObject item;
        if (recordChanges) {
            item.insert(QStringLiteral("criterion_id"), criterion.criterionId);
            item.insert(QStringLiteral("telemetry_id"), criterion.telemetryId);
            if (criterion.minimumDelta)
                item.insert(QStringLiteral("minimum_delta"), *criterion.minimumDelta);
            if (criterion.minimumEventIntervalMs)
                item.insert(QStringLiteral("minimum_event_interval_ms"),
                    static_cast<double>(*criterion.minimumEventIntervalMs));
            if (!criterion.telemetryDefinitionSnapshot.isEmpty())
                item.insert(QStringLiteral("telemetry_definition_snapshot"),
                            criterion.telemetryDefinitionSnapshot);
        } else {
            item = criterion.expression();
        }
        if (!criterion.telemetryName.trimmed().isEmpty())
            item.insert(QStringLiteral("telemetry_name"), criterion.telemetryName);
        if (!criterion.telemetryType.trimmed().isEmpty())
            item.insert(QStringLiteral("telemetry_type"), criterion.telemetryType);
        array.append(item);
    }
    return array;
}

bool parseCriteria(const QJsonArray& array, QVector<MonitoringCriterion>* criteria,
                   QString* error, const QString& owner)
{
    if (!criteria) return fail(error, QStringLiteral("判据输出不能为空。"));
    criteria->clear();
    for (const QJsonValue& value : array) {
        if (!value.isObject())
            return fail(error, QStringLiteral("%1 含有非对象判据。 ").arg(owner));
        const QJsonObject item = value.toObject();
        MonitoringCriterion criterion;
        criterion.criterionId = item.value(QStringLiteral("criterion_id")).toString();
        criterion.telemetryId = item.value(QStringLiteral("telemetry_id")).toString();
        criterion.telemetryName = item.value(QStringLiteral("telemetry_name")).toString();
        criterion.telemetryType = item.value(QStringLiteral("telemetry_type")).toString();
        criterion.contentType = item.value(QStringLiteral("content_type"))
            .toString(QStringLiteral("STANDARD"));
        if (item.contains(QStringLiteral("minimum_delta")))
            criterion.minimumDelta = item.value(QStringLiteral("minimum_delta")).isDouble()
                ? item.value(QStringLiteral("minimum_delta")).toDouble()
                : std::numeric_limits<double>::quiet_NaN();
        if (item.contains(QStringLiteral("minimum_event_interval_ms"))) {
            if (!item.value(QStringLiteral("minimum_event_interval_ms")).isDouble())
                criterion.minimumEventIntervalMs = -1;
            else {
                const double interval = item.value(QStringLiteral("minimum_event_interval_ms")).toDouble();
                criterion.minimumEventIntervalMs = std::isfinite(interval)
                    && interval >= 0.0 && std::floor(interval) == interval
                    && interval <= static_cast<double>(std::numeric_limits<qint64>::max())
                    ? static_cast<qint64>(interval) : -1;
            }
        }
        criterion.telemetryDefinitionSnapshot = item.value(
            QStringLiteral("telemetry_definition_snapshot")).toObject();
        criterion.op = item.value(QStringLiteral("op")).toString();
        criterion.deltaOperator = item.value("delta_operator").toString("less_equal");
        criterion.calculation = item.value("calculation").toObject();
        const auto counter = item.value("counter").toObject();
        criterion.counterResetPolicy = counter.value("reset_policy").toString("REBASE");
        criterion.counterWrapBits = counter.value("wrap_bits").toInt();
        criterion.valueSource = item.value(QStringLiteral("value_source")).toString(QStringLiteral("ENGINEERING"));
        criterion.rawTarget = item.value(QStringLiteral("raw_target")).toString();
        criterion.rawLower = item.value(QStringLiteral("raw_lower")).toString();
        criterion.rawUpper = item.value(QStringLiteral("raw_upper")).toString();
        criterion.value = item.value(QStringLiteral("value")).toDouble();
        if (criterion.op == "counter_increment") {
            criterion.incrementMode = CounterIncrement::mode(item);
            criterion.value = CounterIncrement::target(item).toDouble();
            criterion.valueSource = item.value("value_source").toString("RAW");
        }
        const QJsonArray enumValues = item.value(QStringLiteral("values")).toArray();
        if (criterion.op == QStringLiteral("enum_in") && !enumValues.isEmpty())
            criterion.value = enumValues.first().toDouble();
        criterion.lower = item.value(QStringLiteral("lower")).toDouble();
        criterion.upper = item.value(QStringLiteral("upper")).toDouble();
        criterion.toleranceMode = item.value(QStringLiteral("tolerance_mode"))
            .toString(QStringLiteral("none"));
        criterion.absoluteTolerance = item.value(QStringLiteral("absolute_tolerance")).toDouble();
        criterion.relativeTolerance = item.value(QStringLiteral("relative_tolerance")).toDouble();
        criterion.valueLabel = item.value(QStringLiteral("enum_label")).toString();
        if (criterion.op == "counter_increment" && criterion.incrementMode != "exact") {
            criterion.targetConfigured = true;
        } else if (item.contains(QStringLiteral("target_configured"))) {
            criterion.targetConfigured = item.value(QStringLiteral("target_configured")).toBool();
        } else if (criterion.op == "counter_increment") {
            criterion.targetConfigured = !CounterIncrement::target(item).isUndefined();
        } else if (criterion.valueSource == QStringLiteral("RAW")) {
            criterion.targetConfigured = criterion.op == QStringLiteral("between") || criterion.op == QStringLiteral("outside")
                ? !criterion.rawLower.isEmpty() && !criterion.rawUpper.isEmpty() : !criterion.rawTarget.isEmpty();
        } else if (criterion.op == QStringLiteral("between")
                   || criterion.op == QStringLiteral("outside")) {
            criterion.targetConfigured = item.contains(QStringLiteral("lower"))
                && item.contains(QStringLiteral("upper"));
        } else if (criterion.op == QStringLiteral("enum_in")) {
            criterion.targetConfigured = !enumValues.isEmpty();
        } else {
            criterion.targetConfigured = item.contains(QStringLiteral("value"));
        }
        if (criterion.criterionId.isEmpty() && criterion.contentType != QStringLiteral("PLOT_ONLY"))
            criterion.criterionId = createMonitoringId(QStringLiteral("criterion"));
        criteria->append(std::move(criterion));
    }
    return true;
}

bool validCriterion(const MonitoringCriterion& criterion, QString* error,
                    const QString& ruleName)
{
    static const QSet<QString> operations{
        QStringLiteral("equal"), QStringLiteral("enum_equal"), QStringLiteral("enum_in"),
        QStringLiteral("not_equal"), QStringLiteral("greater"),
        QStringLiteral("greater_equal"), QStringLiteral("less"),
        QStringLiteral("less_equal"), QStringLiteral("between"),
        QStringLiteral("outside"), QStringLiteral("approximately_equal"),
        QStringLiteral("approximately_not_equal"), QStringLiteral("counter_delta")};
    const QString prefix = QStringLiteral("规则“%1”").arg(ruleName);
    if (criterion.criterionId.trimmed().isEmpty() || criterion.telemetryIds().isEmpty())
        return fail(error, prefix + QStringLiteral("存在 ID 或遥测变量为空的判据。"));
    if (criterion.contentType != QStringLiteral("STANDARD")
        && criterion.contentType != QStringLiteral("CHANGE_EVENT"))
        return fail(error, prefix + QStringLiteral("的判读内容类型无效。"));
    if (criterion.minimumDelta
        && (!std::isfinite(*criterion.minimumDelta) || *criterion.minimumDelta < 0.0))
        return fail(error, prefix + QStringLiteral("的最小变化量必须是非负有限数值。"));
    if (criterion.minimumEventIntervalMs && *criterion.minimumEventIntervalMs < 0)
        return fail(error, prefix + QStringLiteral("的最小事件间隔不能为负数。"));
    if (criterion.minimumDelta || criterion.minimumEventIntervalMs)
        if (criterion.contentType != QStringLiteral("CHANGE_EVENT"))
            return fail(error, prefix + QStringLiteral("包含仅适用于变化事件的配置。"));
    if (criterion.op == "counter_increment") {
        if (criterion.contentType != "STANDARD" || !criterion.calculation.isEmpty()
            || criterion.valueSource != "RAW" || !CounterIncrement::validMode(criterion.incrementMode)
            || (criterion.incrementMode == "exact" && (!criterion.targetConfigured
                || !std::isfinite(criterion.value) || criterion.value < 1
                || criterion.value > 9007199254740991.0 || std::floor(criterion.value) != criterion.value)))
            return fail(error, prefix + QStringLiteral("的计数增加须使用单项原码，增加次数须为正整数。"));
        return true;
    }
    if (criterion.contentType == QStringLiteral("CHANGE_EVENT")) {
        if (!operations.contains(criterion.op))
            return fail(error, prefix + QStringLiteral("的变化事件类型无效。"));
        if (!criterion.calculation.isEmpty() || criterion.telemetryId.trimmed().isEmpty())
            return fail(error, prefix + QStringLiteral("的变化事件必须直接引用单个遥测变量。"));
        if (criterion.valueSource != QStringLiteral("ENGINEERING"))
            return fail(error, prefix + QStringLiteral("的变化事件只能观察工程值或状态码。"));
        if (criterion.minimumDelta) {
            const QJsonObject snapshot = criterion.telemetryDefinitionSnapshot
                .value(QStringLiteral("fields")).toObject();
            const QString type = snapshot.value(QStringLiteral("dataType")).toString(
                criterion.telemetryType);
            const bool discrete = snapshot.value(QStringLiteral("enumMapping")).toObject().size() > 0
                || type.compare(QStringLiteral("Boolean"), Qt::CaseInsensitive) == 0
                || type.compare(QStringLiteral("Enum"), Qt::CaseInsensitive) == 0
                || type.compare(QStringLiteral("BitField"), Qt::CaseInsensitive) == 0;
            if (discrete)
                return fail(error, prefix + QStringLiteral("的状态变化事件不支持最小数值变化量。"));
        }
        return true;
    }
    if (!criterion.calculation.isEmpty()) {
        const QString method = criterion.calculation.value("method").toString();
        const auto ids = criterion.calculation.value("telemetry_ids").toArray();
        if (!QSet<QString>{"SUM", "DIFFERENCE", "NORM", "ABS", "MAX", "MIN", "SPREAD"}.contains(method)
            || ids.isEmpty() || (method == "ABS" && ids.size() != 1)
            || (method == "DIFFERENCE" && ids.size() != 2)
            || criterion.valueSource != "ENGINEERING" || criterion.op == "counter_delta")
            return fail(error, prefix + QStringLiteral("的计算方式或参与遥测无效。"));
        if(method=="SPREAD"){
            QSet<QString> unique;
            for(const auto& id:ids)unique.insert(id.toString().trimmed());
            if(ids.size()<2||unique.size()!=ids.size()||criterion.op!="less_equal"||criterion.value<0)
                return fail(error,prefix+QStringLiteral("的多变量一致性需要至少两个不同遥测、非负最大允许差值和≤判据。"));
        }
        for (const auto& id : ids)
            if (!id.isString() || id.toString().trimmed().isEmpty())
                return fail(error, prefix + QStringLiteral("的计算依赖必须使用完整遥测 ID。"));
        if (criterion.calculation.contains("maximum_skew_ms")
            && criterion.calculation.value("maximum_skew_ms").toDouble(-1) < 0)
            return fail(error, prefix + QStringLiteral("的最大采样时差不能为负。"));
    }
    if (criterion.op == "counter_delta" && (criterion.valueSource != "ENGINEERING"
        || criterion.value < 0 || !std::isfinite(criterion.value)
        || !QSet<QString>{"equal", "not_equal", "greater", "greater_equal", "less", "less_equal"}.contains(criterion.deltaOperator)
        || criterion.counterResetPolicy != "REBASE" || criterion.counterWrapBits < 0 || criterion.counterWrapBits > 53))
        return fail(error, prefix + QStringLiteral("的目标增量须为非负有限数，比较符须为六种数值比较之一，回绕位宽须在 0～53 之间。"));
    if (!operations.contains(criterion.op))
        return fail(error, prefix + QStringLiteral("使用了不支持的操作符：%1").arg(criterion.op));
    if (!criterion.targetConfigured)
        return fail(error, prefix + QStringLiteral("的目标值尚未设置。"));
    if (criterion.valueSource != QStringLiteral("ENGINEERING") && criterion.valueSource != QStringLiteral("RAW"))
        return fail(error, prefix + QStringLiteral("的取值方式无效。"));
    if (criterion.valueSource == QStringLiteral("RAW")) {
        const QSet<QString> rawOperations{"equal", "not_equal", "greater", "greater_equal", "less", "less_equal", "between", "outside"};
        if (!rawOperations.contains(criterion.op)) return fail(error, prefix + QStringLiteral("的原码比较符无效。"));
        quint64 lower = 0, upper = 0;
        if (criterion.op == QStringLiteral("between") || criterion.op == QStringLiteral("outside")) {
            if (!parseTelemetryRawLiteral(criterion.rawLower, &lower) || !parseTelemetryRawLiteral(criterion.rawUpper, &upper) || lower > upper)
                return fail(error, prefix + QStringLiteral("的原码区间无效，请输入十进制或 0x 十六进制整数。"));
        } else if (!parseTelemetryRawLiteral(criterion.rawTarget, &lower))
            return fail(error, prefix + QStringLiteral("的原码目标无效，请输入十进制或 0x 十六进制整数（最多64位）。"));
        return true;
    }
    if ((criterion.op == QStringLiteral("between") || criterion.op == QStringLiteral("outside"))
        && (!std::isfinite(criterion.lower) || !std::isfinite(criterion.upper)
            || criterion.lower > criterion.upper))
        return fail(error, prefix + QStringLiteral("的区间边界无效。"));
    if (criterion.op != QStringLiteral("between") && criterion.op != QStringLiteral("outside")
        && !std::isfinite(criterion.value))
        return fail(error, prefix + QStringLiteral("的目标值不是有限数值。"));
    if (criterion.op == QStringLiteral("approximately_equal")
        || criterion.op == QStringLiteral("approximately_not_equal")) {
        if (criterion.toleranceMode != QStringLiteral("absolute")
            && criterion.toleranceMode != QStringLiteral("percentage")
            && criterion.toleranceMode != QStringLiteral("absolute_and_percentage"))
            return fail(error, prefix + QStringLiteral("的容差方式无效。"));
        if (!std::isfinite(criterion.absoluteTolerance) || criterion.absoluteTolerance < 0.0
            || !std::isfinite(criterion.relativeTolerance) || criterion.relativeTolerance < 0.0)
            return fail(error, prefix + QStringLiteral("的容差必须是非负有限数值。"));
    }
    return true;
}
}

QJsonObject MonitoringProfileCodec::toJsonObject(const MonitoringProfile& profile)
{
    QJsonArray groups;
    for (const MonitoringGroup& group : profile.groups) {
        QJsonArray rules;
        for (const MonitoringRule& rule : group.rules) {
            QJsonObject intervalStart{
                {QStringLiteral("type"), rule.intervalStartType},
                {QStringLiteral("entry_window_ms"), rule.intervalEntryWindowMs},
                {QStringLiteral("logic"), rule.intervalStartLogic},
                {QStringLiteral("criteria"), criteriaToJson(rule.intervalStartCriteria)}};
            QJsonObject intervalEnd{
                {QStringLiteral("type"), rule.intervalEndType},
                {QStringLiteral("logic"), rule.intervalEndLogic},
                {QStringLiteral("criteria"), criteriaToJson(rule.intervalEndCriteria)}};
            if (rule.intervalEndType == QStringLiteral("DURATION"))
                intervalEnd.insert(QStringLiteral("duration_ms"),
                                   static_cast<double>(rule.intervalDurationMs));
            QJsonObject timing{
                {QStringLiteral("start_delay_ms"), static_cast<double>(rule.timing.startDelayMs)},
                {QStringLiteral("continuous_satisfaction_ms"),
                 static_cast<double>(rule.timing.continuousSatisfactionMs)},
                {QStringLiteral("abnormal_confirm_ms"), static_cast<double>(rule.timing.abnormalConfirmMs)},
                {QStringLiteral("recovery_confirm_ms"), static_cast<double>(rule.timing.recoveryConfirmMs)}};
            if (rule.timing.maximumDataAgeMs)
                timing.insert(QStringLiteral("maximum_data_age_ms"),
                              static_cast<double>(*rule.timing.maximumDataAgeMs));
            QJsonObject ruleJson{
                {QStringLiteral("rule_id"), rule.ruleId},
                {QStringLiteral("name"), rule.name},
                {QStringLiteral("description"), rule.description},
                {QStringLiteral("enabled"), rule.enabled},
                {QStringLiteral("severity"), rule.severity},
                {QStringLiteral("alarm_action"), rule.alarmAction},
                {QStringLiteral("alarm_direction"), rule.alarmDirection},
                {QStringLiteral("judgement_interval"), QJsonObject{
                    {QStringLiteral("start"), intervalStart},
                    {QStringLiteral("end"), intervalEnd},
                    {QStringLiteral("requirement"), rule.requirement}}},
                {QStringLiteral("assertion"), QJsonObject{
                    {QStringLiteral("logic"), rule.assertionLogic},
                    {QStringLiteral("criteria"), criteriaToJson(rule.assertionCriteria,
                        rule.requirement == QStringLiteral("RECORD_CHANGES"))}}},
                {QStringLiteral("timing"), timing}};
            if (!rule.report.isEmpty()) ruleJson.insert("report", rule.report);
            QJsonObject compatibility;
            if (rule.legacyReachReenter) compatibility.insert("reach_reenter", true);
            const auto boundary = [](const MonitoringBoundaryTiming& timing) {
                return QJsonObject{{"delay_ms", timing.delayMs}, {"hold_ms", timing.holdMs},
                    {"deadline_ms", timing.deadlineMs < 0 ? QJsonValue(QJsonValue::Null) : QJsonValue(timing.deadlineMs)}};
            };
            if (rule.legacyStartTiming.configured) compatibility.insert("interval_start_timing", boundary(rule.legacyStartTiming));
            if (rule.legacyEndTiming.configured) compatibility.insert("interval_end_timing", boundary(rule.legacyEndTiming));
            if (!compatibility.isEmpty()) ruleJson.insert("legacy_compatibility", compatibility);
            rules.append(ruleJson);
        }
        groups.append(QJsonObject{
            {QStringLiteral("group_id"), group.groupId},
            {QStringLiteral("name"), group.name},
            {QStringLiteral("rules"), rules}});
    }
    QJsonObject object{
        {QStringLiteral("document_type"), QStringLiteral("vtm.monitoring-profile")},
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("profile_id"), profile.profileId},
        {QStringLiteral("name"), profile.name},
        {QStringLiteral("description"), profile.description},
        {QStringLiteral("version"), profile.version},
        {QStringLiteral("groups"), groups}};
    if (!profile.telemetryProtocol.isEmpty())
        object.insert(QStringLiteral("telemetry_protocol"), profile.telemetryProtocol);
    if (!profile.metadata.isEmpty()) object.insert(QStringLiteral("metadata"), profile.metadata);
    if (profile.updateReminder.enabled || profile.updateReminder.thresholdSeconds != 10.0)
        object.insert(QStringLiteral("update_reminder"), QJsonObject{
            {QStringLiteral("enabled"), profile.updateReminder.enabled},
            {QStringLiteral("threshold_seconds"), profile.updateReminder.thresholdSeconds}});
    return object;
}

bool MonitoringProfileCodec::fromJsonObject(const QJsonObject& object,
                                             MonitoringProfile* profile, QString* error)
{
    if (!profile) return fail(error, QStringLiteral("监视准则输出不能为空。"));
    if (object.value(QStringLiteral("document_type")).toString()
        != QStringLiteral("vtm.monitoring-profile"))
        return fail(error, QStringLiteral("文件不是 VTM 独立监视准则。"));
    if (object.value(QStringLiteral("schema_version")).toString()
        != QStringLiteral("1.0"))
        return fail(error, QStringLiteral("监视准则 schema_version 不受支持。"));

    MonitoringProfile result;
    result.profileId = object.value(QStringLiteral("profile_id")).toString();
    result.name = object.value(QStringLiteral("name")).toString();
    result.description = object.value(QStringLiteral("description")).toString();
    result.version = object.value(QStringLiteral("version")).toString(QStringLiteral("1.0"));
    result.telemetryProtocol = object.value(QStringLiteral("telemetry_protocol")).toObject();
    result.metadata = object.value(QStringLiteral("metadata")).toObject();
    const QJsonObject reminder = object.value(QStringLiteral("update_reminder")).toObject();
    result.updateReminder.enabled = reminder.value(QStringLiteral("enabled")).toBool(false);
    result.updateReminder.thresholdSeconds = reminder.value(QStringLiteral("threshold_seconds")).toDouble(10.0);
    for (const QJsonValue& groupValue : object.value(QStringLiteral("groups")).toArray()) {
        if (!groupValue.isObject()) return fail(error, QStringLiteral("监视准则包含无效规则分组。"));
        const QJsonObject groupObject = groupValue.toObject();
        MonitoringGroup group;
        group.groupId = groupObject.value(QStringLiteral("group_id")).toString();
        group.name = groupObject.value(QStringLiteral("name")).toString();
        for (const QJsonValue& ruleValue : groupObject.value(QStringLiteral("rules")).toArray()) {
            if (!ruleValue.isObject()) return fail(error, QStringLiteral("规则分组包含无效规则。"));
            const QJsonObject ruleObject = ruleValue.toObject();
            MonitoringRule rule;
            rule.intervalEntryWindowMs = 0; // Missing in existing profiles means immediate entry.
            rule.ruleId = ruleObject.value(QStringLiteral("rule_id")).toString();
            rule.name = ruleObject.value(QStringLiteral("name")).toString();
            rule.report = ruleObject.value("report").toObject();
            rule.description = ruleObject.value(QStringLiteral("description")).toString();
            rule.enabled = ruleObject.value(QStringLiteral("enabled")).toBool(true);
            rule.severity = ruleObject.value(QStringLiteral("severity")).toString(QStringLiteral("WARNING"));
            rule.alarmAction = ruleObject.value(QStringLiteral("alarm_action")).toString(QStringLiteral("ALARM"));
            rule.alarmDirection = ruleObject.value(QStringLiteral("alarm_direction"))
                .toString(QStringLiteral("WHEN_FALSE"));
            const QString legacyUsage = ruleObject.value(QStringLiteral("usage")).toString();
            const QString legacyRepeat = ruleObject.value(QStringLiteral("repeat_policy"))
                .toString(QStringLiteral("ONCE"));
            rule.usage = legacyUsage;
            rule.repeatPolicy = QStringLiteral("ONCE");
            rule.intervalPreset = ruleObject.value(QStringLiteral("interval_preset"))
                .toString(QStringLiteral("CUSTOM"));
            const QJsonObject assertion = ruleObject.value(QStringLiteral("assertion")).toObject();
            rule.assertionLogic = assertion.value(QStringLiteral("logic")).toString(QStringLiteral("AND"));
            if (!parseCriteria(assertion.value(QStringLiteral("criteria")).toArray(),
                               &rule.assertionCriteria, error, rule.name)) return false;
            const QJsonObject timing = ruleObject.value(QStringLiteral("timing")).toObject();
            rule.timing.startDelayMs = static_cast<qint64>(timing.value(QStringLiteral("start_delay_ms")).toDouble());
            rule.timing.continuousSatisfactionMs = static_cast<qint64>(
                timing.value(QStringLiteral("continuous_satisfaction_ms")).toDouble());
            rule.timing.abnormalConfirmMs = static_cast<qint64>(timing.value(QStringLiteral("abnormal_confirm_ms")).toDouble());
            rule.timing.recoveryConfirmMs = static_cast<qint64>(timing.value(QStringLiteral("recovery_confirm_ms")).toDouble());
            if (timing.contains(QStringLiteral("maximum_data_age_ms")))
                rule.timing.maximumDataAgeMs = static_cast<qint64>(
                    timing.value(QStringLiteral("maximum_data_age_ms")).toDouble());

            const QJsonObject interval = ruleObject.value(QStringLiteral("judgement_interval")).toObject();
            if (!interval.isEmpty()) {
                const QJsonObject start = interval.value(QStringLiteral("start")).toObject();
                rule.intervalEntryWindowMs = start.value("entry_window_ms").toInteger();
                const QJsonObject end = interval.value(QStringLiteral("end")).toObject();
                rule.intervalStartType = start.value(QStringLiteral("type"))
                    .toString(QStringLiteral("IMMEDIATE"));
                rule.intervalStartLogic = start.value(QStringLiteral("logic"))
                    .toString(QStringLiteral("AND"));
                if (!parseCriteria(start.value(QStringLiteral("criteria")).toArray(),
                                   &rule.intervalStartCriteria, error, rule.name)) return false;
                rule.intervalEndType = end.value(QStringLiteral("type"))
                    .toString(QStringLiteral("SESSION_END"));
                rule.intervalEndLogic = end.value(QStringLiteral("logic"))
                    .toString(QStringLiteral("AND"));
                if (!parseCriteria(end.value(QStringLiteral("criteria")).toArray(),
                                   &rule.intervalEndCriteria, error, rule.name)) return false;
                rule.intervalDurationMs = static_cast<qint64>(
                    end.value(QStringLiteral("duration_ms")).toDouble(50000.0));
                rule.requirement = interval.value(QStringLiteral("requirement")).toString(
                    ruleObject.value(QStringLiteral("requirement")).toString(QStringLiteral("HOLD")));
            } else {
                // Legacy 1.0 profiles stored the interval start under "activation" and its
                // satisfaction deadline under timing.maximum_satisfaction_ms. Profiles with
                // no requirement used the old continuous alarm-monitoring behavior (HOLD).
                const QJsonObject activation = ruleObject.value(QStringLiteral("activation")).toObject();
                const QString legacyMode = activation.value(QStringLiteral("mode")).toString(
                    QStringLiteral("ALWAYS"));
                rule.intervalStartType = legacyMode == QStringLiteral("TELEMETRY_CONDITION")
                    ? QStringLiteral("CONDITION") : QStringLiteral("IMMEDIATE");
                rule.intervalStartLogic = activation.value(QStringLiteral("logic"))
                    .toString(QStringLiteral("AND"));
                if (!parseCriteria(activation.value(QStringLiteral("criteria")).toArray(),
                                   &rule.intervalStartCriteria, error, rule.name)) return false;
                const QJsonValue legacyDuration = timing.value(QStringLiteral("maximum_satisfaction_ms"));
                if (legacyDuration.isDouble() && legacyDuration.toDouble() > 0.0) {
                    rule.intervalEndType = QStringLiteral("DURATION");
                    rule.intervalDurationMs = static_cast<qint64>(legacyDuration.toDouble());
                } else {
                    rule.intervalEndType = QStringLiteral("SESSION_END");
                    rule.intervalDurationMs = 50000;
                }
                rule.requirement = ruleObject.value(QStringLiteral("requirement"))
                    .toString(QStringLiteral("HOLD"));
            }

            // The previous editor stored interval presets as runtime overrides.
            // Materialize those old meanings into explicit interval fields once.
            if (ruleObject.contains(QStringLiteral("interval_preset"))) {
                if (rule.intervalPreset == QStringLiteral("FULL")) {
                    rule.intervalStartType = QStringLiteral("IMMEDIATE");
                    rule.intervalEndType = QStringLiteral("SESSION_END");
                } else if (rule.intervalPreset == QStringLiteral("CONDITION")) {
                    rule.intervalStartType = QStringLiteral("CONDITION");
                    rule.intervalEndType = QStringLiteral("START_FALSE");
                    rule.intervalEndCriteria.clear();
                    rule.intervalEndLogic = rule.intervalStartLogic;
                }
            }

            // Older profiles let `usage` override `requirement` in the runtime.
            // Normalize it once here so `requirement` is the only runtime mode.
            if (legacyUsage == QStringLiteral("REACH")) {
                rule.requirement = QStringLiteral("REACH");
            } else if (legacyUsage == QStringLiteral("CHECK")) {
                rule.requirement = QStringLiteral("HOLD");
            } else if (legacyUsage == QStringLiteral("EVENT")) {
                rule.requirement = QStringLiteral("HOLD");
                rule.alarmAction = QStringLiteral("LOG");
                // Legacy EVENT started on assertion TRUE and ended on FALSE.
                rule.alarmDirection = QStringLiteral("WHEN_TRUE");
                // The old event editor used continuous satisfaction as its TRUE
                // confirmation delay; FALSE recovery was immediate.
                rule.timing.abnormalConfirmMs = rule.timing.continuousSatisfactionMs;
                rule.timing.continuousSatisfactionMs = 0;
                rule.timing.recoveryConfirmMs = 0;
            }
            const QJsonObject legacyCompatibility =
                ruleObject.value(QStringLiteral("legacy_compatibility")).toObject();
            const auto boundary = [](const QJsonObject& object) {
                MonitoringBoundaryTiming result; result.configured = !object.isEmpty();
                result.delayMs = object.value("delay_ms").toInteger(); result.holdMs = object.value("hold_ms").toInteger();
                result.deadlineMs = object.value("deadline_ms").isNull() ? -1 : object.value("deadline_ms").toInteger(-1);
                return result;
            };
            rule.legacyStartTiming = boundary(legacyCompatibility.value("interval_start_timing").toObject());
            rule.legacyEndTiming = boundary(legacyCompatibility.value("interval_end_timing").toObject());
            rule.legacyReachReenter = rule.requirement == QStringLiteral("REACH")
                && (legacyRepeat == QStringLiteral("REENTER")
                    || legacyCompatibility.value(QStringLiteral("reach_reenter")).toBool(false));
            if (rule.legacyReachReenter)
                rule.repeatPolicy = QStringLiteral("REENTER");
            rule.intervalPreset = monitoringRuleIntervalPreset(rule);
            group.rules.append(std::move(rule));
        }
        result.groups.append(std::move(group));
    }
    if (!validate(result, error)) return false;
    *profile = std::move(result);
    if (error) error->clear();
    return true;
}

bool MonitoringProfileCodec::validate(const MonitoringProfile& profile, QString* error,
                                       QString* invalidRuleId)
{
    if (invalidRuleId) invalidRuleId->clear();
    if (!std::isfinite(profile.updateReminder.thresholdSeconds)
        || (profile.updateReminder.enabled && profile.updateReminder.thresholdSeconds <= 0.0))
        return fail(error, QStringLiteral("无更新提醒时间必须大于 0 s"));
    if (profile.profileId.trimmed().isEmpty())
        return fail(error, QStringLiteral("监视准则 ID 不能为空。"));
    if (profile.name.trimmed().isEmpty())
        return fail(error, QStringLiteral("监视准则名称不能为空。"));
    QSet<QString> groupIds;
    QSet<QString> ruleIds;
    for (const MonitoringGroup& group : profile.groups) {
        if (invalidRuleId) invalidRuleId->clear();
        if (group.groupId.trimmed().isEmpty() || group.name.trimmed().isEmpty()
            || groupIds.contains(group.groupId))
            return fail(error, QStringLiteral("规则分组名称不能为空，分组 ID 不能重复。"));
        groupIds.insert(group.groupId);
        for (const MonitoringRule& rule : group.rules) {
            if (invalidRuleId) *invalidRuleId = rule.ruleId;
            if (rule.ruleId.trimmed().isEmpty() || rule.name.trimmed().isEmpty()
                || ruleIds.contains(rule.ruleId))
                return fail(error, QStringLiteral("规则名称不能为空，规则 ID 不能重复。"));
            ruleIds.insert(rule.ruleId);
            if (rule.severity != QStringLiteral("INFO")
                && rule.severity != QStringLiteral("WARNING")
                && rule.severity != QStringLiteral("CRITICAL"))
                return fail(error, QStringLiteral("规则“%1”的严重级别无效。").arg(rule.name));
            if (rule.alarmAction != QStringLiteral("ALARM")
                && rule.alarmAction != QStringLiteral("PROMPT")
                && rule.alarmAction != QStringLiteral("LOG")
                && rule.alarmAction != QStringLiteral("ABORT_TEST"))
                return fail(error, QStringLiteral("规则“%1”的告警动作无效。 ").arg(rule.name));
            if (rule.intervalEntryWindowMs < 0)
                return fail(error, QStringLiteral("区间进入判断窗口不能为负。"));
            for (const auto& c : rule.intervalStartCriteria)
                if (c.op == "counter_delta" || c.contentType == QStringLiteral("CHANGE_EVENT"))
                    return fail(error, QStringLiteral("变化判据仅用于判读内容。"));
            for (const auto& c : rule.intervalEndCriteria)
                if (c.op == "counter_delta" || c.contentType == QStringLiteral("CHANGE_EVENT"))
                    return fail(error, QStringLiteral("变化判据仅用于判读内容。"));
            QSet<QString> incrementIds;
            for (const auto& criteria : {rule.intervalStartCriteria, rule.intervalEndCriteria, rule.assertionCriteria})
                for (const auto& c : criteria) if (c.op == "counter_increment") {
                    if (incrementIds.contains(c.criterionId))
                        return fail(error, QStringLiteral("规则“%1”的计数增加判据 ID 重复。").arg(rule.name));
                    incrementIds.insert(c.criterionId);
                }
            bool changes = false;
            for (const auto& c : rule.assertionCriteria) changes = changes || c.op == "counter_delta";
            if (changes && (rule.assertionCriteria.size() != 1 || rule.requirement != "HOLD"))
                return fail(error, QStringLiteral("相邻采样计数变化须使用单项持续监视规则。"));
            const bool hasChangeEvent = std::any_of(rule.assertionCriteria.cbegin(),
                rule.assertionCriteria.cend(), [](const MonitoringCriterion& criterion) {
                    return criterion.contentType == QStringLiteral("CHANGE_EVENT");
                });
            if (hasChangeEvent && !std::all_of(rule.assertionCriteria.cbegin(),
                rule.assertionCriteria.cend(), [](const MonitoringCriterion& criterion) {
                    return criterion.contentType == QStringLiteral("CHANGE_EVENT");
                }))
                return fail(error, QStringLiteral("变化事件须独立于常规判据，不可放入同一规则逻辑组。"));
            const bool recordChanges = rule.requirement == QStringLiteral("RECORD_CHANGES");
            if (recordChanges && rule.enabled) {
                const bool legacyShape = std::all_of(rule.assertionCriteria.cbegin(),
                    rule.assertionCriteria.cend(), [](const MonitoringCriterion& criterion) {
                        return criterion.contentType == QStringLiteral("CHANGE_EVENT");
                    });
                if (!legacyShape) {
                    for (const MonitoringCriterion& criterion : rule.assertionCriteria) {
                        if (criterion.contentType != QStringLiteral("STANDARD")
                            || criterion.telemetryId.trimmed().isEmpty()
                            || !criterion.calculation.isEmpty()
                            || !criterion.op.isEmpty() || criterion.targetConfigured)
                            return fail(error, QStringLiteral("仅记录变化规则只能包含未配置比较目标的单变量引用。"));
                        if (criterion.criterionId.trimmed().isEmpty())
                            return fail(error, QStringLiteral("仅记录变化规则中的遥测引用缺少判据 ID。"));
                        if (criterion.minimumDelta
                            && (!std::isfinite(*criterion.minimumDelta) || *criterion.minimumDelta < 0.0))
                            return fail(error, QStringLiteral("规则“%1”的最小变化量必须是非负有限数值。")
                                .arg(rule.name));
                        if (criterion.minimumEventIntervalMs
                            && *criterion.minimumEventIntervalMs < 0)
                            return fail(error, QStringLiteral("规则“%1”的最小事件间隔不能为负数。")
                                .arg(rule.name));
                    }
                }
            }
            if (!rule.usage.isEmpty()
                && rule.usage != QStringLiteral("REACH")
                && rule.usage != QStringLiteral("CHECK")
                && rule.usage != QStringLiteral("EVENT"))
                return fail(error, QStringLiteral("规则“%1”的用途无效。 ").arg(rule.name));
            if (rule.repeatPolicy != QStringLiteral("ONCE")
                && rule.repeatPolicy != QStringLiteral("REENTER"))
                return fail(error, QStringLiteral("规则“%1”的重复方式无效。 ").arg(rule.name));
            if (rule.intervalPreset != QStringLiteral("FULL")
                && rule.intervalPreset != QStringLiteral("CONDITION")
                && rule.intervalPreset != QStringLiteral("CUSTOM"))
                return fail(error, QStringLiteral("规则“%1”的判读区间预设无效。 ").arg(rule.name));
            if (rule.intervalStartType != QStringLiteral("IMMEDIATE")
                && rule.intervalStartType != QStringLiteral("CONDITION")
                && rule.intervalStartType != QStringLiteral("STEPS_COMPLETED"))
                return fail(error, QStringLiteral("规则“%1”的判读区间开始方式无效。 ").arg(rule.name));
            if (rule.intervalEndType != QStringLiteral("DURATION")
                && rule.intervalEndType != QStringLiteral("CONDITION")
                && rule.intervalEndType != QStringLiteral("START_FALSE")
                && rule.intervalEndType != QStringLiteral("SESSION_END"))
                return fail(error, QStringLiteral("规则“%1”的判读区间结束方式无效。 ").arg(rule.name));
            if (rule.intervalEndType == QStringLiteral("START_FALSE")
                && rule.intervalStartType != QStringLiteral("CONDITION")
                && rule.intervalStartType != QStringLiteral("STEPS_COMPLETED"))
                return fail(error, QStringLiteral("规则“%1”的区间结束方式需要开始条件。 ").arg(rule.name));
            if (rule.requirement != QStringLiteral("CHECK_ONCE")
                && rule.requirement != QStringLiteral("REACH")
                && rule.requirement != QStringLiteral("HOLD")
                && !recordChanges && !rule.plotOnly())
                return fail(error, QStringLiteral("规则“%1”的判读要求无效。 ").arg(rule.name));
            if (rule.legacyReachReenter && rule.requirement != QStringLiteral("REACH"))
                return fail(error, QStringLiteral("规则“%1”的旧重复兼容标记与判读模式冲突。 ").arg(rule.name));
            if (rule.alarmDirection != QStringLiteral("WHEN_FALSE")
                && rule.alarmDirection != QStringLiteral("WHEN_TRUE"))
                return fail(error, QStringLiteral("规则“%1”的告警方向无效。 ").arg(rule.name));
            if (rule.assertionLogic != QStringLiteral("AND")
                && rule.assertionLogic != QStringLiteral("OR"))
                return fail(error, QStringLiteral("规则“%1”的判读内容逻辑必须是 AND 或 OR。 ").arg(rule.name));
            // An explicitly disabled rule may remain a pending draft. Enabling
            // it requires its interval, timing and criteria to be complete.
            if (!rule.enabled) continue;
            if (rule.intervalStartType == QStringLiteral("CONDITION")) {
                if (rule.intervalStartCriteria.isEmpty()
                    || (rule.intervalStartLogic != QStringLiteral("AND")
                        && rule.intervalStartLogic != QStringLiteral("OR")))
                    return fail(error, QStringLiteral("规则“%1”的开始条件缺少判据或逻辑设置。 ").arg(rule.name));
                for (const MonitoringCriterion& criterion : rule.intervalStartCriteria)
                    if (!validCriterion(criterion, error, rule.name)) return false;
            }
            if (rule.intervalEndType == QStringLiteral("DURATION")
                && rule.intervalDurationMs <= 0)
                return fail(error, QStringLiteral("规则“%1”的判读区间持续时间必须大于 0。 ").arg(rule.name));
            if (rule.intervalEndType == QStringLiteral("CONDITION")) {
                if (rule.intervalEndCriteria.isEmpty()
                    || (rule.intervalEndLogic != QStringLiteral("AND")
                        && rule.intervalEndLogic != QStringLiteral("OR")))
                    return fail(error, QStringLiteral("规则“%1”的结束条件缺少判据或逻辑设置。 ").arg(rule.name));
                for (const MonitoringCriterion& criterion : rule.intervalEndCriteria)
                    if (!validCriterion(criterion, error, rule.name)) return false;
            }
            if (rule.assertionCriteria.isEmpty())
                return fail(error, QStringLiteral("规则“%1”至少需要一条判读内容。 ").arg(rule.name));
            if (rule.plotOnly()) {
                QSet<QString> ids, streams;
                for (const MonitoringCriterion& criterion : rule.assertionCriteria) {
                    if (criterion.contentType != QStringLiteral("PLOT_ONLY")
                        || criterion.criterionId.trimmed().isEmpty()
                        || ids.contains(criterion.criterionId)
                        || criterion.telemetryId.trimmed().isEmpty()
                        || streams.contains(criterion.telemetryId)
                        || criterion.valueSource != QStringLiteral("ENGINEERING")
                        || !criterion.calculation.isEmpty() || !criterion.op.isEmpty()
                        || criterion.targetConfigured || criterion.minimumDelta
                        || criterion.minimumEventIntervalMs)
                        return fail(error, QStringLiteral("规则“%1”的仅绘图内容必须是独立的遥测引用，不能配置判据或变化事件。").arg(rule.name));
                    ids.insert(criterion.criterionId);
                    streams.insert(criterion.telemetryId);
                }
            } else if (!recordChanges) {
                for (const MonitoringCriterion& criterion : rule.assertionCriteria)
                    if (!validCriterion(criterion, error, rule.name)) return false;
            } else {
                const bool legacyShape = std::all_of(rule.assertionCriteria.cbegin(),
                    rule.assertionCriteria.cend(), [](const MonitoringCriterion& criterion) {
                        return criterion.contentType == QStringLiteral("CHANGE_EVENT");
                    });
                if (legacyShape) {
                    for (const MonitoringCriterion& criterion : rule.assertionCriteria)
                        if (!validCriterion(criterion, error, rule.name)) return false;
                }
            }
            for (const auto& boundary : {rule.legacyStartTiming, rule.legacyEndTiming})
                if (boundary.delayMs < 0 || boundary.holdMs < 0 || boundary.deadlineMs < -1)
                    return fail(error, QStringLiteral("规则“%1”的兼容区间时间约束无效。").arg(rule.name));
            if (rule.timing.startDelayMs < 0 || rule.timing.continuousSatisfactionMs < 0
                || rule.timing.abnormalConfirmMs < 0
                || rule.timing.recoveryConfirmMs < 0
                || (rule.timing.maximumDataAgeMs && *rule.timing.maximumDataAgeMs <= 0))
                return fail(error, QStringLiteral("规则“%1”的时间设置无效。 ").arg(rule.name));
        }
    }
    if (invalidRuleId) invalidRuleId->clear();
    if (error) error->clear();
    return true;
}
