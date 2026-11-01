#pragma once

#include <QByteArray>
#include <QJsonValue>
#include <QString>
#include <limits>
#include <utility>

namespace PacketIdentifierValue {

// Canonical unsigned value, in big-endian bytes. Width comes from HeaderItem,
// rather than the size of a C++ integer. Satellite XML also allows fixed-width
// hexadecimal identifiers without the 0x prefix.
inline bool parse(QString text, qint64 width, QByteArray* result,
                  bool fixedWidthHex = false)
{
    if (!result || width <= 0 || width > std::numeric_limits<int>::max()) return false;
    text = text.simplified().remove(QLatin1Char(' '));
    const bool prefixedHex = text.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive);
    const bool hexadecimal = prefixedHex
        || (fixedWidthHex && width % 4 == 0 && text.size() == width / 4);
    if (prefixedHex) text.remove(0, 2);
    if (text.isEmpty()) return false;
    QByteArray bytes(1, '\0');
    for (QChar character : text) {
        const ushort digitCharacter = character.toLower().unicode();
        const int digit = digitCharacter >= '0' && digitCharacter <= '9'
            ? digitCharacter - '0'
            : hexadecimal && digitCharacter >= 'a' && digitCharacter <= 'f'
                ? digitCharacter - 'a' + 10 : -1;
        const int base = hexadecimal ? 16 : 10;
        if (digit < 0 || digit >= base) return false;
        int carry = digit;
        for (qsizetype index = bytes.size(); index-- > 0;) {
            const int next = static_cast<quint8>(bytes.at(index)) * base + carry;
            bytes[index] = static_cast<char>(next & 0xff);
            carry = next >> 8;
        }
        if (carry) bytes.prepend(static_cast<char>(carry));
    }
    const qsizetype byteCount = (width + 7) / 8;
    if (bytes.size() > byteCount) return false;
    if (bytes.size() == byteCount && width % 8 != 0
        && (static_cast<quint8>(bytes.front()) >> (width % 8)) != 0) return false;
    bytes.prepend(QByteArray(byteCount - bytes.size(), '\0'));
    *result = std::move(bytes);
    return true;
}

inline bool parse(const QJsonValue& value, qint64 width, QByteArray* result)
{
    if (value.isString()) return parse(value.toString(), width, result);
    if (!value.isDouble() || value.toInteger(-1) < 0) return false;
    return parse(QString::number(value.toInteger()), width, result);
}

inline QJsonValue toJson(const QByteArray& bytes)
{
    if (bytes.size() < 8 || (bytes.size() == 8 && static_cast<quint8>(bytes.front()) < 0x80)) {
        qint64 value = 0;
        for (char byte : bytes) value = (value << 8) | static_cast<quint8>(byte);
        return value;
    }
    return QStringLiteral("0x") + QString::fromLatin1(bytes.toHex().toUpper());
}

} // namespace PacketIdentifierValue
