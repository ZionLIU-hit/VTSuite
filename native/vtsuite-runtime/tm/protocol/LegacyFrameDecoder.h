#pragma once

#include "TelemetryTypes.h"
#include "ProtocolCondition.h"
#include "ProtocolDatagramFraming.h"

#include <QByteArray>
#include <QHash>
#include <QJsonObject>
#include <QJsonArray>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QVector>
#include <memory>

class LegacyFrameDecoder
{
public:
    struct HistoryPreparedData;
    struct HistoryPreparedPacket {
        QVector<int> observationIndices;
        std::shared_ptr<const HistoryPreparedData> data;
        qsizetype retainedBytes = 0;
    };
    struct HistoryRouteDescriptor {
        QString routeToken; // Stable configured route key or canonical template packet ID.
        QVector<int> recordOrdinals; // Owned records followed by proven shared records.
        QVector<int> observationIndices;
        QHash<int, TelemetryApplicability> applicability;
        bool emptyPayload = false; // Successful condition-only routing outcome.
    };
    bool historyRouteDescriptor(const HistoryPreparedPacket& prepared,
                                HistoryRouteDescriptor* descriptor, QString* error,
                                const HistoryRouteDescriptor** workerIdentity=nullptr) const;
    bool prepareIndexedHistoryPacket(const HistoryRouteDescriptor& descriptor,
                                     const QByteArray& logicalPacket, qint64 timestampNs,
                                     HistoryPreparedPacket* prepared, QString* error) const;
    // Worker-local route view. The configuring decoder must outlive the view
    // and retain its configuration until every view has been consumed.
    // Conditions/fallback are resolved once; field extraction reuses that view.
    bool prepareHistoryPacket(const QByteArray& packet, qint64 timestampNs,
                              HistoryPreparedPacket* prepared, QString* error,
                              bool requireCanonicalMatch = false,
                              bool retainFrameApplicability = false) const;
    bool decodeHistoryPrepared(const HistoryPreparedPacket& prepared,
                               const QSet<int>& indices, TelemetryBatch* batch,
                               QString* error) const;
    bool configure(const QVector<TelemetryDefinition>& definitions, QString* error);
    bool configure(const QVector<TelemetryDefinition>& definitions,
                   const QVector<int>& telemetryIndices, QString* error);
    bool configure(const QVector<TelemetryDefinition>& definitions,
                   const QVector<int>& telemetryIndices,
                   const QJsonObject& telemetryModel, QString* error);
    bool decodePacket(const QByteArray& packet, qint64 timestampNs,
                      TelemetryBatch* batch, QString* error,
                      bool requireCanonicalMatch = false) const;
    void clear();
    const ProtocolDatagramFraming& datagramFraming() const { return datagramFraming_; }
    struct PhaseTiming {
        qint64 totalNs = 0, maximumNs = 0;
        quint64 calls = 0;
        void record(qint64 elapsedNs) {
            ++calls; totalNs += elapsedNs; maximumNs = qMax(maximumNs, elapsedNs);
        }
    };
    struct WorkProfile {
        qint64 routingNs=0,extractionNs=0,diagnosticObjectsNs=0;
        quint64 calls=0,diagnosticMaterializations=0,fieldExtractions=0,preparedExtractions=0;
        // prepare includes the four exclusive subphases. Extraction is separate.
        PhaseTiming prepare, routeSelection, conditions, preparedRecords, temporaryObjects, diagnostics;
        quint64 sharedPreparedLayouts = 0;
        quint64 descriptorCaptures = 0, descriptorCacheHits = 0;
    };
    WorkProfile workProfile() const { return workProfile_; }

    int routeCount() const { return routes_.size(); }
    int decodableRecordCount() const { return decodableRecordCount_; }
    // Read-only configuration diagnostics; does not decode or inject frames.
    QJsonArray routeConfiguration() const;
    QJsonObject lastRouteSelection() const;
    bool validateChannelSourceMatches(QString* error) const;

    // History-only output projection, called after complete route planning.
    // Routing candidates, conditions and shared-field proofs remain unchanged.
    void projectHistoryOutputs(const QHash<int, int>& globalToLocal);
    // Opt-in only for ordinary history queries. Live decoding and replay keep
    // their existing execution path; configuration and output semantics match.
    void prepareHistoryQueryExecution();

private:
    bool decodePrepared(const HistoryPreparedPacket& prepared, const QSet<int>* indices,
                        TelemetryBatch* batch, QString* error) const;
    struct Position
    {
        int byte = -1;
        int bit = -1;
    };

    enum class InputKind { UnsignedInteger, SignedInteger, Float32, Float64 };

    struct Record
    {
        int telemetryIndex = -1;
        QVector<Position> positions;
        int bitCount = 0;
        InputKind inputKind = InputKind::UnsignedInteger;
        int floatLowPaddingBits = 0;
        bool logicalBitField = false;
        bool positionsSelectLogicalBits = false;
        bool signedBitField = false;
        int bitOffset = 0;
        int bitWidth = 0;
        Endianness endianness = Endianness::BigEndian;
        BitNumbering bitNumbering = BitNumbering::Unspecified;
        QString telemetryId;
        QString inputType;
        QString byteOrder;
        double scale = 1.0;
        double bias = 0.0;
        int elementCount = 1;
        int elementLength = -1;
        QString sourceIdentity;
        QStringList originalIds;
        QString semanticName;
        QString sourceSymbol;
        QString unit;
        TelemetryDataType dataType = TelemetryDataType::Float64;
        QMap<qint64, QString> enumMapping;
        qint64 declaredLength = -1;
        int streamBit = 7;
        int declaredBitOffset = 0;
        int declaredBitWidth = 0;
        bool derivedBitField = false;
        QJsonObject decodeCondition;
        int minPhysicalByte = 0, maxPhysicalByte = -1;
    };

    struct Route
    {
        QByteArray groupId;
        int frameSelector = -1;
        QString protocolSetSourceId;
        QStringList protocolSetSourceIds;
        int dataLength = 0;
        int decodeByteStarted = 6;
        bool satellite = false;
        bool hasCondition = false;
        QJsonObject packetCondition;
        QVector<Record> records;
        QHash<QString, Record> conditionDependencies;
        QString label;
        int fallbackPriority = -1;
        QString multiplexFamilyKey;
        QString sharedFallbackLabel;
        QVector<Record> fallbackSharedRecords;
        QSet<QString> broaderRouteLabels;
        QStringList inheritedRouteLabels;
        QJsonArray sharedFieldProofs;
    };

    struct CanonicalMatch { int startBit = 0; int width = 0; bool littleEndian = false; QByteArray expected; };
    struct CanonicalRoute { QString id; QString name; QString templateId; int payloadOffsetBit = 0; int minimumBytes = 0; QVector<CanonicalMatch> matches; Route decode; };

    static QString routeKey(const QByteArray& groupId, int frameSelector);
    static QString satelliteRouteKey(const QByteArray& groupId, int packetIndex);
    static void setRecordIdentity(Record* record, const TelemetryDefinition& definition);
    static QString routeSourceIdentity(const Route& route);
    static bool sharedRecordMatches(const Record& fallback, int fallbackOffset,
                                    const Record& variant, int variantOffset);
    static QSet<qint64> physicalBits(const Record& record, int payloadOffset);
    static bool sharedFieldConflicts(const Record& record, const Route& source,
                                    const Route& selected);
    static void configureSharedAliases(const QVector<Route*>& family);
    static void configureConditionDependencies(const QVector<Route*>& family);
    static void configureRouteSpecificity(const QVector<Route*>& family);
    static QString conditionRawValue(const QByteArray& payload, const Record& record);
    static QSet<QString> conditionTelemetryIds(const QJsonObject& condition);
    static ProtocolCondition::Truth evaluateCondition(
        const QJsonObject& condition,
        const QHash<QString, Record>& dependencies,
        const QByteArray& payload);
    static quint64 extractBits(const QByteArray& payload, const Record& record, bool* ok);
    static QByteArray sourceBytes(const QByteArray& payload, const Record& record, bool* ok);
    static double inputValue(quint64 raw, const Record& record);
    static int selectorForPacket(const QByteArray& groupId, const QByteArray& packet);
    static QByteArray extractCanonicalField(const QByteArray& packet, const CanonicalMatch& match,
                                         bool* ok);

    QHash<QString, Route> routes_;
    ProtocolDatagramFraming datagramFraming_;
    QVector<CanonicalRoute> canonicalRoutes_;
    QVector<Record> directRecords_;
    QHash<QString, Record> directConditionDependencies_;
    int decodableRecordCount_ = 0;
    mutable QJsonObject lastRouteSelection_;
    struct RouteSelection {
        QString path,selected;
        QStringList candidates,remaining,unknown;
        bool pending=false;
    };
    mutable RouteSelection lastRouteSelectionValues_;
    struct CanonicalDispatch { CanonicalMatch key;QHash<QByteArray,QVector<int>> byValue; };
    mutable QVector<CanonicalDispatch> canonicalDispatch_;
    mutable QVector<int> unconditionalCanonical_;
    mutable bool canonicalDispatchReady_=false;
    mutable WorkProfile workProfile_;
    QVector<int> canonicalCandidates(const QByteArray&) const;
    struct PreparedLayout {
        QVector<const Record*> records;
        QVector<bool> shared;
        QVector<int> observationIndices;
        QVector<int> recordOrdinals;
        int minPhysicalByte = 0, maxPhysicalByte = -1;
        bool hasFieldConditions = false;
        bool uniqueIndices = true;
        QHash<int, TelemetryApplicability> applicable;
    };
    QHash<const Route*, PreparedLayout> preparedLayouts_;
    PreparedLayout directPreparedLayout_;
    QHash<QByteArray, QVector<QString>> routeKeysByGroup_;
    QHash<QString, const Route*> legacyFamilyFallbacks_;
    QHash<QString, const CanonicalRoute*> canonicalFamilyFallbacks_;
    QHash<QString, const Route*> historyRoutesByToken_;
    QHash<const Route*, QString> historyRouteTokens_;
    mutable QHash<QByteArray,std::shared_ptr<const HistoryRouteDescriptor>> historyDescriptorCache_;
    void rebuildHistoryRoutingTables();
    struct QueryExecution;
    std::shared_ptr<QueryExecution> queryExecution_;
    void beginQueryPacket() const;
    ProtocolCondition::Truth queryCondition(const QJsonObject& condition,
        const QHash<QString, Record>& dependencies, const QByteArray& payload) const;
    QByteArray queryPayload(const QByteArray& packet, qsizetype offset) const;
    QByteArray querySourceBytes(const QByteArray& payload, const Record& record, bool* ok) const;
    bool queryParseLogging(bool dynamics) const;
};
