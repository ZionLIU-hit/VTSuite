#pragma once

#include "../core/TelemetryTypes.h"

#include <QJsonObject>
#include <QJsonArray>
#include <QString>
#include <QVector>

// Standard telemetry contract used by native protocol JSON. XML-only syntax
// is projected into this model at the import/load boundary; this is the
// source of truth for template, packet route and field membership metadata.
class TelemetryProtocolModel final {
public:
    static bool validate(const QJsonObject& protocol, QString* error = nullptr);
    static bool resolvePacket(const QJsonObject& model, const QString& packetId,
                              TelemetryPacketRoute* packet, QString* error = nullptr);
    static bool validatePacketBindings(const QVector<TelemetryDefinition>& definitions,
                                       const QJsonObject& model,
                                       QString* error = nullptr);
    static bool resolvePacketBindings(QVector<TelemetryDefinition>* definitions,
                                      const QJsonObject& model,
                                      QString* error = nullptr);
    static QJsonObject packetRouteToJson(const TelemetryPacketRoute& packet);
    static QString stablePacketDefinitionId(const QJsonObject& packet,
                                            const QString& protocolIdentity = {});
    static QString canonicalRole(const QString& role, const QString& fieldName = {});
    static QJsonObject legacyHeaderModel(const QJsonArray& header,
                                         const QJsonArray& packetOrder = {},
                                         const QString& protocolIdentity = {});
    static QJsonObject withPacketMatches(const QJsonObject& model,
                                         const QJsonArray& packetValues,
                                         const QString& protocolIdentity = {});
    // Migrates legacy positional IDs (packet_1, packet_2, ...) to stable
    // semantic identities. New definitions receive their IDs at creation.
    // Explicit non-positional IDs remain untouched so genuine conflicts stay visible.
    static QJsonObject withStablePacketDefinitionIds(const QJsonObject& model,
                                                     const QString& protocolIdentity = {});
};
