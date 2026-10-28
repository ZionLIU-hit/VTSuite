#include "core/BinWorksetStore.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>

namespace vtc {
namespace {

QString selectionKey(const QString &type, const QString &path) {
    return type.toCaseFolded() + QChar(0x1f) + path.toCaseFolded();
}

bool normalizeRelativePath(const QString &path, bool allowRoot, QString *normalized,
                           QString *error) {
    if (path.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("BIN 工作集路径不能为空。");
        return false;
    }
    const QString value = QDir::cleanPath(QDir::fromNativeSeparators(path.trimmed()));
    if ((value == QStringLiteral(".") && !allowRoot) || value.isEmpty()
        || QDir::isAbsolutePath(value) || value == QStringLiteral("..")
        || value.startsWith(QStringLiteral("../"))) {
        if (error) *error = QStringLiteral("BIN 工作集路径必须是 bin_root 下的相对路径：%1").arg(path);
        return false;
    }
    if (normalized) *normalized = value;
    if (error) error->clear();
    return true;
}

} // namespace

bool BinWorksetStore::configure(const QString &filePath, QString *error) {
    filePath_ = filePath.trimmed().isEmpty()
        ? QString{} : QDir::cleanPath(QFileInfo(filePath).absoluteFilePath());
    return load(error);
}

bool BinWorksetStore::load(QString *error) {
    selections_.clear();
    exclusions_.clear();
    fileExisted_ = !filePath_.isEmpty() && QFileInfo::exists(filePath_);
    loadError_.clear();
    if (!fileExisted_) {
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
        loadError_ = QStringLiteral("BIN 工作集文件无效：%1").arg(parseError.errorString());
        if (error) *error = loadError_;
        return false;
    }

    const QJsonObject root = document.object();
    if (root.value(QStringLiteral("schema_version")).toString() != QStringLiteral("1.0")
        || !root.value(QStringLiteral("selections")).isArray()
        || !root.value(QStringLiteral("exclusions")).isArray()) {
        loadError_ = QStringLiteral("BIN 工作集文件格式不受支持。");
        if (error) *error = loadError_;
        return false;
    }

    for (const QJsonValue &value : root.value(QStringLiteral("selections")).toArray()) {
        if (!value.isObject()) {
            loadError_ = QStringLiteral("BIN 工作集 selection 必须是对象。");
            selections_.clear();
            if (error) *error = loadError_;
            return false;
        }
        const QJsonObject object = value.toObject();
        const QString type = object.value(QStringLiteral("type")).toString().trimmed().toLower();
        QString path;
        QString pathError;
        if (!normalizeSelectionPath(type, object.value(QStringLiteral("path")).toString(),
                                    &path, &pathError)) {
            loadError_ = pathError;
            selections_.clear();
            if (error) *error = loadError_;
            return false;
        }
        if (!containsSelection(type, path)) selections_.append({type, path});
    }

    for (const QJsonValue &value : root.value(QStringLiteral("exclusions")).toArray()) {
        QString path;
        QString pathError;
        if (!value.isString() || !normalizeExclusionPath(value.toString(), &path, &pathError)) {
            loadError_ = pathError.isEmpty()
                ? QStringLiteral("BIN 工作集 exclusion 必须是相对 BIN 文件或文件夹路径。")
                : pathError;
            selections_.clear();
            exclusions_.clear();
            if (error) *error = loadError_;
            return false;
        }
        if (!exclusions_.contains(path, Qt::CaseInsensitive)) exclusions_.append(path);
    }
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::save(QString *error) {
    if (filePath_.isEmpty()) {
        if (error) *error = QStringLiteral("BIN 工作集配置目录尚未指定。");
        return false;
    }
    if (!QDir().mkpath(QFileInfo(filePath_).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建 BIN 工作集配置目录。");
        return false;
    }

    QJsonArray selections;
    for (const auto &selection : selections_) {
        selections.append(QJsonObject{{QStringLiteral("type"), selection.type},
                                      {QStringLiteral("path"), selection.path}});
    }
    QJsonArray exclusions;
    for (const QString &path : exclusions_) exclusions.append(path);
    const QByteArray bytes = QJsonDocument(QJsonObject{
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("selections"), selections},
        {QStringLiteral("exclusions"), exclusions}}).toJson(QJsonDocument::Indented);
    QSaveFile file(filePath_);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)
        || file.write(bytes) != bytes.size() || !file.commit()) {
        if (error) *error = file.errorString();
        return false;
    }
    fileExisted_ = true;
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::restore(const BinWorksetStore &snapshot, QString *error) {
    if (filePath_ != snapshot.filePath_) {
        if (error) *error = QStringLiteral("BIN 工作集恢复路径不匹配。");
        return false;
    }
    const QString path = filePath_;
    *this = snapshot;
    if (!fileExisted_) {
        const bool removed = !QFileInfo::exists(path) || QFile::remove(path);
        if (!removed && error) *error = QStringLiteral("无法回滚 BIN 工作集文件。");
        return removed;
    }
    return save(error);
}

bool BinWorksetStore::addSelection(const QString &type, const QString &path, QString *error) {
    const QString normalizedType = type.trimmed().toLower();
    QString normalizedPath;
    if (!normalizeSelectionPath(normalizedType, path, &normalizedPath, error)) return false;
    if (!containsSelection(normalizedType, normalizedPath))
        selections_.append({normalizedType, normalizedPath});
    removeExclusion(normalizedPath);
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::removeSelection(const QString &type, const QString &path, QString *error) {
    const QString normalizedType = type.trimmed().toLower();
    QString normalizedPath;
    if (!normalizeSelectionPath(normalizedType, path, &normalizedPath, error)) return false;
    const QString key = selectionKey(normalizedType, normalizedPath);
    for (qsizetype i = selections_.size() - 1; i >= 0; --i) {
        if (selectionKey(selections_.at(i).type, selections_.at(i).path) == key)
            selections_.removeAt(i);
    }
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::addExclusion(const QString &path, QString *error) {
    QString normalizedPath;
    if (!normalizeExclusionPath(path, &normalizedPath, error)) return false;
    if (!exclusions_.contains(normalizedPath, Qt::CaseInsensitive)) exclusions_.append(normalizedPath);
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::removeExclusion(const QString &path, QString *error) {
    QString normalizedPath;
    if (!normalizeExclusionPath(path, &normalizedPath, error)) return false;
    for (qsizetype i = exclusions_.size() - 1; i >= 0; --i)
        if (exclusions_.at(i).compare(normalizedPath, Qt::CaseInsensitive) == 0)
            exclusions_.removeAt(i);
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::containsSelection(const QString &type, const QString &path) const {
    QString normalizedPath;
    if (!normalizeSelectionPath(type, path, &normalizedPath, nullptr)) return false;
    const QString key = selectionKey(type, normalizedPath);
    for (const auto &selection : selections_)
        if (selectionKey(selection.type, selection.path) == key) return true;
    return false;
}

void BinWorksetStore::clear() {
    selections_.clear();
    exclusions_.clear();
}

bool BinWorksetStore::normalizeSelectionPath(const QString &type, const QString &path,
                                             QString *normalized, QString *error) {
    const QString normalizedType = type.trimmed().toLower();
    if (normalizedType != QStringLiteral("file") && normalizedType != QStringLiteral("folder")) {
        if (error) *error = QStringLiteral("BIN 工作集 selection 类型必须是 file 或 folder。");
        return false;
    }
    QString value;
    if (!normalizeRelativePath(path, normalizedType == QStringLiteral("folder"), &value, error))
        return false;
    if (normalizedType == QStringLiteral("file")
        && QFileInfo(value).suffix().compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0) {
        if (error) *error = QStringLiteral("BIN 工作集 file selection 必须指向 .bin 文件：%1").arg(path);
        return false;
    }
    if (normalized) *normalized = value;
    if (error) error->clear();
    return true;
}

bool BinWorksetStore::normalizeExclusionPath(const QString &path, QString *normalized,
                                             QString *error) {
    return normalizeRelativePath(path, false, normalized, error);
}

} // namespace vtc
