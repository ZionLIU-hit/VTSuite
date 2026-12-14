#pragma once

#include "TelemetryTypes.h"

#include <QJsonObject>

class XmlProtocolCodec
{
public:
    static bool importDraft(const QString& filePath, QJsonObject* draft, QString* error);
    // Diagnostic formatting shared by preview, reports and direct XML loading.
    static QString issueLocation(const QJsonObject& issue, const QString& sourceFile = {});
    static QString issueText(const QJsonObject& issue, const QString& sourceFile = {});
    static bool loadFromFile(const QString& filePath,
                             QVector<TelemetryDefinition>* definitions, QString* error,
                             QJsonObject* metadata = nullptr);
    static bool saveSatelliteToFile(const QString& filePath,
                                    const QVector<TelemetryDefinition>& definitions,
                                    const QString& protocolId, const QString& protocolName,
                                    QString* error, const QJsonObject& metadata = {});
    static bool saveToFile(const QString& filePath,
                           const QVector<TelemetryDefinition>& definitions,
                           const QString& protocolId, const QString& protocolName,
                           QString* error, const QJsonObject& metadata = {});
};
