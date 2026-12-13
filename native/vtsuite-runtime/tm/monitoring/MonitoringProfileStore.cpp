#include "MonitoringProfileStore.h"

#include "MonitoringProfileCodec.h"

#include <QDir>
#include <QCoreApplication>
#include <QDateTime>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QHash>
#include <QMutex>
#include <QMutexLocker>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QTextStream>

#include <algorithm>
#include <functional>
#include <utility>

namespace {
struct RecentWorkspaceEvent
{
    QJsonObject event;
    QString identity;
    qint64 timeMs = 0;
    QString eventId;
    QString stream;
    qint64 appendSequence = 0;
};
}

struct MonitoringProfileStore::ArchiveCache
{
    bool ready = false;
    bool recoveryNeeded = false;
    QHash<QString, QString> paths;
    QHash<QString, QJsonObject> metadata;
    QHash<QString, QStringList> legacyPaths;
    QHash<QString, QJsonObject> alarms;
    QSet<QString> vtpEventProfileIds;
    QHash<QString, QSet<const MonitoringProfileStore*>> liveOwners;
    QHash<QString, int> activeByProfile;
    QHash<QString, int> pendingByProfile;
    QHash<QString, qint64> streamSequence;
    QHash<QString, QString> streamTailEventIds;
    QHash<QString, QString> streamProfileIds;
    QHash<QString, QString> sessionStreams;
    QJsonObject workspaceEventDisplayBoundary;
    QVector<RecentWorkspaceEvent> recentAllEvents;
    QVector<RecentWorkspaceEvent> recentImportantEvents;
    QVector<RecentWorkspaceEvent> recentRunEvents;
    int activeCount = 0;
    int pendingCount = 0;
};

namespace {
bool fail(QString* error, const QString& message)
{
    if (error) *error = message;
    return false;
}

bool safeId(const QString& id)
{
    static const QRegularExpression pattern(QStringLiteral("^[A-Za-z0-9_-]+$"));
    return pattern.match(id).hasMatch();
}

QString safeProfileFileStem(const QString& name)
{
    QString stem = name.trimmed();
    for (QChar& character : stem) {
        if (character.category() == QChar::Other_Control
            || QStringLiteral("<>:\"/\\|?*").contains(character))
            character = QLatin1Char('_');
    }
    while (stem.endsWith(QLatin1Char('.')) || stem.endsWith(QLatin1Char(' ')))
        stem.chop(1);
    if (stem.isEmpty()) stem = QStringLiteral("监视准则");
    const QString deviceName = stem.section(QLatin1Char('.'), 0, 0).toUpper();
    static const QSet<QString> reservedNames{
        QStringLiteral("CON"), QStringLiteral("PRN"), QStringLiteral("AUX"),
        QStringLiteral("NUL"), QStringLiteral("COM1"), QStringLiteral("COM2"),
        QStringLiteral("COM3"), QStringLiteral("COM4"), QStringLiteral("COM5"),
        QStringLiteral("COM6"), QStringLiteral("COM7"), QStringLiteral("COM8"),
        QStringLiteral("COM9"), QStringLiteral("LPT1"), QStringLiteral("LPT2"),
        QStringLiteral("LPT3"), QStringLiteral("LPT4"), QStringLiteral("LPT5"),
        QStringLiteral("LPT6"), QStringLiteral("LPT7"), QStringLiteral("LPT8"),
        QStringLiteral("LPT9")};
    if (reservedNames.contains(deviceName)) stem += QLatin1Char('_');
    return stem;
}

QString identityKey(const QString& profileId, const QString& id)
{
    return profileId + QChar(0x1f) + id;
}

bool isAlarmOccurrence(const QJsonObject& event)
{
    const QString kind = event.value("kind").toString();
    return kind == "ALARM_STARTED" || kind == "ALARM_OCCURRED"
        || (kind == "COUNTER_INCREASED" && event.value("event_class").toString() == "ALARM");
}

QString eventTime(const QJsonObject& event)
{
    QString time = event.value("occurred_at_utc").toString();
    if (time.isEmpty()) time = event.value("recorded_at_utc").toString();
    return time;
}

qint64 eventTimeMs(const QJsonObject& event)
{
    for (const auto* field : {"confirmed_at_utc", "occurred_at_utc", "observed_at_utc"}) {
        const QString text = event.value(QLatin1String(field)).toString();
        QDateTime value = QDateTime::fromString(text, Qt::ISODateWithMs);
        if (!value.isValid()) value = QDateTime::fromString(text, Qt::ISODate);
        if (value.isValid()) return value.toUTC().toMSecsSinceEpoch();
    }
    return 0;
}

bool isRunRecord(const QJsonObject& event)
{
    const QString kind = event.value(QStringLiteral("kind")).toString();
    return kind == QStringLiteral("SESSION_STARTED") || kind == QStringLiteral("SESSION_PAUSED")
        || kind == QStringLiteral("SESSION_RESUMED") || kind == QStringLiteral("SESSION_STOPPED")
        || kind == QStringLiteral("SESSION_COMPLETED") || kind == QStringLiteral("SESSION_ABORTED")
        || kind == QStringLiteral("EVENT_STARTED") || kind == QStringLiteral("EVENT_ENDED")
        || kind == QStringLiteral("JUDGEMENT_CYCLE_STARTED") || kind == QStringLiteral("JUDGEMENT_CYCLE_ENDED")
        || kind == QStringLiteral("CYCLE_ENDED") || kind == QStringLiteral("RULE_PASSED")
        || kind == QStringLiteral("RULE_FAILED");
}

QString workspaceEventIdentity(const QJsonObject& event)
{
    const QString profileId = event.value(QStringLiteral("profile_id")).toString();
    const QString eventId = event.value(QStringLiteral("event_id")).toString();
    if (!eventId.isEmpty()) return identityKey(profileId, eventId);
    return identityKey(event.value(QStringLiteral("_workspace_archive_stream")).toString(),
        event.value(QStringLiteral("_workspace_archive_sequence")).toString());
}

bool workspaceEventAfterBoundary(const QJsonObject& event, const QJsonObject& boundary)
{
    const QString stream = event.value(QStringLiteral("_workspace_archive_stream")).toString();
    const QString eventId = event.value(QStringLiteral("event_id")).toString();
    if (stream.isEmpty()) {
        const QString profileId = event.value(QStringLiteral("profile_id")).toString();
        for (const QJsonValue& value : boundary.value(QStringLiteral("unpositioned_event_ids")).toArray()) {
            const QJsonObject hidden = value.toObject();
            if (hidden.value(QStringLiteral("profile_id")).toString() == profileId
                && hidden.value(QStringLiteral("event_id")).toString() == eventId)
                return false;
        }
        return true;
    }

    const QJsonObject tail = boundary.value(QStringLiteral("streams")).toObject()
        .value(stream).toObject();
    if (tail.isEmpty()) return true;
    const qint64 sequence = event.value(QStringLiteral("_workspace_archive_sequence"))
        .toString().toLongLong();
    const qint64 boundarySequence = tail.value(QStringLiteral("sequence"))
        .toString().toLongLong();
    if (sequence > 0) return sequence > boundarySequence;
    return eventId != tail.value(QStringLiteral("event_id")).toString();
}

bool newerWorkspaceEvent(const RecentWorkspaceEvent& left, const RecentWorkspaceEvent& right)
{
    if (left.timeMs != right.timeMs) return left.timeMs > right.timeMs;
    // Archive-relative stream paths provide a stable cross-stream tie-break;
    // sequence is the authoritative order within one append stream.
    if (left.stream != right.stream) return left.stream > right.stream;
    if (left.appendSequence != right.appendSequence) return left.appendSequence > right.appendSequence;
    if (left.eventId != right.eventId) return left.eventId > right.eventId;
    return left.identity > right.identity;
}

void rememberRecent(QVector<RecentWorkspaceEvent>* rows, const RecentWorkspaceEvent& event)
{
    if (!rows) return;
    for (qsizetype i = 0; i < rows->size(); ++i)
        if (rows->at(i).identity == event.identity) { rows->removeAt(i); break; }
    qsizetype insertion = 0;
    while (insertion < rows->size() && newerWorkspaceEvent(rows->at(insertion), event)) ++insertion;
    rows->insert(insertion, event);
    const QString profileId = event.event.value(QStringLiteral("profile_id")).toString();
    const QString sessionId = event.event.value(QStringLiteral("session_id")).toString();
    int scopeCount = 0;
    for (const RecentWorkspaceEvent& candidate : *rows)
        if (candidate.event.value(QStringLiteral("profile_id")).toString() == profileId
            && candidate.event.value(QStringLiteral("session_id")).toString() == sessionId)
            ++scopeCount;
    if (scopeCount <= 100) return;
    for (qsizetype index = rows->size(); index > 0; --index) {
        const QJsonObject candidate = rows->at(index - 1).event;
        if (candidate.value(QStringLiteral("profile_id")).toString() != profileId
            || candidate.value(QStringLiteral("session_id")).toString() != sessionId)
            continue;
        rows->removeAt(index - 1);
        break;
    }
}

void retainWorkspaceEventsAfterBoundary(QVector<RecentWorkspaceEvent>* rows,
                                        const QJsonObject& boundary)
{
    if (!rows) return;
    rows->erase(std::remove_if(rows->begin(), rows->end(), [&boundary](const RecentWorkspaceEvent& event) {
        return !workspaceEventAfterBoundary(event.event, boundary);
    }), rows->end());
}

template <typename Archive>
void rememberWorkspaceEvent(Archive* archive, const QJsonObject& event)
{
    if (!archive || !workspaceEventAfterBoundary(event, archive->workspaceEventDisplayBoundary)) return;
    const RecentWorkspaceEvent recent{event, workspaceEventIdentity(event), eventTimeMs(event),
        event.value(QStringLiteral("event_id")).toString(),
        event.value(QStringLiteral("_workspace_archive_stream")).toString(),
        event.value(QStringLiteral("_workspace_archive_sequence")).toString().toLongLong()};
    rememberRecent(&archive->recentAllEvents, recent);
    if (monitoringEventIsImportant(event)) rememberRecent(&archive->recentImportantEvents, recent);
    if (isRunRecord(event)) rememberRecent(&archive->recentRunEvents, recent);
}

bool writeMetadata(const QString& path, const QJsonObject& object, QString* error)
{
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly))
        return fail(error, QStringLiteral("无法写入监视会话元数据：%1").arg(path));
    const QByteArray bytes = QJsonDocument(object).toJson(QJsonDocument::Indented);
    if (file.write(bytes) != bytes.size() || !file.commit())
        return fail(error, QStringLiteral("保存监视会话元数据失败：%1").arg(file.errorString()));
    return true;
}

bool scanEventFile(const QString& path, const std::function<void(const QJsonObject&)>& visitor,
                   QString* error, bool* incompleteTail = nullptr)
{
    if (incompleteTail) *incompleteTail = false;
    QFile file(path);
    if (!file.exists()) return true;
    if (!file.open(QIODevice::ReadOnly))
        return fail(error, QStringLiteral("无法读取监视事件：%1").arg(path));
    while (!file.atEnd()) {
        const QByteArray raw = file.readLine();
        const QByteArray line = raw.trimmed();
        if (line.isEmpty()) continue;
        QJsonParseError parseError;
        const QJsonDocument document = QJsonDocument::fromJson(line, &parseError);
        if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
            // A process interruption can leave only the final append incomplete.
            // Keep its bytes intact and expose all preceding complete events.
            if (file.atEnd() && !raw.endsWith('\n')) {
                if (incompleteTail) *incompleteTail = true;
                break;
            }
            return fail(error, QStringLiteral("监视事件记录格式无效：%1").arg(path));
        }
        visitor(document.object());
    }
    return true;
}

QString archiveStreamId(const QString& root, const QString& path)
{
    return QDir::fromNativeSeparators(QDir(root).relativeFilePath(path));
}

bool readEventFile(const QString& path, QJsonArray* events, QString* error)
{
    return scanEventFile(path, [events](const QJsonObject& event) { events->append(event); }, error);
}

void addArchivePosition(QJsonObject* event, const QString& streamId, qint64 sequence)
{
    if (!event) return;
    event->insert(QStringLiteral("_workspace_archive_stream"), streamId);
    event->insert(QStringLiteral("_workspace_archive_sequence"), QString::number(sequence));
}

QJsonObject withoutWorkspacePosition(QJsonObject event)
{
    event.remove(QStringLiteral("_workspace_archive_stream"));
    event.remove(QStringLiteral("_workspace_archive_sequence"));
    return event;
}

void sortEvents(QJsonArray* events)
{
    QVector<QJsonObject> sorted;
    sorted.reserve(events->size());
    for (const auto& value : std::as_const(*events)) sorted.append(value.toObject());
    std::stable_sort(sorted.begin(), sorted.end(), [](const auto& left, const auto& right) {
        return eventTime(left) < eventTime(right);
    });
    *events = {};
    for (const auto& event : sorted) events->append(event);
}
}

MonitoringProfileStore::MonitoringProfileStore(QString directory)
    : directory_(directory.trimmed().isEmpty()
          ? QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("config/monitoring"))
          : QDir::cleanPath(QFileInfo(std::move(directory)).absoluteFilePath()))
{
    // Stores used by different views in the same process share the archive index
    // and live-session ownership. Opening another Store is not a restart.
    static QMutex mutex;
    static QHash<QString, std::weak_ptr<ArchiveCache>> caches;
    const QMutexLocker lock(&mutex);
    const QString cacheKey =
#ifdef Q_OS_WIN
        directory_.toCaseFolded();
#else
        directory_;
#endif
    archive_ = caches.value(cacheKey).lock();
    if (!archive_) {
        archive_ = std::make_shared<ArchiveCache>();
        caches.insert(cacheKey, archive_);
    }
}

MonitoringProfileStore::~MonitoringProfileStore()
{
    for (auto it = archive_->liveOwners.begin(); it != archive_->liveOwners.end(); ++it) {
        if (it->remove(this) && it->isEmpty()) {
            const QString state = archive_->metadata.value(it.key()).value("state").toString();
            if (state == "RUNNING" || state == "PAUSED") archive_->recoveryNeeded = true;
        }
    }
}

bool MonitoringProfileStore::ensureDirectory(QString* error) const
{
    if (directory_.isEmpty() || !QDir().mkpath(directory_))
        return fail(error, QStringLiteral("无法创建监视准则目录：%1").arg(directory_));
    return true;
}

QStringList MonitoringProfileStore::profilePaths(const QString& profileId) const
{
    QStringList result;
    if (!QDir(directory_).exists()) return result;
    const QFileInfoList files = QDir(directory_).entryInfoList(
        {QStringLiteral("*.json")}, QDir::Files, QDir::Name);
    for (const QFileInfo& info : files) {
        QFile file(info.absoluteFilePath());
        if (!file.open(QIODevice::ReadOnly)) continue;
        QJsonParseError parseError;
        const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
        if (parseError.error != QJsonParseError::NoError || !document.isObject()) continue;
        const QJsonObject object = document.object();
        if (object.value(QStringLiteral("document_type")).toString()
                == QStringLiteral("vtm.monitoring-profile")
            && object.value(QStringLiteral("profile_id")).toString() == profileId)
            result.append(info.absoluteFilePath());
    }
    return result;
}

QString MonitoringProfileStore::profileFilePath(const QString& profileId) const
{
    const QStringList paths = profilePaths(profileId);
    return paths.isEmpty() ? QString{} : paths.first();
}

QString MonitoringProfileStore::profilePath(const MonitoringProfile& profile) const
{
    const QString currentPath = profileFilePath(profile.profileId);
    const QString stem = safeProfileFileStem(profile.name);
    QString candidate = QDir(directory_).filePath(stem + QStringLiteral(".monitor.json"));
    if (!QFileInfo::exists(candidate) || candidate == currentPath) return candidate;

    const QString suffix = profile.profileId.right(8);
    candidate = QDir(directory_).filePath(
        stem + QLatin1Char('-') + suffix + QStringLiteral(".monitor.json"));
    int duplicate = 2;
    while (QFileInfo::exists(candidate) && candidate != currentPath) {
        candidate = QDir(directory_).filePath(
            stem + QLatin1Char('-') + suffix + QLatin1Char('-')
            + QString::number(duplicate++) + QStringLiteral(".monitor.json"));
    }
    return candidate;
}

QString MonitoringProfileStore::eventsPath(const QString& profileId) const
{
    return QDir(directory_).filePath(profileId + QStringLiteral(".events.jsonl"));
}

QStringList MonitoringProfileStore::eventProfileIds(QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QSet<QString> profileIds;
    for (auto it = archive_->legacyPaths.cbegin(); it != archive_->legacyPaths.cend(); ++it)
        if (safeId(it.key())) profileIds.insert(it.key());
    for (auto it = archive_->metadata.cbegin(); it != archive_->metadata.cend(); ++it) {
        const QString profileId = it.value().value(QStringLiteral("profile_id")).toString();
        if (safeId(profileId)) profileIds.insert(profileId);
    }
    QStringList result = profileIds.values();
    result.sort(Qt::CaseSensitive);
    if (error) error->clear();
    return result;
}

QStringList MonitoringProfileStore::eventProfileIdsForSource(const QString& source,
                                                               QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QStringList result;
    if (source == QStringLiteral("VTP"))
        result = archive_->vtpEventProfileIds.values();
    result.sort(Qt::CaseSensitive);
    if (error) error->clear();
    return result;
}

QVector<MonitoringProfile> MonitoringProfileStore::profiles(QString* error) const
{
    QVector<MonitoringProfile> result;
    if (!QDir(directory_).exists()) {
        if (error) error->clear();
        return result;
    }
    const QFileInfoList files = QDir(directory_).entryInfoList(
        {QStringLiteral("*.json")}, QDir::Files, QDir::Name);
    QSet<QString> seenProfileIds;
    for (const QFileInfo& info : files) {
        QFile file(info.absoluteFilePath());
        if (!file.open(QIODevice::ReadOnly)) {
            if (error) *error = QStringLiteral("无法读取监视准则：%1").arg(info.fileName());
            return {};
        }
        QJsonParseError parseError;
        const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
        if (parseError.error != QJsonParseError::NoError || !document.isObject()) continue;
        if (document.object().value(QStringLiteral("document_type")).toString()
            != QStringLiteral("vtm.monitoring-profile")) continue;
        MonitoringProfile profile;
        QString decodeError;
        if (!MonitoringProfileCodec::fromJsonObject(document.object(), &profile, &decodeError)) {
            if (error) *error = QStringLiteral("监视准则“%1”无效：%2")
                                    .arg(info.fileName(), decodeError);
            return {};
        }
        if (seenProfileIds.contains(profile.profileId)) continue;
        seenProfileIds.insert(profile.profileId);
        result.append(std::move(profile));
    }
    std::sort(result.begin(), result.end(), [](const MonitoringProfile& left,
                                               const MonitoringProfile& right) {
        return QString::localeAwareCompare(left.name, right.name) < 0;
    });
    if (error) error->clear();
    return result;
}

bool MonitoringProfileStore::load(const QString& profileId, MonitoringProfile* profile,
                                  QString* error) const
{
    if (!profile || !safeId(profileId))
        return fail(error, QStringLiteral("监视准则 ID 无效。"));
    const QString path = profileFilePath(profileId);
    if (path.isEmpty())
        return fail(error, QStringLiteral("无法找到监视准则：%1").arg(profileId));
    if (!loadFile(path, profile, error)) return false;
    if (profile->profileId != profileId)
        return fail(error, QStringLiteral("监视准则文件名与 profile_id 不一致。"));
    return true;
}

bool MonitoringProfileStore::loadFile(const QString& path, MonitoringProfile* profile,
                                      QString* error) const
{
    if (!profile || path.trimmed().isEmpty())
        return fail(error, QStringLiteral("监视准则文件路径无效。"));
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly))
        return fail(error, QStringLiteral("无法打开监视准则：%1").arg(file.fileName()));
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject())
        return fail(error, QStringLiteral("监视准则 JSON 无效：%1").arg(parseError.errorString()));
    if (!MonitoringProfileCodec::fromJsonObject(document.object(), profile, error)) return false;
    if (!safeId(profile->profileId))
        return fail(error, QStringLiteral("监视准则文件中的 profile_id 无效。"));
    return true;
}

bool MonitoringProfileStore::save(const MonitoringProfile& profile, QString* error) const
{
    if (!MonitoringProfileCodec::validate(profile, error)) return false;
    if (!safeId(profile.profileId)) return fail(error, QStringLiteral("监视准则 ID 含有不支持的字符。"));
    if (!ensureDirectory(error)) return false;
    QSaveFile file(profilePath(profile));
    if (!file.open(QIODevice::WriteOnly))
        return fail(error, QStringLiteral("无法写入监视准则：%1").arg(file.fileName()));
    const QByteArray bytes = QJsonDocument(MonitoringProfileCodec::toJsonObject(profile))
        .toJson(QJsonDocument::Indented);
    if (file.write(bytes) != bytes.size() || !file.commit())
        return fail(error, QStringLiteral("保存监视准则失败：%1").arg(file.errorString()));
    for (const QString& oldPath : profilePaths(profile.profileId)) {
        if (oldPath != QFileInfo(file.fileName()).absoluteFilePath()
            && !QFile::remove(oldPath))
            return fail(error, QStringLiteral("准则已保存，但旧文件未能移除：%1").arg(oldPath));
    }
    if (error) error->clear();
    return true;
}

bool MonitoringProfileStore::remove(const QString& profileId, QString* error) const
{
    if (!safeId(profileId)) return fail(error, QStringLiteral("监视准则 ID 无效。"));
    const QStringList paths = profilePaths(profileId);
    if (paths.isEmpty()) return fail(error, QStringLiteral("监视准则不存在：%1").arg(profileId));
    for (const QString& path : paths)
        if (!QFile::remove(path)) return fail(error, QStringLiteral("无法删除监视准则：%1").arg(path));
    // Deleting an editable profile never deletes its recorded facts or ACKs.
    if (error) error->clear();
    return true;
}

bool MonitoringProfileStore::ensureArchiveIndex(QString* error) const
{
    if (archive_->ready && !archive_->recoveryNeeded) {
        if (error) error->clear();
        return true;
    }
    archive_->paths.clear();
    archive_->metadata.clear();
    archive_->legacyPaths.clear();
    archive_->alarms.clear();
    archive_->vtpEventProfileIds.clear();
    archive_->activeByProfile.clear();
    archive_->pendingByProfile.clear();
    archive_->streamSequence.clear();
    archive_->streamTailEventIds.clear();
    archive_->streamProfileIds.clear();
    archive_->sessionStreams.clear();
    archive_->recentAllEvents.clear();
    archive_->recentImportantEvents.clear();
    archive_->recentRunEvents.clear();
    archive_->activeCount = archive_->pendingCount = 0;
    QString displayBoundaryError;
    archive_->workspaceEventDisplayBoundary =
        workspaceEventDisplayBoundary(&displayBoundaryError);
    if (!displayBoundaryError.isEmpty())
        archive_->workspaceEventDisplayBoundary = {};
    const QDir root(directory_);
    for (const auto& info : root.entryInfoList({"*.events.jsonl"}, QDir::Files, QDir::Name)) {
        const QString profileId = info.fileName().chopped(QStringLiteral(".events.jsonl").size());
        if (!safeId(profileId)) continue;
        archive_->legacyPaths[profileId].append(info.absoluteFilePath());
    }
    const QDir legacy(root.filePath("events/legacy"));
    for (const auto& info : legacy.entryInfoList({"*.jsonl"}, QDir::Files, QDir::Name))
        archive_->legacyPaths[info.completeBaseName()].append(info.absoluteFilePath());
    for (auto it = archive_->legacyPaths.cbegin(); it != archive_->legacyPaths.cend(); ++it) {
        for (const QString& path : it.value()) {
            const QString streamId = archiveStreamId(directory_, path);
            qint64 sequence = 0;
            QString tailEventId;
            if (!scanEventFile(path, [this, &it, &streamId, &sequence, &tailEventId](QJsonObject event) {
                event.insert("profile_id", it.key());
                addArchivePosition(&event, streamId, ++sequence);
                tailEventId = event.value(QStringLiteral("event_id")).toString();
                applyIndexedEvent(it.key(), event);
                rememberWorkspaceEvent(archive_.get(), event);
            }, error)) return false;
            archive_->streamSequence.insert(streamId, sequence);
            archive_->streamTailEventIds.insert(streamId, tailEventId);
            archive_->streamProfileIds.insert(streamId, it.key());
        }
    }
    const QDir eventsRoot(root.filePath("events"));
    for (const auto& profile : eventsRoot.entryInfoList(QDir::Dirs | QDir::NoDotAndDotDot, QDir::Name)) {
        if (profile.fileName() == "legacy") continue;
        const QDir profileDirectory(profile.absoluteFilePath());
        for (const auto& session : profileDirectory.entryInfoList(QDir::Dirs | QDir::NoDotAndDotDot, QDir::Name)) {
            const QDir sessionDirectory(session.absoluteFilePath());
            QFile metadataFile(sessionDirectory.filePath("session.json"));
            if (!metadataFile.open(QIODevice::ReadOnly))
                return fail(error, QStringLiteral("无法读取监视会话元数据：%1").arg(metadataFile.fileName()));
            QJsonParseError parseError;
            const auto document = QJsonDocument::fromJson(metadataFile.readAll(), &parseError);
            metadataFile.close();
            if (parseError.error != QJsonParseError::NoError || !document.isObject())
                return fail(error, QStringLiteral("监视会话元数据格式无效：%1").arg(metadataFile.fileName()));
            QJsonObject metadata = document.object();
            const QString profileId = metadata.value("profile_id").toString();
            const QString sessionId = metadata.value("session_id").toString();
            const QString key = identityKey(profileId, sessionId);
            const QString eventPath = sessionDirectory.filePath("events.jsonl");
            const QString streamId = archiveStreamId(directory_, eventPath);
            archive_->paths.insert(key, session.absoluteFilePath());
            archive_->sessionStreams.insert(key, streamId);
            archive_->streamProfileIds.insert(streamId, profileId);
            int eventCount = 0;
            int alarms = 0;
            bool stopped = false;
            bool incompleteTail = false;
            QString endedAt;
            QString tailEventId;
            if (!scanEventFile(eventPath, [&](QJsonObject event) {
                ++eventCount;
                event.insert("profile_id", profileId);
                if (event.value("session_id").toString().isEmpty()) event.insert("session_id", sessionId);
                addArchivePosition(&event, streamId, eventCount);
                tailEventId = event.value(QStringLiteral("event_id")).toString();
                applyIndexedEvent(profileId, event);
                rememberWorkspaceEvent(archive_.get(), event);
                if (isAlarmOccurrence(event)) ++alarms;
                if (event.value("kind").toString() == "SESSION_STOPPED") {
                    stopped = true;
                    endedAt = eventTime(event);
                }
            }, error, &incompleteTail)) return false;
            archive_->streamSequence.insert(streamId, eventCount);
            archive_->streamTailEventIds.insert(streamId, tailEventId);
            metadata.insert("event_count", eventCount);
            metadata.insert("alarm_count", alarms);
            if (incompleteTail) metadata.insert("archive_warning", QStringLiteral("最后一条事件未完整写入，已保留原始字节。"));
            if (stopped) {
                metadata.insert("state", "STOPPED");
                metadata.insert("ended_at", endedAt);
            } else if (archive_->liveOwners.value(key).isEmpty()) {
                metadata.insert("state", "INTERRUPTED");
                // An unknown interruption time is not fabricated as a stop/recovery.
                metadata.insert("ended_at", QJsonValue::Null);
            }
            archive_->metadata.insert(key, metadata);
            if (metadata != document.object()
                && !writeMetadata(metadataFile.fileName(), metadata, error)) return false;
        }
    }
    // Only a live, owned run may retain active state after a reconstruction.
    const QStringList alarmKeys = archive_->alarms.keys();
    for (const QString& key : alarmKeys) {
        const QJsonObject alarm = archive_->alarms.value(key);
        const QString sessionKey = identityKey(alarm.value("profile_id").toString(), alarm.value("session_id").toString());
        if (archive_->liveOwners.value(sessionKey).isEmpty() && alarm.value("active").toBool()) {
            applyIndexedEvent(alarm.value("profile_id").toString(),
                {{"kind", "SESSION_STOPPED"}, {"session_id", alarm.value("session_id")},
                 {"session_state", archive_->metadata.value(sessionKey).value("state").toString("UNKNOWN_END")}});
        }
    }
    archive_->ready = true;
    archive_->recoveryNeeded = false;
    if (error) error->clear();
    return true;
}

void MonitoringProfileStore::applyIndexedEvent(const QString& profileId, const QJsonObject& event) const
{
    if (event.value(QStringLiteral("vtp_context")).toObject()
            .value(QStringLiteral("source")).toString() == QStringLiteral("VTP"))
        archive_->vtpEventProfileIds.insert(profileId);
    const auto replaceAlarm = [this, &profileId](const QString& key, const QJsonObject& alarm) {
        const auto adjust = [this, &profileId](const QJsonObject& item, int direction) {
            if (item.isEmpty()) return;
            if (item.value("active").toBool()) {
                archive_->activeCount += direction;
                archive_->activeByProfile[profileId] += direction;
            } else if (!item.value("acknowledged").toBool()) {
                archive_->pendingCount += direction;
                archive_->pendingByProfile[profileId] += direction;
            }
        };
        adjust(archive_->alarms.value(key), -1);
        archive_->alarms.insert(key, alarm);
        adjust(alarm, 1);
    };
    const QString kind = event.value("kind").toString();
    if (isAlarmOccurrence(event)) {
        QJsonObject alarm = event;
        alarm.insert("profile_id", profileId);
        alarm.insert("event_class", "ALARM");
        alarm.insert("active", kind == "ALARM_STARTED");
        replaceAlarm(identityKey(profileId, event.value("event_id").toString()), alarm);
    } else if (kind == "ALARM_ACKNOWLEDGED" || kind == "ALARM_RECOVERED") {
        const QString key = identityKey(profileId, event.value("related_event_id").toString());
        QJsonObject alarm = archive_->alarms.value(key);
        if (alarm.isEmpty()) return;
        if (kind == "ALARM_ACKNOWLEDGED") {
            alarm.insert("acknowledged", true);
            alarm.insert("acknowledged_at_utc", eventTime(event));
        } else {
            alarm.insert("active", false);
            QString at = event.value("observed_at_utc").toString();
            alarm.insert("recovered_at_utc", at.isEmpty() ? eventTime(event) : at);
        }
        replaceAlarm(key, alarm);
    } else if (kind == "SESSION_STOPPED") {
        const QString sessionId = event.value("session_id").toString();
        const QStringList keys = archive_->alarms.keys();
        for (const QString& key : keys) {
            QJsonObject alarm = archive_->alarms.value(key);
            if (alarm.value("profile_id").toString() != profileId
                || alarm.value("session_id").toString() != sessionId || !alarm.value("active").toBool()) continue;
            alarm.insert("active", false);
            alarm.insert("session_ended_at_utc", eventTime(event));
            alarm.insert("session_state", event.value("session_state").toString("STOPPED"));
            replaceAlarm(key, alarm);
        }
    }
}

bool MonitoringProfileStore::beginSession(const MonitoringProfile& profile, const QString& sessionId,
                                         const QString& startedAtUtc, QString* error) const
{
    if (!safeId(profile.profileId) || !safeId(sessionId))
        return fail(error, QStringLiteral("监视准则或会话 ID 无效。"));
    if (!ensureArchiveIndex(error) || !ensureDirectory(error)) return false;
    const QString key = identityKey(profile.profileId, sessionId);
    if (archive_->paths.contains(key)) {
        const QString state = archive_->metadata.value(key).value("state").toString();
        if (state != "RUNNING" && state != "PAUSED")
            return fail(error, QStringLiteral("已结束的监视会话不能重新开始。"));
        archive_->liveOwners[key].insert(this);
        if (error) error->clear();
        return true;
    }
    QDateTime started = QDateTime::fromString(startedAtUtc, Qt::ISODateWithMs);
    if (!started.isValid()) started = QDateTime::currentDateTimeUtc();
    started = started.toUTC();
    const QDir profileDirectory(QDir(directory_).filePath("events/" + profile.profileId));
    const QString stem = safeProfileFileStem(profile.name).left(64) + QLatin1Char('-')
        + started.toString("yyyyMMdd-HHmmss") + QLatin1Char('-') + sessionId.right(12);
    QString path = profileDirectory.filePath(stem);
    int duplicate = 2;
    while (QFileInfo::exists(path)) path = profileDirectory.filePath(stem + "-" + QString::number(duplicate++));
    if (!QDir().mkpath(path)) return fail(error, QStringLiteral("无法创建监视会话归档：%1").arg(path));
    QJsonArray rules;
    for (const auto& group : profile.groups)
        for (const auto& rule : group.rules)
            rules.append(QJsonObject{{"group_id", group.groupId}, {"rule_id", rule.ruleId}, {"rule_name", rule.name}});
    QJsonObject metadata{{"session_id", sessionId}, {"profile_id", profile.profileId},
        {"profile_name", profile.name}, {"started_at", started.toString(Qt::ISODateWithMs)},
        {"ended_at", QJsonValue::Null}, {"state", "RUNNING"}, {"event_count", 0}, {"alarm_count", 0},
        {"rules", rules}, {"configuration_reference", profileFilePath(profile.profileId)},
        {"time_basis", "UTC"}};
    // The editable source can change after a run. Freeze once here, outside
    // session.json which is rewritten synchronously on every event.
    if (!writeMetadata(QDir(path).filePath("profile.json"), MonitoringProfileCodec::toJsonObject(profile), error)) return false;
    if (!writeMetadata(QDir(path).filePath("session.json"), metadata, error)) return false;
    QFile eventsFile(QDir(path).filePath("events.jsonl"));
    if (!eventsFile.open(QIODevice::WriteOnly))
        return fail(error, QStringLiteral("无法创建监视会话事件记录：%1").arg(eventsFile.fileName()));
    archive_->paths.insert(key, path);
    archive_->metadata.insert(key, metadata);
    const QString streamId = archiveStreamId(directory_, QDir(path).filePath("events.jsonl"));
    archive_->sessionStreams.insert(key, streamId);
    archive_->streamSequence.insert(streamId, 0);
    archive_->streamTailEventIds.insert(streamId, QString{});
    archive_->streamProfileIds.insert(streamId, profile.profileId);
    archive_->liveOwners[key].insert(this);
    if (error) error->clear();
    return true;
}

bool MonitoringProfileStore::appendToPath(const QString& path, const QJsonObject& event, QString* error) const
{
    if (!QDir().mkpath(QFileInfo(path).absolutePath()))
        return fail(error, QStringLiteral("无法创建监视事件目录：%1").arg(path));
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Append))
        return fail(error, QStringLiteral("无法追加监视事件：%1").arg(path));
    const QByteArray line = QJsonDocument(event).toJson(QJsonDocument::Compact) + '\n';
    if (file.write(line) != line.size() || !file.flush())
        return fail(error, QStringLiteral("写入监视事件失败：%1").arg(file.errorString()));
    return true;
}

bool MonitoringProfileStore::updateSessionMetadata(const QString& profileId, const QJsonObject& event,
                                                  QString* error) const
{
    const QString key = identityKey(profileId, event.value("session_id").toString());
    if (!archive_->metadata.contains(key)) return true;
    QJsonObject metadata = archive_->metadata.value(key);
    metadata.insert("event_count", metadata.value("event_count").toInteger() + 1);
    if (isAlarmOccurrence(event)) metadata.insert("alarm_count", metadata.value("alarm_count").toInteger() + 1);
    const QString kind = event.value("kind").toString();
    if (kind == "SESSION_STOPPED") {
        metadata.insert("state", "STOPPED");
        metadata.insert("ended_at", eventTime(event));
        archive_->liveOwners.remove(key);
    } else if (kind == "SESSION_PAUSED") metadata.insert("state", "PAUSED");
    else if (kind == "SESSION_RESUMED") metadata.insert("state", "RUNNING");
    archive_->metadata.insert(key, metadata);
    return writeMetadata(QDir(archive_->paths.value(key)).filePath("session.json"), metadata, error);
}

bool MonitoringProfileStore::appendEvent(const QString& profileId, const QJsonObject& original,
                                         QString* error) const
{
    if (!safeId(profileId)) return fail(error, QStringLiteral("监视准则 ID 无效。"));
    if (!ensureArchiveIndex(error)) return false;
    QJsonObject event = original;
    event.insert("profile_id", profileId);
    const QString sessionId = event.value("session_id").toString();
    const QString key = identityKey(profileId, sessionId);
    if (!sessionId.isEmpty() && !archive_->paths.contains(key)) {
        MonitoringProfile profile;
        profile.profileId = profileId;
        profile.name = event.value("evidence").toObject().value("profile_name").toString(profileId);
        MonitoringProfile stored;
        if (load(profileId, &stored)) profile = stored;
        if (!beginSession(profile, sessionId, eventTime(event), error)) return false;
    }
    const QString path = sessionId.isEmpty()
        ? QDir(directory_).filePath("events/legacy/" + profileId + ".jsonl")
        : QDir(archive_->paths.value(key)).filePath("events.jsonl");
    if (!appendToPath(path, event, error)) return false;
    const QString streamId = archiveStreamId(directory_, path);
    const qint64 sequence = archive_->streamSequence.value(streamId) + 1;
    archive_->streamSequence.insert(streamId, sequence);
    archive_->streamTailEventIds.insert(streamId, event.value(QStringLiteral("event_id")).toString());
    archive_->streamProfileIds.insert(streamId, profileId);
    addArchivePosition(&event, streamId, sequence);
    if (sessionId.isEmpty() && !archive_->legacyPaths[profileId].contains(path))
        { archive_->legacyPaths[profileId].append(path); }
    else if (!sessionId.isEmpty()) archive_->sessionStreams.insert(key, streamId);
    applyIndexedEvent(profileId, event);
    rememberWorkspaceEvent(archive_.get(), event);
    if (!updateSessionMetadata(profileId, event, error)) return false;
    if (error) error->clear();
    return true;
}

QJsonArray MonitoringProfileStore::alarmEvents(const QString& profileId, QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QJsonArray result;
    for (const auto& alarm : std::as_const(archive_->alarms))
        if (profileId.isEmpty() || alarm.value("profile_id").toString() == profileId)
            result.append(withoutWorkspacePosition(alarm));
    sortEvents(&result);
    return result;
}

QJsonArray MonitoringProfileStore::workspaceAlarmEvents(const QString& profileId, QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QJsonArray result;
    for (const auto& alarm : std::as_const(archive_->alarms))
        if (profileId.isEmpty() || alarm.value("profile_id").toString() == profileId) result.append(alarm);
    sortEvents(&result);
    return result;
}

QJsonArray MonitoringProfileStore::recentWorkspaceEvents(QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QHash<QString, RecentWorkspaceEvent> unique;
    for (const auto* rows : {&archive_->recentAllEvents, &archive_->recentImportantEvents,
                             &archive_->recentRunEvents})
        for (const auto& event : *rows) unique.insert(event.identity, event);
    QVector<RecentWorkspaceEvent> sorted;
    sorted.reserve(unique.size());
    for (auto it = unique.cbegin(); it != unique.cend(); ++it) sorted.append(it.value());
    std::stable_sort(sorted.begin(), sorted.end(), newerWorkspaceEvent);
    QJsonArray result;
    for (const auto& event : sorted) result.append(event.event);
    if (error) error->clear();
    return result;
}

int MonitoringProfileStore::activeAlarmCount(const QString& profileId, QString* error) const
{
    if (!ensureArchiveIndex(error)) return 0;
    return profileId.isEmpty() ? archive_->activeCount : archive_->activeByProfile.value(profileId);
}

int MonitoringProfileStore::historicalPendingAlarmCount(const QString& profileId, QString* error) const
{
    if (!ensureArchiveIndex(error)) return 0;
    return profileId.isEmpty() ? archive_->pendingCount : archive_->pendingByProfile.value(profileId);
}

QJsonArray MonitoringProfileStore::sessions(const QString& profileId, QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QVector<QJsonObject> sorted;
    for (auto it = archive_->metadata.cbegin(); it != archive_->metadata.cend(); ++it) {
        if (!profileId.isEmpty() && it->value("profile_id").toString() != profileId) continue;
        QJsonObject metadata = it.value();
        metadata.insert("archive_path", archive_->paths.value(it.key()));
        sorted.append(metadata);
    }
    std::sort(sorted.begin(), sorted.end(), [](const auto& left, const auto& right) {
        return left.value("started_at").toString() < right.value("started_at").toString();
    });
    QJsonArray result;
    for (const auto& session : sorted) result.append(session);
    return result;
}

QJsonObject MonitoringProfileStore::reportSession(const QString& profileId, const QString& sessionId,
                                                 QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    const QString key = identityKey(profileId, sessionId);
    auto metadata = archive_->metadata.value(key);
    if (metadata.isEmpty() || archive_->paths.value(key).isEmpty()) {
        fail(error, QStringLiteral("未找到监视会话。"));
        return {};
    }
    QFile snapshot(QDir(archive_->paths.value(key)).filePath("profile.json"));
    if (snapshot.exists()) {
        if (!snapshot.open(QIODevice::ReadOnly)) {
            fail(error, QStringLiteral("无法读取本次监视准则快照。"));
            return {};
        }
        const auto profile = QJsonDocument::fromJson(snapshot.readAll()).object();
        if (profile.isEmpty() || profile.value("profile_id").toString() != profileId) {
            fail(error, QStringLiteral("本次监视准则快照无效。"));
            return {};
        }
        metadata.insert("profile", profile);
    }
    if (error) error->clear();
    return metadata;
}

QJsonArray MonitoringProfileStore::sessionEvents(const QString& profileId, const QString& sessionId,
                                                int offset, int limit, QString* error, qint64* cursor) const
{
    if (!ensureArchiveIndex(error)) return {};
    const QString path = archive_->paths.value(identityKey(profileId, sessionId));
    if (path.isEmpty() || offset < 0 || limit <= 0) {
        fail(error, QStringLiteral("监视会话或分页范围无效。"));
        return {};
    }
    QFile file(QDir(path).filePath("events.jsonl"));
    if (!file.open(QIODevice::ReadOnly)) {
        fail(error, QStringLiteral("无法读取监视会话事件：%1").arg(file.fileName()));
        return {};
    }
    if (cursor && (*cursor < 0 || *cursor > file.size() || !file.seek(*cursor))) {
        fail(error, QStringLiteral("监视会话分页位置无效。"));
        return {};
    }
    QJsonArray result;
    int position = 0;
    while (!file.atEnd() && result.size() < limit) {
        const auto before = file.pos();
        const QByteArray raw = file.readLine();
        if (file.error() != QFileDevice::NoError) {
            fail(error, QStringLiteral("读取监视事件失败。"));
            return {};
        }
        if (cursor && !result.isEmpty() && file.pos() - *cursor > 700 * 1024) {
            *cursor = before;
            if (error) error->clear();
            return result;
        }
        if (raw.trimmed().isEmpty()) continue;
        QJsonParseError parseError;
        const auto document = QJsonDocument::fromJson(raw, &parseError);
        if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
            if (file.atEnd() && !raw.endsWith('\n')) break;
            fail(error, QStringLiteral("监视会话事件格式无效。"));
            return {};
        }
        if (position++ >= offset) result.append(document.object());
    }
    if (cursor) *cursor = file.atEnd() ? -1 : file.pos();
    if (error) error->clear();
    return result;
}

bool MonitoringProfileStore::exportSessionEvents(const QString& profileId, const QString& sessionId,
                                                const QString& destination, QString* error) const
{
    if (!ensureArchiveIndex(error)) return false;
    const QString path = archive_->paths.value(identityKey(profileId, sessionId));
    if (path.isEmpty() || destination.trimmed().isEmpty())
        return fail(error, QStringLiteral("监视会话或导出路径无效。"));
    const QString source = QDir(path).filePath("events.jsonl");
    const QString destinationPath = QFileInfo(destination).absoluteFilePath();
    if (QFileInfo(source).absoluteFilePath() == destinationPath
        || QFileInfo(QDir(path).filePath("session.json")).absoluteFilePath() == destinationPath
        || QFileInfo(QDir(path).filePath("profile.json")).absoluteFilePath() == destinationPath)
        return fail(error, QStringLiteral("不能覆盖监视会话原始事件文件。"));
    QFile input(source);
    QSaveFile output(destination);
    if (!input.open(QIODevice::ReadOnly) || !output.open(QIODevice::WriteOnly))
        return fail(error, QStringLiteral("无法打开监视事件导出文件。"));
    while (!input.atEnd()) {
        const QByteArray chunk = input.read(64 * 1024);
        if ((chunk.isEmpty() && input.error() != QFileDevice::NoError) || output.write(chunk) != chunk.size())
            return fail(error, QStringLiteral("监视事件导出未完成。"));
    }
    if (!output.commit()) return fail(error, QStringLiteral("保存监视事件导出失败。"));
    if (error) error->clear();
    return true;
}

QJsonArray MonitoringProfileStore::events(const QString& profileId, QString* error) const
{
    if (!safeId(profileId)) { fail(error, QStringLiteral("监视准则 ID 无效。")); return {}; }
    if (!ensureArchiveIndex(error)) return {};
    QJsonArray result;
    for (const QString& path : archive_->legacyPaths.value(profileId))
        if (!readEventFile(path, &result, error)) return {};
    for (auto it = archive_->paths.cbegin(); it != archive_->paths.cend(); ++it)
        if (archive_->metadata.value(it.key()).value("profile_id").toString() == profileId
            && !readEventFile(QDir(it.value()).filePath("events.jsonl"), &result, error)) return {};
    sortEvents(&result);
    QHash<QString, int> positions;
    for (int i = 0; i < result.size(); ++i) {
        QJsonObject event = result.at(i).toObject();
        const QString id = event.value("event_id").toString();
        const auto indexed = archive_->alarms.constFind(identityKey(profileId, id));
        if (indexed != archive_->alarms.cend()) event = withoutWorkspacePosition(indexed.value());
        const QString kind = event.value("kind").toString();
        if (kind == "PROMPT_RECOVERED" || kind == "VIOLATION_ENDED" || kind == "EVENT_ENDED") {
            const int originalIndex = positions.value(event.value("related_event_id").toString(), -1);
            if (originalIndex >= 0) {
                QJsonObject original = result.at(originalIndex).toObject();
                original.insert("active", false);
                const QString observed = event.value("observed_at_utc").toString();
                original.insert("recovered_at_utc", observed.isEmpty() ? eventTime(event) : observed);
                result[originalIndex] = original;
            }
        }
        result[i] = event;
        positions.insert(id, i);
    }
    if (error) error->clear();
    return result;
}

QJsonObject MonitoringProfileStore::eventStreamTails(QString* error) const
{
    if (!ensureArchiveIndex(error)) return {};
    QJsonObject streams;
    for (auto it = archive_->streamSequence.cbegin(); it != archive_->streamSequence.cend(); ++it) {
        const QString eventId = archive_->streamTailEventIds.value(it.key());
        if (it.value() <= 0) continue;
        streams.insert(it.key(), QJsonObject{{QStringLiteral("sequence"), QString::number(it.value())},
            {QStringLiteral("event_id"), eventId},
            {QStringLiteral("profile_id"), archive_->streamProfileIds.value(it.key())}});
    }
    if (error) error->clear();
    return {{QStringLiteral("schema_version"), 1}, {QStringLiteral("streams"), streams}};
}

QJsonObject MonitoringProfileStore::workspaceEventDisplayBoundary(QString* error) const
{
    const QString path = QDir(directory_).filePath(QStringLiteral("workspace-event-display-boundary.json"));
    QFile file(path);
    if (!file.exists()) { if (error) error->clear(); return {{QStringLiteral("schema_version"), 1}}; }
    if (!file.open(QIODevice::ReadOnly)) {
        fail(error, QStringLiteral("无法读取工作区事件显示边界：%1").arg(path));
        return {};
    }
    QJsonParseError parseError;
    const auto document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        fail(error, QStringLiteral("工作区事件显示边界格式无效：%1").arg(path));
        return {};
    }
    if (error) error->clear();
    return document.object();
}

bool MonitoringProfileStore::saveWorkspaceEventDisplayBoundary(const QJsonObject& boundary,
                                                               QString* error) const
{
    if (!ensureDirectory(error)) return false;
    const QString path = QDir(directory_).filePath(QStringLiteral("workspace-event-display-boundary.json"));
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly))
        return fail(error, QStringLiteral("无法保存工作区事件显示边界：%1").arg(file.errorString()));
    const QJsonObject persisted{{QStringLiteral("schema_version"), 1},
        {QStringLiteral("streams"), boundary.value(QStringLiteral("streams")).toObject()},
        {QStringLiteral("unpositioned_event_ids"), boundary.value(QStringLiteral("unpositioned_event_ids")).toArray()}};
    const QByteArray bytes = QJsonDocument(persisted).toJson(QJsonDocument::Compact);
    if (file.write(bytes) != bytes.size() || !file.commit())
        return fail(error, QStringLiteral("保存工作区事件显示边界失败：%1").arg(file.errorString()));
    archive_->workspaceEventDisplayBoundary = persisted;
    retainWorkspaceEventsAfterBoundary(&archive_->recentAllEvents, persisted);
    retainWorkspaceEventsAfterBoundary(&archive_->recentImportantEvents, persisted);
    retainWorkspaceEventsAfterBoundary(&archive_->recentRunEvents, persisted);
    if (error) error->clear();
    return true;
}

QJsonObject MonitoringProfileStore::annotateEventArchivePosition(const QString& profileId,
                                                                 const QJsonObject& source) const
{
    QJsonObject event = source;
    if (event.contains(QStringLiteral("_workspace_archive_stream"))) return event;
    if (!ensureArchiveIndex(nullptr)) return event;
    const QString eventId = event.value(QStringLiteral("event_id")).toString();
    const QString sessionId = event.value(QStringLiteral("session_id")).toString();
    QString streamId;
    if (!sessionId.isEmpty()) streamId = archive_->sessionStreams.value(identityKey(profileId, sessionId));
    if (streamId.isEmpty()) {
        for (auto it = archive_->streamTailEventIds.cbegin(); it != archive_->streamTailEventIds.cend(); ++it) {
            if (it.value() == eventId && archive_->streamProfileIds.value(it.key()) == profileId) {
                streamId = it.key();
                break;
            }
        }
    }
    if (!streamId.isEmpty() && archive_->streamTailEventIds.value(streamId) == eventId)
        addArchivePosition(&event, streamId, archive_->streamSequence.value(streamId));
    return event;
}

bool MonitoringProfileStore::acknowledgeEvent(const QString& profileId, const QString& alarmEventId,
                                             QString* error, QJsonObject* appendedEvent) const
{
    if (appendedEvent) *appendedEvent = {};
    if (!safeId(profileId) || alarmEventId.trimmed().isEmpty())
        return fail(error, QStringLiteral("告警事件 ID 无效。"));
    if (!ensureArchiveIndex(error)) return false;
    const QJsonObject alarm = archive_->alarms.value(identityKey(profileId, alarmEventId));
    if (alarm.isEmpty()) return fail(error, QStringLiteral("告警事件不存在。"));
    if (alarm.value("acknowledged").toBool()) { if (error) error->clear(); return true; }
    const QString now = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    QJsonObject ack{{"event_id", createMonitoringId("MON-EVENT")}, {"profile_id", profileId},
        {"session_id", alarm.value("session_id")}, {"monitor_id", alarm.value("monitor_id")},
        {"rule_id", alarm.value("rule_id")}, {"group_id", alarm.value("group_id")},
        {"rule_name", alarm.value("rule_name")}, {"kind", "ALARM_ACKNOWLEDGED"},
        {"event_class", "ALARM"}, {"severity", alarm.value("severity")},
        {"related_event_id", alarmEventId}, {"occurred_at_utc", now}, {"recorded_at_utc", now},
        {"acknowledged", true}, {"evidence", alarm.value("evidence")}};
    for (const QString& contextField : {QStringLiteral("profile_name"),
                                        QStringLiteral("vtp_context"),
                                        QStringLiteral("recording_context")}) {
        if (alarm.contains(contextField)) ack.insert(contextField, alarm.value(contextField));
    }
    const QString key = identityKey(profileId, alarm.value("session_id").toString());
    if (archive_->paths.contains(key)) {
        if (!appendEvent(profileId, ack, error)) return false;
    } else {
        // Historical per-profile files are immutable; append the confirmation
        // separately, retaining the original session identity when present.
        const QString path = QDir(directory_).filePath("events/legacy/" + profileId + ".jsonl");
        if (!appendToPath(path, ack, error)) return false;
        if (!archive_->legacyPaths[profileId].contains(path)) archive_->legacyPaths[profileId].append(path);
        const QString streamId = archiveStreamId(directory_, path);
        const qint64 sequence = archive_->streamSequence.value(streamId) + 1;
        archive_->streamSequence.insert(streamId, sequence);
        archive_->streamTailEventIds.insert(streamId, ack.value(QStringLiteral("event_id")).toString());
        archive_->streamProfileIds.insert(streamId, profileId);
        QJsonObject indexedAck = ack;
        addArchivePosition(&indexedAck, streamId, sequence);
        applyIndexedEvent(profileId, indexedAck);
        rememberWorkspaceEvent(archive_.get(), indexedAck);
    }
    if (appendedEvent) *appendedEvent = ack;
    if (error) error->clear();
    return true;
}
