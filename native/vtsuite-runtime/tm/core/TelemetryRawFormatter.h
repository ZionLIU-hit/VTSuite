#pragma once

#include "TelemetryTypes.h"

#include <QStringList>
#include <QtGlobal>

namespace TelemetryRawFormatterDetail {

inline bool isSignedInteger(TelemetryDataType type)
{
    switch (type) {
    case TelemetryDataType::Int8:
    case TelemetryDataType::Int16:
    case TelemetryDataType::Int32:
    case TelemetryDataType::Int64:
    case TelemetryDataType::Int8Array:
    case TelemetryDataType::Int16Array:
    case TelemetryDataType::Int32Array:
        return true;
    default:
        return false;
    }
}

inline int defaultBitWidth(const TelemetryDefinition& definition)
{
    if (definition.bitWidth > 0) return definition.bitWidth;
    if (definition.elementLength > 0)
        return static_cast<int>(qMin<qint64>(definition.elementLength * 8, 64));
    if (definition.declaredLength > 0)
        return static_cast<int>(qMin<qint64>(definition.declaredLength * 8, 64));
    switch (definition.dataType) {
    case TelemetryDataType::UInt8:
    case TelemetryDataType::Int8:
    case TelemetryDataType::Boolean: return 8;
    case TelemetryDataType::UInt16:
    case TelemetryDataType::Int16: return 16;
    case TelemetryDataType::UInt32:
    case TelemetryDataType::Int32:
    case TelemetryDataType::Float32: return 32;
    case TelemetryDataType::UInt64:
    case TelemetryDataType::Int64:
    case TelemetryDataType::Float64: return 64;
    default: return 0;
    }
}

inline int hexDigitWidth(int bitWidth)
{
    if (bitWidth <= 0) return 0;
    if (bitWidth == 1) return 1;
    // Display complete bytes so a 12-bit field is shown as four hex digits
    // (for example 0224), while a 1-bit value stays as 0/1.
    return ((bitWidth + 7) / 8) * 2;
}

inline QString normalizeHex(QString hex, int bitWidth)
{
    hex = hex.trimmed();
    if (hex.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) hex.remove(0, 2);
    QString compact;
    compact.reserve(hex.size());
    for (const QChar character : hex)
        if (!character.isSpace()) compact.append(character);
    hex = compact;
    if (hex.isEmpty()) return {};
    const int digits = hexDigitWidth(bitWidth);
    return digits > 0 ? hex.toUpper().rightJustified(digits, QLatin1Char('0'))
                      : hex.toUpper();
}

inline QString integerHex(const QString& integer, int bitWidth, bool isSigned)
{
    if (integer.isEmpty() || bitWidth <= 0 || bitWidth > 64) return {};
    bool ok = false;
    quint64 bits = integer.toULongLong(&ok, 10);
    if (!ok && isSigned) {
        const qlonglong signedValue = integer.toLongLong(&ok, 10);
        if (ok) bits = static_cast<quint64>(signedValue);
    }
    if (!ok) return {};
    if (bitWidth < 64) bits &= (quint64{1} << bitWidth) - 1;
    return normalizeHex(QString::number(bits, 16), bitWidth);
}

template<typename Raw>
inline QString format(const TelemetryDefinition& definition, const Raw& raw)
{
    if (definition.isDerived) return {};
    const int bitWidth = raw.logicalRawBitWidth > 0
        ? raw.logicalRawBitWidth : defaultBitWidth(definition);
    const bool isSigned = raw.logicalRawSigned || isSignedInteger(definition.dataType);
    if (!raw.logicalRawHexArray.isEmpty()) {
        QStringList values;
        values.reserve(raw.logicalRawHexArray.size());
        for (const QString& hex : raw.logicalRawHexArray)
            values.append(normalizeHex(hex, bitWidth));
        return values.join(QStringLiteral(", "));
    }
    if (!raw.rawIntegerArray.isEmpty()) {
        QStringList values;
        values.reserve(raw.rawIntegerArray.size());
        for (const QString& integer : raw.rawIntegerArray)
            values.append(integerHex(integer, bitWidth, isSigned));
        return values.join(QStringLiteral(", "));
    }
    if (!raw.logicalRawHex.isEmpty())
        return normalizeHex(raw.logicalRawHex, bitWidth);
    if (!raw.rawInteger.isEmpty()) {
        const QString hex = integerHex(raw.rawInteger, bitWidth, isSigned);
        return hex.isEmpty() ? raw.rawInteger : hex;
    }
    // Keep legacy non-decoder sources readable. These bytes are the older
    // field representation; new physical bytes are exposed separately.
    if (!raw.rawBytes.isEmpty())
        return QString::fromLatin1(raw.rawBytes.toHex().toUpper());
    return {};
}

} // namespace TelemetryRawFormatterDetail

inline QString formatTelemetryLogicalRaw(const TelemetryDefinition& definition,
                                         const TelemetryRuntimeValue& runtime)
{
    return TelemetryRawFormatterDetail::format(definition, runtime);
}

inline QString formatTelemetryLogicalRaw(const TelemetryDefinition& definition,
                                         const TelemetryUpdate& update)
{
    return TelemetryRawFormatterDetail::format(definition, update);
}
