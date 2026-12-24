#pragma once

#include "../core/TelemetryStore.h"
#include "../application/ServiceTypes.h"
#include "CounterIncrement.h"

#include <QDateTime>
#include <QElapsedTimer>
#include <QJsonValue>
#include <QJsonObject>
#include <QString>
#include <QVector>

#include <cmath>
#include <limits>

// Shared relative-verdict semantics.  The VTP runtime and the VTM
// TestVerdict runtime use the same wire-shaped evidence fields, while VTM
// remains the owner of the executable criterion evaluation.
struct RelativeSample
{
    QString telemetryId;
    double rawValue = 0.0;
    double engineeringValue = 0.0;
    qint64 timestampNs = 0;
    qint64 sourceTimestampNs = 0;
    qint64 receiveTimestampNs = 0;
    DataQuality quality = DataQuality::Invalid;
    quint64 sequence = 0;

    bool valid() const
    {
        return quality == DataQuality::Valid && sequence > 0
            && std::isfinite(rawValue) && std::isfinite(engineeringValue);
    }

    QJsonObject toJson() const
    {
        return {{QStringLiteral("telemetry_id"), telemetryId},
                {QStringLiteral("raw_value"), rawValue},
                {QStringLiteral("value"), rawValue},
                {QStringLiteral("engineering_value"), engineeringValue},
                {QStringLiteral("timestamp_ns"), timestampNs},
                {QStringLiteral("source_timestamp_ns"), sourceTimestampNs},
                {QStringLiteral("receive_timestamp_ns"), receiveTimestampNs},
                {QStringLiteral("quality"), dataQualityString(quality)},
                {QStringLiteral("source"), QStringLiteral("telemetry_store")},
                {QStringLiteral("sequence"), static_cast<qint64>(sequence)}};
    }
};

using RelativeBaseline = RelativeSample;

struct RelativeEvaluation
{
    QString operation = QStringLiteral("delta_equal");
    QString incrementMode;
    bool usable = false;
    bool matched = false;
    bool waitingForFreshSample = false;
    double actualDelta = 0.0;
    double targetDelta = 0.0;
    double targetValue = 0.0;
    quint64 wrapModulus = 0;
    QString message;
    RelativeSample observed;

    QJsonObject toJson(const RelativeBaseline& baseline) const
    {
        QJsonObject result{{QStringLiteral("op"), operation},
                {QStringLiteral("telemetry_id"), observed.telemetryId},
                {QStringLiteral("baseline_anchor"), QStringLiteral("BeforeCommandSend")},
                {QStringLiteral("baseline"), baseline.toJson()},
                {QStringLiteral("baseline_value"), baseline.rawValue},
                {QStringLiteral("baseline_timestamp_ns"), baseline.timestampNs},
                {QStringLiteral("baseline_quality"), dataQualityString(baseline.quality)},
                {QStringLiteral("baseline_sequence"), static_cast<qint64>(baseline.sequence)},
                {QStringLiteral("target_value"), targetValue},
                {QStringLiteral("observed"), observed.valid() ? observed.toJson() : QJsonObject{}},
                {QStringLiteral("observed_value"), observed.valid()
                    ? QJsonValue(observed.rawValue) : QJsonValue(QJsonValue::Null)},
                {QStringLiteral("observed_timestamp_ns"), observed.timestampNs},
                {QStringLiteral("observed_quality"), dataQualityString(observed.quality)},
                {QStringLiteral("observed_sequence"), static_cast<qint64>(observed.sequence)},
                {QStringLiteral("delta"), actualDelta},
                {QStringLiteral("wrap_modulus"), wrapModulus == 0
                    ? QJsonValue(QJsonValue::Null)
                    : QJsonValue(static_cast<qint64>(wrapModulus))},
                {QStringLiteral("matched"), matched},
                {QStringLiteral("waiting_for_fresh_sample"), waitingForFreshSample},
                {QStringLiteral("message"), message}};
        if (!incrementMode.isEmpty()) result.insert("increment_mode", incrementMode);
        if (incrementMode == "any") result.remove("target_value");
        return result;
    }
};

class RelativeVerdictEvaluator final
{
public:
    static bool isCounterIncrement(const QJsonObject& expression)
    {
        return expression.value(QStringLiteral("op")).toString().trimmed()
                   .compare(QStringLiteral("counter_increment"), Qt::CaseInsensitive) == 0;
    }

    static bool isDeltaEqual(const QJsonObject& expression)
    {
        return expression.value(QStringLiteral("op")).toString().trimmed()
                   .compare(QStringLiteral("delta_equal"), Qt::CaseInsensitive) == 0;
    }

    static bool isRelativeLeaf(const QJsonObject& expression)
    {
        return isDeltaEqual(expression) || isCounterIncrement(expression);
    }

    static bool containsRelativeLeaves(const QJsonObject& expression)
    {
        if (isRelativeLeaf(expression)) return true;
        if (expression.value(QStringLiteral("operand")).isObject()
            && containsRelativeLeaves(expression.value(QStringLiteral("operand")).toObject()))
            return true;
        for (const QJsonValue& value : expression.value(QStringLiteral("operands")).toArray())
            if (value.isObject() && containsRelativeLeaves(value.toObject())) return true;
        return false;
    }

    static QVector<QJsonObject> relativeLeaves(const QJsonObject& expression)
    {
        QVector<QJsonObject> output;
        if (isRelativeLeaf(expression)) {
            output.append(expression);
            return output;
        }
        if (expression.value(QStringLiteral("operand")).isObject())
            output += relativeLeaves(expression.value(QStringLiteral("operand")).toObject());
        for (const QJsonValue& value : expression.value(QStringLiteral("operands")).toArray())
            if (value.isObject()) output += relativeLeaves(value.toObject());
        return output;
    }

    static bool hasBeforeCommandAnchor(const QJsonObject& expression)
    {
        const QString anchor = expression.value(QStringLiteral("baseline_anchor"))
            .toString().trimmed().toLower().remove(QChar('_')).remove(QChar('-'));
        return anchor.isEmpty() || anchor == QStringLiteral("beforecommandsend");
    }

    static quint64 explicitModulus(const QJsonObject& expression)
    {
        const QJsonValue value = expression.value(QStringLiteral("wrap_modulus"));
        if (value.isString()) {
            bool ok = false;
            const quint64 parsed = value.toString().trimmed().toULongLong(&ok, 0);
            return ok ? parsed : 0;
        }
        if (value.isDouble() && std::isfinite(value.toDouble()) && value.toDouble() > 0.0)
            return static_cast<quint64>(value.toDouble());
        return 0;
    }

    static quint64 modulusForWidth(int width)
    {
        return width > 0 && width < 64 ? (quint64(1) << width) : 0;
    }

    static quint64 modulusFromDefinition(const TelemetryDefinition& definition)
    {
        if (definition.bitWidth > 0 && !definition.bitFieldSigned)
            return modulusForWidth(definition.bitWidth);
        switch (definition.dataType) {
        case TelemetryDataType::UInt8: return 256;
        case TelemetryDataType::UInt16: return modulusForWidth(16);
        case TelemetryDataType::UInt32: return modulusForWidth(32);
        case TelemetryDataType::UInt64: return 0; // Requires an explicit modulus.
        case TelemetryDataType::UInt8Array: return 256;
        case TelemetryDataType::UInt16Array: return modulusForWidth(16);
        case TelemetryDataType::UInt32Array: return modulusForWidth(32);
        default: return 0;
        }
    }

    static quint64 modulus(const QJsonObject& expression,
                           const TelemetryDefinition& definition)
    {
        const quint64 explicitValue = explicitModulus(expression);
        if (explicitValue != 0) return explicitValue;
        const int width = expression.value(QStringLiteral("telemetry_width_bits")).toInt(0);
        return width > 0 ? modulusForWidth(width) : modulusFromDefinition(definition);
    }

    static bool captureBaseline(const TelemetryStore& store, const QString& telemetryId,
                                qint64 maxAgeMs, RelativeBaseline* baseline,
                                QString* error = nullptr)
    {
        if (!baseline) {
            if (error) *error = QStringLiteral("relative baseline 输出对象为空。 ");
            return false;
        }
        int elementIndex = -1;
        const int index = store.indexForReference(telemetryId, &elementIndex);
        if (index < 0 || elementIndex >= 0) {
            if (error) *error = QStringLiteral("无法捕获相对判读遥测：%1。 ").arg(telemetryId);
            return false;
        }
        RelativeBaseline result;
        result.telemetryId = telemetryId;
        if (!store.referenceValue(telemetryId, &result.engineeringValue,
                                  &result.rawValue, &result.quality,
                                  &result.sourceTimestampNs,
                                  &result.receiveTimestampNs, &result.sequence)) {
            if (error) *error = QStringLiteral("无法读取相对判读遥测：%1。 ").arg(telemetryId);
            return false;
        }
        result.timestampNs = result.sourceTimestampNs > 0
            ? result.sourceTimestampNs : result.receiveTimestampNs;
        if (!result.valid()) {
            if (error) *error = QStringLiteral("相对判读遥测 %1 当前样本无效或尚未更新。 ")
                .arg(telemetryId);
            return false;
        }
        if (maxAgeMs > 0 && result.receiveTimestampNs > 0) {
            const qint64 nowNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
            const qint64 ageMs = qMax<qint64>(0,
                (nowNs - result.receiveTimestampNs) / 1000000LL);
            if (ageMs > maxAgeMs) {
                if (error) *error = QStringLiteral("相对判读遥测 %1 样本过旧（%2 ms）。")
                    .arg(telemetryId).arg(ageMs);
                return false;
            }
        }
        *baseline = result;
        if (error) error->clear();
        return true;
    }

    static RelativeEvaluation evaluate(const QJsonObject& expression,
                                       const RelativeBaseline& baseline,
                                       const RelativeSample& observed,
                                       const TelemetryDefinition& definition,
                                       quint64 minimumSequence = 0)
    {
        RelativeEvaluation result;
        result.observed = observed;
        result.operation = isCounterIncrement(expression)
            ? QStringLiteral("counter_increment") : QStringLiteral("delta_equal");
        if (isCounterIncrement(expression)) {
            result.incrementMode = CounterIncrement::mode(expression);
            if (!CounterIncrement::validMode(result.incrementMode)) {
                result.message = QStringLiteral("计数增加模式必须是 exact、any 或 none。");
                return result;
            }
        }
        const QJsonValue incrementValue = CounterIncrement::target(expression);
        result.targetDelta = isCounterIncrement(expression)
            ? (incrementValue.isUndefined() ? 1.0
                                            : incrementValue.toDouble(
                                                  std::numeric_limits<double>::quiet_NaN()))
            : expression.value(QStringLiteral("delta")).toDouble(
                expression.value(QStringLiteral("expected_delta")).toDouble(
                    std::numeric_limits<double>::quiet_NaN()));
        result.wrapModulus = modulus(expression, definition);
        if (!isRelativeLeaf(expression) || !hasBeforeCommandAnchor(expression)) {
            result.message = QStringLiteral(
                "relative expression 必须使用 counter_increment/delta_equal 和 BeforeCommandSend。 ");
            return result;
        }
        if (!baseline.valid()) {
            result.message = QStringLiteral("相对判读基准无效。 ");
            return result;
        }
        if (!std::isfinite(result.targetDelta) || !std::isfinite(result.wrapModulus == 0
                ? 0.0 : static_cast<double>(result.wrapModulus))) {
            result.message = QStringLiteral("relative delta 或 wrap_modulus 非法。 ");
            return result;
        }
        if (isCounterIncrement(expression) && result.wrapModulus == 0) {
            result.message = QStringLiteral("counter_increment 无法从无符号遥测定义推导模数。 ");
            return result;
        }
        if (result.incrementMode == "exact"
            && (result.targetDelta <= 0.0
                || std::floor(result.targetDelta) != result.targetDelta)) {
            result.message = QStringLiteral("counter_increment 的 increment 必须为正整数。 ");
            return result;
        }
        if (result.incrementMode == "exact"
            && result.targetDelta >= static_cast<double>(result.wrapModulus)) {
            result.message = QStringLiteral(
                "counter_increment 的 increment 不得大于或等于计数器模数。 ");
            return result;
        }
        if (result.incrementMode == "none" || result.incrementMode == "any") result.targetDelta = 0;
        double targetValue = baseline.rawValue + result.targetDelta;
        if (result.wrapModulus != 0) {
            targetValue = std::fmod(targetValue, static_cast<double>(result.wrapModulus));
            if (targetValue < 0.0) targetValue += static_cast<double>(result.wrapModulus);
        }
        result.targetValue = targetValue;
        if (!observed.valid() || observed.sequence <= qMax(baseline.sequence, minimumSequence)) {
            result.waitingForFreshSample = true;
            result.message = QStringLiteral("等待发令后的新鲜遥测样本。 ");
            return result;
        }
        double actual = observed.rawValue - baseline.rawValue;
        if (result.wrapModulus != 0) {
            actual = std::fmod(actual, static_cast<double>(result.wrapModulus));
            if (actual < 0.0) actual += static_cast<double>(result.wrapModulus);
        }
        result.actualDelta = actual;
        result.usable = true;
        const double scale = qMax(1.0, qMax(std::abs(actual), std::abs(result.targetDelta)));
        result.matched = result.incrementMode == "any" ? actual > 0
            : result.incrementMode == "none" ? actual == 0
            : std::abs(actual - result.targetDelta) <= 1.0e-9 * scale;
        result.message = result.matched ? QStringLiteral("相对变化满足预期增量。 ")
                                        : QStringLiteral("相对变化尚未满足预期增量。 ");
        return result;
    }
};

// A non-blocking relative criterion session used by VTP.  The session keeps
// baseline/after state in VTM and evaluates on demand against the current
// TelemetryStore; no caller-side expression evaluation or long RPC is needed.
class RelativeVerdictSession final
{
public:
    enum class State { WaitingBaseline, WaitingSend, WaitingAfter, Pass, Timeout, Invalid, Cancelled };

    QString sessionId;
    QString executionId;
    QString stepId;
    QJsonObject expression;
    qint64 maxAgeMs = 1000;
    qint64 timeoutMs = 30000;
    State state = State::WaitingBaseline;
    bool paused = false;
    RelativeBaseline baseline;
    bool baselineCaptured = false;
    bool commandSent = false;
    quint64 sentSequence = 0;
    qint64 sentTimestampNs = 0;
    QString baselineIssueCode;
    QString baselineIssueMessage;
    qint64 baselineSampleAgeMs = -1;
    qint64 activeElapsedMs = 0;
    quint64 lastBatchSequence = 0;
    QJsonObject observationIssue;
    QElapsedTimer timer;

    static QString stateText(State value)
    {
        switch (value) {
        case State::WaitingBaseline: return QStringLiteral("WAITING_BASELINE");
        case State::WaitingSend: return QStringLiteral("WAITING_SEND");
        case State::WaitingAfter: return QStringLiteral("WAITING_AFTER");
        case State::Pass: return QStringLiteral("PASS");
        case State::Timeout: return QStringLiteral("TIMEOUT");
        case State::Invalid: return QStringLiteral("INVALID");
        case State::Cancelled: return QStringLiteral("CANCELLED");
        }
        return QStringLiteral("INVALID");
    }

    void start()
    {
        activeElapsedMs = 0;
        paused = false;
        commandSent = false;
        sentSequence = 0;
        sentTimestampNs = 0;
        baselineIssueCode.clear();
        baselineIssueMessage.clear();
        baselineSampleAgeMs = -1;
        lastBatchSequence = 0;
        observationIssue = {};
        timer.start();
    }

    void observeBatchSequence(quint64 batchSequence)
    {
        if (batchSequence == 0 || state == State::Pass || state == State::Timeout
            || state == State::Invalid || state == State::Cancelled) return;
        if (lastBatchSequence > 0 && batchSequence <= lastBatchSequence) {
            observationIssue = {
                {QStringLiteral("code"), QStringLiteral("OUT_OF_ORDER_BATCH")},
                {QStringLiteral("batch_sequence"), static_cast<qint64>(batchSequence)},
                {QStringLiteral("last_batch_sequence"),
                 static_cast<qint64>(lastBatchSequence)}};
            return;
        }
        lastBatchSequence = batchSequence;
    }

    qint64 elapsedMs() const
    {
        return activeElapsedMs + (paused ? 0 : timer.elapsed());
    }

    void pause()
    {
        if (paused) return;
        activeElapsedMs = elapsedMs();
        paused = true;
    }

    void resume()
    {
        if (!paused) return;
        timer.restart();
        paused = false;
    }

    bool tryCaptureBaseline(const TelemetryStore& store, QString* error = nullptr)
    {
        if (baselineCaptured) return true;
        RelativeBaseline candidate;
        QString captureError;
        if (!RelativeVerdictEvaluator::captureBaseline(store,
                expression.value(QStringLiteral("telemetry_id")).toString(),
                maxAgeMs, &candidate, &captureError)) {
            // A missing, invalid, or old sample is a normal waiting state for
            // a non-blocking session.  Unknown telemetry is a hard error.
            if (store.indexForReference(expression.value(QStringLiteral("telemetry_id"))
                                            .toString()) < 0) {
                if (error) *error = captureError;
                return false;
            }
            const QString telemetryId = expression.value(
                QStringLiteral("telemetry_id")).toString();
            RelativeSample current;
            current.telemetryId = telemetryId;
            const bool readable = store.referenceValue(
                telemetryId, &current.engineeringValue, &current.rawValue,
                &current.quality, &current.sourceTimestampNs,
                &current.receiveTimestampNs, &current.sequence);
            baselineSampleAgeMs = -1;
            if (!readable || current.sequence == 0) {
                baselineIssueCode = QStringLiteral("BASELINE_NO_SAMPLE");
                baselineIssueMessage = QStringLiteral("尚未收到有效发令前样本");
            } else if (current.quality != DataQuality::Valid) {
                baselineIssueCode = QStringLiteral("BASELINE_QUALITY_INVALID");
                baselineIssueMessage = QStringLiteral("发令前样本质量无效：%1")
                    .arg(dataQualityString(current.quality));
            } else if (!std::isfinite(current.rawValue)
                       || !std::isfinite(current.engineeringValue)) {
                baselineIssueCode = QStringLiteral("BASELINE_VALUE_INVALID");
                baselineIssueMessage = QStringLiteral("发令前样本数值无效");
            } else {
                if (current.receiveTimestampNs > 0) {
                    const qint64 nowNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
                    baselineSampleAgeMs = qMax<qint64>(
                        0, (nowNs - current.receiveTimestampNs) / 1000000LL);
                }
                baselineIssueCode = QStringLiteral("BASELINE_STALE");
                baselineIssueMessage = QStringLiteral("发令前样本过旧");
            }
            state = State::WaitingBaseline;
            if (error) error->clear();
            return false;
        }
        baseline = candidate;
        baselineCaptured = true;
        baselineIssueCode.clear();
        baselineIssueMessage.clear();
        baselineSampleAgeMs = -1;
        state = State::WaitingSend;
        if (error) error->clear();
        return true;
    }

    bool markCommandSent(const TelemetryStore& store, quint64 minimumSequence = 0,
                         QString* error = nullptr)
    {
        if (!baselineCaptured) {
            if (error) *error = QStringLiteral("必须先捕获 BeforeCommandSend 基准。 ");
            return false;
        }
        const QString telemetryId = expression.value(QStringLiteral("telemetry_id")).toString();
        RelativeSample current;
        current.telemetryId = telemetryId;
        if (!store.referenceValue(telemetryId, &current.engineeringValue, &current.rawValue,
                                  &current.quality, &current.sourceTimestampNs,
                                  &current.receiveTimestampNs, &current.sequence)) {
            if (error) *error = QStringLiteral("无法读取 command-sent 水位：%1。 ").arg(telemetryId);
            return false;
        }
        if (minimumSequence > 0
            && (minimumSequence < baseline.sequence || minimumSequence > current.sequence)) {
            if (error) *error = QStringLiteral("command-sent 水位不在基准与当前样本之间。 ");
            return false;
        }
        commandSent = true;
        // When VTC returns sent=true after a fast telemetry response, the
        // latest sample may already be the target. The caller can pin the
        // waterline to the captured pre-send baseline so that sample remains
        // observable while the baseline itself is still excluded.
        sentSequence = minimumSequence > 0 ? minimumSequence : current.sequence;
        sentTimestampNs = current.sourceTimestampNs > 0
            ? current.sourceTimestampNs : current.receiveTimestampNs;
        state = State::WaitingAfter;
        if (error) error->clear();
        return true;
    }

    bool markCommandSent(const TelemetryStore& store, QString* error)
    {
        return markCommandSent(store, 0, error);
    }

    QJsonObject response(const TelemetryStore& store)
    {
        if (state == State::Cancelled || state == State::Timeout || state == State::Pass
            || state == State::Invalid) return terminalResponse(store);
        if (paused) return terminalResponse(store);
        if (!observationIssue.isEmpty()) {
            state = State::Invalid;
            return terminalResponse(
                store, QStringLiteral("relative session 收到乱序遥测批次。"));
        }
        QString captureError;
        if (!baselineCaptured) {
            tryCaptureBaseline(store, &captureError);
            if (!captureError.isEmpty()) {
                state = State::Invalid;
                return terminalResponse(store, captureError);
            }
        }
        if (!baselineCaptured) {
            if (elapsedMs() >= timeoutMs) state = State::Timeout;
            return terminalResponse(store);
        }
        if (!commandSent) {
            state = State::WaitingSend;
            return terminalResponse(store);
        }
        const int index = store.indexForReference(
            expression.value(QStringLiteral("telemetry_id")).toString());
        if (index < 0) {
            state = State::Invalid;
            return terminalResponse(store, QStringLiteral("relative telemetry 不存在。"));
        }
        RelativeSample observed;
        observed.telemetryId = expression.value(QStringLiteral("telemetry_id")).toString();
        if (!store.referenceValue(observed.telemetryId, &observed.engineeringValue,
                                  &observed.rawValue, &observed.quality,
                                  &observed.sourceTimestampNs,
                                  &observed.receiveTimestampNs, &observed.sequence)) {
            state = State::WaitingAfter;
            return terminalResponse(store);
        }
        observed.timestampNs = observed.sourceTimestampNs > 0
            ? observed.sourceTimestampNs : observed.receiveTimestampNs;
        const RelativeEvaluation evaluation = RelativeVerdictEvaluator::evaluate(
            expression, baseline, observed, store.definition(index), sentSequence);
        if (evaluation.matched) state = State::Pass;
        else if (evaluation.usable) state = elapsedMs() >= timeoutMs
            ? State::Timeout : State::WaitingAfter;
        else if (evaluation.waitingForFreshSample) state = elapsedMs() >= timeoutMs
            ? State::Timeout : State::WaitingAfter;
        else state = State::Invalid;
        QJsonObject result = terminalResponse(store);
        result.insert(QStringLiteral("evidence"), evaluation.toJson(baseline));
        result.insert(QStringLiteral("matched"), evaluation.matched);
        if (evaluation.incrementMode != "any")
            result.insert(QStringLiteral("target_value"), evaluation.targetValue);
        result.insert(QStringLiteral("observed_value"), observed.rawValue);
        result.insert(QStringLiteral("delta"), evaluation.actualDelta);
        result.insert(QStringLiteral("wrap_modulus"), evaluation.wrapModulus == 0
            ? QJsonValue(QJsonValue::Null)
            : QJsonValue(static_cast<qint64>(evaluation.wrapModulus)));
        return result;
    }

private:
    QJsonObject terminalResponse(const TelemetryStore& store, const QString& error = {}) const
    {
        QJsonValue target = expression.value(QStringLiteral("delta"));
        const auto mode = isCounterExpression() ? CounterIncrement::mode(expression) : QString{};
        if (baselineCaptured) {
            const auto delta = isCounterExpression()
                ? (mode == "exact" ? CounterIncrement::target(expression).toDouble(1.0) : 0.0)
                : expression.value("delta").toDouble(expression.value("expected_delta").toDouble());
            double targetValue = baseline.rawValue + delta;
            const int index = store.indexForReference(
                expression.value(QStringLiteral("telemetry_id")).toString());
            if (index >= 0) {
                const quint64 modulus = RelativeVerdictEvaluator::modulus(
                    expression, store.definition(index));
                if (modulus != 0) {
                    targetValue = std::fmod(targetValue, static_cast<double>(modulus));
                    if (targetValue < 0.0) targetValue += static_cast<double>(modulus);
                }
            }
            target = targetValue;
        }
        QJsonObject result{{QStringLiteral("session_id"), sessionId},
                           {QStringLiteral("execution_id"), executionId},
                           {QStringLiteral("step_id"), stepId},
                           {QStringLiteral("state"), stateText(state)},
                           {QStringLiteral("matched"), state == State::Pass},
                           {QStringLiteral("timed_out"), state == State::Timeout},
                           {QStringLiteral("elapsed_ms"), elapsedMs()},
                           {QStringLiteral("baseline"), baselineCaptured
                               ? baseline.toJson() : QJsonObject{}},
                           {QStringLiteral("baseline_anchor"), QStringLiteral("BeforeCommandSend")},
                           {QStringLiteral("command_sent"), commandSent},
                           {QStringLiteral("sent_sequence"), static_cast<qint64>(sentSequence)},
                           {QStringLiteral("sent_timestamp_ns"), sentTimestampNs},
                           {QStringLiteral("sent_timestamp_clock_domain"),
                            QStringLiteral("telemetry_source_or_vtm_receive")},
                           {QStringLiteral("batch_sequence"),
                            static_cast<qint64>(lastBatchSequence)},
                           {QStringLiteral("target_value"), target}};
         if (!mode.isEmpty()) result.insert("increment_mode", mode);
         if (mode == "any") result.remove("target_value");
         if (!error.isEmpty()) result.insert(QStringLiteral("error"), error);
         if (!observationIssue.isEmpty())
             result.insert(QStringLiteral("observation_issue"), observationIssue);
         if (!baselineIssueCode.isEmpty()) {
             QJsonObject issue{{QStringLiteral("code"), baselineIssueCode},
                               {QStringLiteral("telemetry_id"),
                                expression.value(QStringLiteral("telemetry_id"))},
                               {QStringLiteral("message"), baselineIssueMessage},
                               {QStringLiteral("max_age_ms"), maxAgeMs}};
             if (baselineSampleAgeMs >= 0)
                 issue.insert(QStringLiteral("sample_age_ms"), baselineSampleAgeMs);
             result.insert(QStringLiteral("baseline_issue"), issue);
         }
         return result;
    }

    bool isCounterExpression() const
    {
        return RelativeVerdictEvaluator::isCounterIncrement(expression);
    }
};
