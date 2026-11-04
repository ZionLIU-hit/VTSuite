#include "MonitoringTemplateStore.h"
#include "MonitoringProfileCodec.h"
#include "core/TelemetryStore.h"
#include "protocol/ProtocolJsonCodec.h"
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QDateTime>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QHash>
#include <algorithm>
#include <utility>

namespace {
bool fail(QString* error, const QString& text) { if (error) *error = text; return false; }
bool write(const QString& path, const QJsonObject& object, QString* error) {
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly) || file.write(QJsonDocument(object).toJson()) < 0
        || !file.commit()) return fail(error, file.errorString());
    if (error) error->clear();
    return true;
}
bool validId(const QString& id) {
    return QRegularExpression(QStringLiteral("^[A-Za-z0-9_-]+$")).match(id).hasMatch();
}
QString templateFileStem(const QString& name) {
    QString safe = name.normalized(QString::NormalizationForm_C).trimmed();
    for (qsizetype index = 0; index < safe.size(); ++index) {
        const QChar ch = safe.at(index);
        if (ch.category() == QChar::Other_Control
            || QStringLiteral("<>:\"/\\|?*").contains(ch)) safe[index] = QLatin1Char('_');
    }
    while (safe.endsWith(QLatin1Char('.')) || safe.endsWith(QLatin1Char(' '))) safe.chop(1);
    if (safe.isEmpty()) safe = QStringLiteral("模板");
    constexpr qsizetype maxNameUnits = 72;
    if (safe.size() > maxNameUnits) {
        safe.truncate(maxNameUnits);
        if (!safe.isEmpty() && safe.back().isHighSurrogate()) safe.chop(1);
    }
    while (safe.endsWith(QLatin1Char('.')) || safe.endsWith(QLatin1Char(' '))) safe.chop(1);
    return safe.isEmpty() ? QStringLiteral("模板") : safe;
}
QJsonObject document(MonitoringTemplate value) {
    value.profile.telemetryProtocol = {};
    value.profile.metadata = {};
    return {{QStringLiteral("document_type"), QStringLiteral("vtm.monitoring-template")},
        {QStringLiteral("schema_version"), QStringLiteral("1.0")},
        {QStringLiteral("template_id"), value.templateId}, {QStringLiteral("name"), value.name},
        {QStringLiteral("description"), value.description}, {QStringLiteral("folder"), value.folder},
        {QStringLiteral("created_at"), value.createdAt}, {QStringLiteral("updated_at"), value.updatedAt},
        {QStringLiteral("source_protocol_metadata"), value.sourceProtocol},
        {QStringLiteral("profile_content"), MonitoringProfileCodec::toJsonObject(value.profile)}};
}
QString criterionReferenceIssue(const MonitoringCriterion& criterion,
    const MonitoringReferenceResolution& match, const TelemetryStore* telemetry) {
    if (match.resolvedId.isEmpty()) return match.issue;
    const int index = telemetry ? telemetry->indexForReference(match.resolvedId) : -1;
    if (index < 0) return QStringLiteral("未解析遥测引用");
    const QString actualType = ProtocolJsonCodec::dataTypeToString(telemetry->definition(index).dataType);
    if (!criterion.telemetryType.isEmpty()
        && criterion.telemetryType.compare(actualType, Qt::CaseInsensitive) != 0)
        return QStringLiteral("遥测类型不匹配：模板为 %1，当前为 %2")
            .arg(criterion.telemetryType, actualType);
    return {};
}
void copyTemplateGroups(const MonitoringTemplate& value, const TelemetryStore* telemetry,
    QVector<MonitoringGroup>* groups, QJsonArray* unresolved, QSet<QString>* groupNames = nullptr, QJsonObject* sourceIds = nullptr) {
    QHash<QString, MonitoringReferenceResolution> matches;
    for (const auto& ref : resolveMonitoringReferences(value.profile, telemetry))
        matches.insert(ref.reference.id, ref);
    for (auto group : value.profile.groups) {
        const QString sourceGroup = group.groupId;
        group.groupId = createMonitoringId(QStringLiteral("GROUP"));
        if (sourceIds) sourceIds->insert(group.groupId, sourceGroup);
        if (groupNames) {
            const QString baseName = value.name + QStringLiteral(" / ") + group.name;
            QString uniqueName = baseName;
            for (int suffix = 2; groupNames->contains(uniqueName); ++suffix)
                uniqueName = baseName + QStringLiteral(" (%1)").arg(suffix);
            group.name = uniqueName;
            groupNames->insert(uniqueName);
        }
        for (auto& rule : group.rules) {
            const QString sourceRule = rule.ruleId;
            rule.ruleId = createMonitoringId(QStringLiteral("RULE"));
            if (sourceIds) sourceIds->insert(rule.ruleId, sourceRule);
            for (auto* criteria : {&rule.intervalStartCriteria, &rule.intervalEndCriteria,
                                    &rule.assertionCriteria}) for (auto& criterion : *criteria) {
                const QString sourceCriterion = criterion.criterionId;
                criterion.criterionId = createMonitoringId(QStringLiteral("CRITERION"));
                if (sourceIds) sourceIds->insert(criterion.criterionId, sourceCriterion);
                if (!criterion.calculation.isEmpty()) {
                    for (const auto& id : criterion.telemetryIds()) {
                        const auto match = matches.value(id);
                        if (match.resolvedId.isEmpty()) unresolved->append(QJsonObject{
                            {"template_name", value.name}, {"group_id", group.groupId}, {"rule_id", rule.ruleId},
                            {"criterion_id", criterion.criterionId}, {"telemetry_id", id}, {"issue", match.issue}});
                    }
                    continue; // Computed dependencies bind by stable ID only.
                }
                const auto match = matches.value(criterion.telemetryId);
                const QString issue = criterionReferenceIssue(criterion, match, telemetry);
                if (issue.isEmpty() && !match.resolvedId.isEmpty()) {
                    criterion.telemetryId = match.resolvedId;
                    criterion.telemetryName = match.resolvedName;
                    const int index = telemetry->indexForReference(match.resolvedId);
                    criterion.telemetryType = ProtocolJsonCodec::dataTypeToString(telemetry->definition(index).dataType);
                } else unresolved->append(QJsonObject{
                    {QStringLiteral("template_name"), value.name},
                    {QStringLiteral("group_id"), group.groupId},
                    {QStringLiteral("rule_id"), rule.ruleId},
                    {QStringLiteral("criterion_id"), criterion.criterionId},
                    {QStringLiteral("telemetry_id"), criterion.telemetryId},
                    {QStringLiteral("telemetry_name"), criterion.telemetryName},
                    {QStringLiteral("issue"), issue}});
            }
        }
        groups->append(group);
    }
}
}

QString monitoringIntervalSummary(const MonitoringRule& rule) {
    const QString start = rule.intervalStartType == QStringLiteral("CONDITION")
        ? QStringLiteral("条件") : rule.intervalStartType == QStringLiteral("IMMEDIATE")
            ? QStringLiteral("立即") : rule.intervalStartType == QStringLiteral("STEPS_COMPLETED")
                ? QStringLiteral("测试步骤完成") : rule.intervalStartType;
    const QString end = rule.intervalEndType == QStringLiteral("DURATION")
        ? QStringLiteral("%1 s").arg(QString::number(rule.intervalDurationMs / 1000.0, 'g', 6))
        : rule.intervalEndType == QStringLiteral("CONDITION")
            ? QStringLiteral("结束条件") : rule.intervalEndType == QStringLiteral("START_FALSE")
                ? QStringLiteral("开始条件不满足") : rule.intervalEndType == QStringLiteral("SESSION_END")
                    ? QStringLiteral("监视结束") : rule.intervalEndType;
    return start + QStringLiteral(" → ") + end;
}
QString monitoringRequirementSummary(const MonitoringRule& rule) {
    return rule.requirement == QStringLiteral("REACH")
        ? QStringLiteral("达到即通过") : rule.alarmDirection == QStringLiteral("WHEN_TRUE")
            ? QStringLiteral("满足时告警") : QStringLiteral("全程保持");
}
QVector<MonitoringTelemetryReference> monitoringTemplateReferences(const MonitoringProfile& profile) {
    QVector<MonitoringTelemetryReference> result;
    QSet<QString> seen;
    for (const auto& group : profile.groups) for (const auto& rule : group.rules)
        for (const auto* criteria : {&rule.intervalStartCriteria, &rule.intervalEndCriteria,
                                     &rule.assertionCriteria}) for (const auto& criterion : *criteria) {
            for (const QString& id : criterion.telemetryIds()) {
                if (seen.contains(id)) continue;
                seen.insert(id);
                result.append({id, criterion.calculation.isEmpty() ? criterion.telemetryName : QString{}});
            }
        }
    return result;
}
QVector<MonitoringReferenceResolution> resolveMonitoringReferences(
    const MonitoringProfile& profile, const TelemetryStore* telemetry) {
    QVector<MonitoringReferenceResolution> result;
    for (const auto& ref : monitoringTemplateReferences(profile)) {
        MonitoringReferenceResolution resolution;
        resolution.reference = ref;
        int index = telemetry ? telemetry->indexForReference(ref.id) : -1;
        if (index < 0 && telemetry && !ref.name.isEmpty()) {
            QVector<int> candidates;
            for (int row = 0; row < telemetry->size(); ++row)
                if (telemetry->definition(row).name == ref.name) candidates.append(row);
            if (candidates.size() == 1) { index = candidates.first(); resolution.byName = true; }
            else if (candidates.size() > 1) resolution.issue = QStringLiteral("同名遥测不唯一");
        }
        if (index >= 0) {
            resolution.resolvedId = resolution.byName ? telemetry->definition(index).id : ref.id;
            if (resolution.byName) {
                const auto element = QRegularExpression(QStringLiteral("\\[(\\d+)\\]$")).match(ref.id);
                if (element.hasMatch()) {
                    const QString elementId = resolution.resolvedId + element.captured(0);
                    if (telemetry->indexForReference(elementId) < 0) {
                        resolution.resolvedId.clear();
                        resolution.issue = QStringLiteral("数组下标不可解析");
                    } else resolution.resolvedId = elementId;
                }
            }
            resolution.resolvedName = telemetry->definition(index).name;
        } else if (resolution.issue.isEmpty()) resolution.issue = QStringLiteral("未解析遥测引用");
        result.append(resolution);
    }
    return result;
}
MonitoringProfile instantiateMonitoringTemplate(const MonitoringTemplate& value,
    const TelemetryStore* telemetry, const QJsonObject& binding, const QString& name) {
    MonitoringProfile profile = value.profile;
    profile.profileId = createMonitoringId(QStringLiteral("MONITORING"));
    profile.name = name;
    profile.telemetryProtocol = binding;
    profile.metadata = {};
    QJsonArray unresolved;
    profile.groups.clear();
    QJsonObject sourceIds;
    copyTemplateGroups(value, telemetry, &profile.groups, &unresolved, nullptr, &sourceIds);
    profile.metadata.insert("source_template_id", value.templateId);
    profile.metadata.insert("source_template_ids", sourceIds);
    profile.metadata.insert(QStringLiteral("unresolved_telemetry"), unresolved);
    return profile;
}

MonitoringProfile monitoringProfileForTemplateUpdate(const MonitoringProfile& source, const MonitoringTemplate& target)
{
    MonitoringProfile result = source;
    if (source.metadata.value("source_template_id").toString() != target.templateId) return result;
    const auto ids = source.metadata.value("source_template_ids").toObject();
    QSet<QString> existing;
    for (const auto& group : target.profile.groups) {
        existing.insert(group.groupId);
        for (const auto& rule : group.rules) {
            existing.insert(rule.ruleId);
            for (const auto* criteria : {&rule.intervalStartCriteria, &rule.intervalEndCriteria, &rule.assertionCriteria})
                for (const auto& criterion : *criteria) existing.insert(criterion.criterionId);
        }
    }
    const auto restore = [&ids, &existing](QString* id) {
        const QString original = ids.value(*id).toString();
        if (existing.contains(original)) *id = original;
    };
    result.profileId = target.profile.profileId;
    for (auto& group : result.groups) {
        restore(&group.groupId);
        for (auto& rule : group.rules) {
            restore(&rule.ruleId);
            for (auto* criteria : {&rule.intervalStartCriteria, &rule.intervalEndCriteria, &rule.assertionCriteria})
                for (auto& criterion : *criteria) restore(&criterion.criterionId);
        }
    }
    return result;
}

bool composeMonitoringTemplates(MonitoringProfile* target,
    const QVector<MonitoringTemplate>& values, const TelemetryStore* telemetry, QString* error) {
    if (!target) return fail(error, QStringLiteral("插入目标准则为空"));
    if (values.isEmpty()) return fail(error, QStringLiteral("请选择需要插入的模板"));
    QVector<MonitoringGroup> appended;
    QJsonArray unresolved = target->metadata.value(QStringLiteral("unresolved_telemetry")).toArray();
    QSet<QString> groupNames;
    for (const auto& group : target->groups) groupNames.insert(group.name);
    for (const auto& value : values) {
        QString validationError;
        if (!MonitoringProfileCodec::validate(value.profile, &validationError))
            return fail(error, QStringLiteral("模板“%1”无效：%2").arg(value.name, validationError));
        copyTemplateGroups(value, telemetry, &appended, &unresolved, &groupNames);
    }
    target->groups += appended;
    target->metadata.insert(QStringLiteral("unresolved_telemetry"), unresolved);
    if (error) error->clear();
    return true;
}

MonitoringTemplateStore::MonitoringTemplateStore(QString directory) : directory_(std::move(directory)) {}
QVector<QString> MonitoringTemplateStore::filePathsForId(const QString& id) const {
    QVector<QString> result;
    if (!validId(id)) return result;
    const QDir directory(directory_);
    for (const QString& filename : directory.entryList(
             {QStringLiteral("*.monitor-template.json")}, QDir::Files)) {
        const QString path = directory.filePath(filename);
        MonitoringTemplate candidate;
        if (loadFile(path, &candidate, nullptr) && candidate.templateId == id)
            result.append(path);
    }
    return result;
}
bool MonitoringTemplateStore::loadFile(const QString& path, MonitoringTemplate* value, QString* error) const {
    if (!value) return fail(error, QStringLiteral("模板输出为空"));
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) return fail(error, file.errorString());
    QJsonParseError parse;
    const QJsonObject object = QJsonDocument::fromJson(file.readAll(), &parse).object();
    if (parse.error != QJsonParseError::NoError
        || object.value(QStringLiteral("document_type")).toString() != QStringLiteral("vtm.monitoring-template")
        || object.value(QStringLiteral("schema_version")).toString() != QStringLiteral("1.0"))
        return fail(error, QStringLiteral("不是有效的监视模板文件"));
    MonitoringTemplate loaded;
    loaded.templateId = object.value(QStringLiteral("template_id")).toString();
    loaded.name = object.value(QStringLiteral("name")).toString();
    loaded.description = object.value(QStringLiteral("description")).toString();
    loaded.folder = object.value(QStringLiteral("folder")).toString();
    loaded.createdAt = object.value(QStringLiteral("created_at")).toString();
    loaded.updatedAt = object.value(QStringLiteral("updated_at")).toString();
    loaded.sourceProtocol = object.value(QStringLiteral("source_protocol_metadata")).toObject();
    if (!validId(loaded.templateId) || loaded.name.trimmed().isEmpty())
        return fail(error, QStringLiteral("模板名称或 ID 无效"));
    if (!MonitoringProfileCodec::fromJsonObject(object.value(QStringLiteral("profile_content")).toObject(),
                                               &loaded.profile, error)) return false;
    loaded.profile.telemetryProtocol = {};
    loaded.profile.metadata = {};
    *value = loaded;
    if (error) error->clear();
    return true;
}
QVector<MonitoringTemplate> MonitoringTemplateStore::templates(QString* error) const {
    QVector<MonitoringTemplate> result;
    QSet<QString> ids;
    for (const QString& filename : QDir(directory_).entryList({QStringLiteral("*.monitor-template.json")}, QDir::Files)) {
        MonitoringTemplate value;
        if (!loadFile(QDir(directory_).filePath(filename), &value, error)) return {};
        if (ids.contains(value.templateId)) {
            if (error) *error = QStringLiteral("检测到重复的模板 ID：%1。请先处理重复文件，再读取模板库。")
                .arg(value.templateId);
            return {};
        }
        ids.insert(value.templateId);
        result.append(value);
    }
    std::sort(result.begin(), result.end(), [](const auto& a, const auto& b) { return a.name.localeAwareCompare(b.name) < 0; });
    if (error) error->clear();
    return result;
}
bool MonitoringTemplateStore::load(const QString& id, MonitoringTemplate* value, QString* error) const {
    if (!validId(id)) return fail(error, QStringLiteral("模板 ID 无效"));
    const auto paths = filePathsForId(id);
    if (paths.isEmpty()) return fail(error, QStringLiteral("未找到模板：%1").arg(id));
    if (paths.size() != 1) return fail(error, QStringLiteral("模板 ID %1 对应多个文件，无法安全读取。请先处理重复文件。")
        .arg(id));
    return loadFile(paths.first(), value, error);
}
QVector<MonitoringTemplateNameMatch> MonitoringTemplateStore::nameMatches(const QString& name,
    const QString& folder, const QString& excludedTemplateId, QString* error) const
{
    const auto normalized=[](const QString& text){return text.normalized(QString::NormalizationForm_C).trimmed().toCaseFolded();};
    const QString key=normalized(name),directory=normalized(folder);
    QVector<MonitoringTemplateNameMatch> matches;
    if(error)error->clear();
    if(key.isEmpty())return matches;
    for(const auto& existing:templates(error))
        if(existing.templateId!=excludedTemplateId&&normalized(existing.name)==key)
            matches.append({existing.templateId,existing.name,existing.folder,normalized(existing.folder)==directory});
    return matches;
}

bool MonitoringTemplateStore::save(MonitoringTemplate value, QString* error) const {
    value.name = value.name.normalized(QString::NormalizationForm_C).trimmed();
    if (!validId(value.templateId) || value.name.isEmpty()) return fail(error, QStringLiteral("模板名称或 ID 无效"));
    QString lookupError;
    const auto conflicts=nameMatches(value.name,value.folder,value.templateId,&lookupError);
    if(!lookupError.isEmpty())return fail(error,lookupError);
    for(const auto& match:conflicts)if(match.sameFolder)return fail(error,QStringLiteral("已存在同名模板，请修改名称或选择更新已有模板。（%1 / %2）").arg(match.folder,match.name));
    value.profile.telemetryProtocol = {};
    value.profile.metadata = {};
    if (!MonitoringProfileCodec::validate(value.profile, error)) return false;
    if (!QDir().mkpath(directory_)) return fail(error, QStringLiteral("无法创建模板目录"));
    const auto oldPaths = filePathsForId(value.templateId);
    if (oldPaths.size() > 1)
        return fail(error, QStringLiteral("模板 ID %1 已对应多个文件；为避免产生更多副本，本次保存已取消。")
            .arg(value.templateId));
    const QString legacyPath = QDir(directory_).filePath(value.templateId
        + QStringLiteral(".monitor-template.json"));
    if (QFileInfo::exists(legacyPath) && oldPaths.isEmpty())
        return fail(error, QStringLiteral("旧模板文件无法读取，未覆盖：%1").arg(legacyPath));
    const QString now = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    if (value.createdAt.isEmpty()) value.createdAt = now;
    value.updatedAt = now;
    if (!value.folder.isEmpty() && !addFolder(value.folder, error)) return false;

    QString targetPath;
    const QString stem = templateFileStem(value.name);
    const qsizetype minimumSuffix = qMin<qsizetype>(8, value.templateId.size());
    for (qsizetype suffixLength = minimumSuffix; suffixLength <= value.templateId.size(); ++suffixLength) {
        const QString suffix = value.templateId.right(suffixLength);
        const QString candidate = QDir(directory_).filePath(stem + QStringLiteral("__") + suffix
            + QStringLiteral(".monitor-template.json"));
        bool occupiedByOther = false;
        for (const QString& filename : QDir(directory_).entryList(
                 {QStringLiteral("*.monitor-template.json")}, QDir::Files)) {
            const QString existingPath = QDir(directory_).filePath(filename);
            if (existingPath.compare(candidate, Qt::CaseInsensitive) == 0
                && (oldPaths.isEmpty() || existingPath.compare(oldPaths.first(), Qt::CaseInsensitive) != 0)) {
                MonitoringTemplate occupant;
                if (!loadFile(existingPath, &occupant, nullptr)
                    || occupant.templateId != value.templateId) occupiedByOther = true;
            }
        }
        if (!occupiedByOther) { targetPath = candidate; break; }
    }
    if (targetPath.isEmpty()) {
        for (int discriminator = 2; discriminator < 1000; ++discriminator) {
            const QString candidate = QDir(directory_).filePath(stem + QStringLiteral("__")
                + value.templateId + QStringLiteral("__%1.monitor-template.json").arg(discriminator));
            bool occupiedByOther = false;
            for (const QString& filename : QDir(directory_).entryList(
                     {QStringLiteral("*.monitor-template.json")}, QDir::Files)) {
                const QString existingPath = QDir(directory_).filePath(filename);
                if (existingPath.compare(candidate, Qt::CaseInsensitive) != 0
                    || (!oldPaths.isEmpty()
                        && existingPath.compare(oldPaths.first(), Qt::CaseInsensitive) == 0)) continue;
                MonitoringTemplate occupant;
                if (!loadFile(existingPath, &occupant, nullptr)
                    || occupant.templateId != value.templateId) occupiedByOther = true;
            }
            if (!occupiedByOther) { targetPath = candidate; break; }
        }
    }
    if (targetPath.isEmpty()) return fail(error, QStringLiteral("无法为模板 ID %1 生成无冲突文件名。")
        .arg(value.templateId));
    if (!write(targetPath, document(value), error)) return false;
    if (!oldPaths.isEmpty() && oldPaths.first().compare(targetPath, Qt::CaseInsensitive) != 0) {
        QFile oldFile(oldPaths.first());
        if (!oldFile.remove()) {
            const QString removalError = oldFile.errorString();
            if (QFile::remove(targetPath))
                return fail(error, QStringLiteral("无法移除旧模板路径，已回滚新文件：%1（%2）")
                    .arg(oldPaths.first(), removalError));
            return fail(error, QStringLiteral("无法移除旧模板路径，且无法回滚新路径；请检查重复文件：%1；%2")
                .arg(oldPaths.first(), targetPath));
        }
    }
    if (error) error->clear();
    return true;
}
bool MonitoringTemplateStore::loadForEdit(const QString& id, MonitoringTemplate* value,
    MonitoringTemplateEditToken* token, QString* error) const {
    if (!token || !validId(id)) return fail(error, QStringLiteral("模板编辑目标无效"));
    const auto paths = filePathsForId(id);
    if (paths.size() != 1) return fail(error, QStringLiteral("模板文件不存在或存在重复身份，无法编辑"));
    QFile file(paths.first());
    if (!file.open(QIODevice::ReadOnly)) return fail(error, file.errorString());
    const QByteArray contents = file.readAll();
    if (!loadFile(paths.first(), value, error)) return false;
    // Check that the decoded draft still describes the bytes kept by the token.
    QFile check(paths.first());
    if (!check.open(QIODevice::ReadOnly) || check.readAll() != contents)
        return fail(error, QStringLiteral("模板读取期间被外部修改，请重新打开"));
    *token = {id, paths.first(), contents};
    return true;
}
bool MonitoringTemplateStore::saveEdited(MonitoringTemplate value,
    const MonitoringTemplateEditToken& token, QString* error) const {
    if (value.templateId != token.templateId || token.path.isEmpty())
        return fail(error, QStringLiteral("模板编辑身份不一致，未保存"));
    const auto paths = filePathsForId(token.templateId);
    QFile file(token.path);
    if (paths.size() != 1 || paths.first() != token.path
        || !file.open(QIODevice::ReadOnly) || file.readAll() != token.contents)
        return fail(error, QStringLiteral("模板已被外部修改、移动或删除；当前草稿已保留，请另存为或重新打开后合并"));
    file.close();
    value.name = value.name.trimmed();
    if (value.name.isEmpty()) return fail(error, QStringLiteral("模板名称不能为空"));
    QString lookupError;
    const auto conflicts=nameMatches(value.name,value.folder,value.templateId,&lookupError);
    if(!lookupError.isEmpty())return fail(error,lookupError);
    for(const auto& match:conflicts)if(match.sameFolder)return fail(error,QStringLiteral("已存在同名模板，请修改名称或选择更新已有模板。（%1 / %2）").arg(match.folder,match.name));
    if (!MonitoringProfileCodec::validate(value.profile, error)) return false;
    value.updatedAt = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    QJsonObject object = QJsonDocument::fromJson(token.contents).object();
    const QJsonObject edited = document(value);
    for (auto it = edited.constBegin(); it != edited.constEnd(); ++it) object.insert(it.key(), it.value());
    // Keep the original path during direct editing; QSaveFile preserves it on failure.
    return write(token.path, object, error);
}
bool MonitoringTemplateStore::exportFile(const QString& id, const QString& path, QString* error) const {
    MonitoringTemplate value;
    return load(id, &value, error) && write(path, document(value), error);
}
bool MonitoringTemplateStore::remove(const QString& id, QString* error) const {
    if (!validId(id)) return fail(error, QStringLiteral("模板 ID 无效"));
    const auto paths = filePathsForId(id);
    if (paths.isEmpty()) return fail(error, QStringLiteral("未找到模板：%1").arg(id));
    if (paths.size() != 1) return fail(error, QStringLiteral("模板 ID %1 对应多个文件，无法安全删除。")
        .arg(id));
    QFile file(paths.first());
    if (!file.remove()) return fail(error, file.errorString());
    if (error) error->clear();
    return true;
}
QStringList MonitoringTemplateStore::folders() const {
    QFile file(QDir(directory_).filePath(QStringLiteral("folders.json")));
    QStringList result{QStringLiteral("我的模板")};
    if (file.open(QIODevice::ReadOnly))
        for (const auto& value : QJsonDocument::fromJson(file.readAll()).object().value(QStringLiteral("folders")).toArray())
            if (!result.contains(value.toString()) && !value.toString().isEmpty()) result.append(value.toString());
    for (const auto& value : templates()) if (!value.folder.isEmpty() && !result.contains(value.folder)) result.append(value.folder);
    return result;
}
bool MonitoringTemplateStore::saveFolders(const QStringList& values, QString* error) const {
    if (!QDir().mkpath(directory_)) return fail(error, QStringLiteral("无法创建模板目录"));
    return write(QDir(directory_).filePath(QStringLiteral("folders.json")),
                 {{QStringLiteral("folders"), QJsonArray::fromStringList(values)}}, error);
}
bool MonitoringTemplateStore::addFolder(const QString& name, QString* error) const {
    QStringList values = folders();
    if (name.trimmed().isEmpty()) return fail(error, QStringLiteral("请输入文件夹名称"));
    if (!values.contains(name.trimmed())) values.append(name.trimmed());
    return saveFolders(values, error);
}
bool MonitoringTemplateStore::renameFolder(const QString& before, const QString& after, QString* error) const {
    if (after.trimmed().isEmpty() || (before != after && folders().contains(after)))
        return fail(error, QStringLiteral("文件夹名称为空或已存在"));
    for (auto value : templates()) if (value.folder == before) { value.folder = after; if (!save(value, error)) return false; }
    QStringList values = folders(); values.removeAll(before); if (!values.contains(after)) values.append(after);
    return saveFolders(values, error);
}
bool MonitoringTemplateStore::removeFolder(const QString& name, QString* error) const {
    for (auto value : templates()) if (value.folder == name) { value.folder = QStringLiteral("我的模板"); if (!save(value, error)) return false; }
    QStringList values = folders(); values.removeAll(name);
    return saveFolders(values, error);
}
