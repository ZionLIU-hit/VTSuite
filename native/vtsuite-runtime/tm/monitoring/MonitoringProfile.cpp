#include "MonitoringProfile.h"

#include <QJsonArray>
#include <QUuid>

#include <algorithm>

namespace {
void collectTelemetryIds(const QJsonObject& expression, QStringList* ids)
{
    const QString telemetryId = expression.value(QStringLiteral("telemetry_id")).toString().trimmed();
    if (!telemetryId.isEmpty() && !ids->contains(telemetryId)) ids->append(telemetryId);
    for (const QJsonValue& value : expression.value(QStringLiteral("telemetry_ids")).toArray()) {
        const QString id = value.toString().trimmed();
        if (!id.isEmpty() && !ids->contains(id)) ids->append(id);
    }
    for (const QJsonValue& value : expression.value(QStringLiteral("operands")).toArray())
        collectTelemetryIds(value.toObject(), ids);
    if (expression.value(QStringLiteral("operand")).isObject())
        collectTelemetryIds(expression.value(QStringLiteral("operand")).toObject(), ids);
    if (expression.value(QStringLiteral("calculation")).isObject())
        collectTelemetryIds(expression.value(QStringLiteral("calculation")).toObject(), ids);
}
}

QString createMonitoringId(const QString& prefix)
{
    return prefix.trimmed() + QLatin1Char('-')
        + QUuid::createUuid().toString(QUuid::WithoutBraces);
}

QStringList monitoringTelemetryIds(const QJsonObject& expression)
{
    QStringList ids;
    collectTelemetryIds(expression, &ids);
    return ids;
}

QString monitoringEventClass(const QJsonObject& event)
{
    const QString kind = event.value("kind").toString();
    if (kind.startsWith("SESSION_") || kind.startsWith("JUDGEMENT_CYCLE_")
        || kind == "ASSERTION_TRANSITION" || kind == "CONFIRMATION_TRANSITION"
        || kind == "STATE_CHANGED" || kind == "TELEMETRY_STATE_CHANGED") return QStringLiteral("EVENT");
    const QString explicitClass = event.value("event_class").toString();
    if (explicitClass == "ALARM" || explicitClass == "PROMPT") return explicitClass;
    if (kind.startsWith("ALARM_")) return QStringLiteral("ALARM");
    if (kind.startsWith("PROMPT_")) return QStringLiteral("PROMPT");
    if (kind == "COUNTER_INCREASED") {
        const QString action = event.value("alarm_action").toString();
        if (action == "ALARM" || action == "ABORT_TEST") return QStringLiteral("ALARM");
        if (action == "PROMPT") return QStringLiteral("PROMPT");
    }
    return QStringLiteral("EVENT");
}

bool monitoringEventIsNewAlarm(const QJsonObject& event)
{
    const QString kind = event.value("kind").toString();
    return monitoringEventClass(event) == "ALARM"
        && (kind == "ALARM_STARTED" || kind == "ALARM_OCCURRED" || kind == "COUNTER_INCREASED");
}

bool monitoringEventIsImportant(const QJsonObject& event)
{
    const QString kind = event.value("kind").toString();
    if (kind == "ALARM_ACKNOWLEDGED") return false;
    return monitoringEventClass(event) == "ALARM" || monitoringEventClass(event) == "PROMPT"
        || kind == "COUNTER_INCREASED" || kind == "TELEMETRY_STATE_CHANGED"
        || kind == "TELEMETRY_VALUE_CHANGED"
        || kind == "VIOLATION_STARTED" || kind == "VIOLATION_LOGGED"
        || kind == "VIOLATION_ENDED" || kind == "RULE_FAILED";
}

bool monitoringEventNeedsAcknowledgement(const QJsonObject& event)
{
    return monitoringEventIsNewAlarm(event);
}

QString monitoringRuleUsage(const MonitoringRule& rule)
{
    if (rule.plotOnly() || rule.requirement == QStringLiteral("RECORD_CHANGES"))
        return rule.requirement;
    return rule.requirement == QStringLiteral("REACH")
        ? QStringLiteral("REACH") : QStringLiteral("CHECK");
}

QString monitoringRuleMode(const MonitoringRule& rule)
{
    if (rule.plotOnly() || rule.requirement == QStringLiteral("RECORD_CHANGES"))
        return rule.requirement;
    if (rule.requirement == QStringLiteral("CHECK_ONCE")) return QStringLiteral("CHECK_ONCE");
    return rule.requirement == QStringLiteral("REACH")
        ? QStringLiteral("ONE_SHOT") : QStringLiteral("CONTINUOUS");
}

bool monitoringRuleRecordsChanges(const MonitoringRule& rule)
{
    if (rule.requirement == QStringLiteral("RECORD_CHANGES")) return true;
    return !rule.assertionCriteria.isEmpty()
        && std::all_of(rule.assertionCriteria.cbegin(), rule.assertionCriteria.cend(),
            [](const MonitoringCriterion& criterion) {
                return criterion.contentType == QStringLiteral("CHANGE_EVENT");
            });
}

QString monitoringRuleIntervalPreset(const MonitoringRule& rule)
{
    if (rule.intervalStartType == QStringLiteral("IMMEDIATE")
        && rule.intervalEndType == QStringLiteral("SESSION_END"))
        return QStringLiteral("FULL");
    if (rule.intervalStartType == QStringLiteral("CONDITION")
        && rule.intervalEndType == QStringLiteral("START_FALSE"))
        return QStringLiteral("CONDITION");
    return QStringLiteral("CUSTOM");
}

QJsonObject MonitoringEvent::toJsonObject() const
{
    return {{QStringLiteral("event_id"), eventId},
            {QStringLiteral("profile_id"), profileId},
            {QStringLiteral("session_id"), sessionId},
            {QStringLiteral("monitor_id"), monitorId},
            {QStringLiteral("rule_id"), monitorId},
            {QStringLiteral("group_id"), groupId},
            {QStringLiteral("rule_name"), ruleName},
            {QStringLiteral("kind"), kind},
            {QStringLiteral("severity"), severity},
            {QStringLiteral("alarm_action"), alarmAction},
            {QStringLiteral("event_class"), eventClass},
            {QStringLiteral("occurred_at_utc"), occurredAtUtc},
            {QStringLiteral("observed_at_utc"), observedAtUtc},
            {QStringLiteral("confirmed_at_utc"), confirmedAtUtc},
            {QStringLiteral("recorded_at_utc"), recordedAtUtc},
            {QStringLiteral("cycle_id"), cycleId},
            {QStringLiteral("cycle_index"), static_cast<double>(cycleIndex)},
            {QStringLiteral("started_at_utc"), startedAtUtc},
            {QStringLiteral("recovered_at_utc"), recoveredAtUtc},
            {QStringLiteral("related_event_id"), relatedEventId},
            {QStringLiteral("acknowledged"), acknowledged},
            {QStringLiteral("active"), active},
            {QStringLiteral("evidence"), evidence}};
}

QJsonObject MonitoringCriterion::expression() const
{
    QJsonObject object{
        {QStringLiteral("op"), op},
        {QStringLiteral("telemetry_id"), telemetryId},
        {QStringLiteral("criterion_id"), criterionId},
        {QStringLiteral("content_type"), contentType}};
    if (!calculation.isEmpty()) {
        object.remove(QStringLiteral("telemetry_id"));
        object.insert(QStringLiteral("calculation"), calculation);
    }
    if (minimumDelta) object.insert(QStringLiteral("minimum_delta"), *minimumDelta);
    if (minimumEventIntervalMs)
        object.insert(QStringLiteral("minimum_event_interval_ms"),
                      static_cast<double>(*minimumEventIntervalMs));
    if (!telemetryDefinitionSnapshot.isEmpty())
        object.insert(QStringLiteral("telemetry_definition_snapshot"), telemetryDefinitionSnapshot);
    if (contentType == QStringLiteral("PLOT_ONLY")) {
        object.remove(QStringLiteral("op"));
        object.insert(QStringLiteral("value_source"), valueSource);
        return object;
    }
    if (contentType == QStringLiteral("CHANGE_EVENT")) {
        object.insert(QStringLiteral("target_configured"), false);
        return object;
    }
    if (op == QStringLiteral("counter_increment")) {
        object.insert("value_source", "RAW");
        if (incrementMode != "exact") object.insert("increment_mode", incrementMode);
        else if (targetConfigured) object.insert("increment", value);
        else object.insert("target_configured", false);
        return object;
    }
    if (op == QStringLiteral("counter_delta")) {
        object.insert(QStringLiteral("counter"), QJsonObject{{"reset_policy", counterResetPolicy}, {"wrap_bits", counterWrapBits}});
        object.insert(QStringLiteral("delta_operator"), deltaOperator);
    }
    if (valueSource == QStringLiteral("RAW")) {
        object.insert(QStringLiteral("value_source"), valueSource);
        if (targetConfigured) {
            if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
                object.insert(QStringLiteral("raw_lower"), rawLower);
                object.insert(QStringLiteral("raw_upper"), rawUpper);
            } else object.insert(QStringLiteral("raw_target"), rawTarget);
        } else object.insert(QStringLiteral("target_configured"), false);
    } else if (!targetConfigured) {
        object.insert(QStringLiteral("target_configured"), false);
    } else if (op == QStringLiteral("between") || op == QStringLiteral("outside")) {
        object.insert(QStringLiteral("lower"), lower);
        object.insert(QStringLiteral("upper"), upper);
    } else if (op == QStringLiteral("enum_in")) {
        object.insert(QStringLiteral("values"), QJsonArray{value});
    } else {
        object.insert(QStringLiteral("value"), value);
    }
    if (op == QStringLiteral("approximately_equal")
        || op == QStringLiteral("approximately_not_equal")) {
        object.insert(QStringLiteral("tolerance_mode"), toleranceMode);
        if (toleranceMode == QStringLiteral("absolute")
            || toleranceMode == QStringLiteral("absolute_and_percentage"))
            object.insert(QStringLiteral("absolute_tolerance"), absoluteTolerance);
        if (toleranceMode == QStringLiteral("percentage")
            || toleranceMode == QStringLiteral("absolute_and_percentage"))
            object.insert(QStringLiteral("relative_tolerance"), relativeTolerance);
    }
    if (!valueLabel.isEmpty()) object.insert(QStringLiteral("enum_label"), valueLabel);
    return object;
}

QStringList MonitoringCriterion::telemetryIds() const
{
    if (calculation.isEmpty()) return telemetryId.isEmpty() ? QStringList{} : QStringList{telemetryId};
    return monitoringTelemetryIds(QJsonObject{{"calculation", calculation}});
}
