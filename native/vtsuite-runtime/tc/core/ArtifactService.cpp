#include "core/ArtifactService.h"

#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>

#include <algorithm>

namespace vtc {
namespace {

QString sha256(const QByteArray &bytes) {
    return QString::fromLatin1(
        QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

bool isFullSha256(const QString &value) {
    static const QRegularExpression expression(QStringLiteral("^[0-9a-fA-F]{64}$"));
    return expression.match(value.trimmed()).hasMatch();
}

// Windows rejects a small set of punctuation, control characters and device
// names in file names. Artifact names come from users/agents, so the path
// builder must stay deterministic and portable without changing resource
// identity (which is the content SHA256).
QString safeFileComponent(QString value, const QString &fallback,
                          int maxLength = 120, bool stripBinExtension = true) {
    value = value.trimmed();
    if (stripBinExtension && value.endsWith(QStringLiteral(".bin"), Qt::CaseInsensitive))
        value.chop(4);
    value.replace(QRegularExpression(QStringLiteral(R"([<>:"/\\|?*\x00-\x1F])")),
                  QStringLiteral("_"));
    value = value.trimmed();
    while (value.endsWith(QLatin1Char('.')) || value.endsWith(QLatin1Char(' '))) value.chop(1);
    if (value.isEmpty() || value == QStringLiteral(".") || value == QStringLiteral(".."))
        value = fallback;
    static const QSet<QString> deviceNames{
        QStringLiteral("CON"), QStringLiteral("PRN"), QStringLiteral("AUX"), QStringLiteral("NUL"),
        QStringLiteral("COM1"), QStringLiteral("COM2"), QStringLiteral("COM3"), QStringLiteral("COM4"),
        QStringLiteral("COM5"), QStringLiteral("COM6"), QStringLiteral("COM7"), QStringLiteral("COM8"),
        QStringLiteral("COM9"), QStringLiteral("LPT1"), QStringLiteral("LPT2"), QStringLiteral("LPT3"),
        QStringLiteral("LPT4"), QStringLiteral("LPT5"), QStringLiteral("LPT6"), QStringLiteral("LPT7"),
        QStringLiteral("LPT8"), QStringLiteral("LPT9")};
    // Keep generated paths well below MAX_PATH even when an imported display
    // name is unusually long. The complete SHA remains in metadata.
    value = value.left(qMax(1, maxLength));
    while (value.endsWith(QLatin1Char('.')) || value.endsWith(QLatin1Char(' '))) value.chop(1);
    const QString finalUpper = value.toUpper();
    if (deviceNames.contains(finalUpper)
        || deviceNames.contains(finalUpper.section(QLatin1Char('.'), 0, 0))) {
        value.prepend(QLatin1Char('_'));
        if (value.size() > qMax(1, maxLength)) value.truncate(qMax(1, maxLength));
    }
    return value;
}

QString normalizedPathKey(const QString &path) {
    return QDir::fromNativeSeparators(
        QDir::cleanPath(QFileInfo(path).absoluteFilePath())).toCaseFolded();
}

QString mappingKey(const QJsonObject &mapping) {
    const QString physical = mapping.value(QStringLiteral("physical_step_id")).toString().trimmed();
    const QString branch = mapping.value(QStringLiteral("branch_id")).toString().trimmed();
    const QString specificationId = mapping.value(QStringLiteral("specification_id")).toString().trimmed();
    const QString revision = mapping.value(QStringLiteral("publication_revision")).toVariant().toString().trimmed();
    const QString releasePrefix = specificationId.isEmpty()
        ? QString() : QStringLiteral("release:%1:%2|").arg(specificationId, revision);
    if (!physical.isEmpty()) return releasePrefix + QStringLiteral("physical:") + physical
        + (branch.isEmpty() ? QString() : QStringLiteral("|branch:") + branch);
    const QString logical = mapping.value(QStringLiteral("logical_step_id")).toString(
        mapping.value(QStringLiteral("step_id")).toString()).trimmed();
    return logical.isEmpty() ? QString() : releasePrefix + QStringLiteral("logical:") + logical
        + (branch.isEmpty() ? QString() : QStringLiteral("|branch:") + branch);
}

const QStringList kArtifactGroupMetadataKeys{
    QStringLiteral("specification_id"), QStringLiteral("specification_name"),
    QStringLiteral("publication_revision"), QStringLiteral("step_name"),
    QStringLiteral("step_sequence"), QStringLiteral("archive_time_token")};

const QStringList kArtifactUsageMetadataKeys{
    QStringLiteral("specification_id"), QStringLiteral("specification_name"),
    QStringLiteral("publication_revision"), QStringLiteral("step_name"),
    QStringLiteral("step_sequence"), QStringLiteral("archive_time_token"),
    QStringLiteral("branch_id"),
    QStringLiteral("logical_step_id"), QStringLiteral("step_id"),
    QStringLiteral("physical_step_id"), QStringLiteral("logicalStepId"),
    QStringLiteral("physicalStepId")};

QJsonObject artifactIdentityMetadata(QJsonObject metadata) {
    for (const auto &key : kArtifactUsageMetadataKeys) metadata.remove(key);
    return metadata;
}

void copyArtifactGroupMetadata(const QJsonObject &metadata, QJsonObject *output) {
    if (!output) return;
    for (const auto &key : kArtifactGroupMetadataKeys)
        if (metadata.contains(key) && !metadata.value(key).isNull())
            output->insert(key, metadata.value(key));
}

QJsonObject mergedArtifactMetadata(const QJsonObject &existing, const QJsonObject &incoming) {
    QJsonObject result = artifactIdentityMetadata(existing);
    const QJsonObject identityIncoming = artifactIdentityMetadata(incoming);
    for (auto it = identityIncoming.begin(); it != identityIncoming.end(); ++it) {
        if (it.key() == QStringLiteral("decode_provenance")) continue;
        if (!it.value().isNull()) result.insert(it.key(), it.value());
    }
    QJsonArray provenances = result.value(QStringLiteral("decode_provenance")).toArray();
    QSet<QByteArray> seen;
    for (const QJsonValue &value : provenances)
        seen.insert(QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact));
    for (const QJsonValue &value : identityIncoming.value(QStringLiteral("decode_provenance")).toArray()) {
        const QByteArray identity = QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact);
        if (seen.contains(identity)) continue;
        seen.insert(identity);
        provenances.append(value);
    }
    if (!provenances.isEmpty()) result.insert(QStringLiteral("decode_provenance"), provenances);
    return result;
}

QJsonObject stepMapping(const ArtifactService::BinaryInput &input,
                        const CommandDefinition &resource,
                        const QString &artifactId,
                        const QString &absolutePath) {
    const QJsonObject metadata = input.metadata;
    const auto firstString = [&metadata](const QStringList &keys) {
        for (const auto &key : keys) {
            const QString value = metadata.value(key).toString().trimmed();
            if (!value.isEmpty()) return value;
        }
        return QString();
    };
    const QString logicalStepId = firstString({QStringLiteral("logical_step_id"),
                                                QStringLiteral("step_id"),
                                                QStringLiteral("logicalStepId")});
    const QString physicalStepId = firstString({QStringLiteral("physical_step_id"),
                                                 QStringLiteral("physicalStepId")});
    const QString branchId = firstString({QStringLiteral("branch_id"),
                                          QStringLiteral("conditional_branch_id")});
    if (logicalStepId.isEmpty() && physicalStepId.isEmpty()) return {};

    const QString logicalCommandId = resource.sourceProtocolId.trimmed().isEmpty()
        ? input.sourceCommandId : resource.sourceProtocolId;
    QJsonObject mapping{{QStringLiteral("artifact_id"), artifactId},
                        {QStringLiteral("resource_id"), artifactId},
                        {QStringLiteral("source_command_id"), logicalCommandId},
                        {QStringLiteral("logical_command_id"), logicalCommandId},
                        {QStringLiteral("sha256"), resource.resourceSha256},
                        {QStringLiteral("size"), resource.resourceSize},
                        {QStringLiteral("path"), absolutePath}};
    if (!logicalStepId.isEmpty()) {
        mapping.insert(QStringLiteral("logical_step_id"), logicalStepId);
        // `step_id` is retained as a publication-friendly alias. It keeps
        // manifests readable by older VTP builds while logical_step_id is the
        // canonical name for new consumers.
        mapping.insert(QStringLiteral("step_id"), logicalStepId);
    }
    if (!physicalStepId.isEmpty()) mapping.insert(QStringLiteral("physical_step_id"), physicalStepId);
    if (!branchId.isEmpty()) mapping.insert(QStringLiteral("branch_id"), branchId);
    copyArtifactGroupMetadata(metadata, &mapping);
    return mapping;
}

} // namespace

QString ArtifactService::safeBinaryStem(const QString &name, int maximumLength) {
    auto stem = safeFileComponent(name, QStringLiteral("指令"), maximumLength);
    if (!stem.isEmpty() && stem.back().isHighSurrogate()) stem.chop(1);
    return stem.isEmpty() ? QStringLiteral("指令") : stem;
}

ArtifactService::ArtifactService(CommandCatalog *catalog, QString catalogPath,
                                 QString binRoot)
    : catalog_(catalog) {
    configure(catalog, std::move(catalogPath), std::move(binRoot));
}

void ArtifactService::configure(CommandCatalog *catalog, QString catalogPath,
                                QString binRoot) {
    catalog_ = catalog;
    catalogPath_ = catalogPath.trimmed().isEmpty()
        ? QString{} : QDir::cleanPath(std::move(catalogPath));
    if (catalog_ && (!binRoot.trimmed().isEmpty()
        || !catalog_->binaryContext().isConfigured()))
        catalog_->configureBinaryResources(catalogPath_, std::move(binRoot));
}

QString ArtifactService::resolvedPath(const CommandDefinition &command,
                                      QString *error) const {
    if (!catalog_) {
        if (error) *error = QStringLiteral("ArtifactService 尚未配置 Catalog");
        return {};
    }
    return catalog_->binaryContext().resolveReadPath(
        command.resourcePath, command.metadata, error, command.resourceSha256);
}

bool ArtifactService::createBinary(const QByteArray &bytes, const QString &sourceType,
                                   const QString &sourceCommandId, const QString &name,
                                   const QString &category, QJsonObject *result,
                                   QString *error) {
    QJsonArray results;
    BinaryInput input;
    input.bytes = bytes;
    input.sourceType = sourceType;
    input.sourceCommandId = sourceCommandId;
    input.name = name;
    input.category = category;
    if (!createBinaryBatch({input}, &results, error)) return false;
    if (result && !results.isEmpty()) *result = results.first().toObject();
    return true;
}

bool ArtifactService::createBinaryBatch(const QList<BinaryInput> &inputs, QJsonArray *results,
                                        QString *error, QJsonObject *timing) {
    QElapsedTimer totalTimer;
    totalTimer.start();
    QElapsedTimer phaseTimer;
    phaseTimer.start();
    if (results) *results = QJsonArray();
    if (timing) *timing = QJsonObject();
    if (!catalog_ || catalogPath_.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("ArtifactService 尚未配置 Catalog");
        return false;
    }
    if (inputs.isEmpty()) {
        if (error) *error = QStringLiteral("没有可保存的 BIN artifact");
        return false;
    }

    const BinaryResourceContext &context = catalog_->binaryContext();
    if (!context.isConfigured()) {
        if (error) *error = QStringLiteral("BIN 根目录尚未绑定。");
        return false;
    }
    QHash<QString, QByteArray> selectedPaths;
    for (const auto &input : inputs) {
        if (input.outputPath.trimmed().isEmpty()) continue;
        const QString key = normalizedPathKey(input.outputPath);
        if (selectedPaths.contains(key) && selectedPaths.value(key) != input.bytes) {
            if (error) *error = QStringLiteral("不同 BIN 内容不能保存到同一目标：%1").arg(input.outputPath);
            return false;
        }
        selectedPaths.insert(key, input.bytes);
    }
    const QString artifactDirectory = QFileInfo(context.artifactDirectory()).absoluteFilePath();
    struct Prepared {
        BinaryInput input;
        QString artifactId;
        QString absolutePath;
        QString relativePath;
        QString contentSha256;
        CommandDefinition resource;
        bool reused{false};
        bool fileAlreadyPresent{false};
        bool metadataChanged{false};
    };

    // Resolve a matching persisted artifact by its complete payload digest.
    // Metadata-only catalog loading remains cheap for normal startup; this
    // targeted scan reads a BIN only when its metadata is legacy/incomplete.
    const ManifestSnapshot archiveManifestSnapshot = manifest();
    const QJsonObject archiveManifest = archiveManifestSnapshot.state == ManifestState::Loaded
        ? archiveManifestSnapshot.object : QJsonObject{};
    int verifiedResourceReuseCount = 0;
    const auto findExisting = [this, &archiveManifest, &verifiedResourceReuseCount](
                                                       const QString &contentSha,
                                                       const QString &scopeDirectory,
                                                       const QString &specificationId,
                                                       const QString &targetType,
                                                       const QString &payloadSemantics,
                                                       const QJsonValue &control,
                                                       const QString &verifiedResourceId,
                                                       const QString &outputPath) -> CommandDefinition {
        for (const auto &candidate : catalog_->generatedArtifacts()) {
            if (candidate.metadata.value("sunwise_control") != control
                || candidate.targetType.compare(targetType, Qt::CaseInsensitive) != 0
                || effectiveBinaryPayloadSemantics(candidate).compare(
                    payloadSemantics, Qt::CaseInsensitive) != 0) continue;
            const QString metadataSha = candidate.resourceSha256.trimmed().toLower();
            if (isFullSha256(metadataSha) && metadataSha != contentSha) continue;
            const QString path = resolvedPath(candidate);
            if (path.isEmpty()) continue;
            if (!outputPath.isEmpty() && normalizedPathKey(path) != normalizedPathKey(outputPath))
                continue;
            if (!scopeDirectory.isEmpty()) {
                if (normalizedPathKey(QFileInfo(path).absolutePath())
                    != normalizedPathKey(scopeDirectory)) continue;
                const QJsonArray usages = usagesFor(candidate.commandId, archiveManifest);
                const bool sameSpecification = std::any_of(usages.cbegin(), usages.cend(),
                    [&specificationId](const QJsonValue &value) {
                        return value.toObject().value(QStringLiteral("specification_id"))
                            .toString().compare(specificationId, Qt::CaseInsensitive) == 0;
                    });
                if (!sameSpecification) continue;
            }
            if (!verifiedResourceId.isEmpty()
                && candidate.commandId.compare(verifiedResourceId, Qt::CaseInsensitive) == 0) {
                ++verifiedResourceReuseCount;
                return candidate;
            }
            if (!candidate.binaryData.isEmpty()) {
                if (sha256(candidate.binaryData) == contentSha && !path.isEmpty()
                    && QFileInfo::exists(path)) {
                    QFile file(path);
                    if (file.open(QIODevice::ReadOnly) && sha256(file.readAll()) == contentSha)
                        return candidate;
                }
                continue;
            }
            if (candidate.resourcePath.trimmed().isEmpty()) continue;
            if (!QFileInfo::exists(path)) continue;
            QFile file(path);
            const QByteArray bytes = file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray{};
            if (!bytes.isEmpty() && sha256(bytes) == contentSha) return candidate;
        }
        return {};
    };
    QList<Prepared> prepared;
    QHash<QString, int> byHash;
    QHash<QString, QString> preparedArchiveOwners;
    const auto directoryOwner = [this, &archiveManifest, &preparedArchiveOwners]
                                (const QString &directory, const QString &specificationId) {
        const QString directoryKey = normalizedPathKey(directory);
        if (preparedArchiveOwners.contains(directoryKey))
            return preparedArchiveOwners.value(directoryKey).compare(
                specificationId, Qt::CaseInsensitive) == 0 ? 1 : 2;
        const QDir folder(directory);
        if (!folder.exists()) return 0;
        const QStringList entries = folder.entryList(
            QDir::AllEntries | QDir::NoDotAndDotDot, QDir::Name);
        if (entries.isEmpty()) return 0;

        QSet<QString> indexedFiles;
        bool hasMatchingSpecification = false;
        bool conflict = false;
        for (const auto &candidate : catalog_->generatedArtifacts()) {
            const QString candidatePath = resolvedPath(candidate);
            if (candidatePath.isEmpty()
                || normalizedPathKey(QFileInfo(candidatePath).absolutePath()) != directoryKey)
                continue;
            indexedFiles.insert(QFileInfo(candidatePath).fileName().toCaseFolded());
            const QJsonArray usages = usagesFor(candidate.commandId, archiveManifest);
            if (usages.isEmpty()) {
                conflict = true;
                continue;
            }
            for (const QJsonValue &usageValue : usages) {
                const QString ownerId = usageValue.toObject()
                    .value(QStringLiteral("specification_id")).toString().trimmed();
                if (ownerId.isEmpty()
                    || ownerId.compare(specificationId, Qt::CaseInsensitive) != 0)
                    conflict = true;
                else
                    hasMatchingSpecification = true;
            }
        }
        for (const QString &entry : entries) {
            if (QFileInfo(folder.filePath(entry)).isDir()
                || !indexedFiles.contains(entry.toCaseFolded())) {
                conflict = true;
                break;
            }
        }
        if (conflict || !hasMatchingSpecification) return 2;
        return 1;
    };
    QSet<QString> ids;
    for (const auto &command : catalog_->commands()) ids.insert(command.commandId.toCaseFolded());
    QList<int> inputMapping;
    QList<bool> inputReused;
    inputMapping.reserve(inputs.size());
    inputReused.reserve(inputs.size());

    for (const auto &input : inputs) {
        if (input.bytes.isEmpty()) {
            if (error) *error = QStringLiteral("不能保存空的 BIN artifact");
            return false;
        }
        const QString sourceId = input.sourceCommandId.trimmed();
        const auto *source = catalog_->find(sourceId);
        if (!source) {
            if (error) *error = QStringLiteral("artifact 源指令不存在：%1").arg(sourceId);
            return false;
        }
        QJsonObject identityMetadata = artifactIdentityMetadata(input.metadata);
        const auto control = source->metadata.value("sunwise_control");
        identityMetadata.insert("sunwise_control", control);
        const QString sourceSemantics = source->binaryPassthrough
            ? effectiveBinaryPayloadSemantics(*source)
            : QStringLiteral("command_payload");
        identityMetadata.insert(QStringLiteral("binary_payload_semantics"),
                                sourceSemantics.isEmpty()
                                    ? QStringLiteral("unknown") : sourceSemantics);
        const QString sourceTargetType = source->targetType.trimmed().toLower();
        const QString suppliedContentSha = input.verifiedContentSha256.trimmed().toLower();
        const QString contentSha = isFullSha256(suppliedContentSha)
            ? suppliedContentSha : sha256(input.bytes);
        const QString specificationId = input.metadata.value(
            QStringLiteral("specification_id")).toString().trimmed();
        const QString specificationName = input.metadata.value(
            QStringLiteral("specification_name")).toString().trimmed();
        if (input.createdBy.compare(QStringLiteral("VTPlatform"), Qt::CaseInsensitive) == 0
            && (specificationId.isEmpty() || specificationName.isEmpty()
                || !input.outputPath.trimmed().isEmpty())) {
            if (error) *error = QStringLiteral(
                "VTPlatform Artifact 必须带 specification_id、specification_name 且不能指定平铺输出路径");
            return false;
        }
        const bool customPath = !input.outputPath.trimmed().isEmpty();
        // Validate before deduplication: a matching payload must not bypass
        // the current root restriction or silently ignore a selected filename.
        if (customPath) {
            const auto relativePath = input.saveInModelCommands ? context.relativeToModelCommands(input.outputPath, error)
                                                               : context.relativeToBinRoot(input.outputPath, error);
            if (relativePath.isEmpty()) {
                if (error) *error = QStringLiteral(
                    "目标路径超出当前 bin_root，请在 BIN 根目录内保存；外部目录请使用“导出 BIN 副本”。\n%1")
                    .arg(input.outputPath);
                return false;
            }
#ifdef Q_OS_WIN
            if (QDir::toNativeSeparators(QFileInfo(input.outputPath).absoluteFilePath()).size() >= 260) {
                if (error) *error = QStringLiteral("目标 BIN 路径过长，请缩短目录或文件名：%1").arg(input.outputPath);
                return false;
            }
#endif
            const QString outputKey = normalizedPathKey(input.outputPath);
            if (outputKey == normalizedPathKey(context.registryPath())
                || outputKey == normalizedPathKey(context.manifestPath())) {
                if (error) *error = QStringLiteral("不能覆盖 BIN Registry/Manifest：%1").arg(input.outputPath);
                return false;
            }
            QFile existing(input.outputPath);
            if (existing.exists() && (!existing.open(QIODevice::ReadOnly) || existing.readAll() != input.bytes)) {
                if (error) *error = QStringLiteral("不能覆盖已有 BIN，请选择新的 BIN 文件名：%1")
                    .arg(input.outputPath);
                return false;
            }
        }
        const bool scopedArchive = !customPath && !specificationId.isEmpty()
            && !specificationName.isEmpty();
        const QString fallbackName = source->name.trimmed().isEmpty() ? sourceId : source->name;
        const QString displayName = input.name.trimmed().isEmpty() ? fallbackName : input.name;
        int scopedComponentLimit = 48;
        if (scopedArchive) {
            const int filenameComponentBudget = 220
                - QDir::toNativeSeparators(artifactDirectory).size() - 2 - 18;
            if (filenameComponentBudget < 16) {
                if (error) *error = QStringLiteral(
                    "BIN 根目录路径过长，无法为测试细则 Artifact 保留安全路径长度。\n%1")
                    .arg(artifactDirectory);
                return false;
            }
            scopedComponentLimit = qMax(8, qMin(48, filenameComponentBudget / 2));
        }
        const QString safeName = safeFileComponent(displayName, QStringLiteral("artifact"),
                                                    scopedArchive ? scopedComponentLimit : 120);
        const QString safeCommandId = safeFileComponent(source->commandId,
            QStringLiteral("command"), scopedArchive ? scopedComponentLimit : 120);
        const QString generatedFilename = QStringLiteral("%1_%2_%3.bin")
            .arg(safeName, safeCommandId, contentSha.left(12));

        QString archiveDirectory = artifactDirectory;
        if (scopedArchive) {
            const int folderBudget = 220
                - QDir::toNativeSeparators(artifactDirectory).size()
                - generatedFilename.size() - 2;
            if (folderBudget < 8) {
                if (error) *error = QStringLiteral(
                    "BIN 根目录路径过长，无法为测试细则 Artifact 保留安全路径长度。\n%1")
                    .arg(artifactDirectory);
                return false;
            }
            const QString baseName = safeFileComponent(specificationName,
                QStringLiteral("specification"), folderBudget, false);
            const QString baseDirectory = QDir(artifactDirectory).filePath(baseName);
            if (directoryOwner(baseDirectory, specificationId) != 2) {
                archiveDirectory = baseDirectory;
            } else {
                const QString safeSpecificationId = safeFileComponent(
                    specificationId, QStringLiteral("spec"), folderBudget - 3, false);
                bool allocated = false;
                for (int length = qMin(8, safeSpecificationId.size());
                     length <= safeSpecificationId.size();) {
                    const QString suffix = safeSpecificationId.left(length);
                    const int nameBudget = folderBudget - suffix.size() - 2;
                    if (nameBudget >= 1) {
                        const QString scopedName = safeFileComponent(specificationName,
                            QStringLiteral("specification"), nameBudget, false)
                            + QStringLiteral("__") + suffix;
                        const QString candidateDirectory = QDir(artifactDirectory).filePath(scopedName);
                        if (directoryOwner(candidateDirectory, specificationId) != 2) {
                            archiveDirectory = candidateDirectory;
                            allocated = true;
                            break;
                        }
                    }
                    if (length == safeSpecificationId.size()) break;
                    length = qMin(safeSpecificationId.size(), length + 4);
                }
                if (!allocated) {
                    if (error) *error = QStringLiteral(
                        "同名测试细则的 Artifact 归档目录无法按 specification_id 区分。\n%1")
                        .arg(specificationName);
                    return false;
                }
            }
            preparedArchiveOwners.insert(normalizedPathKey(archiveDirectory), specificationId);
        }

        const QString scopeKey = scopedArchive
            ? specificationId.toCaseFolded() + QLatin1Char('|')
                + normalizedPathKey(archiveDirectory)
            : customPath ? normalizedPathKey(input.outputPath) : QStringLiteral("unscoped");
        const QString hashKey = scopeKey + QLatin1Char('|') + contentSha.toCaseFolded()
            + QLatin1Char('|') + sourceTargetType + QLatin1Char('|') + sourceSemantics
            + QLatin1Char('|') + QString::fromUtf8(QJsonDocument(control.toObject()).toJson(QJsonDocument::Compact));
        if (byHash.contains(hashKey)) {
            inputMapping.append(byHash.value(hashKey));
            inputReused.append(true);
            continue;
        }

        const CommandDefinition existing = findExisting(contentSha,
            scopedArchive ? archiveDirectory : QString{}, specificationId,
            sourceTargetType, sourceSemantics, control, input.verifiedResourceId,
            customPath ? input.outputPath : QString{});
        if (!existing.commandId.trimmed().isEmpty()) {
            Prepared item;
            item.input = input;
            item.artifactId = existing.commandId;
            item.absolutePath = resolvedPath(existing);
            item.relativePath = existing.resourcePath;
            item.contentSha256 = contentSha;
            item.resource = existing;
            item.reused = true;
            item.resource.resourceSha256 = contentSha;
            item.resource.resourceSize = input.bytes.size();
            if (!input.verifiedResourceId.isEmpty()
                && existing.commandId.compare(input.verifiedResourceId,
                                               Qt::CaseInsensitive) == 0
                && !item.resource.resourcePath.trimmed().isEmpty())
                item.resource.binaryData.clear();
            item.resource.metadata = mergedArtifactMetadata(existing.metadata, identityMetadata);
            item.metadataChanged = existing.resourceSha256.compare(contentSha, Qt::CaseInsensitive) != 0
                || existing.resourceSize != input.bytes.size()
                || item.resource.metadata != existing.metadata;
            const int index = prepared.size();
            prepared.append(item);
            byHash.insert(hashKey, index);
            inputMapping.append(index);
            inputReused.append(true);
            continue;
        }

        QString artifactId = QStringLiteral("ART_%1").arg(contentSha);
        int idSuffix = 1;
        while (ids.contains(artifactId.toCaseFolded()))
            artifactId = QStringLiteral("ART_%1_%2").arg(contentSha).arg(idSuffix++);
        ids.insert(artifactId.toCaseFolded());

        QString absolutePath = customPath
            ? QFileInfo(input.outputPath).absoluteFilePath()
            : QDir(archiveDirectory).filePath(generatedFilename);
        if (!customPath) {
            int suffix = 1;
            while (QFileInfo::exists(absolutePath)) {
                QFile file(absolutePath);
                if (file.open(QIODevice::ReadOnly) && file.readAll() == input.bytes) break;
                const QFileInfo info(absolutePath);
                absolutePath = QDir(archiveDirectory).filePath(
                    QStringLiteral("%1_%2.bin").arg(info.completeBaseName()).arg(suffix++));
            }
        }

        Prepared item;
        item.input = input;
        item.artifactId = artifactId;
        item.absolutePath = absolutePath;
        item.relativePath = input.saveInModelCommands ? context.relativeToModelCommands(absolutePath, error)
                                                      : context.relativeToBinRoot(absolutePath, error);
        if (item.relativePath.isEmpty()) return false;
        item.contentSha256 = contentSha;
        item.resource.commandId = artifactId;
        item.resource.name = displayName.trimmed().isEmpty() ? artifactId : displayName.trimmed();
        item.resource.description = QStringLiteral("生成的 %1 artifact").arg(input.sourceType);
        item.resource.category = input.category.trimmed().isEmpty()
            ? QStringLiteral("外部生成") : input.category.trimmed();
        item.resource.binaryPassthrough = true;
        item.resource.resourceKind = QStringLiteral("generated_artifact");
        item.resource.binaryData = input.bytes;
        item.resource.resourcePath = item.relativePath;
        item.resource.resourceSha256 = contentSha;
        item.resource.resourceSize = input.bytes.size();
        item.resource.riskLevel = source->riskLevel;
        item.resource.targetType = sourceTargetType;
        item.resource.packetType = source->packetType;
        item.resource.sourceProtocolId = source->binaryPassthrough
            && !source->sourceProtocolId.trimmed().isEmpty() ? source->sourceProtocolId : source->commandId;
        item.resource.sourceProtocolVersion = input.sourceProtocolVersion.isEmpty()
            ? source->version : input.sourceProtocolVersion;
        item.resource.createdAt = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
        item.resource.createdBy = input.createdBy.trimmed().isEmpty()
            ? QStringLiteral("manual") : input.createdBy.trimmed();
        item.resource.metadata = BinaryResourceContext::withPathBase(identityMetadata,
            QLatin1String(input.saveInModelCommands ? BinaryResourceContext::ModelCommandsBase : BinaryResourceContext::BinRootBase));
        const int index = prepared.size();
        prepared.append(item);
        byHash.insert(hashKey, index);
        inputMapping.append(index);
        inputReused.append(false);
    }

    if (timing) {
        timing->insert(QStringLiteral("batch_prepare_ms"), phaseTimer.elapsed());
        timing->insert(QStringLiteral("verified_resource_reuse_count"),
                       verifiedResourceReuseCount);
    }

    const QList<CommandDefinition> oldCommands = catalog_->commands();
    const QList<ResourceMetadata> oldResources = catalog_->resources();

    struct FileBackup {
        QString path;
        bool existed{false};
        QByteArray bytes;
    };
    QList<FileBackup> backups;
    QSet<QString> backedUpPaths;
    auto backupPath = [&backups, &backedUpPaths](const QString &path, QString *backupError) {
        if (backedUpPaths.contains(path)) return true;
        backedUpPaths.insert(path);
        FileBackup backup;
        backup.path = path;
        backup.existed = QFileInfo::exists(path);
        if (backup.existed) {
            QFile file(path);
            if (!file.open(QIODevice::ReadOnly)) {
                if (backupError) *backupError = file.errorString();
                return false;
            }
            backup.bytes = file.readAll();
        }
        backups.append(backup);
        return true;
    };
    const auto restoreFiles = [this, &backups](const QString &phase) {
        QStringList failures;
        for (const auto &backup : backups) {
            if ((failurePoint_.contains(QStringLiteral("rollback_registry"))
                 && QFileInfo(backup.path).fileName().compare(
                     QStringLiteral("registry.json"), Qt::CaseInsensitive) == 0)
                || (failurePoint_.contains(QStringLiteral("rollback_manifest"))
                    && QFileInfo(backup.path).fileName().compare(
                        QStringLiteral("manifest.json"), Qt::CaseInsensitive) == 0)) {
                failures.append(backup.path + QStringLiteral("（故障注入）"));
                continue;
            }
            if (!backup.existed) {
                if (QFileInfo::exists(backup.path) && !QFile::remove(backup.path))
                    failures.append(backup.path);
                continue;
            }
            QSaveFile file(backup.path);
            if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)
                || file.write(backup.bytes) != backup.bytes.size() || !file.commit())
                failures.append(backup.path);
        }
        return failures.isEmpty() ? QString()
            : QStringLiteral("%1 回滚不完整：%2").arg(phase, failures.join(QStringLiteral("，")));
    };

    phaseTimer.restart();
    int writeIndex = 0;
    for (auto &item : prepared) {
        if (item.reused) continue;
        QString backupError;
        if (!backupPath(item.absolutePath, &backupError)) {
            const QString rollbackError = restoreFiles(QStringLiteral("BIN"));
            if (error) *error = QStringLiteral("无法读取已有 artifact：%1").arg(backupError);
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
        QFile existing(item.absolutePath);
        if (existing.exists() && existing.open(QIODevice::ReadOnly)
            && existing.readAll() == item.input.bytes) {
            item.fileAlreadyPresent = true;
            continue;
        }
        if (!QDir().mkpath(QFileInfo(item.absolutePath).absolutePath())) {
            const QString rollbackError = restoreFiles(QStringLiteral("BIN"));
            if (error) *error = QStringLiteral("无法创建 artifact 目录：%1").arg(QFileInfo(item.absolutePath).absolutePath());
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
        QSaveFile file(item.absolutePath);
        const bool injectedFailure = failurePoint_ == QStringLiteral("bin_write")
            && failureItemIndex_ == writeIndex;
        ++writeIndex;
        if (injectedFailure || !file.open(QIODevice::WriteOnly | QIODevice::Truncate)
            || file.write(item.input.bytes) != item.input.bytes.size() || !file.commit()) {
            const QString rollbackError = restoreFiles(QStringLiteral("BIN"));
            if (error) *error = injectedFailure
                ? QStringLiteral("无法保存 artifact：故障注入（item %1）").arg(writeIndex - 1)
                : QStringLiteral("无法保存 artifact：%1").arg(file.errorString());
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
    }
    if (timing) timing->insert(QStringLiteral("bin_write_ms"), phaseTimer.elapsed());

    const QString registryPath = context.registryPath();
    QString backupError;
    if (!backupPath(registryPath, &backupError)) {
        const QString rollbackError = restoreFiles(QStringLiteral("持久化准备"));
        if (error) *error = QStringLiteral("无法备份 artifact metadata：%1").arg(backupError);
        if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
        return false;
    }

    bool catalogChanged = false;
    for (const auto &item : prepared) {
        if (item.reused && !item.metadataChanged) continue;
        catalog_->upsert(item.resource);
        catalogChanged = true;
    }
    if (catalogChanged) {
        QString saveError;
        QJsonObject catalogTiming;
        if (!catalog_->saveBinaryRegistry(&saveError, &catalogTiming)) {
            catalog_->replace(oldCommands);
            catalog_->replaceResources(oldResources);
            const QString rollbackError = restoreFiles(QStringLiteral("Catalog/Registry"));
            if (error) *error = saveError;
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
        if (timing) {
            // Artifact creation no longer rewrites the logical protocol
            // document.  Keep the existing timing field as an explicit zero
            // for API compatibility instead of inserting an undefined value.
            timing->insert(QStringLiteral("catalog_save_ms"), 0);
            timing->insert(QStringLiteral("registry_save_ms"),
                           catalogTiming.value(QStringLiteral("registry_save_ms")));
        }
    } else if (timing) {
        timing->insert(QStringLiteral("catalog_save_ms"), 0);
        timing->insert(QStringLiteral("registry_save_ms"), 0);
    }

    // Keep a small, human-readable manifest for publication/readback tools.
    // It is deliberately updated only for inputs that carry a Step identity;
    // ordinary ad-hoc artifacts do not acquire invented Step mappings.
    const QString manifestPath = context.manifestPath();
    if (!backupPath(manifestPath, &backupError)) {
        catalog_->replace(oldCommands);
        catalog_->replaceResources(oldResources);
        const QString rollbackError = restoreFiles(QStringLiteral("Manifest 备份"));
        if (error) *error = QStringLiteral("无法备份 artifact manifest：%1").arg(backupError);
        if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
        return false;
    }
    QJsonObject manifest;
    QByteArray oldManifestBytes;
    const bool manifestExisted = QFileInfo::exists(manifestPath);
    if (manifestExisted) {
        QFile file(manifestPath);
        if (!file.open(QIODevice::ReadOnly)) {
            catalog_->replace(oldCommands);
            catalog_->replaceResources(oldResources);
            const QString rollbackError = restoreFiles(QStringLiteral("Manifest 读取"));
            if (error) *error = QStringLiteral("无法读取 artifact manifest：%1").arg(file.errorString());
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
        oldManifestBytes = file.readAll();
        const auto document = QJsonDocument::fromJson(oldManifestBytes);
        if (!document.isObject()) {
            catalog_->replace(oldCommands);
            catalog_->replaceResources(oldResources);
            const QString rollbackError = restoreFiles(QStringLiteral("Manifest 解析"));
            if (error) *error = QStringLiteral("artifact manifest JSON 无效");
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
        manifest = document.object();
    }
    QJsonArray mappings = manifest.value(QStringLiteral("mappings")).toArray();
    bool manifestChanged = false;
    for (int inputIndex = 0; inputIndex < inputs.size(); ++inputIndex) {
        const int itemIndex = inputMapping.at(inputIndex);
        const auto &item = prepared.at(itemIndex);
        const QJsonObject mapping = stepMapping(inputs.at(inputIndex), item.resource,
                                                 item.artifactId, item.absolutePath);
        if (mapping.isEmpty()) continue;
        manifestChanged = true;
        const QString key = mappingKey(mapping);
        bool replaced = false;
        if (!key.isEmpty()) {
            for (int index = 0; index < mappings.size(); ++index) {
                if (mappingKey(mappings.at(index).toObject()) != key) continue;
                mappings.replace(index, mapping);
                replaced = true;
                break;
            }
        }
        if (!replaced) mappings.append(mapping);
    }
    phaseTimer.restart();
    if (manifestChanged || catalogChanged) {
        manifest.insert(QStringLiteral("schema_version"), QStringLiteral("2.0"));
        manifest.insert(QStringLiteral("generation"),
                        manifest.value(QStringLiteral("generation")).toInteger(0) + 1);
        manifest.insert(QStringLiteral("mappings"), mappings);
        // `steps` is an intentional readback alias used by older publication
        // reports; both arrays contain the same canonical mapping objects.
        manifest.insert(QStringLiteral("steps"), mappings);
        if (!QDir().mkpath(QFileInfo(manifestPath).absolutePath())) {
            catalog_->replace(oldCommands);
            catalog_->replaceResources(oldResources);
            const QString rollbackError = restoreFiles(QStringLiteral("Manifest 目录"));
            if (error) *error = QStringLiteral("无法创建 artifact manifest 目录：%1")
                .arg(QFileInfo(manifestPath).absolutePath());
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
        QSaveFile file(manifestPath);
        const bool injectedFailure = failurePoint_.contains(QStringLiteral("manifest_write"));
        if (injectedFailure || !file.open(QIODevice::WriteOnly | QIODevice::Truncate)
            || file.write(QJsonDocument(manifest).toJson(QJsonDocument::Indented)) < 0
            || !file.commit()) {
            catalog_->replace(oldCommands);
            catalog_->replaceResources(oldResources);
            const QString rollbackError = restoreFiles(QStringLiteral("Manifest"));
            if (error) *error = injectedFailure
                ? QStringLiteral("无法保存 artifact manifest：故障注入")
                : QStringLiteral("无法保存 artifact manifest：%1").arg(file.errorString());
            if (error && !rollbackError.isEmpty()) *error += QStringLiteral("；") + rollbackError;
            return false;
        }
    }
    if (timing) timing->insert(QStringLiteral("manifest_save_ms"), phaseTimer.elapsed());

    QJsonArray output;
    for (int inputIndex = 0; inputIndex < inputs.size(); ++inputIndex) {
        const auto &input = inputs.at(inputIndex);
        const auto &item = prepared.at(inputMapping.at(inputIndex));
        const QString sourceId = item.resource.sourceProtocolId.trimmed().isEmpty()
            ? input.sourceCommandId.trimmed() : item.resource.sourceProtocolId;
        QJsonObject created{{QStringLiteral("artifact_id"), item.artifactId},
                            {QStringLiteral("resource_id"), item.artifactId},
                            {QStringLiteral("resource_type"), QStringLiteral("generated_artifact")},
                            {QStringLiteral("resource_kind"), QStringLiteral("generated_artifact")},
                            {QStringLiteral("source_type"), input.sourceType},
                            {QStringLiteral("source_command_id"), sourceId},
                            {QStringLiteral("logical_command_id"), item.resource.sourceProtocolId},
                            {QStringLiteral("path"), QFileInfo(item.absolutePath).absoluteFilePath()},
                            {QStringLiteral("size"), item.resource.resourceSize},
                            {QStringLiteral("sha256"), item.contentSha256},
                            {QStringLiteral("content_sha256"), item.contentSha256},
                            {QStringLiteral("command_id"), sourceId},
                            {QStringLiteral("category"), item.resource.category},
                            {QStringLiteral("name"), item.resource.name},
                            {QStringLiteral("risk_level"), item.resource.riskLevel},
                            {QStringLiteral("target_type"), item.resource.targetType},
                            {QStringLiteral("binary_payload_semantics"),
                             effectiveBinaryPayloadSemantics(item.resource)},
                            {QStringLiteral("packet_type"), QStringLiteral("0x%1")
                                .arg(item.resource.packetType, 2, 16, QLatin1Char('0')).toUpper()},
                            {QStringLiteral("source_protocol_id"), item.resource.sourceProtocolId},
                            {QStringLiteral("source_protocol_version"), item.resource.sourceProtocolVersion},
                            {QStringLiteral("created_at"), item.resource.createdAt},
                            {QStringLiteral("created_by"), item.resource.createdBy},
                            {QStringLiteral("input_index"), input.inputIndex},
                            {QStringLiteral("physical_index"), input.physicalIndex},
                            {QStringLiteral("reused"), inputReused.at(inputIndex)}};
        if (input.checksumKnown) created[QStringLiteral("checksum_valid")] = input.checksumValid;
        if (!item.resource.metadata.isEmpty()) created[QStringLiteral("metadata")] = item.resource.metadata;
        // Usage metadata is echoed for this request but remains out of the
        // content-addressed artifact registry.
        copyArtifactGroupMetadata(input.metadata, &created);
        const QJsonObject mapping = stepMapping(input, item.resource, item.artifactId, item.absolutePath);
        for (const auto &key : {QStringLiteral("logical_step_id"), QStringLiteral("step_id"),
                                QStringLiteral("physical_step_id")})
            if (mapping.contains(key)) created.insert(key, mapping.value(key));
        output.append(created);
    }
    if (results) *results = output;
    if (timing) timing->insert(QStringLiteral("artifact_batch_total_ms"), totalTimer.elapsed());
    return true;
}

ArtifactService::ManifestSnapshot ArtifactService::manifest() const {
    ManifestSnapshot snapshot;
    if (!catalog_ || !catalog_->binaryContext().isConfigured()) {
        snapshot.state = ManifestState::Invalid;
        snapshot.error = QStringLiteral("BIN 根目录尚未绑定。");
        return snapshot;
    }
    const QString path = catalog_->binaryContext().manifestPath();
    if (!QFileInfo::exists(path)) {
        snapshot.state = ManifestState::Missing;
        snapshot.error = QStringLiteral("Artifact Manifest 不存在：%1").arg(path);
        return snapshot;
    }
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        snapshot.state = ManifestState::Invalid;
        snapshot.error = QStringLiteral("无法读取 Artifact Manifest：%1").arg(file.errorString());
        return snapshot;
    }
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (!document.isObject()) {
        snapshot.state = ManifestState::Invalid;
        snapshot.error = QStringLiteral("Artifact Manifest 无效：%1").arg(parseError.errorString());
        return snapshot;
    }
    snapshot.state = ManifestState::Loaded;
    snapshot.object = document.object();
    QJsonArray mappings = snapshot.object.value(QStringLiteral("mappings")).toArray();
    if (mappings.isEmpty()) mappings = snapshot.object.value(QStringLiteral("steps")).toArray();
    for (const QJsonValue &value : mappings) {
        if (!value.isObject()) continue;
        QString idError;
        resolveBinaryResourceId(value.toObject(), false, &idError);
        if (idError.isEmpty()) continue;
        snapshot.state = ManifestState::Invalid;
        snapshot.object = {};
        snapshot.error = QStringLiteral("Artifact Manifest resource_id/artifact_id 冲突：%1")
            .arg(idError);
        return snapshot;
    }
    return snapshot;
}

bool ArtifactService::exportBinaryCopies(const QList<BinaryInput> &inputs, QString *error) const {
    if (inputs.isEmpty()) {
        if (error) *error = QStringLiteral("没有可导出的 BIN。");
        return false;
    }
    QSet<QString> protectedPaths;
    BinaryResourceContext context;
    if (catalog_) {
        for (const auto &command : catalog_->commands())
            if (command.binaryPassthrough && !command.resourcePath.isEmpty())
                protectedPaths.insert(normalizedPathKey(resolvedPath(command)));
        context = catalog_->binaryContext();
        if (context.isConfigured()) {
            protectedPaths.insert(normalizedPathKey(context.registryPath()));
            protectedPaths.insert(normalizedPathKey(context.manifestPath()));
        }
    }
    struct Output { QString path; QByteArray bytes; QByteArray previous; bool existed; };
    QList<Output> outputs;
    QSet<QString> paths;
    for (const auto &input : inputs) {
        const QString path = QFileInfo(input.outputPath).absoluteFilePath();
        const QString key = normalizedPathKey(path);
        if (input.outputPath.trimmed().isEmpty() || input.bytes.isEmpty()) {
            if (error) *error = QStringLiteral("BIN 导出路径或内容为空。");
            return false;
        }
        if (protectedPaths.contains(key) || (QFileInfo::exists(path)
            && !context.relativeToBinRoot(path).isEmpty())) {
            if (error) *error = QStringLiteral("导出副本不能覆盖已有受管资源或 Registry/Manifest，请选择其他文件名：%1").arg(path);
            return false;
        }
        if (paths.contains(key)) {
            if (error) *error = QStringLiteral("BIN 导出目标重复：%1").arg(path);
            return false;
        }
#ifdef Q_OS_WIN
        if (QDir::toNativeSeparators(path).size() >= 260) {
            if (error) *error = QStringLiteral("目标 BIN 路径过长，请缩短目录或文件名：%1").arg(path);
            return false;
        }
#endif
        paths.insert(key);
        Output output{path, input.bytes, {}, QFileInfo::exists(path)};
        if (output.existed) {
            QFile file(path);
            if (!file.open(QIODevice::ReadOnly)) {
                if (error) *error = QStringLiteral("无法读取导出目标：%1\n%2").arg(path, file.errorString());
                return false;
            }
            output.previous = file.readAll();
        }
        outputs.append(output);
    }
    int written = 0;
    for (const auto &output : outputs) {
        QSaveFile file(output.path);
        if (!QDir().mkpath(QFileInfo(output.path).absolutePath())
            || !file.open(QIODevice::WriteOnly) || file.write(output.bytes) != output.bytes.size()
            || !file.commit()) {
            QStringList rollbackFailures;
            for (int index = written - 1; index >= 0; --index) {
                const auto &backup = outputs.at(index);
                if (!backup.existed) {
                    if (!QFile::remove(backup.path)) rollbackFailures.append(backup.path);
                } else {
                    QSaveFile restore(backup.path);
                    if (!restore.open(QIODevice::WriteOnly)
                        || restore.write(backup.previous) != backup.previous.size() || !restore.commit())
                        rollbackFailures.append(backup.path);
                }
            }
            if (error) {
                *error = QStringLiteral("无法导出 BIN 副本：%1\n%2").arg(output.path, file.errorString());
                if (!rollbackFailures.isEmpty()) *error += QStringLiteral("\n回滚失败：%1").arg(rollbackFailures.join(QStringLiteral("，")));
            }
            return false;
        }
        ++written;
    }
    if (error) error->clear();
    return true;
}

qint64 ArtifactService::generation() const {
    const ManifestSnapshot snapshot = manifest();
    return snapshot.state == ManifestState::Loaded
        ? snapshot.object.value(QStringLiteral("generation")).toInteger(0) : 0;
}

bool ArtifactService::refreshManifest(QJsonObject *result, QString *error) {
    if (!catalog_ || catalogPath_.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("ArtifactService 尚未配置 Catalog");
        return false;
    }
    QSet<QString> resources;
    for (const CommandDefinition &command : catalog_->generatedArtifacts())
        resources.insert(command.commandId.trimmed().toLower());
    const ManifestSnapshot current = manifest();
    if (current.state == ManifestState::Invalid) {
        if (error) *error = current.error;
        return false;
    }
    QJsonObject rebuilt = current.object;
    QJsonArray mappings = rebuilt.value(QStringLiteral("mappings")).toArray();
    if (mappings.isEmpty()) mappings = rebuilt.value(QStringLiteral("steps")).toArray();
    QJsonArray retained;
    for (const QJsonValue &value : mappings) {
        const QJsonObject mapping = value.toObject();
        const QString id = resolveBinaryResourceId(mapping, false, nullptr).toLower();
        if (!id.isEmpty() && resources.contains(id)) retained.append(mapping);
    }
    const qint64 nextGeneration = rebuilt.value(
        QStringLiteral("generation")).toInteger(0) + 1;
    rebuilt.insert(QStringLiteral("schema_version"), QStringLiteral("2.0"));
    rebuilt.insert(QStringLiteral("generation"), nextGeneration);
    rebuilt.insert(QStringLiteral("mappings"), retained);
    rebuilt.insert(QStringLiteral("steps"), retained);
    const QString path = catalog_->binaryContext().manifestPath();
    if (!QDir().mkpath(QFileInfo(path).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建 artifact manifest 目录");
        return false;
    }
    QSaveFile file(path);
    const QByteArray bytes = QJsonDocument(rebuilt).toJson(QJsonDocument::Indented);
    if (!file.open(QIODevice::WriteOnly) || file.write(bytes) != bytes.size()
        || !file.commit()) {
        if (error) *error = QStringLiteral("无法重建 artifact manifest：%1").arg(file.errorString());
        return false;
    }
    if (result) *result = QJsonObject{{QStringLiteral("generation"), nextGeneration},
                                      {QStringLiteral("mapping_count"), retained.size()},
                                      {QStringLiteral("artifact_count"), resources.size()}};
    if (error) error->clear();
    return true;
}

bool ArtifactService::removeUnused(const QString &resourceId, QJsonObject *result,
                                   QString *error) {
    if (!catalog_ || catalogPath_.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("ArtifactService 尚未配置 Catalog");
        return false;
    }
    CommandDefinition target;
    bool found = false;
    for (const CommandDefinition &candidate : catalog_->generatedArtifacts()) {
        if (candidate.commandId.compare(resourceId.trimmed(), Qt::CaseInsensitive) != 0) continue;
        target = candidate;
        found = true;
        break;
    }
    if (!found) {
        if (error) *error = QStringLiteral("BINARY_RESOURCE_NOT_FOUND: 未找到 BIN artifact");
        return false;
    }
    const ManifestSnapshot currentManifest = manifest();
    if (currentManifest.state != ManifestState::Loaded) {
        if (error) *error = QStringLiteral("ARTIFACT_USAGE_UNAVAILABLE: %1")
            .arg(currentManifest.error);
        return false;
    }
    const QJsonArray usages = usagesFor(target.commandId, currentManifest.object);
    if (!usages.isEmpty()) {
        if (error) *error = QStringLiteral("ARTIFACT_IN_USE: 当前 BIN 仍被 Release 引用");
        return false;
    }
    QJsonObject metadata;
    QByteArray ignored;
    QString readError;
    if (!read(target.commandId, &metadata, &ignored, &readError)) {
        if (error) *error = readError;
        return false;
    }
    const QString sourcePath = metadata.value(QStringLiteral("path")).toString();
    const QString trashDirectory = catalog_->binaryContext().trashDirectory();
    if (!QDir().mkpath(trashDirectory)) {
        if (error) *error = QStringLiteral("无法创建 Artifact 回收目录");
        return false;
    }
    const QString trashPath = QDir(trashDirectory).filePath(
        QStringLiteral("%1.%2").arg(QFileInfo(sourcePath).fileName(),
            QDateTime::currentDateTimeUtc().toString(QStringLiteral("yyyyMMddHHmmsszzz"))));
    if (!QFile::rename(sourcePath, trashPath)) {
        if (error) *error = QStringLiteral("无法将 Artifact 移入回收目录");
        return false;
    }
    const QList<CommandDefinition> oldCommands = catalog_->commands();
    const QList<ResourceMetadata> oldResources = catalog_->resources();
    catalog_->remove(target.commandId);
    QString saveError;
    if (!catalog_->saveBinaryRegistry(&saveError)) {
        catalog_->replace(oldCommands);
        catalog_->replaceResources(oldResources);
        QFile::rename(trashPath, sourcePath);
        if (error) *error = QStringLiteral("无法保存 Artifact 删除结果：%1").arg(saveError);
        return false;
    }
    QJsonObject refresh;
    if (!refreshManifest(&refresh, &saveError)) {
        catalog_->replace(oldCommands);
        catalog_->replaceResources(oldResources);
        QString rollbackError;
        catalog_->saveBinaryRegistry(&rollbackError);
        QFile::rename(trashPath, sourcePath);
        if (error) *error = QStringLiteral("Artifact manifest 更新失败：%1").arg(saveError);
        return false;
    }
    if (result) *result = QJsonObject{{QStringLiteral("resource_id"), target.commandId},
                                      {QStringLiteral("deleted"), true},
                                      {QStringLiteral("recoverable"), true},
                                      {QStringLiteral("trash_path"), trashPath},
                                      {QStringLiteral("generation"), refresh.value(QStringLiteral("generation"))}};
    if (error) error->clear();
    return true;
}

QJsonArray ArtifactService::usagesFor(const QString &resourceId,
                                      const QJsonObject &manifestObject) const {
    QJsonArray result;
    QSet<QByteArray> seen;
    QJsonArray mappings = manifestObject.value(QStringLiteral("mappings")).toArray();
    if (mappings.isEmpty()) mappings = manifestObject.value(QStringLiteral("steps")).toArray();
    for (const QJsonValue &value : mappings) {
        const QJsonObject mapping = value.toObject();
        const QString candidate = resolveBinaryResourceId(mapping, false, nullptr);
        if (candidate.compare(resourceId, Qt::CaseInsensitive) != 0) continue;
        QJsonObject usage;
        for (const QString &key : {QStringLiteral("specification_id"),
                                   QStringLiteral("specification_name"),
                                   QStringLiteral("publication_revision"),
                                   QStringLiteral("step_name"),
                                   QStringLiteral("step_sequence"),
                                   QStringLiteral("archive_time_token"),
                                   QStringLiteral("logical_step_id"),
                                   QStringLiteral("branch_id"),
                                   QStringLiteral("physical_step_id"),
                                   QStringLiteral("step_id")})
            if (mapping.contains(key)) usage.insert(key, mapping.value(key));
        const QByteArray identity = QJsonDocument(usage).toJson(QJsonDocument::Compact);
        if (seen.contains(identity)) continue;
        seen.insert(identity);
        result.append(usage);
    }
    return result;
}

QJsonArray ArtifactService::list(const QJsonObject &filter) const {
    QJsonArray output;
    if (!catalog_) return output;
    const QString query = filter.value(QStringLiteral("query")).toString().trimmed();
    const QString sourceId = filter.value(QStringLiteral("source_command_id")).toString().trimmed();
    const QString category = filter.value(QStringLiteral("category")).toString().trimmed();
    const QString requestedSha = filter.value(QStringLiteral("sha256")).toString().trimmed();
    const QString requestedId = resolveBinaryResourceId(filter, false, nullptr);
    const int limit = filter.value(QStringLiteral("limit")).toInt(0);
    int emitted = 0;
    const ManifestSnapshot manifestSnapshot = manifest();
    const QJsonObject manifestObject = manifestSnapshot.object;
    const qint64 artifactGeneration = manifestObject.value(
        QStringLiteral("generation")).toInteger(0);
    const QString requestedSpecification = filter.value(
        QStringLiteral("specification_id")).toString().trimmed();
    for (const auto &command : catalog_->generatedArtifacts()) {
        if (!requestedId.isEmpty() && command.commandId.compare(requestedId, Qt::CaseInsensitive) != 0)
            continue;
        if (!sourceId.isEmpty() && command.sourceProtocolId.compare(sourceId, Qt::CaseInsensitive) != 0)
            continue;
        if (!category.isEmpty() && command.category.compare(category, Qt::CaseInsensitive) != 0)
            continue;
        if (!requestedSha.isEmpty() && command.resourceSha256.compare(requestedSha, Qt::CaseInsensitive) != 0)
            continue;
        const QString searchable = command.commandId + QStringLiteral(" ") + command.name
            + QStringLiteral(" ") + command.category + QStringLiteral(" ") + command.sourceProtocolId;
        if (!query.isEmpty() && !searchable.contains(query, Qt::CaseInsensitive)) continue;
        QJsonObject item{{QStringLiteral("artifact_id"), command.commandId},
                         {QStringLiteral("resource_id"), command.commandId},
                         {QStringLiteral("resource_type"), QStringLiteral("generated_artifact")},
                         {QStringLiteral("resource_kind"), QStringLiteral("generated_artifact")},
                         {QStringLiteral("name"), command.name},
                         {QStringLiteral("category"), command.category},
                         {QStringLiteral("path"), resolvedPath(command)},
                         {QStringLiteral("size"), command.resourceSize},
                         {QStringLiteral("sha256"), command.resourceSha256},
                         {QStringLiteral("content_sha256"), command.resourceSha256},
                         {QStringLiteral("source_command_id"), command.sourceProtocolId},
                         {QStringLiteral("logical_command_id"), command.sourceProtocolId},
                         {QStringLiteral("binary_payload_semantics"),
                          effectiveBinaryPayloadSemantics(command)},
                         {QStringLiteral("source_protocol_version"), command.sourceProtocolVersion},
                         {QStringLiteral("risk_level"), command.riskLevel},
                         {QStringLiteral("target_type"), command.targetType},
                         {QStringLiteral("packet_type"), QStringLiteral("0x%1")
                             .arg(command.packetType, 2, 16, QLatin1Char('0')).toUpper()},
                         {QStringLiteral("created_at"), command.createdAt},
                         {QStringLiteral("created_by"), command.createdBy}};
        if (!command.metadata.isEmpty()) item.insert(QStringLiteral("metadata"), command.metadata);
        const bool usageAvailable = manifestSnapshot.state == ManifestState::Loaded;
        const QJsonArray usages = usageAvailable
            ? usagesFor(command.commandId, manifestObject) : QJsonArray{};
        if (!requestedSpecification.isEmpty()) {
            bool matched = false;
            for (const QJsonValue &usage : usages)
                matched = matched || usage.toObject().value(QStringLiteral("specification_id"))
                    .toString().compare(requestedSpecification, Qt::CaseInsensitive) == 0;
            if (!matched) continue;
        }
        item.insert(QStringLiteral("usages"), usages);
        item.insert(QStringLiteral("usage_count"), usages.size());
        item.insert(QStringLiteral("usage_status"), usageAvailable
                        ? QStringLiteral("available") : QStringLiteral("unavailable"));
        if (!usageAvailable) item.insert(QStringLiteral("usage_error"), manifestSnapshot.error);
        if (usageAvailable) item.insert(QStringLiteral("bound"), !usages.isEmpty());
        item.insert(QStringLiteral("artifact_generation"), artifactGeneration);
        copyArtifactGroupMetadata(command.metadata, &item);
        for (const auto &key : {QStringLiteral("logical_step_id"), QStringLiteral("step_id"),
                                QStringLiteral("physical_step_id")})
            if (command.metadata.contains(key)) item.insert(key, command.metadata.value(key));
        output.append(item);
        if (limit > 0 && ++emitted >= limit) break;
    }
    return output;
}

QJsonObject ArtifactService::verifyBatch(const QJsonArray &items) const {
    QHash<QString, QJsonObject> cache; QJsonArray output; bool valid = true;
    for (int i = 0; i < items.size(); ++i) {
        const auto item = items.at(i).toObject();
        QString idError;
        const QString id = resolveBinaryResourceId(item, false, &idError);
        if (!idError.isEmpty() || id.isEmpty()) {
            output.append(QJsonObject{{"ok", false}, {"index", i},
                {"resource_id", id}, {"request_id", item.value("request_id")},
                {"error_code", idError.isEmpty()
                    ? QStringLiteral("INVALID_RESOURCE_ID")
                    : QStringLiteral("RESOURCE_ID_ALIAS_CONFLICT")},
                {"error_message", idError.isEmpty()
                    ? QStringLiteral("verify item 需要非空 resource_id") : idError}});
            valid = false;
            continue;
        }
        if (!cache.contains(id)) {
            QJsonObject metadata; QByteArray bytes; QString error;
            const bool ok = read(id, &metadata, &bytes, &error);
            metadata.remove("hex"); metadata.remove("bytes_hex");
            cache.insert(id, QJsonObject{{"ok", ok}, {"artifact", metadata},
                {"error_code", ok ? QString() : catalog_ && catalog_->findBinaryByResourceId(id) ? QStringLiteral("RESOURCE_INTEGRITY_FAILED") : QStringLiteral("BINARY_RESOURCE_NOT_FOUND")},
                {"error_message", error}});
        }
        auto row = cache.value(id); const auto metadata = row.value("artifact").toObject(); bool ok = row.value("ok").toBool();
        const QString expected = item.value("expected_sha256").toString();
        const QString expectedTarget = item.value("expected_target_type").toString();
        const QString expectedSemantics = item.value(
            "expected_binary_payload_semantics").toString().trimmed().toLower();
        const QString actualSemantics = metadata.value(
            "binary_payload_semantics").toString().trimmed().toLower();
        if (ok && ((!expected.isEmpty() && expected.compare(metadata.value("sha256").toString(), Qt::CaseInsensitive) != 0)
            || (item.contains("expected_size") && item.value("expected_size").toInteger(-1) >= 0 && item.value("expected_size").toInteger() != metadata.value("size").toInteger())
            || (!expectedTarget.isEmpty() && expectedTarget.compare(
                    metadata.value("target_type").toString(), Qt::CaseInsensitive) != 0)
            || (!expectedSemantics.isEmpty() && expectedSemantics != actualSemantics))) {
            ok = false; row.insert("error_code", "RESOURCE_INTEGRITY_FAILED");
            row.insert("error_message", QStringLiteral("BIN %1 与发布身份不一致：%2；期望 SHA %3，实际 SHA %4；期望大小 %5，实际大小 %6；期望接口 %7，实际接口 %8；期望语义 %9，实际语义 %10")
                .arg(id, metadata.value("path").toString(), expected, metadata.value("content_sha256").toString())
                .arg(item.value("expected_size").toInteger(-1)).arg(metadata.value("size").toInteger())
                .arg(expectedTarget, metadata.value("target_type").toString(),
                     expectedSemantics, actualSemantics));
        }
        row.insert("ok", ok); row.insert("index", i); row.insert("resource_id", id); row.insert("request_id", item.value("request_id"));
        output.append(row); valid = valid && ok;
    }
    return {{"valid", valid}, {"items", output}, {"unique_verify_count", cache.size()}};
}

bool ArtifactService::read(const QString &resourceId, QJsonObject *metadata,
                           QByteArray *bytes, QString *error,
                           bool includeHex) const {
    if (metadata) *metadata = {};
    if (bytes) bytes->clear();
    if (!catalog_) {
        if (error) *error = QStringLiteral("ArtifactService 尚未配置 Catalog");
        return false;
    }
    CommandDefinition materialized;
    QString resolveError;
    if (!catalog_->resolveBinaryResource(resourceId, &materialized,
                                         nullptr, &resolveError)) {
        if (error) *error = resolveError;
        return false;
    }
    if (bytes) *bytes = materialized.binaryData;
    if (metadata) {
        const QString contentSha = isFullSha256(materialized.resourceSha256)
            ? materialized.resourceSha256.toLower() : sha256(materialized.binaryData);
        *metadata = QJsonObject{{QStringLiteral("artifact_id"), materialized.commandId},
                                {QStringLiteral("resource_id"), materialized.commandId},
                                {QStringLiteral("resource_type"), (materialized.resourceKind == QStringLiteral("manual_bin") ? QStringLiteral("manual_bin") : QStringLiteral("generated_artifact"))},
                                {QStringLiteral("resource_kind"), (materialized.resourceKind == QStringLiteral("manual_bin") ? QStringLiteral("manual_bin") : QStringLiteral("generated_artifact"))},
                                {QStringLiteral("relative_path"), materialized.resourcePath},
                                {QStringLiteral("name"), materialized.name},
                                {QStringLiteral("category"), materialized.category},
                                {QStringLiteral("path"), resolvedPath(materialized)},
                                {QStringLiteral("size"), materialized.binaryData.size()},
                                {QStringLiteral("sha256"), contentSha},
                                {QStringLiteral("content_sha256"), contentSha},
                                {QStringLiteral("source_command_id"), materialized.sourceProtocolId},
                                {QStringLiteral("logical_command_id"), materialized.sourceProtocolId},
                                {QStringLiteral("binary_payload_semantics"),
                                 effectiveBinaryPayloadSemantics(materialized)},
                                {QStringLiteral("source_protocol_version"), materialized.sourceProtocolVersion},
                                {QStringLiteral("risk_level"), materialized.riskLevel},
                                {QStringLiteral("target_type"), materialized.targetType},
                                {QStringLiteral("packet_type"), QStringLiteral("0x%1")
                                    .arg(materialized.packetType, 2, 16, QLatin1Char('0')).toUpper()},
                                {QStringLiteral("created_at"), materialized.createdAt},
                                {QStringLiteral("created_by"), materialized.createdBy}};
        if (includeHex) {
            const QString hex = CommandEncoder::hex(materialized.binaryData);
            metadata->insert(QStringLiteral("hex"), hex);
            metadata->insert(QStringLiteral("bytes_hex"), hex);
        }
        const ManifestSnapshot manifestSnapshot = manifest();
        const QJsonObject manifestObject = manifestSnapshot.object;
        const bool usageAvailable = manifestSnapshot.state == ManifestState::Loaded;
        const QJsonArray usages = usageAvailable
            ? usagesFor(materialized.commandId, manifestObject) : QJsonArray{};
        metadata->insert(QStringLiteral("usages"), usages);
        metadata->insert(QStringLiteral("usage_count"), usages.size());
        metadata->insert(QStringLiteral("usage_status"), usageAvailable
                             ? QStringLiteral("available") : QStringLiteral("unavailable"));
        if (!usageAvailable) metadata->insert(QStringLiteral("usage_error"), manifestSnapshot.error);
        if (usageAvailable) metadata->insert(QStringLiteral("bound"), !usages.isEmpty());
        metadata->insert(QStringLiteral("artifact_generation"),
                         manifestObject.value(QStringLiteral("generation")).toInteger(0));
        if (!materialized.metadata.isEmpty()) metadata->insert(QStringLiteral("metadata"), materialized.metadata);
        copyArtifactGroupMetadata(materialized.metadata, metadata);
        for (const auto &key : {QStringLiteral("logical_step_id"), QStringLiteral("step_id"),
                                QStringLiteral("physical_step_id")})
            if (materialized.metadata.contains(key)) metadata->insert(key, materialized.metadata.value(key));
    }
    return true;
}

bool ArtifactService::readRange(const QString &resourceId, qint64 offset, qint64 length,
                                QJsonObject *metadata, QByteArray *bytes,
                                QString *error) const {
    if (metadata) *metadata = {};
    if (bytes) bytes->clear();
    if (!catalog_) {
        if (error) *error = QStringLiteral("ArtifactService 尚未配置 Catalog");
        return false;
    }
    CommandDefinition resolved;
    QString resolveError;
    if (!catalog_->resolveBinaryResourceMetadata(resourceId, &resolved, &resolveError)) {
        if (error) *error = resolveError;
        return false;
    }
    const CommandDefinition *stored = &resolved;
    const QString path = resolvedPath(*stored, error);
    if (path.isEmpty()) return false;
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        if (error) *error = QStringLiteral("BIN 资源不存在或无法读取：%1").arg(path);
        return false;
    }
    const qint64 totalSize = file.size();
    if (stored->resourceSize > 0 && stored->resourceSize != totalSize) {
        if (error) *error = QStringLiteral("BIN 资源大小已变化：期望 %1，实际 %2")
            .arg(stored->resourceSize).arg(totalSize);
        return false;
    }
    QCryptographicHash digest(QCryptographicHash::Sha256);
    while (!file.atEnd()) digest.addData(file.read(1024 * 1024));
    if (file.error() != QFileDevice::NoError) {
        if (error) *error = QStringLiteral("读取 BIN 资源失败：%1").arg(file.errorString());
        return false;
    }
    const QString actualSha = QString::fromLatin1(digest.result().toHex());
    if (!stored->resourceSha256.trimmed().isEmpty()
        && actualSha.compare(stored->resourceSha256, Qt::CaseInsensitive) != 0) {
        if (error) *error = QStringLiteral("BIN 资源 SHA256 已变化：%1").arg(path);
        return false;
    }
    if (offset < 0 || offset > totalSize || length < 0) {
        if (error) *error = QStringLiteral("BIN 读取范围无效：offset=%1 length=%2 size=%3")
            .arg(offset).arg(length).arg(totalSize);
        return false;
    }
    const qint64 readable = qMin(length, totalSize - offset);
    if (!file.seek(offset)) {
        if (error) *error = QStringLiteral("无法定位 BIN 读取偏移：%1").arg(offset);
        return false;
    }
    const QByteArray page = file.read(readable);
    if (page.size() != readable) {
        if (error) *error = QStringLiteral("BIN 分页读取不完整：期望 %1，实际 %2")
            .arg(readable).arg(page.size());
        return false;
    }
    if (bytes) *bytes = page;
    if (metadata) {
        *metadata = QJsonObject{{QStringLiteral("artifact_id"), stored->commandId},
                                {QStringLiteral("resource_id"), stored->commandId},
                                {QStringLiteral("resource_type"), (stored->resourceKind == QStringLiteral("manual_bin") ? QStringLiteral("manual_bin") : QStringLiteral("generated_artifact"))},
                                {QStringLiteral("resource_kind"), (stored->resourceKind == QStringLiteral("manual_bin") ? QStringLiteral("manual_bin") : QStringLiteral("generated_artifact"))},
                                {QStringLiteral("relative_path"), stored->resourcePath},
                                {QStringLiteral("name"), stored->name},
                                {QStringLiteral("path"), path},
                                {QStringLiteral("size"), totalSize},
                                {QStringLiteral("target_type"), stored->targetType},
                                {QStringLiteral("sha256"), actualSha},
                                {QStringLiteral("content_sha256"), actualSha},
                                {QStringLiteral("binary_payload_semantics"),
                                 effectiveBinaryPayloadSemantics(*stored)},
                                {QStringLiteral("offset"), offset},
                                {QStringLiteral("length"), page.size()},
                                {QStringLiteral("total_size"), totalSize},
                                {QStringLiteral("has_more"), offset + page.size() < totalSize},
                                {QStringLiteral("next_offset"), offset + page.size()},
                                {QStringLiteral("hex"), CommandEncoder::hex(page)},
                                {QStringLiteral("bytes_hex"), CommandEncoder::hex(page)}};
        if (!stored->metadata.isEmpty()) metadata->insert(QStringLiteral("metadata"), stored->metadata);
        copyArtifactGroupMetadata(stored->metadata, metadata);
    }
    if (error) error->clear();
    return true;
}

} // namespace vtc
