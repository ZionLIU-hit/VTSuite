#pragma once

#include "TelemetryTypes.h"

// Logical field bits, not frame bytes or an engineering double. Keep uint64
// comparisons exact even above the range of consecutive integers in a double.
inline bool parseTelemetryRawLiteral(const QString& text, quint64* value)
{
    QString digits = text.trimmed();
    int base = 10;
    if (digits.startsWith(QStringLiteral("0x"), Qt::CaseInsensitive)) {
        digits = digits.mid(2);
        base = 16;
    }
    if (digits.isEmpty()) return false;
    for (QChar ch : digits) {
        const ushort c = ch.unicode();
        if (c >= '0' && c <= '9') continue;
        if (base == 16 && ((c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) continue;
        return false;
    }
    bool ok = false;
    const quint64 parsed = digits.toULongLong(&ok, base);
    if (ok && value) *value = parsed;
    return ok;
}

inline bool telemetryLogicalRawBits(const TelemetryRuntimeValue& sample, quint64* value)
{
    if (sample.logicalRawBitWidth > 64 || !sample.rawIntegerArray.isEmpty()
        || !sample.logicalRawHexArray.isEmpty()) return false;
    if (!sample.logicalRawHex.isEmpty())
        return parseTelemetryRawLiteral(QStringLiteral("0x") + sample.logicalRawHex, value);
    if (parseTelemetryRawLiteral(sample.rawInteger, value)) return true;
    // A signed integer still has an unsigned logical bit pattern.
    bool ok = false;
    const qint64 signedValue = sample.rawInteger.toLongLong(&ok, 10);
    if (!ok || signedValue >= 0 || sample.logicalRawBitWidth <= 0) return false;
    const int width = sample.logicalRawBitWidth;
    *value = static_cast<quint64>(signedValue);
    if (width < 64) *value &= (quint64(1) << width) - 1;
    return true;
}

inline QString telemetryLogicalRawDisplay(const TelemetryRuntimeValue& sample)
{
    quint64 value = 0;
    if (!telemetryLogicalRawBits(sample, &value)) return QStringLiteral("无原码样本");
    return QStringLiteral("0x%1 (%2)")
        .arg(QString::number(value, 16).toUpper(), QString::number(value));
}
