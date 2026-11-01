#pragma once

#include "TelemetryTypes.h"

#include <QByteArray>

class ProtocolJsonCodec
{
public:
    // Human-readable persisted protocol JSON uses two spaces per nesting level.
    // Compact serialization remains reserved for transient payloads and fingerprints.
    static QByteArray toReadableJson(const QJsonObject& object);

    static bool loadFromFile(const QString& filePath,
                             QVector<TelemetryDefinition>* definitions,
                             QString* error, QJsonObject* metadata = nullptr);
    static bool loadFromObject(const QJsonObject& protocol,
                               QVector<TelemetryDefinition>* definitions,
                               QString* error, QJsonObject* metadata = nullptr);
    static bool saveToFile(const QString& filePath,
                           const QVector<TelemetryDefinition>& definitions,
                           QString* error,
                           const QJsonObject& metadata = {});
    static QJsonObject toJsonObject(const QVector<TelemetryDefinition>& definitions,
                                    const QJsonObject& metadata = {},
                                    QString* error = nullptr);
    static QJsonObject definitionToJsonObject(const TelemetryDefinition& definition);

    // Formal files keep the authoritative definitions, not duplicate import
    // preview text. Import drafts and the original XML are left unchanged.
    static QJsonObject storageObject(const QJsonObject& protocol);

    // Enum and BitField remain valid wire-format compatibility values, but
    // the editor presents their user-facing meaning as raw integer data plus
    // an optional bit range or enumMapping.
    static void normalizeLegacyDefinition(TelemetryDefinition* definition);
    static QString rawDataTypeDisplayName(TelemetryDataType type);
    static bool rawDataTypeFromDisplayName(const QString& text,
                                           TelemetryDataType currentType,
                                           int bitWidth,
                                           qint64 declaredLength,
                                           TelemetryDataType* type);

    static QString dataTypeToString(TelemetryDataType type);
    static bool dataTypeFromString(const QString& text, TelemetryDataType* type);
    static QString formulaTypeToString(FormulaType type);
    static bool formulaTypeFromString(const QString& text, FormulaType* type);
};
