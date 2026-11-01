#pragma once

#include "TelemetryTypes.h"

class BitFieldCodec
{
public:
    static bool extract(const QByteArray& sourceBytes, Endianness endianness,
                        BitNumbering numbering, int bitOffset, int width,
                        quint64* value, QString* error = nullptr);
    static qint64 signExtend(quint64 value, int width);
    static QByteArray valueBytes(quint64 value, int width);
};
