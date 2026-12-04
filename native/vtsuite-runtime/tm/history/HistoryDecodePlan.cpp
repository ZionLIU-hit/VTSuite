#include "HistoryDecodePlan.h"
#include "HistoryChannelIdentity.h"
#include "core/TelemetryProtocolAccess.h"

#include <QJsonArray>
#include <QMutex>
#include <QSet>
#include <algorithm>


struct HistoryDecodePlanConfiguration
{
    QVector<TelemetryDefinition> definitions;
    QHash<QString, int> indices;
    QSet<QString> ambiguousAliases;
    QStringList routeDependencyIds;
    LegacyFrameDecoder decoder;
    QString unboundDecoderError;
    QJsonObject metadata;
    mutable QMutex sourceDecodersMutex;
    mutable QHash<QString, LegacyFrameDecoder> sourceDecoders;
    int formulaDefinitionCount = 0;
};

namespace {
void conditionIds(const QJsonObject& node, QSet<QString>& ids)
{
    const QString id = node.value(QStringLiteral("telemetryId")).toString().trimmed();
    if (!id.isEmpty()) ids.insert(id);
    for (const QJsonValue& child : node.value(QStringLiteral("children")).toArray())
        conditionIds(child.toObject(), ids);
}
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

bool configureSourceDecoder(LegacyFrameDecoder* target, const QVector<TelemetryDefinition>& definitions,
                            const QJsonObject& model, const QStringList& sourceIds, QString* error)
{
    QSet<QString> selectedSources;
    for (const QString& sourceId : sourceIds) selectedSources.insert(sourceId);
    QVector<TelemetryDefinition> sourceDefinitions;
    QVector<int> indices;
    for (int i = 0; i < definitions.size(); ++i) {
        bool selected = false;
        for (const QString& owner : TelemetryProtocolAccess::sourceIds(definitions.at(i)))
            if (selectedSources.contains(owner)) {
                selected = true;
                break;
            }
        if (!selected) continue;
        sourceDefinitions.append(definitions.at(i));
        indices.append(i);
    }
    if (sourceDefinitions.isEmpty()) {
        *target = LegacyFrameDecoder{};
        if (error) error->clear();
        return true;
    }
    return target->configure(sourceDefinitions, indices, model, error)
        && (sourceIds.size()<2||target->validateChannelSourceMatches(error));
}

QJsonObject modelForSources(const QJsonObject& metadata, const QStringList& sourceIds)
{
    QJsonObject model = metadata.value(QStringLiteral("telemetryModel")).toObject();
    QSet<QString> selected;
    for (const QString& sourceId : sourceIds) selected.insert(sourceId);
    QJsonArray packets;
    QSet<QString> packetIds;
    const QJsonArray mergedPackets = model.value(QStringLiteral("packets")).toArray();
    const bool hasOwnerTags = std::any_of(mergedPackets.cbegin(), mergedPackets.cend(),
        [](const QJsonValue& value) {
            return !value.toObject().value(QStringLiteral("protocolSetSourceIds")).toArray().isEmpty();
        });
    if (hasOwnerTags) {
        for (const QJsonValue& value : mergedPackets) {
            const auto packet = value.toObject();
            for (const QJsonValue& owner : packet.value(
                     QStringLiteral("protocolSetSourceIds")).toArray())
                if (selected.contains(owner.toString())) {
                    packets.append(packet);
                    packetIds.insert(packet.value(QStringLiteral("id")).toString());
                    break;
                }
        }
    } else {
        for (const QJsonValue& entry : metadata.value(
                 QStringLiteral("protocolSources")).toArray()) {
            const QJsonObject source = entry.toObject();
            const QString sourceId = source.value(QStringLiteral("sourceId")).toString();
            if (!selected.contains(sourceId)) continue;
            const auto sourceModel = source.value(QStringLiteral("telemetryModel")).toObject();
            for (const QJsonValue& value : sourceModel.value(
                     QStringLiteral("packets")).toArray()) {
                const auto packet = value.toObject();
                const QString id = packet.value(QStringLiteral("id")).toString();
                if (id.isEmpty() || packetIds.contains(id)) continue;
                packets.append(packet);
                packetIds.insert(id);
            }
        }
    }

    QSet<QString> templateIds;
    for (const QJsonValue& value : packets)
        templateIds.insert(value.toObject().value(QStringLiteral("templateId")).toString());
    QJsonArray templates;
    QSet<QString> includedTemplates;
    if (hasOwnerTags) {
        for (const QJsonValue& value : model.value(QStringLiteral("templates")).toArray()) {
            const QJsonObject item = value.toObject();
            const QString id = item.value(QStringLiteral("id")).toString();
            if (!templateIds.contains(id) || includedTemplates.contains(id)) continue;
            templates.append(item);
            includedTemplates.insert(id);
        }
    } else {
        for (const QJsonValue& entry : metadata.value(
                 QStringLiteral("protocolSources")).toArray()) {
            const QJsonObject source = entry.toObject();
            if (!selected.contains(source.value(QStringLiteral("sourceId")).toString())) continue;
            for (const QJsonValue& value : source.value(QStringLiteral("telemetryModel"))
                                                 .toObject().value(
                                                     QStringLiteral("templates")).toArray()) {
                const QJsonObject item = value.toObject();
                const QString id = item.value(QStringLiteral("id")).toString();
                if (!templateIds.contains(id) || includedTemplates.contains(id)) continue;
                templates.append(item);
                includedTemplates.insert(id);
            }
        }
    }
    model.insert(QStringLiteral("packets"), packets);
    model.insert(QStringLiteral("templates"), templates);
    return model;
}

QString sourceDecoderKey(const QString& channelId, const QStringList& sourceIds)
{
    QStringList sorted = sourceIds;
    sorted.sort(Qt::CaseSensitive);
    return channelId + QChar(31) + sorted.join(QChar(31));
}

}

std::shared_ptr<const HistoryDecodePlanConfiguration> HistoryDecodePlan::configureProtocol(
    const QVector<TelemetryDefinition>& all, const QJsonObject& metadata, QString* error)
{
    auto configuration = std::make_shared<HistoryDecodePlanConfiguration>();
    configuration->definitions = all;
    configuration->metadata = metadata;
    for (const auto& definition : all)
        if (definition.formula || !definition.signTelemetryId.trimmed().isEmpty())
            ++configuration->formulaDefinitionCount;
    auto& indices = configuration->indices;
    auto& ambiguousAliases = configuration->ambiguousAliases;
    for (int i = 0; i < all.size(); ++i) indices.insert(all[i].id, i);
    // Match FormulaEngine/TelemetryStore alias semantics against the entire
    // protocol, so removing an unrelated definition cannot make an alias valid.
    for (int i = 0; i < all.size(); ++i) {
        for (const QString& rawAlias : all[i].aliases) {
            const QString alias = rawAlias.trimmed();
            if (alias.isEmpty() || ambiguousAliases.contains(alias)) continue;
            const auto existing = indices.constFind(alias);
            if (existing == indices.cend()) indices.insert(alias, i);
            else if (existing.value() != i) {
                indices.remove(alias);
                ambiguousAliases.insert(alias);
            }
        }
    }
    QVector<int> globalIndices;
    globalIndices.reserve(all.size());
    for (int i = 0; i < all.size(); ++i) globalIndices.append(i);
    const QJsonObject model = metadata.value(QStringLiteral("telemetryModel")).toObject();
    QString unboundError;
    if (!configuration->decoder.configure(all, globalIndices, model, &unboundError)) {
        if (metadata.value(QStringLiteral("protocolSources")).toArray().isEmpty()) {
            if (error) *error=unboundError;
            return {};
        }
        // A legacy channel-less recording still needs a usable merged decoder.
        // Scoped recordings configure the recorded source list lazily instead.
        configuration->decoder.clear();
        configuration->unboundDecoderError=unboundError;
    }
    QSet<QString> routeIds;
    for (const auto& packet : model.value(QStringLiteral("packets")).toArray())
        conditionIds(packet.toObject().value(QStringLiteral("condition")).toObject(), routeIds);
    for (const auto& definition : all) {
        conditionIds(definition.decodeCondition, routeIds);
        for (const auto& binding : definition.packetBindings)
            if (binding.resolvedPacket)
                conditionIds(binding.resolvedPacket->condition, routeIds);
    }
    for (const QJsonValue& value : configuration->decoder.routeConfiguration()) {
        const QJsonObject route = value.toObject();
        conditionIds(route.value(QStringLiteral("condition")).toObject(), routeIds);
        const QJsonObject inherited = route.value(QStringLiteral("inheritedConditions")).toObject();
        for (auto it = inherited.begin(); it != inherited.end(); ++it)
            conditionIds(it.value().toObject(), routeIds);
    }
    configuration->routeDependencyIds = routeIds.values();
    configuration->routeDependencyIds.sort();
    if (error) error->clear();
    return configuration;
}

bool HistoryDecodePlan::build(const QVector<TelemetryDefinition>& all,
                             const QJsonObject& metadata, const QStringList& requested,
                             QString* error)
{
    const auto configuration = configureProtocol(all, metadata, error);
    if (!configuration) {
        *this = HistoryDecodePlan{};
        return false;
    }
    return buildFromConfigured(configuration, requested, error);
}

bool HistoryDecodePlan::buildFromConfigured(
    const std::shared_ptr<const HistoryDecodePlanConfiguration>& configuration,
    const QStringList& requested, QString* error)
{
    ready_ = false;
    definitions.clear();
    decodeIndices.clear();
    materializeIds.clear();
    stateDependencyIds.clear();
    routeDependencyIds.clear();
    warmupIds.clear(); warmupProjection_.clear();
    requiresPriorState = false;
    originalDefinitionCount_ = 0;
    originalFormulaDefinitionCount_ = 0;
    if (!configuration) return fail(error, QStringLiteral("历史协议路由配置尚未构建。"));
    const auto& all = configuration->definitions;
    const auto& indices = configuration->indices;
    const auto& ambiguousAliases = configuration->ambiguousAliases;
    originalDefinitionCount_ = all.size();
    originalFormulaDefinitionCount_ = configuration->formulaDefinitionCount;
    routeDependencyIds = configuration->routeDependencyIds;
    configuredDecoder_ = configuration->decoder;
    configuration_ = configuration;

    QSet<int> closure;
    QVector<int> pending;
    const auto add = [&](const QString& reference, const QString& owner) {
        const auto index = indices.constFind(reference.trimmed());
        if (index == indices.cend())
            return fail(error, QStringLiteral("%1: 历史解码依赖不存在或引用不唯一：%2")
                .arg(owner, reference));
        if (!closure.contains(index.value())) {
            closure.insert(index.value());
            pending.append(index.value());
        }
        return true;
    };
    QSet<QString> materialized;
    for (const QString& id : requested) {
        if (!add(id, QStringLiteral("查询变量"))) return false;
        const QString canonical = all[indices.value(id.trimmed())].id;
        if (!materialized.contains(canonical)) {
            materialized.insert(canonical);
            materializeIds.append(canonical);
        }
    }
    QSet<QString> stateIds;
    int position=0;
    const auto expand=[&]() -> bool {
    for (; position < pending.size(); ++position) {
        const auto& definition = all[pending[position]];
        if (definition.formula) {
            if (definition.isDerived
                && definition.formula->missingPolicy == MissingDependencyPolicy::KeepLast) {
                stateIds.insert(definition.id);
                requiresPriorState = true;
            }
            for (const QString& dependency : definition.formula->dependencies) {
                if (!definition.isDerived && dependency == QStringLiteral("raw")) continue;
                if (!add(dependency, definition.id)) return false;
                const QString canonical = all[indices.value(dependency.trimmed())].id;
                if (canonical != definition.id) {
                    stateIds.insert(canonical);
                    requiresPriorState = true;
                }
            }
        }
        if (!definition.signTelemetryId.trimmed().isEmpty()) {
            if (!add(definition.signTelemetryId, definition.id)) return false;
            stateIds.insert(all[indices.value(definition.signTelemetryId.trimmed())].id);
            requiresPriorState = true;
        }
        // The child contains its physical bit positions. Its parent is retained
        // for consistent imported formulas/identity, without requiring warmup.
        if (definition.isDerivedBitField
            && indices.contains(definition.sourceFieldId.trimmed()))
            if (!add(definition.sourceFieldId, definition.id)) return false;
        QSet<QString> conditions;
        conditionIds(definition.decodeCondition, conditions);
        for (const QString& dependency : std::as_const(conditions))
            if (indices.contains(dependency) && !add(dependency, definition.id)) return false;
    }
        return true;
    };
    if(!expand())return false;
    // Route conditions remain complete inside the decoder. Retaining resolvable
    // route values in a stateful Store also keeps their formula/raw closure safe.
    if(requiresPriorState) {
        for(const auto& id:routeDependencyIds)if(indices.contains(id)&&!add(id,QStringLiteral("路由状态")))return false;
        if(!expand())return false;
    }

    QSet<int> warm;QVector<int> warmPending;
    const auto retain=[&](const QString& reference,const QString& owner) {
        const auto found=indices.constFind(reference.trimmed());
        if(found==indices.cend())return fail(error,QStringLiteral("%1: 历史暖状态依赖不存在或引用不唯一：%2").arg(owner,reference));
        if(!warm.contains(found.value())){warm.insert(found.value());warmPending.append(found.value());}
        return true;
    };
    if(requiresPriorState) {
        for(const auto& id:stateIds)if(!retain(id,QStringLiteral("历史状态")))return false;
        for(int global:std::as_const(closure)) {
            const auto& d=all[global];bool owner=!d.signTelemetryId.trimmed().isEmpty();
            if(d.formula) {
                owner=owner||d.isDerived||d.formula->missingPolicy==MissingDependencyPolicy::KeepLast;
                for(const auto& dependency:d.formula->dependencies) {
                    if(!d.isDerived&&dependency=="raw")continue;
                    const auto dep=indices.constFind(dependency.trimmed());
                    if(dep==indices.cend())return fail(error,QStringLiteral("%1: 历史暖状态依赖不存在或引用不唯一：%2").arg(d.id,dependency));
                    owner=owner||dep.value()!=global;
                }
            }
            if(owner&&!retain(d.id,d.id))return false;
        }
        for(const auto& id:routeDependencyIds)if(indices.contains(id)&&!retain(id,QStringLiteral("路由状态")))return false;
        for(int i=0;i<warmPending.size();++i) {
            const auto& d=all[warmPending[i]];
            if(d.formula)for(const auto& dependency:d.formula->dependencies) {
                if(!d.isDerived&&dependency=="raw")continue;
                if(!retain(dependency,d.id))return false;
            }
            if(!d.signTelemetryId.trimmed().isEmpty()&&!retain(d.signTelemetryId,d.id))return false;
            if(d.isDerivedBitField&&indices.contains(d.sourceFieldId.trimmed())&&!retain(d.sourceFieldId,d.id))return false;
            QSet<QString> conditions;conditionIds(d.decodeCondition,conditions);
            for(const auto& dependency:conditions)if(indices.contains(dependency)&&!retain(dependency,d.id))return false;
        }
    }
    decodeIndices = closure.values();
    std::sort(decodeIndices.begin(), decodeIndices.end());
    QHash<int, int> remap;
    for (int global : std::as_const(decodeIndices)) {
        remap.insert(global, definitions.size());
        TelemetryDefinition definition = all[global];
        for (int i = definition.aliases.size() - 1; i >= 0; --i)
            if (ambiguousAliases.contains(definition.aliases[i].trimmed()))
                definition.aliases.removeAt(i);
        if(warm.contains(global)){warmupIds.append(definition.id);warmupProjection_.insert(definitions.size(),definitions.size());}
        definitions.append(std::move(definition));
    }
    stateDependencyIds = stateIds.values();
    stateDependencyIds.sort();
    configuredDecoder_.projectHistoryOutputs(remap);
    outputProjection_ = std::move(remap);
    ready_ = true;
    if (error) error->clear();
    return true;
}

bool HistoryDecodePlan::configureDecoder(LegacyFrameDecoder* target, QString* error,
                                         const QString& recordedChannel) const
{
    if (!ready_ || !target) return fail(error, QStringLiteral("历史解码计划尚未构建。"));
    QString channelId;
    QStringList sourceIds;
    const bool parsed = HistoryChannelIdentity::parse(recordedChannel, &channelId, &sourceIds);
    if (parsed && !sourceIds.isEmpty()) {
        // A removed source contributes no values under today's protocol, and
        // a bound channel decoder only sees its recorded source set.
        const QString key = sourceDecoderKey(channelId, sourceIds);
        {
            QMutexLocker lock(&configuration_->sourceDecodersMutex);
            auto& decoders = configuration_->sourceDecoders;
            auto decoder = decoders.find(key);
            if (decoder == decoders.end()) {
                LegacyFrameDecoder sourceDecoder;
                if (!configureSourceDecoder(&sourceDecoder, configuration_->definitions,
                        modelForSources(configuration_->metadata, sourceIds), sourceIds, error))
                    return false;
                decoder = decoders.insert(key, std::move(sourceDecoder));
            }
            *target = decoder.value();
        }
        target->projectHistoryOutputs(outputProjection_);
    } else {
        if (!configuration_->unboundDecoderError.isEmpty())
            return fail(error,QStringLiteral("历史记录缺少可区分来源的通道绑定，无法使用当前协议集解码。%1")
                .arg(configuration_->unboundDecoderError));
        *target = configuredDecoder_;
    }
    if (error) error->clear();
    return true;
}

bool HistoryDecodePlan::configureWarmupDecoder(LegacyFrameDecoder* target, QString* error,
                                               const QString& recordedChannel) const
{
    if (!configureDecoder(target, error, recordedChannel)) return false;
    target->projectHistoryOutputs(warmupProjection_);
    return true;
}

bool HistoryDecodePlan::configureChannelDecoder(LegacyFrameDecoder* target,
    const QVector<TelemetryDefinition>& definitions, const QJsonObject& metadata,
    const QString& recordedChannel, QString* error)
{
    QString channelId;
    QStringList sourceIds;
    if (HistoryChannelIdentity::parse(recordedChannel, &channelId, &sourceIds)
        && !sourceIds.isEmpty())
        return configureSourceDecoder(target, definitions,
            modelForSources(metadata, sourceIds), sourceIds, error);
    QVector<int> indices;
    indices.reserve(definitions.size());
    for (int i = 0; i < definitions.size(); ++i) indices.append(i);
    return target->configure(definitions, indices,
        metadata.value(QStringLiteral("telemetryModel")).toObject(), error);
}

QJsonObject HistoryDecodePlan::diagnostics() const
{
    int scopedFormulaDefinitionCount = 0;
    for (const auto& definition : definitions)
        if (definition.formula || !definition.signTelemetryId.trimmed().isEmpty())
            ++scopedFormulaDefinitionCount;
    return {{QStringLiteral("protocol_definitions"), originalDefinitionCount_},
            {QStringLiteral("decode_definitions"), definitions.size()},
            {QStringLiteral("decode_definition_count"), definitions.size()},
            {QStringLiteral("compiled_formula_definitions_before"), originalFormulaDefinitionCount_},
            {QStringLiteral("compiled_formula_definitions_after"), scopedFormulaDefinitionCount},
            {QStringLiteral("route_dependency_count"), routeDependencyIds.size()},
            {QStringLiteral("state_dependency_count"), stateDependencyIds.size()},
            {QStringLiteral("warmup_definition_count"), warmupIds.size()},
            {QStringLiteral("warmup_ids"), QJsonArray::fromStringList(warmupIds)},
            {QStringLiteral("decodable_records"), configuredDecoder_.decodableRecordCount()},
            {QStringLiteral("materialize_ids"), QJsonArray::fromStringList(materializeIds)},
            {QStringLiteral("decode_ids"), [&] {
                QStringList ids;
                for (const auto& definition : definitions) ids.append(definition.id);
                return QJsonArray::fromStringList(ids);
            }()},
            {QStringLiteral("route_dependency_ids"), QJsonArray::fromStringList(routeDependencyIds)},
            {QStringLiteral("requires_prior_state"), requiresPriorState},
            {QStringLiteral("state_dependency_ids"), QJsonArray::fromStringList(stateDependencyIds)}};
}
