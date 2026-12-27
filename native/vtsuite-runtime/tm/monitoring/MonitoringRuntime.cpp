#include "MonitoringRuntime.h"

#include "../core/TelemetryStore.h"
#include "../core/TelemetryTypes.h"
#include "../core/TelemetryRawComparison.h"
#include "../history/simple/StateTransitionCore.h"
#include "../testverdict/VerdictEngine.h"
#include "../testverdict/RelativeVerdict.h"
#include "../testverdict/CounterIncrement.h"
#include "../testverdict/TelemetryCalculation.h"
#include <cmath>
#include "MonitoringProfileCodec.h"

#include <QDateTime>
#include <QJsonArray>
#include <QtMath>

#include <algorithm>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

QJsonObject combinedExpression(const QVector<MonitoringCriterion>& criteria,
                               const QString& logic)
{
    QJsonArray operands;
    for (const MonitoringCriterion& criterion : criteria)
        operands.append(criterion.expression());
    if (operands.size() == 1) return operands.first().toObject();
    return {{QStringLiteral("op"), logic == QStringLiteral("OR")
                 ? QStringLiteral("any") : QStringLiteral("all")},
            {QStringLiteral("operands"), operands}};
}

QJsonObject criteriaExpression(const QVector<MonitoringCriterion>& criteria,
                               const QString& logic)
{
    return combinedExpression(criteria, logic);
}

bool isTerminalState(MonitoringRuleState state)
{
    return state == MonitoringRuleState::Passed
        || state == MonitoringRuleState::Failed
        || state == MonitoringRuleState::IntervalEnded;
}

bool ruleCanRearm(const MonitoringRule& rule)
{
    if (rule.plotOnly())
        return rule.intervalEndType != QStringLiteral("SESSION_END")
            && (rule.intervalStartType == QStringLiteral("CONDITION")
                || rule.intervalEndType == QStringLiteral("CONDITION"));
    return rule.requirement == QStringLiteral("HOLD") || rule.legacyReachReenter;
}

bool isChangeEventRule(const MonitoringRule& rule)
{
    return !rule.assertionCriteria.isEmpty()
        && std::all_of(rule.assertionCriteria.cbegin(), rule.assertionCriteria.cend(),
            [](const MonitoringCriterion& criterion) {
                return criterion.contentType == QStringLiteral("CHANGE_EVENT");
            });
}

bool isRecordChangesRule(const MonitoringRule& rule)
{
    return monitoringRuleRecordsChanges(rule);
}

QString resultState(const QJsonObject& result)
{
    return result.value(QStringLiteral("state")).toString(QStringLiteral("INDETERMINATE"));
}

quint64 incrementMask(const TelemetryDefinition& definition)
{
    if (definition.elementCount > 1 || definition.bitFieldSigned
        || definition.bitWidth > 64) return 0;
    switch (definition.dataType) {
    case TelemetryDataType::UInt8: case TelemetryDataType::UInt16:
    case TelemetryDataType::UInt32: case TelemetryDataType::UInt64:
    case TelemetryDataType::BitField: case TelemetryDataType::Enum: break;
    default: return 0;
    }
    if (definition.bitWidth == 64 || (definition.bitWidth == 0 && definition.dataType == TelemetryDataType::UInt64))
        return std::numeric_limits<quint64>::max();
    const auto modulus = RelativeVerdictEvaluator::modulusFromDefinition(definition);
    return modulus ? modulus - 1 : 0;
}

bool incrementRaw(const TelemetryRuntimeValue& sample, quint64 mask, quint64* raw)
{
    if (telemetryLogicalRawBits(sample, raw)) return *raw <= mask;
    // Some scalar sources only carry numeric rawValue. Never round an ambiguous large integer.
    if (!sample.rawInteger.isEmpty() || !sample.logicalRawHex.isEmpty()
        || !sample.rawIntegerArray.isEmpty() || !sample.logicalRawHexArray.isEmpty()
        || !std::isfinite(sample.rawValue) || sample.rawValue < 0
        || sample.rawValue > 9007199254740991.0 || std::floor(sample.rawValue) != sample.rawValue)
        return false;
    *raw = static_cast<quint64>(sample.rawValue);
    return *raw <= mask;
}

QString reasonText(const QString& reason)
{
    if (reason == "WAITING_FOR_COUNTER_SAMPLE") return QStringLiteral("等待计数基线之后的新样本");
    if (reason == "WAITING_FOR_SESSION_SAMPLE") return QStringLiteral("等待本次监视开始后的依赖样本");
    if (reason == "OBSERVATION_CONTEXT_MISSING") return QStringLiteral("缺少样本来源和时钟段信息");
    if (reason == "OBSERVATION_CONTEXT_MISMATCH") return QStringLiteral("计算依赖属于不同来源、运行批次或时钟段");
    if (reason == "SAMPLE_SKEW") return QStringLiteral("计算依赖的采样时差超限");
    if (reason == "UNIT_MISMATCH") return QStringLiteral("一致性判据的工程单位不兼容");
    if (reason == "NONFINITE_CALCULATION") return QStringLiteral("计算结果不是有限数值");
    if (reason == "RAW_UNAVAILABLE") return QStringLiteral("没有可用于原码判读的字段位值");
    if (reason == QStringLiteral("WAITING_FOR_POST_START"))
        return QStringLiteral("等待区间开始后的新样本");
    if (reason == QStringLiteral("NO_VALID_SAMPLE"))
        return QStringLiteral("尚无有效样本");
    if (reason == QStringLiteral("STALE"))
        return QStringLiteral("最后有效样本已超过数据有效期");
    if (reason == QStringLiteral("TELEMETRY_MISSING"))
        return QStringLiteral("当前协议中不存在该遥测");
    if (reason == QStringLiteral("NOT_APPLICABLE"))
        return QStringLiteral("当前协议状态下该遥测不适用");
    if (reason == QStringLiteral("APPLICABILITY_UNKNOWN"))
        return QStringLiteral("遥测适用状态未知");
    if (reason == QStringLiteral("PARSE_ERROR"))
        return QStringLiteral("遥测样本解析失败");
    if (reason == QStringLiteral("INVALID_SAMPLE"))
        return QStringLiteral("最新遥测样本无效");
    if (reason == QStringLiteral("INVALID_RULE"))
        return QStringLiteral("规则配置无效");
    return reason.isEmpty() ? QString{} : QStringLiteral("判据当前无法求值");
}

QString isoUtc(qint64 milliseconds)
{
    return milliseconds > 0
        ? QDateTime::fromMSecsSinceEpoch(milliseconds, Qt::UTC).toString(Qt::ISODateWithMs)
        : QString{};
}

QString abnormalState(const MonitoringRule& rule, const QString& assertionTruth)
{
    if (rule.plotOnly()) return QStringLiteral("NOT_APPLICABLE");
    if (rule.requirement != QStringLiteral("HOLD")
        || (assertionTruth != QStringLiteral("TRUE")
            && assertionTruth != QStringLiteral("FALSE")))
        return QStringLiteral("INDETERMINATE");
    const bool satisfied = assertionTruth == QStringLiteral("TRUE");
    const bool abnormal = rule.alarmDirection == QStringLiteral("WHEN_TRUE")
        ? satisfied : !satisfied;
    return abnormal ? QStringLiteral("TRUE") : QStringLiteral("FALSE");
}

QJsonObject eventFromValue(const QJsonValue& value)
{
    return value.toObject();
}
}

MonitoringRuntime::MonitoringRuntime(const TelemetryStore* telemetry,
                                     MonitoringProfileStore* profileStore,
                                     QObject* parent)
    : QObject(parent), telemetry_(telemetry), profileStore_(profileStore)
{
    timer_.setInterval(250);
    connect(&timer_, &QTimer::timeout, this, &MonitoringRuntime::evaluateTimedRules);
}

bool MonitoringRuntime::allRulesCompleted() const
{
    if (completedNormally_ && completionUnresolvedRuleCount_ > 0) return false;
    for (const auto& group : profile_.groups) for (const auto& rule : group.rules) {
        if (!rule.enabled) continue;
        const auto clock = ruleClocks_.constFind(rule.ruleId);
        if (rule.plotOnly()) {
            // A plot that never triggered has no verdict to resolve at session close.
            if (sessionState_ != MonitoringSessionState::Stopped
                && (clock == ruleClocks_.cend() || !clock->intervalEnded)) return false;
            continue;
        }
        if (isRecordChangesRule(rule)) {
            // Legacy CHANGE_EVENT profiles historically did not gate a VTP
            // completion. New rule-level recording must finish its configured
            // interval before it counts as complete, but never produces a verdict.
            if (rule.requirement == QStringLiteral("RECORD_CHANGES")
                && (clock == ruleClocks_.cend() || !clock->intervalStarted
                    || !clock->intervalEnded)) return false;
            continue;
        }
        if (clock == ruleClocks_.cend() || !clock->intervalEnded) return false;
        if (clock->state == MonitoringRuleState::Stopped) return false;
        if (rule.legacyReachReenter && !stepsCompleted_) return false;
    }
    return true;
}

bool MonitoringRuntime::signalStepsCompleted(QString* error)
{
    if (!embeddedTestSession_ || sessionState_ == MonitoringSessionState::Stopped)
        return fail(error, QStringLiteral("会话不处于可接收步骤完成信号的状态。"));
    if (!stepsCompleted_) {
        stepsCompleted_ = true;
        stepsCompletedAtMs_ = activeClockMs();
    }
    evaluateNow();
    if (error) error->clear();
    return true;
}

qint64 MonitoringRuntime::elapsedMs() const
{
    return sessionState_ == MonitoringSessionState::Stopped ? 0 : activeClockMs();
}

MonitoringSession MonitoringRuntime::currentSession() const
{
    return {sessionId_, profile_.profileId, startedAt_, sessionState_, elapsedMs()};
}

QJsonObject MonitoringRuntime::eventArchiveStatus() const
{
    if (!profileStore_)
        return {{QStringLiteral("state"), QStringLiteral("NOT_CONFIGURED")}};
    if (persistenceError_.isEmpty())
        return {{QStringLiteral("state"), QStringLiteral("COMPLETE")}};
    return {{QStringLiteral("state"), QStringLiteral("PARTIAL")},
            {QStringLiteral("failed_event_id"), persistenceFailureEventId_},
            {QStringLiteral("error"), persistenceError_}};
}

QJsonObject MonitoringRuntime::completionPolicy() const
{
    QJsonObject policy{{QStringLiteral("mode"), completionMode_}};
    if (completionMode_ == QStringLiteral("AFTER_DURATION"))
        policy.insert(QStringLiteral("duration_ms"), completionDurationMs_);
    else if (completionMode_ == QStringLiteral("RULE_COMPLETED"))
        policy.insert(QStringLiteral("rule_id"), completionRuleId_);
    return policy;
}

qint64 MonitoringRuntime::activeClockMs() const
{
    if (!clock_.isValid()) return 0;
    const qint64 wallElapsed = sessionState_ == MonitoringSessionState::Paused
        ? pausedAtMs_ : clock_.elapsed();
    return qMax<qint64>(0, wallElapsed - accumulatedPauseMs_);
}

QVector<MonitoringRuleSnapshot> MonitoringRuntime::snapshots() const
{
    QVector<MonitoringRuleSnapshot> result;
    for (const MonitoringGroup& group : profile_.groups) {
        for (const MonitoringRule& rule : group.rules) {
            MonitoringRuleSnapshot snapshot;
            snapshot.ruleId = rule.ruleId;
            snapshot.groupId = group.groupId;
            snapshot.mode = monitoringRuleMode(rule);
            snapshot.usage = monitoringRuleUsage(rule);
            snapshot.repeatPolicy = rule.legacyReachReenter || (rule.plotOnly() && ruleCanRearm(rule))
                ? QStringLiteral("REENTER") : QStringLiteral("ONCE");
            snapshot.intervalPreset = monitoringRuleIntervalPreset(rule);
            snapshot.alarmDirection = rule.alarmDirection;
            const auto it = ruleClocks_.constFind(rule.ruleId);
            if (it != ruleClocks_.cend()) {
                snapshot.state = it->state;
                snapshot.intervalStarted = it->intervalStarted;
                snapshot.intervalEnded = it->intervalEnded;
                snapshot.requirementSatisfied = it->requirementSatisfied;
                snapshot.startTruth = it->startTruth;
                snapshot.endTruth = it->endTruth;
                snapshot.assertionTruth = it->assertionTruth;
                snapshot.abnormalTruth = it->abnormalTruth;
                snapshot.indeterminateReason = it->indeterminateReason;
                snapshot.indeterminateReasonText = reasonText(it->indeterminateReason);
                snapshot.cycleId = it->cycleId;
                snapshot.cycleIndex = it->cycleIndex;
                snapshot.cycleEnteredAtUtc = it->cycleEnteredAtUtc;
                snapshot.cycleEndedAtUtc = it->cycleEndedAtUtc;
                snapshot.cycleEndReason = it->cycleEndReason;
                snapshot.cycleResult = it->cycleResult;
                snapshot.waitingForRearm = it->waitingForRearm;
                snapshot.cycleEvidence = it->cycleEvidence;
                if (it->intervalStarted && it->intervalStartedAtMs >= 0) {
                    snapshot.intervalElapsedMs = qMax<qint64>(0,
                        activeClockMs() - it->intervalStartedAtMs);
                    if (it->intervalDurationMs > 0 && !it->intervalEnded) {
                        snapshot.intervalRemainingMs = qMax<qint64>(0,
                            it->intervalDurationMs - snapshot.intervalElapsedMs);
                    }
                }
                snapshot.activeAlarm = it->alarmOpen && it->notifyActive;
                snapshot.activeEvent = it->eventOpen || (it->alarmOpen && rule.alarmAction == "PROMPT");
                snapshot.acknowledged = it->acknowledged;
                snapshot.alarmEventId = it->alarmEventId;
                snapshot.latestEvidence = it->evidence;
            } else if (!rule.enabled) {
                snapshot.state = MonitoringRuleState::Inactive;
            }
            result.append(std::move(snapshot));
        }
    }
    return result;
}

int MonitoringRuntime::activeAlarmCount() const
{
    int count = 0;
    for (auto it = ruleClocks_.cbegin(); it != ruleClocks_.cend(); ++it)
        if (it->alarmOpen && it->notifyActive) ++count;
    return count;
}

void MonitoringRuntime::configureUpdateReminder()
{
    reminderRules_.clear();
    reminderEntries_.clear();
    reminderSignature_.clear();
    reminderDependenciesDirty_ = profile_.updateReminder.enabled;
    if (!profile_.updateReminder.enabled) return;
    for (const auto& group : profile_.groups) for (const auto& rule : group.rules) {
        if (!rule.enabled || rule.plotOnly()) continue;
        ReminderRuleDependencies dependencies;
        const auto add = [this](const QVector<MonitoringCriterion>& criteria, QSet<int>* indices) {
            for (const auto& criterion : criteria) for (const QString& id : criterion.telemetryIds()) {
                const int index = telemetry_->indexForReference(id);
                if (index >= 0) indices->insert(index);
            }
        };
        if (rule.intervalStartType == QStringLiteral("CONDITION"))
            add(rule.intervalStartCriteria, &dependencies.waiting);
        add(rule.assertionCriteria, &dependencies.active);
        if (rule.intervalEndType == QStringLiteral("CONDITION"))
            add(rule.intervalEndCriteria, &dependencies.active);
        reminderRules_.insert(rule.ruleId, dependencies);
    }
}

QVector<MonitoringUpdateReminder> MonitoringRuntime::updateReminders() const
{
    QVector<MonitoringUpdateReminder> result;
    if (!profile_.updateReminder.enabled || sessionState_ == MonitoringSessionState::Stopped)
        return result;
    const qint64 nowNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    const double thresholdMs = profile_.updateReminder.thresholdSeconds * 1000.0;
    for (auto it = reminderEntries_.cbegin(); it != reminderEntries_.cend(); ++it) {
        const auto& value = telemetry_->runtimeValue(it.key());
        if (value.applicability == TelemetryApplicability::NotApplicable) continue;
        const qint64 sinceNs = value.lastValidSampleTimestampNs > 0
            ? value.lastValidSampleTimestampNs : it->activatedAtNs;
        const qint64 ageMs = qMax<qint64>(0, (nowNs - sinceNs) / 1000000LL);
        if (ageMs < thresholdMs) continue;
        const auto& definition = telemetry_->definition(it.key());
        QStringList rules = it->ruleIds.values();
        rules.sort();
        result.append({it.key(), definition.id, definition.name, ageMs, rules});
    }
    std::sort(result.begin(), result.end(), [](const auto& left, const auto& right) {
        return left.telemetryIndex < right.telemetryIndex;
    });
    return result;
}

bool MonitoringRuntime::refreshUpdateReminder()
{
    if (!profile_.updateReminder.enabled) return false;
    if (reminderDependenciesDirty_) {
        QHash<int, QSet<QString>> active;
        for (auto it = reminderRules_.cbegin(); it != reminderRules_.cend(); ++it) {
            const auto clock = ruleClocks_.constFind(it.key());
            const MonitoringRule* rule = rulesById_.value(it.key(), nullptr);
            if (clock == ruleClocks_.cend() || !rule
                || (clock->intervalEnded && !ruleCanRearm(*rule))) continue;
            const auto& indices = clock->intervalStarted && !clock->intervalEnded
                ? it->active : it->waiting;
            for (int index : indices) active[index].insert(it.key());
        }
        for (auto it = reminderEntries_.begin(); it != reminderEntries_.end();) {
            if (!active.contains(it.key())) it = reminderEntries_.erase(it);
            else ++it;
        }
        const qint64 nowNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
        for (auto it = active.cbegin(); it != active.cend(); ++it) {
            auto entry = reminderEntries_.find(it.key());
            if (entry == reminderEntries_.end())
                entry = reminderEntries_.insert(it.key(), ReminderEntry{nowNs, {}});
            entry->ruleIds = it.value();
        }
        reminderDependenciesDirty_ = false;
    }
    const qint64 nowNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    for (auto it = reminderEntries_.begin(); it != reminderEntries_.end(); ++it) {
        const bool notApplicable = telemetry_->runtimeValue(it.key()).applicability
            == TelemetryApplicability::NotApplicable;
        if (it->notApplicable && !notApplicable)
            it->activatedAtNs = nowNs;
        it->notApplicable = notApplicable;
    }
    QStringList signature;
    const QVector<MonitoringUpdateReminder> current = updateReminders();
    syncUpdateReminderEvents(current);
    for (const auto& reminder : current)
        signature.append(QStringLiteral("%1:%2").arg(reminder.telemetryIndex).arg(reminder.elapsedMs / 1000));
    const QString next = signature.join(QLatin1Char('|'));
    const bool changed = next != reminderSignature_;
    reminderSignature_ = next;
    return changed;
}

void MonitoringRuntime::syncUpdateReminderEvents(
    const QVector<MonitoringUpdateReminder>& current)
{
    QHash<QString, ActiveUpdateReminderEvent> currentEvents;
    const auto keyFor = [](int telemetryIndex, const QString& ruleId) {
        return QString::number(telemetryIndex) + QChar(0x1f) + ruleId;
    };
    for (const MonitoringUpdateReminder& reminder : current) {
        for (const QString& ruleId : reminder.ruleIds) {
            const QString key = keyFor(reminder.telemetryIndex, ruleId);
            currentEvents.insert(key, {activeUpdateReminderEvents_.value(key).eventId,
                                       reminder.telemetryIndex, ruleId});
            if (activeUpdateReminderEvents_.contains(key)) continue;
            const MonitoringRule* rule = nullptr;
            for (const MonitoringGroup& group : profile_.groups)
                for (const MonitoringRule& candidate : group.rules)
                    if (candidate.ruleId == ruleId) rule = &candidate;
            const auto clock = ruleClocks_.constFind(ruleId);
            const QString eventId = recordEvent(
                QStringLiteral("TELEMETRY_UPDATE_REMINDER_STARTED"), rule,
                clock == ruleClocks_.cend() ? nullptr : &clock.value(),
                {{QStringLiteral("telemetry_id"), reminder.telemetryId},
                 {QStringLiteral("telemetry_name"), reminder.telemetryName},
                 {QStringLiteral("age_ms"), reminder.elapsedMs},
                 {QStringLiteral("threshold_ms"),
                  profile_.updateReminder.thresholdSeconds * 1000.0}});
            currentEvents[key].eventId = eventId;
        }
    }
    for (auto it = activeUpdateReminderEvents_.cbegin();
         it != activeUpdateReminderEvents_.cend(); ++it) {
        if (currentEvents.contains(it.key())) continue;
        const ActiveUpdateReminderEvent active = it.value();
        const TelemetryDefinition& definition = telemetry_->definition(active.telemetryIndex);
        const MonitoringRule* rule = nullptr;
        for (const MonitoringGroup& group : profile_.groups)
            for (const MonitoringRule& candidate : group.rules)
                if (candidate.ruleId == active.ruleId) rule = &candidate;
        const auto clock = ruleClocks_.constFind(active.ruleId);
        const bool telemetryStillRequired = reminderEntries_.contains(active.telemetryIndex)
            && reminderEntries_.value(active.telemetryIndex).ruleIds.contains(active.ruleId);
        const bool notApplicable = telemetry_->runtimeValue(active.telemetryIndex).applicability
            == TelemetryApplicability::NotApplicable;
        const QString kind = telemetryStillRequired && !notApplicable
            ? QStringLiteral("TELEMETRY_UPDATE_REMINDER_RECOVERED")
            : QStringLiteral("TELEMETRY_UPDATE_REMINDER_ENDED");
        const QString reason = notApplicable ? QStringLiteral("NOT_APPLICABLE")
            : telemetryStillRequired ? QStringLiteral("DATA_REFRESHED")
                                     : QStringLiteral("RULE_NO_LONGER_ACTIVE");
        recordEvent(kind, rule, clock == ruleClocks_.cend() ? nullptr : &clock.value(),
            {{QStringLiteral("telemetry_id"), definition.id},
             {QStringLiteral("telemetry_name"), definition.name},
             {QStringLiteral("clear_reason"), reason}}, it->eventId);
    }
    activeUpdateReminderEvents_ = std::move(currentEvents);
}

void MonitoringRuntime::closeUpdateReminderEvents(const QString& reason)
{
    for (auto it = activeUpdateReminderEvents_.cbegin();
         it != activeUpdateReminderEvents_.cend(); ++it) {
        const ActiveUpdateReminderEvent active = it.value();
        if (active.telemetryIndex < 0 || active.telemetryIndex >= telemetry_->size()) continue;
        const TelemetryDefinition& definition = telemetry_->definition(active.telemetryIndex);
        const MonitoringRule* rule = nullptr;
        for (const MonitoringGroup& group : profile_.groups)
            for (const MonitoringRule& candidate : group.rules)
                if (candidate.ruleId == active.ruleId) rule = &candidate;
        const auto clock = ruleClocks_.constFind(active.ruleId);
        recordEvent(QStringLiteral("TELEMETRY_UPDATE_REMINDER_ENDED"), rule,
            clock == ruleClocks_.cend() ? nullptr : &clock.value(),
            {{QStringLiteral("telemetry_id"), definition.id},
             {QStringLiteral("telemetry_name"), definition.name},
             {QStringLiteral("clear_reason"), reason}}, it->eventId);
    }
    activeUpdateReminderEvents_.clear();
}

bool MonitoringRuntime::start(const MonitoringProfile& profile, QString* error,
                              const QJsonObject& completionPolicy)
{
    if (!telemetry_ || telemetry_->size() <= 0)
        return fail(error, QStringLiteral("请先加载遥测协议，再开始状态监视。"));
    if (sessionState_ == MonitoringSessionState::Running
        || sessionState_ == MonitoringSessionState::Paused)
        return fail(error, QStringLiteral("当前已有状态监视会话运行，请先停止。"));
    if (!MonitoringProfileCodec::validate(profile, error)) return false;
    const QJsonValue modeValue = completionPolicy.value(QStringLiteral("mode"));
    const QString completionMode = modeValue.toString(QStringLiteral("SESSION_END"))
        .trimmed().toUpper();
    if (modeValue.isUndefined() == false && !modeValue.isString())
        return fail(error, QStringLiteral("monitoring_completion.mode 必须是字符串。"));
    if (completionMode != QStringLiteral("SESSION_END")
        && completionMode != QStringLiteral("AFTER_DURATION")
        && completionMode != QStringLiteral("RULE_COMPLETED")
        && completionMode != QStringLiteral("MANUAL"))
        return fail(error, QStringLiteral("monitoring_completion.mode 不受支持。"));
    if (!completionPolicy.isEmpty() && !embeddedTestSession_)
        return fail(error, QStringLiteral("监视结束策略只适用于 VTP 嵌入式会话。"));
    qint64 completionDurationMs = 0;
    QString completionRuleId;
    if (completionMode == QStringLiteral("AFTER_DURATION")) {
        const QJsonValue durationValue = completionPolicy.value(QStringLiteral("duration_ms"));
        completionDurationMs = durationValue.toInteger(-1);
        if (!durationValue.isDouble() || completionDurationMs < 1
            || static_cast<double>(completionDurationMs) != durationValue.toDouble())
            return fail(error, QStringLiteral("AFTER_DURATION 需要正整数 duration_ms。"));
    } else if (completionMode == QStringLiteral("RULE_COMPLETED")) {
        completionRuleId = completionPolicy.value(QStringLiteral("rule_id")).toString().trimmed();
        bool foundConditionRule = false;
        for (const MonitoringGroup& group : profile.groups) {
            for (const MonitoringRule& rule : group.rules) {
                if (rule.ruleId != completionRuleId) continue;
                foundConditionRule = rule.enabled && !isRecordChangesRule(rule) && !rule.plotOnly()
                    && rule.intervalEndType == QStringLiteral("CONDITION");
            }
        }
        if (completionRuleId.isEmpty() || !foundConditionRule)
            return fail(error, QStringLiteral("RULE_COMPLETED 必须引用启用且以 CONDITION 结束的 VTM 准则。"));
    }
    int enabledRules = 0;
    for (const MonitoringGroup& group : profile.groups) {
        for (const MonitoringRule& rule : group.rules) {
            if (!rule.enabled) continue;
            ++enabledRules;
            const auto checkCriterion = [this, &rule, error](const MonitoringCriterion& criterion,
                                                             bool recordVariable) {
                for (const QString& id : criterion.telemetryIds()) {
                    const int index = telemetry_->indexForReference(id);
                    if (index < 0) {
                    if (error) *error = QStringLiteral("规则“%1”引用的遥测不存在：%2")
                        .arg(rule.name, id);
                    return false;
                    }
                    if (criterion.op == "counter_increment") {
                        const quint64 mask = incrementMask(telemetry_->definition(index));
                        if (!mask || (criterion.incrementMode == "exact" && static_cast<quint64>(criterion.value) > mask))
                            return fail(error, QStringLiteral("规则“%1”的计数增加须使用无符号单值遥测，且增加次数不得超出原码位宽：%2").arg(rule.name, id));
                    }
                    if (criterion.contentType == QStringLiteral("CHANGE_EVENT")
                        || criterion.contentType == QStringLiteral("PLOT_ONLY")
                        || (recordVariable && rule.requirement == QStringLiteral("RECORD_CHANGES"))) {
                        const TelemetryDefinition& definition = telemetry_->definition(index);
                        const bool array = definition.dataType == TelemetryDataType::Float32Array
                            || definition.dataType == TelemetryDataType::Float64Array
                            || definition.dataType == TelemetryDataType::UInt8Array
                            || definition.dataType == TelemetryDataType::Int8Array
                            || definition.dataType == TelemetryDataType::UInt16Array
                            || definition.dataType == TelemetryDataType::Int16Array
                            || definition.dataType == TelemetryDataType::UInt32Array
                            || definition.dataType == TelemetryDataType::Int32Array
                            || definition.elementCount > 1;
                        if (array && rule.plotOnly())
                            return fail(error, QStringLiteral("规则“%1”的仅绘图只支持单值遥测：%2").arg(rule.name, id));
                        const bool discrete = !definition.enumMapping.isEmpty()
                            || definition.dataType == TelemetryDataType::Boolean
                            || definition.dataType == TelemetryDataType::Enum
                            || definition.dataType == TelemetryDataType::BitField;
                        if (array || (criterion.minimumDelta && discrete)) {
                            if (error) *error = array
                                ? QStringLiteral("规则“%1”的变化事件只支持单值遥测：%2").arg(rule.name, id)
                                : QStringLiteral("规则“%1”的状态变化事件不支持最小数值变化量：%2").arg(rule.name, id);
                            return false;
                        }
                    }
                }
                return true;
            };
            for (const MonitoringCriterion& criterion : rule.assertionCriteria)
                if (!checkCriterion(criterion, rule.requirement == QStringLiteral("RECORD_CHANGES"))) return false;
            if (rule.intervalStartType == QStringLiteral("CONDITION"))
                for (const MonitoringCriterion& criterion : rule.intervalStartCriteria)
                    if (!checkCriterion(criterion, false)) return false;
            if (rule.intervalEndType == QStringLiteral("CONDITION"))
                for (const MonitoringCriterion& criterion : rule.intervalEndCriteria)
                    if (!checkCriterion(criterion, false)) return false;
        }
    }
    if (enabledRules == 0) return fail(error, QStringLiteral("监视准则中没有启用的规则。"));

    profile_ = profile;
    stepsCompleted_ = false;
    completionMode_ = completionMode;
    completionRuleId_ = completionRuleId;
    completionDurationMs_ = completionDurationMs;
    completionReason_.clear();
    stepsCompletedAtMs_ = -1;
    completionUnresolvedRuleCount_ = 0;
    completedNormally_ = false;
    sessionId_ = createMonitoringId(QStringLiteral("MON-SESSION"));
    startedAt_ = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    persistenceFailureEventId_.clear();
    persistenceError_.clear();
    if (profileStore_ && !profileStore_->beginSession(profile_, sessionId_, startedAt_, error)) {
        persistenceError_ = error ? *error : QStringLiteral("无法创建监视会话归档。");
        emit persistenceError(persistenceError_);
        return false;
    }
    ruleClocks_.clear();
    activeUpdateReminderEvents_.clear();
    sessionStartSequences_.clear();
    calculationCache_.clear();
    for (const auto& definition : telemetry_->definitions())
        sessionStartSequences_.insert(definition.id, telemetry_->runtimeValue(telemetry_->indexForId(definition.id)).updateSequence);
    for (const MonitoringGroup& group : profile_.groups) {
        for (const MonitoringRule& rule : group.rules) {
            RuleClock clock;
            clock.groupId = group.groupId;
            ruleClocks_.insert(rule.ruleId, clock);
        }
    }
    if (embeddedTestSession_)
        events_ = {};
    else
        loadEvents(profile_.profileId);
    clock_.start();
    pausedAtMs_ = 0;
    accumulatedPauseMs_ = 0;
    sessionState_ = MonitoringSessionState::Running;
    snapshotDirty_ = false;
    configureRuleDependencies();
    configureUpdateReminder();
    timer_.start(); // Also flush batch-driven snapshots; only timed rules are reevaluated here.
    recordEvent(QStringLiteral("SESSION_STARTED"), nullptr, nullptr,
                {{QStringLiteral("profile_name"), profile_.name}});
    evaluateNow();
    emit sessionStateChanged(sessionState_);
    emit snapshotChanged();
    if (error) error->clear();
    return true;
}

bool MonitoringRuntime::pause(QString* error)
{
    if (sessionState_ != MonitoringSessionState::Running)
        return fail(error, QStringLiteral("没有正在运行的状态监视会话。"));
    pausedAtMs_ = clock_.elapsed();
    sessionState_ = MonitoringSessionState::Paused;
    if (!profile_.updateReminder.enabled) timer_.stop();
    for (auto it = ruleClocks_.begin(); it != ruleClocks_.end(); ++it) {
        it->entrySinceMs = -1;
        it->entrySequences.clear();
        it->startBoundarySinceMs = -1;
        it->counterBaselines.clear();
        it->enumBaselines.clear();
        it->changeEventLastRecordedAtNs.clear();
        if (!it->intervalEnded) setRuleState(it.key(), &it.value(), MonitoringRuleState::Paused);
    }
    recordEvent(QStringLiteral("SESSION_PAUSED"), nullptr, nullptr, {});
    emit sessionStateChanged(sessionState_);
    emit snapshotChanged();
    if (error) error->clear();
    return true;
}

bool MonitoringRuntime::resume(QString* error)
{
    if (sessionState_ != MonitoringSessionState::Paused)
        return fail(error, QStringLiteral("状态监视会话当前未暂停。"));
    accumulatedPauseMs_ += qMax<qint64>(0, clock_.elapsed() - pausedAtMs_);
    sessionState_ = MonitoringSessionState::Running;
    recordEvent(QStringLiteral("SESSION_RESUMED"), nullptr, nullptr, {});
    timer_.start();
    evaluateNow();
    emit sessionStateChanged(sessionState_);
    emit snapshotChanged();
    if (error) error->clear();
    return true;
}

bool MonitoringRuntime::stop(QString* error)
{
    return closeSession(false, {}, error);
}

bool MonitoringRuntime::finishTestSession(const QString& reason, QString* error)
{
    const bool completed = reason == "PHASE_COMPLETED" || reason == "TEST_COMPLETED";
    if (!embeddedTestSession_ || (!completed && reason != "OPERATOR_STOPPED" && reason != "TEST_INTERRUPTED"))
        return fail(error, QStringLiteral("测试监视结束原因无效。"));
    return closeSession(completed, reason, error);
}

bool MonitoringRuntime::complete(const QString& reason, QString* error)
{
    if (completedNormally_) {
        if (error) error->clear();
        return true;
    }
    if (!embeddedTestSession_ || !stepsCompleted_)
        return fail(error, QStringLiteral("只有步骤完成后的 VTP 嵌入式监视会话可以正常结束。"));
    if (reason != QStringLiteral("AFTER_DURATION")
        && reason != QStringLiteral("RULE_COMPLETED")
        && reason != QStringLiteral("MANUAL"))
        return fail(error, QStringLiteral("监视会话正常结束原因不受支持。"));
    if (reason != completionMode_)
        return fail(error, QStringLiteral("监视会话结束原因与配置的 monitoring_completion.mode 不匹配。"));
    return closeSession(true, reason, error);
}

bool MonitoringRuntime::closeSession(bool normalCompletion, const QString& reason,
                                     QString* error)
{
    if (sessionState_ == MonitoringSessionState::Stopped)
        return fail(error, QStringLiteral("没有活动的状态监视会话。"));
    timer_.stop();
    const bool testEnd = reason == "PHASE_COMPLETED" || reason == "TEST_COMPLETED"
        || reason == "OPERATOR_STOPPED" || reason == "TEST_INTERRUPTED";
    const QString endReason = testEnd || normalCompletion ? reason : QStringLiteral("SESSION_STOPPED");
    int unresolvedRuleCount = 0;
    for (const MonitoringGroup& group : profile_.groups) {
        for (const MonitoringRule& rule : group.rules) {
            auto it = ruleClocks_.find(rule.ruleId);
            if (!rule.enabled || it == ruleClocks_.end() || isTerminalState(it->state)) continue;
            if (rule.plotOnly()) {
                it->assertionTruth = it->abnormalTruth = QStringLiteral("NOT_APPLICABLE");
                if (it->intervalStarted && !it->intervalEnded) {
                    auto ended = it->evidence;
                    ended.insert(QStringLiteral("interval_ended"), true);
                    finishCycle(rule, &it.value(), QStringLiteral("ENDED"),
                        normalCompletion ? reason : QStringLiteral("SESSION_STOPPED"), ended);
                    it->waitingForRearm = false;
                    setRuleState(rule.ruleId, &it.value(), MonitoringRuleState::IntervalEnded);
                } else {
                    setRuleState(rule.ruleId, &it.value(), MonitoringRuleState::Stopped);
                }
                continue;
            }
            const bool legacyChangeEventRule = isChangeEventRule(rule);
            const bool recordChangesRule = isRecordChangesRule(rule);
            if (testEnd && !recordChangesRule && !it->intervalEnded && rule.requirement == "HOLD") {
                // A phase boundary is not a user stop. Only samples evaluated inside
                // this cycle count, and recovery cannot erase a confirmed alarm.
                const QString result = normalCompletion ? it->holdResult()
                    : reason == "OPERATOR_STOPPED" ? QStringLiteral("STOPPED") : QStringLiteral("INTERRUPTED");
                if (it->intervalStarted) {
                    auto evidence = it->evidence;
                    evidence["interval_ended"] = true;
                    evidence["had_confirmed_alarm"] = it->hadConfirmedAlarm;
                    evidence["has_valid_judgement"] = it->sawDeterminateAssertion;
                    finishCycle(rule, &it.value(), result, reason, evidence);
                } else if (it->cycleIndex == 0) {
                    // No cycle opened. Do not manufacture a start time or a plot window.
                    recordEvent("RULE_INCOMPLETE", &rule, &it.value(),
                        {{"result",result}, {"cycle_end_reason",reason}, {"interval_started",false}});
                }
                if (result == "INDETERMINATE" && (it->intervalStarted || it->cycleIndex == 0)) ++unresolvedRuleCount;
                setRuleState(rule.ruleId, &it.value(), normalCompletion
                    ? MonitoringRuleState::IntervalEnded : MonitoringRuleState::Stopped);
                continue;
            }
            if (!recordChangesRule && !it->intervalEnded) ++unresolvedRuleCount;
            if (it->eventOpen) {
                const QString recorded = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
                recordEvent(QStringLiteral("EVENT_ENDED"), &rule, &it.value(),
                    it->cycleEvidence, it->activeEventId, {}, recorded,
                    it->cycleId, it->cycleIndex);
                it->eventOpen = false;
                it->activeEventId.clear();
            }
            if (recordChangesRule) {
                if (!legacyChangeEventRule) {
                    QJsonObject ended = it->evidence;
                    // Stopping an active observation closes its recording interval;
                    // a rule that never entered its interval remains not applicable.
                    const bool recorded = it->intervalStarted;
                    ended.insert(QStringLiteral("record_mode"), QStringLiteral("RECORD_CHANGES"));
                    ended.insert(QStringLiteral("observation_state"), recorded
                        ? QStringLiteral("ENDED") : QStringLiteral("WAITING_START"));
                    ended.insert(QStringLiteral("recording_state"), recorded
                        ? QStringLiteral("ENDED")
                        : it->intervalStarted ? QStringLiteral("RECORDING") : QStringLiteral("WAITING_START"));
                    ended.insert(QStringLiteral("record_result"), recorded
                        ? QStringLiteral("RECORDED") : QStringLiteral("NOT_APPLICABLE"));
                    ended.insert(QStringLiteral("interval_started"), it->intervalStarted);
                    ended.insert(QStringLiteral("interval_ended"), true);
                    ended.insert(QStringLiteral("cycle_end_reason"), endReason);
                    if (it->intervalStarted && !it->cycleStartEventId.isEmpty())
                        recordEvent(QStringLiteral("EVENT_ENDED"), &rule, &it.value(), ended,
                            it->cycleStartEventId, {}, QDateTime::currentDateTimeUtc()
                                .toString(Qt::ISODateWithMs));
                    it->evidence = ended;
                    it->cycleEvidence = ended;
                    it->assertionTruth = recorded ? QStringLiteral("OBSERVATION_ENDED")
                                                  : QStringLiteral("NOT_APPLICABLE");
                    it->abnormalTruth = QStringLiteral("NOT_APPLICABLE");
                } else if (it->intervalStarted && !it->cycleStartEventId.isEmpty()) {
                    QJsonObject ended = it->evidence;
                    ended.insert(QStringLiteral("content_type"), QStringLiteral("CHANGE_EVENT"));
                    ended.insert(QStringLiteral("observation_state"), QStringLiteral("ENDED"));
                    ended.insert(QStringLiteral("cycle_end_reason"), endReason);
                    recordEvent(QStringLiteral("EVENT_ENDED"), &rule, &it.value(), ended,
                        it->cycleStartEventId, {}, QDateTime::currentDateTimeUtc()
                            .toString(Qt::ISODateWithMs));
                }
                it->intervalEnded = true;
            } else if (it->intervalStarted && !it->intervalEnded) {
                // Older embedded callers use stop() as their session-end signal.
                // The testing runner sends an explicit completion or interruption.
                const bool evaluateDeadline = testEnd ? normalCompletion : reason.isEmpty();
                if (evaluateDeadline && embeddedTestSession_
                    && it->sawDeterminateAssertion
                    && rule.requirement == QStringLiteral("REACH")
                    && !rule.legacyReachReenter
                    && rule.intervalEndType == QStringLiteral("SESSION_END")
                    && !it->requirementSatisfied) {
                    const QString endedAt = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
                    it->evidence = evidenceFor(rule, QStringLiteral("FAILED"),
                        it->startTruth, it->endTruth, true, true,
                        {{QStringLiteral("completion"), QStringLiteral("SESSION_END_UNSATISFIED")}},
                        {}, it->cycleIndex, it->cycleId);
                    it->evidence.insert(QStringLiteral("result"), QStringLiteral("FAIL"));
                    it->evidence.insert(QStringLiteral("cycle_end_reason"),
                                        QStringLiteral("SESSION_END_UNSATISFIED"));
                    finishCycle(rule, &it.value(), QStringLiteral("FAIL"),
                        QStringLiteral("SESSION_END_UNSATISFIED"), it->evidence,
                        endedAt, endedAt);
                    setRuleState(rule.ruleId, &it.value(), MonitoringRuleState::Failed);
                    recordEvent(QStringLiteral("RULE_FAILED"), &rule, &it.value(),
                        it->evidence, it->cycleStartEventId, endedAt, endedAt,
                        it->cycleId, it->cycleIndex);
                    continue;
                } else if (rule.requirement == QStringLiteral("REACH")
                           || rule.requirement == QStringLiteral("CHECK_ONCE")) {
                    it->assertionTruth = QStringLiteral("STOPPED");
                    it->evidence = evidenceFor(rule, "STOPPED", it->startTruth, it->endTruth, true, true,
                        {{"completion", testEnd ? reason : QStringLiteral("USER_ABORTED")}}, {}, it->cycleIndex, it->cycleId);
                    finishCycle(rule, &it.value(), testEnd && normalCompletion ? "INDETERMINATE"
                        : reason == "TEST_INTERRUPTED" ? "INTERRUPTED" : "STOPPED",
                        testEnd ? reason : QStringLiteral("USER_ABORTED"), it->evidence);
                } else {
                    it->evidence.insert(QStringLiteral("interval_ended"), true);
                    finishCycle(rule, &it.value(), QStringLiteral("STOPPED"),
                        QStringLiteral("SESSION_STOPPED"), it->evidence, {},
                        QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
                }
            }
            if (!it->intervalEnded) it->intervalEnded = true;
            setRuleState(rule.ruleId, &it.value(), MonitoringRuleState::Stopped);
        }
    }
    closeUpdateReminderEvents(normalCompletion
        ? QStringLiteral("SESSION_COMPLETED") : QStringLiteral("SESSION_STOPPED"));
    if (normalCompletion) {
        completedNormally_ = true;
        completionReason_ = reason;
        completionUnresolvedRuleCount_ = unresolvedRuleCount;
    }
    QJsonObject completionEvidence{{QStringLiteral("active_alarm_count"), activeAlarmCount()}};
    if (testEnd || normalCompletion) {
        completionEvidence.insert(QStringLiteral("completion_reason"), reason);
        completionEvidence.insert(QStringLiteral("unresolved_rule_count"), unresolvedRuleCount);
    }
    recordEvent(normalCompletion ? QStringLiteral("SESSION_COMPLETED")
                                 : QStringLiteral("SESSION_STOPPED"),
                nullptr, nullptr, completionEvidence);
    sessionState_ = MonitoringSessionState::Stopped;
    for (auto it = ruleClocks_.begin(); it != ruleClocks_.end(); ++it) {
        it->alarmOpen = false; it->notifyActive = false;
    }
    for (int i = 0; i < events_.size(); ++i) {
        auto event = events_[i].toObject();
        if (event.value("session_id").toString() == sessionId_ && event.value("active").toBool()) {
            event.insert("active", false); event.insert("session_state", "STOPPED");
            events_[i] = event;
        }
    }
    reminderEntries_.clear();
    reminderRules_.clear();
    reminderSignature_.clear();
    reminderDependenciesDirty_ = false;
    reverseRuleDependencies_.clear();
    rulesById_.clear();
    timeDependentRuleIds_.clear();
    snapshotDirty_ = false;
    emit sessionStateChanged(sessionState_);
    emit snapshotChanged();
    if (error) error->clear();
    return true;
}

bool MonitoringRuntime::acknowledge(const QString& alarmEventId, QString* error)
{
    int alarmIndex = -1;
    for (int i = events_.size() - 1; i >= 0; --i) {
        const auto event = events_[i].toObject();
        const auto kind = event.value("kind").toString();
        if (event.value("event_id").toString() == alarmEventId
            && (kind == "ALARM_STARTED" || kind == "ALARM_OCCURRED"
                || (kind == "COUNTER_INCREASED" && event.value("event_class").toString() == "ALARM"))) {
            alarmIndex = i; break;
        }
    }
    if (alarmIndex < 0) return fail(error, QStringLiteral("告警事件不存在。"));
    auto alarm = events_[alarmIndex].toObject();
    if (alarm.value("acknowledged").toBool()) { if (error) error->clear(); return true; }
    QJsonObject acknowledgement;
    if (profileStore_) {
        if (!profileStore_->acknowledgeEvent(profile_.profileId, alarmEventId, error, &acknowledgement)) {
            persistenceFailureEventId_ = alarmEventId;
            persistenceError_ = error ? *error : QStringLiteral("无法保存告警确认事实。");
            emit persistenceError(persistenceError_);
            return false;
        }
    } else {
        acknowledgement = alarm;
        const QString now = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
        acknowledgement.insert("event_id", createMonitoringId("MON-EVENT"));
        acknowledgement.insert("kind", "ALARM_ACKNOWLEDGED");
        acknowledgement.insert("related_event_id", alarmEventId);
        acknowledgement.insert("occurred_at_utc", now);
        acknowledgement.insert("recorded_at_utc", now);
        acknowledgement.insert("active", false);
        acknowledgement.insert("acknowledged", true);
    }
    alarm.insert("acknowledged", true); events_[alarmIndex] = alarm;
    for (auto it = ruleClocks_.begin(); it != ruleClocks_.end(); ++it) {
        if (it->alarmEventId == alarmEventId) {
            it->acknowledged = true; it->evidence.insert("acknowledged", true);
        }
    }
    if (!acknowledgement.isEmpty()) { events_.append(acknowledgement); emit eventRecorded(acknowledgement); }
    emit snapshotChanged(); if (error) error->clear(); return true;
}

QString MonitoringRuntime::expressionState(const QJsonObject& expression,
                                            const MonitoringRule& rule) const
{
    Q_UNUSED(rule);
    return resultState(VerdictEngine::evaluateExpressionForStore(telemetry_, expression));
}

TelemetryCalculationResult MonitoringRuntime::calculationValue(const MonitoringCriterion& criterion) const
{
    QVector<quint64> sequences;
    QString context;
    for (const auto& id : criterion.telemetryIds()) {
        const int index = telemetry_->indexForReference(id);
        sequences.append(index < 0 ? 0 : telemetry_->runtimeValue(index).updateSequence);
        if (index >= 0) {
            const auto& sample = telemetry_->runtimeValue(index);
            context += id + sample.observation.sourceId + sample.observation.streamEpoch
                + sample.observation.clockDomain + QString::number(sample.observation.timeSegment);
        }
    }
    const auto existing = calculationCache_.constFind(criterion.criterionId);
    if (existing != calculationCache_.cend() && existing->sequences == sequences && existing->context == context) return existing->result;
    const auto result = evaluateTelemetryCalculation(telemetry_, criterion.calculation);
    calculationCache_.insert(criterion.criterionId, {sequences, context, result});
    return result;
}

// Keep a fixed reference per criterion for the whole waiting phase or active interval.
// This is distinct from counter_delta, which advances its reference on every sample.
void MonitoringRuntime::captureIncrements(const MonitoringRule& rule, RuleClock* clock,
    const QVector<MonitoringCriterion>& criteria, qint64 nowUtcMs) const
{
    for (const auto& c : criteria) {
        if (c.op != "counter_increment") continue;
        const int index = telemetry_->indexForReference(c.telemetryId);
        if (index < 0) continue;
        const auto& sample = telemetry_->runtimeValue(index);
        const auto& obs = sample.observation;
        const QString context = obs.sourceId + QChar(31) + obs.streamEpoch + QChar(31)
            + obs.clockDomain + QChar(31) + QString::number(obs.timeSegment);
        const auto old = clock->increments.constFind(c.criterionId);
        if (old != clock->increments.cend() && old->context == context
            && old->sequence <= sample.updateSequence && old->timestampNs <= sample.lastValidSampleTimestampNs)
            continue;
        clock->increments.remove(c.criterionId);
        if (!criteriaAreFresh(rule, {c}, nowUtcMs, nullptr, false, nullptr)) continue;
        quint64 raw = 0;
        if (!incrementRaw(sample, incrementMask(telemetry_->definition(index)), &raw)) continue;
        clock->increments.insert(c.criterionId, {sample.updateSequence, raw, sample.lastValidSampleTimestampNs, context});
    }
}

QString MonitoringRuntime::evaluateCriteria(const MonitoringRule& rule,
    const QVector<MonitoringCriterion>& criteria, const QString& logic, qint64 nowUtcMs,
    const RuleClock* clock, bool requirePostStart, QJsonObject* details) const
{
    bool unknown = criteria.isEmpty(), decisive = false;
    const bool any = logic == "OR";
    QJsonArray samples;
    QString reason;
    for (const auto& criterion : criteria) {
        if (criterion.contentType == QStringLiteral("CHANGE_EVENT")) {
            unknown = true;
            if (reason.isEmpty()) reason = QStringLiteral("CHANGE_EVENT_IS_NOT_A_VERDICT");
            continue;
        }
        QJsonObject freshness;
        const bool fresh = criteriaAreFresh(rule, {criterion}, nowUtcMs, clock, requirePostStart, &freshness);
        QString truth = QStringLiteral("INDETERMINATE");
        if (fresh) {
            if (criterion.op == "counter_delta") truth = clock ? clock->counterDetails.value(criterion.criterionId).value("truth").toString("INDETERMINATE") : QStringLiteral("INDETERMINATE");
            else if (criterion.op == "counter_increment") {
                const int index = telemetry_->indexForReference(criterion.telemetryId);
                const auto mask = incrementMask(telemetry_->definition(index));
                quint64 raw = 0;
                if (clock && incrementRaw(telemetry_->runtimeValue(index), mask, &raw)) {
                    const auto baseline = clock->increments.value(criterion.criterionId);
                    const quint64 delta = (raw - baseline.raw) & mask;
                    const auto target = criterion.incrementMode == "exact" ? static_cast<quint64>(criterion.value) : 0;
                    truth = CounterIncrement::matches(criterion.incrementMode, delta, target) ? "TRUE" : "FALSE";
                }
            }
            else if (criterion.calculation.isEmpty()) truth = expressionState(criterion.expression(), rule);
            else {
                // Reuse the exact scalar comparator without recomputing unchanged operands.
                const auto calculated = calculationValue(criterion);
                if (calculated.valid) {
                    truth = VerdictEngine::evaluateScalarValue(calculated.value, criterion.expression());
                }
            }
        }
        for (const auto& value : freshness.value("samples").toArray()) samples.append(value);
        if (truth == "INDETERMINATE") {
            unknown = true;
            if (reason.isEmpty()) reason = freshness.value("reason").toString("INVALID_SAMPLE");
        }
        if ((any && truth == "TRUE") || (!any && truth == "FALSE")) decisive = true;
    }
    const QString truth = decisive ? (any ? QStringLiteral("TRUE") : QStringLiteral("FALSE"))
        : unknown ? QStringLiteral("INDETERMINATE") : any ? QStringLiteral("FALSE") : QStringLiteral("TRUE");
    if (details) *details = {{"samples", samples}, {"reason", truth == "INDETERMINATE" ? reason : QString{}},
                            {"reason_text", truth == "INDETERMINATE" ? reasonText(reason) : QString{}}};
    return truth;
}

QString MonitoringRuntime::utcFromNanoseconds(qint64 timestampNs) const
{
    return timestampNs > 0 ? isoUtc(timestampNs / 1000000LL) : QString{};
}

qint64 MonitoringRuntime::latestCriteriaTimestampNs(
    const QVector<MonitoringCriterion>& criteria) const
{
    qint64 latest = 0;
    for (const MonitoringCriterion& criterion : criteria) for (const QString& id : criterion.telemetryIds()) {
        const int index = telemetry_->indexForReference(id);
        if (index < 0) continue;
        latest = qMax(latest, telemetry_->runtimeValue(index).receiveTimestampNs);
    }
    return latest;
}

QString MonitoringRuntime::criteriaReason(const QJsonObject& details) const
{
    return details.value(QStringLiteral("reason")).toString();
}

bool MonitoringRuntime::criteriaAreFresh(const MonitoringRule& rule,
                                         const QVector<MonitoringCriterion>& criteria,
                                         qint64 nowUtcMs, const RuleClock* clock,
                                         bool requirePostStart, QJsonObject* details) const
{
    QStringList ids;
    for (const MonitoringCriterion& criterion : criteria)
        for (const QString& id : criterion.telemetryIds()) if (!ids.contains(id)) ids.append(id);
    QJsonArray samples;
    bool allFresh = !ids.isEmpty();
    QString firstReason;
    for (const QString& id : ids) {
        const int index = telemetry_->indexForReference(id);
        if (index < 0) {
            allFresh = false;
            if (firstReason.isEmpty()) firstReason = QStringLiteral("TELEMETRY_MISSING");
            samples.append(QJsonObject{{QStringLiteral("telemetry_id"), id},
                                       {QStringLiteral("state"), QStringLiteral("MISSING")},
                                       {QStringLiteral("reason"), QStringLiteral("TELEMETRY_MISSING")}});
            continue;
        }
        const TelemetryRuntimeValue& value = telemetry_->runtimeValue(index);
        const qint64 ageMs = value.lastValidSampleTimestampNs <= 0 ? -1
            : qMax<qint64>(0, nowUtcMs - value.lastValidSampleTimestampNs / 1000000LL);
        const bool trackedForPostStart = requirePostStart && std::any_of(criteria.cbegin(),
            criteria.cend(), [&id](const MonitoringCriterion& criterion) {
                return criterion.telemetryIds().contains(id);
            });
        const quint64 triggerSequence = clock ? clock->triggerSequences.value(id, 0) : 0;
        const bool waitingForPostStart = trackedForPostStart && clock
            && clock->triggerSequences.contains(id)
            && value.updateSequence <= triggerSequence;
        const bool calculated = std::any_of(criteria.cbegin(), criteria.cend(), [&id](const auto& c) {
            return !c.calculation.isEmpty() && c.telemetryIds().contains(id);
        });
        const bool adjacentCounter = std::any_of(criteria.cbegin(), criteria.cend(), [](const auto& c) { return c.op == "counter_delta"; });
        const auto maximumAge = rule.timing.maximumDataAgeMs.has_value() ? rule.timing.maximumDataAgeMs
            : calculated || adjacentCounter ? std::optional<qint64>(10000) : std::nullopt;
        const bool tooOld = maximumAge && (ageMs < 0 || ageMs > *maximumAge);
        const bool increment = std::any_of(criteria.cbegin(), criteria.cend(), [&id](const auto& c) {
            return c.telemetryId == id && c.op == "counter_increment";
        });
        const bool beforeSession = (calculated || increment || rule.requirement == "CHECK_ONCE")
            && value.updateSequence <= sessionStartSequences_.value(telemetry_->definition(index).id);
        const bool beforeInterval = rule.requirement == "CHECK_ONCE" && clock && clock->intervalStarted
            && value.lastValidSampleTimestampNs < QDateTime::fromString(clock->cycleEnteredAtUtc, Qt::ISODateWithMs).toMSecsSinceEpoch() * 1000000LL;
        const bool notApplicable = value.applicability == TelemetryApplicability::NotApplicable;
        const bool applicabilityUnknown = value.applicability == TelemetryApplicability::Unknown;
        QString sampleReason;
        if (!value.hasValidSample) sampleReason = QStringLiteral("NO_VALID_SAMPLE");
        else if (beforeSession) sampleReason = QStringLiteral("WAITING_FOR_SESSION_SAMPLE");
        else if (beforeInterval) sampleReason = QStringLiteral("WAITING_FOR_POST_START");
        else if (waitingForPostStart) sampleReason = QStringLiteral("WAITING_FOR_POST_START");
        else if (notApplicable) sampleReason = QStringLiteral("NOT_APPLICABLE");
        else if (applicabilityUnknown) sampleReason = QStringLiteral("APPLICABILITY_UNKNOWN");
        else if (value.quality == DataQuality::ParseError) sampleReason = QStringLiteral("PARSE_ERROR");
        else if (tooOld || value.quality == DataQuality::Stale) sampleReason = QStringLiteral("STALE");
        else if (value.quality != DataQuality::Valid) sampleReason = QStringLiteral("INVALID_SAMPLE");
        if (sampleReason.isEmpty()) {
            const bool needsRaw = std::any_of(criteria.cbegin(), criteria.cend(), [&id](const MonitoringCriterion& c) {
                return c.telemetryId == id && c.valueSource == "RAW";
            });
            quint64 rawBits = 0;
            if (increment && !incrementRaw(value, incrementMask(telemetry_->definition(index)), &rawBits))
                sampleReason = QStringLiteral("RAW_UNAVAILABLE");
            else if (increment && clock) {
                for (const auto& c : criteria) if (c.telemetryId == id && c.op == "counter_increment") {
                    const auto base = clock->increments.constFind(c.criterionId);
                    if (base == clock->increments.cend() || value.updateSequence <= base->sequence)
                        sampleReason = QStringLiteral("WAITING_FOR_COUNTER_SAMPLE");
                }
            } else if (needsRaw && !increment && !telemetryLogicalRawBits(value, &rawBits))
                sampleReason = QStringLiteral("RAW_UNAVAILABLE");
        }
        const bool sampleFresh = sampleReason.isEmpty()
            && value.quality == DataQuality::Valid
            && !notApplicable && !applicabilityUnknown
            && !tooOld && !waitingForPostStart;
        allFresh = allFresh && sampleFresh;
        if (!sampleFresh && firstReason.isEmpty()) firstReason = sampleReason;
        const QString sampleState = sampleFresh ? QStringLiteral("FRESH") : sampleReason;
        samples.append(QJsonObject{
            {QStringLiteral("telemetry_id"), id},
            {QStringLiteral("quality"), static_cast<int>(value.quality)},
            {QStringLiteral("applicability"), static_cast<int>(value.applicability)},
            {QStringLiteral("has_valid_sample"), value.hasValidSample},
            {QStringLiteral("age_ms"), ageMs},
            {QStringLiteral("maximum_age_ms"), rule.timing.maximumDataAgeMs
                ? QJsonValue(static_cast<double>(*rule.timing.maximumDataAgeMs)) : QJsonValue()},
            {QStringLiteral("last_valid_sample_timestamp_ns"),
             QString::number(value.lastValidSampleTimestampNs)},
            {QStringLiteral("last_valid_sample_at_utc"),
             utcFromNanoseconds(value.lastValidSampleTimestampNs)},
            {QStringLiteral("update_sequence"), QString::number(value.updateSequence)},
            {QStringLiteral("trigger_sequence"), QString::number(triggerSequence)},
            {QStringLiteral("reason"), sampleReason},
            {QStringLiteral("reason_text"), reasonText(sampleReason)},
            {QStringLiteral("state"), sampleState}});
    }
    for (const auto& criterion : criteria) if (!criterion.calculation.isEmpty()) {
        const auto calculated = calculationValue(criterion);
        if (!calculated.valid) {
            allFresh = false;
            if (firstReason.isEmpty()) firstReason = calculated.reason;
        }
    }
    if (criteria.isEmpty() && firstReason.isEmpty())
        firstReason = QStringLiteral("INVALID_RULE");
    if (details) *details = {{QStringLiteral("samples"), samples},
                             {QStringLiteral("reason"), firstReason},
                             {QStringLiteral("reason_text"), reasonText(firstReason)}};
    return allFresh;
}

QJsonObject MonitoringRuntime::evidenceFor(const MonitoringRule& rule, const QString& truth,
                                           const QString& startTruth,
                                           const QString& endTruth,
                                           bool intervalStarted,
                                           bool intervalEnded,
                                           const QJsonObject& timing,
                                           const QString& indeterminateReason,
                                           quint64 cycleIndex,
                                           const QString& cycleId) const
{
    QJsonArray assertionValues;
    QJsonArray startValues;
    QJsonArray endValues;
    auto appendCriterion = [this, &rule, &startValues](QJsonArray* values, const MonitoringCriterion& criterion) {
        const int index = telemetry_->indexForReference(criterion.telemetryId);
        QJsonObject row = criterion.expression();
        row.insert(QStringLiteral("telemetry_name"), criterion.telemetryName);
        row.insert(QStringLiteral("value_label"), criterion.valueLabel);
        if (!criterion.calculation.isEmpty()) {
            const auto calculated = calculationValue(criterion);
            row.insert("actual_value", calculated.valid ? QJsonValue(calculated.value) : QJsonValue(QJsonValue::Null));
            row.insert("actual_display", calculated.valid ? QString::number(calculated.value, 'g', 15) : QStringLiteral("无法判定"));
            row.insert("dependencies", calculated.samples);
            if(!calculated.details.isEmpty())row.insert("calculation_details",calculated.details);
            row.insert("reason", calculated.reason);
        } else if (index < 0) {
            row.insert(QStringLiteral("quality"), QStringLiteral("INVALID"));
            row.insert(QStringLiteral("child_truth"), QStringLiteral("INDETERMINATE"));
        } else {
            const TelemetryRuntimeValue& runtime = telemetry_->runtimeValue(index);
            const TelemetryDefinition& definition = telemetry_->definition(index);
            QString display = QString::number(runtime.engineeringValue, 'g', 15);
            const qint64 enumValue = static_cast<qint64>(runtime.engineeringValue);
            if (qFuzzyCompare(runtime.engineeringValue + 1.0,
                              static_cast<double>(enumValue) + 1.0)
                && definition.enumMapping.contains(enumValue))
                display = definition.enumMapping.value(enumValue);
            else if (!criterion.valueLabel.isEmpty()
                     && runtime.engineeringValue == criterion.value)
                display = criterion.valueLabel;
            else if (runtime.quality != DataQuality::Valid)
                display = QStringLiteral("数据无效");
            row.insert(QStringLiteral("actual_value"), runtime.engineeringValue);
            row.insert(QStringLiteral("actual_display"), display);
            if (criterion.valueSource == "RAW") {
                quint64 bits = 0;
                row.insert(QStringLiteral("actual_value"), telemetryLogicalRawBits(runtime, &bits)
                    ? QJsonValue(QString::number(bits)) : QJsonValue(QJsonValue::Null));
                row.insert(QStringLiteral("actual_display"), telemetryLogicalRawDisplay(runtime));
            }
            row.insert(QStringLiteral("raw_value"), runtime.rawValue);
            row.insert(QStringLiteral("raw_integer"), runtime.rawInteger);
            row.insert(QStringLiteral("logical_raw_hex"), runtime.logicalRawHex);
            row.insert(QStringLiteral("source_raw_hex"),
                       QString::fromLatin1(runtime.sourceRawBytes.toHex(' ').toUpper()));
            row.insert(QStringLiteral("quality"), static_cast<int>(runtime.quality));
            row.insert(QStringLiteral("source_timestamp_ns"), runtime.sourceTimestampNs);
            row.insert(QStringLiteral("receive_timestamp_ns"), runtime.receiveTimestampNs);
            // Keep the established numeric fields for VTP display while also
            // preserving exact epoch nanoseconds for event-linked history queries.
            row.insert(QStringLiteral("source_timestamp_ns_exact"),
                       QString::number(runtime.sourceTimestampNs));
            row.insert(QStringLiteral("receive_timestamp_ns_exact"),
                       QString::number(runtime.receiveTimestampNs));
            row.insert(QStringLiteral("source_id"), runtime.observation.sourceId);
            row.insert(QStringLiteral("stream_epoch"), runtime.observation.streamEpoch);
            row.insert(QStringLiteral("clock_domain"), runtime.observation.clockDomain);
            row.insert(QStringLiteral("time_segment"),
                       QString::number(runtime.observation.timeSegment));
            row.insert(QStringLiteral("last_valid_sample_timestamp_ns"),
                       QString::number(runtime.lastValidSampleTimestampNs));
            row.insert(QStringLiteral("last_valid_sample_at_utc"),
                       utcFromNanoseconds(runtime.lastValidSampleTimestampNs));
            row.insert(QStringLiteral("update_sequence"), QString::number(runtime.updateSequence));
            row.insert(QStringLiteral("has_valid_sample"), runtime.hasValidSample);
            const bool recordChanges = rule.requirement == QStringLiteral("RECORD_CHANGES")
                && !isChangeEventRule(rule);
            row.insert(QStringLiteral("child_truth"),
                criterion.contentType == QStringLiteral("CHANGE_EVENT") || recordChanges
                ? runtime.hasValidSample && runtime.quality == DataQuality::Valid
                    ? QStringLiteral("OBSERVING") : QStringLiteral("INDETERMINATE")
                : runtime.hasValidSample && runtime.quality == DataQuality::Valid
                    ? resultState(VerdictEngine::evaluateExpressionForStore(telemetry_, criterion.expression()))
                    : QStringLiteral("INDETERMINATE"));
        }
        QJsonObject freshness;
        if (criterion.op == "counter_increment") {
            const auto it = ruleClocks_.constFind(rule.ruleId);
            const auto* clock = it == ruleClocks_.cend() ? nullptr : &it.value();
            const bool postStart = rule.intervalStartType == "CONDITION" && values != &startValues;
            const auto state = evaluateCriteria(rule, {criterion}, "AND", QDateTime::currentMSecsSinceEpoch(),
                                                clock, postStart, &freshness);
            row.insert("child_truth", state);
            row.insert("actual_display", QStringLiteral("—"));
            row.insert("actual_value", QJsonValue::Null);
            if (clock && clock->increments.contains(criterion.criterionId)) {
                const auto base = clock->increments.value(criterion.criterionId);
                row.insert("baseline_raw", QString::number(base.raw));
                row.insert("baseline_sequence", QString::number(base.sequence));
                if (index >= 0 && state != "INDETERMINATE") {
                    const auto mask = incrementMask(telemetry_->definition(index));
                    quint64 current = 0;
                    if (incrementRaw(telemetry_->runtimeValue(index), mask, &current)) {
                        const auto actual = QString::number((current - base.raw) & mask);
                        row.insert("actual_display", actual);
                        row.insert("actual_value", actual);
                    }
                }
            }
            if (!freshness.value("reason").toString().isEmpty()) row.insert("reason", freshness.value("reason"));
        } else if (criterion.contentType != QStringLiteral("CHANGE_EVENT")
            && !(rule.requirement == QStringLiteral("RECORD_CHANGES")
                 && !isChangeEventRule(rule))) {
            row.insert("child_truth", evaluateCriteria(rule, {criterion}, "AND",
                QDateTime::currentMSecsSinceEpoch(), nullptr, false, &freshness));
            if (!freshness.value("reason").toString().isEmpty()) row.insert("reason", freshness.value("reason"));
        } else if (rule.requirement == QStringLiteral("RECORD_CHANGES")
                   && !isChangeEventRule(rule)) {
            row.insert(QStringLiteral("record_mode"), QStringLiteral("RECORD_CHANGES"));
        } else {
            row.insert(QStringLiteral("content_type"), QStringLiteral("CHANGE_EVENT"));
        }
        values->append(row);
    };
    for (const MonitoringCriterion& criterion : rule.assertionCriteria) {
        if (rule.plotOnly()) {
            // Archive bindings, never evaluate or sample plotted streams as assertions.
            auto reference = criterion.expression();
            reference.insert(QStringLiteral("telemetry_name"), criterion.telemetryName);
            reference.insert(QStringLiteral("telemetry_type"), criterion.telemetryType);
            assertionValues.append(reference);
        } else {
            appendCriterion(&assertionValues, criterion);
        }
    }
    if (rule.intervalStartType == QStringLiteral("CONDITION"))
        for (const MonitoringCriterion& criterion : rule.intervalStartCriteria)
            appendCriterion(&startValues, criterion);
    if (rule.intervalEndType == QStringLiteral("CONDITION"))
        for (const MonitoringCriterion& criterion : rule.intervalEndCriteria)
            appendCriterion(&endValues, criterion);
    QJsonObject result{{QStringLiteral("rule_id"), rule.ruleId},
            {QStringLiteral("mode"), monitoringRuleMode(rule)},
            {QStringLiteral("truth"), truth},
            {QStringLiteral("start_truth"), startTruth},
            {QStringLiteral("end_truth"), endTruth},
            {QStringLiteral("interval_started"), intervalStarted},
            {QStringLiteral("interval_ended"), intervalEnded},
            {QStringLiteral("interval_start_type"), rule.intervalStartType},
            {QStringLiteral("interval_end_type"), rule.intervalEndType},
            {QStringLiteral("interval_duration_ms"),
             rule.intervalEndType == QStringLiteral("DURATION")
                 ? QJsonValue(static_cast<double>(rule.intervalDurationMs)) : QJsonValue()},
            {QStringLiteral("requirement"), rule.requirement},
            {QStringLiteral("alarm_direction"), rule.alarmDirection},
            {QStringLiteral("abnormal_truth"), abnormalState(rule, truth)},
            {QStringLiteral("start_logic"), rule.intervalStartLogic},
            {QStringLiteral("start_criteria"), startValues},
            {QStringLiteral("end_logic"), rule.intervalEndLogic},
            {QStringLiteral("end_criteria"), endValues},
            {QStringLiteral("assertion_logic"), rule.assertionLogic},
            {QStringLiteral("criteria"), assertionValues},
            {QStringLiteral("timing"), timing},
            {QStringLiteral("indeterminate_reason"), indeterminateReason},
            {QStringLiteral("indeterminate_reason_text"), reasonText(indeterminateReason)},
            {QStringLiteral("cycle_id"), cycleId},
            {QStringLiteral("cycle_index"), static_cast<double>(cycleIndex)},
            {QStringLiteral("evaluated_at_utc"),
             QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)}};
    if (rule.requirement == QStringLiteral("RECORD_CHANGES")) {
        const bool recorded = intervalStarted && intervalEnded;
        result.insert(QStringLiteral("recording_state"), recorded
            ? QStringLiteral("ENDED")
            : intervalStarted ? QStringLiteral("RECORDING") : QStringLiteral("WAITING_START"));
        result.insert(QStringLiteral("record_result"), recorded
            ? QStringLiteral("RECORDED") : QStringLiteral("NOT_APPLICABLE"));
    }
    return result;
}

void MonitoringRuntime::setRuleState(const QString& ruleId, RuleClock* clock,
                                     MonitoringRuleState state)
{
    if (!clock || clock->state == state) return;
    clock->state = state;
    emit ruleStateChanged(ruleId, state);
}

QString MonitoringRuntime::recordFailure(const MonitoringRule& rule, const RuleClock* clock,
                                         const QJsonObject& evidence)
{
    const QString kind = rule.alarmAction == "ALARM" || rule.alarmAction == "ABORT_TEST"
        ? QStringLiteral("ALARM_OCCURRED") : rule.alarmAction == "PROMPT"
            ? QStringLiteral("PROMPT_OCCURRED") : QStringLiteral("VIOLATION_LOGGED");
    const QString id = recordEvent(kind, &rule, clock, evidence);
    recordEvent("RULE_FAILED", &rule, clock, evidence, id);
    return id;
}

QString MonitoringRuntime::recordEvent(const QString& kind, const MonitoringRule* rule,
                                       const RuleClock* clock, const QJsonObject& evidence,
                                       const QString& relatedEventId,
                                       const QString& observedAtUtc,
                                       const QString& confirmedAtUtc,
                                       const QString& cycleId, quint64 cycleIndex)
{
    MonitoringEvent record;
    record.eventId = createMonitoringId(QStringLiteral("MON-EVENT"));
    record.profileId = profile_.profileId;
    record.sessionId = sessionId_;
    record.kind = kind;
    record.recordedAtUtc = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    record.occurredAtUtc = kind == QStringLiteral("TELEMETRY_VALUE_CHANGED")
        && !observedAtUtc.isEmpty() ? observedAtUtc : record.recordedAtUtc;
    record.observedAtUtc = observedAtUtc;
    record.confirmedAtUtc = confirmedAtUtc;
    record.cycleId = cycleId.isEmpty() && clock ? clock->cycleId : cycleId;
    record.cycleIndex = cycleIndex == 0 && clock ? clock->cycleIndex : cycleIndex;
    record.evidence = evidence;
    record.relatedEventId = relatedEventId;
    if (kind.startsWith("ALARM_")) record.eventClass = "ALARM";
    else if (kind.startsWith("PROMPT_")) record.eventClass = "PROMPT";
    else if (kind == "COUNTER_INCREASED" && rule)
        record.eventClass = rule->alarmAction == "PROMPT" ? "PROMPT"
            : (rule->alarmAction == "ALARM" || rule->alarmAction == "ABORT_TEST") ? "ALARM" : "EVENT";
    record.active = kind == QStringLiteral("ALARM_STARTED")
        || kind == QStringLiteral("PROMPT_STARTED")
        || kind == QStringLiteral("VIOLATION_STARTED")
        || kind == QStringLiteral("EVENT_STARTED")
        || kind == QStringLiteral("TELEMETRY_UPDATE_REMINDER_STARTED");
    if (record.active) record.startedAtUtc = observedAtUtc.isEmpty()
        ? record.occurredAtUtc : observedAtUtc;
    if (kind == QStringLiteral("ALARM_RECOVERED")
        || kind == QStringLiteral("PROMPT_RECOVERED")
        || kind == QStringLiteral("VIOLATION_ENDED")
        || kind == QStringLiteral("EVENT_ENDED")
        || kind == QStringLiteral("TELEMETRY_UPDATE_REMINDER_RECOVERED")
        || kind == QStringLiteral("TELEMETRY_UPDATE_REMINDER_ENDED"))
        record.recoveredAtUtc = observedAtUtc.isEmpty()
            ? record.occurredAtUtc : observedAtUtc;
    if (rule) {
        record.monitorId = rule->ruleId;
        record.ruleName = rule->name;
        record.severity = rule->severity;
        record.alarmAction = rule->alarmAction;
    }
    if (clock) record.groupId = clock->groupId;
    if (kind == QStringLiteral("ALARM_ACKNOWLEDGED")) record.acknowledged = true;
    QJsonObject event = record.toJsonObject();
    event.insert(QStringLiteral("profile_name"), profile_.name);
    if (embeddedTestSession_ && rule && !rule->report.isEmpty()
        && (kind == "JUDGEMENT_CYCLE_ENDED" || kind == "EVENT_ENDED"))
        event.insert("report", rule->report);
    if (!eventContext_.isEmpty())
        event.insert(QStringLiteral("vtp_context"), eventContext_);
    if (eventContextProvider_) {
        const QJsonObject recordingContext = eventContextProvider_();
        if (!recordingContext.isEmpty())
            event.insert(QStringLiteral("recording_context"), recordingContext);
    }
    if (kind == QStringLiteral("ALARM_RECOVERED")
        || kind == QStringLiteral("PROMPT_RECOVERED")
        || kind == QStringLiteral("VIOLATION_ENDED")
        || kind == QStringLiteral("EVENT_ENDED")
        || kind == QStringLiteral("TELEMETRY_UPDATE_REMINDER_RECOVERED")
        || kind == QStringLiteral("TELEMETRY_UPDATE_REMINDER_ENDED")) {
        for (int i = 0; i < events_.size(); ++i) {
            QJsonObject alarm = events_.at(i).toObject();
            if (alarm.value(QStringLiteral("event_id")).toString() != relatedEventId) continue;
            alarm.insert(QStringLiteral("recovered_at_utc"), record.recoveredAtUtc);
            alarm.insert(QStringLiteral("active"), false);
            events_[i] = alarm;
            break;
        }
    }
    events_.append(event);
    QString persistenceMessage;
    if (profileStore_ && !profileStore_->appendEvent(profile_.profileId, event, &persistenceMessage)) {
        persistenceFailureEventId_ = record.eventId;
        persistenceError_ = persistenceMessage;
        emit persistenceError(persistenceMessage);
    }
    emit eventRecorded(event);
    return record.eventId;
}

void MonitoringRuntime::loadEvents(const QString& profileId)
{
    QString error;
    events_ = profileStore_ ? profileStore_->events(profileId, &error) : QJsonArray{};
    for (const QJsonValue& value : std::as_const(events_)) {
        const QJsonObject event = value.toObject();
        const QString kind = event.value(QStringLiteral("kind")).toString();
        const QString relatedId = event.value(QStringLiteral("related_event_id")).toString();
        if (kind != QStringLiteral("ALARM_ACKNOWLEDGED")
            && kind != QStringLiteral("ALARM_RECOVERED")
            && kind != QStringLiteral("PROMPT_RECOVERED")
            && kind != QStringLiteral("VIOLATION_ENDED")
            && kind != QStringLiteral("EVENT_ENDED")) continue;
        for (int i = 0; i < events_.size(); ++i) {
            QJsonObject alarm = events_.at(i).toObject();
            if (alarm.value(QStringLiteral("event_id")).toString() != relatedId) continue;
            if (kind == QStringLiteral("ALARM_ACKNOWLEDGED"))
                alarm.insert(QStringLiteral("acknowledged"), true);
            else if (kind == QStringLiteral("ALARM_RECOVERED")
        || kind == QStringLiteral("PROMPT_RECOVERED")
                     || kind == QStringLiteral("VIOLATION_ENDED")
                     || kind == QStringLiteral("EVENT_ENDED")) {
                QString recoveredAt = event.value(QStringLiteral("observed_at_utc")).toString();
                if (recoveredAt.isEmpty())
                    recoveredAt = event.value(QStringLiteral("occurred_at_utc")).toString();
                alarm.insert(QStringLiteral("recovered_at_utc"), recoveredAt);
                alarm.insert(QStringLiteral("active"), false);
            }
            events_[i] = alarm;
            break;
        }
    }
}

void MonitoringRuntime::beginCycle(const MonitoringRule& rule, RuleClock* clock,
                                   qint64 nowMs, const QString& observedAtUtc)
{
    if (!clock) return;
    ++clock->cycleIndex;
    clock->cycleId = createMonitoringId(QStringLiteral("MON-CYCLE"));
    clock->cycleStartObservedAtUtc = observedAtUtc;
    clock->cycleEnteredAtUtc = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    clock->cycleEndedAtUtc.clear();
    clock->cycleEndReason.clear();
    clock->cycleResult.clear();
    clock->waitingForRearm = false;
    clock->intervalStarted = true;
    clock->intervalEnded = false;
    clock->requirementSatisfied = false;
    clock->sawDeterminateAssertion = false;
    clock->hadConfirmedAlarm = false;
    clock->intervalStartedAtMs = nowMs;
    clock->intervalDurationMs = rule.intervalEndType == QStringLiteral("DURATION")
        ? rule.intervalDurationMs : -1;
    clock->continuousSinceMs = -1;
    clock->lastRecordedAssertionTruth = QStringLiteral("INDETERMINATE");
    clock->cycleEvidence = evidenceFor(rule, QStringLiteral("ACTIVE"),
        clock->startTruth, QStringLiteral("OPEN"), true, false, {}, {},
        clock->cycleIndex, clock->cycleId);
    clock->cycleEvidence.insert(QStringLiteral("cycle_start_observed_at_utc"), observedAtUtc);
    clock->cycleEvidence.insert(QStringLiteral("cycle_entered_at_utc"), clock->cycleEnteredAtUtc);
    if (isRecordChangesRule(rule)) {
        if (isChangeEventRule(rule)) {
            clock->cycleEvidence.insert(QStringLiteral("content_type"), QStringLiteral("CHANGE_EVENT"));
        } else {
            clock->cycleEvidence.insert(QStringLiteral("record_mode"), QStringLiteral("RECORD_CHANGES"));
        }
        clock->cycleEvidence.insert(QStringLiteral("observation_state"), QStringLiteral("ACTIVE"));
    }
    clock->cycleStartEventId = recordEvent(isRecordChangesRule(rule)
        ? QStringLiteral("EVENT_STARTED") : QStringLiteral("JUDGEMENT_CYCLE_STARTED"),
        &rule, clock, clock->cycleEvidence, {}, observedAtUtc, {},
        clock->cycleId, clock->cycleIndex);
}

void MonitoringRuntime::finishCycle(const MonitoringRule& rule, RuleClock* clock,
                                    const QString& result, const QString& reason,
                                    const QJsonObject& evidence,
                                    const QString& observedAtUtc,
                                    const QString& confirmedAtUtc)
{
    if (!clock || clock->intervalEnded) return;
    clock->intervalEnded = true;
    clock->cycleEndedAtUtc = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    clock->cycleEndReason = reason;
    clock->cycleResult = result;
    clock->waitingForRearm = ruleCanRearm(rule);
    clock->rearmSawEndCondition = reason == QStringLiteral("END_CONDITION_REACHED");
    clock->evidence = evidence;
    clock->cycleEvidence = evidence;
    clock->cycleEvidence.insert(QStringLiteral("mode"), monitoringRuleMode(rule));
    clock->cycleEvidence.insert(QStringLiteral("cycle_id"), clock->cycleId);
    clock->cycleEvidence.insert(QStringLiteral("cycle_index"),
                                static_cast<double>(clock->cycleIndex));
    clock->cycleEvidence.insert(QStringLiteral("cycle_start_observed_at_utc"),
                                clock->cycleStartObservedAtUtc);
    clock->cycleEvidence.insert(QStringLiteral("cycle_entered_at_utc"),
                                clock->cycleEnteredAtUtc);
    clock->cycleEvidence.insert(QStringLiteral("cycle_ended_at_utc"),
                                clock->cycleEndedAtUtc);
    clock->cycleEvidence.insert(QStringLiteral("cycle_end_reason"), reason);
    clock->cycleEvidence.insert(QStringLiteral("result"), result);
    if (rule.plotOnly()) clock->evidence = clock->cycleEvidence;
    recordEvent(QStringLiteral("JUDGEMENT_CYCLE_ENDED"), &rule, clock,
        clock->cycleEvidence, clock->cycleStartEventId, observedAtUtc,
        confirmedAtUtc, clock->cycleId, clock->cycleIndex);
}

void MonitoringRuntime::evaluateRule(const MonitoringRule& rule, RuleClock* clock,
                                     qint64 nowMs)
{
    if (!clock || !rule.enabled) {
        if (clock) setRuleState(rule.ruleId, clock, MonitoringRuleState::Inactive);
        return;
    }
    const bool checkOnce = rule.requirement == QStringLiteral("CHECK_ONCE");
    const bool oneShot = rule.requirement == QStringLiteral("REACH");
    const bool legacyChangeEventRule = isChangeEventRule(rule);
    const bool recordChangesRule = isRecordChangesRule(rule);
    const bool conditionalStart = rule.intervalStartType == QStringLiteral("CONDITION");
    const bool embeddedIntervalIsTerminal = embeddedTestSession_
        && (!(rule.legacyReachReenter || rule.plotOnly()) || stepsCompleted_);
    if (embeddedTestSession_ && rule.intervalStartType == QStringLiteral("STEPS_COMPLETED") && !stepsCompleted_) {
        setRuleState(rule.ruleId, clock, MonitoringRuleState::Inactive);
        return;
    }
    const bool startFalseEnd = rule.intervalEndType == QStringLiteral("START_FALSE");
    const qint64 nowUtcMs = QDateTime::currentMSecsSinceEpoch();
    QJsonObject startFreshness;
    bool startFresh = true;
    if (conditionalStart) {
        captureIncrements(rule, clock, rule.intervalStartCriteria, nowUtcMs);
        clock->startTruth = evaluateCriteria(rule, rule.intervalStartCriteria,
            rule.intervalStartLogic, nowUtcMs, clock, false, &startFreshness);
        startFresh = clock->startTruth != QStringLiteral("INDETERMINATE");
    } else {
        clock->startTruth = QStringLiteral("TRUE");
    }

    if (clock->intervalEnded) {
        if (checkOnce) return;
        if (embeddedIntervalIsTerminal) return;
        if (!ruleCanRearm(rule)
            || rule.intervalEndType == QStringLiteral("SESSION_END")) return;
        bool released = false;
        if (conditionalStart) {
            released = startFresh && clock->startTruth == QStringLiteral("FALSE");
        } else if (startFalseEnd) {
            released = startFresh && clock->startTruth == QStringLiteral("FALSE");
        } else if (rule.intervalEndType == QStringLiteral("CONDITION")) {
            QJsonObject freshness;
            captureIncrements(rule, clock, rule.intervalEndCriteria, nowUtcMs);
            const QString endTruth = evaluateCriteria(rule, rule.intervalEndCriteria,
                rule.intervalEndLogic, nowUtcMs, clock, false, &freshness);
            const bool fresh = endTruth != QStringLiteral("INDETERMINATE");
            if (endTruth == QStringLiteral("TRUE")) clock->rearmSawEndCondition = true;
            released = fresh && clock->rearmSawEndCondition
                && endTruth == QStringLiteral("FALSE");
        } else {
            released = rule.intervalEndType == QStringLiteral("DURATION");
        }
        if (!released) return;
        clock->waitingForRearm = false;
        clock->intervalStarted = false;
        clock->intervalEnded = false;
        clock->startConditionLatched = false;
        clock->requirementSatisfied = false;
        clock->continuousSinceMs = -1;
        clock->startConditionReachedAtMs = -1;
        clock->startConditionObservedAtUtcMs = 0;
        clock->triggerSequences.clear();
        clock->entrySinceMs = -1;
        clock->entrySequences.clear();
        clock->startBoundarySinceMs = -1;
        clock->endBoundarySinceMs = -1;
        clock->counterBaselines.clear(); clock->increments.clear();
        clock->enumBaselines.clear();
        clock->changeEventLastRecordedAtNs.clear();
        clock->indeterminateReason.clear();
        setRuleState(rule.ruleId, clock, MonitoringRuleState::Inactive);
        // Immediate plots restart on the falling edge of their end condition.
        if (!rule.plotOnly() || conditionalStart) return;
    }

    if (!clock->startConditionLatched) {
        if (conditionalStart && rule.intervalEntryWindowMs > 0) {
            const bool satisfied = startFresh && clock->startTruth == "TRUE";
            if (!satisfied) {
                clock->entrySinceMs = -1;
                clock->entrySequences.clear();
            } else {
                QHash<QString, quint64> sequences;
                QString context;
                for (const auto& criterion : rule.intervalStartCriteria) for (const auto& id : criterion.telemetryIds()) {
                    const int index = telemetry_->indexForReference(id);
                    if (index >= 0) {
                        const auto& sample = telemetry_->runtimeValue(index);
                        sequences.insert(id, sample.updateSequence);
                        context += id + sample.observation.sourceId + sample.observation.streamEpoch
                            + sample.observation.clockDomain + QString::number(sample.observation.timeSegment);
                        if (sample.updateSequence < clock->entrySequences.value(id)) clock->entrySinceMs = -1;
                    }
                }
                if (context != clock->entryContext) clock->entrySinceMs = -1;
                if (clock->entrySinceMs < 0) {
                    clock->entrySinceMs = nowMs;
                    clock->entrySequences = sequences;
                    clock->entryContext = context;
                }
                const qint64 elapsed = nowMs - clock->entrySinceMs;
                // Completion requires a new valid observation after the candidate began.
                // Timer ticks can expire samples but cannot manufacture observations.
                if (elapsed < rule.intervalEntryWindowMs || sequences == clock->entrySequences) {
                    clock->evidence = evidenceFor(rule, "WAITING", clock->startTruth, "NOT_APPLICABLE", false, false,
                        {{"entry_window_elapsed_ms", elapsed}, {"entry_window_required_ms", rule.intervalEntryWindowMs},
                         {"entry_window_remaining_ms", qMax<qint64>(0, rule.intervalEntryWindowMs - elapsed)}});
                    setRuleState(rule.ruleId, clock, MonitoringRuleState::AwaitingSatisfaction);
                    return;
                }
                clock->entrySinceMs = -1;
                clock->entrySequences.clear();
            }
        }
        if (conditionalStart && rule.legacyStartTiming.configured) {
            const auto& timing = rule.legacyStartTiming;
            if (nowMs < timing.delayMs) return;
            const bool satisfied = startFresh && clock->startTruth == "TRUE";
            if (!satisfied) clock->startBoundarySinceMs = -1;
            else if (clock->startBoundarySinceMs < 0) clock->startBoundarySinceMs = nowMs;
            const bool held = satisfied && nowMs - clock->startBoundarySinceMs >= timing.holdMs;
            if (!held && timing.deadlineMs >= 0 && nowMs >= timing.deadlineMs) {
                clock->indeterminateReason = "INTERVAL_START_DEADLINE";
                setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate); return;
            }
            if (!held) return;
        }
        if (conditionalStart && !startFresh) {
            clock->indeterminateReason = criteriaReason(startFreshness);
            clock->evidence = evidenceFor(rule, QStringLiteral("WAITING"),
                clock->startTruth, QStringLiteral("NOT_APPLICABLE"), false, false,
                {{QStringLiteral("start_samples"), startFreshness.value(QStringLiteral("samples"))}},
                clock->indeterminateReason, clock->cycleIndex, clock->cycleId);
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate);
            return;
        }
        if (conditionalStart && clock->startTruth != QStringLiteral("TRUE")) {
            clock->indeterminateReason.clear();
            clock->evidence = evidenceFor(rule, QStringLiteral("WAITING"),
                clock->startTruth, QStringLiteral("NOT_APPLICABLE"), false, false,
                {{QStringLiteral("start_samples"), startFreshness.value(QStringLiteral("samples"))}},
                {}, clock->cycleIndex, clock->cycleId);
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Inactive);
            return;
        }
        clock->startConditionLatched = true;
        clock->startConditionReachedAtMs = nowMs;
        clock->startConditionObservedAtUtcMs = latestCriteriaTimestampNs(
            conditionalStart ? rule.intervalStartCriteria : QVector<MonitoringCriterion>{}) / 1000000LL;
        if (conditionalStart) {
            const auto captureSequence = [this, clock](const QVector<MonitoringCriterion>& criteria) {
                for (const MonitoringCriterion& criterion : criteria) for (const QString& id : criterion.telemetryIds()) {
                    if (clock->triggerSequences.contains(id)) continue;
                    const int index = telemetry_->indexForReference(id);
                    if (index >= 0)
                        clock->triggerSequences.insert(id,
                            telemetry_->runtimeValue(index).updateSequence);
                }
            };
            if (!rule.plotOnly()) captureSequence(rule.assertionCriteria);
            if (rule.intervalEndType == QStringLiteral("CONDITION"))
                captureSequence(rule.intervalEndCriteria);
        }
    }

    if (!clock->intervalStarted) {
        const qint64 delayElapsed = qMax<qint64>(0, nowMs - clock->startConditionReachedAtMs);
        if (delayElapsed < rule.timing.startDelayMs) {
            const qint64 remaining = rule.timing.startDelayMs - delayElapsed;
            clock->assertionTruth = QStringLiteral("WAITING");
            clock->indeterminateReason.clear();
            clock->evidence = evidenceFor(rule, clock->assertionTruth,
                clock->startTruth, QStringLiteral("NOT_APPLICABLE"), false, false,
                {{QStringLiteral("start_delay_elapsed_ms"), delayElapsed},
                 {QStringLiteral("start_delay_required_ms"), rule.timing.startDelayMs},
                 {QStringLiteral("start_delay_remaining_ms"), remaining}},
                {}, clock->cycleIndex, clock->cycleId);
            setRuleState(rule.ruleId, clock, MonitoringRuleState::AwaitingSatisfaction);
            return;
        }
        beginCycle(rule, clock,
            clock->startConditionReachedAtMs + rule.timing.startDelayMs,
            isoUtc(clock->startConditionObservedAtUtcMs));
    }

    if (!rule.plotOnly()) captureIncrements(rule, clock, rule.assertionCriteria, nowUtcMs);
    if (rule.intervalEndType == "CONDITION")
        captureIncrements(rule, clock, rule.intervalEndCriteria, nowUtcMs);
    const qint64 intervalElapsedMs = qMax<qint64>(0, nowMs - clock->intervalStartedAtMs);
    const bool requirePostStart = conditionalStart;
    QJsonObject assertionFreshness;
    QString truth = rule.plotOnly() ? QStringLiteral("NOT_APPLICABLE")
        : recordChangesRule ? QStringLiteral("OBSERVING")
        : evaluateCriteria(rule, rule.assertionCriteria, rule.assertionLogic,
            nowUtcMs, clock, requirePostStart, &assertionFreshness);

    QJsonObject endFreshness;
    bool endFresh = true;
    if (startFalseEnd) {
        endFreshness = startFreshness;
        endFresh = startFresh;
        clock->endTruth = endFresh
            ? clock->startTruth : QStringLiteral("INDETERMINATE");
    } else if (rule.intervalEndType == QStringLiteral("CONDITION")) {
        clock->endTruth = evaluateCriteria(rule, rule.intervalEndCriteria, rule.intervalEndLogic,
            nowUtcMs, clock, requirePostStart, &endFreshness);
        endFresh = clock->endTruth != QStringLiteral("INDETERMINATE");
    } else {
        clock->endTruth = QStringLiteral("OPEN");
    }

    QJsonObject timing{
        {QStringLiteral("interval_elapsed_ms"), static_cast<double>(intervalElapsedMs)},
        {QStringLiteral("assertion_samples"), assertionFreshness.value(QStringLiteral("samples"))},
        {QStringLiteral("end_samples"), endFreshness.value(QStringLiteral("samples"))}};
    if (rule.intervalEndType == QStringLiteral("DURATION")) {
        timing.insert(QStringLiteral("duration_ms"),
                      static_cast<double>(rule.intervalDurationMs));
        timing.insert(QStringLiteral("interval_remaining_ms"),
            static_cast<double>(qMax<qint64>(0, rule.intervalDurationMs - intervalElapsedMs)));
    }

    if (checkOnce) {
        QJsonObject complete;
        QString expectedContext;
        bool consistentContext = true;
        for (const auto& criterion : rule.assertionCriteria) for (const auto& id : criterion.telemetryIds()) {
            const int index = telemetry_->indexForReference(id);
            if (index < 0) continue;
            const auto& observation = telemetry_->runtimeValue(index).observation;
            const QString context = observation.sourceId + QChar(31) + observation.streamEpoch + QChar(31)
                + observation.clockDomain + QChar(31) + QString::number(observation.timeSegment);
            if (expectedContext.isEmpty()) expectedContext = context;
            else if (expectedContext != context) consistentContext = false;
        }
        if (!criteriaAreFresh(rule, rule.assertionCriteria, nowUtcMs, clock, requirePostStart, &complete)) {
            truth = QStringLiteral("INDETERMINATE"); assertionFreshness = complete;
        } else if (!consistentContext) {
            truth = QStringLiteral("INDETERMINATE"); assertionFreshness.insert("reason", "OBSERVATION_CONTEXT_MISMATCH");
        }
    }
    clock->assertionTruth = truth;
    clock->abnormalTruth = abnormalState(rule, truth);
    if (truth == "INDETERMINATE") clock->indeterminateReason = criteriaReason(assertionFreshness);
    else if (!endFresh) clock->indeterminateReason = criteriaReason(endFreshness);
    else clock->indeterminateReason.clear();
    bool externalSessionEnd = embeddedTestSession_
        && completionMode_ == QStringLiteral("SESSION_END")
        && stepsCompleted_
        && rule.intervalEndType == QStringLiteral("SESSION_END");
    if (externalSessionEnd) for (const auto& group : profile_.groups) for (const auto& other : group.rules) {
        if (!other.enabled || other.plotOnly() || other.intervalEndType == QStringLiteral("SESSION_END")) continue;
        if (!ruleClocks_.value(other.ruleId).intervalEnded) externalSessionEnd = false;
    }
    const bool durationExpired = (rule.intervalEndType == QStringLiteral("DURATION")
        && intervalElapsedMs >= rule.intervalDurationMs) || externalSessionEnd;
    bool conditionEndReached = startFalseEnd
        ? clock->endTruth == QStringLiteral("FALSE")
        : rule.intervalEndType == QStringLiteral("CONDITION")
            && clock->endTruth == QStringLiteral("TRUE");

    if (rule.intervalEndType == "CONDITION" && rule.legacyEndTiming.configured) {
        const auto& boundary = rule.legacyEndTiming;
        if (intervalElapsedMs < boundary.delayMs || !conditionEndReached) clock->endBoundarySinceMs = -1;
        else if (clock->endBoundarySinceMs < 0) clock->endBoundarySinceMs = nowMs;
        conditionEndReached = clock->endBoundarySinceMs >= 0 && nowMs - clock->endBoundarySinceMs >= boundary.holdMs;
        if (!conditionEndReached && boundary.deadlineMs >= 0 && intervalElapsedMs >= boundary.deadlineMs) {
            clock->indeterminateReason = "INTERVAL_END_DEADLINE";
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate); return;
        }
    }
    const QString assertionObservedAt = rule.plotOnly() ? QString{} : utcFromNanoseconds(
        latestCriteriaTimestampNs(rule.assertionCriteria));
    const QString intervalEndObservedAt = utcFromNanoseconds(latestCriteriaTimestampNs(
        startFalseEnd ? rule.intervalStartCriteria : rule.intervalEndCriteria));
    const auto cycleEvidence = [this, &rule, clock, &timing](const QString& value,
                                                            bool ended = false) {
        return evidenceFor(rule, value, clock->startTruth, clock->endTruth,
            true, ended, timing, clock->indeterminateReason,
            clock->cycleIndex, clock->cycleId);
    };
    const auto recordConfirmationTransition = [this, &rule, clock, &cycleEvidence](
        const QString& phase, const QString& truth, qint64 sinceMs,
        qint64 observedAtMs, qint64 requiredMs) {
        QJsonObject evidence = cycleEvidence(truth);
        evidence.insert(QStringLiteral("confirmation_phase"), phase);
        evidence.insert(QStringLiteral("confirmation_elapsed_ms"),
                        sinceMs < 0 ? 0.0 : static_cast<double>(activeClockMs() - sinceMs));
        evidence.insert(QStringLiteral("confirmation_required_ms"),
                        static_cast<double>(requiredMs));
        const QString confirmed = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
        recordEvent(QStringLiteral("CONFIRMATION_TRANSITION"), &rule, clock, evidence,
                    {}, isoUtc(observedAtMs), confirmed, clock->cycleId, clock->cycleIndex);
    };
    const auto releaseIfConditionFalse = [this, &rule, clock, conditionalStart, embeddedIntervalIsTerminal]() {
        if (!embeddedIntervalIsTerminal && ruleCanRearm(rule) && conditionalStart
            && clock->startTruth == QStringLiteral("FALSE")) {
            clock->waitingForRearm = false;
            clock->intervalStarted = false;
            clock->intervalEnded = false;
            clock->startConditionLatched = false;
            clock->triggerSequences.clear();
            clock->entrySinceMs = -1;
            clock->entrySequences.clear();
            clock->counterBaselines.clear(); clock->increments.clear();
            clock->enumBaselines.clear();
            clock->changeEventLastRecordedAtNs.clear();
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Inactive);
        }
    };

    if (rule.plotOnly()) {
        if (conditionEndReached || durationExpired) {
            const auto reason = conditionEndReached ? QStringLiteral("END_CONDITION_REACHED")
                : externalSessionEnd ? QStringLiteral("SESSION_END") : QStringLiteral("DURATION_EXPIRED");
            finishCycle(rule, clock, QStringLiteral("ENDED"), reason, cycleEvidence(truth, true),
                conditionEndReached ? intervalEndObservedAt : QString{});
            setRuleState(rule.ruleId, clock, MonitoringRuleState::IntervalEnded);
            releaseIfConditionFalse();
        } else {
            clock->evidence = cycleEvidence(truth);
            setRuleState(rule.ruleId, clock, MonitoringRuleState::EventActive);
        }
        return;
    }

    if (recordChangesRule) {
        if (conditionEndReached || durationExpired) {
            QJsonObject ended = cycleEvidence(QStringLiteral("OBSERVATION_ENDED"), true);
            if (legacyChangeEventRule)
                ended.insert(QStringLiteral("content_type"), QStringLiteral("CHANGE_EVENT"));
            else
                ended.insert(QStringLiteral("record_mode"), QStringLiteral("RECORD_CHANGES"));
            ended.insert(QStringLiteral("observation_state"), QStringLiteral("ENDED"));
            ended.insert(QStringLiteral("cycle_end_reason"), conditionEndReached
                ? QStringLiteral("END_CONDITION_REACHED") : QStringLiteral("DURATION_EXPIRED"));
            recordEvent(QStringLiteral("EVENT_ENDED"), &rule, clock, ended,
                clock->cycleStartEventId,
                conditionEndReached ? intervalEndObservedAt : QString{});
            clock->evidence = ended;
            clock->assertionTruth = QStringLiteral("OBSERVATION_ENDED");
            clock->indeterminateReason.clear();
            clock->intervalEnded = true;
            setRuleState(rule.ruleId, clock, MonitoringRuleState::IntervalEnded);
            releaseIfConditionFalse();
            return;
        }
        clock->evidence = cycleEvidence(QStringLiteral("OBSERVING"));
        if (!legacyChangeEventRule)
            clock->evidence.insert(QStringLiteral("record_mode"), QStringLiteral("RECORD_CHANGES"));
        clock->assertionTruth = QStringLiteral("OBSERVING");
        clock->abnormalTruth = QStringLiteral("NOT_APPLICABLE");
        clock->indeterminateReason.clear();
        recordValueChanges(rule, clock, nowUtcMs);
        setRuleState(rule.ruleId, clock, MonitoringRuleState::EventActive);
        return;
    }

    if (truth != "INDETERMINATE") clock->sawDeterminateAssertion = true;
    if (checkOnce) {
        if (!conditionEndReached && !durationExpired && truth != "INDETERMINATE") {
            const bool passed = truth == "TRUE";
            clock->requirementSatisfied = passed;
            clock->evidence = cycleEvidence(passed ? "PASSED" : "FAILED", true);
            finishCycle(rule, clock, passed ? "PASS" : "FAIL", "FIRST_VALID_JUDGEMENT",
                clock->evidence, assertionObservedAt,
                QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
            if (!passed) recordFailure(rule, clock, clock->evidence);
            setRuleState(rule.ruleId, clock, passed ? MonitoringRuleState::Passed : MonitoringRuleState::Failed);
            return;
        }
        if (conditionEndReached || durationExpired) {
            clock->evidence = cycleEvidence("INDETERMINATE", true);
            finishCycle(rule, clock, "INDETERMINATE", "NO_VALID_JUDGEMENT", clock->evidence);
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate);
            return;
        }
        clock->evidence = cycleEvidence("INDETERMINATE");
        setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate);
        return;
    }

    if (oneShot) {
        bool reached = false;
        if (truth == QStringLiteral("TRUE")) {
            if (clock->continuousSinceMs < 0) clock->continuousSinceMs = nowMs;
            const qint64 continuousElapsedMs = nowMs - clock->continuousSinceMs;
            const qint64 continuousRemainingMs = qMax<qint64>(0,
                rule.timing.continuousSatisfactionMs - continuousElapsedMs);
            timing.insert(QStringLiteral("continuous_satisfaction_elapsed_ms"),
                          static_cast<double>(continuousElapsedMs));
            timing.insert(QStringLiteral("continuous_elapsed_ms"),
                          static_cast<double>(continuousElapsedMs));
            timing.insert(QStringLiteral("continuous_required_ms"),
                          static_cast<double>(rule.timing.continuousSatisfactionMs));
            timing.insert(QStringLiteral("continuous_remaining_ms"),
                          static_cast<double>(continuousRemainingMs));
            timing.insert(QStringLiteral("continuous_satisfaction_remaining_ms"),
                          static_cast<double>(continuousRemainingMs));
            reached = continuousRemainingMs == 0;
        } else {
            clock->continuousSinceMs = -1;
        }

        if (reached && !durationExpired) {
            clock->requirementSatisfied = true;
            clock->continuousSinceMs = -1;
            clock->assertionTruth = QStringLiteral("TRUE");
            clock->indeterminateReason.clear();
            clock->evidence = cycleEvidence(QStringLiteral("PASSED"), true);
            finishCycle(rule, clock, QStringLiteral("PASS"),
                QStringLiteral("REQUIREMENT_SATISFIED"), clock->evidence,
                assertionObservedAt, QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Passed);
            releaseIfConditionFalse();
            return;
        }

        if (conditionEndReached || durationExpired) {
            clock->continuousSinceMs = -1;
            const QString reason = conditionEndReached
                ? QStringLiteral("END_CONDITION_REACHED")
                : QStringLiteral("DURATION_EXPIRED");
            timing.insert(QStringLiteral("completion"), reason);
            const bool failed = clock->sawDeterminateAssertion;
            clock->evidence = cycleEvidence(failed ? QStringLiteral("FAILED") : QStringLiteral("INDETERMINATE"), true);
            finishCycle(rule, clock, failed ? QStringLiteral("FAIL") : QStringLiteral("INDETERMINATE"),
                failed ? reason : QStringLiteral("NO_VALID_JUDGEMENT"), clock->evidence,
                conditionEndReached ? intervalEndObservedAt : QString{},
                QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
            if (failed) recordFailure(rule, clock, clock->evidence);
            setRuleState(rule.ruleId, clock, failed ? MonitoringRuleState::Failed : MonitoringRuleState::Indeterminate);
            releaseIfConditionFalse();
            return;
        }

        if (truth == QStringLiteral("INDETERMINATE")) {
            clock->evidence = cycleEvidence(truth);
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate);
            return;
        }

        clock->assertionTruth = QStringLiteral("WAITING");
        setRuleState(rule.ruleId, clock, MonitoringRuleState::AwaitingSatisfaction);
        clock->evidence = cycleEvidence(clock->assertionTruth);
        return;
    }

    if (conditionEndReached || durationExpired) {
        const QString reason = conditionEndReached
            ? QStringLiteral("END_CONDITION_REACHED")
            : QStringLiteral("DURATION_EXPIRED");
        QJsonObject endEvidence = cycleEvidence(QStringLiteral("INTERVAL_ENDED"), true);
        endEvidence.insert(QStringLiteral("cycle_end_reason"), reason);
        if (clock->abnormalSinceMs >= 0)
            recordConfirmationTransition(QStringLiteral("ABNORMAL_INTERRUPTED"), truth,
                clock->abnormalSinceMs, clock->abnormalObservedAtUtcMs,
                rule.timing.abnormalConfirmMs);
        if (clock->recoverySinceMs >= 0)
            recordConfirmationTransition(QStringLiteral("RECOVERY_INTERRUPTED"), truth,
                clock->recoverySinceMs, clock->recoveryObservedAtUtcMs,
                rule.timing.recoveryConfirmMs);
        clock->abnormalSinceMs = -1;
        clock->recoverySinceMs = -1;
        clock->evidence = endEvidence;
        const auto result = embeddedTestSession_ ? clock->holdResult()
            : clock->alarmOpen ? QStringLiteral("ABNORMAL_ACTIVE") : QStringLiteral("ENDED");
        finishCycle(rule, clock, result,
            reason, endEvidence,
            conditionEndReached ? intervalEndObservedAt : QString{},
            QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
        if (clock->alarmOpen) {
            setRuleState(rule.ruleId, clock, clock->notifyActive
                ? MonitoringRuleState::Alarm : rule.alarmAction == "PROMPT"
                    ? MonitoringRuleState::Prompt : MonitoringRuleState::ViolationLogged);
        } else {
            setRuleState(rule.ruleId, clock, MonitoringRuleState::IntervalEnded);
        }
        releaseIfConditionFalse();
        return;
    }

    clock->evidence = cycleEvidence(truth);
    recordValueChanges(rule, clock, nowUtcMs);
    if (rule.assertionCriteria.size() == 1 && rule.assertionCriteria.first().op == "counter_delta") {
        const auto details = clock->counterDetails.value(rule.assertionCriteria.first().criterionId);
        clock->assertionTruth = details.value("truth").toString("INDETERMINATE");
        clock->abnormalTruth = abnormalState(rule, clock->assertionTruth);
        clock->evidence.insert("truth", clock->assertionTruth);
        QJsonArray rows = clock->evidence.value("criteria").toArray();
        if (!rows.isEmpty()) {
            auto row = rows[0].toObject(); row.insert("counter_details", details);
            row.insert("actual_value", details.value("delta"));
            row.insert("actual_display", details.contains("delta") ? QString::number(details.value("delta").toDouble(), 'g', 15) : QStringLiteral("—"));
            row.insert("child_truth", clock->assertionTruth); rows[0] = row;
            clock->evidence.insert("criteria", rows);
        }
        setRuleState(rule.ruleId, clock, clock->assertionTruth == "INDETERMINATE"
            ? MonitoringRuleState::Indeterminate : MonitoringRuleState::Normal);
        return;
    }
    if (truth == QStringLiteral("INDETERMINATE")) {
        if (clock->abnormalSinceMs >= 0)
            recordConfirmationTransition(QStringLiteral("ABNORMAL_INTERRUPTED"), truth,
                clock->abnormalSinceMs, clock->abnormalObservedAtUtcMs,
                rule.timing.abnormalConfirmMs);
        if (clock->recoverySinceMs >= 0)
            recordConfirmationTransition(QStringLiteral("RECOVERY_INTERRUPTED"), truth,
                clock->recoverySinceMs, clock->recoveryObservedAtUtcMs,
                rule.timing.recoveryConfirmMs);
        clock->abnormalSinceMs = -1;
        clock->recoverySinceMs = -1;
        clock->abnormalObservedAtUtcMs = 0;
        clock->recoveryObservedAtUtcMs = 0;
        setRuleState(rule.ruleId, clock, MonitoringRuleState::Indeterminate);
        return;
    }

    if (clock->abnormalTruth == QStringLiteral("TRUE")) {
        if (clock->recoverySinceMs >= 0)
            recordConfirmationTransition(QStringLiteral("RECOVERY_CANCELLED"), truth,
                clock->recoverySinceMs, clock->recoveryObservedAtUtcMs,
                rule.timing.recoveryConfirmMs);
        clock->recoverySinceMs = -1;
        if (clock->alarmOpen) {
            clock->abnormalSinceMs = -1;
            setRuleState(rule.ruleId, clock, clock->notifyActive
                ? MonitoringRuleState::Alarm : rule.alarmAction == "PROMPT"
                    ? MonitoringRuleState::Prompt : MonitoringRuleState::ViolationLogged);
        } else {
            bool confirmationStarted = false;
            if (clock->abnormalSinceMs < 0) {
                clock->abnormalSinceMs = nowMs;
                confirmationStarted = true;
                clock->abnormalObservedAtUtcMs = assertionObservedAt.isEmpty()
                    ? nowUtcMs : QDateTime::fromString(assertionObservedAt,
                        Qt::ISODateWithMs).toMSecsSinceEpoch();
                clock->abnormalObservedEvidence = cycleEvidence(truth);
            }
            const qint64 abnormalForMs = nowMs - clock->abnormalSinceMs;
            timing.insert(QStringLiteral("abnormal_confirm_elapsed_ms"), static_cast<double>(abnormalForMs));
            timing.insert(QStringLiteral("abnormal_confirm_required_ms"), static_cast<double>(rule.timing.abnormalConfirmMs));
            timing.insert(QStringLiteral("abnormal_confirm_remaining_ms"), static_cast<double>(
                qMax<qint64>(0, rule.timing.abnormalConfirmMs - abnormalForMs)));
            if (abnormalForMs >= rule.timing.abnormalConfirmMs) {
                clock->alarmOpen = true;
                clock->acknowledged = false;
                clock->notifyActive = rule.alarmAction == QStringLiteral("ALARM") || rule.alarmAction == QStringLiteral("ABORT_TEST");
                if (clock->notifyActive) clock->hadConfirmedAlarm = true;
                QJsonObject eventEvidence = clock->abnormalObservedEvidence;
                const QString confirmed = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
                eventEvidence.insert(QStringLiteral("confirmed_at_utc"), confirmed);
                eventEvidence.insert(QStringLiteral("abnormal_confirm_elapsed_ms"), static_cast<double>(abnormalForMs));
                clock->alarmEventId = recordEvent(clock->notifyActive
                    ? QStringLiteral("ALARM_STARTED") : rule.alarmAction == "PROMPT"
                        ? QStringLiteral("PROMPT_STARTED") : QStringLiteral("VIOLATION_STARTED"),
                    &rule, clock, eventEvidence, {}, isoUtc(clock->abnormalObservedAtUtcMs),
                    confirmed, clock->cycleId, clock->cycleIndex);
                clock->abnormalSinceMs = -1;
                setRuleState(rule.ruleId, clock, clock->notifyActive
                    ? MonitoringRuleState::Alarm : rule.alarmAction == "PROMPT"
                    ? MonitoringRuleState::Prompt : MonitoringRuleState::ViolationLogged);
                clock->evidence = eventEvidence;
            } else {
                if (confirmationStarted)
                    recordConfirmationTransition(QStringLiteral("ABNORMAL_STARTED"), truth,
                        clock->abnormalSinceMs, clock->abnormalObservedAtUtcMs,
                        rule.timing.abnormalConfirmMs);
                clock->evidence.insert(QStringLiteral("abnormal_confirm_elapsed_ms"),
                                       static_cast<double>(abnormalForMs));
                setRuleState(rule.ruleId, clock, MonitoringRuleState::ViolationPending);
            }
        }
    } else {
        if (clock->abnormalSinceMs >= 0)
            recordConfirmationTransition(QStringLiteral("ABNORMAL_CANCELLED"), truth,
                clock->abnormalSinceMs, clock->abnormalObservedAtUtcMs,
                rule.timing.abnormalConfirmMs);
        clock->abnormalSinceMs = -1;
        clock->abnormalObservedAtUtcMs = 0;
        if (!clock->alarmOpen) {
            clock->recoverySinceMs = -1;
            setRuleState(rule.ruleId, clock, MonitoringRuleState::Normal);
        } else {
            bool confirmationStarted = false;
            if (clock->recoverySinceMs < 0) {
                clock->recoverySinceMs = nowMs;
                confirmationStarted = true;
                clock->recoveryObservedAtUtcMs = assertionObservedAt.isEmpty()
                    ? nowUtcMs : QDateTime::fromString(assertionObservedAt,
                        Qt::ISODateWithMs).toMSecsSinceEpoch();
                clock->recoveryObservedEvidence = cycleEvidence(truth);
            }
            const qint64 recoveryForMs = nowMs - clock->recoverySinceMs;
            timing.insert(QStringLiteral("recovery_confirm_elapsed_ms"), static_cast<double>(recoveryForMs));
            timing.insert(QStringLiteral("recovery_confirm_required_ms"), static_cast<double>(rule.timing.recoveryConfirmMs));
            timing.insert(QStringLiteral("recovery_confirm_remaining_ms"), static_cast<double>(
                qMax<qint64>(0, rule.timing.recoveryConfirmMs - recoveryForMs)));
            if (recoveryForMs >= rule.timing.recoveryConfirmMs) {
                QJsonObject eventEvidence = clock->recoveryObservedEvidence;
                const QString confirmed = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
                eventEvidence.insert(QStringLiteral("confirmed_at_utc"), confirmed);
                eventEvidence.insert(QStringLiteral("recovery_confirm_elapsed_ms"), static_cast<double>(recoveryForMs));
                recordEvent(clock->notifyActive ? QStringLiteral("ALARM_RECOVERED")
                                                : rule.alarmAction == "PROMPT" ? QStringLiteral("PROMPT_RECOVERED")
                                                : QStringLiteral("VIOLATION_ENDED"),
                            &rule, clock, eventEvidence, clock->alarmEventId,
                            isoUtc(clock->recoveryObservedAtUtcMs), confirmed,
                            clock->cycleId, clock->cycleIndex);
                clock->alarmOpen = false;
                clock->notifyActive = false;
                clock->acknowledged = false;
                clock->alarmEventId.clear();
                clock->recoverySinceMs = -1;
                clock->recoveryObservedAtUtcMs = 0;
                setRuleState(rule.ruleId, clock, MonitoringRuleState::Normal);
                clock->evidence = eventEvidence;
            } else {
                if (confirmationStarted)
                    recordConfirmationTransition(QStringLiteral("RECOVERY_STARTED"), truth,
                        clock->recoverySinceMs, clock->recoveryObservedAtUtcMs,
                        rule.timing.recoveryConfirmMs);
                clock->evidence.insert(QStringLiteral("recovery_confirm_elapsed_ms"),
                                       static_cast<double>(recoveryForMs));
                setRuleState(rule.ruleId, clock, MonitoringRuleState::RecoveryPending);
            }
        }
    }

}
void MonitoringRuntime::recordValueChanges(const MonitoringRule& rule, RuleClock* clock, qint64 nowUtcMs)
{
    for (const auto& criterion : rule.assertionCriteria) {
        const bool changeEvent = criterion.contentType == QStringLiteral("CHANGE_EVENT");
        const bool recordChanges = rule.requirement == QStringLiteral("RECORD_CHANGES")
            && !isChangeEventRule(rule);
        const bool observesChanges = changeEvent || recordChanges;
        const bool counter = criterion.op == "counter_delta";
        const int index = telemetry_->indexForReference(criterion.telemetryId);
        if (index < 0 || !criterion.calculation.isEmpty()) continue;
        const auto& definition = telemetry_->definition(index);
        if (!counter && !observesChanges && definition.enumMapping.isEmpty()) continue;
        auto& baselines = counter ? clock->counterBaselines : clock->enumBaselines;
        const auto indeterminate = [&](const QString& reason) {
            if (observesChanges) clock->changeEventLastRecordedAtNs.remove(criterion.criterionId);
            if (counter) clock->counterDetails.insert(criterion.criterionId,
                {{"truth", "INDETERMINATE"}, {"reason", reason}, {"delta_operator", criterion.deltaOperator}, {"target", criterion.value}});
        };
        QJsonObject freshness;
        if (!criteriaAreFresh(rule, {criterion}, nowUtcMs, clock, rule.intervalStartType == "CONDITION", &freshness)) {
            baselines.remove(criterion.criterionId); indeterminate(freshness.value("reason").toString()); continue;
        }
        const auto& sample = telemetry_->runtimeValue(index);
        double value = sample.engineeringValue;
        telemetry_->referenceValue(criterion.telemetryId, &value);
        if (!std::isfinite(value)) { baselines.remove(criterion.criterionId); indeterminate("NON_FINITE"); continue; }
        const QString context = sample.observation.sourceId + QLatin1Char('|') + sample.observation.streamEpoch
            + QLatin1Char('|') + sample.observation.clockDomain + QLatin1Char('|') + QString::number(sample.observation.timeSegment);
        const qint64 sampleTimestampNs = sample.receiveTimestampNs > 0
            ? sample.receiveTimestampNs : sample.sourceTimestampNs;
        const RuleClock::SampleBaseline current{sample.updateSequence, value, sampleTimestampNs, context};
        auto previous = baselines.constFind(criterion.criterionId);
        if (previous == baselines.cend()) { baselines.insert(criterion.criterionId, current); indeterminate("BASELINE_ESTABLISHED"); continue; }
        const auto old = previous.value();
        if (old.sequence == sample.updateSequence) continue;
        baselines.insert(criterion.criterionId, current);
        if (sample.updateSequence < old.sequence
            || ((counter || recordChanges) && sample.updateSequence != old.sequence + 1)
            || context != old.context || current.timestampNs < old.timestampNs) {
            if (observesChanges) clock->changeEventLastRecordedAtNs.remove(criterion.criterionId);
            indeterminate("SAMPLE_DISCONTINUITY"); continue;
        }
        const qint64 gapMs = (current.timestampNs - old.timestampNs) / 1000000LL;
        // The normal monitor freshness limit is also the adjacent-sample limit.
        const qint64 maximumGap = rule.timing.maximumDataAgeMs.value_or(10000);
        if (counter && gapMs > maximumGap) { indeterminate("SAMPLE_GAP"); continue; }
        if (!counter && !observesChanges && rule.timing.maximumDataAgeMs
            && gapMs > *rule.timing.maximumDataAgeMs) continue;
        if (recordChanges && rule.timing.maximumDataAgeMs
            && gapMs > *rule.timing.maximumDataAgeMs) {
            clock->changeEventLastRecordedAtNs.remove(criterion.criterionId);
            continue;
        }
        if (changeEvent && rule.timing.maximumDataAgeMs
            && gapMs > *rule.timing.maximumDataAgeMs) {
            clock->changeEventLastRecordedAtNs.remove(criterion.criterionId);
            continue;
        }
        double delta = value - old.value;
        if (!std::isfinite(delta)) { indeterminate("NON_FINITE"); continue; }
        if (counter && delta < 0) {
            if (criterion.counterWrapBits == 0) { indeterminate("COUNTER_RESET"); continue; }
            const double modulus = std::ldexp(1.0, criterion.counterWrapBits);
            if (old.value < 0 || value < 0 || old.value >= modulus || value >= modulus
                || std::floor(old.value) != old.value || std::floor(value) != value) { indeterminate("INVALID_WRAP"); continue; }
            delta += modulus;
        }
        QJsonObject evidence = clock->evidence;
        evidence.insert("criterion_id", criterion.criterionId);
        evidence.insert("telemetry_id", criterion.telemetryId);
        evidence.insert("telemetry_name", definition.name);
        evidence.insert("previous_value", old.value);
        evidence.insert("current_value", value);
        evidence.insert("actual_value", value);
        evidence.insert("previous_display", definition.enumMapping.value(static_cast<qint64>(old.value), QString::number(old.value, 'g', 15)));
        evidence.insert("actual_display", definition.enumMapping.value(static_cast<qint64>(value), QString::number(value, 'g', 15)));
        evidence.insert("delta", delta);
        evidence.insert("delta_operator", criterion.deltaOperator);
        evidence.insert("target", criterion.value);
        evidence.insert("update_sequence", QString::number(current.sequence));
        evidence.insert("previous_update_sequence", QString::number(old.sequence));
        evidence.insert("previous_observed_at_utc", utcFromNanoseconds(old.timestampNs));
        evidence.insert("observed_at_utc", utcFromNanoseconds(current.timestampNs));
        evidence.insert("previous_timestamp_ns", QString::number(old.timestampNs));
        evidence.insert("current_timestamp_ns", QString::number(current.timestampNs));
        evidence.insert("observation_interval_ms", gapMs);
        evidence.insert("source_id", sample.observation.sourceId);
        evidence.insert("stream_epoch", sample.observation.streamEpoch);
        evidence.insert("clock_domain", sample.observation.clockDomain);
        evidence.insert("time_segment", QString::number(sample.observation.timeSegment));
        evidence.insert("quality", static_cast<int>(sample.quality));
        // Keep the monitor's existing engineering-value input and all its
        // freshness/sequence/delta/interval gates. Only the foundational
        // equality operation is shared with typed historical transitions.
        const bool sameState = VtmHistory::StateTransitionCore::sameValue(
            VtmHistory::Value::real(value), VtmHistory::Value::real(old.value));
        if (observesChanges) {
            if (sameState) continue;
            if (criterion.minimumDelta && std::abs(delta) < *criterion.minimumDelta) continue;
            if (criterion.minimumEventIntervalMs && *criterion.minimumEventIntervalMs > 0) {
                const qint64 lastRecordedNs = clock->changeEventLastRecordedAtNs.value(
                    criterion.criterionId, 0);
                const qint64 minimumIntervalNs = *criterion.minimumEventIntervalMs * 1000000LL;
                if (lastRecordedNs > 0
                    && current.timestampNs - lastRecordedNs < minimumIntervalNs)
                    continue;
            }
            QJsonObject evidence = clock->evidence;
            const auto displayValue = [&definition](double item) {
                const qint64 code = static_cast<qint64>(item);
                if (std::floor(item) == item && definition.enumMapping.contains(code))
                    return definition.enumMapping.value(code);
                return QString::number(item, 'g', 15);
            };
            if (changeEvent)
                evidence.insert(QStringLiteral("content_type"), QStringLiteral("CHANGE_EVENT"));
            else
                evidence.insert(QStringLiteral("record_mode"), QStringLiteral("RECORD_CHANGES"));
            evidence.insert(QStringLiteral("criterion_id"), criterion.criterionId);
            evidence.insert(QStringLiteral("telemetry_id"), criterion.telemetryId);
            evidence.insert(QStringLiteral("telemetry_name"), definition.name);
            evidence.insert(QStringLiteral("previous_value"), old.value);
            evidence.insert(QStringLiteral("current_value"), value);
            evidence.insert(QStringLiteral("actual_value"), value);
            evidence.insert(QStringLiteral("previous_display"), displayValue(old.value));
            evidence.insert(QStringLiteral("actual_display"), displayValue(value));
            evidence.insert(QStringLiteral("delta"), delta);
            evidence.insert(QStringLiteral("update_sequence"), QString::number(current.sequence));
            evidence.insert(QStringLiteral("previous_update_sequence"), QString::number(old.sequence));
            evidence.insert(QStringLiteral("previous_observed_at_utc"), utcFromNanoseconds(old.timestampNs));
            evidence.insert(QStringLiteral("observed_at_utc"), utcFromNanoseconds(current.timestampNs));
            evidence.insert(QStringLiteral("previous_timestamp_ns"), QString::number(old.timestampNs));
            evidence.insert(QStringLiteral("current_timestamp_ns"), QString::number(current.timestampNs));
            evidence.insert(QStringLiteral("observation_interval_ms"), gapMs);
            evidence.insert(QStringLiteral("source_timestamp_ns"), QString::number(sample.sourceTimestampNs));
            evidence.insert(QStringLiteral("receive_timestamp_ns"), QString::number(sample.receiveTimestampNs));
            evidence.insert(QStringLiteral("source_id"), sample.observation.sourceId);
            evidence.insert(QStringLiteral("stream_epoch"), sample.observation.streamEpoch);
            evidence.insert(QStringLiteral("clock_domain"), sample.observation.clockDomain);
            evidence.insert(QStringLiteral("time_segment"), QString::number(sample.observation.timeSegment));
            evidence.insert(QStringLiteral("quality"), static_cast<int>(sample.quality));
            evidence.insert(QStringLiteral("minimum_delta"), criterion.minimumDelta
                ? QJsonValue(*criterion.minimumDelta) : QJsonValue());
            evidence.insert(QStringLiteral("minimum_event_interval_ms"), criterion.minimumEventIntervalMs
                ? QJsonValue(static_cast<double>(*criterion.minimumEventIntervalMs)) : QJsonValue());
            const QString kind = recordChanges ? QStringLiteral("TELEMETRY_VALUE_CHANGED")
                : rule.alarmAction == QStringLiteral("PROMPT")
                ? QStringLiteral("PROMPT_OCCURRED")
                : rule.alarmAction == QStringLiteral("ALARM")
                    || rule.alarmAction == QStringLiteral("ABORT_TEST")
                    ? QStringLiteral("ALARM_OCCURRED")
                    : QStringLiteral("TELEMETRY_STATE_CHANGED");
            recordEvent(kind, &rule, clock, evidence, {}, utcFromNanoseconds(current.timestampNs));
            clock->changeEventLastRecordedAtNs.insert(criterion.criterionId, current.timestampNs);
        } else if (counter) {
            const QString truth = criterion.deltaOperator == QStringLiteral("not_equal")
                ? (delta != criterion.value ? QStringLiteral("TRUE") : QStringLiteral("FALSE"))
                : VerdictEngine::evaluateScalarValue(delta,
                    {{"op", criterion.deltaOperator}, {"value", criterion.value}});
            evidence.insert("truth", truth);
            evidence.insert("abnormal_truth", abnormalState(rule, truth));
            auto details = evidence;
            details.remove("criteria"); details.remove("start_criteria"); details.remove("end_criteria"); details.remove("timing");
            clock->counterDetails.insert(criterion.criterionId, details);
            QJsonArray rows = evidence.value("criteria").toArray();
            if (!rows.isEmpty()) { auto row=rows[0].toObject(); row.insert("counter_details",details); row.insert("actual_value",delta); row.insert("child_truth",truth); rows[0]=row; evidence.insert("criteria",rows); }
            if (abnormalState(rule, truth) != "TRUE") continue;
            const QString kind = rule.alarmAction == "ALARM" || rule.alarmAction == "ABORT_TEST" ? QStringLiteral("ALARM_OCCURRED")
                : rule.alarmAction == "PROMPT" ? QStringLiteral("PROMPT_OCCURRED") : QStringLiteral("VIOLATION_LOGGED");
            recordEvent(kind, &rule, clock, evidence, {}, utcFromNanoseconds(current.timestampNs));
        } else if (!sameState) {
            recordEvent("TELEMETRY_STATE_CHANGED", &rule, clock, evidence, {}, utcFromNanoseconds(current.timestampNs));
        }
    }
}

void MonitoringRuntime::configureRuleDependencies()
{
    reverseRuleDependencies_.clear();
    rulesById_.clear();
    for (const auto& group : profile_.groups) for (const auto& rule : group.rules) {
        if (!rule.enabled) continue;
        rulesById_.insert(rule.ruleId, &rule);
        const auto add = [this, &rule](const QVector<MonitoringCriterion>& criteria) {
            for (const auto& criterion : criteria) for (const QString& id : criterion.telemetryIds()) {
                const int index = telemetry_->indexForReference(id);
                if (index >= 0) reverseRuleDependencies_[index].insert(rule.ruleId);
            }
        };
        if (!rule.plotOnly()) add(rule.assertionCriteria);
        if (rule.intervalStartType == QStringLiteral("CONDITION"))
            add(rule.intervalStartCriteria);
        if (rule.intervalEndType == QStringLiteral("CONDITION"))
            add(rule.intervalEndCriteria);
    }
}

bool MonitoringRuntime::ruleIsTimeDependent(const MonitoringRule& rule) const
{
    if (rule.intervalEntryWindowMs > 0 || rule.legacyStartTiming.configured || rule.legacyEndTiming.configured) return true;
    for (const auto& criteria : {rule.intervalStartCriteria, rule.intervalEndCriteria, rule.assertionCriteria})
        for (const auto& criterion : criteria) if (!criterion.calculation.isEmpty() || criterion.op == "counter_delta") return true;
    if (rule.timing.startDelayMs > 0 || rule.timing.maximumDataAgeMs.has_value()
        || rule.intervalEndType == QStringLiteral("DURATION")) return true;
    if (rule.requirement == QStringLiteral("REACH")
        && rule.timing.continuousSatisfactionMs > 0)
        return true;
    return rule.requirement == QStringLiteral("HOLD")
        && (rule.timing.abnormalConfirmMs > 0 || rule.timing.recoveryConfirmMs > 0);
}

void MonitoringRuntime::evaluateAppliedBatch(const TelemetryBatch& batch)
{
    if (sessionState_ == MonitoringSessionState::Stopped) return;
    QSet<QString> affected;
    for (const auto& update : batch.updates) {
        if (update.telemetryIndex < 0 || update.telemetryIndex >= telemetry_->size()) continue;
        affected.unite(reverseRuleDependencies_.value(update.telemetryIndex));
    }
    if (!affected.isEmpty()) evaluateRuleIds(&affected, false);
}

void MonitoringRuntime::evaluateNow()
{
    evaluateRules(nullptr, true);
}

void MonitoringRuntime::evaluateRules(const QSet<int>* changedIndices, bool publishSnapshot)
{
    if (!changedIndices) {
        QSet<QString> all;
        for (auto it = ruleClocks_.cbegin(); it != ruleClocks_.cend(); ++it) all.insert(it.key());
        evaluateRuleIds(&all, publishSnapshot);
        return;
    }
    QSet<QString> affected;
    for (int index : *changedIndices) affected.unite(reverseRuleDependencies_.value(index));
    evaluateRuleIds(&affected, publishSnapshot);
}

void MonitoringRuntime::evaluateTimedRules()
{
    if (sessionState_ == MonitoringSessionState::Stopped) return;
    evaluateRuleIds(&timeDependentRuleIds_, true);
}

void MonitoringRuntime::evaluateRuleIds(const QSet<QString>* ruleIds, bool publishSnapshot)
{
    if (sessionState_ == MonitoringSessionState::Stopped) return;
    if (sessionState_ == MonitoringSessionState::Paused) {
        snapshotDirty_ = refreshUpdateReminder() || snapshotDirty_;
        if (publishSnapshot && snapshotDirty_) {
            snapshotDirty_ = false;
            emit snapshotChanged();
        }
        return;
    }
    const qint64 nowMs = activeClockMs();
    QHash<QString, QString> before;
    QSet<QString> selectedIds;
    if (ruleIds) selectedIds = *ruleIds;
    else for (auto it = ruleClocks_.cbegin(); it != ruleClocks_.cend(); ++it)
        selectedIds.insert(it.key());
    lastEvaluatedRuleCount_ = 0;
    before.reserve(selectedIds.size());
    for (const QString& id : selectedIds) {
        const auto it = ruleClocks_.constFind(id);
        if (it == ruleClocks_.cend()) continue;
        const qint64 remaining = it->intervalStarted && !it->intervalEnded
            && it->intervalDurationMs > 0
            ? qMax<qint64>(0, it->intervalDurationMs - (nowMs - it->intervalStartedAtMs))
            : -1;
        before.insert(id, monitoringRuleStateText(it->state)
            + QLatin1Char('|') + (it->alarmOpen ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->eventOpen ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->notifyActive ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->acknowledged ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->intervalStarted ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->intervalEnded ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->requirementSatisfied ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + it->startTruth
            + QLatin1Char('|') + it->endTruth
            + QLatin1Char('|') + it->assertionTruth
            + QLatin1Char('|') + it->indeterminateReason
            + QLatin1Char('|') + (it->waitingForRearm ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + it->cycleId
            + QLatin1Char('|') + QString::number(remaining / 1000));
    }
    for (const QString& id : selectedIds) {
        const auto rule = rulesById_.constFind(id);
        auto clock = ruleClocks_.find(id);
        if (rule == rulesById_.cend() || clock == ruleClocks_.end()) continue;
        const MonitoringRule* ruleDefinition = rule.value();
        const bool started = clock->intervalStarted;
        const bool ended = clock->intervalEnded;
        evaluateRule(*ruleDefinition, &clock.value(), nowMs);
        ++lastEvaluatedRuleCount_;
        ++totalEvaluatedRuleCount_;
        const bool waitingForRearm = clock->intervalEnded
            && clock->waitingForRearm
            && ruleCanRearm(*ruleDefinition);
        bool usesCalculation = false;
        for (const auto& criteria : {ruleDefinition->intervalStartCriteria, ruleDefinition->intervalEndCriteria, ruleDefinition->assertionCriteria})
            for (const auto& criterion : criteria) usesCalculation = usesCalculation || !criterion.calculation.isEmpty();
        const bool needsTimer = ruleIsTimeDependent(*ruleDefinition)
            && ((clock->entrySinceMs >= 0 || clock->startBoundarySinceMs >= 0 || clock->endBoundarySinceMs >= 0)
                || (!clock->intervalEnded && usesCalculation)
                || (ruleDefinition->timing.maximumDataAgeMs && (!clock->intervalEnded || waitingForRearm))
                || (clock->startConditionLatched && !clock->intervalStarted
                    && !clock->intervalEnded && ruleDefinition->timing.startDelayMs > 0)
                || (clock->intervalStarted && !clock->intervalEnded
                    && ruleDefinition->intervalEndType == QStringLiteral("DURATION"))
                || (clock->continuousSinceMs >= 0)
                || (clock->abnormalSinceMs >= 0)
                || (clock->recoverySinceMs >= 0));
        if (needsTimer) timeDependentRuleIds_.insert(id);
        else timeDependentRuleIds_.remove(id);
        if (started != clock->intervalStarted || ended != clock->intervalEnded)
            reminderDependenciesDirty_ = profile_.updateReminder.enabled;
    }
    bool changed = false;
    for (const QString& id : selectedIds) {
        const auto it = ruleClocks_.constFind(id);
        if (it == ruleClocks_.cend()) continue;
        const qint64 remaining = it->intervalStarted && !it->intervalEnded
            && it->intervalDurationMs > 0
            ? qMax<qint64>(0, it->intervalDurationMs - (nowMs - it->intervalStartedAtMs))
            : -1;
        const QString after = monitoringRuleStateText(it->state)
            + QLatin1Char('|') + (it->alarmOpen ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->eventOpen ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->notifyActive ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->acknowledged ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->intervalStarted ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->intervalEnded ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + (it->requirementSatisfied ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + it->startTruth
            + QLatin1Char('|') + it->endTruth
            + QLatin1Char('|') + it->assertionTruth
            + QLatin1Char('|') + it->indeterminateReason
            + QLatin1Char('|') + (it->waitingForRearm ? QStringLiteral("1") : QStringLiteral("0"))
            + QLatin1Char('|') + it->cycleId
            + QLatin1Char('|') + QString::number(remaining / 1000);
        if (before.value(id) != after) { changed = true; break; }
    }
    const bool reminderChanged = refreshUpdateReminder();
    snapshotDirty_ = changed || reminderChanged || snapshotDirty_;
    evaluateCompletionPolicy();
    if (sessionState_ == MonitoringSessionState::Stopped) return;
    if (publishSnapshot && snapshotDirty_) {
        snapshotDirty_ = false;
        emit snapshotChanged();
    }
}

void MonitoringRuntime::evaluateCompletionPolicy()
{
    if (!embeddedTestSession_ || !stepsCompleted_
        || sessionState_ != MonitoringSessionState::Running)
        return;
    if (completionMode_ == QStringLiteral("AFTER_DURATION")
        && stepsCompletedAtMs_ >= 0
        && activeClockMs() - stepsCompletedAtMs_ >= completionDurationMs_) {
        complete(QStringLiteral("AFTER_DURATION"));
        return;
    }
    if (completionMode_ == QStringLiteral("RULE_COMPLETED")) {
        const auto clock = ruleClocks_.constFind(completionRuleId_);
        if (clock != ruleClocks_.cend() && clock->intervalEnded)
            complete(QStringLiteral("RULE_COMPLETED"));
    }
}
