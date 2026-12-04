#include "HistoryCurrentProtocol.h"
#include "HistoryDecodePlan.h"
#include "HistorySql.h"
#include <QMutexLocker>
#include <QSet>
#include <QUuid>
#include "ProtocolJsonCodec.h"
#include <QCryptographicHash>
#include <QJsonDocument>
#include <QJsonArray>
HistoryCurrentProtocol::HistoryCurrentProtocol()
    : identity_(QUuid::createUuid().toString(QUuid::WithoutBraces)) {}
void HistoryCurrentProtocol::setCurrent(const QVector<TelemetryDefinition>& definitions, const QJsonObject& metadata) {
    // This internal key skips expensive decoding of identical configurations.
    // No protocol text is persisted and it is never used as a historical protocol.
    QJsonArray fields;
    for (const auto& definition : definitions)
        fields.append(ProtocolJsonCodec::definitionToJsonObject(definition));
    // Old sidecars may contain offsets produced by fixed 182-byte slicing.
    // Their packet-route evidence cannot be reused by protocol-sized framing.
    QJsonObject configuration{{"definitions",fields},{"metadata",metadata},{"datagram_framing_schema",2}};
    const QString fingerprint=QString::fromLatin1(QCryptographicHash::hash(QJsonDocument(configuration).toJson(QJsonDocument::Compact),QCryptographicHash::Sha256).toHex());
    std::shared_ptr<const HistoryDecodePlanConfiguration> previousConfiguration;
    QList<QueryPlanEntry> previousPlans;
    {
        QWriteLocker locker(&lock_);
        definitions_ = definitions;
        metadata_ = metadata;
        fingerprint_ = fingerprint;
        previousConfiguration.swap(queryConfiguration_);
        previousPlans.swap(queryPlans_);
        generation_.fetch_add(1);
    }
    // Release the old configuration/plan owners outside the protocol lock.
}
QString HistoryCurrentProtocol::decodeFingerprint(quint64 expected) const {
    QReadLocker locker(&lock_);ensureCurrent(expected);return fingerprint_;
}
bool HistoryCurrentProtocol::isLoaded() const {
    QReadLocker locker(&lock_);
    return !definitions_.isEmpty();
}
void HistoryCurrentProtocol::ensureCurrent(quint64 expectedGeneration) const {
    if (generation_.load() != expectedGeneration)
        HistorySql::fail(QStringLiteral("当前遥测协议已变化，请重新执行历史查询。"));
}
void HistoryCurrentProtocol::configure(quint64 expectedGeneration,
    const std::function<void(const QVector<TelemetryDefinition>&, const QJsonObject&)>& reader) const {
    QReadLocker locker(&lock_);
    ensureCurrent(expectedGeneration);
    if (definitions_.isEmpty()) HistorySql::fail(QStringLiteral("请先加载遥测协议。"));
    reader(definitions_, metadata_);
    ensureCurrent(expectedGeneration);
}

std::shared_ptr<const HistoryDecodePlan> HistoryCurrentProtocol::queryPlan(
    quint64 expected, const QStringList& ids, QString* error, bool* cacheHit) const {
    if (cacheHit) *cacheHit = false;
    const auto changed = [&]() -> std::shared_ptr<const HistoryDecodePlan> {
        if (error) *error = QStringLiteral("当前遥测协议已变化，请重新执行历史查询。");
        return {};
    };
    const auto unloaded = [&]() -> std::shared_ptr<const HistoryDecodePlan> {
        if (error) *error = QStringLiteral("请先加载遥测协议。");
        return {};
    };
    QStringList requested;
    QSet<QString> seen;
    for (const auto& id : ids) {
        const QString trimmed = id.trimmed();
        if (!seen.contains(trimmed)) {
            seen.insert(trimmed);
            requested.append(trimmed);
        }
    }
    std::shared_ptr<const HistoryDecodePlanConfiguration> configuration;
    {
        QWriteLocker locker(&lock_);
        if (generation_.load() != expected) return changed();
        if (definitions_.isEmpty()) return unloaded();
        for (qsizetype i = 0; i < queryPlans_.size(); ++i) {
            if (queryPlans_[i].ids != requested) continue;
            const auto plan = queryPlans_[i].plan;
            queryPlans_.append(queryPlans_.takeAt(i));
            if (error) error->clear();
            if (cacheHit) *cacheHit = true;
            return plan;
        }
        configuration = queryConfiguration_;
    }
    if (!configuration) {
        // Only background callers serialize here. setCurrent() never waits
        // for this potentially expensive complete-route configuration.
        QMutexLocker buildLocker(&queryConfigurationBuildMutex_);
        QVector<TelemetryDefinition> definitions;
        QJsonObject metadata;
        {
            QReadLocker locker(&lock_);
            if (generation_.load() != expected) return changed();
            if (definitions_.isEmpty()) return unloaded();
            configuration = queryConfiguration_;
            if (!configuration) {
                definitions = definitions_;
                metadata = metadata_;
            }
        }
        if (!configuration) {
            auto candidate = HistoryDecodePlan::configureProtocol(definitions, metadata, error);
            if (generation_.load() != expected) return changed();
            if (!candidate) return {};
            QWriteLocker locker(&lock_);
            if (generation_.load() != expected) return changed();
            queryConfiguration_ = candidate;
            configuration = std::move(candidate);
        }
    }
    auto candidate = std::make_shared<HistoryDecodePlan>();
    const bool built = candidate->buildFromConfigured(configuration, requested, error);
    if (generation_.load() != expected) return changed();
    if (!built) return {};
    std::shared_ptr<const HistoryDecodePlan> evicted;
    {
        QWriteLocker locker(&lock_);
        if (generation_.load() != expected) return changed();
        // Another query may have projected this same set while we were outside
        // the lock. Keep one shared immutable result, not duplicate owners.
        for (qsizetype i = 0; i < queryPlans_.size(); ++i) {
            if (queryPlans_[i].ids != requested) continue;
            const auto plan = queryPlans_[i].plan;
            queryPlans_.append(queryPlans_.takeAt(i));
            if (cacheHit) *cacheHit = true;
            if (error) error->clear();
            return plan;
        }
        queryPlans_.append(QueryPlanEntry{requested, candidate});
        if (queryPlans_.size() > 4) evicted = queryPlans_.takeFirst().plan;
    }
    if (error) error->clear();
    return candidate;
}
