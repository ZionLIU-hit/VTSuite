#include "MonitoringWorkspaceEventFeed.h"
#include "MonitoringProfile.h"

#include <QDateTime>
#include <algorithm>
#include <queue>

namespace {
qint64 normalizedTimestampMs(const QJsonObject& event);
qint64 eventTime(const QJsonObject& event)
{
    return normalizedTimestampMs(event);
}

qint64 normalizedTimestampMs(const QJsonObject& event)
{
    for (const auto* field : {"confirmed_at_utc", "occurred_at_utc", "observed_at_utc"}) {
        const QString text = event.value(QLatin1String(field)).toString();
        QDateTime time = QDateTime::fromString(text, Qt::ISODateWithMs);
        if (!time.isValid()) time = QDateTime::fromString(text, Qt::ISODate);
        if (time.isValid()) return time.toUTC().toMSecsSinceEpoch();
    }
    return 0;
}
QString identity(const QString& profile, const QString& id) { return profile + QChar(0x1f) + id; }
QString archiveStream(const QJsonObject& event) { return event.value(QStringLiteral("_workspace_archive_stream")).toString(); }
qint64 archiveSequence(const QJsonObject& event) { return event.value(QStringLiteral("_workspace_archive_sequence")).toString().toLongLong(); }
const QStringList& positionFields()
{
    static const QStringList fields{QStringLiteral("_workspace_archive_stream"),
        QStringLiteral("_workspace_archive_sequence")};
    return fields;
}
}

bool MonitoringWorkspaceEventFeed::collect(const QString& sourceProfileId, QJsonObject event)
{
    if (event.isEmpty()) return false;
    if (event.value("profile_id").toString().isEmpty()) event.insert("profile_id", sourceProfileId);
    const QString profileId = event.value("profile_id").toString();
    const QString eventId = event.value("event_id").toString();
    const QString relatedId = event.value("related_event_id").toString();
    const QString kind = event.value("kind").toString();
    bool changed = false;
    if (!relatedId.isEmpty()) {
        const auto related = index_.constFind(identity(profileId, relatedId));
        if (related != index_.cend()) {
            auto& previous = events_[*related];
            const auto before = previous;
            if (kind == "ALARM_ACKNOWLEDGED") { previous.insert("acknowledged", true);previous.insert("acknowledged_at_utc",event.value("occurred_at_utc")); }
            else if (kind == "ALARM_RECOVERED" || kind == "PROMPT_RECOVERED"
                || kind == "VIOLATION_ENDED" || kind == "EVENT_ENDED") {
                previous.insert("active", false);
                previous.insert("recovered_at_utc", event.value("observed_at_utc").toString(
                    event.value("occurred_at_utc").toString()));
            }
            changed = isVisible(previous) && previous != before;
        }
    }
    const QString key = identity(profileId, eventId);
    auto found = eventId.isEmpty() ? index_.cend() : index_.constFind(key);
    qsizetype position;
    if (found != index_.cend()) {
        position = *found;
        const auto previous = events_.at(position);
        for (const auto& field : positionFields())
            if (!event.contains(field) && previous.contains(field)) event.insert(field, previous.value(field));
        if (previous.value("acknowledged").toBool()) event.insert("acknowledged", true);
        if(!previous.value("acknowledged_at_utc").toString().isEmpty())
            event.insert("acknowledged_at_utc",previous.value("acknowledged_at_utc"));
        if(previous.contains("active")&&!previous.value("active").toBool()&&monitoringEventNeedsAcknowledgement(previous))
            event.insert("active",false);
        if (!previous.value("recovered_at_utc").toString().isEmpty()) {
            event.insert("active", false);
            event.insert("recovered_at_utc", previous.value("recovered_at_utc"));
        }
        if (previous != event) { events_[position] = event; changed |= isVisible(event); }
    } else {
        position = events_.size();
        events_.append(event);
        if (!eventId.isEmpty()) index_.insert(key, position);
        recent_.append(position);
        if (matches(event,View::Alarms)) recentAlarms_.append(position);
        if (matches(event,View::Important)) recentImportant_.append(position);
        if (matches(event,View::Run)) recentRun_.append(position);
        for(auto* cache:{&recent_,&recentAlarms_,&recentImportant_,&recentRun_})
            if(cache->size()>100)cache->removeFirst();
        changed = isVisible(event);
    }
    return changed;
}

void MonitoringWorkspaceEventFeed::setDisplayBoundary(const QJsonObject& boundary)
{
    boundarySequences_.clear();
    boundaryTailEventIds_.clear();
    hiddenUnpositionedEventIds_.clear();
    const QJsonObject streams = boundary.value(QStringLiteral("streams")).toObject();
    for (auto it = streams.begin(); it != streams.end(); ++it) {
        const QJsonObject tail = it.value().toObject();
        const qint64 sequence = tail.value(QStringLiteral("sequence")).toString().toLongLong();
        const QString eventId = tail.value(QStringLiteral("event_id")).toString();
        if (sequence <= 0) continue;
        boundarySequences_.insert(it.key(), sequence);
        boundaryTailEventIds_.insert(it.key(), eventId);
    }
    for (const auto& value : boundary.value(QStringLiteral("unpositioned_event_ids")).toArray()) {
        const auto identityValue = value.toObject();
        const QString profileId = identityValue.value(QStringLiteral("profile_id")).toString();
        const QString eventId = identityValue.value(QStringLiteral("event_id")).toString();
        if (!eventId.isEmpty()) hiddenUnpositionedEventIds_.insert(identity(profileId, eventId));
    }
}

bool MonitoringWorkspaceEventFeed::isVisible(const QJsonObject& event) const
{
    const QString stream = archiveStream(event);
    const QString eventId = event.value(QStringLiteral("event_id")).toString();
    if (stream.isEmpty())
        return !hiddenUnpositionedEventIds_.contains(identity(event.value(QStringLiteral("profile_id")).toString(), eventId));
    const auto boundary = boundarySequences_.constFind(stream);
    if (boundary == boundarySequences_.cend()) return true;
    const qint64 sequence = archiveSequence(event);
    if (sequence > 0) return sequence > *boundary;
    return eventId != boundaryTailEventIds_.value(stream);
}

void MonitoringWorkspaceEventFeed::clear(const QJsonObject& archiveBoundary)
{
    setDisplayBoundary(boundaryAfterClear(archiveBoundary));
    recent_.clear();
    recentAlarms_.clear();
    recentImportant_.clear();recentRun_.clear();
}

QJsonObject MonitoringWorkspaceEventFeed::boundaryAfterClear(const QJsonObject& archiveBoundary) const
{
    QJsonObject boundary = archiveBoundary;
    QJsonObject streams = boundary.value(QStringLiteral("streams")).toObject();
    QSet<QString> unpositioned;
    for (const auto& value : boundary.value(QStringLiteral("unpositioned_event_ids")).toArray()) {
        const auto identityValue = value.toObject();
        const QString eventId = identityValue.value(QStringLiteral("event_id")).toString();
        if (!eventId.isEmpty()) unpositioned.insert(identity(identityValue.value(QStringLiteral("profile_id")).toString(), eventId));
    }
    if (archiveBoundary.isEmpty()) streams = {};
    for (const auto& event : events_) {
        const QString stream = archiveStream(event);
        const qint64 sequence = archiveSequence(event);
        const QString eventId = event.value(QStringLiteral("event_id")).toString();
        if (!stream.isEmpty() && sequence > 0) {
            auto tail = streams.value(stream).toObject();
            if (sequence > tail.value(QStringLiteral("sequence")).toString().toLongLong())
                streams.insert(stream, QJsonObject{{QStringLiteral("sequence"), QString::number(sequence)},
                    {QStringLiteral("event_id"), eventId},
                    {QStringLiteral("profile_id"), event.value(QStringLiteral("profile_id"))}});
        } else if (!eventId.isEmpty())
            unpositioned.insert(identity(event.value(QStringLiteral("profile_id")).toString(), eventId));
    }
    QJsonArray unpositionedIds;
    for (const auto& key : unpositioned) {
        const qsizetype separator = key.indexOf(QChar(0x1f));
        unpositionedIds.append(QJsonObject{{QStringLiteral("profile_id"), key.left(separator)},
            {QStringLiteral("event_id"), key.mid(separator + 1)}});
    }
    boundary.insert(QStringLiteral("streams"), streams);
    boundary.insert(QStringLiteral("unpositioned_event_ids"), unpositionedIds);
    return boundary;
}

bool MonitoringWorkspaceEventFeed::contains(const QString& profileId, const QString& eventId) const
{
    return !eventId.isEmpty() && index_.contains(identity(profileId, eventId));
}

bool MonitoringWorkspaceEventFeed::isVisible(const QString& profileId, const QString& eventId) const
{
    const auto found = index_.constFind(identity(profileId, eventId));
    return found != index_.cend() && isVisible(events_.at(*found));
}

QJsonArray MonitoringWorkspaceEventFeed::visibleSnapshot() const
{
    QJsonArray result;
    for (const auto& event : events_) if (isVisible(event)) result.append(event);
    return result;
}

QJsonObject MonitoringWorkspaceEventFeed::displayBoundary() const
{
    QJsonObject streams;
    for (auto it = boundarySequences_.cbegin(); it != boundarySequences_.cend(); ++it)
        streams.insert(it.key(), QJsonObject{{QStringLiteral("sequence"), QString::number(it.value())},
            {QStringLiteral("event_id"), boundaryTailEventIds_.value(it.key())}});
    QJsonArray unpositioned;
    for (const auto& key : hiddenUnpositionedEventIds_) {
        const qsizetype separator = key.indexOf(QChar(0x1f));
        unpositioned.append(QJsonObject{{QStringLiteral("profile_id"), key.left(separator)},
            {QStringLiteral("event_id"), key.mid(separator + 1)}});
    }
    return {{QStringLiteral("schema_version"), 1}, {QStringLiteral("streams"), streams},
        {QStringLiteral("unpositioned_event_ids"), unpositioned}};
}

qsizetype MonitoringWorkspaceEventFeed::visibleSize() const
{
    qsizetype count = 0;
    for (const auto& event : events_) if (isVisible(event)) ++count;
    return count;
}

QJsonArray MonitoringWorkspaceEventFeed::displayed(const QString& currentProfileId, bool alarmsOnly,
    const QString& retainedProfileId, const QString& retainedEventId) const
{
    return displayed(currentProfileId,alarmsOnly?View::Alarms:View::All,retainedProfileId,retainedEventId);
}

bool MonitoringWorkspaceEventFeed::matches(const QJsonObject& event,View view)
{
    if(view==View::Important)return monitoringEventIsImportant(event);
    if(view==View::Alarms)return monitoringEventClass(event)=="ALARM";
    if(view==View::Run) {
        const QString kind = event.value("kind").toString();
        return kind == "SESSION_STARTED" || kind == "SESSION_PAUSED"
            || kind == "SESSION_RESUMED" || kind == "SESSION_STOPPED"
            || kind == "SESSION_COMPLETED" || kind == "SESSION_ABORTED"
            || kind == "EVENT_STARTED" || kind == "EVENT_ENDED"
            || kind == "JUDGEMENT_CYCLE_STARTED" || kind == "JUDGEMENT_CYCLE_ENDED"
            || kind == "CYCLE_ENDED"
            || kind == "RULE_PASSED" || kind == "RULE_FAILED";
    }
    if(view==View::ActiveAlarms)return monitoringEventNeedsAcknowledgement(event)&&event.value("active").toBool();
    if(view==View::PendingAlarms)return monitoringEventNeedsAcknowledgement(event)&&!event.value("active").toBool()&&!event.value("acknowledged").toBool();
    return true;
}

QJsonArray MonitoringWorkspaceEventFeed::displayed(const QString& currentProfileId, View view,
    const QString& retainedProfileId,const QString& retainedEventId,
    const QString& profileFilterId,
    const std::function<bool(const QJsonObject&)>& extraFilter,
    const QJsonArray& retainedEvents) const
{
    Q_UNUSED(currentProfileId);
    QSet<QString> retainedIdentities;
    if (!retainedEventId.isEmpty())
        retainedIdentities.insert(identity(retainedProfileId, retainedEventId));
    for (const QJsonValue& value : retainedEvents) {
        const QJsonObject event = value.toObject();
        const QString eventId = event.value(QStringLiteral("event_id")).toString();
        if (!eventId.isEmpty())
            retainedIdentities.insert(identity(
                event.value(QStringLiteral("profile_id")).toString(), eventId));
    }
    const auto newer = [this](qsizetype a, qsizetype b) {
        const qint64 ta = eventTime(events_.at(a)), tb = eventTime(events_.at(b));
        return ta == tb ? a > b : ta > tb;
    };
    std::priority_queue<qsizetype, QVector<qsizetype>, decltype(newer)> latest(newer);
    QSet<qsizetype> retainedRows;
    for (qsizetype row = 0; row < events_.size(); ++row) {
        const QJsonObject& event = events_.at(row);
        if (!isVisible(event) || !matches(event, view)) continue;
        if (!profileFilterId.isEmpty()
            && event.value(QStringLiteral("profile_id")).toString() != profileFilterId) continue;
        if (extraFilter && !extraFilter(event)) continue;
        if (retainedIdentities.contains(identity(
                event.value(QStringLiteral("profile_id")).toString(),
                event.value(QStringLiteral("event_id")).toString())))
            retainedRows.insert(row);
        if (latest.size() < 100) latest.push(row);
        else if (newer(row, latest.top())) { latest.pop(); latest.push(row); }
    }
    QVector<qsizetype> matchingRows;
    matchingRows.reserve(static_cast<qsizetype>(latest.size()));
    while (!latest.empty()) { matchingRows.append(latest.top()); latest.pop(); }
    for (const qsizetype row : retainedRows)
        if (!matchingRows.contains(row)) matchingRows.append(row);
    std::sort(matchingRows.begin(), matchingRows.end(), [this](qsizetype a, qsizetype b) {
        const qint64 ta = eventTime(events_.at(a)), tb = eventTime(events_.at(b));
        return ta == tb ? a < b : ta < tb;
    });
    while (matchingRows.size() > 100) {
        auto removable = std::find_if(matchingRows.cbegin(), matchingRows.cend(),
            [&retainedRows](qsizetype row) { return !retainedRows.contains(row); });
        if (removable == matchingRows.cend()) break;
        matchingRows.erase(removable);
    }
    QJsonArray result;
    for (auto it = matchingRows.crbegin(); it != matchingRows.crend(); ++it)
        result.append(events_.at(*it));
    return result;
}
