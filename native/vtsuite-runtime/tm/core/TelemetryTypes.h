#pragma once

#include <QMetaType>
#include <QHash>
#include <QMap>
#include <QByteArray>
#include <QJsonArray>
#include <QJsonObject>
#include <QString>
#include <QStringList>
#include <QVariant>
#include <QVector>
#include <memory>
#include <optional>

enum class TelemetryDataType
{
    // Raw/storage type. Enum and bit-field meaning is represented separately
    // by TelemetrySemanticType so integer precision remains explicit.
    UInt8, Int8, UInt16, Int16, UInt32, Int32, UInt64, Int64,
    Float32, Float64, Boolean, Enum, Float32Array, Float64Array,
    UInt8Array, Int8Array, UInt16Array, Int16Array, UInt32Array, Int32Array,
    BitField
};

enum class DataQuality
{
    Invalid, Valid, Stale, ParseError
};

enum class TelemetryApplicability
{
    Unknown, Applicable, NotApplicable
};

enum class AlarmLevel
{
    Normal, Warning, Critical
};

enum class Endianness { BigEndian, LittleEndian };
enum class BitNumbering { Unspecified, LSB0, MSB0 };
enum class TelemetrySemanticType { Numeric, Enum, BitField };
enum class FormulaType {
    Direct, Linear, ArithmeticExpression, PiecewiseLinear, LookupTable,
    Polynomial, DerivedExpression, CustomRegisteredFunction
};
enum class MissingDependencyPolicy { Invalid, KeepLast, UseDefault };

struct FormulaDefinition
{
    QString formulaId;
    FormulaType type = FormulaType::Direct;
    QString expression;
    QStringList dependencies;
    QVariantMap parameters;
    QString outputUnit;
    MissingDependencyPolicy missingPolicy = MissingDependencyPolicy::Invalid;
    int maxAgeMs = 100;
};

struct LogicalBitFieldDefinition
{
    QString id;
    QString name;
    QString sourceFieldId;
    int lsb = 0;
    int width = 1;
    bool isSigned = false;
    QString unit;
    QString description;
    QMap<qint64, QString> valueMapping;
};

struct TelemetryPosition
{
    qint64 byteOffset = 0;
    int bit = -1; // -1 selects the whole byte; otherwise 0..7.
    bool operator==(const TelemetryPosition&) const = default;
};

struct TelemetryPacketRoute;

struct TelemetryPacketBinding
{
    QString packetId;
    QString sourceId;
    // Resolved once by ProtocolJsonCodec. Runtime consumers share the same
    // immutable packet model rather than copying packet metadata per field.
    std::shared_ptr<const TelemetryPacketRoute> resolvedPacket;
};

enum class TelemetryPacketRouteKind { HeaderMatch, GroupFrame, SatellitePacket };
enum class TelemetryPacketSelectorKind { None, FrameIdentifierHex, SatellitePacketIndex };
enum class TelemetryPacketByteOrder { Inherit, BigEndian, LittleEndian };

struct TelemetryPacketRoute
{
    QString id;
    QString name;
    QString templateId;
    QStringList sourceIds;
    TelemetryPacketByteOrder byteOrder = TelemetryPacketByteOrder::Inherit;
    QJsonArray match;
    QJsonObject condition;
    TelemetryPacketRouteKind kind = TelemetryPacketRouteKind::HeaderMatch;
    QByteArray groupId;
    TelemetryPacketSelectorKind selectorKind = TelemetryPacketSelectorKind::None;
    int selectorValue = -1;
    int dataLength = 0;
    int payloadStartByte = -1;
    bool templatePayloadOffsetPresent = false;
};

struct TelemetryDefinition
{
    QString id;
    QString name;
    QStringList aliases;
    QString originalId;
    QString subsystem;
    // Protocol Set source ownership for definitions that are not tied to a
    // routed packet. Packet route ownership remains in packetBindings.
    QStringList sourceIds;
    QString description;
    QString notes;
    QString unit;
    TelemetryDataType dataType = TelemetryDataType::Float64;
    std::optional<TelemetryDataType> engineeringType;
    // Explicit scalar Float32 raw-bit compatibility for short fields.
    // High missing bits are zero-extended before IEEE-754 reinterpretation.
    QString rawFloatPaddingMode;
    std::optional<double> scale = 1.0;
    double bias = 0.0;
    bool writable = false;
    int sourceOrder = 0;
    QString sourceDocument;
    int sourceTableIndex = -1;
    int sourceRowIndex = -1;
    QString sourceSymbol;
    qint64 streamPosition = -1;
    int streamBit = 7;
    qint64 declaredLength = -1;
    QVector<TelemetryPosition> positions;
    QString positionRule;
    int elementCount = 1;
    qint64 elementLength = -1;
    QMap<qint64, QString> enumMapping;
    QMap<int, QString> bitMapping;
    QString sourceFieldId;
    QString sourceFieldName;
    bool isDerivedBitField = false;
    int bitLsb = 0;
    int bitWidth = 0;
    bool bitFieldSigned = false;
    QString signTelemetryId;
    Endianness endianness = Endianness::BigEndian;
    BitNumbering bitNumbering = BitNumbering::Unspecified;
    QVector<LogicalBitFieldDefinition> logicalTelemetry;
    std::optional<FormulaDefinition> formula;
    QJsonObject decodeCondition;
    QVector<TelemetryPacketBinding> packetBindings;
    bool isDerived = false;
    bool enabled = true;
    QString availability = QStringLiteral("available");
    TelemetrySemanticType semanticType = TelemetrySemanticType::Numeric;
    bool replayContext = false;
    // Set only for a field with an explicit payload override.  Otherwise a
    // packet's byte_order may replace the imported protocol default.
    std::optional<Endianness> payloadByteOrderOverride;
    // Interchange metadata. Keep original spelling and precision even if a
    // legacy conversion has no executable equivalent in the current engine.
    QString normalRange;
    QString displayType;
    QString sourceFunction;
    QString sourceCoefficient;
    QJsonObject satelliteAttributes;
};

struct TelemetryObservationContext
{
    QString sourceId;
    QString streamEpoch;
    QString clockDomain;
    quint64 timeSegment = 0;
    bool isKnown() const { return !sourceId.isEmpty() && !streamEpoch.isEmpty() && !clockDomain.isEmpty(); }
    bool compatibleWith(const TelemetryObservationContext& other) const {
        return isKnown() && other.isKnown() && sourceId == other.sourceId
            && streamEpoch == other.streamEpoch && clockDomain == other.clockDomain
            && timeSegment == other.timeSegment;
    }
};

struct TelemetryFrameRejection
{
    QString channel;
    int logicalFrame = 0;
    int offset = 0;
    int length = 0;
    QString reason;
};

// Exact identity of a successfully accepted raw packet. The sequence is
// allocated by HistoryStore only after the packet enters the raw queue.
struct TelemetryRecordToken
{
    QString sessionId;
    qint64 sequence = 0;
    bool isValid() const { return !sessionId.isEmpty() && sequence > 0; }
    bool operator==(const TelemetryRecordToken&) const = default;
};

struct TelemetryRuntimeValue
{
    // Lossless logical raw value for display/export. Integer values use an
    // exact base-10 string in rawInteger and the extracted, endian-normalized
    // field bits in logicalRawHex. rawBytes is retained for legacy callers;
    // sourceRawBytes is the physical byte sequence read from the input frame.
    QString rawInteger;
    QString logicalRawHex;
    QStringList rawIntegerArray;
    QStringList logicalRawHexArray;
    int logicalRawBitWidth = 0;
    bool logicalRawSigned = false;
    QByteArray rawBytes;
    QByteArray sourceRawBytes;
    double rawValue = 0.0;
    double engineeringValue = 0.0;
    QVector<double> rawArray;
    QVector<double> engineeringArray;
    qint64 sourceTimestampNs = 0;
    qint64 receiveTimestampNs = 0;
    DataQuality quality = DataQuality::Invalid;
    AlarmLevel alarmLevel = AlarmLevel::Normal;
    quint64 updateSequence = 0;
    bool hasValidSample = false; // A valid sample has been accepted at least once.
    // Availability of the stored sample, never the most recent frame's route result.
    TelemetryApplicability applicability = TelemetryApplicability::Unknown;
    qint64 lastValidSampleTimestampNs = 0;
    TelemetryObservationContext observation;
};

struct TelemetryUpdate
{
    int telemetryIndex = -1;
    double rawValue = 0.0;
    qint64 timestampNs = 0;
    QVector<double> rawArray;
    QByteArray rawBytes;
    QByteArray sourceRawBytes;
    DataQuality quality = DataQuality::Valid;
    QString rawInteger; // exact scalar integer in base 10; empty for float/derived values
    QString logicalRawHex; // extracted/endian-normalized raw field bits, uppercase hex
    QStringList rawIntegerArray; // lossless scalar integers for array elements
    QStringList logicalRawHexArray; // endian-normalized raw bits, one item per array element
    int logicalRawBitWidth = 0; // scalar/array element logical width, not containing parent width
    bool logicalRawSigned = false;
};

struct TelemetryBatch
{
    quint64 batchSequence = 0;
    qint64 timestampNs = 0;
    QVector<TelemetryUpdate> updates;
    // Frame-level route/condition outcome only. This says whether a field
    // could contribute to this frame; it is not the stored sample's semantic
    // availability. Only `updates` create or change telemetry samples.
    QHash<int, TelemetryApplicability> conditionApplicability;
    TelemetryObservationContext observation;
    // Present only when the physical datagram was accepted by HistoryStore.
    TelemetryRecordToken rawRecord;
    int logicalFrameOrdinal = 0;
    quint64 decodeGeneration = 0;
    QString sourceChannel;
    // Local only. Never reconstructed from a recording or a remote clock.
    qint64 receiveMonotonicNs = 0;
};

Q_DECLARE_METATYPE(TelemetryRecordToken)
Q_DECLARE_METATYPE(TelemetryBatch)
