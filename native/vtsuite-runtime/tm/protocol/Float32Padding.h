#pragma once

#include <QString>
#include <QtGlobal>

// Float32 short-field handling is a raw IEEE-754 bit pattern operation.
// The extracted field stays right-aligned and the absent most-significant bits
// are zero. The byte modes preserve older whole-byte protocol files.
namespace Float32Padding {

inline constexpr auto Mode16 = "zero_extend_high_16";
inline constexpr auto Mode24 = "zero_extend_high_8";
inline constexpr auto ModeBits = "zero_extend_high_bits";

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

inline bool isByteMode(const QString& mode)
{
    return mode == QString::fromLatin1(Mode16) || mode == QString::fromLatin1(Mode24);
}

inline bool matches(const QString& mode, qint64 declaredBytes, int bitWidth, int streamBit)
{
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

inline int effectiveBitWidth(const QString& mode, qint64 declaredBytes, int bitWidth)
{
    if (bitWidth > 0) return bitWidth;
    if (mode == QString::fromLatin1(Mode16) && declaredBytes == 2) return 16;
    if (mode == QString::fromLatin1(Mode24) && declaredBytes == 3) return 24;
    if (mode == QString::fromLatin1(ModeBits) && declaredBytes > 0 && declaredBytes < 4)
        return static_cast<int>(declaredBytes * 8);
    return 0;
}

inline bool isShortMode(const QString& mode)
{
    return mode == QString::fromLatin1(ModeBits) || isByteMode(mode);
}

}
