#include "core/BinSettingsStore.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>

#include <algorithm>

namespace vtc {

bool BinSettingsStore::configure(const QString &commandsRoot, QString *error) {
    const QString root = commandsRoot.trimmed();
    filePath_ = root.isEmpty()
        ? QString{} : QDir(root).filePath(QStringLiteral("bin-settings.json"));
    entries_.clear();
    fileExisted_ = false;
    loadError_.clear();
    if (filePath_.isEmpty()) {
        if (error) error->clear();
        return true;
    }
    return load(error);
}

bool BinSettingsStore::load(QString *error) {
    entries_.clear();
    fileExisted_ = !filePath_.isEmpty() && QFileInfo::exists(filePath_);
    loadError_.clear();
    if (filePath_.isEmpty() || !fileExisted_) {
        if (error) error->clear();
        return true;
    }

    QFile file(filePath_);
    if (!file.open(QIODevice::ReadOnly)) {
        loadError_ = file.errorString();
        if (error) *error = loadError_;
        return false;
    }
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        loadError_ = QStringLiteral("BIN 设置文件无效：%1").arg(parseError.errorString());
        if (error) *error = loadError_;
        return false;
    }
    const QJsonObject root = document.object();
    if (root.value(QStringLiteral("schema_version")).toString() != QStringLiteral("1.0")
        || !root.value(QStringLiteral("bins")).isObject()) {
        loadError_ = QStringLiteral("BIN 目标设置文件格式不受支持。");
        if (error) *error = loadError_;
        return false;
    }
    const QJsonObject bins = root.value(QStringLiteral("bins")).toObject();
    for (auto it = bins.constBegin(); it != bins.constEnd(); ++it) {
        QString relativePath;
        QString pathError;
        const QJsonObject settings = it.value().toObject();
        const QString target = settings
            .value(QStringLiteral("target_type")).toString().trimmed().toLower();
        const QString semantics = settings.value(QStringLiteral("binary_payload_semantics"))
            .toString(QStringLiteral("unknown")).trimmed().toLower();
        if (!normalizeRelativePath(it.key(), &relativePath, &pathError)
            || !isTargetType(target) || !isBinaryPayloadSemantics(semantics)) {
            loadError_ = pathError.isEmpty()
                ? QStringLiteral("BIN 目标设置无效：%1").arg(it.key()) : pathError;
            if (error) *error = loadError_;
            entries_.clear();
            return false;
        }
        entries_.insert(relativePath.toCaseFolded(), {relativePath, target, semantics, settings.value(QStringLiteral("resource_id")).toString()});
    }
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::save(QString *error) {
    if (!loadError_.isEmpty()) {
        if (error) *error = loadError_;
        return false;
    }
    if (filePath_.isEmpty()) {
        if (error) *error = QStringLiteral("BIN 存储根目录尚未绑定。");
        return false;
    }
    if (!fileExisted_ && entries_.isEmpty()) {
        if (error) error->clear();
        return true;
    }
    if (!QDir().mkpath(QFileInfo(filePath_).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建 BIN 目标设置目录。");
        return false;
    }
    QSaveFile file(filePath_);
    const QByteArray bytes = serialize();
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)
        || file.write(bytes) != bytes.size() || !file.commit()) {
        if (error) *error = file.errorString();
        return false;
    }
    fileExisted_ = true;
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::restore(const BinSettingsStore &snapshot, QString *error) {
    if (filePath_ != snapshot.filePath_) {
        if (error) *error = QStringLiteral("BIN 目标设置恢复路径不匹配。");
        return false;
    }
    entries_ = snapshot.entries_;
    loadError_ = snapshot.loadError_;
    fileExisted_ = snapshot.fileExisted_;
    if (!fileExisted_) {
        const bool removed = !QFileInfo::exists(filePath_) || QFile::remove(filePath_);
        if (!removed && error) *error = QStringLiteral("无法回滚 BIN 目标设置文件。");
        return removed;
    }
    return save(error);
}

QString BinSettingsStore::resourceId(const QString &relativePath) const {
    QString path; if (!normalizeRelativePath(relativePath, &path, nullptr)) return {};
    return entries_.value(path.toCaseFolded()).resourceId;
}
bool BinSettingsStore::pathForResourceId(const QString &resourceId, QString *relativePath,
                                         QString *error) const {
    if (relativePath) relativePath->clear();
    const QString requested = resourceId.trimmed();
    if (requested.isEmpty()) {
        if (error) *error = QStringLiteral("resource_id 不能为空。");
        return false;
    }
    QString match;
    for (auto it = entries_.constBegin(); it != entries_.constEnd(); ++it) {
        if (it.value().resourceId.compare(requested, Qt::CaseInsensitive) != 0) continue;
        if (!match.isEmpty() && match.compare(it.value().relativePath,
                                              Qt::CaseInsensitive) != 0) {
            if (error) *error = QStringLiteral(
                "BIN 设置中的 resource_id 映射到多个路径：%1").arg(requested);
            return false;
        }
        match = it.value().relativePath;
    }
    if (match.isEmpty()) {
        if (error) *error = QStringLiteral("BIN 设置中未找到 resource_id：%1").arg(requested);
        return false;
    }
    if (relativePath) *relativePath = match;
    if (error) error->clear();
    return true;
}
bool BinSettingsStore::setResourceId(const QString &relativePath, const QString &id, QString *error) {
    QString path; if (!normalizeRelativePath(relativePath, &path, error)) return false;
    auto entry = entries_.find(path.toCaseFolded());
    if (entry == entries_.end()) { if (error) *error = QStringLiteral("BIN 发送接口尚未设置"); return false; }
    entry->resourceId = id; return true;
}

QString BinSettingsStore::targetType(const QString &relativePath) const {
    QString normalized;
    if (!normalizeRelativePath(relativePath, &normalized, nullptr)) return {};
    return entries_.value(normalized.toCaseFolded()).targetType;
}

QString BinSettingsStore::binaryPayloadSemantics(const QString &relativePath) const {
    QString normalized;
    if (!normalizeRelativePath(relativePath, &normalized, nullptr)) return {};
    const QString stored = entries_.value(normalized.toCaseFolded()).binaryPayloadSemantics;
    return stored.isEmpty() || stored == QStringLiteral("unknown")
        ? QStringLiteral("command_payload") : stored;
}

bool BinSettingsStore::contains(const QString &relativePath) const {
    QString normalized;
    return normalizeRelativePath(relativePath, &normalized, nullptr)
        && entries_.contains(normalized.toCaseFolded());
}

bool BinSettingsStore::setTargetType(const QString &relativePath, const QString &targetType,
                                     QString *error) {
    QString normalized;
    if (!normalizeRelativePath(relativePath, &normalized, error)) return false;
    const QString target = targetType.trimmed().toLower();
    if (!isTargetType(target)) {
        if (error) *error = QStringLiteral("BIN 发送目标必须是 standard 或 dynamics。");
        return false;
    }
    const QString key = normalized.toCaseFolded();
    Entry entry = entries_.value(key, Entry{normalized, target});
    entry.relativePath = normalized;
    entry.targetType = target;
    entries_.insert(key, entry);
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::setBinaryPayloadSemantics(const QString &relativePath,
                                                  const QString &semantics,
                                                  QString *error) {
    QString normalized;
    if (!normalizeRelativePath(relativePath, &normalized, error)) return false;
    const QString value = semantics.trimmed().toLower();
    if (!isBinaryPayloadSemantics(value)) {
        if (error) *error = QStringLiteral("BIN 内容语义必须是 unknown、command_payload 或 full_datagram。");
        return false;
    }
    const QString key = normalized.toCaseFolded();
    auto entry = entries_.find(key);
    if (entry == entries_.end()) {
        if (error) *error = QStringLiteral("请先为此 BIN 设置发送目标。");
        return false;
    }
    entry->binaryPayloadSemantics = value;
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::move(const QString &oldRelativePath, const QString &newRelativePath,
                            QString *error) {
    QString oldPath;
    QString newPath;
    if (!normalizeRelativePath(oldRelativePath, &oldPath, error)
        || !normalizeRelativePath(newRelativePath, &newPath, error)) return false;
    const auto found = entries_.find(oldPath.toCaseFolded());
    if (found != entries_.end()) {
        const Entry entry{newPath, found->targetType, found->binaryPayloadSemantics};
        entries_.erase(found);
        entries_.insert(newPath.toCaseFolded(), entry);
    }
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::remove(const QString &relativePath, QString *error) {
    QString normalized;
    if (!normalizeRelativePath(relativePath, &normalized, error)) return false;
    entries_.remove(normalized.toCaseFolded());
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::normalizeRelativePath(const QString &path, QString *normalized,
                                            QString *error) {
    QString value = QDir::cleanPath(QDir::fromNativeSeparators(path.trimmed()));
    if (value.isEmpty() || value == QStringLiteral(".") || QDir::isAbsolutePath(value)
        || value == QStringLiteral("..") || value.startsWith(QStringLiteral("../"))) {
        if (error) *error = QStringLiteral("BIN 设置路径必须是 commands 下的相对文件路径：%1").arg(path);
        return false;
    }
    if (normalized) *normalized = value;
    if (error) error->clear();
    return true;
}

bool BinSettingsStore::isTargetType(const QString &targetType) {
    return targetType == QStringLiteral("standard")
        || targetType == QStringLiteral("dynamics");
}

bool BinSettingsStore::isBinaryPayloadSemantics(const QString &semantics) {
    return semantics == QStringLiteral("unknown")
        || semantics == QStringLiteral("command_payload")
        || semantics == QStringLiteral("full_datagram");
}

QByteArray BinSettingsStore::serialize() const {
    QJsonObject bins;
    QStringList keys = entries_.keys();
    std::sort(keys.begin(), keys.end());
    for (const QString &key : keys) {
        const Entry &entry = entries_.value(key);
        QJsonObject settings{{QStringLiteral("target_type"), entry.targetType}};
        if (!entry.resourceId.isEmpty()) settings.insert(QStringLiteral("resource_id"), entry.resourceId);
        if (entry.binaryPayloadSemantics != QStringLiteral("unknown"))
            settings.insert(QStringLiteral("binary_payload_semantics"), entry.binaryPayloadSemantics);
        bins.insert(entry.relativePath, settings);
    }
    return QJsonDocument(QJsonObject{
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("bins"), bins}}).toJson(QJsonDocument::Indented);
}

QString defaultBinTargetType(const QString &fileName) {
    const QString baseName = QFileInfo(fileName).completeBaseName();
    return baseName.contains(QStringLiteral("DYN"), Qt::CaseSensitive)
        ? QStringLiteral("dynamics") : QStringLiteral("standard");
}

} // namespace vtc
