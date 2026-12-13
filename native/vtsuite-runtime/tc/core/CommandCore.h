#pragma once

#include "core/BinaryResourceContext.h"
#include "core/CommandValueStore.h"

#include <QByteArray>
#include <QDateTime>
#include <QHostAddress>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QStringList>
#include <QSet>
#include <QUdpSocket>

namespace vtc {

struct FieldChecksumDefinition {
    QString algorithm;
    QString startField;
    QString endField;
    QString resultType;
    QString byteOrder;
};

struct FieldComputedLengthDefinition {
    QString startField;
    QString endField;
    QString resultType{"uint16"};
    QString byteOrder{"big"};
};

struct FieldDefinition {
    QString name;
    // Canonical protocol field model.  For new definitions input_type is the
    // single user-facing data type and determines the encoded wire bytes.
    // output_type remains as a derived/legacy compatibility alias so old
    // catalogs and external callers can continue to load unchanged.
    QString inputType;
    QJsonValue inputValue{QJsonValue::Undefined};
    QString outputType;
    QJsonValue outputValue{QJsonValue::Undefined};
    QJsonArray inputOptions;
    QJsonArray bitItems;
    QString remark;

    // Legacy VTC JSON/runtime aliases. They are retained only so existing
    // callers and old catalogs keep compiling while the canonical fields are
    // migrated. New code should use the resolved* helpers below.
    QString description;
    QString inputMode{"parameter"}; // parameter, fixed, raw
    QString type{"uint8"};
    QString byteOrder{"big"};
    QString unit;
    QJsonValue defaultValue{QJsonValue::Undefined};
    QJsonValue fixedValue{0};
    double scale{1.0};
    double offset{0.0};
    bool required{true};
    bool hasMin{false};
    bool hasMax{false};
    double minimum{0.0};
    double maximum{0.0};
    QJsonObject enumValues;
    // Memory command binding.  Kept in the protocol definition so the
    // generator never has to infer semantics from a localized field name.
    QString memoryRole{"none"};
    // Stable role and absolute MSB-first bit placement for fields that own
    // the CCSDS/PUS packet header. These fields are never encoded as payload.
    QString packetRole;
    int packetBitOffset{-1};
    int packetBitWidth{0};
    bool packetFixedValueConfigured{true};
    bool packetFieldAutomatic{false};
    bool packetInitialValueConfigured{false};
    // Non-runtime source provenance such as a Legacy XML/TreeInfo current
    // value.  This is deliberately separate from the encoder-facing values.
    QJsonObject metadata;
    FieldChecksumDefinition checksum;
    FieldComputedLengthDefinition computedLength;
};

struct CommandDefinition;

// Canonical names and compatibility resolution for protocol fields.
// resolvedOutputDataType() returns the internal wire type. For numeric
// input_type values it is derived from input_type and byte_order; the output
// type field is consulted only for legacy semantic input modes.
QString canonicalInputDataType(const QString &value);
QString canonicalOutputDataType(const QString &value);
QString resolvedInputDataType(const FieldDefinition &field);
QString resolvedOutputDataType(const FieldDefinition &field);
QJsonValue resolvedInputValue(const FieldDefinition &field);
QJsonValue resolvedOutputValue(const FieldDefinition &field);
QString resolvedRemark(const FieldDefinition &field);
QJsonArray resolvedInputOptions(const FieldDefinition &field);
bool isInputDataType(const QString &value);
bool isOutputDataType(const QString &value);
// Validates one field-level checksum rule against the command field order.
// The first implementation supports only sum/uint8/uint16 and requires the
// end field to precede the checksum field.
bool validateChecksumDefinition(const CommandDefinition &command, int checksumFieldIndex,
                               QString *error = nullptr);
// Validates a newly edited bit-field definition. Loading remains permissive so
// historical TreeInfo catalogs can still open; protocol editors call this
// before saving a bit-field definition.
bool validateComputedLengthDefinition(const CommandDefinition &command, int fieldIndex, QString *error = nullptr);
bool validateBitItems(const QJsonArray &bitItems, int fieldWidthBits, QString *error = nullptr);

namespace CcsdsPusPacketRole {
inline constexpr char PacketVersion[] = "packet_version";
inline constexpr char PacketType[] = "packet_type";
inline constexpr char SecondaryHeaderFlag[] = "secondary_header_flag";
inline constexpr char PrimaryApid[] = "primary_apid";
inline constexpr char SequenceFlags[] = "sequence_flags";
inline constexpr char SequenceCount[] = "sequence_count";
inline constexpr char PacketDataLength[] = "packet_data_length";
inline constexpr char PusVersion[] = "pus_version";
inline constexpr char PusFlags[] = "pus_flags";
inline constexpr char ServiceType[] = "service_type";
inline constexpr char ServiceSubtype[] = "service_subtype";
inline constexpr char PacketCounter[] = "packet_counter";
inline constexpr char Spare[] = "spare";
inline constexpr char SecondaryApid[] = "secondary_apid";
inline constexpr char SourceAddress[] = "source_address";
inline constexpr char DestinationAddress[] = "destination_address";
inline constexpr char PacketChecksum[] = "packet_checksum";
}
inline constexpr char CcsdsPusPacketFormat[] = "zlq";
inline constexpr char LegacyVtcPacketFormat[] = "tw2";
QList<FieldDefinition> defaultCcsdsPusHeaderFields();

struct CommandDefinition {
    QString commandId;
    QString name;
    QString description;
    QString category{"未分类"};
    int riskLevel{1};
    QString targetType{"standard"}; // standard, dynamics
    // Encoding and delivery are independent canonical selections. Legacy
    // fields below remain the compiled template representation.
    QString commandTemplateId;
    QString commandTemplateName;
    QString sendInterfaceProfileId;
    // Selects the generation workflow.  This is persisted so routing never
    // has to infer memory semantics from localized names or packet numbers.
    QString generatorType{"normal"}; // normal, memory_write, memory_dump
    QString packetFormat{LegacyVtcPacketFormat};
    bool enabled{true};
    QString version{"1.0"};
    QByteArray packetId = QByteArray("\x16\x01", 2);
    QByteArray packetControl = QByteArray("\xC0\x00", 2);
    quint8 packetType{0};
    bool includeHeader{true};
    bool autoReserve{false};
    bool fixedLength{false};
    int fixedLengthBytes{0};
    // memory_write only: zero means dynamic cell count; a positive value
    // configures the number of serialized address/data cells in fixed mode.
    int fixedCount{0};
    quint8 fillByte{0};
    int checksumBytes{1};
    int auxChecksumStartField{0};
    int auxChecksumEndField{0};
    int auxChecksumOutputField{0};
    bool binaryPassthrough{false};
    QString resourceKind; // manual_bin / generated_artifact; provenance is independent.
    QByteArray binaryData;
    // Binary payloads are persisted as independent resource files.  The
    // catalog keeps only this relative path and its metadata; binaryData is
    // materialized only when preview/send actually needs the payload.
    QString resourcePath;
    QString resourceSha256;
    qint64 resourceSize{0};
    // BIN provenance is metadata only.  It never participates in sequence
    // runtime resolution; resource identity remains commandId/artifact_id.
    QString sourceProtocolId;
    QString sourceProtocolVersion;
    QString createdAt;
    QString createdBy;
    // Import provenance and other non-runtime metadata.  It is deliberately
    // kept outside the encoder-facing fields so import conflict handling can
    // record source_command_id without changing protocol semantics.
    QJsonObject metadata;
    QList<FieldDefinition> fields;

    bool usesZlqMemoryLayout() const {
        return packetFormat == QLatin1String(CcsdsPusPacketFormat)
            && (generatorType == "memory_write" || generatorType == "memory_dump")
            && metadata.value("zlq_memory_layout").toBool();
    }
};

// Resolve the canonical identity of a physical BIN record. `artifact_id` is
// a legacy alias; `command_id` is only a legacy fallback when the caller's
// schema permits it. Conflicting non-empty resource aliases are rejected.
QString resolveBinaryResourceId(const QJsonObject &object,
                                bool allowLegacyCommandId = false,
                                QString *error = nullptr);
QString resolveBinaryResourceSha256(const QJsonObject &object,
                                    QString *error = nullptr);

// Return the effective send policy used by both review/readback and send.
// Ordinary manual BINs default to command_payload; generated/legacy records
// with missing semantics remain unknown and must be configured explicitly.
QString effectiveBinaryPayloadSemantics(const CommandDefinition &command);

// Canonical definitions for the two memory-generation protocols.  This is a
// Core contract shared by GUI, External API and import paths; callers must
// never maintain a second memory field schema in a transport or widget.
class MemoryProtocolTemplate final {
public:
    static bool isMemoryGenerator(const QString &generatorType);
    static QList<FieldDefinition> canonicalFields(const QString &generatorType);
    static bool normalize(CommandDefinition *command, QString *error = nullptr);
    static bool validate(const CommandDefinition &command, QString *error = nullptr);
};

struct ResourceMetadata {
    QString resourceId; // canonical identity; artifact_id is its API alias
    QString type; // bin or other catalog-managed resource type
    QString resourceKind; // manual_bin / generated_artifact for binary records
    QString name;
    QString category{"."};
    // Physical BIN destination; empty on legacy Registry rows without a saved target.
    QString targetType;
    QString filePath;
    QString sha256;
    qint64 size{0};
    QString sourceProtocolId;
    QString sourceProtocolVersion;
    QString createdAt;
    QString createdBy;
    // Resource provenance is intentionally separate from the logical command
    // definition.  Generated BINs use this object for logical/physical Step
    // identities and other publication metadata without making those values
    // part of command encoding or runtime lookup.
    QJsonObject metadata;
};

struct PlatformEndpoint {
    QString standardHost{"127.0.0.1"};
    quint16 standardPort{50006};
    QString dynamicsHost{"127.0.0.1"};
    quint16 dynamicsPort{50007};
    bool wrapStandard{false};
};

struct AppConfig {
    QString environment{"SOFT"};
    PlatformEndpoint soft;
    PlatformEndpoint hard;
};

struct PreviewSegment {
    QString name;
    QString role;
    int fieldIndex{-1};
    int offset{0};
    int length{0};
    QByteArray bytes;
};

struct PreviewChecksum {
    int fieldIndex{-1};
    QString fieldName;
    QString algorithm;
    QString startField;
    QString endField;
    QString resultType;
    QString byteOrder;
    quint64 value{0};
    QByteArray bytes;
};

struct PreviewResult {
    bool ok{false};
    QString errorCode;
    QString errorMessage;
    QString commandId;
    QString commandName;
    QString targetType;
    int riskLevel{0};
    QJsonObject parameters;
    QByteArray encoded;
    // Normal protocol previews compute checksum validity. Binary passthrough
    // previews intentionally leave it unknown.
    bool checksumKnown{false};
    bool checksumValid{false};
    bool sendable{true};
    bool sendabilityKnown{false};
    QString sendabilityMessage;
    QList<PreviewSegment> segments;
    QList<PreviewChecksum> fieldChecksums;
    QJsonArray fieldLengths;
    QString target;
    QString environment;
    QJsonObject toJson() const;
};

struct SendResult {
    QString requestId;
    QString commandId;
    bool accepted{false};
    bool encoded{false};
    bool sent{false};
    qint64 bytesSent{0};
    qint64 wirePayloadSize{0};
    QString wirePayloadSha256;
    QString wireWrapper{QStringLiteral("none")};
    QString timestamp;
    QString errorCode;
    QString errorMessage;
    QString target;
    QString status{"rejected"};
    QJsonObject toJson() const;
};

class CommandCatalog {
public:
    void configureBinaryResources(const QString& protocolPath, const QString& binRoot) {
        binaryContext_.configure(protocolPath, binRoot);
        binaryContextExplicit_ = true;
    }
    const BinaryResourceContext& binaryContext() const { return binaryContext_; }
    void setModelCommandsDirectory(QString directory) { binaryContext_.setModelCommands(std::move(directory)); }
    bool load(const QString &path, QString *error);
    bool loadBinaryRegistry(QString *error = nullptr);
    bool save(const QString &path, QString *error);
    bool saveProtocol(const QString &path, QString *error);
    bool saveBinaryRegistry(QString *error, QJsonObject *timing = nullptr);
    // ArtifactService persists generated BIN payloads before changing catalog
    // metadata.  This variant commits only command/resource metadata, avoiding
    // an otherwise redundant rewrite of every in-memory BIN payload.
    bool saveMetadata(const QString &path, QString *error,
                      QJsonObject *timing = nullptr);
    void setSaveFailurePointForTesting(QString point) {
        saveFailurePoint_ = std::move(point);
    }
    // Binary payloads are external resources.  Loading the catalog only
    // reads their metadata; callers that actually need the bytes (preview or
    // send) materialize one payload on demand.
    bool loadBinaryPayload(CommandDefinition *command, QString *error = nullptr) const;
    bool loadBinaryPayload(const QString &idOrName, QString *error = nullptr);
    QList<CommandDefinition> commands() const { return commands_; }
    QStringList protocolCategories() const { return protocolCategories_; }
    void setProtocolCategories(const QStringList &categories) {
        protocolCategories_ = categories;
        ++revision_;
    }
    // Logical commands and generated binary artifacts share one in-memory
    // catalog for backwards compatibility. Use the explicit binary/resource
    // kind fields to choose a view; IDs do not determine resource type.
    QList<CommandDefinition> logicalCommands() const;
    QList<CommandDefinition> generatedArtifacts() const;
    QList<ResourceMetadata> resources() const { return resources_; }
    QString resourceRoot() const { return catalogDirectory_; }
    quint64 revision() const { return revision_; }
    quint64 binaryRegistryGeneration() const { return binaryRegistryGeneration_; }
    void replaceResources(const QList<ResourceMetadata> &resources) {
        resources_ = resources;
        ++revision_;
    }
    const CommandDefinition *find(const QString &idOrName) const;
    const CommandDefinition *findLogical(const QString &idOrName) const;
    const CommandDefinition *findBinaryByResourceId(const QString &resourceId) const;
    const CommandDefinition *findBinaryBySha256(const QString &sha256) const;
    // Resolve a persisted BIN identity without adding it to the active catalog.
    // Manual BIN fallback uses only the exact resource_id -> relative path in
    // bin-settings.json; it never searches the commands tree.
    bool resolveBinaryResourceMetadata(const QString &resourceId,
                                       CommandDefinition *command,
                                       QString *error = nullptr) const;
    bool resolveBinaryResource(const QString &resourceId, CommandDefinition *command,
                               QString *errorCode = nullptr, QString *errorMessage = nullptr) const;
    void upsert(const CommandDefinition &command);
    void replace(const QList<CommandDefinition> &commands) {
        commands_ = commands;
        ++revision_;
    }
    bool remove(const QString &commandId);
    static QJsonObject toJson(const CommandDefinition &command);
    static bool fromJson(const QJsonObject &json, CommandDefinition *command, QString *error);
private:
    bool saveImpl(const QString &path, QString *error, bool persistPayloads,
                  QJsonObject *timing);
    bool migrateBinaryRegistryPaths(QString *error = nullptr);
    QList<CommandDefinition> commands_;
    QStringList protocolCategories_;
    QList<ResourceMetadata> resources_;
    QString catalogDirectory_;
    BinaryResourceContext binaryContext_;
    bool binaryContextExplicit_{false};
    quint64 revision_{0};
    quint64 binaryRegistryGeneration_{0};
    QString saveFailurePoint_;
};

class CommandEncoder {
public:
    PreviewResult preview(const CommandDefinition &command, const QJsonObject &parameters,
                          const AppConfig &config) const;
    static QByteArray parseHex(const QString &text, bool *ok = nullptr);
    static QString hex(const QByteArray &data);
    // Shared scalar encoder for source adapters and the command preview path.
    static bool encodeField(const FieldDefinition &field, const QJsonValue &value,
                            QByteArray *output, QString *error);
    static bool validateCcsdsPusLayout(const CommandDefinition &command,
                                       QString *error = nullptr);
};

bool readPacketFieldBits(const QByteArray &packet, int bitOffset, int bitWidth,
                         quint64 *value, QString *error = nullptr);
bool writePacketFieldBits(QByteArray *packet, int bitOffset, int bitWidth,
                          quint64 value, QString *error = nullptr);


} // namespace vtc
