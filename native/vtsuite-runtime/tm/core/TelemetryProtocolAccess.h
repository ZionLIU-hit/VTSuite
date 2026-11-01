#pragma once

#include "TelemetryTypes.h"

// Runtime views of packet bindings. Packet properties remain owned by one
// shared packet object; these labels are not a second protocol representation.
namespace TelemetryProtocolAccess {
inline QStringList packetNames(const TelemetryDefinition& definition)
{
    QStringList result;
    for (const auto& binding : definition.packetBindings) {
        if (binding.resolvedPacket && !binding.resolvedPacket->name.isEmpty()
            && !result.contains(binding.resolvedPacket->name))
            result.append(binding.resolvedPacket->name);
    }
    if (result.isEmpty() && !definition.subsystem.isEmpty()) result.append(definition.subsystem);
    return result;
}
inline QString packetName(const TelemetryDefinition& definition)
{
    return packetNames(definition).value(0);
}
inline QStringList sourceIds(const TelemetryDefinition& definition)
{
    QStringList result = definition.sourceIds;
    for (const auto& binding : definition.packetBindings) {
        const auto ids = !binding.sourceId.isEmpty() ? QStringList{binding.sourceId}
            : binding.resolvedPacket ? binding.resolvedPacket->sourceIds : QStringList{};
        for (const auto& id : ids)
            if (!id.isEmpty() && !result.contains(id)) result.append(id);
    }
    return result;
}
inline QString sourceId(const TelemetryDefinition& definition)
{
    return sourceIds(definition).value(0);
}
inline bool belongsToPacket(const TelemetryDefinition& definition, const QString& packetId,
                            const QString& name, const QJsonArray& owners = {})
{
    if (definition.packetBindings.isEmpty())
        return owners.isEmpty() && definition.subsystem == name;
    for (const auto& binding : definition.packetBindings) {
        if (binding.packetId != packetId) continue;
        if (owners.isEmpty() || owners.contains(binding.sourceId)) return true;
        if (binding.sourceId.isEmpty() && binding.resolvedPacket)
            for (const auto& owner : binding.resolvedPacket->sourceIds)
                if (owners.contains(owner)) return true;
    }
    return false;
}
inline QString routeIdentity(const TelemetryDefinition& definition)
{
    QStringList result;
    for (const auto& binding : definition.packetBindings)
        result.append(binding.sourceId + QChar(0x1f) + binding.packetId);
    result.removeDuplicates();
    result.sort();
    return result.isEmpty() ? definition.subsystem.trimmed() : result.join(QChar(0x1e));
}
inline bool hasRoutedPacket(const TelemetryDefinition& definition)
{
    for (const auto& binding : definition.packetBindings)
        if (binding.resolvedPacket
            && binding.resolvedPacket->kind != TelemetryPacketRouteKind::HeaderMatch) return true;
    return false;
}
}
