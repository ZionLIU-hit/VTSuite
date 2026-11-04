#include "MonitoringSessionManager.h"

#include "MonitoringProfileStore.h"
#include "MonitoringRuntime.h"

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}
}

MonitoringSessionManager::MonitoringSessionManager(
    const TelemetryStore* telemetry, MonitoringProfileStore* profiles,
    MonitoringRuntime* primaryRuntime, QObject* parent)
    : QObject(parent), telemetry_(telemetry), profiles_(profiles),
      primaryRuntime_(primaryRuntime)
{
    if (profiles_) profiles_->alarmEvents(); // Recover the archive index once, never at UI refresh.
}

MonitoringSessionManager::~MonitoringSessionManager()
{
    stopAll();
}

void MonitoringSessionManager::connectRuntime(
    const QString& profileId, MonitoringRuntime* runtime)
{
    connect(runtime, &MonitoringRuntime::sessionStateChanged, this,
            [this, profileId](MonitoringSessionState state) {
        emit sessionStateChanged(profileId, state);
        emit activeSessionsChanged();
    });
    connect(runtime, &MonitoringRuntime::eventRecorded, this,
            [this, profileId](const QJsonObject& event) {
        emit eventRecorded(profileId, event);
        emit alarmCountsChanged();
    });
}

int MonitoringSessionManager::activeAlarmCount() const
{
    return activeAlarms().size();
}

bool MonitoringSessionManager::belongsToLatestSession(const QJsonObject& alarm) const
{
    const auto* runtime = existingRuntime(alarm.value("profile_id").toString());
    return runtime && !runtime->sessionId().isEmpty()
        && alarm.value("session_id").toString() == runtime->sessionId();
}

int MonitoringSessionManager::latestSessionPendingAlarmCount(const QString& profileId) const
{
    return latestSessionPendingAlarms(profileId).size();
}

QJsonArray MonitoringSessionManager::latestSessionPendingAlarms(const QString& profileId) const
{
    QJsonArray result;
    if (profiles_) for (const auto& value : profiles_->alarmEvents(profileId)) {
        const auto alarm = value.toObject();
        if (belongsToLatestSession(alarm) && !alarm.value("acknowledged").toBool())
            result.append(value);
    }
    return result;
}

int MonitoringSessionManager::historicalPendingAlarmCount() const
{
    return profiles_ ? profiles_->historicalPendingAlarmCount() : 0;
}

QJsonArray MonitoringSessionManager::activeAlarms() const
{
    QJsonArray result;
    if (profiles_) for (const auto& value : profiles_->alarmEvents())
        if (belongsToLatestSession(value.toObject()) && value.toObject().value("active").toBool()) result.append(value);
    return result;
}

QJsonArray MonitoringSessionManager::historicalPendingAlarms() const
{
    QJsonArray result;
    if (profiles_) for (const auto& value : profiles_->alarmEvents()) {
        const auto alarm = value.toObject();
        if (!alarm.value("active").toBool() && !alarm.value("acknowledged").toBool()) result.append(value);
    }
    return result;
}

bool MonitoringSessionManager::acknowledge(const QString& profileId, const QString& eventId, QString* error)
{
    if (!profiles_) return fail(error, QStringLiteral("监视事件存储不可用。"));
    QJsonObject alarm;
    for (const auto& value : profiles_->alarmEvents(profileId, error))
        if (value.toObject().value("event_id").toString() == eventId) { alarm = value.toObject(); break; }
    if (alarm.isEmpty()) return fail(error, QStringLiteral("告警事件不存在。"));
    if (alarm.value("acknowledged").toBool()) { if (error) error->clear(); return true; }
    auto* runtime = existingRuntime(profileId);
    if (runtime && runtime->sessionState() != MonitoringSessionState::Stopped
        && runtime->sessionId() == alarm.value("session_id").toString())
        return runtime->acknowledge(eventId, error);
    QJsonObject appended;
    if (!profiles_->acknowledgeEvent(profileId, eventId, error, &appended)) return false;
    if (!appended.isEmpty()) emit eventRecorded(profileId, appended);
    emit alarmCountsChanged();
    return true;
}

MonitoringRuntime* MonitoringSessionManager::runtimeFor(const QString& profileId)
{
    if (profileId.isEmpty()) return nullptr;
    if (MonitoringRuntime* existing = runtimes_.value(profileId)) return existing;
    MonitoringRuntime* runtime = nullptr;
    if (primaryRuntime_ && primaryProfileId_.isEmpty()) {
        runtime = primaryRuntime_;
        primaryProfileId_ = profileId;
    } else {
        runtime = new MonitoringRuntime(telemetry_, profiles_, this);
    }
    runtimes_.insert(profileId, runtime);
    connectRuntime(profileId, runtime);
    return runtime;
}

MonitoringRuntime* MonitoringSessionManager::existingRuntime(const QString& profileId) const
{
    return runtimes_.value(profileId);
}

MonitoringSessionState MonitoringSessionManager::state(const QString& profileId) const
{
    const MonitoringRuntime* runtime = existingRuntime(profileId);
    return runtime ? runtime->sessionState() : MonitoringSessionState::Stopped;
}

bool MonitoringSessionManager::isActive(const QString& profileId) const
{
    return state(profileId) != MonitoringSessionState::Stopped;
}

QStringList MonitoringSessionManager::activeProfileIds() const
{
    QStringList ids;
    for (auto it = runtimes_.cbegin(); it != runtimes_.cend(); ++it)
        if (it.value()->sessionState() != MonitoringSessionState::Stopped)
            ids.append(it.key());
    ids.sort(Qt::CaseInsensitive);
    return ids;
}

bool MonitoringSessionManager::start(const QString& profileId, QString* error)
{
    if (profileId.isEmpty() || !profiles_)
        return fail(error, QStringLiteral("请选择监视准则。"));
    if (isActive(profileId)) {
        if (error) error->clear();
        return true;
    }
    MonitoringProfile snapshot;
    if (!profiles_->load(profileId, &snapshot, error)) return false;
    return runtimeFor(profileId)->start(snapshot, error);
}

bool MonitoringSessionManager::pause(const QString& profileId, QString* error)
{
    MonitoringRuntime* runtime = existingRuntime(profileId);
    return runtime ? runtime->pause(error)
                   : fail(error, QStringLiteral("该准则没有运行会话。"));
}

bool MonitoringSessionManager::resume(const QString& profileId, QString* error)
{
    MonitoringRuntime* runtime = existingRuntime(profileId);
    return runtime ? runtime->resume(error)
                   : fail(error, QStringLiteral("该准则没有暂停会话。"));
}

bool MonitoringSessionManager::stop(const QString& profileId, QString* error)
{
    MonitoringRuntime* runtime = existingRuntime(profileId);
    return runtime ? runtime->stop(error)
                   : fail(error, QStringLiteral("该准则没有运行会话。"));
}

bool MonitoringSessionManager::stopAll(QString* error)
{
    QString firstError;
    for (const QString& profileId : activeProfileIds()) {
        QString stopError;
        if (!stop(profileId, &stopError) && firstError.isEmpty()) firstError = stopError;
    }
    if (error) *error = firstError;
    return firstError.isEmpty();
}

void MonitoringSessionManager::evaluateNow()
{
    for (MonitoringRuntime* runtime : runtimes_)
        if (runtime->sessionState() != MonitoringSessionState::Stopped)
            runtime->evaluateNow();
}
