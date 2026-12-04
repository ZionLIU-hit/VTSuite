#pragma once

#include "LegacyFrameDecoder.h"
#include "TelemetryTypes.h"
#include <QJsonObject>
#include <memory>

struct HistoryDecodePlanConfiguration;

// Build route evidence from the entire current protocol once, then retain only
// the requested values and their formula/physical dependencies as outputs.
class HistoryDecodePlan final
{
public:
    bool build(const QVector<TelemetryDefinition>& all,
               const QJsonObject& metadata, const QStringList& requested,
               QString* error = nullptr);
    // Configuration only: no packets, samples or mutable decoding state are
    // retained here. Ordinary queries can project several variable sets from
    // the same complete routing evidence without configuring it repeatedly.
    static std::shared_ptr<const HistoryDecodePlanConfiguration> configureProtocol(
        const QVector<TelemetryDefinition>& all, const QJsonObject& metadata,
        QString* error = nullptr);
    bool buildFromConfigured(const std::shared_ptr<const HistoryDecodePlanConfiguration>& configuration,
                             const QStringList& requested, QString* error = nullptr);
    bool configureDecoder(LegacyFrameDecoder* target, QString* error = nullptr,
                          const QString& recordedChannel = {}) const;
    static bool configureChannelDecoder(LegacyFrameDecoder* target,
                                        const QVector<TelemetryDefinition>& definitions,
                                        const QJsonObject& metadata, const QString& recordedChannel,
                                        QString* error = nullptr);
    // Warm packets retain full routing but emit only the backward-closed state
    // inputs/owners, using unchanged indices in the complete plan Store.
    bool configureWarmupDecoder(LegacyFrameDecoder* target, QString* error = nullptr,
                                const QString& recordedChannel = {}) const;
    QJsonObject diagnostics() const;

    QVector<TelemetryDefinition> definitions;
    QVector<int> decodeIndices; // Original protocol indices, in compact store order.
    QStringList materializeIds;
    QStringList stateDependencyIds;
    QStringList routeDependencyIds; // Raw fields retained inside the route plan.
    QStringList warmupIds; // Includes own raw values, not merely stateDependencyIds.
    bool requiresPriorState = false;

private:
    LegacyFrameDecoder configuredDecoder_;
    std::shared_ptr<const HistoryDecodePlanConfiguration> configuration_;
    QHash<int, int> outputProjection_;
    QHash<int,int> warmupProjection_;
    int originalDefinitionCount_ = 0;
    int originalFormulaDefinitionCount_ = 0;
    bool ready_ = false;
};
