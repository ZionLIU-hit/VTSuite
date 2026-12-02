#include "history/HistoryIndexedResult.h"
#include <QJsonObject>
#include <cmath>

namespace HistoryIndexedResult {
QJsonObject resultSample(const TypedSample& sample, const QJsonObject& manifest)
{
    const auto definition = manifest.value("definitions").toObject()
        .value(sample.telemetryId).toObject();
    return {
        {"id", sample.telemetryId},
        {"telemetry_id", sample.telemetryId},
        {"name", definition.value("name")},
        {"unit", definition.value("unit")},
        {"data_type", definition.value("data_type")},
        {"bit_width", sample.bitWidth},
        {"raw_value", sample.rawValue},
        {"engineering_value", sample.engineeringText},
        {"display_value", sample.enumText.isEmpty() ? sample.engineeringText : sample.enumText},
        {"raw_hex", sample.rawHex},
        {"source_hex", QString::fromLatin1(sample.sourceBytes.toHex().toUpper())},
        {"quality", int(sample.quality)},
        {"is_valid", sample.numericValid},
        {"enum_text", sample.enumText},
        {"time_ns", QString::number(sample.timeNs)},
        {"receive_ns", QString::number(sample.receiveNs)},
        {"production_ns", sample.productionNs
            ? QJsonValue(QString::number(*sample.productionNs)) : QJsonValue(QJsonValue::Null)},
        {"source", sample.source},
        {"channel", sample.channel},
        {"session", sample.session},
        {"record_file", sample.recordFile},
        {"sequence", QString::number(sample.sequence)},
        {"logical_frame", sample.logicalFrame},
        {"ordinal", sample.observationOrdinal},
        {"clock_domain", sample.clockDomain},
        {"segment", QString::number(sample.segment)}
    };
}
}
