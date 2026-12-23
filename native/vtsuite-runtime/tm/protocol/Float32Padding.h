#pragma once

#include "TelemetryTypes.h"

#include <QString>
#include <QtGlobal>

// Float32 short-field handling is a raw IEEE-754 bit pattern operation.
// High padding preserves legacy right-aligned fields. Low padding restores
// transmitted high bytes to their original place before reinterpretation.
namespace Float32Padding {

inline constexpr auto Mode16 = "zero_extend_high_16";
inline constexpr auto Mode24 = "zero_extend_high_8";
inline constexpr auto ModeBits = "zero_extend_high_bits";
inline constexpr auto ModeLow16 = "zero_extend_low_16";
inline constexpr auto ModeLow24 = "zero_extend_low_8";

inline bool isLowMode(const QString& mode)
{
    return mode == QString::fromLatin1(ModeLow16) || mode == QString::fromLatin1(ModeLow24);
}

inline QString lowModeForLayout(qint64 declaredBytes, int bitWidth, int streamBit)
{
    if (streamBit != 7 || (declaredBytes != 2 && declaredBytes != 3)
        || (bitWidth != 0 && bitWidth != declaredBytes * 8)) return {};
    return QString::fromLatin1(declaredBytes == 2 ? ModeLow16 : ModeLow24);
}

inline int physicalBytesForRange(int bitWidth, int streamBit)
{
    if (bitWidth <= 0 || bitWidth > 32 || streamBit < 0 || streamBit > 7)
        return 0;
    // StreamBit names the first bit in D7..D0 order. A range beginning at D0
    // may extend into later bytes, even when its logical width is small.
    return qMax(1, (bitWidth + 14 - streamBit) / 8);
}

inline QString modeForLayout(qint64 declaredBytes, int bitWidth, int streamBit)
{
    const int effectiveWidth = bitWidth > 0 ? bitWidth
        : declaredBytes > 0 && declaredBytes < 4 ? static_cast<int>(declaredBytes * 8) : 0;
    if (streamBit == 7 && declaredBytes == 2
        && (bitWidth == 0 || effectiveWidth == 16))
        return QString::fromLatin1(Mode16);
    if (streamBit == 7 && declaredBytes == 3
        && (bitWidth == 0 || effectiveWidth == 24))
        return QString::fromLatin1(Mode24);
    if (effectiveWidth >= 1 && effectiveWidth < 32
        && declaredBytes >= physicalBytesForRange(effectiveWidth, streamBit))
        return QString::fromLatin1(ModeBits);
    return {};
}

// A short whole-byte Float32 in an imported telemetry table carries the
// most significant bytes. Explicit modes on saved protocols take precedence.
inline QString importModeForLayout(qint64 declaredBytes, int bitWidth, int streamBit)
{
    const auto low = lowModeForLayout(declaredBytes, bitWidth, streamBit);
    return low.isEmpty() ? modeForLayout(declaredBytes, bitWidth, streamBit) : low;
}

inline bool isByteMode(const QString& mode)
{
    return mode == QString::fromLatin1(Mode16) || mode == QString::fromLatin1(Mode24)
        || isLowMode(mode);
}

inline bool matches(const QString& mode, qint64 declaredBytes, int bitWidth, int streamBit)
{
    if (isLowMode(mode))
        return mode == lowModeForLayout(declaredBytes, bitWidth, streamBit);
    if (mode == QString::fromLatin1(Mode16))
        return streamBit == 7 && declaredBytes == 2
            && (bitWidth == 0 || bitWidth == 16);
    if (mode == QString::fromLatin1(Mode24))
        return streamBit == 7 && declaredBytes == 3
            && (bitWidth == 0 || bitWidth == 24);
    const int effectiveWidth = bitWidth > 0 ? bitWidth
        : declaredBytes > 0 && declaredBytes < 4
            ? static_cast<int>(declaredBytes * 8) : 0;
    return mode == QString::fromLatin1(ModeBits)
        && effectiveWidth >= 1 && effectiveWidth < 32
        && declaredBytes >= physicalBytesForRange(effectiveWidth, streamBit);
}

inline bool matchesDefinition(const TelemetryDefinition& field)
{
    if (field.dataType != TelemetryDataType::Float32 || field.elementCount != 1
        || field.isDerived || field.isDerivedBitField
        || (field.elementLength > 0 && field.elementLength != field.declaredLength)
        || !matches(field.rawFloatPaddingMode, field.declaredLength, field.bitWidth,
                    field.streamBit)) return false;
    if (!isLowMode(field.rawFloatPaddingMode) || field.positions.isEmpty()) return true;
    // Exact positions may list whole bytes or individual bits. A high-byte
    // prefix must cover all 16/24 bits exactly once, in either byte order.
    if (field.streamPosition < 0) return false;
    quint32 covered = 0;
    for (const auto& pos : field.positions) {
        if (pos.byteOffset < field.streamPosition || pos.bit < -1 || pos.bit > 7)
            return false;
        const auto offset = pos.byteOffset - field.streamPosition;
        if (offset >= field.declaredLength) return false;
        const quint32 mask = (pos.bit < 0 ? 0xffu : 1u << pos.bit) << (8 * offset);
        if (covered & mask) return false;
        covered |= mask;
    }
    return covered == (1u << (8 * field.declaredLength)) - 1;
}

inline int effectiveBitWidth(const QString& mode, qint64 declaredBytes, int bitWidth)
{
    if (bitWidth > 0) return bitWidth;
    if (isByteMode(mode) && matches(mode, declaredBytes, bitWidth, 7))
        return static_cast<int>(declaredBytes * 8);
    if (mode == QString::fromLatin1(ModeBits) && declaredBytes > 0 && declaredBytes < 4)
        return static_cast<int>(declaredBytes * 8);
    return 0;
}

inline bool isShortMode(const QString& mode)
{
    return mode == QString::fromLatin1(ModeBits) || isByteMode(mode);
}

}
