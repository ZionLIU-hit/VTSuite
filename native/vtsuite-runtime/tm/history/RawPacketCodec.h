#pragma once

#include "HistorySql.h"
#include <QByteArray>
#include <QtEndian>

namespace RawPacketCodec {
// Schema 4 stores a qCompress (big-endian length + zlib) blob only when it
// is strictly shorter than the original. Other rows remain byte-for-byte raw.
// Schema 1 and 3 always contain raw bytes, regardless of their contents.
constexpr int MaxCompressedLength = 65535;
inline QByteArray encode(const QByteArray& raw)
{
    if (raw.size() < 128 || raw.size() > MaxCompressedLength) return raw;
    const QByteArray compressed = qCompress(raw, 1);
    return !compressed.isEmpty() && compressed.size() < raw.size() ? compressed : raw;
}

inline QByteArray decode(const QByteArray& stored, qint64 rawLength, int schema)
{
    if (rawLength < 0) HistorySql::fail(QStringLiteral("历史报文长度无效。"));
    if (stored.size() == rawLength) return stored;
    if (schema != 4 || rawLength > MaxCompressedLength || stored.size() < 5
        || stored.size() >= rawLength
        || qFromBigEndian<quint32>(reinterpret_cast<const uchar*>(stored.constData())) != rawLength)
        HistorySql::fail(QStringLiteral("历史报文编码或长度无效。"));
    const QByteArray raw = qUncompress(stored);
    if (raw.size() != rawLength) HistorySql::fail(QStringLiteral("历史报文解压长度不符。"));
    return raw;
}
}
