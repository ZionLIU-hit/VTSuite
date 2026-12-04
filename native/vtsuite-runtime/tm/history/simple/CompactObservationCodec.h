#pragma once

#include "Observation.h"
#include <span>

namespace VtmHistory::CompactObservationCodec {

constexpr qsizetype maxSamples = 512;
constexpr qsizetype targetPayloadBytes = 256 * 1024;

// One variable and one domain per block, in chronological identity order.
QByteArray encode(std::span<const Observation> rows, bool compress = true);
QVector<Observation> decode(const QByteArray& block);

} // namespace VtmHistory::CompactObservationCodec
