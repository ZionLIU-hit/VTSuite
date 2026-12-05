#pragma once

#include "Observation.h"
#include <atomic>
#include <functional>
#include <span>

namespace VtmHistory::CompactObservationCodec {

constexpr qsizetype maxSamples = 512;
constexpr qsizetype targetPayloadBytes = 256 * 1024;

// One variable and one domain per block, in chronological identity order.
QByteArray encode(std::span<const Observation> rows, bool compress = true);
QVector<Observation> decode(const QByteArray& block);

// Fast scalar-only visitor used by the paired plot input path. It avoids
// materializing Observation/Value/QByteArray vectors while preserving every
// field needed to reproduce exact sample identities and UInt64 text.
struct NumericObservation {
    qint64 timeNs=0,sequence=0;
    int logical=0,ordinal=0;
    quint64 rawBits=0,engineeringBits=0;
    ValueKind rawKind=ValueKind::Null,engineeringKind=ValueKind::Null;
    DataQuality quality=DataQuality::Invalid;
};
struct NumericBlockIdentity { qint64 variable=0,domain=0; int samples=0; };
enum class NumericVisitResult : quint8 { Complete, Unsupported, Stopped };
NumericVisitResult visitNumeric(QByteArrayView block,const std::atomic_bool& cancel,
    const std::function<bool(const NumericObservation&)>& visitor,
    NumericBlockIdentity* identity=nullptr);

} // namespace VtmHistory::CompactObservationCodec
