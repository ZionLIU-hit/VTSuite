#include "BitFieldCodec.h"

#include <bit>

bool BitFieldCodec::extract(const QByteArray& sourceBytes, Endianness endianness,
                            BitNumbering numbering, int bitOffset, int width,
                            quint64* value, QString* error)
{
    if (!value || sourceBytes.isEmpty() || sourceBytes.size() > 8 || width <= 0 || width > 64
        || bitOffset < 0 || bitOffset + width > sourceBytes.size() * 8) {
        if (error) *error = QStringLiteral("BITFIELD_RANGE_INVALID");
        return false;
    }
    // Most telemetry documents use D0 as the least-significant bit.  Keep an
    // explicit MSB0 override, but make a missing selection usable and stable.
    if (numbering == BitNumbering::Unspecified) numbering = BitNumbering::LSB0;
    quint64 raw = 0;
    if (endianness == Endianness::BigEndian) {
        for (char byte : sourceBytes) raw = (raw << 8) | static_cast<quint8>(byte);
    } else {
        for (qsizetype index = sourceBytes.size(); index > 0; --index)
            raw = (raw << 8) | static_cast<quint8>(sourceBytes.at(index - 1));
    }
    const int shift = numbering == BitNumbering::LSB0
        ? bitOffset : sourceBytes.size() * 8 - bitOffset - width;
    const quint64 mask = width == 64 ? ~quint64{0} : (quint64{1} << width) - 1;
    *value = (raw >> shift) & mask;
    if (error) error->clear();
    return true;
}

qint64 BitFieldCodec::signExtend(quint64 value, int width)
{
    if (width <= 0 || width > 64) return 0;
    if (width == 64) return std::bit_cast<qint64>(value);
    const quint64 mask = (quint64{1} << width) - 1;
    value &= mask;
    const quint64 sign = quint64{1} << (width - 1);
    if (value & sign) value |= ~mask;
    return std::bit_cast<qint64>(value);
}

QByteArray BitFieldCodec::valueBytes(quint64 value, int width)
{
    const int byteCount = qMax(1, (width + 7) / 8);
    QByteArray bytes(byteCount, '\0');
    for (int index = byteCount - 1; index >= 0; --index) {
        bytes[index] = static_cast<char>(value & 0xFFU);
        value >>= 8;
    }
    return bytes;
}
