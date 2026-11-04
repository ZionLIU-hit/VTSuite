#pragma once

#include "core/TelemetryStore.h"
#include <QJsonArray>
#include <QJsonObject>
#include <QSet>
#include <cmath>
#include <limits>

// Shared value operand for native monitoring and VerdictEngine. It never executes
// scripts and never substitutes a missing observation with zero.
struct TelemetryCalculationResult {
    bool valid = false;
    double value = 0;
    QString reason;
    QJsonArray samples;
    QJsonObject details;
};

inline TelemetryCalculationResult evaluateTelemetryCalculation(
    const TelemetryStore* store, const QJsonObject& calculation)
{
    TelemetryCalculationResult result;
    const auto ids = calculation.value("telemetry_ids").toArray();
    const QString method = calculation.value("method").toString();
    if (!store || ids.isEmpty()) { result.reason = "TELEMETRY_MISSING"; return result; }
    if(method=="SPREAD" && ids.size()<2){result.reason="INVALID_CALCULATION";return result;}
    QVector<double> values;
    TelemetryObservationContext context;
    qint64 oldest = std::numeric_limits<qint64>::max(), newest = 0;
    QString engineeringUnit;bool unitSet=false;QSet<QString> spreadIds;
    for (const auto& idValue : ids) {
        const QString id = idValue.toString();
        const int index = store->indexForReference(id);
        double value = 0;
        if (index < 0 || !store->referenceValue(id, &value)) { result.reason = "TELEMETRY_MISSING"; return result; }
        const auto& sample = store->runtimeValue(index);
        if(method=="SPREAD"){
            if(spreadIds.contains(id)){result.reason="INVALID_CALCULATION";return result;}
            spreadIds.insert(id);
            const auto& definition=store->definition(index);
            const auto unit=(definition.formula&&!definition.formula->outputUnit.trimmed().isEmpty()
                ?definition.formula->outputUnit:definition.unit).trimmed();
            if(!unitSet){engineeringUnit=unit;unitSet=true;}
            else if(unit!=engineeringUnit){result.reason="UNIT_MISMATCH";return result;}
        }
        if (!sample.hasValidSample || sample.quality != DataQuality::Valid
            || sample.applicability != TelemetryApplicability::Applicable || !std::isfinite(value)) {
            result.reason = "INVALID_SAMPLE"; return result;
        }
        if (!sample.observation.isKnown()) { result.reason = "OBSERVATION_CONTEXT_MISSING"; return result; }
        if (values.isEmpty()) context = sample.observation;
        else if (!context.compatibleWith(sample.observation)) { result.reason = "OBSERVATION_CONTEXT_MISMATCH"; return result; }
        oldest = qMin(oldest, sample.receiveTimestampNs);
        newest = qMax(newest, sample.receiveTimestampNs);
        result.samples.append(QJsonObject{{"telemetry_id", id}, {"actual_value", value},
            {"update_sequence", QString::number(sample.updateSequence)},
            {"receive_timestamp_ns", QString::number(sample.receiveTimestampNs)},
            {"source_id", sample.observation.sourceId}, {"stream_epoch", sample.observation.streamEpoch},
            {"clock_domain", sample.observation.clockDomain}, {"time_segment", QString::number(sample.observation.timeSegment)}});
        values.append(value);
    }
    const qint64 maximumSkew = calculation.value("maximum_skew_ms").toInteger(1000);
    if (oldest <= 0 || newest - oldest > maximumSkew * 1000000LL) { result.reason = "SAMPLE_SKEW"; return result; }
    double value = 0;
    if (method == "SUM") for (double v : values) value += v;
    else if (method == "NORM") for (double v : values) value = std::hypot(value, v);
    else if (method == "DIFFERENCE" && values.size() == 2) value = values[0] - values[1];
    else if (method == "ABS" && values.size() == 1) value = std::abs(values[0]);
    else if (method == "MAX" || method == "MIN") {
        value = values[0];
        for (double v : values) value = method == "MAX" ? qMax(value, v) : qMin(value, v);
    } else if(method=="SPREAD") {
        int minimum=0,maximum=0;
        for(int i=1;i<values.size();++i){if(values[i]<values[minimum])minimum=i;if(values[i]>values[maximum])maximum=i;}
        value=values[maximum]-values[minimum];
        result.details={{"method","SPREAD"},{"min_value",values[minimum]},{"max_value",values[maximum]},
            {"min_telemetry_id",ids[minimum]},{"max_telemetry_id",ids[maximum]},
            {"range_value",std::isfinite(value)?QJsonValue(value):QJsonValue(QJsonValue::Null)},
            {"engineering_unit",engineeringUnit}};
    } else { result.reason = "INVALID_CALCULATION"; return result; }
    result.valid = std::isfinite(value);
    result.value = value;
    if (!result.valid) result.reason = "NONFINITE_CALCULATION";
    return result;
}
