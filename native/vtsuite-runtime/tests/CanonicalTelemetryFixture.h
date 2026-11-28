#pragma once

#include "core/TelemetryTypes.h"

#include <QByteArray>
#include <QJsonArray>
#include <QJsonObject>

#include <memory>

namespace CanonicalTelemetryFixture {

inline std::shared_ptr<const TelemetryPacketRoute> packetRoute(
    const QString& id, const QString& name, const QString& groupIdHex,
    TelemetryPacketRouteKind kind, TelemetryPacketSelectorKind selectorKind,
    int selectorValue, int dataLength, int payloadStartByte = 6,
    const QJsonObject& condition = {})
{
    auto route = std::make_shared<TelemetryPacketRoute>();
    route->id = id;
    route->name = name;
    route->groupId = QByteArray::fromHex(groupIdHex.toLatin1().replace(" ", ""));
    route->kind = kind;
    route->selectorKind = selectorKind;
    route->selectorValue = selectorValue;
    route->dataLength = dataLength;
    route->payloadStartByte = payloadStartByte;
    route->condition = condition;
    return route;
}

inline void bind(TelemetryDefinition* definition,
                 const std::shared_ptr<const TelemetryPacketRoute>& route,
                 const QString& sourceId = {})
{
    if (!definition || !route) return;
    definition->packetBindings.append({route->id, sourceId, route});
}

inline QJsonObject routeObject(const TelemetryPacketRoute& route,
                               bool includePayloadStartByte = true)
{
    const QString kind = route.kind == TelemetryPacketRouteKind::SatellitePacket
        ? QStringLiteral("satellite_packet") : QStringLiteral("group_frame");
    const QString selector = route.selectorKind
            == TelemetryPacketSelectorKind::SatellitePacketIndex
        ? QStringLiteral("satellite_packet_index") : QStringLiteral("frame_id_hex");
    QString groupIdHex = QString::fromLatin1(route.groupId.toHex().toUpper());
    for (int index = groupIdHex.size() - 2; index > 0; index -= 2)
        groupIdHex.insert(index, QLatin1Char(' '));
    QJsonObject result{{QStringLiteral("kind"), kind},
        {QStringLiteral("groupIdHex"), groupIdHex},
        {QStringLiteral("selectorKind"), selector},
        {QStringLiteral("selectorValue"), route.selectorValue},
        {QStringLiteral("dataLength"), route.dataLength}};
    // PacketTemplate.payload.offsetBit is the single source of truth when a
    // caller also supplies a template. Never serialize a duplicate byte offset.
    if (includePayloadStartByte)
        result.insert(QStringLiteral("payloadStartByte"), route.payloadStartByte);
    return result;
}

inline QJsonObject packetModel(const TelemetryPacketRoute& route,
                               const QString& templateId = {})
{
    QJsonObject packet{{QStringLiteral("id"), route.id},
                       {QStringLiteral("name"), route.name},
                       {QStringLiteral("route"), routeObject(route)}};
    if (!templateId.isEmpty()) packet.insert(QStringLiteral("templateId"), templateId);
    if (!route.condition.isEmpty()) packet.insert(QStringLiteral("condition"), route.condition);
    if (!route.sourceIds.isEmpty()) {
        QJsonArray sourceIds;
        for (const QString& sourceId : route.sourceIds) sourceIds.append(sourceId);
        packet.insert(QStringLiteral("protocolSetSourceIds"), sourceIds);
    }
    return packet;
}

} // namespace CanonicalTelemetryFixture
