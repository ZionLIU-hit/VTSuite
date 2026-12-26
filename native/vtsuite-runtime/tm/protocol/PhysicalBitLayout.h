#pragma once

#include "Float32Padding.h"
#include <QJsonArray>
#include <QJsonObject>

namespace ProtocolLayout {

// A short IEEE-754 encoding may carry width and position metadata but
// padding is handled by the float decoder, not by integer bit extraction.
inline bool hasPhysicalBitLayout(const QJsonObject& definition)
{
    if (Float32Padding::isShortMode(definition.value(
            QStringLiteral("rawFloatPaddingMode")).toString())) return false;
    if (definition.value(QStringLiteral("bitWidth")).toInt(0) > 0
        || definition.value(QStringLiteral("isDerivedBitField")).toBool(false)) return true;
    for (const QJsonValue& value : definition.value(QStringLiteral("positions")).toArray()) {
        const QJsonObject position = value.toObject();
        if (position.value(QStringLiteral("bit")).toInt(-1) >= 0) return true;
    }
    return false;
}

} // namespace ProtocolLayout
