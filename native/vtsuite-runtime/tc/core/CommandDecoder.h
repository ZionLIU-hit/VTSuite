#pragma once

#include "core/CommandCore.h"

#include <QJsonObject>
#include <QList>

namespace vtc {

enum class CommandDecodeStatus {
    UniqueMatch,
    NoMatch,
    Ambiguous,
    DecodeError,
};

struct DecodedCommandField {
    QString name;
    QString role;
    int fieldIndex{-1};
    int occurrence{0};
    int offset{0};
    int length{0};
    QByteArray bytes;
    QJsonValue rawValue;
    QJsonValue businessValue;
    QJsonValue engineeringValue{QJsonValue::Undefined};
    QStringList lookupLabels;
    // Ordered, read-only inverse results for a field's bitItems definition.
    // Each object keeps its parent field index and its own lookup semantics.
    QJsonArray bitFields;
    QString unit;
    QString wireType;
    QString byteOrder;
    int bitWidth{0};
    QString displayValue;
    QString variableName;
    QString variableDataType;
    QString variableByteOrder;
    int variableOffset{-1};
    int variableSize{0};
    QString firmwareSha256;
    QString interpretationStatus;
    QString interpretationBasis;
    bool businessParameter{true};

    QJsonObject toJson() const;
};

struct DecodedCommandCandidate {
    QString commandId;
    QString commandName;
    QString protocolVersion;
    QString generatorType;
    QJsonObject parameters;
    QList<DecodedCommandField> fields;
    bool provenanceMatched{false};
    bool reencodedExact{false};
    bool checksumKnown{false};
    bool checksumValid{false};
    bool sendabilityKnown{false};
    bool sendable{true};
    QString sendabilityMessage;

    QJsonObject toJson() const;
};

struct CommandDecodeResult {
    CommandDecodeStatus status{CommandDecodeStatus::NoMatch};
    QString errorCode;
    QString errorMessage;
    QByteArray bytes;
    QString sha256;
    QList<DecodedCommandCandidate> candidates;
    QJsonArray diagnostics;

    QJsonObject toJson() const;
};

// Read-only inverse of CommandEncoder. It only considers logical VTC protocol
// definitions and accepts a candidate after an exact encode/decode round trip.
// It never changes, sends, persists, or reclassifies the supplied BIN bytes.
class CommandDecoder final {
public:
    CommandDecodeResult decode(const QByteArray &bytes,
                               const QList<CommandDefinition> &commands,
                               const QJsonObject &provenance = {},
                               const QJsonObject &firmwareReference = {}) const;
    CommandDecodeResult decode(const QByteArray &bytes,
                               const CommandCatalog &catalog,
                               const QJsonObject &provenance = {},
                               const QJsonObject &firmwareReference = {}) const;
};

QString commandDecodeStatusName(CommandDecodeStatus status);
QString commandDefinitionSha256(const CommandDefinition &command);

} // namespace vtc
