#pragma once

#include "TelemetryTypes.h"
#include <QJsonArray>
#include <QJsonObject>

// Classification is derived from the current decoder and formula contracts,
// never from the coarse HistoryDecodePlan::requiresPriorState flag.
enum class HistoryRecoveryCategory { PacketLocal, Observational, Stateful, Unproven };

struct HistoryRecoveryEntry
{
    int index = -1;
    QString id;
    HistoryRecoveryCategory category = HistoryRecoveryCategory::Unproven;
    QVector<int> dependencyIndices; // Formula engineering dependencies, including sign.
    QStringList dependencyIds;
    QVector<int> triggerIndices; // Actual evaluateChanged triggers, including own raw.
    QStringList triggerIds;
    QStringList extractionDependencyIds; // Physical bit-field parent, not a recurrence.
    QStringList conditionDependencyIds; // Payload-raw route/field conditions.
    QStringList routeLabels;
    QJsonArray routeProvenance;
    QStringList reasons;
    bool packetLocalProof = false;
};

class HistoryRecoveryPlan final
{
public:
    bool build(const QVector<TelemetryDefinition>& all, const QJsonObject& metadata,
               QString* error = nullptr);
    QJsonObject diagnostics() const;
    static QString categoryCode(HistoryRecoveryCategory category);
    QVector<HistoryRecoveryEntry> entries; // Complete catalog, unchanged protocol indices.
    QJsonArray routes;
    QStringList formulaErrors;
};
