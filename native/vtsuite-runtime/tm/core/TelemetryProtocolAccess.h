#pragma once

#include "TelemetryTypes.h"
#include <QSet>
#include <algorithm>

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
inline QString normalizedChannel(QString channel)
{
    channel = channel.trimmed().toLower();
    return channel == QStringLiteral("telemetry") || channel == QStringLiteral("main")
        ? QStringLiteral("onboard") : channel;
}
struct ChannelDefinitions {
    QVector<TelemetryDefinition> definitions;
    QVector<int> indices;
};
inline ChannelDefinitions forChannel(const QVector<TelemetryDefinition>& definitions,
                                      const QJsonObject& metadata, const QString& channel)
{
    const auto selectedChannel = normalizedChannel(channel);
    const bool scoped = !selectedChannel.isEmpty()
        && (metadata.value(QStringLiteral("protocolDocumentType")) == QStringLiteral("vtm.protocol-set")
            || metadata.value(QStringLiteral("documentType")) == QStringLiteral("vtm.protocol-set"));
    QSet<QString> allowed;
    if (scoped) for (const auto& value : metadata.value(QStringLiteral("protocolSources")).toArray()) {
        const auto source = value.toObject();
        const auto bound = normalizedChannel(source.value(QStringLiteral("channel")).toString());
        if (bound.isEmpty() || bound == QStringLiteral("unbound") || bound == selectedChannel)
            allowed.insert(source.value(QStringLiteral("sourceId")).toString());
    }
    ChannelDefinitions result;
    for (int index = 0; index < definitions.size(); ++index) {
        auto definition = definitions[index];
        if (scoped) {
            const auto owners = sourceIds(definition);
            if (!owners.isEmpty() && std::none_of(owners.begin(), owners.end(),
                    [&allowed](const QString& owner) { return allowed.contains(owner); })) continue;
            QStringList retainedSources;
            for (const auto& source : definition.sourceIds)
                if (allowed.contains(source)) retainedSources.append(source);
            definition.sourceIds = retainedSources;
            QVector<TelemetryPacketBinding> bindings;
            for (const auto& binding : definition.packetBindings)
                if (binding.sourceId.isEmpty() || allowed.contains(binding.sourceId)) bindings.append(binding);
            definition.packetBindings = bindings;
        }
        result.definitions.append(std::move(definition));
        result.indices.append(index);
    }
    return result;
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
