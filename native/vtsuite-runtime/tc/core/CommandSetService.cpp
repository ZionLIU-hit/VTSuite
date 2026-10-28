#include "core/CommandSetService.h"

#include <QBuffer>
#include <QCryptographicHash>
#include <QDataStream>
#include <QDateTime>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QSaveFile>
#include <QSet>
#include <QRegularExpression>

#include <algorithm>

namespace vtc {
namespace {

QString cleanCategory(QString value) {
    value = value.trimmed().replace('\\', '/');
    while (value.startsWith('/')) value.remove(0, 1);
    while (value.endsWith('/')) value.chop(1);
    return value.isEmpty() ? QStringLiteral("未分类") : value;
}

bool samePayload(const CommandDefinition &existing, const QByteArray &payload,
                 const BinaryResourceContext &context) {
    if (!existing.binaryPassthrough) return false;
    const QString path = context.resolveReadPath(existing.resourcePath, existing.metadata);
    const QFileInfo info(path);
    if (!info.isFile() || !info.isReadable() || info.size() != payload.size()) return false;
    QFile file(path);
    return file.open(QIODevice::ReadOnly) && file.readAll() == payload
        && file.error() == QFileDevice::NoError;
}

QStringList categoryPrefixes(const QString &category) {
    QStringList result;
    QString prefix;
    for (const QString &part : category.split('/', Qt::SkipEmptyParts)) {
        prefix = prefix.isEmpty() ? part : prefix + QStringLiteral("/") + part;
        if (!result.contains(prefix)) result.append(prefix);
    }
    return result;
}

QString managedBinId(const QString &relativePath, const CommandCatalog &catalog) {
    const QString digest = QString::fromLatin1(
        QCryptographicHash::hash(relativePath.toUtf8(), QCryptographicHash::Sha256)
            .left(6).toHex().toUpper());
    QString candidate = QStringLiteral("BIN_%1").arg(digest);
    int suffix = 2;
    while (const auto *existing = catalog.find(candidate)) {
        if (existing->binaryPassthrough
            && QDir::fromNativeSeparators(existing->resourcePath).compare(
                QDir::fromNativeSeparators(relativePath), Qt::CaseInsensitive) == 0
            && existing->resourceKind == QStringLiteral("manual_bin"))
            return candidate;
        candidate = QStringLiteral("BIN_%1_%2").arg(digest).arg(suffix++);
    }
    return candidate;
}

bool isManualBinCommand(const CommandDefinition &command) {
    if (!command.binaryPassthrough) return false;
    return command.resourceKind == QStringLiteral("manual_bin");
}

bool isManualBinResource(const ResourceMetadata &resource) {
    if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0) return false;
    return resource.resourceKind == QStringLiteral("manual_bin");
}

QString relativeFolderFor(const QString &relativePath) {
    const QString folder = QFileInfo(relativePath).path().replace('\\', '/');
    return folder.isEmpty() || folder == QStringLiteral(".")
        ? QStringLiteral("未分类") : cleanCategory(folder);
}

QString safeBinFileName(QString value, const QString &fallback) {
    value = QFileInfo(value).fileName().trimmed();
    value.replace(QRegularExpression(QStringLiteral(R"([<>:"/\\|?*\x00-\x1F])")),
                  QStringLiteral("_"));
    while (value.endsWith(QLatin1Char('.')) || value.endsWith(QLatin1Char(' ')))
        value.chop(1);
    return value.isEmpty() || value == QStringLiteral(".")
        || value == QStringLiteral("..") ? fallback : value;
}

QString readableCopyPath(const QString &relativePath, const QSet<QString> &reserved) {
    const QString normalized = QDir::fromNativeSeparators(relativePath);
    const QFileInfo info(normalized);
    const QString directory = info.path() == QStringLiteral(".") ? QString{} : info.path();
    const QString base = info.completeBaseName();
    const QString suffix = info.suffix().isEmpty()
        ? QString{} : QStringLiteral(".") + info.suffix();
    for (int index = 2; index < 100000; ++index) {
        const QString candidateName = QStringLiteral("%1 (%2)%3")
            .arg(base).arg(index).arg(suffix);
        const QString candidate = directory.isEmpty()
            ? candidateName : QDir(directory).filePath(candidateName);
        if (!reserved.contains(candidate.toCaseFolded())) return candidate;
    }
    return normalized;
}

void preserveBinaryUsageMetadata(const CommandCatalog &catalog,
                                 const QString &resourceId,
                                 QJsonObject *metadata) {
    if (!metadata) return;
    for (const auto &resource : catalog.resources()) {
        if (resource.type.compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0
            || resource.resourceId.compare(resourceId, Qt::CaseInsensitive) != 0) continue;
        for (const QString &key : {QStringLiteral("specification_id"),
                                   QStringLiteral("specification_name"),
                                   QStringLiteral("publication_revision"),
                                   QStringLiteral("step_name"),
                                   QStringLiteral("step_sequence"),
                                   QStringLiteral("archive_time_token"),
                                   QStringLiteral("logical_step_id"),
                                   QStringLiteral("physical_step_id"),
                                   QStringLiteral("step_id"),
                                   QStringLiteral("source_original_path"),
                                   QStringLiteral("resource_status"),
                                   QStringLiteral("resource_warning")}) {
            if (!metadata->contains(key) && resource.metadata.contains(key))
                metadata->insert(key, resource.metadata.value(key));
        }
        return;
    }
}

struct FileBackup {
    QString path;
    bool existed{false};
    QByteArray bytes;
};

} // namespace

void CommandSetService::configure(CommandCatalog *catalog, QString catalogPath,
                                  QString binRoot, QString stateDirectory) {
    catalog_ = catalog;
    catalogPath_ = catalogPath.trimmed().isEmpty()
        ? QString{} : QDir::cleanPath(std::move(catalogPath));
    if (!stateDirectory.trimmed().isEmpty()) {
        stateDirectory_ = QDir::cleanPath(QFileInfo(stateDirectory).absoluteFilePath());
        binWorksetStore_.configure(
            QDir(stateDirectory_).filePath(QStringLiteral("bin-workset.json")), nullptr);
    }
    if (catalog_ && (!binRoot.trimmed().isEmpty()
        || !catalog_->binaryContext().isConfigured()))
        catalog_->configureBinaryResources(catalogPath_, std::move(binRoot));
    QString settingsError;
    binSettingsStore_.configure(catalog_ ? catalog_->binaryContext().binRoot() : QString{},
                                &settingsError);
}

QString CommandSetService::normalizedCategory(const QString &category) {
    return cleanCategory(category);
}

QJsonObject CommandSetService::entryJson(const CommandSetImportEntry &entry) {
    const auto &command = entry.command;
    return QJsonObject{{QStringLiteral("command_id"), command.commandId},
                       {QStringLiteral("resource_id"), command.commandId},
                       {QStringLiteral("resource_kind"), QStringLiteral("manual_bin")},
                       {QStringLiteral("relative_path"), command.resourcePath},
                       {QStringLiteral("content_sha256"), command.resourceSha256},
                       {QStringLiteral("created_by"), command.createdBy},
                       {QStringLiteral("name"), command.name},
                       {QStringLiteral("category"), command.category},
                       {QStringLiteral("source"), entry.sourceKey},
                       {QStringLiteral("size"), command.resourceSize > 0 ? command.resourceSize : command.binaryData.size()},
                       {QStringLiteral("sha256"), command.resourceSha256},
                       {QStringLiteral("conflict"), !entry.existingId.isEmpty()
                            && !entry.contentIdentical},
                       {QStringLiteral("existing_id"), entry.existingId},
                       {QStringLiteral("existing_name"), entry.existingName},
                       {QStringLiteral("identical"), entry.contentIdentical},
                       {QStringLiteral("existing_is_bin"), entry.existingIsBinary},
                       {QStringLiteral("target_type"), command.targetType}};
}

QString CommandSetService::categoryIndexPath() const {
    if (!stateDirectory_.isEmpty())
        return QDir(stateDirectory_).filePath(QStringLiteral("command_set_categories.json"));
    return catalogPath_.isEmpty() ? QString{}
        : QDir(QFileInfo(catalogPath_).absolutePath()).filePath(
              QStringLiteral("command_set_categories.json"));
}

bool CommandSetService::saveCategoryIndex(
    QString *error, const QList<CommandDefinition> &additionalCommands) const {
    const QString path = categoryIndexPath();
    if (path.isEmpty()) {
        if (error) error->clear();
        return true;
    }
    QStringList categories;
    QFile existing(path);
    if (existing.open(QIODevice::ReadOnly)) {
        const auto document = QJsonDocument::fromJson(existing.readAll());
        for (const auto &value : document.object().value(QStringLiteral("categories")).toArray()) {
            const QString category = cleanCategory(value.toString());
            if (category != QStringLiteral("未分类") && !categories.contains(category))
                categories.append(category);
        }
        existing.close();
    }
    for (const auto &command : catalog_->commands()) {
        if (!command.binaryPassthrough || isManualBinCommand(command)) continue;
        for (const QString &category : categoryPrefixes(cleanCategory(command.category)))
            if (!categories.contains(category)) categories.append(category);
    }
    for (const auto &command : additionalCommands) {
        if (!command.binaryPassthrough) continue;
        for (const QString &category : categoryPrefixes(cleanCategory(command.category)))
            if (!categories.contains(category)) categories.append(category);
    }
    if (!QDir().mkpath(QFileInfo(path).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建 BIN 文件夹索引配置目录。");
        return false;
    }
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        if (error) *error = file.errorString();
        return false;
    }
    const QByteArray data = QJsonDocument(QJsonObject{
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("categories"), QJsonArray::fromStringList(categories)}})
                                .toJson(QJsonDocument::Indented);
    if (file.write(data) != data.size() || !file.commit()) {
        if (error) *error = file.errorString().isEmpty()
            ? QStringLiteral("BIN 文件夹索引写入失败") : file.errorString();
        return false;
    }
    return true;
}

CommandSetImportResult CommandSetService::prepareImport(const QString &path,
                                                         const QString &category,
                                                         const QStringList &selectedFiles) const {
    CommandSetImportResult result;
    if (!catalog_) {
        result.errors.append(QStringLiteral("BIN 文件库服务尚未初始化"));
        result.failed = 1;
        return result;
    }
    if (!binSettingsStore_.loadError().isEmpty()) {
        result.errors.append(binSettingsStore_.loadError());
        result.failed = 1;
        return result;
    }
    if (!catalog_->binaryContext().isConfigured()) {
        result.errors.append(QStringLiteral("BIN_ROOT_NOT_BOUND：BIN 根目录尚未绑定。"));
        result.failed = 1; return result;
    }
    const QFileInfo input(path);
    if (!input.exists()) {
        result.errors.append(QStringLiteral("SOURCE_FILE_NOT_FOUND：源路径不存在：%1").arg(path));
        result.failed = 1;
        return result;
    }
    const bool singleFile = input.isFile();
    if (singleFile && input.suffix().compare(QStringLiteral("bin"), Qt::CaseInsensitive) != 0) {
        result.errors.append(QStringLiteral("只支持 BIN 文件或包含 BIN 文件的目录：%1").arg(path));
        result.failed = 1;
        return result;
    }

    const QString rootPath = singleFile ? input.absolutePath() : input.absoluteFilePath();
    const QDir root(rootPath);
    const QString rootName = singleFile
        ? QString{}
        : (input.fileName().isEmpty() ? QStringLiteral("BIN 文件夹") : input.fileName());
    QStringList files;
    if (singleFile) {
        files.append(input.absoluteFilePath());
    } else if (!selectedFiles.isEmpty()) {
        // Runtime supplies only files resolved through the model's registered scope.
        // Keep the mature directory-relative naming/category/import rules below.
        files = selectedFiles;
    } else {
        QDirIterator iterator(root.absolutePath(), {QStringLiteral("*.bin")},
                              QDir::Files, QDirIterator::Subdirectories);
        while (iterator.hasNext()) files.append(iterator.next());
    }
    if (files.isEmpty()) {
        result.errors.append(QStringLiteral("所选路径中没有找到 BIN 文件"));
        result.failed = 1;
        return result;
    }

    const QString baseCategory = normalizedCategory(category.isEmpty() ? rootName : category);
    result.category = baseCategory;
    for (const QString &filePath : files) {
        const QString relativeFile = root.relativeFilePath(filePath).replace('\\', '/');
        const QString relativeFolder = QFileInfo(relativeFile).path().replace('\\', '/');
        const QString fileCategory = relativeFolder == QStringLiteral(".")
            ? baseCategory : cleanCategory(baseCategory + QStringLiteral("/") + relativeFolder);
        QFile file(filePath);
        ++result.filesProcessed;
        if (!file.open(QIODevice::ReadOnly)) {
            result.errors.append(QStringLiteral("SOURCE_FILE_READ_FAILED：%1：%2").arg(relativeFile, file.errorString()));
            ++result.failed;
            continue;
        }
        const QByteArray data = file.readAll();
        if (data.isEmpty()) {
            result.errors.append(QStringLiteral("SOURCE_FILE_EMPTY：%1：BIN 文件为空").arg(relativeFile));
            ++result.failed;
            continue;
        }
        QList<CommandSetImportEntry> fileEntries;
        auto appendEntry = [this, &fileEntries, &relativeFile, &relativeFolder,
                            &fileCategory, &filePath, &rootName, singleFile](
                               const QString &name, const QString &sourceKey,
                               const QByteArray &payload) {
            if (payload.isEmpty()) return;
            CommandDefinition command;
            const QString stableSourceKey = rootName.isEmpty() ? sourceKey
                                                                : rootName + QLatin1Char('/') + sourceKey;
            const QString fallbackName = QFileInfo(filePath).completeBaseName()
                + QStringLiteral(".bin");
            const QString fileName = safeBinFileName(
                name.endsWith(QStringLiteral(".bin"), Qt::CaseInsensitive)
                    ? name : name + QStringLiteral(".bin"), fallbackName);
            command.name = QFileInfo(fileName).completeBaseName();
            command.description = QStringLiteral("从 BIN 文件导入：%1").arg(stableSourceKey);
            command.category = fileCategory;
            command.enabled = true;
            command.binaryPassthrough = true;
            command.resourceKind = QStringLiteral("manual_bin");
            command.binaryData = payload;
            QString managedFolder;
            if (!singleFile) {
                managedFolder = relativeFolder == QStringLiteral(".")
                    ? rootName : rootName + QLatin1Char('/') + relativeFolder;
            } else if (sourceKey.contains(QLatin1Char('#'))) {
                managedFolder = QFileInfo(filePath).completeBaseName();
            }
            command.resourcePath = managedFolder.isEmpty()
                ? fileName : QDir(managedFolder).filePath(fileName);
            command.commandId = binSettingsStore_.resourceId(command.resourcePath);
            if (command.commandId.isEmpty()) command.commandId = managedBinId(command.resourcePath, *catalog_);
            const QString savedTarget = binSettingsStore_.targetType(command.resourcePath);
            command.targetType = savedTarget.isEmpty()
                ? defaultBinTargetType(fileName) : savedTarget;
            command.resourceSha256 = QString::fromLatin1(QCryptographicHash::hash(payload, QCryptographicHash::Sha256).toHex());
            command.resourceSize = payload.size();
            command.createdAt = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
            command.createdBy = QStringLiteral("manual-bin");
            command.metadata.insert(QStringLiteral("binary_payload_semantics"),
                binSettingsStore_.binaryPayloadSemantics(command.resourcePath));
            command.metadata.insert(QStringLiteral("original_file_name"), fileName);
            command.metadata.insert(QStringLiteral("source_relative_path"), relativeFile);
            command.metadata.insert(QStringLiteral("source_root_name"), rootName);
            command.metadata.insert(QStringLiteral("source_key"), stableSourceKey);
            command.metadata = BinaryResourceContext::withPathBase(
                command.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
            CommandSetImportEntry entry;
            entry.sourceKey = stableSourceKey;
            entry.sourceFilePath = filePath;
            entry.command = command;
            entry.targetTypeConfigured = !savedTarget.isEmpty();
            fileEntries.append(entry);
        };

        if (!data.startsWith("VTCBIN01")) {
            appendEntry(QFileInfo(filePath).completeBaseName(), relativeFile, data);
            result.entries.append(fileEntries);
            continue;
        }
        QBuffer buffer;
        buffer.setData(data);
        buffer.open(QIODevice::ReadOnly);
        QDataStream stream(&buffer);
        stream.setByteOrder(QDataStream::BigEndian);
        char magic[8]{};
        bool valid = stream.readRawData(magic, 8) == 8;
        quint32 count = 0;
        if (valid) stream >> count;
        if (!valid || count > 100000) {
            result.errors.append(QStringLiteral("%1：BIN 文件头或数量无效").arg(relativeFile));
            ++result.failed;
            continue;
        }
        for (quint32 index = 0; index < count && valid; ++index) {
            quint16 idLength = 0;
            stream >> idLength;
            if (stream.status() != QDataStream::Ok || idLength > buffer.bytesAvailable()) { valid = false; break; }
            QByteArray id(idLength, Qt::Uninitialized);
            if (stream.readRawData(id.data(), id.size()) != id.size()) { valid = false; break; }
            quint32 payloadLength = 0;
            stream >> payloadLength;
            if (stream.status() != QDataStream::Ok || payloadLength > quint64(buffer.bytesAvailable())) { valid = false; break; }
            QByteArray payload(payloadLength, Qt::Uninitialized);
            if (stream.readRawData(payload.data(), payload.size()) != payload.size()) { valid = false; break; }
            const QString decodedName = QString::fromUtf8(id).trimmed();
            const QString recordName = decodedName.isEmpty()
                ? QStringLiteral("%1_%2").arg(QFileInfo(filePath).completeBaseName()).arg(index + 1)
                : decodedName;
            appendEntry(recordName, relativeFile + QStringLiteral("#") + QString::number(index), payload);
        }
        if (!valid) {
            // A malformed container is one failed input file.  Do not expose
            // records parsed before the malformed record as a partial import.
            fileEntries.clear();
            result.errors.append(QStringLiteral("%1：旧版 BIN 容器结构不完整").arg(relativeFile));
            ++result.failed;
        } else {
            result.entries.append(fileEntries);
        }
    }
    if (result.entries.isEmpty() && result.failed == 0) {
        result.errors.append(QStringLiteral("未找到可导入的 BIN 指令"));
        result.failed = 1;
    }
    for (CommandSetImportEntry& entry : result.entries) {
        const CommandDefinition *existing = catalog_ ? catalog_->find(entry.command.commandId) : nullptr;
        if (!existing && catalog_) {
            for (const auto &candidate : catalog_->commands()) {
                if (!candidate.binaryPassthrough
                    || QDir::fromNativeSeparators(candidate.resourcePath).compare(
                        QDir::fromNativeSeparators(entry.command.resourcePath),
                        Qt::CaseInsensitive) != 0) continue;
                existing = catalog_->find(candidate.commandId);
                break;
            }
        }
        if (existing) {
            entry.existingId = existing->commandId;
            entry.existingName = existing->name;
            entry.contentIdentical = samePayload(*existing, entry.command.binaryData, catalog_->binaryContext());
            entry.existingOnDisk = QFileInfo(catalog_->binaryContext().resolveReadPath(
                existing->resourcePath, existing->metadata)).isFile();
            entry.existingIsBinary = existing->binaryPassthrough;
            if (!isManualBinCommand(*existing) && entry.contentIdentical)
                entry.targetTypeConfigured = true;
            continue;
        }
        if (!catalog_ || !catalog_->binaryContext().isConfigured()) continue;
        QString pathError;
        const QString destination = catalog_->binaryContext().resolveReadPath(
            entry.command.resourcePath, entry.command.metadata, &pathError);
        if (destination.isEmpty() || !QFileInfo(destination).isFile()) continue;
        entry.existingOnDisk = true;
        entry.existingId = managedBinId(entry.command.resourcePath, *catalog_);
        entry.existingName = QFileInfo(destination).completeBaseName();
        entry.existingIsBinary = true;
        if (QFileInfo(destination).absoluteFilePath().compare(
                QFileInfo(entry.sourceFilePath).absoluteFilePath(), Qt::CaseInsensitive) == 0) {
            entry.contentIdentical = true;
            continue;
        }
        QFile existingFile(destination);
        if (existingFile.open(QIODevice::ReadOnly))
            entry.contentIdentical = existingFile.readAll() == entry.command.binaryData;
    }
    return result;
}

CommandSetImportResult CommandSetService::prepareManagedBinLoad(const QString &path) const {
    return prepareManagedBinSelection(path, true);
}

CommandSetImportResult CommandSetService::prepareManagedBinSelection(
    const QString &path, bool failWhenEmpty) const {
    CommandSetImportResult result;
    result.managedBinLoad = true;
    result.selectedPath = path;
    if (!catalog_) {
        result.errors.append(QStringLiteral("BIN 文件库服务尚未初始化"));
        result.failed = 1;
        return result;
    }
    const BinaryResourceContext &context = catalog_->binaryContext();
    if (!context.isConfigured()) {
        result.errors.append(QStringLiteral("BIN 根目录尚未绑定。"));
        result.failed = 1;
        return result;
    }
    if (!binSettingsStore_.loadError().isEmpty()) {
        result.errors.append(binSettingsStore_.loadError());
        result.failed = 1;
        return result;
    }

    const QFileInfo selected(path);
    if (!selected.exists() || (!selected.isFile() && !selected.isDir())
        || (selected.isFile() && selected.suffix().compare(QStringLiteral("bin"),
                                                            Qt::CaseInsensitive) != 0)) {
        result.errors.append(QStringLiteral("请选择当前 BIN 存储目录中的 BIN 文件或文件夹。"));
        result.failed = 1;
        return result;
    }
    const QString root = QDir::cleanPath(QFileInfo(context.binRoot()).absoluteFilePath());
    const QString selectedPath = QDir::cleanPath(selected.absoluteFilePath());
    const QString selectedRelative = QDir::fromNativeSeparators(
        QDir(root).relativeFilePath(selectedPath));
    if (selectedPath.compare(root, Qt::CaseInsensitive) != 0
        && (QFileInfo(selectedRelative).isAbsolute()
            || selectedRelative == QStringLiteral("..")
            || selectedRelative.startsWith(QStringLiteral("../")))) {
        result.errors.append(QStringLiteral("只能按需打开当前 BIN 存储目录中的文件或文件夹。"));
        result.failed = 1;
        return result;
    }

    const QString artifactDirectory = QDir::cleanPath(
        context.artifactMetadataDirectory());
    const QString trashDirectory = QDir::cleanPath(context.trashDirectory());
    const auto isWithin = [](const QString &path, const QString &directory) {
        if (directory.isEmpty()) return false;
        if (path.compare(directory, Qt::CaseInsensitive) == 0) return true;
        const QString relative = QDir::fromNativeSeparators(
            QDir(directory).relativeFilePath(path));
        return !QFileInfo(relative).isAbsolute()
            && relative != QStringLiteral("..")
            && !relative.startsWith(QStringLiteral("../"));
    };
    if (isWithin(selectedPath, trashDirectory)) {
        result.errors.append(QStringLiteral("回收目录不作为人工 BIN 工作集打开。"));
        result.failed = 1;
        return result;
    }
    const bool explicitlySelectedArtifactPath = isWithin(selectedPath, artifactDirectory);

    QStringList files;
    if (selected.isFile()) {
        files.append(selectedPath);
    } else {
        QStringList directories{selectedPath};
        const QDir::Filters entryFilters = QDir::Files | QDir::Dirs
            | QDir::NoDotAndDotDot | QDir::NoSymLinks | QDir::Readable;
        while (!directories.isEmpty()) {
            const QString directoryPath = directories.takeLast();
            const QFileInfoList entries = QDir(directoryPath).entryInfoList(entryFilters);
            for (const QFileInfo &entry : entries) {
                const QString entryPath = QDir::cleanPath(entry.absoluteFilePath());
                if (entry.isDir()) {
                    if (!isWithin(entryPath, trashDirectory)
                        && (explicitlySelectedArtifactPath
                            || !isWithin(entryPath, artifactDirectory)))
                        directories.append(entryPath);
                } else if (entry.isFile()
                           && entry.suffix().compare(QStringLiteral("bin"),
                                                     Qt::CaseInsensitive) == 0) {
                    files.append(entryPath);
                }
            }
        }
        files.sort(Qt::CaseInsensitive);
    }
    result.filesProcessed = files.size();
    QSet<QString> usedIds;
    for (const QString &absolutePath : files) {
        const QFileInfo info(absolutePath);
        if (!info.isFile() || info.size() <= 0) {
            result.errors.append(QStringLiteral("BIN 文件为空或不可用：%1").arg(absolutePath));
            ++result.failed;
            continue;
        }
        QString pathError;
        const QString relative = context.relativeToBinRoot(absolutePath, &pathError);
        if (relative.isEmpty()) {
            result.errors.append(pathError);
            ++result.failed;
            continue;
        }
        CommandDefinition command;
        command.commandId = binSettingsStore_.resourceId(relative);
        if (command.commandId.isEmpty()) command.commandId = managedBinId(relative, *catalog_);
        int suffix = 2;
        const QString baseId = command.commandId;
        while (usedIds.contains(command.commandId.toCaseFolded()))
            command.commandId = QStringLiteral("%1_%2").arg(baseId).arg(suffix++);
        usedIds.insert(command.commandId.toCaseFolded());
        command.name = info.completeBaseName();
        command.description = QStringLiteral("按需打开 BIN：%1").arg(relative);
        command.category = relativeFolderFor(relative);
        const QString savedTarget = binSettingsStore_.targetType(relative);
        command.targetType = savedTarget.isEmpty()
            ? defaultBinTargetType(info.fileName()) : savedTarget;
        command.enabled = true;
        command.binaryPassthrough = true;
        command.resourceKind = QStringLiteral("manual_bin");
        command.resourcePath = relative;
        command.resourceSize = info.size();
        command.createdAt = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
        command.createdBy = QStringLiteral("manual-bin");
        command.metadata.insert(QStringLiteral("binary_payload_semantics"),
            binSettingsStore_.binaryPayloadSemantics(relative));
        command.metadata.insert(QStringLiteral("original_file_name"), info.fileName());
        command.metadata.insert(QStringLiteral("source_key"), relative);
        command.metadata.insert(QStringLiteral("resource_status"), QStringLiteral("available"));
        command.metadata = BinaryResourceContext::withPathBase(
            command.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
        CommandSetImportEntry entry;
        entry.sourceKey = relative;
        entry.sourceFilePath = absolutePath;
        entry.command = command;
        entry.targetTypeConfigured = !savedTarget.isEmpty();
        result.entries.append(entry);
    }
    if (failWhenEmpty && result.entries.isEmpty() && result.failed == 0) {
        result.errors.append(QStringLiteral("所选范围内没有可打开的 BIN 文件。"));
        result.failed = 1;
    }
    return result;
}

bool CommandSetService::loadCurrentBinWorkset(BinWorksetStore *workset,
                                              QString *errorCode,
                                              QString *errorMessage) const {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!workset || binWorksetStore_.filePath().isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 工作集配置路径尚未初始化。");
        return false;
    }

    *workset = binWorksetStore_;
    QString loadError;
    if (!workset->load(&loadError)) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
        if (errorMessage) *errorMessage = loadError;
        return false;
    }
    return true;
}

bool CommandSetService::commitManagedBinLoad(CommandSetImportResult *prepared,
                                              QString *errorCode,
                                              QString *errorMessage) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!catalog_ || !prepared || !prepared->managedBinLoad) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 按需加载服务尚未初始化");
        return false;
    }
    if (!prepared->errors.isEmpty() || prepared->entries.isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_LOAD_FAILED");
        if (errorMessage) *errorMessage = prepared->errors.join('\n');
        return false;
    }
    if (!binSettingsStore_.loadError().isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_INVALID");
        if (errorMessage) *errorMessage = binSettingsStore_.loadError();
        return false;
    }
    BinWorksetStore previous;
    if (!loadCurrentBinWorkset(&previous, errorCode, errorMessage)) return false;
    BinWorksetStore candidate = previous;
    const BinaryResourceContext &context = catalog_->binaryContext();
    QString relativePath;
    QString pathError;
    if (!context.isConfigured()
        || !(relativePath = context.relativeToBinRoot(prepared->selectedPath, &pathError)).size()) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_PATH_INVALID");
        if (errorMessage) *errorMessage = pathError.isEmpty()
            ? QStringLiteral("BIN 根目录尚未绑定。") : pathError;
        return false;
    }
    const QString selectionType = QFileInfo(prepared->selectedPath).isDir()
        ? QStringLiteral("folder") : QStringLiteral("file");
    if (!candidate.addSelection(selectionType, relativePath, &pathError)) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
        if (errorMessage) *errorMessage = pathError;
        return false;
    }
    if (!candidate.save(&pathError)) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_WRITE_FAILED");
        if (errorMessage) *errorMessage = pathError;
        return false;
    }

    int loaded = 0;
    if (!rebuildManagedBinWorkset(candidate, prepared->entries, errorCode,
                                  errorMessage, &loaded)) {
        QString rollbackError;
        candidate.restore(previous, &rollbackError);
        if (!rollbackError.isEmpty() && errorMessage)
            *errorMessage += QStringLiteral("；回滚 BIN 工作集失败：") + rollbackError;
        return false;
    }
    binWorksetStore_ = candidate;
    prepared->imported = prepared->entries.size();
    prepared->loaded = loaded;
    prepared->ok = true;
    return true;
}

bool CommandSetService::worksetExcludesPath(const BinWorksetStore &workset,
                                           const QString &relativePath) {
    const QString key = QDir::fromNativeSeparators(relativePath).toCaseFolded();
    for (const auto &selection : workset.selections()) {
        if (selection.type == QStringLiteral("file")
            && selection.path.compare(relativePath, Qt::CaseInsensitive) == 0)
            return false;
    }
    for (const QString &exclusion : workset.exclusions()) {
        const QString excluded = QDir::fromNativeSeparators(exclusion).toCaseFolded();
        if (key == excluded || key.startsWith(excluded + QLatin1Char('/'))) return true;
    }
    return false;
}

bool CommandSetService::rebuildManagedBinWorkset(
    const BinWorksetStore &workset,
    const QList<CommandSetImportEntry> &targetOverrides,
    QString *errorCode, QString *errorMessage, int *loaded) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (loaded) *loaded = 0;
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 工作集服务尚未初始化。");
        return false;
    }
    const BinaryResourceContext &context = catalog_->binaryContext();
    if (!context.isConfigured()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_ROOT_NOT_BOUND");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 根目录尚未绑定。");
        return false;
    }
    if (!binSettingsStore_.loadError().isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_INVALID");
        if (errorMessage) *errorMessage = binSettingsStore_.loadError();
        return false;
    }

    const QString root = QDir::cleanPath(QFileInfo(context.binRoot()).absoluteFilePath());
    QList<CommandSetImportEntry> entries;
    QSet<QString> seenPaths;
    for (const auto &selection : workset.selections()) {
        const QString absolutePath = selection.path == QStringLiteral(".")
            ? root : QDir(root).filePath(selection.path);
        const QFileInfo selected(absolutePath);
        if (!selected.exists()
            || (selection.type == QStringLiteral("folder") && !selected.isDir())
            || (selection.type == QStringLiteral("file") && !selected.isFile())) continue;

        CommandSetImportResult prepared = prepareManagedBinSelection(absolutePath, false);
        if (!prepared.errors.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_LOAD_FAILED");
            if (errorMessage) *errorMessage = prepared.errors.join(QLatin1Char('\n'));
            return false;
        }
        for (auto entry : prepared.entries) {
            const QString path = QDir::fromNativeSeparators(entry.command.resourcePath);
            const QString key = path.toCaseFolded();
            if (seenPaths.contains(key) || worksetExcludesPath(workset, path)) continue;
            seenPaths.insert(key);
            const auto override = std::find_if(targetOverrides.cbegin(), targetOverrides.cend(),
                [&key](const CommandSetImportEntry &candidate) {
                    return QDir::fromNativeSeparators(candidate.command.resourcePath)
                        .toCaseFolded() == key;
                });
            if (override != targetOverrides.cend())
                entry.command.targetType = override->command.targetType;
            entries.append(std::move(entry));
        }
    }

    const BinSettingsStore settingsBackup = binSettingsStore_;
    bool settingsChanged = false;
    for (auto &entry : entries) {
        const QString relativePath = entry.command.resourcePath;
        const QString savedTarget = binSettingsStore_.targetType(relativePath);
        QString target = savedTarget;
        if (target.isEmpty() || !targetOverrides.isEmpty()) {
            const QString requested = entry.command.targetType.trimmed().toLower();
            target = requested == QStringLiteral("standard")
                || requested == QStringLiteral("dynamics")
                ? requested : defaultBinTargetType(QFileInfo(relativePath).fileName());
        }
        if (target != QStringLiteral("standard") && target != QStringLiteral("dynamics"))
            target = defaultBinTargetType(QFileInfo(relativePath).fileName());
        entry.command.targetType = target;
        entry.command.metadata.insert(QStringLiteral("binary_payload_semantics"),
            binSettingsStore_.binaryPayloadSemantics(relativePath));
        entry.command.createdBy = QStringLiteral("manual-bin");
        if (savedTarget != target) {
            QString settingsError;
            if (!binSettingsStore_.setTargetType(relativePath, target, &settingsError)) {
                binSettingsStore_ = settingsBackup;
                if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_INVALID");
                if (errorMessage) *errorMessage = settingsError;
                return false;
            }
            settingsChanged = true;
        }
        if (binSettingsStore_.resourceId(relativePath) != entry.command.commandId) {
            binSettingsStore_.setResourceId(relativePath, entry.command.commandId);
            settingsChanged = true;
        }
    }
    if (settingsChanged) {
        QString settingsError;
        if (!binSettingsStore_.save(&settingsError)) {
            binSettingsStore_ = settingsBackup;
            if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_WRITE_FAILED");
            if (errorMessage) *errorMessage = settingsError;
            return false;
        }
    }

    QList<CommandDefinition> commands;
    for (const auto &command : catalog_->commands())
        if (!isManualBinCommand(command)) commands.append(command);
    QList<ResourceMetadata> resources;
    for (const auto &resource : catalog_->resources())
        if (!isManualBinResource(resource)) resources.append(resource);
    for (const auto &entry : entries) commands.append(entry.command);
    catalog_->replace(commands);
    catalog_->replaceResources(resources);
    if (loaded) *loaded = entries.size();
    return true;
}

bool CommandSetService::restoreManagedBinWorkset(QString *errorCode,
                                                 QString *errorMessage,
                                                 int *loaded) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    QString loadError;
    if (!binWorksetStore_.load(&loadError)) {
        QString clearError;
        rebuildManagedBinWorkset(binWorksetStore_, {}, nullptr, &clearError, nullptr);
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
        if (errorMessage) {
            *errorMessage = loadError;
            if (!clearError.isEmpty())
                *errorMessage += QStringLiteral("；清除无效工作集的运行时内容失败：") + clearError;
        }
        return false;
    }
    return rebuildManagedBinWorkset(binWorksetStore_, {}, errorCode, errorMessage, loaded);
}

bool CommandSetService::preserveActiveManagedBinWorkset(
    CommandCatalog *destination, int *preserved,
    QString *errorCode, QString *errorMessage) const {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (preserved) *preserved = 0;
    if (!catalog_ || !destination) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 工作集服务尚未初始化。");
        return false;
    }

    const auto normalizedRoot = [](const CommandCatalog *catalog) {
        if (!catalog || !catalog->binaryContext().isConfigured()) return QString{};
        return QDir::cleanPath(QFileInfo(catalog->binaryContext().binRoot()).absoluteFilePath())
            .toCaseFolded();
    };
    const QString activeRoot = normalizedRoot(catalog_);
    const QString destinationRoot = normalizedRoot(destination);
    if (activeRoot.isEmpty() || activeRoot != destinationRoot) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_ROOT_MISMATCH");
        if (errorMessage) *errorMessage = QStringLiteral("只能在相同 BIN 根目录之间保留当前工作集。");
        return false;
    }

    QList<CommandDefinition> activeCommands;
    for (const auto &command : catalog_->commands())
        if (isManualBinCommand(command)) activeCommands.append(command);
    QList<ResourceMetadata> activeResources;
    for (const auto &resource : catalog_->resources())
        if (isManualBinResource(resource)) activeResources.append(resource);

    QList<CommandDefinition> commands;
    QSet<QString> commandIds;
    for (const auto &command : destination->commands()) {
        if (isManualBinCommand(command)) continue;
        commands.append(command);
        commandIds.insert(command.commandId.toCaseFolded());
    }
    for (const auto &command : activeCommands) {
        const QString id = command.commandId.toCaseFolded();
        if (commandIds.contains(id)) {
            if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_BIND_CONFLICT");
            if (errorMessage) {
                *errorMessage = QStringLiteral("新遥控协议与当前 BIN 工作集存在相同指令 ID：%1")
                                    .arg(command.commandId);
            }
            return false;
        }
        commandIds.insert(id);
        commands.append(command);
    }

    QList<ResourceMetadata> resources;
    for (const auto &resource : destination->resources())
        if (!isManualBinResource(resource)) resources.append(resource);
    for (const auto &resource : activeResources) resources.append(resource);

    destination->replace(commands);
    destination->replaceResources(resources);
    if (preserved) *preserved = activeCommands.size();
    return true;
}

bool CommandSetService::reloadManagedBinWorkset(QString *errorCode,
                                                QString *errorMessage,
                                                int *loaded) {
    return restoreManagedBinWorkset(errorCode, errorMessage, loaded);
}

bool CommandSetService::listManagedBinWorkset(QJsonObject *result,
                                               QString *errorCode,
                                               QString *errorMessage) const {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (result) *result = {};
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 工作集服务尚未初始化。");
        return false;
    }
    const BinaryResourceContext &context = catalog_->binaryContext();
    if (!context.isConfigured()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_ROOT_NOT_BOUND");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 根目录尚未绑定。");
        return false;
    }

    QList<CommandDefinition> commands;
    for (const auto &command : catalog_->commands()) {
        if (isManualBinCommand(command))
            commands.append(command);
    }
    std::sort(commands.begin(), commands.end(), [](const CommandDefinition &left,
                                                    const CommandDefinition &right) {
        const int pathOrder = QDir::fromNativeSeparators(left.resourcePath).compare(
            QDir::fromNativeSeparators(right.resourcePath), Qt::CaseInsensitive);
        return pathOrder == 0
            ? left.commandId.compare(right.commandId, Qt::CaseInsensitive) < 0
            : pathOrder < 0;
    });

    QJsonArray items;
    for (const auto &command : commands) {
        const QString resourceId = command.commandId.trimmed();
        if (resourceId.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_ITEM_INVALID");
            if (errorMessage) *errorMessage = QStringLiteral("当前人工 BIN 缺少 resource_id。");
            return false;
        }
        QString pathError;
        const QString absolutePath = context.resolveReadPath(
            command.resourcePath, command.metadata, &pathError);
        if (absolutePath.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_PATH_INVALID");
            if (errorMessage) *errorMessage = pathError;
            return false;
        }
        const QFileInfo info(absolutePath);
        if (!info.isFile()) { if (errorCode) *errorCode = "BIN_WORKSET_RESOURCE_MISSING"; if (errorMessage) *errorMessage = "BIN 文件不存在。"; return false; }
        const qint64 size = info.size();
        const QString relativePath = QDir::fromNativeSeparators(
            QDir(context.binRoot()).relativeFilePath(absolutePath));
        items.append(QJsonObject{
            {QStringLiteral("resource_id"), resourceId},
            {QStringLiteral("command_id"), resourceId},
            {QStringLiteral("name"), command.name},
            {QStringLiteral("resource_kind"), QStringLiteral("manual_bin")},
            {QStringLiteral("binary_passthrough"), true},
            {QStringLiteral("relative_path"), relativePath},
            {QStringLiteral("path"), absolutePath},
            {QStringLiteral("size"), size},
            {QStringLiteral("integrity_state"), QStringLiteral("not_verified")},
            {QStringLiteral("target_type"), command.targetType},
            {QStringLiteral("binary_payload_semantics"), command.metadata.value(
                QStringLiteral("binary_payload_semantics")).toString()},
            {QStringLiteral("created_by"), command.createdBy},
            {QStringLiteral("category"), command.category}});
    }
    if (result) {
        *result = QJsonObject{{QStringLiteral("bin_root"), context.binRoot()},
                              {QStringLiteral("items"), items},
                              {QStringLiteral("count"), items.size()}};
    }
    return true;
}

bool CommandSetService::removeManagedBinWorksetItems(
    const QStringList &relativeFiles, const QString &relativeFolder,
    QString *errorCode, QString *errorMessage, int *removed) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (removed) *removed = 0;
    BinWorksetStore previous;
    if (!loadCurrentBinWorkset(&previous, errorCode, errorMessage)) return false;
    BinWorksetStore candidate = previous;
    QString pathError;
    const QString folder = relativeFolder.trimmed();
    if (!folder.isEmpty() && folder != QStringLiteral("未分类")) {
        QString normalizedFolder;
        if (!BinWorksetStore::normalizeSelectionPath(QStringLiteral("folder"), folder,
                                                      &normalizedFolder, &pathError)) {
            if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
            if (errorMessage) *errorMessage = pathError;
            return false;
        }
        const auto atOrBelow = [&normalizedFolder](const QString &path) {
            const QString key = QDir::fromNativeSeparators(path).toCaseFolded();
            const QString parent = QDir::fromNativeSeparators(normalizedFolder).toCaseFolded();
            return key == parent || key.startsWith(parent + QLatin1Char('/'));
        };
        const QList<BinWorksetSelection> selections = candidate.selections();
        bool changed = false;
        for (const auto &selection : selections) {
            if (!atOrBelow(selection.path)) continue;
            candidate.removeSelection(selection.type, selection.path, nullptr);
            changed = true;
        }
        QStringList exclusions = candidate.exclusions();
        for (const QString &exclusion : exclusions) {
            if (!atOrBelow(exclusion)) continue;
            candidate.removeExclusion(exclusion, nullptr);
            changed = true;
        }
        bool coveredByParent = false;
        for (const auto &selection : candidate.selections()) {
            if (selection.type != QStringLiteral("folder")) continue;
            const QString parent = QDir::fromNativeSeparators(selection.path).toCaseFolded();
            const QString key = QDir::fromNativeSeparators(normalizedFolder).toCaseFolded();
            if (parent == QStringLiteral(".") || key.startsWith(parent + QLatin1Char('/'))) {
                coveredByParent = true;
                break;
            }
        }
        if (coveredByParent) {
            if (!candidate.addExclusion(normalizedFolder, &pathError)) {
                if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
                if (errorMessage) *errorMessage = pathError;
                return false;
            }
            changed = true;
        }
        if (removed) *removed = relativeFiles.size();
        if (!changed) {
            if (errorCode) *errorCode = QStringLiteral("MANUAL_BIN_NOT_FOUND");
            if (errorMessage) *errorMessage = QStringLiteral("所选文件夹不在当前 BIN 工作集中。");
            return false;
        }
    } else {
        if (relativeFiles.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("MANUAL_BIN_NOT_FOUND");
            if (errorMessage) *errorMessage = QStringLiteral("没有选中当前工作集中的 BIN 文件。");
            return false;
        }
        for (const QString &path : relativeFiles) {
            QString normalizedPath;
            if (!BinWorksetStore::normalizeExclusionPath(path, &normalizedPath, &pathError)) {
                if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
                if (errorMessage) *errorMessage = pathError;
                return false;
            }
            candidate.removeSelection(QStringLiteral("file"), normalizedPath, nullptr);
            bool coveredByFolder = false;
            for (const auto &selection : candidate.selections()) {
                if (selection.type != QStringLiteral("folder")) continue;
                const QString parent = QDir::fromNativeSeparators(selection.path).toCaseFolded();
                const QString key = QDir::fromNativeSeparators(normalizedPath).toCaseFolded();
                if (parent == QStringLiteral(".") || key.startsWith(parent + QLatin1Char('/'))) {
                    coveredByFolder = true;
                    break;
                }
            }
            if (coveredByFolder && !candidate.addExclusion(normalizedPath, &pathError)) {
                if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_INVALID");
                if (errorMessage) *errorMessage = pathError;
                return false;
            }
        }
        if (removed) *removed = relativeFiles.size();
    }

    if (!candidate.save(&pathError)) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_WRITE_FAILED");
        if (errorMessage) *errorMessage = pathError;
        return false;
    }
    int loaded = 0;
    if (!rebuildManagedBinWorkset(candidate, {}, errorCode, errorMessage, &loaded)) {
        QString rollbackError;
        candidate.restore(previous, &rollbackError);
        if (!rollbackError.isEmpty() && errorMessage)
            *errorMessage += QStringLiteral("；回滚 BIN 工作集失败：") + rollbackError;
        return false;
    }
    binWorksetStore_ = candidate;
    return true;
}

bool CommandSetService::setTargetType(const QString &resourceId, const QString &targetType,
                                      QString *errorCode, QString *errorMessage) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 文件服务尚未初始化");
        return false;
    }
    const auto *source = catalog_->findBinaryByResourceId(resourceId.trimmed());
    if (!source || !isManualBinCommand(*source)) {
        if (errorCode) *errorCode = QStringLiteral("MANUAL_BIN_NOT_FOUND");
        if (errorMessage) *errorMessage = QStringLiteral("当前工作集中未找到这个人工 BIN。" );
        return false;
    }
    const QString target = targetType.trimmed().toLower();
    BinSettingsStore settingsBackup = binSettingsStore_;
    QString settingsError;
    if (!binSettingsStore_.setTargetType(source->resourcePath, target, &settingsError)
        || !binSettingsStore_.save(&settingsError)) {
        binSettingsStore_ = settingsBackup;
        if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_WRITE_FAILED");
        if (errorMessage) *errorMessage = settingsError;
        return false;
    }
    CommandDefinition updated = *source;
    updated.targetType = target;
    catalog_->upsert(updated);
    return true;
}

bool CommandSetService::removeTargetSettings(const QStringList &relativePaths,
                                             QString *error) {
    if (!binSettingsStore_.loadError().isEmpty()) {
        if (error) *error = binSettingsStore_.loadError();
        return false;
    }
    BinSettingsStore snapshot = binSettingsStore_;
    bool changed = false;
    for (const QString &path : relativePaths) {
        changed = changed || binSettingsStore_.contains(path);
        QString removeError;
        if (!binSettingsStore_.remove(path, &removeError)) {
            binSettingsStore_ = snapshot;
            if (error) *error = removeError;
            return false;
        }
    }
    if (changed && !binSettingsStore_.save(error)) {
        QString restoreError;
        binSettingsStore_.restore(snapshot, &restoreError);
        if (error && !restoreError.isEmpty()) *error += QStringLiteral("；回滚失败：") + restoreError;
        return false;
    }
    if (error) error->clear();
    return true;
}

bool CommandSetService::clearCurrentManualBinWorkset(QString *errorCode,
                                                      QString *errorMessage) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 工作集服务尚未初始化。");
        return false;
    }

    BinWorksetStore candidate;
    if (!loadCurrentBinWorkset(&candidate, errorCode, errorMessage)) return false;
    candidate.clear();
    QString error;
    if (!candidate.save(&error)) {
        if (errorCode) *errorCode = QStringLiteral("BIN_WORKSET_WRITE_FAILED");
        if (errorMessage) *errorMessage = error;
        return false;
    }

    // Saving the empty selection is the only fallible step. Once it succeeds,
    // remove the matching runtime entries directly so clear also works when
    // BIN_ROOT is unbound or its settings need repair.
    QList<CommandDefinition> commands;
    for (const auto &command : catalog_->commands())
        if (!isManualBinCommand(command)) commands.append(command);
    QList<ResourceMetadata> resources;
    for (const auto &resource : catalog_->resources())
        if (!isManualBinResource(resource)) resources.append(resource);
    catalog_->replace(commands);
    catalog_->replaceResources(resources);
    binWorksetStore_ = candidate;
    return true;
}

QString CommandSetService::targetTypeForPath(const QString &relativePath) const {
    return binSettingsStore_.targetType(relativePath);
}

bool CommandSetService::updateMetadata(const QString &resourceId, const QJsonObject &patch,
                                       QJsonObject *updated, QString *errorCode,
                                       QString *errorMessage) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!catalog_) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 文件服务尚未初始化");
        return false;
    }
    const QString id = resourceId.trimmed();
    const auto *source = catalog_->findBinaryByResourceId(id);
    if (!source) {
        if (errorCode) *errorCode = QStringLiteral("BINARY_RESOURCE_NOT_FOUND");
        if (errorMessage) *errorMessage = QStringLiteral("未找到 BIN 资源：%1").arg(id);
        return false;
    }
    if (isManualBinCommand(*source)) {
        const QString target = patch.value(QStringLiteral("target_type"))
            .toString(source->targetType).trimmed().toLower();
        if (target != QStringLiteral("standard") && target != QStringLiteral("dynamics")) {
            if (errorCode) *errorCode = QStringLiteral("BINARY_METADATA_INVALID");
            if (errorMessage) *errorMessage = QStringLiteral("BIN 发送目标必须是星上或动力学。");
            return false;
        }
        const QString currentSemantics = source->metadata.value(
            QStringLiteral("binary_payload_semantics")).toString(
                binSettingsStore_.binaryPayloadSemantics(source->resourcePath))
            .trimmed().toLower();
        const QString semantics = patch.contains(QStringLiteral("binary_payload_semantics"))
            ? patch.value(QStringLiteral("binary_payload_semantics")).toString().trimmed().toLower()
            : currentSemantics;
        if (semantics != QStringLiteral("unknown")
            && semantics != QStringLiteral("command_payload")
            && semantics != QStringLiteral("full_datagram")) {
            if (errorCode) *errorCode = QStringLiteral("BINARY_METADATA_INVALID");
            if (errorMessage) *errorMessage = QStringLiteral("BIN 内容语义必须是指令内容、完整通信报文或未确认。");
            return false;
        }
        BinSettingsStore settingsBackup = binSettingsStore_;
        QString settingsError;
        if (!binSettingsStore_.setTargetType(source->resourcePath, target, &settingsError)
            || !binSettingsStore_.setBinaryPayloadSemantics(source->resourcePath,
                                                             semantics, &settingsError)
            || !binSettingsStore_.save(&settingsError)) {
            binSettingsStore_ = settingsBackup;
            if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_WRITE_FAILED");
            if (errorMessage) *errorMessage = settingsError;
            return false;
        }
        CommandDefinition next = *source;
        next.targetType = target;
        next.metadata.insert(QStringLiteral("binary_payload_semantics"), semantics);
        catalog_->upsert(next);
        if (updated) {
            *updated = QJsonObject{{QStringLiteral("resource_id"), next.commandId},
                                   {QStringLiteral("name"), next.name},
                                   {QStringLiteral("description"), next.description},
                                   {QStringLiteral("category"), next.category},
                                   {QStringLiteral("target_type"), next.targetType},
                                   {QStringLiteral("binary_payload_semantics"), semantics},
                                   {QStringLiteral("resource_path"), next.resourcePath}};
        }
        return true;
    }
    const QString target = patch.value(QStringLiteral("target_type"))
        .toString(source->targetType).trimmed().toLower();
    if (target != QStringLiteral("standard") && target != QStringLiteral("dynamics")
        && target != QStringLiteral("unknown")) {
        if (errorCode) *errorCode = QStringLiteral("BINARY_METADATA_INVALID");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 发送目标必须是星上标准、动力学或未指定。");
        return false;
    }
    const QString semantics = patch.value(QStringLiteral("binary_payload_semantics"))
        .toString(source->metadata.value(QStringLiteral("binary_payload_semantics"))
                     .toString(QStringLiteral("unknown"))).trimmed().toLower();
    if (semantics != QStringLiteral("command_payload")
        && semantics != QStringLiteral("full_datagram")
        && semantics != QStringLiteral("unknown")) {
        if (errorCode) *errorCode = QStringLiteral("BINARY_METADATA_INVALID");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 发送语义无效。");
        return false;
    }

    const CommandDefinition original = *source;
    CommandDefinition next = original;
    if (patch.contains(QStringLiteral("name"))) {
        const QString name = patch.value(QStringLiteral("name")).toString().trimmed();
        if (!name.isEmpty()) next.name = name;
    }
    if (patch.contains(QStringLiteral("description")))
        next.description = patch.value(QStringLiteral("description")).toString();
    if (patch.contains(QStringLiteral("category")))
        next.category = cleanCategory(patch.value(QStringLiteral("category")).toString());
    next.targetType = target;
    next.metadata.insert(QStringLiteral("binary_payload_semantics"), semantics);
    next.metadata = BinaryResourceContext::withPathBase(
        next.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
    preserveBinaryUsageMetadata(*catalog_, id, &next.metadata);
    catalog_->upsert(next);
    QString saveError;
    if (!catalog_->saveMetadata(catalogPath_, &saveError)) {
        catalog_->upsert(original);
        if (errorCode) *errorCode = QStringLiteral("BINARY_METADATA_PERSIST_FAILED");
        if (errorMessage) *errorMessage = saveError;
        return false;
    }
    if (updated) {
        (*updated) = QJsonObject{{QStringLiteral("resource_id"), next.commandId},
                                 {QStringLiteral("name"), next.name},
                                 {QStringLiteral("description"), next.description},
                                 {QStringLiteral("category"), next.category},
                                 {QStringLiteral("target_type"), next.targetType},
                                 {QStringLiteral("binary_payload_semantics"), semantics},
                                 {QStringLiteral("resource_path"), next.resourcePath},
                                 {QStringLiteral("resource_sha256"), next.resourceSha256},
                                 {QStringLiteral("resource_size"), next.resourceSize},
                                 {QStringLiteral("metadata"), next.metadata}};
    }
    return true;
}

bool CommandSetService::commitImport(CommandSetImportResult *prepared, bool overwrite,
                                     QJsonObject *result, QString *errorCode,
                                     QString *errorMessage) {
    if (errorCode) errorCode->clear();
    if (errorMessage) errorMessage->clear();
    if (!prepared || !catalog_) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_SERVICE_UNAVAILABLE");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 文件导入服务尚未初始化");
        return false;
    }
    if (!prepared->errors.isEmpty()) {
        if (errorCode) {
            const QString sourceCode = prepared->errors.first().section(QChar(0xff1a), 0, 0);
            *errorCode = QStringList{"SOURCE_FILE_NOT_FOUND", "SOURCE_FILE_READ_FAILED", "SOURCE_FILE_EMPTY", "BIN_ROOT_NOT_BOUND"}.contains(sourceCode)
                ? sourceCode : QStringLiteral("COMMANDSET_IMPORT_FAILED");
        }
        if (errorMessage) *errorMessage = prepared->errors.join('\n');
        return false;
    }
    if (prepared->entries.isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_IMPORT_EMPTY");
        if (errorMessage) *errorMessage = prepared->errors.join('\n');
        return false;
    }
    if (!binSettingsStore_.loadError().isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_INVALID");
        if (errorMessage) *errorMessage = binSettingsStore_.loadError();
        return false;
    }

    const auto originalCommands = catalog_->commands();
    const auto originalResources = catalog_->resources();
    QList<CommandSetImportEntry> accepted;
    QSet<QString> reserved;
    QSet<QString> reservedPaths;
    for (const auto &command : catalog_->commands()) {
        if (command.binaryPassthrough && !command.resourcePath.trimmed().isEmpty())
            reservedPaths.insert(QDir::fromNativeSeparators(command.resourcePath).toCaseFolded());
    }
    for (const auto &entry : prepared->entries) {
        CommandSetImportEntry candidate = entry;
        const auto *existing = catalog_->find(candidate.command.commandId);
        // Review is a snapshot. Recheck the managed file when committing.
        const QString diskPath = catalog_->binaryContext().resolveWritePath(candidate.command.resourcePath);
        candidate.existingOnDisk = QFileInfo(diskPath).isFile();
        candidate.restoredMissingFile = (existing || !binSettingsStore_.resourceId(candidate.command.resourcePath).isEmpty()) && !candidate.existingOnDisk;
        if (!candidate.existingOnDisk && candidate.decision == CommandSetImportDecision::Skip)
            candidate.decision = CommandSetImportDecision::Unspecified;
        QFile diskFile(diskPath);
        candidate.contentIdentical = candidate.existingOnDisk
            && diskFile.open(QIODevice::ReadOnly)
            && diskFile.readAll() == candidate.command.binaryData;
        if (entry.contentIdentical && candidate.existingOnDisk && !candidate.contentIdentical
            && candidate.decision == CommandSetImportDecision::Skip) {
            if (errorCode) *errorCode = QStringLiteral("DESTINATION_CHANGED");
            if (errorMessage) *errorMessage = QStringLiteral("受管 BIN 在确认期间已改变，请重新查看导入计划：%1").arg(diskPath);
            return false;
        }
        const QString configuredTarget = binSettingsStore_.targetType(candidate.command.resourcePath);
        if (!configuredTarget.isEmpty()) {
            candidate.command.targetType = configuredTarget;
            candidate.targetTypeConfigured = true;
        }
        if (existing && samePayload(*existing, candidate.command.binaryData, catalog_->binaryContext())) {
            ++prepared->skipped;
            if (isManualBinCommand(*existing)) {
                candidate.command.commandId = existing->commandId;
                candidate.command.resourcePath = existing->resourcePath;
                const QString storedTarget = binSettingsStore_.targetType(existing->resourcePath);
                candidate.command.targetType = storedTarget.isEmpty()
                    ? defaultBinTargetType(QFileInfo(existing->resourcePath).fileName())
                    : storedTarget;
                candidate.targetTypeConfigured = !storedTarget.isEmpty();
                candidate.payloadAlreadyPresent = true;
                accepted.append(candidate);
                reserved.insert(candidate.command.commandId.toCaseFolded());
                reservedPaths.insert(QDir::fromNativeSeparators(
                    candidate.command.resourcePath).toCaseFolded());
            } else {
                QJsonObject item = entryJson(entry);
                item[QStringLiteral("skipped")] = true;
                prepared->resources.append(item);
            }
            continue;
        }
        const bool skip = candidate.decision == CommandSetImportDecision::Skip && candidate.existingOnDisk;
        if (skip) {
            ++prepared->skipped;
            const CommandDefinition *loadedManual = nullptr;
            if (existing && isManualBinCommand(*existing)) loadedManual = existing;
            if (!loadedManual) {
                for (const auto &stored : catalog_->commands()) {
                    if (!isManualBinCommand(stored)
                        || QDir::fromNativeSeparators(stored.resourcePath).compare(
                            QDir::fromNativeSeparators(candidate.command.resourcePath),
                            Qt::CaseInsensitive) != 0) continue;
                    loadedManual = catalog_->find(stored.commandId);
                    break;
                }
            }
            if (loadedManual) {
                candidate.command = *loadedManual;
                candidate.payloadAlreadyPresent = true;
                candidate.doNotWriteSettings = true;
                accepted.append(candidate);
                reserved.insert(candidate.command.commandId.toCaseFolded());
                reservedPaths.insert(QDir::fromNativeSeparators(
                    candidate.command.resourcePath).toCaseFolded());
            } else {
                QJsonObject item = entryJson(candidate);
                item[QStringLiteral("skipped")] = true;
                prepared->resources.append(item);
            }
            continue;
        }
        const bool replace = candidate.decision == CommandSetImportDecision::Replace
            || (candidate.decision == CommandSetImportDecision::Unspecified && overwrite);
        const bool copy = candidate.decision == CommandSetImportDecision::Copy
            || (candidate.decision == CommandSetImportDecision::Unspecified
                && candidate.existingOnDisk && !overwrite);
        bool pathCopy = false;
        const bool idAlreadyReserved = reserved.contains(candidate.command.commandId.toCaseFolded());
        if (existing && replace && !existing->binaryPassthrough) {
            if (errorCode) *errorCode = QStringLiteral("COMMANDSET_ID_CONFLICT");
            if (errorMessage) *errorMessage = QStringLiteral(
                "BIN ID 与遥控协议 ID 冲突，不能替换另一种资源：%1")
                    .arg(existing->commandId);
            return false;
        }

        const QString preferredPath = QDir::fromNativeSeparators(candidate.command.resourcePath);
        const CommandDefinition *pathExisting = nullptr;
        for (const auto &stored : catalog_->commands()) {
            if (!stored.binaryPassthrough || stored.resourcePath.trimmed().isEmpty()) continue;
            if (QDir::fromNativeSeparators(stored.resourcePath).compare(
                    preferredPath, Qt::CaseInsensitive) == 0) {
                pathExisting = catalog_->find(stored.commandId);
                break;
            }
        }
        if (pathExisting && candidate.existingOnDisk && (!existing || pathExisting->commandId != existing->commandId)) {
            if (candidate.decision == CommandSetImportDecision::Skip) {
                ++prepared->skipped;
                QJsonObject item = entryJson(candidate);
                item[QStringLiteral("skipped")] = true;
                item[QStringLiteral("path_conflict")] = true;
                prepared->resources.append(item);
                continue;
            }
            if (samePayload(*pathExisting, candidate.command.binaryData, catalog_->binaryContext())) {
                ++prepared->skipped;
                if (isManualBinCommand(*pathExisting)) {
                    candidate.command.commandId = pathExisting->commandId;
                    candidate.command.resourcePath = pathExisting->resourcePath;
                    const QString storedTarget = binSettingsStore_.targetType(pathExisting->resourcePath);
                    candidate.command.targetType = storedTarget.isEmpty()
                        ? defaultBinTargetType(QFileInfo(pathExisting->resourcePath).fileName())
                        : storedTarget;
                    candidate.targetTypeConfigured = !storedTarget.isEmpty();
                    candidate.payloadAlreadyPresent = true;
                    accepted.append(candidate);
                    reserved.insert(candidate.command.commandId.toCaseFolded());
                    reservedPaths.insert(QDir::fromNativeSeparators(
                        candidate.command.resourcePath).toCaseFolded());
                } else {
                    QJsonObject item = entryJson(candidate);
                    item[QStringLiteral("skipped")] = true;
                    item[QStringLiteral("path_conflict")] = true;
                    prepared->resources.append(item);
                }
                continue;
            }
            const bool replacePath = candidate.decision == CommandSetImportDecision::Replace
                || (candidate.decision == CommandSetImportDecision::Unspecified && overwrite);
            if (replacePath) {
                candidate.command.commandId = pathExisting->commandId;
                candidate.command.resourcePath = pathExisting->resourcePath;
            } else {
                candidate.command.resourcePath = readableCopyPath(preferredPath, reservedPaths);
                candidate.command.commandId = managedBinId(candidate.command.resourcePath, *catalog_);
                candidate.command.name = QFileInfo(candidate.command.resourcePath).completeBaseName();
                pathCopy = true;
            }
        }
        if (!pathExisting && !existing && candidate.existingOnDisk
            && candidate.contentIdentical) {
            candidate.command.commandId = managedBinId(preferredPath, *catalog_);
            candidate.command.resourcePath = preferredPath;
            candidate.payloadAlreadyPresent = true;
            reserved.insert(candidate.command.commandId.toCaseFolded());
            reservedPaths.insert(QDir::fromNativeSeparators(preferredPath).toCaseFolded());
            accepted.append(candidate);
            ++prepared->skipped;
            continue;
        }
        if (!pathExisting && candidate.existingOnDisk) {
            if (replace) {
                candidate.command.commandId = managedBinId(preferredPath, *catalog_);
                candidate.command.resourcePath = preferredPath;
            } else {
                candidate.command.resourcePath = readableCopyPath(preferredPath, reservedPaths);
                candidate.command.commandId = managedBinId(candidate.command.resourcePath, *catalog_);
                candidate.command.name = QFileInfo(candidate.command.resourcePath).completeBaseName();
                pathCopy = true;
            }
        }
        if (existing && copy && !replace && !pathCopy) {
            candidate.command.resourcePath = readableCopyPath(preferredPath, reservedPaths);
            candidate.command.commandId = managedBinId(candidate.command.resourcePath, *catalog_);
            candidate.command.name = QFileInfo(candidate.command.resourcePath).completeBaseName();
            pathCopy = true;
        }
        if (existing && replace && existing->binaryPassthrough && !idAlreadyReserved) {
            candidate.command.commandId = existing->commandId;
            // Reuse the existing canonical payload path when replacing a BIN
            // resource, otherwise an overwrite would leave an orphan file.
            candidate.command.resourcePath = existing->resourcePath;
        } else if (!pathCopy && (existing || idAlreadyReserved || copy)) {
            if (copy) {
                candidate.command.resourcePath = readableCopyPath(preferredPath, reservedPaths);
                candidate.command.commandId = managedBinId(candidate.command.resourcePath, *catalog_);
                candidate.command.name = QFileInfo(candidate.command.resourcePath).completeBaseName();
            } else {
                if (idAlreadyReserved && !existing
                    && reservedPaths.contains(preferredPath.toCaseFolded())) {
                    candidate.command.resourcePath = readableCopyPath(preferredPath, reservedPaths);
                    candidate.command.name = QFileInfo(candidate.command.resourcePath).completeBaseName();
                }
                candidate.command.commandId = managedBinId(candidate.command.resourcePath, *catalog_);
            }
        }
        reserved.insert(candidate.command.commandId.toCaseFolded());
        reservedPaths.insert(QDir::fromNativeSeparators(candidate.command.resourcePath).toCaseFolded());
        accepted.append(candidate);
    }
    if (accepted.isEmpty()) {
        prepared->ok = true;
        if (result) {
            (*result)[QStringLiteral("imported")] = 0;
            (*result)[QStringLiteral("loaded")] = 0;
            (*result)[QStringLiteral("skipped")] = prepared->skipped;
            (*result)[QStringLiteral("failed")] = prepared->failed;
            (*result)[QStringLiteral("resources")] = prepared->resources;
            (*result)[QStringLiteral("category")] = prepared->category;
        }
        return true;
    }

    QList<FileBackup> backups;
    QSet<QString> seenPaths;
    const BinaryResourceContext &context = catalog_->binaryContext();
    if (!context.isConfigured()) {
        if (errorCode) *errorCode = QStringLiteral("BIN_ROOT_NOT_BOUND");
        if (errorMessage) *errorMessage = QStringLiteral("BIN 根目录尚未绑定。");
        return false;
    }
    for (auto &entry : accepted) {
        QString destination;
        if (entry.command.resourcePath.trimmed().isEmpty()) {
            entry.command.resourcePath = QStringLiteral("%1.bin").arg(entry.command.commandId);
            destination = context.resolveWritePath(entry.command.resourcePath, errorMessage);
        } else {
            destination = context.resolveReadPath(
                entry.command.resourcePath, entry.command.metadata, errorMessage);
            entry.command.resourcePath = context.relativeToBinRoot(destination, errorMessage);
        }
        if (destination.isEmpty() || entry.command.resourcePath.isEmpty()) {
            if (errorCode) *errorCode = QStringLiteral("DESTINATION_INVALID");
            return false;
        }
        entry.command.metadata = BinaryResourceContext::withPathBase(
            entry.command.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
        if (seenPaths.contains(destination)) continue;
        seenPaths.insert(destination);
        FileBackup backup;
        backup.path = destination;
        backup.existed = QFileInfo::exists(destination);
        if (backup.existed) {
            QFile file(destination);
            if (!file.open(QIODevice::ReadOnly)) {
                if (errorCode) *errorCode = QStringLiteral("COMMANDSET_RESOURCE_READ_FAILED");
                if (errorMessage) *errorMessage = file.errorString();
                return false;
            }
            backup.bytes = file.readAll();
        }
        backups.append(backup);
    }

    FileBackup categoryBackup;
    categoryBackup.path = categoryIndexPath();
    categoryBackup.existed = QFileInfo::exists(categoryBackup.path);
    if (categoryBackup.existed) {
        QFile file(categoryBackup.path);
        if (!file.open(QIODevice::ReadOnly)) {
            if (errorCode) *errorCode = QStringLiteral("COMMANDSET_CATEGORY_READ_FAILED");
            if (errorMessage) *errorMessage = file.errorString();
            return false;
        }
        categoryBackup.bytes = file.readAll();
    }

    const auto restoreFiles = [&] {
        for (const auto &backup : backups) {
            if (backup.existed) {
                QSaveFile file(backup.path);
                if (file.open(QIODevice::WriteOnly)
                    && file.write(backup.bytes) == backup.bytes.size()) file.commit();
            } else {
                QFile::remove(backup.path);
            }
        }
    };
    const auto restoreCategoryIndex = [&] {
        if (!categoryBackup.existed) {
            QFile::remove(categoryBackup.path);
            return;
        }
        QSaveFile file(categoryBackup.path);
        if (file.open(QIODevice::WriteOnly)
            && file.write(categoryBackup.bytes) == categoryBackup.bytes.size()) file.commit();
    };

    for (const auto &entry : accepted) {
        if (entry.payloadAlreadyPresent) continue;
        const QString destination = context.resolveWritePath(
            entry.command.resourcePath, errorMessage);
        if (destination.isEmpty() || !QDir().mkpath(QFileInfo(destination).absolutePath())) {
            restoreFiles();
            if (errorCode) *errorCode = QStringLiteral("COMMANDSET_RESOURCE_WRITE_FAILED");
            if (errorMessage && errorMessage->isEmpty())
                *errorMessage = QStringLiteral("无法创建 BIN 目标目录。");
            return false;
        }
        QSaveFile file(destination);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)
            || file.write(entry.command.binaryData) != entry.command.binaryData.size()
            || !file.commit()) {
            restoreFiles();
            if (errorCode) *errorCode = QStringLiteral("COMMANDSET_RESOURCE_WRITE_FAILED");
            if (errorMessage) *errorMessage = file.errorString();
            return false;
        }
    }

    BinSettingsStore settingsBackup = binSettingsStore_;
    bool settingsChanged = false;
    for (auto &entry : accepted) {
        entry.command.createdBy = QStringLiteral("imported-bin");
        entry.command.metadata = BinaryResourceContext::withPathBase(
            entry.command.metadata, QLatin1String(BinaryResourceContext::BinRootBase));
        if (entry.doNotWriteSettings) continue;
        const QString savedTarget = binSettingsStore_.targetType(entry.command.resourcePath);
        if (!savedTarget.isEmpty()) entry.command.targetType = savedTarget;
        entry.command.metadata.insert(QStringLiteral("binary_payload_semantics"),
            binSettingsStore_.binaryPayloadSemantics(entry.command.resourcePath));
        if (savedTarget.isEmpty() || savedTarget != entry.command.targetType) {
            QString settingsError;
            if (!binSettingsStore_.setTargetType(entry.command.resourcePath,
                                                  entry.command.targetType,
                                                  &settingsError)) {
                binSettingsStore_ = settingsBackup;
                restoreFiles();
                if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_INVALID");
                if (errorMessage) *errorMessage = settingsError;
                return false;
            }
            settingsChanged = true;
        }
        if (binSettingsStore_.resourceId(entry.command.resourcePath) != entry.command.commandId) {
            binSettingsStore_.setResourceId(entry.command.resourcePath, entry.command.commandId);
            settingsChanged = true;
        }
    }
    if (settingsChanged) {
        QString settingsError;
        if (!binSettingsStore_.save(&settingsError)) {
            binSettingsStore_ = settingsBackup;
            restoreFiles();
            if (errorCode) *errorCode = QStringLiteral("BIN_SETTINGS_WRITE_FAILED");
            if (errorMessage) *errorMessage = settingsError;
            return false;
        }
    }
    QString categoryError;
    QList<CommandDefinition> acceptedCommands;
    for (const auto &entry : accepted) acceptedCommands.append(entry.command);
    if (!saveCategoryIndex(&categoryError, acceptedCommands)) {
        restoreFiles();
        restoreCategoryIndex();
        if (settingsChanged) {
            QString rollbackError;
            if (!binSettingsStore_.restore(settingsBackup, &rollbackError))
                categoryError += QStringLiteral("；回滚 BIN 目标设置失败：") + rollbackError;
        }
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_PERSIST_FAILED");
        if (errorMessage) *errorMessage = QStringLiteral("保存 BIN 文件夹索引失败：%1")
            .arg(categoryError);
        return false;
    }

    // Import writes the managed copy. Only already-active files remain in the runtime catalog.
    QList<CommandDefinition> runtimeCommands = originalCommands;
    for (const auto &entry : accepted) {
        for (auto &command : runtimeCommands) {
            if (isManualBinCommand(command) && command.resourcePath == entry.command.resourcePath)
                command = entry.command;
        }
    }
    catalog_->replace(runtimeCommands);
    catalog_->replaceResources(originalResources);

    // Reconcile only persisted selections before acknowledging the import.
    // Both GUI and API observe the same active files, including a new copy in an open folder.
    int activeCount = 0;
    if (!stateDirectory_.isEmpty() && !reloadManagedBinWorkset(errorCode, errorMessage, &activeCount)) {
        restoreFiles(); restoreCategoryIndex();
        QString rollbackError; binSettingsStore_.restore(settingsBackup, &rollbackError);
        catalog_->replace(originalCommands); catalog_->replaceResources(originalResources);
        return false;
    }
    prepared->imported = int(std::count_if(accepted.cbegin(), accepted.cend(),
        [](const CommandSetImportEntry &entry) { return !entry.payloadAlreadyPresent; }));
    prepared->loaded = 0;
    prepared->ok = true;
    for (const auto &entry : accepted) {
        QJsonObject item = entryJson(entry);
        if (entry.restoredMissingFile) item.insert(QStringLiteral("status"), QStringLiteral("已恢复缺失 BIN 文件"));
        if (entry.decision == CommandSetImportDecision::Skip)
            item.insert(QStringLiteral("skipped"), true);
        prepared->resources.append(item);
    }
    if (result) {
        (*result)[QStringLiteral("imported")] = prepared->imported;
        (*result)[QStringLiteral("loaded")] = prepared->loaded;
        (*result)[QStringLiteral("skipped")] = prepared->skipped;
        (*result)[QStringLiteral("failed")] = prepared->failed;
        (*result)[QStringLiteral("resources")] = prepared->resources;
        (*result)[QStringLiteral("category")] = prepared->category;
    }
    return true;
}

bool CommandSetService::importCommandSet(const QString &path, const QString &category,
                                         bool overwrite, QJsonObject *result,
                                         QString *errorCode, QString *errorMessage) {
    auto prepared = prepareImport(path, category);
    if (!prepared.errors.isEmpty() && prepared.entries.isEmpty()) {
        if (errorCode) *errorCode = QStringLiteral("COMMANDSET_IMPORT_FAILED");
        if (errorMessage) *errorMessage = prepared.errors.join('\n');
        return false;
    }
    if (!commitImport(&prepared, overwrite, result, errorCode, errorMessage)) return false;
    if (result) (*result)[QStringLiteral("errors")] = QJsonArray::fromStringList(prepared.errors);
    return true;
}

} // namespace vtc
