#include "HistoryRecoveryPlan.h"
#include "FormulaEngine.h"
#include "LegacyFrameDecoder.h"
#include <QRegularExpression>
#include <QSet>
#include <algorithm>

namespace {
void conditionIds(const QJsonObject& node, QSet<QString>& ids)
{
    const auto id = node.value("telemetryId").toString().trimmed();
    if (!id.isEmpty()) ids.insert(id);
    for (const auto& child : node.value("children").toArray()) conditionIds(child.toObject(), ids);
}
QStringList sorted(const QSet<QString>& ids)
{
    auto result = ids.values(); result.sort(); return result;
}
bool references(const QString& expression, const QString& id)
{
    return QRegularExpression("(?<![A-Za-z0-9_])" + QRegularExpression::escape(id)
                              + "(?![A-Za-z0-9_])").match(expression).hasMatch();
}
// These are the pure branches in FormulaEngine::evaluateNode. A registered
// callback has no purity/state contract, even if compilation accepts it.
const QSet<QString> pureFunctions = {"abs", "sqrt", "pow", "round", "floor", "ceil",
    "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "exp", "log", "log10",
    "signed_bits", "apply_sign", "min", "max"};
}

QString HistoryRecoveryPlan::categoryCode(HistoryRecoveryCategory category)
{
    switch (category) {
    case HistoryRecoveryCategory::PacketLocal: return "A";
    case HistoryRecoveryCategory::Observational: return "B";
    case HistoryRecoveryCategory::Stateful: return "C";
    case HistoryRecoveryCategory::Unproven: return "D";
    }
    return "D";
}

bool HistoryRecoveryPlan::build(const QVector<TelemetryDefinition>& all,
                                const QJsonObject& metadata, QString* error)
{
    entries.clear(); routes = {}; formulaErrors.clear();
    QVector<int> indices; indices.reserve(all.size());
    QHash<QString, int> resolved; QSet<QString> ambiguous, duplicateIds;
    for (int i = 0; i < all.size(); ++i) {
        indices.append(i); if (resolved.contains(all[i].id)) duplicateIds.insert(all[i].id);
        resolved.insert(all[i].id, i);
    }
    for (int i = 0; i < all.size(); ++i) for (const auto& raw : all[i].aliases) {
        const auto alias = raw.trimmed();
        if (alias.isEmpty() || ambiguous.contains(alias)) continue;
        const auto found = resolved.constFind(alias);
        if (found == resolved.cend()) resolved.insert(alias, i);
        else if (found.value() != i) { resolved.remove(alias); ambiguous.insert(alias); }
    }
    LegacyFrameDecoder decoder;
    if (!decoder.configure(all, indices, metadata.value("telemetryModel").toObject(), error)) return false;
    routes = decoder.routeConfiguration();
    FormulaEngine formulas; formulas.configure(all, &formulaErrors);
    QHash<QString, QVector<int>> provenance;
    for (int routeIndex = 0; routeIndex < routes.size(); ++routeIndex) {
        const auto value = routes[routeIndex];
        const auto route = value.toObject();
        QSet<QString> owners;
        for (const auto& id : route.value("telemetry").toArray()) owners.insert(id.toString());
        for (const auto& id : route.value("inheritedTelemetry").toArray()) owners.insert(id.toString());
        for (const auto& id : owners) provenance[id].append(routeIndex);
    }
    entries.reserve(all.size());
    for (int i = 0; i < all.size(); ++i) {
        const auto& d = all[i]; HistoryRecoveryEntry e; e.index = i; e.id = d.id;
        QSet<QString> conditions; conditionIds(d.decodeCondition, conditions);
        for (const auto routeIndex : provenance.value(d.id)) {
            const auto route = routes[routeIndex].toObject();
            e.routeLabels.append(route.value("label").toString());
            conditionIds(route.value("condition").toObject(), conditions);
            const auto inherited = route.value("inheritedConditions").toObject();
            conditionIds(inherited.value(d.id).toObject(), conditions);
            QJsonArray proofs;
            for (const auto& proof : route.value("sharedFieldProofs").toArray())
                if (proof.toObject().value("telemetryId").toString() == d.id) proofs.append(proof);
            e.routeProvenance.append(QJsonObject{{"route_index", routeIndex},
                {"label", route.value("label")}, {"kind", route.value("kind")},
                {"shared_field_proofs", proofs}});
        }
        e.routeLabels.removeDuplicates(); e.routeLabels.sort();
        e.conditionDependencyIds = sorted(conditions);
        if (d.isDerivedBitField && !d.sourceFieldId.trimmed().isEmpty())
            e.extractionDependencyIds.append(d.sourceFieldId.trimmed());
        e.category = HistoryRecoveryCategory::PacketLocal;
        const bool physical = !d.isDerived && (d.streamPosition >= 0 || !e.routeProvenance.isEmpty());
        if ((!d.isDerived && !physical) || (d.isDerived && !d.formula)) {
            e.category = HistoryRecoveryCategory::Unproven;
            e.reasons.append("No configured physical record or derived formula proves an observation source.");
        }
        QStringList dependencies;
        if (d.formula) dependencies = d.formula->dependencies;
        if (!d.signTelemetryId.trimmed().isEmpty()) dependencies.append(d.signTelemetryId.trimmed());
        dependencies.removeDuplicates();
        for (const auto& reference : dependencies) {
            if (!d.isDerived && reference == "raw") continue;
            const auto found = resolved.constFind(reference.trimmed());
            if (found == resolved.cend()) {
                e.category = HistoryRecoveryCategory::Unproven;
                e.reasons.append("Missing or ambiguous engineering dependency: " + reference);
                continue;
            }
            if (!e.dependencyIndices.contains(found.value())) {
                e.dependencyIndices.append(found.value()); e.dependencyIds.append(all[found.value()].id);
            }
        }
        e.triggerIndices = e.dependencyIndices;
        if (!d.isDerived && !e.triggerIndices.contains(i)) e.triggerIndices.prepend(i);
        for (const auto trigger : e.triggerIndices) e.triggerIds.append(all[trigger].id);
        if (e.category != HistoryRecoveryCategory::Unproven) {
            const bool hasOtherTrigger=std::any_of(e.triggerIndices.cbegin(),e.triggerIndices.cend(),
                [i](int trigger){return trigger!=i;});
            if (d.isDerived || hasOtherTrigger) {
                e.category = HistoryRecoveryCategory::Observational;
                e.reasons.append("Recompute at real dependency-update triggers using then-current engineering values, quality, age and observation context.");
            } else {
                e.reasons.append("Configured physical extraction and built-in raw-only conversion use this observation's payload; prior engineering values are not inputs.");
            }
            if (d.formula && d.formula->missingPolicy == MissingDependencyPolicy::KeepLast) {
                e.category = HistoryRecoveryCategory::Stateful;
                e.reasons.append("KeepLast retains the previous calculated result on failure; recover a valid predecessor or sequential dependency closure.");
            }
            const bool usesAst=!d.formula || (d.formula->type!=FormulaType::Polynomial
                && d.formula->type!=FormulaType::LookupTable && d.formula->type!=FormulaType::PiecewiseLinear);
            const bool rawInAst=d.formula && QRegularExpression("(?<![A-Za-z0-9_])raw(?![A-Za-z0-9_])",
                QRegularExpression::CaseInsensitiveOption).match(d.formula->expression).hasMatch();
            bool readsOwnEngineering = false;
            if (d.formula && usesAst) for (const auto& reference : dependencies)
                readsOwnEngineering = readsOwnEngineering || (resolved.value(reference.trimmed(), -1) == i
                    && references(d.formula->expression, reference.trimmed()));
            // FormulaEngine injects the sign reference into each raw token;
            // it need not appear in the user-entered expression itself.
            if (usesAst && resolved.value(d.signTelemetryId.trimmed(), -1)==i) {
                const bool hasRaw=!d.formula || d.formula->type==FormulaType::Linear
                    || (d.formula->type==FormulaType::Direct && d.formula->expression.trimmed().isEmpty())
                    || rawInAst;
                readsOwnEngineering=readsOwnEngineering || hasRaw;
            }
            if (readsOwnEngineering && (d.isDerived || hasOtherTrigger)) {
                e.category = HistoryRecoveryCategory::Stateful;
                e.reasons.append("An independent trigger can read this formula's previous engineering result without a fresh physical raw overwrite.");
            } else if (readsOwnEngineering && (!d.formula || d.formula->missingPolicy!=MissingDependencyPolicy::KeepLast)) {
                e.reasons.append("Only this physical field triggers evaluation; applyBatch replaces its engineering value from current raw, scale and bias before the formula reads the self alias. No previous engineering result is read.");
            }
            if (d.isDerived && d.formula && (!usesAst || rawInAst || d.formula->type==FormulaType::Linear
                || (d.formula->type==FormulaType::Direct && d.formula->expression.trimmed().isEmpty()))) {
                e.category=HistoryRecoveryCategory::Stateful;
                e.reasons.append("Derived raw has no physical overwrite; it contains the previous derived result and is a real history input.");
            }
        }
        if (d.formula) {
            QRegularExpression calls("([A-Za-z_][A-Za-z0-9_]*)\\s*\\(");
            auto matches = calls.globalMatch(d.formula->expression);
            while (matches.hasNext()) {
                const auto function = matches.next().captured(1).toLower();
                if (!pureFunctions.contains(function) && function != "and" && function != "or" && function != "not") {
                    e.category = HistoryRecoveryCategory::Unproven;
                    e.reasons.append("Function has no proven pure built-in contract: " + function);
                }
            }
        }
        if (duplicateIds.contains(d.id)) {
            e.category = HistoryRecoveryCategory::Unproven;
            e.reasons.append("Duplicate canonical ID does not identify one runtime observation.");
        }
        if (d.isDerived && e.triggerIndices.isEmpty()) {
            e.category = HistoryRecoveryCategory::Unproven;
            e.reasons.append("Derived formula has no dependency update trigger.");
        }
        for (const auto& formulaError : formulaErrors) {
            if (formulaError.startsWith(d.id + ":")
                || formulaError == "FORMULA_CIRCULAR_DEPENDENCY: " + d.id) {
                e.category = HistoryRecoveryCategory::Unproven; e.reasons.append(formulaError);
            }
        }
        if (!conditions.isEmpty()) e.reasons.append("Conditions read raw values from the selected payload; preserve complete routes and fallback proofs, not a cached value from another packet.");
        if (!e.extractionDependencyIds.isEmpty()) e.reasons.append("Bit-field parent is physical provenance, not automatically an engineering-state dependency.");
        entries.append(std::move(e));
    }
    // A consumer of an unproved/stateful computation cannot claim a direct
    // shortcut. Iterate the finite graph until classifications stop changing.
    bool changed = true;
    while (changed) {
        changed = false;
        for (auto& e : entries) for (const auto dep : e.dependencyIndices) {
            if (dep == e.index) continue;
            const auto upstream = entries[dep].category;
            if (upstream == HistoryRecoveryCategory::Unproven && e.category != upstream) {
                e.category = upstream; e.reasons.append("Unproved dependency closure: " + entries[dep].id); changed = true;
            } else if (upstream == HistoryRecoveryCategory::Stateful
                       && e.category != HistoryRecoveryCategory::Unproven
                       && e.category != HistoryRecoveryCategory::Stateful) {
                e.category = upstream; e.reasons.append("Stateful dependency closure: " + entries[dep].id); changed = true;
            }
        }
    }
    for (auto& e : entries) e.packetLocalProof = e.category == HistoryRecoveryCategory::PacketLocal;
    if (error) error->clear(); return true;
}

QJsonObject HistoryRecoveryPlan::diagnostics() const
{
    QJsonObject classes;
    for (const auto code : {"A", "B", "C", "D"}) classes.insert(code, QJsonObject{{"count", 0}, {"ids", QJsonArray{}}, {"entries", QJsonArray{}}});
    for (const auto& e : entries) {
        const auto code = categoryCode(e.category); auto group = classes.value(code).toObject();
        auto ids = group.value("ids").toArray(); ids.append(e.id);
        auto values = group.value("entries").toArray();
        values.append(QJsonObject{{"index", e.index}, {"id", e.id}, {"category", code},
            {"dependencies", QJsonArray::fromStringList(e.dependencyIds)},
            {"triggers", QJsonArray::fromStringList(e.triggerIds)},
            {"physical_dependencies", QJsonArray::fromStringList(e.extractionDependencyIds)},
            {"condition_dependencies", QJsonArray::fromStringList(e.conditionDependencyIds)},
            {"routes", QJsonArray::fromStringList(e.routeLabels)},
            {"route_provenance", e.routeProvenance}, {"reasons", QJsonArray::fromStringList(e.reasons)},
            {"packet_local_proof", e.packetLocalProof}});
        group.insert("count", ids.size()); group.insert("ids", ids); group.insert("entries", values); classes.insert(code, group);
    }
    return {{"catalog_count", entries.size()}, {"classes", classes},
            {"formula_errors", QJsonArray::fromStringList(formulaErrors)}, {"routes", routes},
            {"contract", "A payload-local; B historical trigger observations; C sequential/checkpoint state; D conservative unproved closure"}};
}
