#include <array>
#include "core/TelemetryProtocolAccess.h"
#include "LegacyFrameDecoder.h"
#include "Float32Padding.h"
#include "PacketIdentifierValue.h"
#include "BitFieldCodec.h"
#include "TelemetryProtocolModel.h"
#include "ProtocolJsonCodec.h"

#include <QDateTime>
#include <QElapsedTimer>
#include <QScopeGuard>
#include <QJsonObject>
#include <QJsonArray>
#include <QJsonDocument>
#include <QDebug>
#include <QSet>
#include <algorithm>
#include <bit>
#include <cmath>
#include <cstring>
#include <limits>

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

bool isSignedIntegerType(TelemetryDataType type)
{
    const QString name = ProtocolJsonCodec::dataTypeToString(type);
    return name.startsWith(QStringLiteral("Int"));
}

bool hasExplicitBitRange(const TelemetryDefinition& definition)
{
    return definition.elementCount <= 1
        && (definition.bitWidth > 0
            || definition.semanticType == TelemetrySemanticType::BitField);
}

bool numericMultiBytePayload(const TelemetryDefinition& definition)
{
    const QString type = ProtocolJsonCodec::dataTypeToString(definition.dataType);
    const bool numeric = type.startsWith(QStringLiteral("UInt"))
        || type.startsWith(QStringLiteral("Int"))
        || type.startsWith(QStringLiteral("Float32"))
        || type.startsWith(QStringLiteral("Float64"));
    const qint64 elementLength = definition.elementLength > 0
        ? definition.elementLength
        : definition.elementCount > 1
            ? definition.declaredLength / definition.elementCount
            : definition.declaredLength;
    return numeric && elementLength > 1 && !definition.isDerivedBitField
        && !hasExplicitBitRange(definition);
}

}

void LegacyFrameDecoder::clear()
{
    queryExecution_.reset();
    preparedLayouts_.clear(); directPreparedLayout_ = {};
    routeKeysByGroup_.clear(); legacyFamilyFallbacks_.clear(); canonicalFamilyFallbacks_.clear();
    historyRoutesByToken_.clear();historyRouteTokens_.clear();
    historyDescriptorCache_.clear();
    datagramFraming_ = {};
    routes_.clear();
    canonicalRoutes_.clear();
    directRecords_.clear();
    directConditionDependencies_.clear();
    decodableRecordCount_ = 0;
    lastRouteSelection_ = {};
    lastRouteSelectionValues_ = {};
    canonicalDispatch_.clear();unconditionalCanonical_.clear();canonicalDispatchReady_=false;workProfile_={};
}

QJsonObject LegacyFrameDecoder::lastRouteSelection() const
{
    if(lastRouteSelectionValues_.pending){
        QElapsedTimer timer;timer.start();
        const auto& values=lastRouteSelectionValues_;
        lastRouteSelection_=QJsonObject{{QStringLiteral("path"),values.path},
            {QStringLiteral("trueCandidates"),QJsonArray::fromStringList(values.candidates)},
            {QStringLiteral("remainingCandidates"),QJsonArray::fromStringList(values.remaining)},
            {QStringLiteral("unknownCandidates"),QJsonArray::fromStringList(values.unknown)},
            {QStringLiteral("selectedRoute"),values.selected}};
        lastRouteSelectionValues_.pending=false;
        ++workProfile_.diagnosticMaterializations;
        const auto elapsed = timer.nsecsElapsed();
        workProfile_.diagnosticObjectsNs+=elapsed; workProfile_.diagnostics.record(elapsed);
    }
    return lastRouteSelection_;
}

QJsonArray LegacyFrameDecoder::routeConfiguration() const
{
    QJsonArray result;
    const auto append = [&result](const Route& route, const QString& kind, const QString& name) {
        QJsonArray owned;
        QJsonArray inherited;
        QJsonObject inheritedConditions;
        for (const Record& record : route.records) owned.append(record.telemetryId);
        for (const Record& record : route.fallbackSharedRecords) {
            inherited.append(record.telemetryId);
            if (!record.decodeCondition.isEmpty())
                inheritedConditions.insert(record.telemetryId, record.decodeCondition);
        }
        QStringList broader = route.broaderRouteLabels.values();
        broader.sort();
        result.append(QJsonObject{{QStringLiteral("label"), route.label},
            {QStringLiteral("name"), name},
            {QStringLiteral("kind"), kind}, {QStringLiteral("family"), route.multiplexFamilyKey},
            {QStringLiteral("condition"), route.packetCondition},
            {QStringLiteral("broaderRoutes"), QJsonArray::fromStringList(broader)},
            {QStringLiteral("inheritedRoutes"), QJsonArray::fromStringList(route.inheritedRouteLabels)},
            {QStringLiteral("telemetry"), owned}, {QStringLiteral("inheritedTelemetry"), inherited},
            {QStringLiteral("inheritedConditions"), inheritedConditions},
            {QStringLiteral("sharedFieldProofs"), route.sharedFieldProofs},
            {QStringLiteral("dataLength"), route.dataLength},
            {QStringLiteral("decodeByteStarted"), route.decodeByteStarted}});
    };
    for (const CanonicalRoute& route : canonicalRoutes_) append(route.decode, QStringLiteral("template"), route.name);
    for (const Route& route : routes_) append(route, QStringLiteral("legacy"), route.label);
    return result;
}

void LegacyFrameDecoder::projectHistoryOutputs(const QHash<int, int>& globalToLocal)
{
    queryExecution_.reset();
    decodableRecordCount_ = 0;
    const auto project = [&](QVector<Record>& records, bool count) {
        QVector<Record> retained;
        retained.reserve(qMin(records.size(), globalToLocal.size()));
        for (const Record& record : std::as_const(records)) {
            const auto local = globalToLocal.constFind(record.telemetryIndex);
            if (local == globalToLocal.cend()) continue;
            Record output = record;
            output.telemetryIndex = local.value();
            retained.append(std::move(output));
        }
        records = std::move(retained);
        if (count) decodableRecordCount_ += records.size();
    };
    // Never remove a route because its requested outputs are empty: it may win
    // against a fallback or block an ambiguous/unknown condition selection.
    for (Route& route : routes_) {
        project(route.records, true);
        project(route.fallbackSharedRecords, false);
    }
    for (CanonicalRoute& route : canonicalRoutes_) {
        project(route.decode.records, true);
        project(route.decode.fallbackSharedRecords, false);
    }
    project(directRecords_, true);
    rebuildHistoryRoutingTables();
    lastRouteSelection_ = {};
    lastRouteSelectionValues_ = {};
}

void LegacyFrameDecoder::rebuildHistoryRoutingTables()
{
    preparedLayouts_.clear(); routeKeysByGroup_.clear();
    legacyFamilyFallbacks_.clear(); canonicalFamilyFallbacks_.clear();
    historyRoutesByToken_.clear();historyRouteTokens_.clear();
    historyDescriptorCache_.clear();
    const auto layout = [](const QVector<Record>& records, const QVector<Record>& shared) {
        PreparedLayout result; QSet<int> emitted;
        result.minPhysicalByte = std::numeric_limits<int>::max();
        result.records.reserve(records.size()+shared.size());
        result.shared.reserve(records.size()+shared.size());
        for (qsizetype i=0; i<records.size()+shared.size(); ++i) {
            const bool inherited=i>=records.size();
            const auto& record=inherited?shared.at(i-records.size()):records.at(i);
            result.records.append(&record); result.shared.append(inherited);
            result.recordOrdinals.append(int(i));
            result.hasFieldConditions |= !record.decodeCondition.isEmpty();
            if (!inherited) {
                result.minPhysicalByte=qMin(result.minPhysicalByte,record.minPhysicalByte);
                result.maxPhysicalByte=qMax(result.maxPhysicalByte,record.maxPhysicalByte);
            }
            if (!emitted.contains(record.telemetryIndex)) {
                emitted.insert(record.telemetryIndex); result.observationIndices.append(record.telemetryIndex);
                result.applicable.insert(record.telemetryIndex, TelemetryApplicability::Applicable);
            } else result.uniqueIndices = false;
        }
        return result;
    };
    // Build only after all route vectors have their final storage. Projection
    // also rebuilds these views so no record pointers outlive their owner.
    for (auto it=routes_.cbegin(); it!=routes_.cend(); ++it) {
        const auto& route=it.value();
        const auto token="legacy:"+it.key();
        historyRoutesByToken_.insert(token,&route);historyRouteTokens_.insert(&route,token);
        routeKeysByGroup_[route.groupId].append(it.key());
        preparedLayouts_.insert(&route,layout(route.records,route.fallbackSharedRecords));
        if (!route.hasCondition && !route.multiplexFamilyKey.isEmpty()) {
            const auto existing=legacyFamilyFallbacks_.value(route.multiplexFamilyKey);
            if (!existing || route.fallbackPriority<existing->fallbackPriority)
                legacyFamilyFallbacks_.insert(route.multiplexFamilyKey,&route);
        }
    }
    for (const auto& route:std::as_const(canonicalRoutes_)) {
        const auto token="template:"+route.id;
        historyRoutesByToken_.insert(token,&route.decode);historyRouteTokens_.insert(&route.decode,token);
        preparedLayouts_.insert(&route.decode,layout(route.decode.records,route.decode.fallbackSharedRecords));
        if (!route.decode.hasCondition && !route.decode.multiplexFamilyKey.isEmpty()) {
            const auto existing=canonicalFamilyFallbacks_.value(route.decode.multiplexFamilyKey);
            if (!existing || route.decode.fallbackPriority<existing->decode.fallbackPriority)
                canonicalFamilyFallbacks_.insert(route.decode.multiplexFamilyKey,&route);
        }
    }
    directPreparedLayout_=layout(directRecords_,{});
}

QString LegacyFrameDecoder::routeKey(const QByteArray& groupId, int frameSelector)
{
    return QString::fromLatin1(groupId.toHex()).toUpper()
        + QLatin1Char(':') + QString::number(frameSelector, 16).toUpper();
}

QString LegacyFrameDecoder::satelliteRouteKey(const QByteArray& groupId, int packetIndex)
{
    return QStringLiteral("SATELLITE:") + QString::fromLatin1(groupId.toHex()).toUpper()
        + QLatin1Char(':') + QString::number(packetIndex);
}

void LegacyFrameDecoder::setRecordIdentity(
    Record* record, const TelemetryDefinition& definition)
{
    QStringList sources = TelemetryProtocolAccess::sourceIds(definition);
    sources.sort();
    // Source IDs separate members of a protocol set. With no source IDs, the
    // definitions belong to the standalone protocol of this configuration.
    // Import file locations are diagnostics, not runtime routing identity.
    record->sourceIdentity = sources.isEmpty() ? QStringLiteral("standalone-protocol")
                                              : sources.join(QChar(0x1e));
    if (!definition.originalId.isEmpty()) record->originalIds.append(definition.originalId);
    if (record->originalIds.isEmpty()) record->originalIds.append(definition.id);
    record->semanticName = definition.name.trimmed();
    record->sourceSymbol = definition.sourceSymbol.trimmed();
    record->unit = definition.unit.trimmed();
    record->dataType = definition.dataType;
    record->enumMapping = definition.enumMapping;
    record->declaredLength = definition.declaredLength;
    record->streamBit = definition.streamBit;
    record->declaredBitOffset = definition.bitLsb;
    record->declaredBitWidth = definition.bitWidth;
    record->derivedBitField = definition.isDerivedBitField;
}

QString LegacyFrameDecoder::routeSourceIdentity(const Route& route)
{
    if (!route.protocolSetSourceIds.isEmpty()) {
        QStringList sources = route.protocolSetSourceIds;
        sources.removeDuplicates();
        sources.sort();
        return sources.join(QChar(0x1e));
    }
    if (route.records.isEmpty()) return {};
    const QString source = route.records.first().sourceIdentity;
    if (source.isEmpty()) return {};
    for (const Record& record : route.records) {
        if (record.sourceIdentity != source) return {};
    }
    return source;
}

bool LegacyFrameDecoder::validateChannelSourceMatches(QString* error) const
{
    struct Candidate {
        QString name;
        QString source;
        const Route* route = nullptr;
        QHash<qint64, bool> bits;
        QStringList predicates;
    };
    QVector<Candidate> candidates;
    const auto appendCandidate = [&](const QString& name, const QStringList& sources,
                                     const Route* route, const QVector<CanonicalMatch>& matches) {
        for (const QString& source : sources) {
            Candidate candidate{name, source, route, {}, {}};
            for (const CanonicalMatch& match : matches) {
                candidate.predicates.append(QStringLiteral("起始位 %1、宽度 %2 = 0x%3")
                    .arg(match.startBit).arg(match.width)
                    .arg(QString::fromLatin1(match.expected.toHex().toUpper())));
                QByteArray expected = match.expected;
                if (match.littleEndian) std::reverse(expected.begin(), expected.end());
                const int padding = (8 - match.width % 8) % 8;
                for (int bit = 0; bit < match.width; ++bit) {
                    const qint64 logical = qint64(padding) + bit;
                    const auto byte = quint8(expected.at(logical / 8));
                    candidate.bits.insert(qint64(match.startBit) + bit,
                                          (byte >> (7 - logical % 8)) & 1);
                }
            }
            candidates.append(std::move(candidate));
        }
    };
    const auto splitSources = [](const QString& identity) {
        return identity.split(QChar(0x1e), Qt::SkipEmptyParts);
    };
    for (const CanonicalRoute& route : canonicalRoutes_) {
        appendCandidate(route.name.isEmpty() ? route.id : route.name,
                        splitSources(routeSourceIdentity(route.decode)),
                        &route.decode, route.matches);
    }
    for (const auto& route : routes_) {
        QVector<CanonicalMatch> matches{{0, 16, false, route.groupId}};
        if (!route.satellite && route.groupId.size() == 2
            && quint8(route.groupId.at(0)) == 0x06
            && routeKeysByGroup_.value(route.groupId).size() > 1)
            matches.append({80, 8, false, QByteArray(1, char(route.frameSelector))});
        appendCandidate(route.label, splitSources(routeSourceIdentity(route)), &route,
                        matches);
    }
    QSet<QString> directSources;
    for (const Record& record : directRecords_)
        for (const QString& source : splitSources(record.sourceIdentity))
            directSources.insert(source);
    for (const QString& source : directSources)
        appendCandidate(QStringLiteral("直读字段"), {source}, nullptr, {});

    const auto sameRawField = [](const Route& left, const QString& leftId,
                                  const Route& right, const QString& rightId) {
        const auto l = left.conditionDependencies.constFind(leftId);
        const auto r = right.conditionDependencies.constFind(rightId);
        if (l == left.conditionDependencies.cend() || r == right.conditionDependencies.cend()
            || l->inputKind == InputKind::Float32 || l->inputKind == InputKind::Float64
            || l->inputKind != r->inputKind || l->bitCount != r->bitCount
            || l->elementCount != r->elementCount || l->endianness != r->endianness
            || l->bitNumbering != r->bitNumbering || l->bitOffset != r->bitOffset
            || l->bitWidth != r->bitWidth || l->signedBitField != r->signedBitField
            || l->logicalBitField != r->logicalBitField
            || l->positionsSelectLogicalBits != r->positionsSelectLogicalBits
            || l->positions.size() != r->positions.size()) return false;
        for (int i = 0; i < l->positions.size(); ++i) {
            const auto& a = l->positions.at(i);
            const auto& b = r->positions.at(i);
            if (a.byte + left.decodeByteStarted != b.byte + right.decodeByteStarted
                || a.bit != b.bit) return false;
        }
        return true;
    };
    const auto disjointCriteria = [&](const QJsonObject& left, const Route& leftRoute,
                                       const QJsonObject& right, const Route& rightRoute) {
        const QString leftValue = left.value(QStringLiteral("value")).toString();
        const QString rightValue = right.value(QStringLiteral("value")).toString();
        const auto isInteger = [](const QString& value) {
            bool signedOk = false, unsignedOk = false;
            value.toLongLong(&signedOk); value.toULongLong(&unsignedOk);
            return signedOk || unsignedOk;
        };
        if (!isInteger(leftValue) || !isInteger(rightValue)
            || !sameRawField(leftRoute, left.value(QStringLiteral("telemetryId")).toString(),
                             rightRoute, right.value(QStringLiteral("telemetryId")).toString()))
            return false;
        const auto evaluate = [](const QJsonObject& criterion, const QString& raw) {
            return ProtocolCondition::evaluateNormalized(
                criterion, [&](const QString&) { return raw; }, {});
        };
        const QString leftOperator = left.value(QStringLiteral("operator")).toString();
        const QString rightOperator = right.value(QStringLiteral("operator")).toString();
        if (leftOperator == QStringLiteral("="))
            return evaluate(right, leftValue) == ProtocolCondition::Truth::False;
        if (rightOperator == QStringLiteral("="))
            return evaluate(left, rightValue) == ProtocolCondition::Truth::False;
        const auto upperBeforeLower = [&](const QString& upperOperator,
                                           const QString& upper,
                                           const QString& lowerOperator,
                                           QJsonObject lower) {
            if (!upperOperator.startsWith(QLatin1Char('<'))
                || !lowerOperator.startsWith(QLatin1Char('>'))) return false;
            const bool separated = upperOperator == QStringLiteral("<=")
                && lowerOperator == QStringLiteral(">=");
            lower.insert(QStringLiteral("operator"),
                         separated ? QStringLiteral("<") : QStringLiteral("<="));
            return evaluate(lower, upper) == ProtocolCondition::Truth::True;
        };
        return upperBeforeLower(leftOperator, leftValue, rightOperator, right)
            || upperBeforeLower(rightOperator, rightValue, leftOperator, left);
    };
    const auto disjointConditions = [&](auto&& self, const QJsonObject& left,
                                        const Route& leftRoute, const QJsonObject& right,
                                        const Route& rightRoute) -> bool {
        if (left.isEmpty() || right.isEmpty()) return false;
        const auto children = left.value(QStringLiteral("children")).toArray();
        if (!children.isEmpty()) {
            const bool all = left.value(QStringLiteral("kind")).toString()
                == QStringLiteral("all");
            for (const auto& child : children)
                if (self(self, child.toObject(), leftRoute, right, rightRoute) == all)
                    return all;
            return !all;
        }
        if (!right.value(QStringLiteral("children")).toArray().isEmpty())
            return self(self, right, rightRoute, left, leftRoute);
        return disjointCriteria(left, leftRoute, right, rightRoute);
    };
    const auto describe = [](const Candidate& candidate) {
        QStringList conditions = candidate.predicates;
        if (candidate.route && !candidate.route->packetCondition.isEmpty())
            conditions.append(ProtocolCondition::summary(candidate.route->packetCondition));
        return conditions.isEmpty() ? QStringLiteral("无固定匹配条件")
                                    : conditions.join(QStringLiteral("；"));
    };
    for (qsizetype i = 0; i < candidates.size(); ++i) {
        const auto& left = candidates.at(i);
        for (qsizetype j = i + 1; j < candidates.size(); ++j) {
            const auto& right = candidates.at(j);
            if (left.source == right.source) continue;
            bool separated = false;
            for (auto bit = left.bits.cbegin(); bit != left.bits.cend(); ++bit) {
                const auto other = right.bits.constFind(bit.key());
                if (other != right.bits.cend() && other.value() != bit.value()) {
                    separated = true;
                    break;
                }
            }
            if (separated || (left.route && right.route
                && disjointConditions(disjointConditions,
                    left.route->packetCondition, *left.route,
                    right.route->packetCondition, *right.route))) continue;
            return fail(error, QStringLiteral(
                "来源 %1 的 %2（%3）与来源 %4 的 %5（%6）存在重叠的报文匹配条件。")
                .arg(left.source, left.name, describe(left),
                     right.source, right.name, describe(right)));
        }
    }
    if (error) error->clear();
    return true;
}

bool LegacyFrameDecoder::sharedRecordMatches(
    const Record& fallback, int fallbackOffset, const Record& variant, int variantOffset)
{
    if (fallback.sourceIdentity.isEmpty() || fallback.sourceIdentity != variant.sourceIdentity
        || fallback.dataType != variant.dataType || fallback.inputKind != variant.inputKind
        || fallback.declaredLength != variant.declaredLength
        || fallback.bitCount != variant.bitCount
        || fallback.floatLowPaddingBits != variant.floatLowPaddingBits
        || fallback.elementCount != variant.elementCount
        || fallback.elementLength != variant.elementLength
        || fallback.logicalBitField != variant.logicalBitField
        || fallback.positionsSelectLogicalBits != variant.positionsSelectLogicalBits
        || fallback.signedBitField != variant.signedBitField
        || fallback.bitOffset != variant.bitOffset || fallback.bitWidth != variant.bitWidth
        || fallback.endianness != variant.endianness
        || fallback.bitNumbering != variant.bitNumbering
        || fallback.streamBit != variant.streamBit
        || fallback.declaredBitOffset != variant.declaredBitOffset
        || fallback.declaredBitWidth != variant.declaredBitWidth
        || fallback.derivedBitField != variant.derivedBitField
        || fallback.positions.size() != variant.positions.size()
        || fallback.unit != variant.unit) return false;
    // Compare the ordered physical byte/bit footprint in the original packet,
    // not just the first payload offset or an ID-derived bit-field parent.
    for (int i = 0; i < fallback.positions.size(); ++i) {
        const Position& left = fallback.positions.at(i);
        const Position& right = variant.positions.at(i);
        if (left.byte + fallbackOffset != right.byte + variantOffset
            || left.bit != right.bit) return false;
    }
    if (!fallback.semanticName.isEmpty() && !variant.semanticName.isEmpty()
        && fallback.semanticName != variant.semanticName) return false;
    for (const QString& id : fallback.originalIds) {
        if (!id.isEmpty() && variant.originalIds.contains(id)) return true;
    }
    // Imported multiplex fields often have packet-qualified codes. Do not
    // strip suffixes: require an exact name plus a common symbol, or symbols
    // that merely repeat each record's own original code.
    if (fallback.semanticName.isEmpty() || fallback.semanticName != variant.semanticName)
        return false;
    if (!fallback.sourceSymbol.isEmpty() && fallback.sourceSymbol == variant.sourceSymbol)
        return true;
    return (fallback.sourceSymbol.isEmpty() || fallback.originalIds.contains(fallback.sourceSymbol))
        && (variant.sourceSymbol.isEmpty() || variant.originalIds.contains(variant.sourceSymbol));
}

QSet<qint64> LegacyFrameDecoder::physicalBits(const Record& record, int payloadOffset)
{
    QSet<qint64> result;
    if (record.logicalBitField && !record.positionsSelectLogicalBits) {
        QVector<int> bytes;
        for (const Position& position : record.positions)
            if (!bytes.contains(position.byte)) bytes.append(position.byte);
        std::sort(bytes.begin(), bytes.end());
        const int shift = record.bitNumbering == BitNumbering::MSB0
            ? bytes.size() * 8 - record.bitOffset - record.bitWidth : record.bitOffset;
        for (int bit = shift; bit < shift + record.bitWidth; ++bit) {
            const int byte = record.endianness == Endianness::BigEndian
                ? bytes.size() - 1 - bit / 8 : bit / 8;
            if (byte >= 0 && byte < bytes.size())
                result.insert(qint64(bytes.at(byte) + payloadOffset) * 8 + bit % 8);
        }
    } else {
        for (const Position& position : record.positions) {
            if (position.bit >= 0)
                result.insert(qint64(position.byte + payloadOffset) * 8 + position.bit);
            else for (int bit = 0; bit < 8; ++bit)
                result.insert(qint64(position.byte + payloadOffset) * 8 + bit);
        }
    }
    return result;
}

bool LegacyFrameDecoder::sharedFieldConflicts(const Record& record, const Route& source,
                                              const Route& selected)
{
    const QSet<qint64> bits = physicalBits(record, source.decodeByteStarted);
    for (const Record& own : selected.records) {
        if (!bits.intersects(physicalBits(own, selected.decodeByteStarted))) continue;
        if (!sharedRecordMatches(record, source.decodeByteStarted, own,
                                 selected.decodeByteStarted)) return true;
    }
    return false;
}

void LegacyFrameDecoder::configureSharedAliases(const QVector<Route*>& family)
{
    Route* fallback = nullptr;
    int fallbackCount = 0;
    for (Route* route : family) {
        if (route->hasCondition) continue;
        if (!fallback || route->fallbackPriority < fallback->fallbackPriority) {
            fallback = route;
            fallbackCount = 1;
        } else if (route->fallbackPriority == fallback->fallbackPriority) ++fallbackCount;
    }
    if (!fallback || fallback->fallbackPriority < 0 || fallbackCount != 1) return;

    const auto uniqueEquivalent = [](const Record& target, const Route& source,
                                      const Route& other) -> const Record* {
        const Record* match = nullptr;
        int count = 0;
        for (const Record& candidate : other.records) {
            if (!sharedRecordMatches(target, source.decodeByteStarted,
                                     candidate, other.decodeByteStarted)) continue;
            match = &candidate;
            ++count;
        }
        if (count != 1) return nullptr;
        int reverse = 0;
        for (const Record& candidate : source.records)
            if (sharedRecordMatches(candidate, source.decodeByteStarted,
                                    *match, other.decodeByteStarted)) ++reverse;
        return reverse == 1 ? match : nullptr;
    };

    for (Route* selected : family) {
        if (!selected->hasCondition) continue;
        QSet<int> indices;
        for (const Record& record : selected->records) indices.insert(record.telemetryIndex);
        for (const Route* source : family) {
            // Condition inclusion establishes selection priority only. A broader
            // packet contributes a field only when the selected view declares it.
            if (source != fallback && !selected->broaderRouteLabels.contains(source->label)) continue;
            for (const Record& target : source->records) {
                if (indices.contains(target.telemetryIndex)
                    || sharedFieldConflicts(target, *source, *selected)) continue;
                const Record* selectedMatch = uniqueEquivalent(target, *source, *selected);
                const Route* witness = nullptr;
                if (!selectedMatch && source == fallback) {
                    for (const Route* peer : family) {
                        if (peer == fallback || peer->hasCondition) continue;
                        const Record* peerMatch = uniqueEquivalent(target, *fallback, *peer);
                        if (!peerMatch || !peerMatch->decodeCondition.isEmpty()
                            || target.scale != peerMatch->scale || target.bias != peerMatch->bias
                            || target.enumMapping != peerMatch->enumMapping
                            || sharedFieldConflicts(target, *fallback, *peer)) continue;
                        if (!witness || peer->fallbackPriority < witness->fallbackPriority) witness = peer;
                    }
                }
                if (!selectedMatch && !witness) continue;
                Record alias = target; // Decode each target from bytes with its own condition.
                for (Position& position : alias.positions)
                    position.byte += source->decodeByteStarted - selected->decodeByteStarted;
                selected->fallbackSharedRecords.append(std::move(alias));
                indices.insert(target.telemetryIndex);
                selected->sharedFieldProofs.append(QJsonObject{
                    {QStringLiteral("telemetryId"), target.telemetryId},
                    {QStringLiteral("sourceRoute"), source->label},
                    {QStringLiteral("proof"), selectedMatch ? QStringLiteral("selected_field_intersection")
                                                           : QStringLiteral("unconditional_peer_witness")},
                    {QStringLiteral("witnessRoute"), selectedMatch ? selected->label : witness->label},
                    {QStringLiteral("witnessTelemetryId"), selectedMatch ? selectedMatch->telemetryId
                        : uniqueEquivalent(target, *source, *witness)->telemetryId}});
                if (!selected->inheritedRouteLabels.contains(source->label))
                    selected->inheritedRouteLabels.append(source->label);
            }
        }
        selected->sharedFallbackLabel = fallback->label;
    }
}

void LegacyFrameDecoder::configureRouteSpecificity(const QVector<Route*>& family)
{
    QHash<QString, QString> fieldKeys;
    QSet<QString> ambiguousIds;
    for (const Route* route : family) {
        for (auto it = route->conditionDependencies.cbegin();
             it != route->conditionDependencies.cend(); ++it) {
            const Record& record = it.value();
            QJsonArray positions;
            for (const Position& position : record.positions)
                positions.append(QJsonArray{position.byte + route->decodeByteStarted, position.bit});
            QJsonObject enums;
            for (auto value = record.enumMapping.cbegin(); value != record.enumMapping.cend(); ++value)
                enums.insert(QString::number(value.key()), value.value());
            const QJsonObject physical{{QStringLiteral("source"), record.sourceIdentity},
                {QStringLiteral("positions"), positions}, {QStringLiteral("bits"), record.bitCount},
                {QStringLiteral("input"), static_cast<int>(record.inputKind)},
                {QStringLiteral("floatLowPaddingBits"), record.floatLowPaddingBits},
                {QStringLiteral("dataType"), static_cast<int>(record.dataType)},
                {QStringLiteral("logical"), record.logicalBitField},
                {QStringLiteral("selectedBits"), record.positionsSelectLogicalBits},
                {QStringLiteral("signed"), record.signedBitField},
                {QStringLiteral("bitOffset"), record.bitOffset}, {QStringLiteral("bitWidth"), record.bitWidth},
                {QStringLiteral("endianness"), static_cast<int>(record.endianness)},
                {QStringLiteral("bitNumbering"), static_cast<int>(record.bitNumbering)},
                {QStringLiteral("elementCount"), record.elementCount},
                {QStringLiteral("elementLength"), record.elementLength}, {QStringLiteral("enums"), enums}};
            const QString key = QString::fromUtf8(QJsonDocument(physical).toJson(QJsonDocument::Compact));
            if (fieldKeys.contains(it.key()) && fieldKeys.value(it.key()) != key)
                ambiguousIds.insert(it.key());
            else fieldKeys.insert(it.key(), key);
        }
    }
    const auto fieldKey = [&fieldKeys, &ambiguousIds](const QString& id) {
        return ambiguousIds.contains(id) ? QString{} : fieldKeys.value(id);
    };
    for (Route* child : family) {
        if (!child->hasCondition) continue;
        for (const Route* parent : family) {
            if (!parent->hasCondition || parent == child) continue;
            if (ProtocolCondition::implies(child->packetCondition, parent->packetCondition, fieldKey)
                && !ProtocolCondition::implies(parent->packetCondition, child->packetCondition, fieldKey))
                child->broaderRouteLabels.insert(parent->label);
        }
    }

}

QSet<QString> LegacyFrameDecoder::conditionTelemetryIds(const QJsonObject& condition)
{
    QSet<QString> ids;
    const auto visit = [&ids](const auto& self, const QJsonObject& node) -> void {
        if (node.value(QStringLiteral("kind")).toString()
                == QStringLiteral("criterion")) {
            const QString id = node.value(QStringLiteral("telemetryId")).toString().trimmed();
            if (!id.isEmpty()) ids.insert(id);
            return;
        }
        for (const QJsonValue& child : node.value(QStringLiteral("children")).toArray())
            self(self, child.toObject());
    };
    if (!condition.isEmpty()) visit(visit, condition);
    return ids;
}

QString LegacyFrameDecoder::conditionRawValue(const QByteArray& payload, const Record& record)
{
    if (record.elementCount != 1 || record.bitCount <= 0 || record.bitCount > 64)
        return {};
    bool ok = false;
    quint64 raw = extractBits(payload, record, &ok);
    if (!ok) return {};
    if (record.logicalBitField && !record.positionsSelectLogicalBits) {
        const QByteArray rawBytes = sourceBytes(payload, record, &ok);
        if (!ok || !BitFieldCodec::extract(rawBytes, record.endianness,
                                           record.bitNumbering, record.bitOffset,
                                           record.bitWidth, &raw, nullptr))
            return {};
    }
    const int logicalWidth = record.positionsSelectLogicalBits
        ? record.bitCount : record.bitWidth;
    if (record.inputKind == InputKind::Float32
        || record.inputKind == InputKind::Float64) {
        const double value = inputValue(raw, record);
        if (!std::isfinite(value)) return {};
        return QString::number(value, 'g', 17);
    }
    if (record.logicalBitField && record.signedBitField) {
        if (logicalWidth <= 0 || logicalWidth > 64) return {};
        return QString::number(BitFieldCodec::signExtend(raw, logicalWidth));
    }
    if (record.inputKind == InputKind::SignedInteger)
        return QString::number(BitFieldCodec::signExtend(raw, record.bitCount));
    return QString::number(raw);
}

ProtocolCondition::Truth LegacyFrameDecoder::evaluateCondition(
    const QJsonObject& condition, const QHash<QString, Record>& dependencies,
    const QByteArray& payload)
{
    if (condition.isEmpty()) return ProtocolCondition::Truth::True;
    const auto rawResolver = [&dependencies, &payload](const QString& telemetryId) {
        const auto found = dependencies.constFind(telemetryId);
        return found == dependencies.cend()
            ? QString{} : conditionRawValue(payload, found.value());
    };
    const auto enumLabelResolver = [&dependencies](const QString& telemetryId,
                                                   const QString& rawValue)
        -> std::optional<QString> {
        const auto found = dependencies.constFind(telemetryId);
        if (found == dependencies.cend() || found->enumMapping.isEmpty()) return std::nullopt;
        bool ok = false;
        const qint64 raw = rawValue.toLongLong(&ok, 10);
        if (!ok) return std::nullopt;
        const auto label = found->enumMapping.constFind(raw);
        if (label == found->enumMapping.cend()) return std::nullopt;
        return label.value();
    };
    return ProtocolCondition::evaluateNormalized(condition, rawResolver, enumLabelResolver);
}

void LegacyFrameDecoder::configureConditionDependencies(const QVector<Route*>& family)
{
    struct Candidate
    {
        const Route* route = nullptr;
        const Record* record = nullptr;
    };
    QHash<QString, QVector<Candidate>> candidatesById;
    for (const Route* route : family) {
        for (const Record& record : route->records) {
            if (!record.telemetryId.isEmpty())
                candidatesById[record.telemetryId].append({route, &record});
        }
    }

    const Route* fallback = nullptr;
    int fallbackCount = 0;
    for (const Route* route : family) {
        if (route->hasCondition) continue;
        if (!fallback || route->fallbackPriority < fallback->fallbackPriority) {
            fallback = route;
            fallbackCount = 1;
        } else if (route->fallbackPriority == fallback->fallbackPriority) {
            ++fallbackCount;
        }
    }
    if (fallbackCount != 1) fallback = nullptr;

    const auto sameRawField = [](const Candidate& left, const Candidate& right) {
        const Record& a = *left.record;
        const Record& b = *right.record;
        if (a.inputKind != b.inputKind || a.logicalBitField != b.logicalBitField
            || a.positionsSelectLogicalBits != b.positionsSelectLogicalBits
            || a.signedBitField != b.signedBitField || a.bitCount != b.bitCount
            || a.floatLowPaddingBits != b.floatLowPaddingBits
            || a.bitOffset != b.bitOffset || a.bitWidth != b.bitWidth
            || a.endianness != b.endianness || a.bitNumbering != b.bitNumbering
            || a.elementCount != b.elementCount || a.elementLength != b.elementLength
            || a.enumMapping != b.enumMapping || a.positions.size() != b.positions.size())
            return false;
        for (int index = 0; index < a.positions.size(); ++index) {
            const Position& ap = a.positions.at(index);
            const Position& bp = b.positions.at(index);
            if (ap.byte + left.route->decodeByteStarted
                    != bp.byte + right.route->decodeByteStarted
                || ap.bit != bp.bit) return false;
        }
        return true;
    };

    for (Route* consumer : family) {
        QSet<QString> requiredIds = conditionTelemetryIds(consumer->packetCondition);
        for (const Record& record : consumer->records)
            requiredIds.unite(conditionTelemetryIds(record.decodeCondition));
        // A shared fallback alias retains the target's own condition and may
        // therefore introduce dependencies that are absent from the variant.
        for (const Record& record : consumer->fallbackSharedRecords)
            requiredIds.unite(conditionTelemetryIds(record.decodeCondition));
        for (const QString& id : std::as_const(requiredIds)) {
            const QVector<Candidate> candidates = candidatesById.value(id);
            QVector<Candidate> local;
            for (const Candidate& candidate : candidates)
                if (candidate.route == consumer) local.append(candidate);
            Candidate chosen;
            if (local.size() == 1) {
                chosen = local.first();
            } else if (local.isEmpty() && fallback) {
                QVector<Candidate> fallbackCandidates;
                for (const Candidate& candidate : candidates)
                    if (candidate.route == fallback) fallbackCandidates.append(candidate);
                if (fallbackCandidates.size() == 1) chosen = fallbackCandidates.first();
            }
            if (!chosen.record && !candidates.isEmpty()) {
                QVector<Candidate> uniqueFields;
                for (const Candidate& candidate : candidates) {
                    const bool seen = std::any_of(uniqueFields.cbegin(), uniqueFields.cend(),
                        [&sameRawField, &candidate](const Candidate& existing) {
                            return sameRawField(existing, candidate);
                        });
                    if (!seen) uniqueFields.append(candidate);
                }
                if (uniqueFields.size() == 1) chosen = uniqueFields.first();
            }
            if (!chosen.record) continue;
            Record dependency = *chosen.record;
            const int byteAdjustment = chosen.route->decodeByteStarted
                - consumer->decodeByteStarted;
            for (Position& position : dependency.positions) position.byte += byteAdjustment;
            consumer->conditionDependencies.insert(id, std::move(dependency));
        }
    }
}

bool LegacyFrameDecoder::configure(const QVector<TelemetryDefinition>& definitions, QString* error)
{
    QVector<int> telemetryIndices;
    telemetryIndices.reserve(definitions.size());
    for (int index = 0; index < definitions.size(); ++index)
        telemetryIndices.append(index);
    return configure(definitions, telemetryIndices, QJsonObject{}, error);
}

bool LegacyFrameDecoder::configure(const QVector<TelemetryDefinition>& definitions,
                                   const QVector<int>& telemetryIndices, QString* error)
{
    return configure(definitions, telemetryIndices, QJsonObject{}, error);
}

bool LegacyFrameDecoder::configure(const QVector<TelemetryDefinition>& definitions,
                                   const QVector<int>& telemetryIndices,
                                   const QJsonObject& telemetryModel, QString* error)
{
    datagramFraming_.configure(telemetryModel);
    if (telemetryIndices.size() != definitions.size())
        return fail(error, QStringLiteral("遥测定义与全局索引数量不一致。"));
    QVector<QJsonObject> telemetryConditions;
    telemetryConditions.reserve(definitions.size());
    for (const TelemetryDefinition& definition : definitions) {
        const bool hasFloatPaddingMode = !definition.rawFloatPaddingMode.isEmpty();
        const qint64 floatElementLength = definition.elementLength > 0
            ? definition.elementLength : definition.elementCount > 1
                ? definition.declaredLength / definition.elementCount
                : definition.declaredLength;
        const bool paddedFloat32 = Float32Padding::matchesDefinition(definition);
        if (hasFloatPaddingMode && !paddedFloat32)
            return fail(error, QStringLiteral("遥测 %1 的 rawFloatPaddingMode 与 Float32 短字段位宽或物理覆盖长度不匹配。")
                .arg(definition.id));
        const bool scalarFloat = definition.dataType == TelemetryDataType::Float32
            && definition.elementCount == 1 && !definition.isDerivedBitField
            && definition.semanticType != TelemetrySemanticType::BitField;
        if (scalarFloat && floatElementLength != 4 && !paddedFloat32)
            return fail(error, QStringLiteral("遥测 %1 的 Float32 必须占用 4 字节，或使用有效的短字段零扩展模式。")
                .arg(definition.id));
        QJsonObject normalized;
        QString conditionError;
        if (!ProtocolCondition::normalize(definition.decodeCondition, &normalized,
                                          &conditionError))
            return fail(error, QStringLiteral("遥测 %1 的 decodeCondition 无效：%2")
                .arg(definition.id, conditionError));
        telemetryConditions.append(std::move(normalized));
    }
    QHash<QString, Route> routes;
    QVector<Record> directRecords;
    QVector<CanonicalRoute> canonicalRoutes;
    const QJsonArray packets = telemetryModel.value(QStringLiteral("packets")).toArray();
    const auto packetKey = [](const QString& sourceId, const QString& name) {
        return sourceId + QChar(0x1f) + name;
    };
    QHash<QString, QString> packetOrders;
    for (const QJsonValue& value : packets) {
        const QJsonObject packet = value.toObject();
        const QString name = packet.value(QStringLiteral("name")).toString();
        if (name.isEmpty()) continue;
        const QString order = packet.value(QStringLiteral("byte_order")).toString();
        if (order != QStringLiteral("big") && order != QStringLiteral("little")) continue;
        const QJsonArray sourceIds = packet.value(
            QStringLiteral("protocolSetSourceIds")).toArray();
        if (sourceIds.isEmpty()) packetOrders.insert(packetKey({}, name), order);
        else for (const QJsonValue& sourceId : sourceIds)
            packetOrders.insert(packetKey(sourceId.toString(), name), order);
    }
    const auto selectedEndianness = [&](const TelemetryDefinition& definition,
                                         const TelemetryPacketRoute* packet) {
        if (!numericMultiBytePayload(definition)) return definition.endianness;
        if (definition.payloadByteOrderOverride.has_value())
            return *definition.payloadByteOrderOverride;
        if (packet) {
            if (packet->byteOrder == TelemetryPacketByteOrder::Inherit) return definition.endianness;
            return packet->byteOrder == TelemetryPacketByteOrder::LittleEndian
                ? Endianness::LittleEndian : Endianness::BigEndian;
        }
        const auto sources = TelemetryProtocolAccess::sourceIds(definition);
        for (const auto& name : TelemetryProtocolAccess::packetNames(definition)) {
            QString order;
            for (const auto& source : sources) {
                order = packetOrders.value(packetKey(source, name));
                if (!order.isEmpty()) break;
            }
            if (order.isEmpty()) order = packetOrders.value(packetKey({}, name));
            if (order == QStringLiteral("little")) return Endianness::LittleEndian;
            if (order == QStringLiteral("big")) return Endianness::BigEndian;
        }
        return definition.endianness;
    };
    // XML adapters resolve position order once. Runtime records consume the
    // canonical field layout and never consult raw XML attributes.
    const auto makeRecord = [&](int index, const TelemetryPacketRoute* packet) {
        const auto& definition = definitions.at(index);
        const bool scalarRawFloat32 = definition.dataType == TelemetryDataType::Float32
            && definition.elementCount == 1 && !definition.isDerived
            && !definition.isDerivedBitField;
        const bool paddedFloat32 = definition.dataType == TelemetryDataType::Float32
            && scalarRawFloat32
            && definition.rawFloatPaddingMode == QStringLiteral("zero_extend_high_bits");
        const bool paddedShortFloat32 = definition.dataType == TelemetryDataType::Float32
            && Float32Padding::isShortMode(definition.rawFloatPaddingMode);
        const int logicalFloat32Width = paddedFloat32
            ? Float32Padding::effectiveBitWidth(definition.rawFloatPaddingMode,
                definition.declaredLength, definition.bitWidth)
            : definition.bitWidth;
        const bool standaloneBitField = hasExplicitBitRange(definition)
            && !definition.isDerivedBitField && !paddedShortFloat32;
        InputKind kind = InputKind::UnsignedInteger;
        switch (definition.dataType) {
        case TelemetryDataType::Int8: case TelemetryDataType::Int16:
        case TelemetryDataType::Int32: case TelemetryDataType::Int64:
        case TelemetryDataType::Int8Array: case TelemetryDataType::Int16Array:
        case TelemetryDataType::Int32Array: kind = InputKind::SignedInteger; break;
        case TelemetryDataType::Float32: case TelemetryDataType::Float32Array:
            kind = InputKind::Float32; break;
        case TelemetryDataType::Float64: case TelemetryDataType::Float64Array:
            kind = InputKind::Float64; break;
        default: break;
        }
        const bool fullFloat = (definition.dataType == TelemetryDataType::Float32
            && ((definition.bitWidth == 32 && definition.streamBit == 7)
                || paddedShortFloat32))
            || (definition.dataType == TelemetryDataType::Float64
                && definition.bitWidth == 64 && definition.streamBit == 7);
        if ((standaloneBitField || definition.isDerivedBitField) && !fullFloat)
            kind = isSignedIntegerType(definition.dataType)
                ? InputKind::SignedInteger : InputKind::UnsignedInteger;
        const qint64 standaloneLength = (standaloneBitField || paddedFloat32)
                && definition.bitWidth > 0
            ? (paddedFloat32
                ? Float32Padding::physicalBytesForRange(definition.bitWidth, definition.streamBit)
                : qMax(1, (definition.bitWidth + 14 - definition.streamBit) / 8))
            : definition.declaredLength;
        const qint64 sourceLength = definition.isDerivedBitField
            ? qMax(definition.declaredLength, qint64((definition.bitLsb + definition.bitWidth + 7) / 8))
            : standaloneBitField ? qMax(definition.declaredLength, standaloneLength)
                                 : definition.declaredLength;
        QVector<Position> positions;
        int bits = 0;
        const Endianness valueEndianness = selectedEndianness(definition, packet);
        if (!definition.positions.isEmpty()) {
            for (const auto& position : definition.positions) {
                positions.append({static_cast<int>(position.byteOffset), position.bit});
                bits += position.bit < 0 ? 8 : 1;
            }
            if (numericMultiBytePayload(definition) && definition.elementCount <= 1
                && valueEndianness != definition.endianness
                && std::all_of(positions.cbegin(), positions.cend(),
                    [](const Position& position) { return position.bit < 0; }))
                std::reverse(positions.begin(), positions.end());
        } else {
            for (int offset = 0; offset < sourceLength; ++offset)
                positions.append({static_cast<int>(definition.streamPosition) + offset, -1});
            if (definition.elementCount <= 1 && sourceLength <= 8
                && valueEndianness == Endianness::LittleEndian)
                std::reverse(positions.begin(), positions.end());
            bits = static_cast<int>(qMin<qint64>(sourceLength * 8, 64));
        }
        Record record{telemetryIndices.at(index), std::move(positions), bits, kind};
        if (Float32Padding::isLowMode(definition.rawFloatPaddingMode))
            record.floatLowPaddingBits = 32 - bits;
        record.logicalBitField = definition.isDerivedBitField || standaloneBitField
            || paddedFloat32;
        record.positionsSelectLogicalBits = record.logicalBitField && !definition.positions.isEmpty()
            && (standaloneBitField || bits == logicalFloat32Width);
        // A short Float32 is a raw IEEE-754 bit pattern. A legacy signed-bit
        // marker must not turn its selected bits into a signed integer first.
        record.signedBitField = !scalarRawFloat32 && (definition.bitFieldSigned
            || (record.logicalBitField && isSignedIntegerType(definition.dataType)));
        record.bitOffset = (standaloneBitField || paddedFloat32)
            ? static_cast<int>(sourceLength * 8 - 7 + definition.streamBit
                - (paddedFloat32 ? logicalFloat32Width : definition.bitWidth))
            : definition.bitLsb;
        record.bitWidth = record.positionsSelectLogicalBits ? bits : logicalFloat32Width;
        record.endianness = valueEndianness;
        record.bitNumbering = definition.bitNumbering;
        record.telemetryId = definition.id;
        record.inputType = ProtocolJsonCodec::dataTypeToString(definition.dataType);
        record.byteOrder = valueEndianness == Endianness::LittleEndian
            ? QStringLiteral("LittleEndian") : QStringLiteral("BigEndian");
        record.scale = definition.scale.value_or(1.0);
        record.bias = definition.bias;
        record.elementCount = definition.elementCount;
        record.elementLength = definition.elementLength > 0 ? static_cast<int>(definition.elementLength)
            : definition.elementCount > 1 ? static_cast<int>(definition.declaredLength / definition.elementCount) : -1;
        setRecordIdentity(&record, definition);
        record.decodeCondition = telemetryConditions.at(index);
        return record;
    };
    int recordCount = 0;
    for (int index = 0; index < definitions.size(); ++index) {
        const auto& definition = definitions.at(index);
        if (telemetryIndices.at(index) < 0)
            return fail(error, QStringLiteral("遥测定义的全局索引不能为负数。"));
        if (!definition.enabled || definition.isDerived || definition.streamPosition < 0 || definition.declaredLength <= 0
            || (definition.elementCount <= 1 && definition.declaredLength > 8
                && definition.bitWidth <= 0 && definition.positions.isEmpty())) continue;
        if (definition.packetBindings.isEmpty()) {
            directRecords.append(makeRecord(index, nullptr));
            ++recordCount;
            continue;
        }
        QSet<QString> addedRoutes;
        for (const auto& binding : definition.packetBindings) {
            TelemetryPacketRoute resolved;
            const auto* packet = binding.resolvedPacket.get();
            if (!packet) {
                if (!TelemetryProtocolModel::resolvePacket(telemetryModel, binding.packetId, &resolved, error))
                    return false;
                packet = &resolved;
            }
            if (packet->kind == TelemetryPacketRouteKind::HeaderMatch) {
                // A packet label without a header template is still a direct
                // raw-stream field; binding it must not disable decoding.
                if (packet->templateId.isEmpty() && !addedRoutes.contains(QStringLiteral("direct"))) {
                    addedRoutes.insert(QStringLiteral("direct"));
                    directRecords.append(makeRecord(index,packet));
                    ++recordCount;
                }
                continue;
            }
            const bool satelliteRoute = packet->kind == TelemetryPacketRouteKind::SatellitePacket;
            const int selector = packet->selectorValue;
            if (packet->groupId.size() != 2 || selector < 0 || selector > 255)
                return fail(error, QStringLiteral("分包 %1 的路由标识无效。").arg(packet->id));
            const QString key = satelliteRoute
                ? satelliteRouteKey(packet->groupId, selector) : routeKey(packet->groupId, selector);
            if (addedRoutes.contains(key)) continue;
            addedRoutes.insert(key);
            Route& route = routes[key];
            if (!binding.sourceId.isEmpty()) {
                route.protocolSetSourceId = binding.sourceId;
                if (!route.protocolSetSourceIds.contains(binding.sourceId))
                    route.protocolSetSourceIds.append(binding.sourceId);
            }
            route.label = key;
            route.groupId = packet->groupId;
            route.frameSelector = selector;
            route.fallbackPriority = selector;
            route.satellite = satelliteRoute;
            route.dataLength = packet->dataLength;
            route.decodeByteStarted = packet->payloadStartByte;
            if (!packet->condition.isEmpty()) {
                QJsonObject normalized;
                QString conditionError;
                if (!ProtocolCondition::normalize(packet->condition, &normalized, &conditionError))
                    return fail(error, QStringLiteral("分包 %1 的条件无效：%2").arg(packet->name, conditionError));
                if (!route.packetCondition.isEmpty() && route.packetCondition != normalized)
                    return fail(error, QStringLiteral("分包 %1 的条件定义不一致。").arg(packet->name));
                route.packetCondition = normalized;
                route.hasCondition = true;
            }
            route.records.append(makeRecord(index, packet));
            ++recordCount;
        }
    }
    const QJsonArray templates = telemetryModel.value(QStringLiteral("templates")).toArray();
    QHash<QString, QJsonObject> templatesById;
    for (const QJsonValue& value : templates) {
        const QJsonObject item = value.toObject();
        templatesById.insert(item.value(QStringLiteral("id")).toString(), item);
    }
    for (const QJsonValue& value : packets) {
        const QJsonObject packet = value.toObject();
        const QJsonObject packetTemplate = templatesById.value(
            packet.value(QStringLiteral("templateId")).toString());
        if (packetTemplate.isEmpty()) continue;
        const QJsonArray packetSourceIds = packet.value(
            QStringLiteral("protocolSetSourceIds")).toArray();
        CanonicalRoute canonical;
        canonical.id = packet.value(QStringLiteral("id")).toString();
        canonical.name = packet.value(QStringLiteral("name")).toString();
        canonical.templateId = packet.value(QStringLiteral("templateId")).toString();
        canonical.decode.label = canonical.id;
        canonical.decode.fallbackPriority = canonicalRoutes.size();
        const QJsonObject payload = packetTemplate.value(QStringLiteral("payload")).toObject();
        canonical.payloadOffsetBit = payload.value(QStringLiteral("offsetBit")).toInt();
        if (canonical.payloadOffsetBit < 0 || canonical.payloadOffsetBit % 8 != 0)
            return fail(error, QStringLiteral("PacketTemplate %1 的 Payload offset 必须按字节对齐。")
                .arg(packet.value(QStringLiteral("templateId")).toString()));
        QHash<QString, QJsonObject> fields;
        for (const QJsonValue& fieldValue : packetTemplate.value(QStringLiteral("fields")).toArray()) {
            const QJsonObject field = fieldValue.toObject();
            fields.insert(field.value(QStringLiteral("id")).toString(), field);
        }
        for (const QJsonValue& matchValue : packet.value(QStringLiteral("match")).toArray()) {
            const QJsonObject matchObject = matchValue.toObject();
            const QJsonObject field = fields.value(matchObject.value(QStringLiteral("fieldId")).toString());
            QByteArray expected;
            if (field.isEmpty() || !PacketIdentifierValue::parse(
                    matchObject.value(QStringLiteral("value")),
                    field.value(QStringLiteral("width")).toInteger(), &expected))
                return fail(error, QStringLiteral("报文 %1 的字段匹配值无效或超出声明位宽。")
                    .arg(canonical.name));
            canonical.matches.append({field.value(QStringLiteral("startBit")).toInt(),
                                      field.value(QStringLiteral("width")).toInt(),
                                      field.value(QStringLiteral("byteOrder")).toString()
                                          .compare(QStringLiteral("LittleEndian"), Qt::CaseInsensitive) == 0,
                                      expected});
        }
        TelemetryPacketRoute packetRoute;
        if (!TelemetryProtocolModel::resolvePacket(telemetryModel, canonical.id, &packetRoute, error))
            return false;
        for (int definitionIndex = 0; definitionIndex < definitions.size(); ++definitionIndex) {
            const TelemetryDefinition& definition = definitions.at(definitionIndex);
            if (!definition.enabled || !TelemetryProtocolAccess::belongsToPacket(definition, canonical.id,
                    canonical.name, packetSourceIds) || definition.isDerived
                || definition.streamPosition < 0 || definition.declaredLength <= 0) continue;
            Record record = makeRecord(definitionIndex, &packetRoute);
            canonical.decode.records.append(record);
            ++recordCount;
            for (const Position& position : record.positions)
                canonical.minimumBytes = qMax(canonical.minimumBytes,
                    canonical.payloadOffsetBit / 8 + position.byte + 1);
        }
        // minimumFrameBytes is the source XML's physical layout extent. Keep
        // it even when an unsupported conversion field was omitted from the
        // formal telemetry list; this is a frame boundary only and does not
        // assign a meaning to any unverified header length value.
        canonical.minimumBytes = qMax(canonical.minimumBytes,
            packet.value(QStringLiteral("minimumFrameBytes")).toInt());
        const QJsonObject rawPacketCondition = packet.value(QStringLiteral("condition")).toObject();
        if (!rawPacketCondition.isEmpty()) {
            QString conditionError;
            if (!ProtocolCondition::normalize(rawPacketCondition,
                                              &canonical.decode.packetCondition,
                                              &conditionError))
                return fail(error, QStringLiteral("分包 %1 的 condition 无效：%2")
                    .arg(canonical.name, conditionError));
            canonical.decode.hasCondition = true;
        }
        canonical.decode.dataLength = canonical.minimumBytes;
        canonical.decode.decodeByteStarted = canonical.payloadOffsetBit / 8;
        if (!canonical.decode.records.isEmpty()) canonicalRoutes.append(std::move(canonical));
    }
    QHash<QString, QVector<Route*>> families;
    for (auto it = routes.begin(); it != routes.end(); ++it) {
        Route& route = it.value();
        const QString source = routeSourceIdentity(route);
        if (!route.satellite || source.isEmpty()) continue;
        route.multiplexFamilyKey = QStringList{QStringLiteral("satellite"), source,
            QString::fromLatin1(route.groupId.toHex()),
            QString::number(route.decodeByteStarted)}.join(QChar(0x1e));
        families[route.multiplexFamilyKey].append(&route);
    }
    for (CanonicalRoute& route : canonicalRoutes) {
        const QString source = routeSourceIdentity(route.decode);
        if (source.isEmpty() || route.matches.isEmpty()) continue;
        QStringList headerMatches;
        for (const CanonicalMatch& match : route.matches) {
            headerMatches.append(QStringLiteral("%1/%2/%3/%4")
                .arg(match.startBit).arg(match.width).arg(match.littleEndian)
                .arg(QString::fromLatin1(match.expected.toHex())));
        }
        headerMatches.sort();
        // Exact header/template signature confirms the same physical route
        // system. Packet names and selector values are never family keys.
        route.decode.multiplexFamilyKey = QStringList{QStringLiteral("template"), source,
            route.templateId,
            headerMatches.join(QLatin1Char(';')), QString::number(route.payloadOffsetBit)}.join(QChar(0x1e));
        families[route.decode.multiplexFamilyKey].append(&route.decode);
    }
    QSet<Route*> familyMembers;
    for (const QVector<Route*>& family : std::as_const(families)) {
        for (Route* route : family) familyMembers.insert(route);
        configureConditionDependencies(family);
        configureRouteSpecificity(family);
        configureSharedAliases(family);
        configureConditionDependencies(family);
    }
    for (auto iterator = routes.begin(); iterator != routes.end(); ++iterator) {
        Route* route = &iterator.value();
        if (familyMembers.contains(route)) continue;
        configureConditionDependencies({route});
    }
    for (CanonicalRoute& route : canonicalRoutes) {
        Route* decode = &route.decode;
        if (familyMembers.contains(decode)) continue;
        configureConditionDependencies({decode});
    }
    Route directConditionRoute;
    directConditionRoute.decodeByteStarted = 0;
    directConditionRoute.records = directRecords;
    configureConditionDependencies({&directConditionRoute});
    if (routes.isEmpty() && directRecords.isEmpty() && canonicalRoutes.isEmpty()) {
        return fail(error, QStringLiteral("协议中没有可解码的物理遥测定义。"));
    }
    const auto physicalRange=[](QVector<Record>& records) {
        for(auto& record:records) {
            record.minPhysicalByte=std::numeric_limits<int>::max();record.maxPhysicalByte=-1;
            for(const auto& position:record.positions) {
                record.minPhysicalByte=std::min(record.minPhysicalByte,position.byte);
                record.maxPhysicalByte=std::max(record.maxPhysicalByte,position.byte);
            }
        }
    };
    for(auto& route:routes){physicalRange(route.records);physicalRange(route.fallbackSharedRecords);}
    for(auto& route:canonicalRoutes){physicalRange(route.decode.records);physicalRange(route.decode.fallbackSharedRecords);}
    physicalRange(directRecords);
    routes_ = std::move(routes);
    directRecords_ = std::move(directRecords);
    directConditionDependencies_ = std::move(directConditionRoute.conditionDependencies);
    canonicalRoutes_ = std::move(canonicalRoutes);
    rebuildHistoryRoutingTables();
    lastRouteSelection_={};lastRouteSelectionValues_={};
    canonicalDispatch_.clear();unconditionalCanonical_.clear();canonicalDispatchReady_=false;workProfile_={};
    decodableRecordCount_ = recordCount;
    if (error) error->clear();
    return true;
}

QByteArray LegacyFrameDecoder::extractCanonicalField(
    const QByteArray& packet, const CanonicalMatch& match, bool* ok)
{
    if (match.startBit < 0 || match.width <= 0
        || qint64(match.startBit) + match.width > qint64(packet.size()) * 8) {
        if (ok) *ok = false;
        return {};
    }
    QByteArray bytes;
    if (match.startBit % 8 == 0 && match.width % 8 == 0) {
        bytes = packet.mid(match.startBit / 8, match.width / 8);
    } else {
        bytes = QByteArray((qint64(match.width) + 7) / 8, '\0');
        const int padding = (8 - match.width % 8) % 8;
        for (int bit = 0; bit < match.width; ++bit) {
            const qint64 source = qint64(match.startBit) + bit;
            const int value = (static_cast<quint8>(packet.at(source / 8))
                >> (7 - source % 8)) & 1;
            const qint64 target = qint64(padding) + bit;
            bytes[target / 8] = static_cast<char>(static_cast<quint8>(bytes.at(target / 8))
                | (value << (7 - target % 8)));
        }
    }
    if (match.littleEndian) std::reverse(bytes.begin(), bytes.end());
    if (ok) *ok = true;
    return bytes;
}

quint64 LegacyFrameDecoder::extractBits(const QByteArray& payload, const Record& record, bool* ok)
{
    quint64 sum = 0;
    int remaining = record.bitCount;
    for (const Position& position : record.positions) {
        if (position.byte < 0 || position.byte >= payload.size()) {
            if (ok) *ok = false;
            return 0;
        }
        const quint8 byte = static_cast<quint8>(payload.at(position.byte));
        if (position.bit >= 0) {
            --remaining;
            sum |= static_cast<quint64>((byte >> position.bit) & 0x01U) << remaining;
        } else {
            remaining -= 8;
            sum |= static_cast<quint64>(byte) << remaining;
        }
    }
    if (ok) *ok = true;
    // Byte order is resolved by positions. Only the logical Float32 word
    // receives zero low bits; sourceBytes still contains the transmitted bytes.
    return sum << record.floatLowPaddingBits;
}

QByteArray LegacyFrameDecoder::sourceBytes(
    const QByteArray& payload, const Record& record, bool* ok)
{
    if (record.positions.size() == 1 && record.positions.first().bit < 0) {
        const auto offset = record.positions.first().byte;
        if (offset < 0 || offset >= payload.size()) {
            if (ok) *ok = false;
            return {};
        }
        // QByteArray values are implicitly shared. Cache the 256 possible
        // single-byte values to avoid allocating one buffer per field per frame.
        static const auto bytes = [] {
            std::array<QByteArray, 256> result;
            for (int i = 0; i < 256; ++i) result[i] = QByteArray(1, char(i));
            return result;
        }();
        if (ok) *ok = true;
        return bytes[static_cast<quint8>(payload.at(offset))];
    }
    QVector<int> offsets;
    for (const Position& position : record.positions) {
        if (position.byte < 0 || position.byte >= payload.size()) {
            if (ok) *ok = false;
            return {};
        }
        if (!offsets.contains(position.byte)) offsets.append(position.byte);
    }
    std::sort(offsets.begin(), offsets.end());
    QByteArray bytes;
    bytes.reserve(offsets.size());
    for (int offset : offsets) bytes.append(payload.at(offset));
    if (ok) *ok = true;
    return bytes;
}

double LegacyFrameDecoder::inputValue(quint64 raw, const Record& record)
{
    switch (record.inputKind) {
    case InputKind::UnsignedInteger:
        return static_cast<double>(raw);
    case InputKind::SignedInteger: {
        qint64 signedValue = 0;
        if (record.bitCount >= 64) {
            signedValue = std::bit_cast<qint64>(raw);
        } else {
            const quint64 sign = quint64{1} << (record.bitCount - 1);
            const quint64 extended = (raw & sign)
                ? raw | (~quint64{0} << record.bitCount) : raw;
            signedValue = std::bit_cast<qint64>(extended);
        }
        return static_cast<double>(signedValue);
    }
    case InputKind::Float32: {
        const quint32 bits = static_cast<quint32>(raw);
        return static_cast<double>(std::bit_cast<float>(bits));
    }
    case InputKind::Float64:
        return std::bit_cast<double>(raw);
    }
    return 0.0;
}

int LegacyFrameDecoder::selectorForPacket(const QByteArray& groupId, const QByteArray& packet)
{
    // TMDisplay uses the same legacy packet layout for the complete 06xx APID
    // family: byte 10 selects the active frame.  The old implementation listed
    // only the starboard APIDs (0610/0613/0614/0615), so a dynamics APID such as
    // 0611 or 0612 was forced to AA and could never match its imported route.
    if (groupId.size() == 2 && static_cast<quint8>(groupId.at(0)) == 0x06U) {
        return packet.size() > 10 ? static_cast<quint8>(packet.at(10)) : -1;
    }
    if (groupId == QByteArray::fromHex("4E31")) return 0xDD;
    return 0xAA;
}

QVector<int> LegacyFrameDecoder::canonicalCandidates(const QByteArray& packet) const
{
    if(!canonicalDispatchReady_){
        for(int index=0;index<canonicalRoutes_.size();++index){const auto& route=canonicalRoutes_[index];if(route.matches.isEmpty()){unconditionalCanonical_.append(index);continue;}const auto& key=route.matches.first();
            auto group=std::find_if(canonicalDispatch_.begin(),canonicalDispatch_.end(),[&](const auto& item){return item.key.startBit==key.startBit&&item.key.width==key.width&&item.key.littleEndian==key.littleEndian;});
            if(group==canonicalDispatch_.end()){canonicalDispatch_.append({key,{}});group=canonicalDispatch_.end()-1;}group->byValue[key.expected].append(index);
        }
        canonicalDispatchReady_=true;
    }
    auto candidates=unconditionalCanonical_;
    for(const auto& group:canonicalDispatch_){bool ok=false;const auto value=extractCanonicalField(packet,group.key,&ok);if(ok)candidates+=group.byValue.value(value);}
    std::sort(candidates.begin(),candidates.end());return candidates;
}

struct LegacyFrameDecoder::HistoryPreparedData {
    const LegacyFrameDecoder* owner=nullptr;
    QByteArray packet,groupId;
    bool direct=false;
    const Route* route=nullptr;
    QVector<const Record*> records;
    QVector<bool> shared;
    QVector<int> recordOrdinals;
    QByteArray descriptorKey;
    TelemetryBatch batch;
};

bool LegacyFrameDecoder::prepareHistoryPacket(const QByteArray& packet, qint64 timestampNs,
                                      HistoryPreparedPacket* prepared, QString* error,
                                      bool requireCanonicalMatch, bool retainFrameApplicability) const
{
    if (!prepared) return fail(error, QStringLiteral("路由视图不能为空。"));
    const int declaredPacketBytes=datagramFraming_.packetLength(packet);
    if(declaredPacketBytes<0)
        return fail(error, QStringLiteral("报文匹配已知包长规则，但长度字段缺失、无效或存在冲突。"));
    if (declaredPacketBytes>0 && packet.size()!=declaredPacketBytes)
        return fail(error, QStringLiteral("报文实际长度 %1 与协议包长字段声明的 %2 字节不一致。")
            .arg(packet.size()).arg(declaredPacketBytes));
    beginQueryPacket();
    QElapsedTimer workTimer;workTimer.start();++workProfile_.calls;
    const auto conditionStart=workProfile_.conditions.totalNs;
    const auto recordsStart=workProfile_.preparedRecords.totalNs;
    const auto objectsStart=workProfile_.temporaryObjects.totalNs;
    const auto diagnosticsStart=workProfile_.diagnostics.totalNs;
    const auto workScope=qScopeGuard([&]{
        const auto elapsed=workTimer.nsecsElapsed();
        workProfile_.routingNs+=elapsed;workProfile_.prepare.record(elapsed);
        // All four nested phases are disjoint; selection is the exclusive
        // remainder, never an additional inclusive route total.
        workProfile_.routeSelection.record(qMax(qint64(0),elapsed
            -(workProfile_.conditions.totalNs-conditionStart)
            -(workProfile_.preparedRecords.totalNs-recordsStart)
            -(workProfile_.temporaryObjects.totalNs-objectsStart)
            -(workProfile_.diagnostics.totalNs-diagnosticsStart)));
    });
    QElapsedTimer objectTimer;objectTimer.start();
    *prepared = {};
    auto view = std::make_shared<HistoryPreparedData>();
    view->owner = this;
    prepared->data = view;
    QByteArray routeOutcome;
    routeOutcome.reserve(128);
    const auto outcomeScope=qScopeGuard([&] {
        // Worker-local pointer identities distinguish configured condition
        // definitions and applicability actions. They are never persisted.
        const auto route=reinterpret_cast<quintptr>(view->route);
        routeOutcome.append(reinterpret_cast<const char*>(&route),sizeof(route));
        routeOutcome.append(char(view->direct));routeOutcome.append(char(view->packet.isEmpty()));
        routeOutcome.append(char(retainFrameApplicability));
        view->descriptorKey=std::move(routeOutcome);
    });
    workProfile_.temporaryObjects.record(objectTimer.nsecsElapsed());
    if (packet.isEmpty()) return fail(error, QStringLiteral("遥测包为空。"));
    const auto conditionTruth=[this,&routeOutcome](const QJsonObject& condition,
        const QHash<QString,Record>& dependencies,const QByteArray& payload) {
        if (condition.isEmpty()) return ProtocolCondition::Truth::True;
        QElapsedTimer timer;timer.start();
        const auto truth=queryCondition(condition,dependencies,payload);
        const auto identity=reinterpret_cast<quintptr>(&condition);
        routeOutcome.append(reinterpret_cast<const char*>(&identity),sizeof(identity));routeOutcome.append(char(truth));
        workProfile_.conditions.record(timer.nsecsElapsed());return truth;
    };
    TelemetryBatch decoded;
    decoded.timestampNs = timestampNs != 0
        ? timestampNs : QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    const auto markRouteApplicability = [&decoded,&routeOutcome](const Route& route,
                                                   TelemetryApplicability applicability) {
        const auto identity=reinterpret_cast<quintptr>(&route);
        routeOutcome.append(reinterpret_cast<const char*>(&identity),sizeof(identity));routeOutcome.append(char(applicability));
        for (const Record& record : route.records)
            decoded.conditionApplicability.insert(record.telemetryIndex, applicability);
    };
    const auto applicabilityForTruth = [](ProtocolCondition::Truth truth) {
        switch (truth) {
        case ProtocolCondition::Truth::True: return TelemetryApplicability::Applicable;
        case ProtocolCondition::Truth::False: return TelemetryApplicability::NotApplicable;
        case ProtocolCondition::Truth::Unknown: return TelemetryApplicability::Unknown;
        }
        return TelemetryApplicability::Unknown;
    };
    lastRouteSelection_ = {};
    lastRouteSelectionValues_ = {};
    const auto mostSpecific = [](const QVector<const Route*>& candidates) {
        QVector<const Route*> remaining;
        for (const Route* candidate : candidates) {
            const bool broader = std::any_of(candidates.cbegin(), candidates.cend(),
                [candidate](const Route* other) {
                    return other != candidate && other->broaderRouteLabels.contains(candidate->label);
                });
            if (!broader) remaining.append(candidate);
        }
        return remaining;
    };
    const auto labels = [](const QVector<const Route*>& candidates) {
        QStringList result;
        for (const Route* candidate : candidates) result.append(candidate->label);
        result.sort();
        return result;
    };
    const auto recordSelection = [this, &labels](const QString& path,
            const QVector<const Route*>& candidates, const QVector<const Route*>& remaining,
            const QStringList& unknown, const Route* selected) {
        QElapsedTimer traceTimer;traceTimer.start();const auto traceScope=qScopeGuard([&]{
            const auto elapsed=traceTimer.nsecsElapsed();
            workProfile_.diagnosticObjectsNs+=elapsed;workProfile_.diagnostics.record(elapsed);
        });
        QStringList sortedUnknown = unknown;
        sortedUnknown.sort();
        lastRouteSelectionValues_={path,selected?selected->label:QString{},
            labels(candidates),labels(remaining),std::move(sortedUnknown),true};
    };
    QVector<const Route*> canonicalTrue;
    QStringList canonicalUnknown;
    const CanonicalRoute* canonicalPacket = nullptr;
    const CanonicalRoute* canonicalFallback = nullptr;
    const CanonicalRoute* conflictingFallback = nullptr;
    bool canonicalHeaderMatched = false;
    int matchedMinimumBytes = 0;
    bool canonicalConditionMatched = false;
    bool canonicalConditionFalse = false;
    bool canonicalConditionUnknown = false;
    int incompleteUnknownMinimum = 0;
    for (int candidateIndex : canonicalCandidates(packet)) {
        const auto& candidate=canonicalRoutes_[candidateIndex];
        bool matched = true;
        for (const CanonicalMatch& match : candidate.matches) {
            bool ok = false;
            if (extractCanonicalField(packet, match, &ok) != match.expected || !ok) {
                matched = false;
                break;
            }
        }
        if (!matched) continue;
        canonicalHeaderMatched = true;
        matchedMinimumBytes = matchedMinimumBytes ? qMin(matchedMinimumBytes,candidate.minimumBytes) : candidate.minimumBytes;
        if (!candidate.decode.hasCondition) {
            if (!canonicalFallback)
                canonicalFallback = &candidate;
            else
                conflictingFallback = &candidate;
            continue;
        }
        const QByteArray payload = queryPayload(packet,candidate.payloadOffsetBit / 8);
        const ProtocolCondition::Truth truth = conditionTruth(
            candidate.decode.packetCondition, candidate.decode.conditionDependencies, payload);
        canonicalConditionMatched = true;
        switch (truth) {
        case ProtocolCondition::Truth::True:
            canonicalTrue.append(&candidate.decode);
            break;
        case ProtocolCondition::Truth::False:
            canonicalConditionFalse = true;
            markRouteApplicability(candidate.decode, TelemetryApplicability::NotApplicable);
            break;
        case ProtocolCondition::Truth::Unknown:
            canonicalConditionUnknown = true;
            canonicalUnknown.append(candidate.decode.label);
            if (packet.size() < candidate.minimumBytes)
                incompleteUnknownMinimum = incompleteUnknownMinimum
                    ? qMin(incompleteUnknownMinimum, candidate.minimumBytes)
                    : candidate.minimumBytes;
            markRouteApplicability(candidate.decode, TelemetryApplicability::Unknown);
            break;
        }
    }
    if (canonicalHeaderMatched && matchedMinimumBytes > packet.size())
        return fail(error,QStringLiteral("报文标识已匹配，但实际 %1 字节小于当前协议字段布局要求的 %2 字节。")
            .arg(packet.size()).arg(matchedMinimumBytes));
    const QVector<const Route*> canonicalRemaining = mostSpecific(canonicalTrue);
    if (canonicalRemaining.size() > 1) {
        recordSelection(QStringLiteral("template"), canonicalTrue, canonicalRemaining, canonicalUnknown, nullptr);
        return fail(error, QStringLiteral("PacketTemplate 条件匹配到多个无包含关系的分包：%1。")
            .arg(labels(canonicalRemaining).join(QStringLiteral(" / "))));
    }
    if (!canonicalRemaining.isEmpty()) {
        for (const CanonicalRoute& candidate : canonicalRoutes_)
            if (&candidate.decode == canonicalRemaining.first()) { canonicalPacket = &candidate; break; }
    }
    if (!canonicalPacket && !canonicalConditionUnknown) {
        if (conflictingFallback)
            return fail(error, QStringLiteral("PacketTemplate 条件匹配到多个无条件布局：%1 / %2。")
                .arg(canonicalFallback->id, conflictingFallback->id));
        canonicalPacket = canonicalFallback;
    }
    const int requiredBytes = qMax(canonicalPacket ? canonicalPacket->minimumBytes : 0,
                                  incompleteUnknownMinimum);
    if (packet.size() < requiredBytes)
        return fail(error, QStringLiteral("报文标识已匹配，但实际 %1 字节小于当前协议字段布局要求的 %2 字节。")
            .arg(packet.size()).arg(requiredBytes));
    for (const Route* candidate : canonicalTrue)
        if (!canonicalPacket || candidate != &canonicalPacket->decode)
            markRouteApplicability(*candidate, TelemetryApplicability::NotApplicable);
    if (canonicalHeaderMatched) recordSelection(QStringLiteral("template"), canonicalTrue, canonicalRemaining, canonicalUnknown, canonicalPacket ? &canonicalPacket->decode : nullptr);
    const bool conditionSelectionBlocked = !canonicalPacket && canonicalConditionUnknown;
    if (canonicalPacket && canonicalPacket->decode.hasCondition
        && !canonicalPacket->decode.multiplexFamilyKey.isEmpty()) {
        const CanonicalRoute* selectedFamilyFallback =
            canonicalFamilyFallbacks_.value(canonicalPacket->decode.multiplexFamilyKey);
        if (selectedFamilyFallback)
            markRouteApplicability(selectedFamilyFallback->decode,
                                   TelemetryApplicability::NotApplicable);
    }
    if (conditionSelectionBlocked && canonicalFallback)
        markRouteApplicability(canonicalFallback->decode, TelemetryApplicability::Unknown);
    if (requireCanonicalMatch && !canonicalPacket
        && !canonicalConditionMatched)
        return fail(error, QStringLiteral("PacketTemplate 未匹配到此报文。"));
    const Route* canonicalRoute = canonicalPacket ? &canonicalPacket->decode : nullptr;
    const bool canonicalConditionPreventsRouteFallback = conditionSelectionBlocked
        || (canonicalHeaderMatched && canonicalConditionFalse && !canonicalPacket);
    // A Protocol Set may contain a canonical satellite template and a legacy
    // dynamics route for the same source. A template miss must still permit
    // the explicitly configured APID route to match the received frame.
    const QByteArray groupId = packet.left(2);
    const int selector = selectorForPacket(groupId, packet);
    QHash<QString, Route>::const_iterator iterator = canonicalRoute || conditionSelectionBlocked
        || (canonicalHeaderMatched && canonicalConditionFalse && !canonicalPacket)
        ? routes_.cend() : routes_.constFind(routeKey(groupId, selector));
    QByteArray matchedGroupId = groupId;
    int matchedSelector = selector;
    // TMDisplay uses a single configured route for several APIDs even when
    // the selector byte carries a mode value (0610 is commonly 11/22) or is
    // ordinary payload (0611/0612/0618 are normally AA).  If a group has
    // exactly one configured route, use that route for a known mode value or
    // an ordinary-payload selector miss. Groups with multiple routes (notably
    // 0613) remain strict and still require the frame selector.
    if (!canonicalRoute && iterator == routes_.cend() && !canonicalConditionPreventsRouteFallback) {
        const auto groupRoutes=routeKeysByGroup_.value(groupId);
        const int routeCountForGroup=groupRoutes.size();
        const auto onlyRoute=routeCountForGroup==1?routes_.constFind(groupRoutes.first()):routes_.cend();
        const auto isKnownPkg001Mode = [](int value) {
            switch (value) {
            case 0x11: case 0x21: case 0x22: case 0x23:
            case 0x31: case 0x32: case 0x41: case 0x42: case 0x43:
            case 0x50: case 0x61: case 0x62:
                return true;
            default:
                return false;
            }
        };
        const bool selectorCompatible = routeCountForGroup == 1
            && (onlyRoute.value().frameSelector == 0xAA
                || (groupId == QByteArray::fromHex("0610")
                    && isKnownPkg001Mode(selector)));
        if (selector >= 0 && selectorCompatible) {
            iterator = onlyRoute;
            matchedSelector = iterator.value().frameSelector;
        }
    }
    // TMDisplay's dedicated dynamics envelope is identified on the wire as
    // 4E31/DD, while the imported TMDisplay XML commonly describes the same
    // 898-byte payload as APID 0618/AA.  Prefer a real 4E31 route when one is
    // present; otherwise reuse the imported 0618 single route.
    if (!canonicalRoute && iterator == routes_.cend() && !canonicalConditionPreventsRouteFallback
        && groupId == QByteArray::fromHex("4E31")) {
        const auto dynamicsRoute = routes_.constFind(
            routeKey(QByteArray::fromHex("0618"), 0xAA));
        if (dynamicsRoute != routes_.cend()) {
            iterator = dynamicsRoute;
            matchedGroupId = QByteArray::fromHex("0618");
            matchedSelector = dynamicsRoute.value().frameSelector;
        }
    }
    // Satellite XML packets reuse the same APID for multiple logical packets.
    // Their discriminator is the packet <Condition>, not TMDisplay's byte-10
    // frame selector. Select one packet route before decoding any telemetry;
    // decoding all same-APID records would make unrelated values jump whenever
    // another multiplexed packet arrived.
    bool routeConditionMatched = false;
    bool routeConditionUnknown = false;
    int incompleteLegacyUnknownMinimum = 0;
    if (!canonicalRoute && iterator == routes_.cend() && !canonicalConditionPreventsRouteFallback) {
        QString selectedKey;
        QVector<const Route*> routeTrue;
        QStringList routeUnknown;
        QString fallbackKey;
        const Route* conflictingLegacyFallback = nullptr;
        const auto candidatePayload = [this,&packet](const Route& route) {
            return queryPayload(packet,route.decodeByteStarted);
        };
        for (const auto& key : routeKeysByGroup_.value(groupId)) {
            const auto candidate=routes_.constFind(key);
            const Route& route = candidate.value();
            if (!route.satellite || route.groupId != groupId
                || route.dataLength <= route.decodeByteStarted)
                continue;
            const QByteArray payload = candidatePayload(route);
            if (route.hasCondition) {
                routeConditionMatched = true;
                const ProtocolCondition::Truth truth = conditionTruth(
                    route.packetCondition, route.conditionDependencies, payload);
                if (truth == ProtocolCondition::Truth::True) {
                    routeTrue.append(&route);
                } else if (truth == ProtocolCondition::Truth::False) {
                    markRouteApplicability(route, TelemetryApplicability::NotApplicable);
                } else if (truth == ProtocolCondition::Truth::Unknown) {
                    routeConditionUnknown = true;
                    routeUnknown.append(route.label);
                    if (packet.size() < route.dataLength)
                        incompleteLegacyUnknownMinimum = incompleteLegacyUnknownMinimum
                            ? qMin(incompleteLegacyUnknownMinimum, route.dataLength)
                            : route.dataLength;
                    markRouteApplicability(route, TelemetryApplicability::Unknown);
                }
            } else {
                if (fallbackKey.isEmpty()) {
                    fallbackKey = candidate.key();
                } else {
                    conflictingLegacyFallback = &route;
                }
            }
        }
        const QVector<const Route*> routeRemaining = mostSpecific(routeTrue);
        if (routeRemaining.size() > 1) {
            recordSelection(QStringLiteral("legacy"), routeTrue, routeRemaining, routeUnknown, nullptr);
            return fail(error, QStringLiteral("Legacy 条件匹配到多个无包含关系的分包：%1。")
                .arg(labels(routeRemaining).join(QStringLiteral(" / "))));
        }
        if (!routeRemaining.isEmpty()) {
            for (auto candidate = routes_.cbegin(); candidate != routes_.cend(); ++candidate)
                if (&candidate.value() == routeRemaining.first()) { selectedKey = candidate.key(); break; }
        }
        const int selectedMinimum = qMax(
            routeRemaining.isEmpty() ? 0 : routeRemaining.first()->dataLength,
            incompleteLegacyUnknownMinimum);
        if (packet.size() < selectedMinimum)
            return fail(error, QStringLiteral(
                "报文标识已匹配，但实际 %1 字节小于当前协议字段布局要求的 %2 字节。")
                .arg(packet.size()).arg(selectedMinimum));
        if (selectedKey.isEmpty() && !routeConditionUnknown) {
            if (conflictingLegacyFallback)
                return fail(error, QStringLiteral(
                    "Legacy 条件匹配到多个无条件布局：%1 / %2。")
                    .arg(routes_.value(fallbackKey).label, conflictingLegacyFallback->label));
            const auto fallback = routes_.constFind(fallbackKey);
            if (fallback != routes_.cend() && packet.size() >= fallback->dataLength)
                selectedKey = fallbackKey;
        }
        for (const Route* candidate : routeTrue)
            if (selectedKey.isEmpty() || candidate != &routes_.constFind(selectedKey).value())
                markRouteApplicability(*candidate, TelemetryApplicability::NotApplicable);
        if (selectedKey.isEmpty() && routeConditionUnknown && !fallbackKey.isEmpty())
            markRouteApplicability(routes_.value(fallbackKey), TelemetryApplicability::Unknown);
        recordSelection(QStringLiteral("legacy"), routeTrue, routeRemaining, routeUnknown, selectedKey.isEmpty() ? nullptr : &routes_.constFind(selectedKey).value());
        if (!selectedKey.isEmpty()) {
            iterator = routes_.constFind(selectedKey);
            matchedSelector = iterator.value().frameSelector;
            if (iterator->hasCondition && !iterator->multiplexFamilyKey.isEmpty()) {
                const Route* selectedFamilyFallback = legacyFamilyFallbacks_.value(iterator->multiplexFamilyKey);
                if (selectedFamilyFallback)
                    markRouteApplicability(*selectedFamilyFallback,
                                           TelemetryApplicability::NotApplicable);
            }
        }
    }
    if (conditionSelectionBlocked) {
        for (const Route& route : routes_)
            if (route.satellite && route.groupId == groupId && !route.hasCondition)
                markRouteApplicability(route, TelemetryApplicability::Unknown);
    }
    const bool conditionCandidateMatched = canonicalConditionMatched || routeConditionMatched;
    // A decoder with any configured legacy route is routed-only. Falling back
    // to directRecords_ after a route miss would decode an unrelated APID/frame
    // at the same byte offsets and make live UDP values appear to jump randomly.
    // Direct decoding is only valid for a protocol that has no routes at all.
    const Route* selectedRoute = canonicalRoute ? canonicalRoute
        : iterator != routes_.cend() ? &iterator.value() : nullptr;
    if (selectedRoute && selectedRoute->hasCondition) {
        const QByteArray conditionPayload = queryPayload(packet,selectedRoute->decodeByteStarted);
        const ProtocolCondition::Truth truth = conditionTruth(
            selectedRoute->packetCondition, selectedRoute->conditionDependencies,
            conditionPayload);
        if (truth != ProtocolCondition::Truth::True) {
            markRouteApplicability(*selectedRoute, applicabilityForTruth(truth));
            view->batch = std::move(decoded);
            if (error) error->clear();
            return true;
        }
    }
    const bool direct = !selectedRoute && canonicalRoutes_.isEmpty()
        && routes_.isEmpty() && !directRecords_.isEmpty();
    if (queryParseLogging(false)) {
        qInfo().noquote() << QStringLiteral(
            "[UDP_PARSE] packet_size=%1 APID=%2 frameSelector=%3 decoder_mode=%4 "
            "route_matched=%5 route_key=%6")
            .arg(packet.size())
            .arg(QString::fromLatin1(groupId.toHex(' ')).toUpper())
            .arg(QString::number(matchedSelector, 16).toUpper())
            .arg(direct ? QStringLiteral("Direct") : QStringLiteral("Routed"))
            .arg(selectedRoute ? QStringLiteral("true") : QStringLiteral("false"))
            .arg(selectedRoute && !canonicalRoute && iterator != routes_.cend()
                     ? routeKey(matchedGroupId, matchedSelector) : routeKey(groupId, selector));
    }
    if (!selectedRoute && !direct) {
        if (conditionCandidateMatched || conditionSelectionBlocked
            || (canonicalHeaderMatched && canonicalConditionFalse)) {
            view->batch = std::move(decoded);
            if (error) error->clear();
            return true;
        }
        return fail(error, QStringLiteral("未找到 APID=%1 Frame=%2 的协议路由。")
            .arg(QString::fromLatin1(groupId.toHex(' ')).toUpper(),
                 QString::number(selector, 16).toUpper()));
    }
    if (!direct && selectedRoute->dataLength <= selectedRoute->decodeByteStarted) {
        return fail(error, QStringLiteral("APID=%1 数据长度不足：收到 %2，协议要求 %3。")
            .arg(QString::fromLatin1(groupId.toHex(' ')).toUpper())
            .arg(packet.size()).arg(selectedRoute->dataLength));
    }
    QElapsedTimer recordsTimer;recordsTimer.start();
    const auto recordConditionsStart=workProfile_.conditions.totalNs;
    const auto recordsScope=qScopeGuard([&]{workProfile_.preparedRecords.record(qMax(qint64(0),
        recordsTimer.nsecsElapsed()-(workProfile_.conditions.totalNs-recordConditionsStart)));});
    view->batch = std::move(decoded);
    view->packet = packet;
    view->groupId = groupId;
    view->direct = direct;
    view->route = selectedRoute;
    const auto& records = direct ? directRecords_ : selectedRoute->records;
    const QVector<Record> empty;
    const auto& shared = direct ? empty : selectedRoute->fallbackSharedRecords;
    const auto payload = direct ? packet : queryPayload(packet,selectedRoute->decodeByteStarted);
    const auto& dependencies = direct ? directConditionDependencies_ : selectedRoute->conditionDependencies;
    const auto& layout=direct?directPreparedLayout_:preparedLayouts_.constFind(selectedRoute).value();
    if (!layout.hasFieldConditions) {
        // A truncated routed packet must still reach decodePrepared so every
        // selected field gets its original ParseError update. Only a full
        // frame performs the same bounds rejection as the per-record path.
        if (!direct && packet.size()>=selectedRoute->dataLength && !records.isEmpty()
            && (layout.minPhysicalByte<0 || layout.maxPhysicalByte>=payload.size()))
            return fail(error,QStringLiteral("协议位置超出 APID=%1 的有效数据区。")
                .arg(QString::fromLatin1(groupId.toHex(' ')).toUpper()));
        view->records=layout.records; view->shared=layout.shared;
        view->recordOrdinals=layout.recordOrdinals;
        prepared->observationIndices=layout.observationIndices;
        if (retainFrameApplicability) {
            // Keep Unknown / NotApplicable entries from other candidate routes.
            auto& states = view->batch.conditionApplicability;
            if (states.isEmpty()) states = layout.applicable;
            else states.insert(layout.applicable);
        }
        ++workProfile_.sharedPreparedLayouts;
        prepared->retainedBytes=packet.size();
        if(error)error->clear();return true;
    }
    QSet<int> emitted;
    for (qsizetype i=0;i<records.size()+shared.size();++i) {
        const bool isShared=i>=records.size();
        const Record& record=isShared?shared[i-records.size()]:records[i];
        const auto truth=conditionTruth(record.decodeCondition,dependencies,payload);
        if(retainFrameApplicability||truth!=ProtocolCondition::Truth::True)
            view->batch.conditionApplicability.insert(record.telemetryIndex,applicabilityForTruth(truth));
        if(truth!=ProtocolCondition::Truth::True)continue;
        // The full decoder rejects an entire nontruncated routed frame when
        // a selected field lies outside its payload. Do not project that error away.
        if(!direct && packet.size()>=selectedRoute->dataLength && !isShared) {
            if(record.minPhysicalByte<0||record.maxPhysicalByte>=payload.size())
                    return fail(error,QStringLiteral("协议位置超出 APID=%1 的有效数据区。")
                        .arg(QString::fromLatin1(groupId.toHex(' ')).toUpper()));
        }
        view->records.append(&record);view->shared.append(isShared);view->recordOrdinals.append(int(i));
        if(!emitted.contains(record.telemetryIndex)) {
            emitted.insert(record.telemetryIndex);
            prepared->observationIndices.append(record.telemetryIndex);
        }
    }
    prepared->retainedBytes=packet.size();
    if(error)error->clear();
    return true;
}

bool LegacyFrameDecoder::historyRouteDescriptor(const HistoryPreparedPacket& prepared,
    HistoryRouteDescriptor* descriptor,QString* error,const HistoryRouteDescriptor** workerIdentity) const
{
    if(!descriptor||!prepared.data||prepared.data->owner!=this)
        return fail(error,QStringLiteral("路由视图与解码器不匹配。"));
    const auto& view=*prepared.data;
    ++workProfile_.descriptorCaptures;
    if(view.descriptorKey.isEmpty()) {
        // Imported views already carry a proved descriptor, but no current
        // condition trace. Export them without inventing a reusable identity.
        descriptor->routeToken=view.direct?QStringLiteral("direct"):historyRouteTokens_.value(view.route);
        descriptor->recordOrdinals=view.recordOrdinals;descriptor->observationIndices=prepared.observationIndices;
        descriptor->applicability=view.batch.conditionApplicability;descriptor->emptyPayload=view.packet.isEmpty();
        if(workerIdentity)*workerIdentity=nullptr;
        if(error)error->clear();return true;
    }
    auto found=historyDescriptorCache_.constFind(view.descriptorKey);
    if(found!=historyDescriptorCache_.cend())++workProfile_.descriptorCacheHits;
    else {
        auto value=std::make_shared<HistoryRouteDescriptor>();
        value->routeToken=view.direct?QStringLiteral("direct"):historyRouteTokens_.value(view.route);
        value->recordOrdinals=view.recordOrdinals;value->observationIndices=prepared.observationIndices;
        value->applicability=view.batch.conditionApplicability;value->emptyPayload=view.packet.isEmpty();
        if(!value->emptyPayload&&value->routeToken.isEmpty())return fail(error,QStringLiteral("路由视图缺少稳定身份。"));
        historyDescriptorCache_.insert(view.descriptorKey,std::move(value));
        found=historyDescriptorCache_.constFind(view.descriptorKey);
    }
    *descriptor=*found.value();if(workerIdentity)*workerIdentity=found.value().get();
    if(error)error->clear();return true;
}

bool LegacyFrameDecoder::prepareIndexedHistoryPacket(const HistoryRouteDescriptor& descriptor,
    const QByteArray& packet,qint64 timestampNs,HistoryPreparedPacket* prepared,QString* error) const
{
    if(!prepared)return fail(error,QStringLiteral("路由视图不能为空。"));
    *prepared={};auto view=std::make_shared<HistoryPreparedData>();view->owner=this;
    view->batch.timestampNs=timestampNs;view->batch.conditionApplicability=descriptor.applicability;
    if(descriptor.emptyPayload) {
        if(!descriptor.recordOrdinals.isEmpty()||!descriptor.observationIndices.isEmpty())
            return fail(error,QStringLiteral("条件路由索引含有无效字段。"));
        prepared->data=std::move(view);if(error)error->clear();return true;
    }
    if(packet.isEmpty())return fail(error,QStringLiteral("索引路由缺少原始报文。"));
    view->direct=descriptor.routeToken==QStringLiteral("direct");
    view->route=view->direct?nullptr:historyRoutesByToken_.value(descriptor.routeToken);
    if((view->direct&&(!routes_.isEmpty()||!canonicalRoutes_.isEmpty()))||(!view->direct&&!view->route))
        return fail(error,QStringLiteral("索引路由不属于当前协议。"));
    const auto& owned=view->direct?directRecords_:view->route->records;
    const QVector<Record> empty;const auto& shared=view->direct?empty:view->route->fallbackSharedRecords;
    QSet<int> emitted;QVector<int> observations;int previous=-1;
    for(int ordinal:descriptor.recordOrdinals) {
        if(ordinal<=previous||ordinal<0||ordinal>=owned.size()+shared.size())
            return fail(error,QStringLiteral("索引路由字段次序无效。"));
        previous=ordinal;const bool inherited=ordinal>=owned.size();
        const auto& record=inherited?shared.at(ordinal-owned.size()):owned.at(ordinal);
        view->records.append(&record);view->shared.append(inherited);
        if(!emitted.contains(record.telemetryIndex)){emitted.insert(record.telemetryIndex);observations.append(record.telemetryIndex);}
    }
    if(observations!=descriptor.observationIndices)return fail(error,QStringLiteral("索引路由观测目录无效。"));
    view->recordOrdinals=descriptor.recordOrdinals;view->packet=packet;view->groupId=packet.left(2);
    prepared->data=std::move(view);prepared->observationIndices=std::move(observations);prepared->retainedBytes=packet.size();
    if(error)error->clear();return true;
}

bool LegacyFrameDecoder::decodePacket(const QByteArray& packet,qint64 timestampNs,
                                      TelemetryBatch* batch,QString* error,bool requireCanonicalMatch) const
{
    HistoryPreparedPacket prepared;
    if(!prepareHistoryPacket(packet,timestampNs,&prepared,error,requireCanonicalMatch,true))return false;
    return decodePrepared(prepared,nullptr,batch,error);
}

bool LegacyFrameDecoder::decodeHistoryPrepared(const HistoryPreparedPacket& prepared,
                                              const QSet<int>& indices,TelemetryBatch* batch,QString* error) const
{
    return decodePrepared(prepared,&indices,batch,error);
}

bool LegacyFrameDecoder::decodePrepared(const HistoryPreparedPacket& prepared,const QSet<int>* indices,
                                        TelemetryBatch* batch,QString* error) const
{
    if(!batch||!prepared.data||prepared.data->owner!=this)
        return fail(error,QStringLiteral("路由视图与解码器不匹配。"));
    QElapsedTimer workTimer;workTimer.start();++workProfile_.preparedExtractions;
    const auto scope=qScopeGuard([&]{workProfile_.extractionNs+=workTimer.nsecsElapsed();});
    const auto& view=*prepared.data;
    TelemetryBatch decoded=view.batch;
    if(view.packet.isEmpty()){*batch=std::move(decoded);if(error)error->clear();return true;}
    const auto& packet=view.packet;const auto& groupId=view.groupId;
    const bool direct=view.direct;const Route* selectedRoute=view.route;
    const auto& records=view.records;
    const QVector<const Record*> sharedRecords;
    const QByteArray payload=direct?packet:queryPayload(packet,selectedRoute->decodeByteStarted);
    // Most configured routes have unique outputs, verified when the layout
    // is compiled. Conditional and shared duplicate outputs retain the set.
    const auto layout = direct ? &directPreparedLayout_
        : selectedRoute ? &preparedLayouts_.constFind(selectedRoute).value() : nullptr;
    const bool uniqueIndices = layout && layout->uniqueIndices && !layout->hasFieldConditions;
    QSet<int> updatedIndices;
    decoded.updates.reserve(records.size());
    int selectedUpdateCount = 0;
    int sharedUpdateCount = 0;
    const auto reportUpdates = [&] {
        if (!queryParseLogging(false)) return;
        qInfo().noquote() << QStringLiteral(
            "[UDP_PARSE] selected_route=%1 selected_updates=%2 fallback_route=%3 shared_updates=%4")
            .arg(direct ? QStringLiteral("Direct") : selectedRoute->label)
            .arg(selectedUpdateCount)
            .arg(direct ? QString{} : selectedRoute->sharedFallbackLabel)
            .arg(sharedUpdateCount);
    };
    const auto appendUpdate = [&](TelemetryUpdate update, bool shared) {
        if (!uniqueIndices) {
            if (updatedIndices.contains(update.telemetryIndex)) return;
            updatedIndices.insert(update.telemetryIndex);
        }
        decoded.updates.append(std::move(update));
        if (shared) ++sharedUpdateCount;
        else ++selectedUpdateCount;
    };
    if (!direct && packet.size() < selectedRoute->dataLength) {
        // 路由已确认但帧不完整时，必须覆盖上一帧状态，不能只丢包后继续展示旧值。
        for (qsizetype i = 0; i < records.size() + sharedRecords.size(); ++i) {
            const bool shared = view.shared.at(i);
            const Record& record = *records.at(i);
            if (indices && !indices->contains(record.telemetryIndex)) continue;
            TelemetryUpdate invalid{record.telemetryIndex, 0.0, decoded.timestampNs};
            invalid.quality = DataQuality::ParseError;
            appendUpdate(std::move(invalid), shared);
        }
        reportUpdates();
        *batch = std::move(decoded);
        if (error) error->clear();
        return true;
    }
    for (qsizetype i = 0; i < records.size() + sharedRecords.size(); ++i) {
        const bool shared = view.shared.at(i);
        const Record& record = *records.at(i);
        if (!uniqueIndices && updatedIndices.contains(record.telemetryIndex)) continue;
        if (indices && !indices->contains(record.telemetryIndex)) continue;
        ++workProfile_.fieldExtractions;
        bool ok = false;
        const QByteArray rawBytes = querySourceBytes(payload, record, &ok);
        if (!ok) {
            if (!direct && !shared) return fail(error, QStringLiteral("协议位置超出 APID=%1 的有效数据区。")
                .arg(QString::fromLatin1(groupId.toHex(' ')).toUpper()));
            TelemetryUpdate invalid{record.telemetryIndex, 0.0, decoded.timestampNs};
            invalid.quality = DataQuality::ParseError;
            appendUpdate(std::move(invalid), shared);
            continue;
        }
        if (record.elementCount > 1) {
            TelemetryUpdate update{record.telemetryIndex, 0.0, decoded.timestampNs};
            update.rawBytes = rawBytes;
            update.sourceRawBytes = rawBytes;
            if (record.elementLength <= 0
                || record.elementCount * record.elementLength != rawBytes.size()
                || record.elementLength > 8) {
                update.quality = DataQuality::ParseError;
            } else {
                for (int element = 0; element < record.elementCount; ++element) {
                    const QByteArray bytes = rawBytes.mid(element * record.elementLength,
                                                          record.elementLength);
                    Record scalar = record;
                    scalar.positions.clear();
                    for (int byte = 0; byte < record.elementLength; ++byte)
                        scalar.positions.append({byte, -1});
                    if (record.endianness == Endianness::LittleEndian)
                        std::reverse(scalar.positions.begin(), scalar.positions.end());
                    scalar.bitCount = record.elementLength * 8;
                    const quint64 bits = extractBits(bytes, scalar, &ok);
                    if (!ok) break;
                    update.logicalRawHexArray.append(QString::number(bits, 16).toUpper());
                    update.rawArray.append(inputValue(bits, scalar));
                    if (record.inputKind == InputKind::UnsignedInteger) {
                        update.rawIntegerArray.append(QString::number(bits));
                    } else if (record.inputKind == InputKind::SignedInteger) {
                        qint64 signedValue = 0;
                        if (scalar.bitCount >= 64) {
                            signedValue = std::bit_cast<qint64>(bits);
                        } else {
                            const quint64 sign = quint64{1} << (scalar.bitCount - 1);
                            const quint64 extended = (bits & sign)
                                ? bits | (~quint64{0} << scalar.bitCount) : bits;
                            signedValue = std::bit_cast<qint64>(extended);
                        }
                        update.rawIntegerArray.append(QString::number(signedValue));
                    }
                }
                update.logicalRawBitWidth = record.elementLength * 8;
                update.logicalRawSigned = record.inputKind == InputKind::SignedInteger;
                if (!ok) update.quality = DataQuality::ParseError;
            }
            appendUpdate(std::move(update), shared);
            continue;
        }
        const quint64 raw = extractBits(payload, record, &ok);
        if (!ok) return fail(error, QStringLiteral("协议数值提取失败。"));
        quint64 decodedRaw = raw;
        QByteArray displayedBytes = rawBytes;
        if (record.logicalBitField) {
            if (record.positionsSelectLogicalBits) {
                // Legacy TMDisplay ParaPos entries already enumerate the exact logical bits.
                // Do not apply the ID-derived DxxDyy range a second time.
                displayedBytes = BitFieldCodec::valueBytes(decodedRaw, record.bitCount);
            } else {
                if (!BitFieldCodec::extract(rawBytes, record.endianness, record.bitNumbering,
                                            record.bitOffset, record.bitWidth, &decodedRaw, error))
                    return false;
                displayedBytes = BitFieldCodec::valueBytes(decodedRaw, record.bitWidth);
            }
        }
        const int logicalWidth = record.positionsSelectLogicalBits
            ? record.bitCount : record.bitWidth;
        const double value = record.logicalBitField && record.signedBitField
            ? static_cast<double>(BitFieldCodec::signExtend(decodedRaw, logicalWidth))
            : inputValue(decodedRaw, record);
        if (!std::isfinite(value)) continue;
        TelemetryUpdate update{record.telemetryIndex, value, decoded.timestampNs};
        // Most live packets carry unsigned byte fields. Reuse the immutable
        // representations while keeping the full raw evidence in each update.
        static const auto byteText = [] {
            struct Text { std::array<QString, 256> decimal, hex; } result;
            for (int i = 0; i < 256; ++i) {
                result.decimal[i] = QString::number(i);
                result.hex[i] = QString::number(i, 16).toUpper();
            }
            return result;
        }();
        const bool plainByte = !record.logicalBitField && record.bitCount == 8
            && record.inputKind == InputKind::UnsignedInteger && decodedRaw < 256;
        if (plainByte) update.rawInteger = byteText.decimal[decodedRaw];
        else if (record.logicalBitField && record.signedBitField)
            update.rawInteger = QString::number(BitFieldCodec::signExtend(decodedRaw, logicalWidth));
        else if (record.inputKind == InputKind::UnsignedInteger)
            update.rawInteger = QString::number(decodedRaw);
        else if (record.inputKind == InputKind::SignedInteger)
            update.rawInteger = QString::number(BitFieldCodec::signExtend(decodedRaw, record.bitCount));
        update.logicalRawHex = plainByte ? byteText.hex[decodedRaw] : QString::number(decodedRaw, 16).toUpper();
        update.logicalRawBitWidth = record.logicalBitField
            ? logicalWidth : record.bitCount + record.floatLowPaddingBits;
        update.logicalRawSigned = (record.logicalBitField && record.signedBitField)
            || record.inputKind == InputKind::SignedInteger;
        update.rawBytes = displayedBytes;
        update.sourceRawBytes = rawBytes;
        appendUpdate(std::move(update), shared);
        if (queryParseLogging(true)) {
            qInfo().noquote() << QStringLiteral(
                "[DYNAMICS_PARSE] id=%1 positions=%2 length=%3 type=%4 endian=%5 "
                "raw_hex=%6 decoded=%7 scale=%8 bias=%9 engineering=%10 quality=Valid")
                .arg(record.telemetryId,
                     QString::number(record.positions.isEmpty() ? -1 : record.positions.first().byte),
                     QString::number(rawBytes.size()), record.inputType, record.byteOrder,
                     QString::fromLatin1(rawBytes.toHex().toUpper()),
                     QString::number(value, 'g', 17), QString::number(record.scale, 'g', 17),
                     QString::number(record.bias, 'g', 17),
                     QString::number(value * record.scale + record.bias, 'g', 17));
        }
    }
    reportUpdates();
    *batch = std::move(decoded);
    if (error) error->clear();
    return true;
}
