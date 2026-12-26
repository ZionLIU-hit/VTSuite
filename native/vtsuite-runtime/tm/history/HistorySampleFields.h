#pragma once

#include "HistoryIndexedResult.h"

namespace HistoryIndexedResult {

// The wide index owns time_ns at the row level. The simple index adds it
// to the sample after encoding these shared fields.
inline QJsonObject sampleFields(const TypedSample& sample, const QJsonObject& columns,
                                const QJsonValue& decoderVersion) {
    auto value = columns.value(sample.telemetryId).toObject();
    value.insert("id",sample.telemetryId);value.insert("stable_ref",sample.telemetryId);
    value.insert("session",sample.session);value.insert("record_file",sample.recordFile);
    const QString frameId=sample.session+':'+QString::number(sample.sequence)+':'+QString::number(sample.logicalFrame);
    value.insert("logical_frame_id",frameId);value.insert("raw_frame_ref",frameId);
    value.insert("decoder_version",decoderVersion);value.insert("bit_width",sample.bitWidth);
    value.insert("sequence",QString::number(sample.sequence));value.insert("logical_frame",sample.logicalFrame);
    value.insert("receive_ns",QString::number(sample.receiveNs));
    if(sample.productionNs)value.insert("production_ns",QString::number(*sample.productionNs));
    value.insert("clock_domain",sample.clockDomain);value.insert("time_segment",sample.session+':'+QString::number(sample.segment));
    value.insert("raw_value",sample.rawValue);value.insert("raw_hex",sample.rawHex);
    value.insert("source_hex",QString::fromLatin1(sample.sourceBytes.toHex().toUpper()));
    value.insert("engineering_value",sample.engineeringText);value.insert("enum_text",sample.enumText);
    value.insert("quality",int(sample.quality));value.insert("source",sample.source);value.insert("channel",sample.channel);
    if(sample.runtimeApplicability)value.insert("runtime_applicability",*sample.runtimeApplicability);
    if(sample.runtimeRawBitWidth)value.insert("runtime_raw_bit_width",*sample.runtimeRawBitWidth);
    if(sample.runtimeRawSigned)value.insert("runtime_raw_signed",*sample.runtimeRawSigned);
    return value;
}
} // namespace HistoryIndexedResult
