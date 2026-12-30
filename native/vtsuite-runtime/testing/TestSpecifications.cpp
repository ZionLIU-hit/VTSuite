#include "TestSpecifications.h"
#include "TestingRunner.h"
#include "RequestGuard.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QJsonDocument>
#include <QLockFile>
#include <QMap>
#include <QMessageAuthenticationCode>
#include <QProcess>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QTemporaryDir>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <functional>
#include <iterator>

namespace vtsuite {
namespace {
constexpr qint64 kJsonLimit = 32LL * 1024 * 1024;
constexpr qint64 kWorkbookLimit = 32LL * 1024 * 1024;
constexpr int kMaxSteps = 10000;
const QString kDraftExtension = ".vtspec.json";

QString uniqueId() {
  return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

QByteArray compact(const QJsonObject& value) {
  return QJsonDocument(value).toJson(QJsonDocument::Compact);
}

QString digest(const QJsonObject& value) {
  return QString::fromLatin1(QCryptographicHash::hash(compact(value), QCryptographicHash::Sha256).toHex());
}

QJsonValue withoutPhysicalIds(const QJsonValue& value) {
  if (value.isArray()) {
    QJsonArray result;
    for (const auto& entry : value.toArray()) result.append(withoutPhysicalIds(entry));
    return result;
  }
  if (value.isObject()) {
    auto result = value.toObject();
    result.remove("physical_step_id");
    for (auto it = result.begin(); it != result.end(); ++it) it.value() = withoutPhysicalIds(it.value());
    return result;
  }
  return value;
}

bool validDraftId(const QString& id) {
  static const QRegularExpression allowed("^[a-z0-9][a-z0-9_-]{0,95}$");
  return allowed.match(id).hasMatch();
}

QString checkedId(const QString& id) {
  require(validDraftId(id), "TEST_SPEC_ID_INVALID", "细则标识只能包含小写字母、数字、连字符和下划线。");
  return id;
}

QString modelRoot(const ResourceScope& scope) {
  const QFileInfo info(scope.rootPath);
  require(info.isAbsolute() && info.isDir() && !info.isSymLink() && !info.isJunction(),
    "ROOT_REQUIRED", "型号主目录不可用。");
  return info.canonicalFilePath();
}

QString childDirectory(const QString& root, const QString& part, bool create) {
  const auto path = QDir(root).filePath(part);
  QFileInfo info(path);
  require(!info.isSymLink() && !info.isJunction() && (!info.exists() || info.isDir()),
    "OUTSIDE_REGISTERED_SCOPE", "测试细则目录不能重定向。");
  if (!info.exists() && create) {
    require(QDir(root).mkdir(part) || QFileInfo(path).isDir(), "TEST_STORAGE_FAILED", "无法创建测试细则目录。");
    info.refresh();
    require(info.isDir() && !info.isSymLink() && !info.isJunction(),
      "OUTSIDE_REGISTERED_SCOPE", "测试细则目录不能重定向。");
  }
  return path;
}

QString directory(const ResourceScope& scope, const QStringList& parts, bool create = false) {
  auto root = modelRoot(scope);
  for (const auto& part : QStringList{".vtsuite", "testing"} + parts)
    root = childDirectory(root, part, create);
  return root;
}

// Editable specifications are project documents. Only private state such as
// publication snapshots, locks and transfer files belongs under .vtsuite.
QString draftDirectory(const ResourceScope& scope, bool create = false) {
  return childDirectory(modelRoot(scope), QStringLiteral("测试细则"), create);
}

QStringList normalizeFolderSegments(QString raw) {
  raw = raw.trimmed().replace('\\', '/');
  if (raw.isEmpty() || raw == "/") return {};
  const auto parts = raw.split('/', Qt::SkipEmptyParts);
  require(parts.size() <= 4, "TEST_FOLDER_INVALID", "测试细则分类层级不能超过 4 级。");
  static const QRegularExpression forbidden(R"([<>:"/\\|?*\x00-\x1F])");
  static const QRegularExpression deviceName(R"(^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$))",
    QRegularExpression::CaseInsensitiveOption);
  QStringList out;
  for (auto part : parts) {
    part = part.trimmed();
    require(!part.isEmpty() && part != "." && part != ".." && !part.startsWith('.')
      && !forbidden.match(part).hasMatch() && !deviceName.match(part).hasMatch()
      && !part.endsWith('.') && part.size() <= 64,
      "TEST_FOLDER_INVALID", "分类名称包含非法字符或无效路径。");
    out.append(part);
  }
  return out;
}

QString normalizeFolderPath(const QString& raw) {
  return normalizeFolderSegments(raw).join('/');
}

QString draftSubdirectory(const ResourceScope& scope, const QString& folder, bool create = false) {
  auto root = draftDirectory(scope, create);
  for (const auto& part : normalizeFolderSegments(folder))
    root = childDirectory(root, part, create);
  return root;
}

QStringList draftFolders(const ResourceScope& scope) {
  const auto base = draftDirectory(scope, false);
  if (!QFileInfo(base).isDir()) return {};
  QStringList result;
  std::function<void(const QString&, const QString&, int)> walk = [&](const QString& dirPath, const QString& prefix, int depth) {
    if (depth > 4) return;
    const QDir dir(dirPath);
    for (const auto& name : dir.entryList(QDir::Dirs | QDir::NoDotAndDotDot, QDir::Name)) {
      if (name.startsWith('.')) continue;
      const auto childPath = dir.filePath(name);
      const QFileInfo info(childPath);
      if (info.isSymLink() || info.isJunction()) continue;
      const auto rel = prefix.isEmpty() ? name : (prefix + "/" + name);
      result.append(rel);
      walk(childPath, rel, depth + 1);
    }
  };
  walk(base, {}, 1);
  result.sort(Qt::CaseInsensitive);
  return result;
}

QString revisionPath(const ResourceScope& scope, const QString& id, int revision, bool create = false) {
  require(revision > 0, "PUBLICATION_REVISION_REQUIRED", "请选择已发布版本。");
  return QDir(directory(scope, {"publications", checkedId(id)}, create)).filePath(QString("rev-%1.json").arg(revision));
}

QJsonObject readJson(const QString& path, const QString& missingCode, qint64 maxBytes = kJsonLimit) {
  QFileInfo info(path);
  require(!info.isSymLink() && !info.isJunction(), "OUTSIDE_REGISTERED_SCOPE", "测试细则文件不能重定向。");
  require(info.isFile(), missingCode, "测试细则或发布版本不存在。");
  QJsonParseError error;
  const auto content = QJsonDocument::fromJson(readBounded(path, maxBytes), &error);
  require(error.error == QJsonParseError::NoError && content.isObject(), "TEST_STORAGE_CORRUPT", "测试细则文件损坏。");
  return content.object();
}

void writeFile(const QString& path, const QByteArray& bytes) {
  const QFileInfo info(path);
  require(!info.isSymLink() && !info.isJunction(), "OUTSIDE_REGISTERED_SCOPE", "测试细则文件不能重定向。");
  QSaveFile file(path);
  require(file.open(QIODevice::WriteOnly), "TEST_STORAGE_FAILED", file.errorString());
  require(file.write(bytes) == bytes.size() && file.commit(), "TEST_STORAGE_FAILED", "无法完整保存测试细则文件。");
}

void writeJson(const QString& path, const QJsonObject& value) {
  const auto bytes = compact(value);
  require(bytes.size() <= kJsonLimit, "TEST_STORAGE_LIMIT", "测试细则内容超出存储上限。");
  writeFile(path, bytes);
}

void lockModel(QLockFile& lock) {
  require(lock.tryLock(0), "TEST_STORAGE_BUSY", "另一工位正在修改同一型号的测试细则，请刷新后重试。");
}

void versionMatches(const QJsonObject& draft, const QString& expected) {
  require(!expected.isEmpty() && draft.value("revision") == expected,
    "VERSION_CONFLICT", "细则草稿已变化，请刷新后核对修改。");
}

bool interruption(const RuntimeError& error) {
  return error.code == "REQUEST_CANCELLED" || error.code == "REQUEST_TIMEOUT";
}

QJsonObject scopedRequest(const QJsonObject& p, QJsonObject request = {}) {
  request["scope"] = p.value("scope");
  request["modelId"] = p.value("modelId");
  if (p.contains("deadlineUtcMs")) request["deadlineUtcMs"] = p.value("deadlineUtcMs");
  return request;
}

QJsonObject problem(const QString& code, const QString& message, const QString& step = {}, const QString& field = {}) {
  return {{"code", code}, {"message", message}, {"step_id", step}, {"field", field}};
}

QJsonObject draftSummary(const QJsonObject& draft, const QString& folder = {}) {
  QJsonObject result;
  for (const auto* key : {"specification_id", "name", "version", "model_id", "review_status", "revision", "updated_at_utc"})
    result[key] = draft.value(key);
  result["step_count"] = draft.value("steps").toArray().size();
  result["folder"] = folder;
  return result;
}

QJsonObject publicationSummary(const QJsonObject& publication) {
  QJsonObject result;
  for (const auto* key : {"specification_id", "publication_revision", "published_at_utc", "published_by",
                         "source_spec_sha256", "snapshot_sha256"})
    result[key] = publication.value(key);
  result["name"] = publication.value("specification").toObject().value("name");
  result["source_revision"] = publication.value("specification").toObject().value("revision");
  return result;
}

struct DraftFile {
  QString path;
  QString folder;
  QJsonObject content;
};

QList<DraftFile> draftFiles(const ResourceScope& scope, const QString& id = {}, QJsonArray* importFiles = nullptr) {
  static const QRegularExpression datedName(R"(_[0-9]{8}-[0-9]{6}_[A-F0-9]{8}$)");
  const auto current = draftDirectory(scope);
  QList<DraftFile> drafts;
  QSet<QString> seen, primaryIds;
  // Build list of (directoryPath, relativeFolder, isPrimary) to scan.
  QList<std::tuple<QString, QString, bool>> scanDirs;
  scanDirs.append({current, QString{}, true});
  for (const auto& rel : draftFolders(scope))
    scanDirs.append({draftSubdirectory(scope, rel, false), rel, true});
  scanDirs.append({directory(scope, {"drafts"}), QString{}, false});

  bool finishedPrimary = false;
  for (const auto& [dirPath, relFolder, isPrimary] : scanDirs) {
    if (!isPrimary && !finishedPrimary) {
      primaryIds = seen;
      finishedPrimary = true;
    }
    const QDir root(dirPath);
    for (const auto& entry : root.entryList({"*" + kDraftExtension}, QDir::Files, QDir::Time)) {
      RequestGuard::checkpoint();
      const auto stem = entry.chopped(kDraftExtension.size());
      const bool hasDatedName = datedName.match(stem).hasMatch();
      if (!id.isEmpty() && stem != id && !hasDatedName) continue;
      const auto path = root.filePath(entry);
      const auto listImport = [&] {
        if (importFiles) importFiles->append(relFolder.isEmpty() ? entry : relFolder + "/" + entry);
      };
      QJsonObject content;
      try {
        content = readJson(path, "TEST_SPEC_NOT_FOUND");
      } catch (const RuntimeError& error) {
        if (isPrimary && !hasDatedName && error.code == "TEST_STORAGE_CORRUPT") {
          listImport();
          continue;
        }
        if (id.isEmpty() || stem == id || interruption(error)) throw;
        continue;
      }
      const auto storedId = content.value("specification_id").toString();
      if (!id.isEmpty() && stem != id && storedId != id) continue;
      // A copied exchange file must go through preview and receive a new local ID.
      // Never treat its filename as an ID or edit the source in place.
      if (isPrimary && (!validDraftId(storedId) || (!hasDatedName && (storedId != stem
          || content.value("model_id") != scope.modelId || content.value("schema_version") != "2.0"
          || content.value("revision").toString().isEmpty())))) {
        listImport();
        continue;
      }
      checkedId(storedId);
      require((hasDatedName || storedId == stem) && (id.isEmpty() || storedId == id)
        && content.value("model_id") == scope.modelId && content.value("schema_version") == "2.0",
        "TEST_STORAGE_CORRUPT", "测试细则身份与型号目录不匹配。");
      if (seen.contains(storedId)) {
        require(!primaryIds.contains(storedId) && isPrimary, "TEST_STORAGE_CONFLICT",
          "存在重复的测试细则标识，请核对后保留一份：" + storedId);
        continue;
      }
      seen.insert(storedId);
      drafts.append({path, relFolder, content});
      if (!id.isEmpty()) break;
    }
    if (!id.isEmpty() && !drafts.isEmpty()) break;
  }
  return drafts;
}

// Keep the deletion check and expansion in sync, including legacy CALL fields.
QPair<QString, QJsonValue> callReference(const QJsonObject& step) {
  const auto payload = step.value("payload").toObject();
  const auto target = payload.value("specification_id").toString(payload.value("call_specification_id").toString(
    step.value("target_specification_id").toString()));
  auto version = payload.value("publication_revision");
  if (version.isUndefined()) version = payload.value("target_publication_revision");
  return {target, version};
}

void ensureDraftUnreferenced(const ResourceScope& scope, const QString& id) {
  for (const auto& entry : draftFiles(scope)) {
    if (entry.content.value("specification_id") == id) continue;
    for (const auto& value : entry.content.value("steps").toArray()) {
      const auto step = value.toObject();
      if (step.value("step_kind") != "CALL") continue;
      const auto [target, version] = callReference(step);
      // A pinned call resolves a frozen publication, not the draft being removed.
      require(target != id || version.toInt() > 0, "TEST_SPEC_IN_USE",
        "细则「" + entry.content.value("name").toString() + "」仍引用该草稿，请先移除引用或改用发布版本。");
    }
  }
}

DraftFile findDraft(const ResourceScope& scope, const QString& id) {
  return draftFiles(scope, checkedId(id)).value(0);
}

DraftFile requireDraft(const ResourceScope& scope, const QString& id) {
  auto draft = findDraft(scope, id);
  require(!draft.path.isEmpty(), "TEST_SPEC_NOT_FOUND", "测试细则或发布版本不存在。");
  return draft;
}

QJsonObject validatedDraft(const ResourceScope& scope, const QString& id) {
  return requireDraft(scope, id).content;
}

QJsonObject normalizeDraft(QJsonObject proposed, const ResourceScope& scope) {
  const auto id = proposed.value("specification_id").toString();
  proposed["specification_id"] = id.isEmpty() ? QString("spec-") + uniqueId() : checkedId(id);
  require(proposed.value("schema_version").toString("2.0") == "2.0",
    "TEST_SPEC_SCHEMA_UNSUPPORTED", "测试细则需要 2.0 版本数据格式。");
  const auto name = proposed.value("name").toString().trimmed();
  require(!name.isEmpty() && name.size() <= 240, "TEST_SPEC_NAME_REQUIRED", "请填写 1–240 个字符的细则名称。");
  require(!proposed.contains("model_id") || proposed.value("model_id") == scope.modelId,
    "MODEL_SCOPE_DENIED", "细则属于其他型号。");
  require(proposed.value("steps").isArray() && proposed.value("steps").toArray().size() <= kMaxSteps,
    "TEST_STEP_LIMIT", "每份细则最多包含 10000 步。");
  auto steps = proposed.value("steps").toArray();
  QSet<QString> ids;
  for (qsizetype i = 0; i < steps.size(); ++i) {
    require(steps[i].isObject(), "TEST_STEP_INVALID", "步骤必须是结构化对象。");
    auto step = steps[i].toObject();
    const auto id = step.value("step_id").toString("step-" + uniqueId());
    require(!id.trimmed().isEmpty() && id.size() <= 128 && !ids.contains(id),
      "TEST_STEP_ID_INVALID", "步骤标识为空或重复。");
    ids.insert(id);
    step["step_id"] = id;
    step["sequence"] = i + 1;
    steps[i] = step;
  }
  proposed["schema_version"] = "2.0";
  proposed["model_id"] = scope.modelId;
  proposed["name"] = name;
  proposed["version"] = proposed.value("version").toString("1.0");
  proposed["steps"] = steps;
  proposed.remove("published_revision");
  proposed["review_status"] = "DRAFT";
  proposed["revision"] = uniqueId();
  proposed["updated_at_utc"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
  return proposed;
}

QJsonObject payloadRequest(const QJsonObject& p, const QJsonObject& payload) {
  auto result = scopedRequest(p);
  const QHash<QString, QString> fields{
    {"protocol_resource_id", "protocolResourceId"}, {"command_id", "commandId"},
    {"bin_resource_id", "resourceId"}, {"artifact_id", "artifactId"},
    {"target_type", "targetType"}, {"interface_id", "interfaceId"}, {"firmware_resource_id", "firmwareResourceId"},
    {"firmware_version", "firmwareVersion"}, {"header_parameters", "headerParameters"},
    {"memory_writes", "operations"}, {"addresses", "addresses"}, {"byte_order", "byteOrder"},
    {"parameters", "parameters"}
  };
  for (auto it = fields.cbegin(); it != fields.cend(); ++it) {
    if (payload.contains(it.key())) result[it.value()] = payload.value(it.key());
    else if (payload.contains(it.value())) result[it.value()] = payload.value(it.value());
  }
  if (payload.contains("interface_name") || payload.contains("interfaceName") || result.contains("interfaceId"))
    require(!result.value("interfaceId").toString().trimmed().isEmpty() &&
            (!payload.contains("interfaceId") || payload.value("interfaceId") == result.value("interfaceId")),
            "INVALID_INTERFACE", "细则中的接口标识缺失或不一致，请重新选择。");
  if (!result.contains("resourceId") && payload.contains("resource_id"))
    result["resourceId"] = payload.value("resource_id");
  const auto source = payload.value("command_source").toString().trimmed().toLower();
  const bool protocol = source == "protocol_command";
  const bool bin = source == "bin" || source == "bin_artifact";
  const bool artifact = source == "artifact" || source == "command_artifact";
  const bool memory = source == "memory_write" || source == "firmware_memory" ||
    source == "firmware_memory_write" || source == "elf_memory_write";
  require(source.isEmpty() || protocol || bin || artifact || memory, "TEST_COMMAND_SOURCE_INVALID", "请选择支持的指令来源。");
  if (protocol || memory) {
    result.remove("resourceId");
    result.remove("artifactId");
  } else if (bin) {
    require(!result.value("resourceId").toString().isEmpty(), "TEST_COMMAND_SOURCE_INVALID", "请选择 BIN 文件。");
    if (payload.contains("scene_frame")) {
      const auto frame = payload.value("scene_frame").toObject();
      const int number = frame.value("number").toInt();
      require(number > 0 && number <= frame.value("total").toInt() && frame.value("sha256").toString().size() == 64,
              "TEST_SCENE_FRAME_INVALID", "场景帧标识或校验值无效，请重新转入。");
      result["expectedVersion"] = frame.value("sha256");
    }
    result.remove("artifactId");
  } else if (artifact) {
    require(!result.value("artifactId").toString().isEmpty(), "TEST_COMMAND_SOURCE_INVALID", "请选择指令制品。");
    result.remove("resourceId");
  }
  if ((!source.isEmpty() && !memory) || result.value("operations").toArray().isEmpty()) result.remove("operations");
  if ((!source.isEmpty() && !memory) || result.value("addresses").toArray().isEmpty()) result.remove("addresses");
  if (memory)
    require(result.contains("operations") || result.contains("addresses"), "TEST_MEMORY_WRITE_REQUIRED", "请至少添加一项内存写入。");
  return result;
}

QJsonArray criteriaAtoms(const QJsonObject& group) {
  auto result = group.value("atoms").toArray();
  if (result.isEmpty()) result = group.value("criteria").toArray();
  if (result.isEmpty() && (group.contains("expression") || group.contains("telemetry_ref"))) result.append(group);
  return result;
}

void appendChanges(QJsonArray& changes, const QString& path, const QJsonValue& before, const QJsonValue& after) {
  if (before == after) return;
  if (before.isObject() && after.isObject()) {
    const auto previous = before.toObject(), current = after.toObject();
    auto names = previous.keys();
    for (const auto& name : current.keys()) if (!previous.contains(name)) names.append(name);
    std::sort(names.begin(), names.end());
    for (const auto& name : names) appendChanges(changes, path + "/" + name, previous.value(name), current.value(name));
    return;
  }
  if (before.isArray() && after.isArray()) {
    const auto previous = before.toArray(), current = after.toArray();
    for (qsizetype i = 0; i < qMax(previous.size(), current.size()); ++i)
      appendChanges(changes, path + "/" + QString::number(i + 1),
        i < previous.size() ? previous.at(i) : QJsonValue(QJsonValue::Undefined),
        i < current.size() ? current.at(i) : QJsonValue(QJsonValue::Undefined));
    return;
  }
  changes.append(QJsonObject{{"path", path}, {"before", before.isUndefined() ? QJsonValue::Null : before},
    {"after", after.isUndefined() ? QJsonValue::Null : after}});
}

QJsonObject compareSpec(QJsonObject specification) {
  for (const auto* field : {"updated_at_utc", "review_status", "revision", "folder"}) specification.remove(field);
  return specification;
}

QString safeFilePart(QString value, const QString& fallback, qsizetype maximum) {
  static const QRegularExpression forbidden(R"([<>:"/\\|?*\x00-\x1F])");
  static const QRegularExpression deviceName(R"(^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$))",
    QRegularExpression::CaseInsensitiveOption);
  value = value.trimmed();
  value.replace(forbidden, "_");
  value = value.left(maximum);
  if (!value.isEmpty() && value.at(value.size() - 1).isHighSurrogate()) value.chop(1);
  while (value.endsWith('.') || value.endsWith(' ')) value.chop(1);
  if (value.isEmpty()) return fallback;
  if (deviceName.match(value).hasMatch()) value.prepend('_');
  return value;
}

QString draftChecksum(const QJsonObject& draft) {
  return digest(compareSpec(draft)).left(8).toUpper();
}

QString saveDraftFile(const ResourceScope& scope, const QJsonObject& draft, const QString& previousPath,
                      const QString& folder = {}) {
  auto clean = draft;
  clean.remove("folder");
  const auto checksum = draftChecksum(clean);
  const auto suffix = "_" + checksum + kDraftExtension;
  const QDir target(draftSubdirectory(scope, folder, true));
  const QFileInfo previous(previousPath);
  const bool sameContent = previousPath.endsWith(suffix);
  if (sameContent && previous.absolutePath() == target.absolutePath()) {
    writeJson(previousPath, clean);
    return previousPath;
  }
  const auto timestamp = QDateTime::fromString(clean.value("updated_at_utc").toString(), Qt::ISODateWithMs);
  const auto date = (timestamp.isValid() ? timestamp.toLocalTime() : QDateTime::currentDateTime())
    .toString("yyyyMMdd-HHmmss");
  // Keep the original date when moving an unchanged draft.
  const auto filename = sameContent ? previous.fileName()
    : safeFilePart(clean.value("name").toString(), "测试细则", 70) + "_" + date + suffix;
  const auto path = target.filePath(filename);
  require(!QFileInfo::exists(path), "TEST_STORAGE_CONFLICT", "同名测试细则文件已存在。");
  writeJson(path, clean);
  if (!previousPath.isEmpty() && !QFile::remove(previousPath)) {
    QFile::remove(path);
    throw RuntimeError("TEST_STORAGE_FAILED", "无法替换原测试细则文件。");
  }
  return path;
}

bool hasMonitoring(const QJsonObject& snapshot) {
  return !snapshot.value("profile").toObject().isEmpty()
    || !snapshot.value("profile_id").toString(snapshot.value("profileId").toString()).isEmpty()
    || !snapshot.value("step_scoped_guards").toArray().isEmpty();
}

void excelBridge(const QString& operation, const QString& input, const QString& output, const QString& sheet = {}) {
  const QDir application(QCoreApplication::applicationDirPath());
  const auto python = application.filePath("python/python.exe");
  const auto script = application.filePath("tools/word_bridge/testing_excel.py");
  require(QFileInfo::exists(python) && QFileInfo::exists(script), "DOCUMENT_RUNTIME_MISSING",
    "当前运行包缺少离线 Excel 处理依赖。");
  QProcess process;
  process.setProgram(python);
  process.setArguments({script, operation, "--input", input, "--output", output, "--sheet", sheet});
  process.start();
  require(process.waitForStarted(3000), "DOCUMENT_RUNTIME_FAILED", process.errorString());
  QElapsedTimer timer;
  timer.start();
  try {
    while (!process.waitForFinished(50)) {
      RequestGuard::checkpoint();
      require(timer.elapsed() < 45000, "TEST_WORKBOOK_TIMEOUT", "读取或生成 Excel 超过 45 秒，请分批处理。");
    }
  } catch (...) {
    process.kill();
    process.waitForFinished();
    throw;
  }
  require(process.exitStatus() == QProcess::NormalExit && process.exitCode() == 0,
    "TEST_WORKBOOK_INVALID", QString::fromUtf8(process.readAllStandardError()).trimmed().left(1200));
}

QString cell(const QJsonArray& row, int index) {
  return index < 0 || index >= row.size() ? QString{} : row[index].toString().trimmed();
}

QString headerText(QString value) {
  value = value.normalized(QString::NormalizationForm_KC).toLower();
  value.remove(QRegularExpression(R"([\s/*()（）:：]+)"));
  return value;
}

QString heading(const QString& raw) {
  const auto label = headerText(raw);
  if (label == "关键字" || label == "keyword" || label == "关键字类型") return "keyword";
  if (label == "序号" || label == "步骤") return "sequence";
  if (label.contains("工作程序内容") || label.contains("测试工作内容") || label.contains("测试内容") || label == "操作内容"
      || label == "测试步骤" || label == "说明" || label == "description") return "description";
  if (label.contains("指令或参数") || label.contains("指令参数") || label.contains("遥控指令")
      || label == "指令" || label == "指令代号" || label == "command") return "command";
  if (label.contains("判读要求") || label == "判读" || label == "判读条件" || label == "预期结果" || label == "判据"
      || label == "检查要求" || label == "condition") return "condition";
  if (label == "标志" || label == "标记" || label == "mark") return "mark";
  if (label.contains("期望执行时间") || label == "执行时间" || label == "expected") return "expected";
  if (label.contains("超时") || label == "timeout") return "timeout";
  if (label.contains("阶段") || label == "phase") return "phase";
  if (label.contains("动作") || label == "action") return "action";
  if (label == "参数" || label.contains("参数代号") || label.contains("遥测参数") || label == "parameter") return "parameter";
  if (label.contains("参考值") || label == "reference") return "reference";
  if (label.contains("范围值") || label == "范围" || label.contains("公差") || label == "range") return "range";
  return {};
}

struct SheetLayout {
  QString name;
  QString format;
  QJsonArray rows;
  QHash<QString, int> columns;
  int headerIndex = -1;
};

SheetLayout sheetLayout(const QJsonObject& sheet) {
  SheetLayout layout{sheet.value("sheet").toString(), {}, sheet.value("rows").toArray(), {}, -1};
  for (int line = 0; line < qMin<qsizetype>(20, layout.rows.size()); ++line) {
    const auto values = layout.rows[line].toObject().value("cells").toArray();
    QHash<QString, int> columns;
    for (int column = 0; column < values.size(); ++column) {
      const auto name = heading(cell(values, column));
      if (!name.isEmpty() && !columns.contains(name)) columns.insert(name, column);
    }
    if (columns.contains("parameter") && columns.contains("reference") && columns.contains("range")) {
      layout.format = "FLIGHT";
    } else if (columns.contains("description") && (columns.contains("command") || columns.contains("condition"))) {
      layout.format = columns.value("mark", 4) > 4 || values.size() > 7 || columns.contains("sequence") ? "DMS_11" : "DMS_7";
    } else {
      continue;
    }
    layout.columns = columns;
    layout.headerIndex = line;
    break;
  }
  return layout;
}

QStringList tokens(const QString& text) {
  static const QRegularExpression pattern(R"((?<![A-Za-z0-9_])(?:[A-Za-z_][A-Za-z0-9_]*\.)*([A-Za-z][A-Za-z0-9_-]*)(?![A-Za-z0-9_]))");
  auto iterator = pattern.globalMatch(text);
  QStringList found;
  while (iterator.hasNext()) {
    const auto code = iterator.next().captured(1).toUpper();
    if (!found.contains(code)) found.append(code);
  }
  return found;
}

QJsonObject timing(QString text) {
  auto anchor = QString("PREVIOUS_STEP");
  text = text.trimmed().normalized(QString::NormalizationForm_KC);
  if (text.isEmpty()) return {{"mode", "IMMEDIATE"}, {"anchor", "TEST_STARTED"}, {"delay_ms", 0}};
  const auto upper = text.toUpper();
  if (upper.startsWith("T0:")) { anchor = "ANCHOR_T0"; text = text.mid(3); }
  if (upper.startsWith("F:")) { anchor = "ANCHOR_F0"; text = text.mid(2); }
  if (upper.startsWith("F0:")) { anchor = "ANCHOR_F0"; text = text.mid(3); }
  bool ok = false;
  const auto seconds = text.toDouble(&ok);
  if (!ok || !std::isfinite(seconds) || seconds < 0 || seconds > 604800) return {};
  return {{"mode", "DELAY"}, {"anchor", anchor}, {"delay_ms", qRound64(seconds * 1000)}};
}

QJsonObject flightCriterion(QString ref, QString reference, const QString& range) {
  ref = ref.trimmed().replace(QChar(0x3002), '.');
  if (ref.endsWith(".value", Qt::CaseInsensitive)) ref.chop(6);
  if (ref.isEmpty() || reference.isEmpty()) return {};
  reference = reference.trimmed().normalized(QString::NormalizationForm_KC);
  const QList<QPair<QString, QString>> operators{{"大于或等于", ">="}, {"小于或等于", "<="}, {"大于等于", ">="},
    {"小于等于", "<="}, {"不等于", "!="}, {"大于", ">"}, {"小于", "<"}, {"等于", "="}, {"≥", ">="}, {"≤", "<="},
    {">=", ">="}, {"<=", "<="}, {"!=", "!="}, {"==", "="}, {">", ">"}, {"<", "<"}, {"=", "="}};
  QString op = "=";
  for (const auto& entry : operators) {
    if (!reference.startsWith(entry.first)) continue;
    op = entry.second;
    reference = reference.mid(entry.first.size()).trimmed();
    break;
  }
  const QHash<QString, QString> canonical{{"=", "equal"}, {"!=", "not_equal"}, {">", "greater"},
    {">=", "greater_equal"}, {"<", "less"}, {"<=", "less_equal"}};
  QJsonObject criterion{{"telemetry_ref", ref}, {"kind", "STRUCTURED"}, {"op", canonical.value(op)}, {"value_source", "ENGINEERING"}};
  static const QRegularExpression hex(R"(^0[xX][0-9A-Fa-f]{1,16}$)");
  if (hex.match(reference).hasMatch()) {
    criterion["value"] = reference;
    criterion["value_source"] = "RAW";
  } else {
    bool ok = false;
    const auto number = reference.toDouble(&ok);
    if (!ok || !std::isfinite(number)) return {};
    criterion["value"] = number;
  }
  if (!range.isEmpty() && op == "=" && criterion.value("value_source") == "ENGINEERING") {
    auto text = range.normalized(QString::NormalizationForm_KC).trimmed();
    if (text.startsWith(QChar(0x00b1))) text.remove(0, 1);
    bool ok = false;
    const auto tolerance = text.toDouble(&ok);
    if (!ok || !std::isfinite(tolerance) || tolerance < 0) return {};
    criterion["op"] = "approximately_equal";
    criterion["absolute_tolerance"] = tolerance;
    criterion["tolerance_mode"] = "absolute";
  }
  return criterion;
}

QString expressionFrom(const QJsonObject& atom) {
  if (atom.contains("expression")) return atom.value("expression").toString();
  const auto ref = atom.value("telemetry_ref").toString();
  const auto value = atom.value("value");
  const auto text = value.isString() ? value.toString() : QString::number(value.toDouble(), 'g', 16);
  auto op = atom.value("op").toString();
  if (op == "approximately_equal")
    return QString("abs(%1 - %2) <= %3").arg(ref, text, QString::number(atom.value("absolute_tolerance").toDouble(), 'g', 16));
  const QHash<QString, QString> symbolic{{"=", "=="}, {"equal", "=="}, {"not_equal", "!="},
    {"greater", ">"}, {"greater_equal", ">="}, {"less", "<"}, {"less_equal", "<="}};
  op = symbolic.value(op, op);
  return QString("%1%2 %3 %4").arg(ref, atom.value("value_source") == "RAW" ? ".raw" : ".value", op, text);
}
}

TestSpecifications::TestSpecifications(TcService& tc, TmService& tm, QString operatorSecret)
  : tc_(tc), tm_(tm), operatorSecret_(std::move(operatorSecret)) {}

QJsonObject TestSpecifications::saveDraft(QJsonObject proposed, const QString& expectedRevision, const ResourceScope& scope) {
  const bool hasExplicitFolder = proposed.contains("folder");
  const auto explicitFolder = hasExplicitFolder ? normalizeFolderPath(proposed.value("folder").toString()) : QString{};
  proposed.remove("folder");
  auto draft = normalizeDraft(std::move(proposed), scope);
  QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
  lockModel(lock);
  const auto previous = findDraft(scope, draft.value("specification_id").toString());
  if (!previous.path.isEmpty()) versionMatches(previous.content, expectedRevision);
  else require(expectedRevision.isEmpty(), "VERSION_CONFLICT", "原细则已删除，请另存为新细则。");
  const auto targetFolder = hasExplicitFolder ? explicitFolder : previous.folder;
  saveDraftFile(scope, draft, previous.path, targetFolder);
  if (!targetFolder.isEmpty()) draft["folder"] = targetFolder;
  return draft;
}

QJsonObject TestSpecifications::publication(const ResourceScope& scope, const QJsonObject& p) const {
  const auto id = p.value("specificationId").toString();
  const auto revision = p.value("publicationRevision").toInt();
  auto snapshot = readJson(revisionPath(scope, id, revision), "PUBLICATION_NOT_FOUND");
  const auto hash = snapshot.take("snapshot_sha256").toString();
  const auto specification = snapshot.value("specification").toObject();
  const auto source = snapshot.value("source_specification").isObject()
    ? snapshot.value("source_specification").toObject() : specification;
  require(!hash.isEmpty() && hash == digest(snapshot) && snapshot.value("specification_id") == id
    && snapshot.value("publication_revision") == revision && specification.value("model_id") == scope.modelId
    && specification.value("specification_id") == id && source.value("model_id") == scope.modelId
    && source.value("specification_id") == id && snapshot.value("source_spec_sha256") == digest(source),
    "PUBLICATION_INTEGRITY_FAILED", "已发布细则校验失败，请恢复原发布文件。");
  snapshot["snapshot_sha256"] = hash;
  return snapshot;
}

// Rebuild only linked command data. Historical records keep their captured
// publication, while launch grants bind to this exact resolved snapshot.
QJsonObject TestSpecifications::currentPublication(const ResourceScope& scope, const QJsonObject& p) {
  auto snapshot = publication(scope, p);
  auto steps = snapshot.value("frozen_steps").toArray();
  auto layouts = snapshot.value("review_layouts").toObject();
  auto byCommand = layouts.value("byCommand").toObject(), maps = layouts.value("maps").toObject();
  QSet<QString> hashes;
  QJsonArray updates;
  auto refresh = [&](QJsonObject& group) {
    auto commands = group.value("compiled_commands").toArray();
    for (qsizetype i = 0; i < commands.size(); ++i) {
      const auto original = commands.at(i).toObject();
      auto dep = original.value("dependency").toObject();
      if (!dep.value("bin_resource_id").toString().isEmpty()) {
        RequestGuard::checkpoint();
        auto command = tc_.refreshTestingBin(scope, original);
        if (command != original) {
          const auto physical = command.value("physical_step_id").toString();
          const auto key = "linked:" + physical;
          maps[key] = command.take("review_layout");
          byCommand[physical] = key;
          commands[i] = command;
          dep = command.value("dependency").toObject();
          updates.append(physical);
        }
      }
      const auto hash = dep.value("bin_sha256").toString();
      if (!hash.isEmpty()) hashes.insert(hash);
    }
    if (!commands.isEmpty()) group["compiled_commands"] = commands;
  };
  for (qsizetype i = 0; i < steps.size(); ++i) {
    auto step = steps.at(i).toObject();
    refresh(step);
    auto branches = step.value("compiled_branches").toArray();
    QSet<QString> firstFrames, firstPayloads;
    for (qsizetype j = 0; j < branches.size(); ++j) {
      auto branch = branches.at(j).toObject();
      refresh(branch);
      branches[j] = branch;
      const auto first = branch.value("compiled_commands").toArray().at(0).toObject();
      if (first.isEmpty()) continue;
      const auto wire = first.value("wire_hex").toString(), payload = first.value("command_payload_hex").toString();
      require(!firstFrames.contains(wire) && !firstPayloads.contains(payload), "TEST_BRANCH_HEX_AMBIGUOUS",
              "关联 BIN 更新后无法区分条件分支，请核对首条指令。");
      firstFrames.insert(wire);
      firstPayloads.insert(payload);
    }
    if (!branches.isEmpty()) step["compiled_branches"] = branches;
    steps[i] = step;
  }
  if (updates.isEmpty()) return snapshot;
  auto sorted = hashes.values();
  std::sort(sorted.begin(), sorted.end());
  auto dependencies = snapshot.value("dependency_fingerprint").toObject();
  dependencies["bin_sha256s"] = QJsonArray::fromStringList(sorted);
  snapshot["dependency_fingerprint"] = dependencies;
  snapshot["frozen_steps"] = steps;
  snapshot["review_layouts"] = QJsonObject{{"byCommand", byCommand}, {"maps", maps}};
  snapshot["linked_bin_updates"] = updates;
  snapshot["published_snapshot_sha256"] = snapshot.take("snapshot_sha256");
  snapshot["snapshot_sha256"] = digest(snapshot);
  return snapshot;
}

QJsonArray TestSpecifications::publicationList(const ResourceScope& scope, const QString& id) const {
  if (id.isEmpty()) {
    QJsonArray all;
    const auto root = QDir(directory(scope, {"publications"}));
    for (const auto& entry : root.entryList(QDir::Dirs | QDir::NoDotAndDotDot | QDir::NoSymLinks))
      for (const auto& revision : publicationList(scope, entry)) all.append(revision);
    return all;
  }
  const auto files = QDir(directory(scope, {"publications", checkedId(id)})).entryList({"rev-*.json"}, QDir::Files);
  QList<int> revisions;
  for (const auto& file : files) {
    const auto revision = file.mid(4, file.size() - 9).toInt();
    if (revision > 0) revisions.append(revision);
  }
  std::sort(revisions.begin(), revisions.end(), std::greater<int>());
  QJsonArray entries;
  for (const auto revision : revisions) {
    RequestGuard::checkpoint();
    entries.append(publicationSummary(publication(scope, {{"specificationId", id}, {"publicationRevision", revision}})));
  }
  return entries;
}

QJsonArray TestSpecifications::commands(const QJsonObject& payload, const QJsonObject& p,
                                        const ResourceScope& scope, const QString& physicalPrefix) {
  QJsonArray frozen;
  if (!payload.value("physical_commands").toArray().isEmpty()) {
    for (const auto& entry : payload.value("physical_commands").toArray()) {
      require(entry.isObject() && entry.toObject().value("physical_commands").toArray().isEmpty(),
        "TEST_PHYSICAL_COMMAND_INVALID", "物理指令列表只能包含单层指令。");
      auto physical = entry.toObject();
      if (!physical.contains("interface_id") && !physical.contains("interfaceId")) {
        for (const auto* key : {"interface_id", "interfaceId", "interface_name"})
          if (payload.contains(key)) physical[key] = payload.value(key);
      }
      for (const auto& command : commands(physical, p, scope, physicalPrefix + QString("-physical-%1").arg(frozen.size())))
        frozen.append(command);
    }
    return frozen;
  }
  auto request = payloadRequest(p, payload);
  if (payload.contains("special_command")) {
    const auto special = payload.value("special_command").toObject();
    const auto kind = special.value("kind").toString();
    const bool injection = kind == "parameter_injection";
    require(payload.value("command_source") == "protocol_command" && (injection || kind == "telemetry_replacement"),
            "TEST_COMMAND_SOURCE_INVALID", "专用指令来源无效，请重新选择。");
    auto probe = request;
    probe["fieldLimit"] = 1;
    const auto metadata = tc_.call("tc.command.describe", probe).value("definition").toObject().value("metadata").toObject();
    require(metadata.value(kind).toBool(), "TEST_COMMAND_SOURCE_INVALID", "指令类型与协议不一致，请重新选择。");
    const auto entries = special.value(injection ? "items" : "rows").toArray();
    const auto data = request.value("parameters").toObject().value(injection ? "参数注入数据" : "遥测替换数据").toString();
    require(!entries.isEmpty() && !data.isEmpty(), "TEST_SPECIAL_COMMAND_INCOMPLETE",
            injection ? "请选择注入参数并填写有效的值。" : "请填写有效的遥测替换条目。");
    if (!injection)
      require(entries.size() <= 255 && data.size() == 4 + entries.size() * 24 && data.startsWith("E3")
              && data.mid(2, 2).toInt(nullptr, 16) == entries.size(), "TEST_SPECIAL_COMMAND_INCOMPLETE", "遥测替换条数与数据不一致。");
  }
  if (request.contains("operations") || request.contains("addresses")) {
    require(!request.contains("operations") || !request.contains("addresses"), "TEST_MEMORY_WRITE_INVALID",
      "请选择符号写入或地址写入，不能在同一条指令中混用。");
    if (!request.contains("addresses")) {
      const auto firmware = tc_.call("tc.firmware.describe", request);
      request["firmwareResourceId"] = firmware.value("resourceId");
      request["firmwareVersion"] = firmware.value("version");
    }
    const auto firmwareId = request.value("firmwareResourceId").toString();
    const auto firmwareVersion = request.value("firmwareVersion").toString();
    request["limit"] = 20;
    for (;;) {
      const auto generated = tc_.call("tc.memory.write.preview", request);
      for (const auto& physical : generated.value("previews").toArray()) {
        const auto item = physical.toObject();
        auto encode = request;
        encode["commandId"] = item.value("commandId");
        encode["parameters"] = item.value("parameters");
        auto command = tc_.previewForTesting(encode);
        command["physical_step_id"] = physicalPrefix + QString("#cmd-%1").arg(frozen.size());
        if (!firmwareId.isEmpty()) {
          auto dependency = command.value("dependency").toObject();
          dependency["firmware_resource_id"] = firmwareId;
          dependency["firmware_sha256"] = firmwareVersion;
          command["dependency"] = dependency;
        }
        frozen.append(command);
      }
      const auto offset = generated.value("nextOffset");
      if (!offset.isDouble()) break;
      require(offset.toInt() > request.value("offset").toInt(), "TEST_MEMORY_PREVIEW_FAILED", "无法读取完整的内存修改指令。");
      request["offset"] = offset;
    }
    if (!firmwareId.isEmpty())
      require(fileVersion(scope.resolve(firmwareId), 512LL * 1024 * 1024) == firmwareVersion,
        "FIRMWARE_CHANGED", "内存修改预编码期间固件已改变。");
  } else {
    auto command = tc_.previewForTesting(request);
    if (payload.contains("scene_frame"))
      require(command.value("semantics") == "full_datagram"
              && (request.contains("targetType") ? command.value("target_type") == request.value("targetType")
                  : request.contains("interfaceId") && command.value("interface_snapshot").toObject().value("interfaceId") == request.value("interfaceId"))
              && command.value("wire_sha256") == payload.value("scene_frame").toObject().value("sha256"),
              "TEST_SCENE_FRAME_CHANGED", "场景帧的报文内容或接口已变化，请重新转入。");
    command["physical_step_id"] = physicalPrefix + "#cmd-0";
    frozen.append(command);
  }
  require(!frozen.isEmpty(), "TEST_COMMAND_REQUIRED", "此步骤未生成可固化的物理指令。");
  return frozen;
}

QJsonObject TestSpecifications::preflight(const QJsonObject& draft, const QJsonObject& p, const ResourceScope& scope) {
  QJsonArray errors, warnings, frozen;
  QJsonObject referenceBindings, protocolDependencies, interfaceRevisions, monitoring;
  QSet<QString> firmwareHashes, binHashes;
  QString tmProtocolHash, tmProtocolId;
  QJsonArray steps, calledSpecifications;
  QHash<QString, QJsonObject> pinnedSteps;
  QHash<QString, QJsonObject> draftTargets, publicationTargets;
  QHash<QString, QString> callEnds;
  QList<QJsonObject> pinnedTelemetry;
  QSet<QString> expandedIds;
  using Expand = std::function<void(const QJsonObject&, const QString&, QStringList, const QJsonObject&)>;
  const Expand expand = [&](const QJsonObject& specification, const QString& parent, QStringList stack,
                            const QJsonObject& snapshot) {
    RequestGuard::checkpoint();
    const auto specificationId = specification.value("specification_id").toString();
    require(!stack.contains(specificationId), "TEST_CALL_CYCLE",
      "测试细则调用形成环：" + (stack + QStringList{specificationId}).join(" → "));
    require(stack.size() <= 32, "TEST_CALL_DEPTH_LIMIT", "测试细则调用深度不能超过 32 层。");
    stack.append(specificationId);
    const auto sourceSteps = specification.value("steps").toArray();
    require(steps.size() + sourceSteps.size() <= kMaxSteps, "TEST_STEP_LIMIT", "展开调用后的步骤数不能超过 10000。");
    QHash<QString, QString> ids;
    QHash<QString, QJsonObject> publishedSteps;
    for (const auto& entry : snapshot.value("frozen_steps").toArray()) {
      const auto step = entry.toObject();
      publishedSteps.insert(step.value("step_id").toString(), step);
    }
    for (const auto& entry : sourceSteps) {
      const auto oldId = entry.toObject().value("step_id").toString();
      const auto newId = parent.isEmpty() ? oldId : QString("call-")
        + digest({{"parent", parent}, {"step_id", oldId}}).left(32);
      ids.insert(oldId, newId);
    }
    for (const auto& entry : sourceSteps) {
      RequestGuard::checkpoint();
      if (yield_) yield_();
      auto step = entry.toObject();
      const auto oldId = step.value("step_id").toString(), id = ids.value(oldId);
      const auto kind = step.value("step_kind").toString();
      const auto payload = step.value("payload").toObject();
      require(steps.size() < kMaxSteps && !expandedIds.contains(id), "TEST_STEP_LIMIT",
        "展开后的步骤超出 10000，或包含重复步骤标识。");
      expandedIds.insert(id);
      if (!parent.isEmpty()) {
        step["source_step_id"] = oldId;
        step["call_step_id"] = parent;
        step["step_id"] = id;
        const auto dispatch = step.value("dispatch").toObject();
        if (dispatch.value("anchor") == "TEST_STARTED" && dispatch.value("delay_ms").toInteger() > 0)
          errors.append(problem("TEST_CALL_RELATIVE_TIME_INVALID",
            "被调用步骤的正延时不能相对细则启动，请换用上一步、T0 或 F0。", id, "dispatch"));
      }
      step["sequence"] = steps.size() + 1;
      if (kind == "JUMP") {
        const auto target = step.value("target_step_id").toString(payload.value("target_step_id").toString());
        step["target_step_id"] = ids.value(target);
      }
      if (kind == "CALL") {
        const auto [target, version] = callReference(step);
        step["step_kind"] = "TEXT";
        step["expanded_call"] = QJsonObject{{"specification_id", target},
          {"publication_revision", version.isUndefined() ? QJsonValue::Null : version}};
        step.remove("payload");
        step.remove("expectation");
        steps.append(step);
        try {
          require(entry.toObject().value("expectation").toObject().isEmpty(), "TEST_CALL_EXPECTATION_INVALID",
            "调用步骤的判据应写在被调用细则中。");
          checkedId(target);
          require(!stack.contains(target), "TEST_CALL_CYCLE",
            "测试细则调用形成环：" + (stack + QStringList{target}).join(" → "));
          require(version.isUndefined() || version.isNull() || version.toInt() > 0, "PUBLICATION_REVISION_REQUIRED",
            "被调用细则的发布版本必须是正整数。");
          const auto number = version.toInt();
          QJsonObject destination, pinned;
          int nestedDepth = 0;
          QJsonArray transitive;
          if (number > 0) {
            const auto key = target + "#" + QString::number(number);
            if (!publicationTargets.contains(key))
              publicationTargets.insert(key, currentPublication(scope, {{"specificationId", target}, {"publicationRevision", number}}));
            pinned = publicationTargets.value(key);
            destination = pinned.value("specification").toObject();
            const auto prior = pinned.value("dependency_fingerprint").toObject();
            transitive = prior.value("called_specifications").toArray();
            for (const auto& dependency : transitive) {
              const auto linked = dependency.toObject().value("specification_id").toString();
              require(!stack.contains(linked), "TEST_CALL_CYCLE", "被调用发布版本含指向上级细则的调用。");
            }
            nestedDepth = prior.value("call_depth").toInt();
            require(stack.size() + nestedDepth <= 32,
              "TEST_CALL_DEPTH_LIMIT", "测试细则调用深度不能超过 32 层。");
            if (!prior.value("tm_protocol_sha256").toString().isEmpty()) pinnedTelemetry.append(prior);
          } else {
            if (!draftTargets.contains(target)) draftTargets.insert(target, validatedDraft(scope, target));
            destination = draftTargets.value(target);
          }
          const auto childMonitoring = pinned.value("monitoring_snapshot").toObject();
          const auto sourceMonitoring = destination.value("monitoring_snapshot").toObject();
          require(!hasMonitoring(childMonitoring) && !hasMonitoring(sourceMonitoring)
              && !destination.value("telemetry_interruption_warning").toObject().value("enabled").toBool(),
            "TEST_CALL_MONITORING_INCOMPATIBLE", "请将被调用细则的过程监视和遥测中断规则配置到主细则。");
          require(!destination.value("steps").toArray().isEmpty(), "TEST_CALL_EMPTY", "被调用细则没有可执行步骤。");
          calledSpecifications.append(QJsonObject{{"specification_id", target},
            {"publication_revision", number}, {"call_step_id", id}, {"depth", stack.size() + nestedDepth},
            {"sha256", number > 0 ? pinned.value("snapshot_sha256").toString() : digest(destination)}});
          for (const auto& dependency : transitive) {
            auto priorCall = dependency.toObject();
            priorCall["depth"] = stack.size() + priorCall.value("depth").toInt();
            calledSpecifications.append(priorCall);
          }
          expand(destination, id, stack, pinned);
          callEnds[id] = steps.last().toObject().value("step_id").toString();
        } catch (const RuntimeError& error) {
          if (interruption(error)) throw;
          errors.append(problem(error.code, error.message, id, "payload"));
        }
      } else {
        steps.append(step);
        if (publishedSteps.contains(oldId)) pinnedSteps.insert(id, publishedSteps.value(oldId));
      }
    }
  };
  try {
    expand(draft, {}, {}, {});
  } catch (const RuntimeError& error) {
    if (interruption(error)) throw;
    errors.append(problem(error.code, error.message));
  }
  // Empty-spec validation runs after monitoring_snapshot resolution so
  // monitor-only specifications (0 steps + >=1 enabled monitor rule) are valid.

  // Presentation data must not change frozen command equality, including
  // pinned sub-specifications published before field colouring was available.
  // Share repeated layouts and bound their aggregate size independently of HEX.
  QJsonObject byCommand, layouts;
  QHash<QByteArray, QString> layoutIds;
  qsizetype layoutBudget = 2 * 1024 * 1024;
  auto trackCommands = [&](QJsonArray& output) {
    for (qsizetype i = 0; i < output.size(); ++i) {
      auto command = output.at(i).toObject();
      const auto layout = command.take("review_layout").toObject();
      output[i] = command;
      const auto physicalId = command.value("physical_step_id").toString();
      if (!layout.isEmpty() && layoutBudget > 0 && !physicalId.isEmpty()) {
        const auto bytes = compact(layout);
        const auto hash = QCryptographicHash::hash(bytes, QCryptographicHash::Sha256);
        auto key = layoutIds.value(hash);
        const auto cost = physicalId.toUtf8().size() + 20 + (key.isEmpty() ? bytes.size() + 12 : 0);
        if (cost <= layoutBudget) {
          if (key.isEmpty()) {
            key = QString::number(layoutIds.size());
            layoutIds.insert(hash, key);
            layouts[key] = layout;
          }
          byCommand[physicalId] = key;
          layoutBudget -= cost;
        }
      }
      const auto dependency = command.value("dependency").toObject();
      const auto protocol = dependency.value("protocol_resource_id").toString();
      if (!protocol.isEmpty()) protocolDependencies[protocol] = dependency.value("protocol_sha256");
      const auto bin = dependency.value("bin_sha256").toString();
      const auto firmware = dependency.value("firmware_sha256").toString();
      if (!bin.isEmpty()) binHashes.insert(bin);
      if (!firmware.isEmpty()) firmwareHashes.insert(firmware);
      const auto target = command.value("interface_snapshot").toObject().value("interfaceId").toString(command.value("target_type").toString());
      const auto revision = command.value("interface_snapshot").toObject().value("revision");
      if (!target.isEmpty()) interfaceRevisions[target] = revision;
    }
  };
  auto trackTelemetry = [&](const QJsonObject& check) {
    const auto protocol = check.value("resourceId").toString(check.value("protocolResourceId").toString());
    const auto version = check.value("protocolVersion").toString();
    require((tmProtocolHash.isEmpty() || version.isEmpty() || tmProtocolHash == version)
      && (tmProtocolId.isEmpty() || protocol.isEmpty() || tmProtocolId == protocol),
      "TEST_TM_CHANGED", "预检期间生效遥测协议已改变，请重新预检。");
    if (!version.isEmpty()) tmProtocolHash = version;
    if (!protocol.isEmpty()) tmProtocolId = protocol;
  };
  auto checkCriterion = [&](const QJsonObject& criterion, const QString& id, const QString& field) {
    if (criterion.isEmpty()) return;
    try {
      const auto check = tm_.call("tm.testing.validate", scopedRequest(p, {{"criterion", criterion}}));
      if (!check.value("valid").toBool()) {
        errors.append(problem("TEST_CRITERION_INVALID", check.value("error").toString("遥测判据无效。"), id, field));
        return;
      }
      trackTelemetry(check);
      const auto compiled = check.value("compiled");
      referenceBindings[id + "/" + field] = compiled.isUndefined() ? check.value("references") : compiled;
    } catch (const RuntimeError& error) {
      if (interruption(error)) throw;
      errors.append(problem(error.code, error.message, id, field));
    }
  };
  auto checkExpectation = [&](const QJsonObject& expectation, const QString& id, const QString& field, bool validateTiming = true) {
    if (expectation.isEmpty()) return;
    if (validateTiming && !TestingRunner::validExpectationTiming(expectation))
      errors.append(problem("TEST_EXPECTATION_TIME_INVALID",
        "结果判读时间必须是非负整数毫秒。等待上限为 0 表示不限时，否则不能短于持续满足时间。", id, field));
    if ((expectation.contains("atoms") && !expectation.value("atoms").isArray()) ||
        (expectation.contains("criteria") && !expectation.value("criteria").isArray()))
      errors.append(problem("TEST_CRITERION_INVALID", "判据组应包含判据列表。", id, field));
    const auto atoms = criteriaAtoms(expectation);
    const auto logic = expectation.value("logic").toString("AND");
    if (logic != "AND" && logic != "OR")
      errors.append(problem("TEST_EXPECTATION_LOGIC_INVALID", "判据组的逻辑关系必须为 AND 或 OR。", id, field));
    for (qsizetype i = 0; i < atoms.size(); ++i) {
      const auto atom = atoms[i].toObject();
      if (atom.isEmpty()) errors.append(problem("TEST_CRITERION_INVALID", "判据不能为空。", id, field));
      else checkCriterion(atom, id, field + "/" + QString::number(i + 1));
    }
  };

  QHash<QString, qsizetype> order;
  for (qsizetype index = 0; index < steps.size(); ++index)
    order.insert(steps[index].toObject().value("step_id").toString(), index);
  QList<QPair<qsizetype, qsizetype>> jumps;
  qsizetype nextReachable = 0;
  bool t0OnMainPath = false;
  bool t0Seen = false;
  QHash<QString, int> phaseOrder;
  const auto draftPhases = draft.value("phases").toArray();
  bool hasPhaseConditions = false;
  QHash<QString,QString> lastSibling;
  int priorStepPhase = -1;
  for (qsizetype pi = 0; pi < draftPhases.size(); ++pi) {
    const auto ph = draftPhases.at(pi).toObject();
    const auto pid = ph.value("phase_id").toString().trimmed();
    if (pid.isEmpty() || phaseOrder.contains(pid)) {
      errors.append(problem("TEST_PHASE_ID_INVALID", "阶段标识为空或重复。", {}, "phases"));
      continue;
    }
    phaseOrder.insert(pid, int(pi));
    const auto parentId = ph.value("parent_phase_id").toString().trimmed();
    if (!parentId.isEmpty() && (!phaseOrder.contains(parentId) || parentId == pid)) {
      errors.append(problem("TEST_PHASE_PARENT_INVALID", "子阶段所属的父阶段无效或顺序错误。", {}, "phases"));
    }
    if (ph.value("name").toString().trimmed().isEmpty())
      errors.append(problem("TEST_PHASE_NAME_REQUIRED","请填写阶段名称。",{}, "phases"));
    const auto previous = lastSibling.value(parentId);
    if (previous == "PARENT_EXIT" || previous == "SESSION_END")
      errors.append(problem("TEST_PHASE_UNREACHABLE","前一阶段一直持续到父阶段或测试结束，后续同级阶段无法进入。",{}, "phases"));
    lastSibling[parentId] = ph.value("exit").toObject().value("mode").toString();

    for (const auto* side : {"enter", "exit"}) {
      const auto boundary = ph.value(side).toObject();
      if (boundary.isEmpty()) continue;
      const auto bMode = boundary.value("mode").toString();
      const bool entering = QLatin1StringView(side) == "enter";
      if (bMode != "CONDITION" && (entering ? bMode != "IMMEDIATE" && bMode != "AFTER_PREVIOUS"
          : bMode != "DURATION" && bMode != "STEPS_COMPLETED" && bMode != "NEXT_PHASE" &&
            !(bMode == "PARENT_EXIT" && !parentId.isEmpty()) && !(bMode == "SESSION_END" && parentId.isEmpty())))
        errors.append(problem("TEST_PHASE_BOUNDARY_INVALID","阶段进入或结束方式无效。",{}, "phases"));
      if (bMode == "CONDITION") {
        hasPhaseConditions = true;
        if (criteriaAtoms(boundary).isEmpty())
          errors.append(problem("TEST_PHASE_CRITERION_REQUIRED",
            QStringLiteral("阶段「%1」的%2条件尚未配置判据。").arg(ph.value("name").toString(pid),
              QLatin1StringView(side) == "enter" ? QStringLiteral("进入") : QStringLiteral("退出")), {}, "phases"));
        const auto timeout = boundary.value("timeout_ms").toInteger(0);
        const auto stable = boundary.value("stable_for_ms").toInteger(0);
        if (timeout > 0 && stable > timeout)
          errors.append(problem("TEST_PHASE_TIME_INVALID", "连续满足时长不能超过阶段等待上限。", {}, "phases"));
        if (timeout < 0 || stable < 0)
          errors.append(problem("TEST_PHASE_TIME_INVALID", "阶段条件的等待时限与防抖时长不能为负数。", {}, "phases"));
        const auto ageVal = boundary.value("max_age_ms");
        if (!ageVal.isUndefined() && !ageVal.isNull() && ageVal.toInteger(-1) < 1)
          errors.append(problem("TEST_PHASE_TIME_INVALID", "阶段条件数据有效期必须是正整数毫秒。", {}, "phases"));
        checkExpectation(boundary, pid, QStringLiteral("phase/") + QLatin1StringView(side), false);
      } else if (bMode == "DURATION") {
        hasPhaseConditions = true;
        if (boundary.value("duration_ms").toInteger(0) <= 0)
          errors.append(problem("TEST_PHASE_TIME_INVALID",
            QStringLiteral("阶段「%1」的持续时长必须大于 0。").arg(ph.value("name").toString(pid)), {}, "phases"));
      }
    }
  }

  for (qsizetype index = 0; index < steps.size(); ++index) {
    RequestGuard::checkpoint();
    if (yield_) yield_();
    const auto step = steps[index].toObject();
    const auto id = step.value("step_id").toString();
    const auto kind = step.value("step_kind").toString();
    const auto dispatch = step.value("dispatch").toObject();
    const auto payload = step.value("payload").toObject();
    const auto expectation = step.value("expectation").toObject();
    const bool followsMainPath = index == nextReachable;
    if (followsMainPath) ++nextReachable;
    if (kind == "JUMP") {
      const auto target = step.value("target_step_id").toString();
      const auto indexOfTarget = order.value(target, -1);
      if (indexOfTarget <= index) {
        errors.append(problem("TEST_CONTROL_FLOW_INVALID", "跳转目标必须是本细则中在当前位置之后的步骤。", id, "target_step_id"));
      } else {
        jumps.append({index, indexOfTarget});
        if (followsMainPath) nextReachable = indexOfTarget;
      }
    }
    if (dispatch.value("anchor") == "ANCHOR_T0" && (!t0Seen || (followsMainPath && !t0OnMainPath)))
      warnings.append(problem("TEST_T0_PRESET_REQUIRED", "本步骤之前没有建立 T0，本次运行需预置 T0。", id, "dispatch"));
    const auto anchor = dispatch.value("anchor").toString("TEST_STARTED");
    if (anchor != "TEST_STARTED" && anchor != "PREVIOUS_STEP" && anchor != "STEP_STARTED"
        && anchor != "ANCHOR_T0" && anchor != "ANCHOR_F0" && anchor != "ANCHOR_PHASE")
      errors.append(problem("TEST_DISPATCH_ANCHOR_INVALID", "无法识别时间锚点。", id, "dispatch"));
    const auto owner = step.value("phase_id").toString().trimmed();
    if (!owner.isEmpty()) {
      if (!phaseOrder.contains(owner) || phaseOrder.value(owner) < priorStepPhase)
        errors.append(problem("TEST_STEP_PHASE_INVALID","步骤所属阶段不存在或与阶段顺序不一致。",id,"phase_id"));
      priorStepPhase = phaseOrder.value(owner);
    }
    if (anchor == "ANCHOR_PHASE") {
      const auto stepPhaseId = step.value("phase_id").toString().trimmed();
      if (stepPhaseId.isEmpty() || !phaseOrder.contains(stepPhaseId))
        errors.append(problem("TEST_DISPATCH_ANCHOR_INVALID", "使用“本阶段开始”时间锚点前，请将步骤归入有效阶段。", id, "dispatch"));
    }
    const auto dispatchMode = dispatch.value("mode").toString("IMMEDIATE");
    if (dispatchMode != "IMMEDIATE" && dispatchMode != "DELAY" && dispatchMode != "CONDITION")
      errors.append(problem("TEST_DISPATCH_MODE_INVALID", "请选择立即、延时或条件触发。", id, "dispatch"));
    if (step.value("establishes_anchor") == "T0") {
      if (t0Seen) errors.append(problem("TEST_T0_DUPLICATED", "细则包含多个 T0 建立点，请指定唯一的 T0。", id));
      t0Seen = true;
      t0OnMainPath = t0OnMainPath || followsMainPath;
    }
    if (dispatch.value("delay_ms").toDouble() < 0 || dispatch.value("after_condition_delay_ms").toDouble() < 0)
      errors.append(problem("TEST_DISPATCH_TIME_INVALID", "触发延时不能为负数。", id, "dispatch"));
    checkExpectation(expectation, id, "expectation");
    if (kind == "TEXT" && step.value("import_needs_resolution").toBool())
      warnings.append(problem("TEST_IMPORT_REVIEW_REQUIRED", "此导入行仍为说明，请确认是否需要补全指令或判据。", id));
    if (kind == "VERDICT" && criteriaAtoms(expectation).isEmpty())
      errors.append(problem("TEST_EXPECTATION_REQUIRED", "判读步骤至少需要一条预期判据。", id, "expectation"));
    const auto dispatchCriteria = dispatch.value("criteria_group").toObject();
    const auto triggerLimit = dispatch.value("timeout_ms");
    if ((dispatchMode == "CONDITION" || !criteriaAtoms(dispatchCriteria).isEmpty()) &&
        !triggerLimit.isUndefined() && !triggerLimit.isNull() && triggerLimit.toInteger(-1) < 0)
      errors.append(problem("TEST_DISPATCH_TIME_INVALID", "触发条件等待上限必须是非负整数毫秒。", id, "dispatch"));
    if (dispatchMode == "CONDITION" || !criteriaAtoms(dispatchCriteria).isEmpty()) {
      const auto stableVal = dispatchCriteria.value("stable_for_ms");
      if (!stableVal.isUndefined() && !stableVal.isNull() && stableVal.toInteger(-1) < 0)
        errors.append(problem("TEST_DISPATCH_TIME_INVALID", "触发条件连续满足时长必须是非负整数毫秒。", id, "dispatch"));
      else if (triggerLimit.toInteger(0) > 0 && triggerLimit.toInteger(0) < stableVal.toInteger(0))
        errors.append(problem("TEST_DISPATCH_TIME_INVALID", "触发条件等待上限不能短于连续满足时长。", id, "dispatch"));
      const auto ageVal = dispatchCriteria.value("max_age_ms");
      if (!ageVal.isUndefined() && !ageVal.isNull() && ageVal.toInteger(-1) < 1)
        errors.append(problem("TEST_DISPATCH_TIME_INVALID", "触发条件数据有效期必须是正整数毫秒。", id, "dispatch"));
    }
    if (dispatchMode == "CONDITION" && criteriaAtoms(dispatchCriteria).isEmpty())
      errors.append(problem("TEST_DISPATCH_CRITERION_REQUIRED", "条件触发需要填写判发条件。", id, "dispatch"));
    checkExpectation(dispatchCriteria, id, "dispatch", false);

    QJsonArray compiledCommands, compiledBranches;
    if (kind == "BRANCH" || kind == "CONDITIONAL_SINGLE" ||
        (kind == "COMMAND" && payload.value("dispatch_mode") == "CONDITIONAL_SINGLE")) {
      auto branches = payload.value("conditional_branches").toArray();
      if (branches.isEmpty()) branches = step.value("conditional_branches").toArray();
      if (branches.isEmpty()) errors.append(problem("TEST_BRANCH_REQUIRED", "单选分支至少需要一条分支。", id, "payload"));
      QSet<QString> ids, branchHex;
      for (qsizetype i = 0; i < branches.size(); ++i) {
        const auto branch = branches[i].toObject();
        const auto branchId = branch.value("branch_id").toString(QString("branch-%1").arg(i + 1));
        if (branchId.isEmpty() || ids.contains(branchId))
          errors.append(problem("TEST_BRANCH_ID_DUPLICATE", "分支标识为空或重复。", id, branchId));
        ids.insert(branchId);
        auto criteria = branch.value("criteria_group").toObject();
        if (criteria.isEmpty()) criteria = branch.value("dispatch").toObject().value("criteria_group").toObject();
        if (criteriaAtoms(criteria).isEmpty())
          errors.append(problem("TEST_BRANCH_CRITERION_REQUIRED", "单选分支至少需要一条触发判据。", id, branchId));
        const auto branchStable = criteria.value("stable_for_ms");
        if (!branchStable.isUndefined() && !branchStable.isNull() && branchStable.toInteger(-1) < 0)
          errors.append(problem("TEST_DISPATCH_TIME_INVALID", "分支触发连续满足时长必须是非负整数毫秒。", id, branchId));
        const auto branchAge = criteria.value("max_age_ms");
        if (!branchAge.isUndefined() && !branchAge.isNull() && branchAge.toInteger(-1) < 1)
          errors.append(problem("TEST_DISPATCH_TIME_INVALID", "分支触发数据有效期必须是正整数毫秒。", id, branchId));
        checkExpectation(criteria, id, branchId + "/criteria_group", false);
        const auto branchExpectation = branch.value("expectation").toObject();
        checkExpectation(branchExpectation, id, branchId + "/expectation");
        try {
          auto branchPayload = branch.value("payload").toObject();
          if (branchPayload.isEmpty()) branchPayload = branch;
          auto physical = commands(branchPayload, p, scope, id + "#" + branchId);
          if (!physical.isEmpty()) {
            const auto first = physical.first().toObject();
            const auto wire = first.value("wire_hex").toString();
            const auto content = first.value("command_payload_hex").toString();
            if (branchHex.contains(wire) || branchHex.contains(content))
              errors.append(problem("TEST_BRANCH_HEX_AMBIGUOUS", "多个分支的首条指令字节一致，伴随判读无法区分。", id, branchId));
            branchHex.insert(wire);
            branchHex.insert(content);
          }
          trackCommands(physical);
          compiledBranches.append(QJsonObject{{"branch_id", branchId}, {"criteria_group", criteria},
            {"expectation", branchExpectation}, {"compiled_commands", physical}});
        } catch (const RuntimeError& error) {
          if (interruption(error)) throw;
          errors.append(problem(error.code, error.message, id, branchId));
        }
      }
    } else if (kind == "COMMAND") {
      try {
        compiledCommands = commands(payload, p, scope, id);
        trackCommands(compiledCommands);
      } catch (const RuntimeError& error) {
        if (interruption(error)) throw;
        errors.append(problem(error.code, error.message, id, "payload"));
      }
    } else if (kind != "VERDICT" && kind != "TEXT" && kind != "JUMP") {
      errors.append(problem("TEST_STEP_KIND_INVALID", "请选用支持的测试步型。", id, "step_kind"));
    }
    if (pinnedSteps.contains(id)) {
      const auto immutable = pinnedSteps.value(id);
      if (withoutPhysicalIds(immutable.value("compiled_commands")) != withoutPhysicalIds(compiledCommands)
          || withoutPhysicalIds(immutable.value("compiled_branches")) != withoutPhysicalIds(compiledBranches))
        errors.append(problem("TEST_CALL_FINGERPRINT_CHANGED", "当前资源与被调用发布版本的固化指令不一致。", id, "payload"));
    }
    frozen.append(QJsonObject{{"step_id", id}, {"compiled_commands", compiledCommands}, {"compiled_branches", compiledBranches}});
  }

  const auto monitor = draft.value("monitoring_snapshot").toObject();
  const auto profile = monitor.value("profile").toObject();
  const auto profileId = monitor.value("profile_id").toString(monitor.value("profileId").toString());
  if (!profile.isEmpty() || !profileId.isEmpty()) {
    try {
      const auto result = profile.isEmpty() ? tm_.call("tm.monitor.get", scopedRequest(p, {{"profileId", profileId}}))
        : tm_.call("tm.monitor.validate", scopedRequest(p, {{"profile", profile}}));
      trackTelemetry(tm_.call("tm.testing.checkpoint", scopedRequest(p)));
      const auto validation = result.value("validation").toObject();
      for (const auto& error : validation.value("errors").toArray())
        errors.append(problem("TEST_MONITORING_INVALID", error.toString(), {}, "monitoring_snapshot"));
      for (const auto& warning : validation.value("warnings").toArray())
        warnings.append(problem("TEST_MONITORING_WARNING", warning.toString(), {}, "monitoring_snapshot"));
      monitoring["profile"] = result.value("profile");
    } catch (const RuntimeError& error) {
      if (interruption(error)) throw;
      errors.append(problem(error.code, error.message, {}, "monitoring_snapshot"));
    }
  }
  auto guards = monitor.value("step_scoped_guards").toArray();
  QHash<QString, QMap<int, int>> ruleIntervals;
  QSet<QString> enabledRuleIds, allRuleIds, conditionEndRules;
  const auto groups = monitoring.value("profile").toObject().value("groups").toArray();
  for (const auto& group : groups)
    for (const auto& rule : group.toObject().value("rules").toArray()) {
      const auto definition = rule.toObject();
      allRuleIds.insert(definition.value("rule_id").toString());
      const auto end = definition.value("judgement_interval").toObject().value("end").toObject();
      if (end.value("type") == "CONDITION" && !end.value("criteria").toArray().isEmpty())
        conditionEndRules.insert(definition.value("rule_id").toString());
      if (definition.value("enabled").toBool())
        enabledRuleIds.insert(definition.value("rule_id").toString(definition.value("ruleId").toString()));
    }
  if (steps.isEmpty() && enabledRuleIds.isEmpty() && !hasPhaseConditions)
    errors.append(problem("TEST_EMPTY", "请至少添加一个测试步骤或启用一条过程监视规则。"));
  const auto phaseBindings = monitor.value("phaseBindings").toObject();
  if (!phaseBindings.isEmpty()) {
    for (auto it = phaseBindings.constBegin(); it != phaseBindings.constEnd(); ++it) {
      const auto binding = it.value().toObject();
      const auto startPid = binding.value("phase_id").toString().trimmed();
      const auto mode = binding.value("end_mode").toString("PHASE_END");
      if (!allRuleIds.contains(it.key()) || (mode != "PHASE_END" && mode != "DURATION" && mode != "SESSION_END" && mode != "UNTIL_PHASE_END" && mode != "CONDITION")
          || (mode == "CONDITION" && !conditionEndRules.contains(it.key()))
          || (mode == "DURATION" && binding.value("duration_ms").toInteger() <= 0) || binding.value("start_delay_ms").toInteger() < 0)
        errors.append(problem("TEST_PHASE_RULE_INVALID","阶段监视的规则、延迟或结束方式无效。",{}, "monitoring_snapshot"));
      if (startPid.isEmpty() || !phaseOrder.contains(startPid)) {
        errors.append(problem("TEST_MONITORING_PHASE_INVALID", "阶段监视规则绑定的起始阶段不存在。", {}, "monitoring_snapshot"));
        continue;
      }
      if (binding.value("end_mode").toString() == "UNTIL_PHASE_END") {
        const auto untilPid = binding.value("until_phase_id").toString().trimmed();
        if (untilPid.isEmpty() || !phaseOrder.contains(untilPid) || phaseOrder.value(untilPid) <= phaseOrder.value(startPid))
          errors.append(problem("TEST_MONITORING_PHASE_ORDER_INVALID", "跨阶段监视必须选择后续阶段。", {}, "monitoring_snapshot"));
      }
    }
    monitoring["phaseBindings"] = phaseBindings;
  }
  if (!draftPhases.isEmpty()) monitoring["phases"] = draftPhases;
  const auto sources = monitor.value("sourceByRule").toObject();
  if (!sources.isEmpty()) monitoring["sourceByRule"] = sources;
  for (qsizetype i = 0; i < guards.size(); ++i) {
    auto guard = guards[i].toObject();
    const auto start = guard.value("start_step_id").toString(), configuredEnd = guard.value("end_step_id").toString();
    const auto end = callEnds.value(configuredEnd, configuredEnd);
    const auto ruleId = guard.value("rule_id").toString();
    if (phaseBindings.contains(ruleId))
      errors.append(problem("TEST_PHASE_GUARD_CONFLICT","同一规则不能同时绑定阶段和步骤区间。",{}, "monitoring_snapshot"));
    guard["end_step_id"] = end;
    guards[i] = guard;
    if (!order.contains(start) || !order.contains(end) || order.value(start) > order.value(end))
      errors.append(problem("TEST_MONITORING_INTERVAL_INVALID", "过程监视的起止步骤不存在或顺序错误。", start, "monitoring_snapshot"));
    else {
      const auto startIndex = order.value(start), endIndex = order.value(end);
      auto& intervals = ruleIntervals[ruleId];
      const auto next = intervals.lowerBound(startIndex);
      if ((next != intervals.end() && next.key() <= endIndex)
          || (next != intervals.begin() && std::prev(next).value() >= startIndex)) {
        errors.append(problem("TEST_MONITORING_INTERVAL_OVERLAP", "同一监视准则的阶段区间不能重叠。", start, "monitoring_snapshot"));
      } else {
        intervals.insert(startIndex, endIndex);
      }
      for (const auto& [from, to] : jumps) {
        const bool skipsStart = from < startIndex && startIndex < to && to <= endIndex;
        const bool skipsEnd = startIndex <= from && from < endIndex && endIndex < to;
        if (skipsStart || skipsEnd)
          errors.append(problem("TEST_MONITORING_JUMP_CONFLICT", "跳转会越过过程监视的开始或结束步骤。", start, "monitoring_snapshot"));
      }
    }
    if (ruleId.isEmpty() || !enabledRuleIds.contains(ruleId))
      errors.append(problem("TEST_MONITORING_RULE_INVALID", "阶段监视所选准则不存在或尚未启用。", start, "monitoring_snapshot"));
    const auto action = guard.value("violation_action").toString("ALARM");
    if (action != "ALARM" && action != "ABORT_TEST")
      errors.append(problem("TEST_MONITORING_ACTION_INVALID", "过程监视动作需要选择告警或急停。", start, "monitoring_snapshot"));
  }
  if (!guards.isEmpty()) monitoring["step_scoped_guards"] = guards;
  // Keep presentation choices alongside the frozen rules, outside the monitoring evaluator.
  const auto reports = monitor.value("reportByRule").toObject();
  if (!reports.isEmpty()) monitoring["reportByRule"] = reports;
  for (const auto& fingerprint : pinnedTelemetry)
    if (fingerprint.value("tm_protocol_sha256") != tmProtocolHash || fingerprint.value("tm_protocol_resource_id") != tmProtocolId)
      errors.append(problem("TEST_CALL_TELEMETRY_CHANGED", "当前遥测协议与被调用发布版本的遥测指纹不一致。"));

  QJsonArray tcHashes, firmware, bins;
  for (const auto& key : protocolDependencies.keys()) tcHashes.append(protocolDependencies.value(key));
  auto sorted = [](const QSet<QString>& values) {
    auto list = values.values();
    std::sort(list.begin(), list.end());
    return list;
  };
  for (const auto& hash : sorted(firmwareHashes)) firmware.append(hash);
  for (const auto& hash : sorted(binHashes)) bins.append(hash);
  QJsonObject dependencies{{"tc_protocol_sha256", tcHashes.size() == 1 ? tcHashes.first() : QJsonValue(tcHashes)},
    {"tc_protocols", protocolDependencies}, {"tm_protocol_sha256", tmProtocolHash},
    {"tm_protocol_resource_id", tmProtocolId}, {"firmware_sha256s", firmware}, {"bin_sha256s", bins},
    {"interface_revisions", interfaceRevisions}};
  int maxCallDepth = 0;
  for (const auto& call : calledSpecifications) maxCallDepth = qMax(maxCallDepth, call.toObject().value("depth").toInt());
  dependencies["called_specifications"] = calledSpecifications;
  dependencies["call_depth"] = maxCallDepth;
  QJsonObject result{{"errors", errors}, {"warnings", warnings}, {"frozen_steps", frozen},
    {"source_spec_sha256", digest(draft)}, {"dependency_fingerprint", dependencies}, {"compiled_formula_asts", referenceBindings},
    {"monitoring_snapshot", monitoring}, {"expanded_steps", steps}};
  if (!layouts.isEmpty())
    result["review_layouts"] = QJsonObject{{"byCommand", byCommand}, {"maps", layouts}};
  result["hash"] = digest(result);
  return result;
}

QJsonObject TestSpecifications::call(const QString& method, const QJsonObject& incoming, const ResourceScope& scope) {
  auto p = incoming;
  if (p.contains("testPayloadId")) {
    const auto id = p.take("testPayloadId").toString();
    static const QRegularExpression transferId("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$");
    require(transferId.match(id).hasMatch(), "TEST_TRANSFER_INVALID", "测试细则临时载荷标识无效。");
    const auto path = QDir(directory(scope, {"transfers"})).filePath(id + ".json");
    const auto transfer = readJson(path, "TEST_TRANSFER_MISSING", 48LL * 1024 * 1024);
    require(transfer.value("modelId") == scope.modelId && transfer.value("method") == method,
      "TEST_TRANSFER_INVALID", "测试细则临时载荷与型号或操作不一致。");
    const auto payload = transfer.value("payload").toObject();
    if (method == "test.spec.saveDraft" || method == "test.import.recheck")
      p["specification"] = payload.value("specification");
    else if (method == "test.import.preview")
      for (const auto* key : {"fileName", "bytesBase64"}) p[key] = payload.value(key);
    else throw RuntimeError("TEST_TRANSFER_INVALID", "当前操作不接受临时载荷。");
  }
  if (method.startsWith("test.import.")) return import(method, p, scope);
  const auto id = p.value("specificationId").toString();
  const auto expected = p.value("expectedRevision").toString();
  if (method == "test.spec.validateCriterion") {
    const auto criterion = p.value("criterion").toObject();
    require(!criterion.isEmpty(), "TEST_CRITERION_REQUIRED", "请填写需要校验的判据。");
    try {
      return tm_.call("tm.testing.validate", scopedRequest(p, {{"criterion", criterion}}));
    } catch (const RuntimeError& error) {
      if (interruption(error)) throw;
      return {{"status", "OK"}, {"valid", false}, {"error", error.message}, {"references", QJsonArray{}}};
    }
  }
  if (method == "test.spec.saveDraft") {
    auto specObj = p.value("specification").toObject();
    if (p.contains("folder") && !specObj.contains("folder")) specObj["folder"] = p.value("folder");
    return {{"status", "OK"}, {"specification", saveDraft(specObj, expected, scope)}};
  }
  if (method == "test.spec.list") {
    QJsonArray drafts, folders, importFiles;
    for (const auto& entry : draftFiles(scope, {}, &importFiles)) drafts.append(draftSummary(entry.content, entry.folder));
    for (const auto& rel : draftFolders(scope)) folders.append(rel);
    return {{"status", "OK"}, {"specifications", drafts}, {"folders", folders}, {"importFiles", importFiles}};
  }
  if (method == "test.spec.readImport") {
    const auto relative = p.value("file").toString();
    const auto name = relative.section('/', -1);
    require(name.endsWith(kDraftExtension, Qt::CaseInsensitive) && !name.contains('\\') && !name.contains(':'),
      "TEST_IMPORT_INVALID", "请选择测试细则目录中的 .vtspec.json 文件。");
    const auto folder = relative.left(relative.size() - name.size());
    const auto path = QDir(draftSubdirectory(scope, folder)).filePath(name);
    return {{"status", "OK"}, {"document", readJson(path, "TEST_SPEC_NOT_FOUND")}};
  }
  if (method == "test.spec.folder.create") {
    const auto rel = normalizeFolderPath(p.value("folder").toString());
    require(!rel.isEmpty(), "TEST_FOLDER_INVALID", "请输入分类名称。");
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    draftSubdirectory(scope, rel, true);
    QJsonArray folders;
    for (const auto& item : draftFolders(scope)) folders.append(item);
    return {{"status", "OK"}, {"folder", rel}, {"folders", folders}};
  }
  if (method == "test.spec.folder.rename") {
    const auto fromRel = normalizeFolderPath(p.value("folder").toString());
    const auto toRel = normalizeFolderPath(p.value("newFolder").toString());
    require(!fromRel.isEmpty() && !toRel.isEmpty(), "TEST_FOLDER_INVALID", "请提供有效的原分类名称和新分类名称。");
    require(fromRel != toRel, "TEST_FOLDER_INVALID", "新分类名称与原分类相同。");
    require(!toRel.startsWith(fromRel + "/"), "TEST_FOLDER_INVALID", "不能将分类移动到自身子目录中。");
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    const auto fromPath = draftSubdirectory(scope, fromRel, false);
    const auto toPath = draftSubdirectory(scope, toRel, false);
    require(QFileInfo(fromPath).isDir(), "TEST_FOLDER_NOT_FOUND", "原分类不存在。");
    require(!QFileInfo::exists(toPath), "TEST_STORAGE_CONFLICT", "目标分类已存在。");
    const auto toParts = normalizeFolderSegments(toRel);
    if (toParts.size() > 1) draftSubdirectory(scope, toParts.mid(0, toParts.size() - 1).join('/'), true);
    require(QDir().rename(fromPath, toPath), "TEST_STORAGE_FAILED", "无法重命名测试细则分类。");
    QJsonArray folders;
    for (const auto& item : draftFolders(scope)) folders.append(item);
    return {{"status", "OK"}, {"folder", toRel}, {"folders", folders}};
  }
  if (method == "test.spec.folder.remove") {
    const auto rel = normalizeFolderPath(p.value("folder").toString());
    require(!rel.isEmpty(), "TEST_FOLDER_INVALID", "不能删除根目录。");
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    const auto path = draftSubdirectory(scope, rel, false);
    require(QFileInfo(path).isDir(), "TEST_FOLDER_NOT_FOUND", "分类不存在。");
    const QDir dir(path);
    require(dir.entryList(QDir::NoDotAndDotDot | QDir::AllEntries | QDir::Hidden).isEmpty(),
      "TEST_FOLDER_NOT_EMPTY", "该分类下仍有细则或子分类，请先移出或删除后再移除分类。");
    require(QDir().rmdir(path), "TEST_STORAGE_FAILED", "无法删除测试细则分类。");
    QJsonArray folders;
    for (const auto& item : draftFolders(scope)) folders.append(item);
    return {{"status", "OK"}, {"deleted", true}, {"folders", folders}};
  }
  if (method == "test.spec.move") {
    const auto targetFolder = normalizeFolderPath(p.value("folder").toString());
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    const auto existing = requireDraft(scope, id);
    if (existing.folder != targetFolder) {
      saveDraftFile(scope, existing.content, existing.path, targetFolder);
    }
    auto result = existing.content;
    if (!targetFolder.isEmpty()) result["folder"] = targetFolder;
    return {{"status", "OK"}, {"specification", result}, {"folder", targetFolder}};
  }
  if (method == "test.spec.duplicate") {
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    const auto existing = requireDraft(scope, id);
    const auto targetFolder = p.contains("folder") ? normalizeFolderPath(p.value("folder").toString()) : existing.folder;
    auto copy = existing.content;
    copy["specification_id"] = uniqueId();
    const auto requestedName = p.value("name").toString().trimmed();
    copy["name"] = requestedName.isEmpty() ? (existing.content.value("name").toString("测试细则") + " - 副本") : requestedName;
    copy["review_status"] = "DRAFT";
    copy["revision"] = uniqueId();
    copy["updated_at_utc"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    saveDraftFile(scope, copy, {}, targetFolder);
    if (!targetFolder.isEmpty()) copy["folder"] = targetFolder;
    return {{"status", "OK"}, {"specification", copy}, {"folder", targetFolder}};
  }
  if (method == "test.publish.delete") {
    require(scope.actor.value("kind") == "ui", "HUMAN_APPROVAL_REQUIRED", "请从版本管理中确认删除。");
    const int revision = p.value("publicationRevision").toInt();
    const auto fingerprint = p.value("expectedSnapshotSha256").toString();
    require(revision > 0 && !fingerprint.isEmpty(), "INVALID_ARGUMENT", "请选择要删除的发布版本。");
    checkedId(id);
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    // Validate the stored snapshot, never a live rendering of linked commands.
    const auto snapshot = publication(scope, p);
    require(snapshot.value("snapshot_sha256") == fingerprint, "VERSION_CONFLICT", "该版本已变化，请刷新后重新核对。");
    require(publicationList(scope, id).at(0).toObject().value("publication_revision").toInt() > revision,
      "PUBLICATION_LATEST", "最新版不能删除，请先发布新的版本。");
    // A published caller contains its expanded steps and a completed run archives
    // its own snapshot. Only drafts with a pinned CALL still resolve this file.
    for (const auto& entry : draftFiles(scope)) {
      for (const auto& value : entry.content.value("steps").toArray()) {
        const auto step = value.toObject();
        if (step.value("step_kind") != "CALL") continue;
        const auto [target, version] = callReference(step);
        require(target != id || version.toInt() != revision, "PUBLICATION_REFERENCED",
          "细则「" + entry.content.value("name").toString() + "」指定调用该版本，请先修改引用。");
      }
    }
    const auto queueLock = TestingRunner::guardPublicationRemoval(scope, id, revision);
    RequestGuard::checkpoint();
    require(QFile::remove(revisionPath(scope, id, revision)), "TEST_STORAGE_FAILED", "无法删除该发布版本，请检查文件权限。");
    return {{"status", "OK"}, {"deleted", true}, {"specificationId", id}, {"publicationRevision", revision}};
  }
  if (method == "test.publish.get") return {{"status", "OK"}, {"publication", currentPublication(scope, p)}};
  if (method == "test.publish.list") return {{"status", "OK"}, {"publications", publicationList(scope, id)}};
  if (method == "test.spec.get") {
    const auto found = requireDraft(scope, id);
    auto spec = found.content;
    if (!found.folder.isEmpty()) spec["folder"] = found.folder;
    return {{"status", "OK"}, {"specification", spec}};
  }
  if (method == "test.spec.delete" || method == "test.spec.submitReview") {
    QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
    lockModel(lock);
    const auto existing = requireDraft(scope, id);
    auto draft = existing.content;
    versionMatches(draft, expected);
    if (method == "test.spec.delete") {
      ensureDraftUnreferenced(scope, id);
      require(QFile::remove(existing.path), "TEST_STORAGE_FAILED", "无法删除测试细则草稿。");
      return {{"status", "OK"}, {"deleted", true}};
    }
    draft["review_status"] = "PENDING_REVIEW";
    draft["revision"] = uniqueId();
    draft["updated_at_utc"] = QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs);
    saveDraftFile(scope, draft, existing.path, existing.folder);
    if (!existing.folder.isEmpty()) draft["folder"] = existing.folder;
    return {{"status", "OK"}, {"specification", draft}};
  }
  require(method == "test.spec.preflight" || method == "test.spec.diff" || method == "test.publish.review"
    || method == "test.publish.approve", "METHOD_NOT_FOUND", "未知测试细则接口。");
  if (method.startsWith("test.publish."))
    require(!operatorSecret_.isEmpty() && scope.actor.value("kind") == "ui",
      "HUMAN_APPROVAL_REQUIRED", "发布需要人工界面授权。");
  const auto draft = validatedDraft(scope, id);
  if (!expected.isEmpty()) versionMatches(draft, expected);
  const auto check = preflight(draft, p, scope);
  if (method == "test.spec.preflight") return {{"status", "OK"}, {"preflight", check}};
  const auto previous = publicationList(scope, id);
  const auto last = previous.at(0).toObject();
  const auto latestRevision = last.value("publication_revision").toInt();
  if (method == "test.spec.diff") {
    QJsonArray diff;
    const auto snapshot = latestRevision ? publication(scope, {{"specificationId", id}, {"publicationRevision", latestRevision}}) : QJsonObject{};
    const auto source = snapshot.value("source_specification").isObject()
      ? snapshot.value("source_specification").toObject() : snapshot.value("specification").toObject();
    appendChanges(diff, "specification", compareSpec(source), compareSpec(draft));
    appendChanges(diff, "frozen_steps", snapshot.value("frozen_steps").toArray(), check.value("frozen_steps"));
    appendChanges(diff, "monitoring_snapshot", snapshot.value("monitoring_snapshot").toObject(), check.value("monitoring_snapshot"));
    return {{"status", "OK"}, {"changes", diff}, {"previousRevision", latestRevision}};
  }
  require(draft.value("review_status") == "PENDING_REVIEW", "TEST_REVIEW_REQUIRED", "请先提交细则审核。");
  versionMatches(draft, expected);
  require(check.value("errors").toArray().isEmpty(), "TEST_PREFLIGHT_BLOCKED", "请先处理预检阻断项。");
  const auto binding = QString::fromUtf8(compact({{"operation", "test.publish.approve"}, {"modelId", scope.modelId},
    {"specificationId", id}, {"revision", expected}, {"preflight_hash", check.value("hash")}}));
  if (method == "test.publish.review")
    return {{"status", "REVIEW_REQUIRED"}, {"bindingMessage", binding}, {"preflight", check}};
  const auto proof = QString::fromLatin1(QMessageAuthenticationCode::hash(binding.toUtf8(),
    operatorSecret_.toUtf8(), QCryptographicHash::Sha256).toHex());
  require(p.value("bindingMessage") == binding && p.value("operatorProof") == proof,
    "HUMAN_APPROVAL_REQUIRED", "发布需要绑定当前草稿和预检结果的人工授权。");
  QLockFile lock(QDir(directory(scope, {}, true)).filePath(".specifications.lock"));
  lockModel(lock);
  const auto existing = requireDraft(scope, id);
  versionMatches(existing.content, expected);
  const auto current = publicationList(scope, id).at(0).toObject();
  if (current.value("source_spec_sha256") == check.value("source_spec_sha256")) {
    const auto committed = publication(scope, {{"specificationId", id},
      {"publicationRevision", current.value("publication_revision")}});
    if (committed.value("dependency_fingerprint") == check.value("dependency_fingerprint")
        && committed.value("frozen_steps") == check.value("frozen_steps")
        && committed.value("compiled_formula_asts") == check.value("compiled_formula_asts")
        && committed.value("monitoring_snapshot") == check.value("monitoring_snapshot"))
      return {{"status", "OK"}, {"publication", committed}};
  }
  const auto revision = current.value("publication_revision").toInt() + 1;
  auto effective = draft;
  effective["steps"] = check.value("expanded_steps");
  QJsonObject snapshot{{"specification_id", id}, {"publication_revision", revision},
    {"published_at_utc", QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)},
    {"published_by", scope.actor.value("actorId").toString("operator_ui_confirmed")},
    {"specification", effective}};
  if (effective != draft) snapshot["source_specification"] = draft;
  for (const auto* key : {"source_spec_sha256", "dependency_fingerprint", "frozen_steps",
                          "compiled_formula_asts", "monitoring_snapshot"})
    snapshot[key] = check.value(key);
  if (check.contains("review_layouts")) snapshot["review_layouts"] = check.value("review_layouts");
  const auto file = revisionPath(scope, id, revision, true);
  require(!QFileInfo::exists(file), "VERSION_CONFLICT", "发布版本已存在，请刷新。");

  const auto expectedDir = draftSubdirectory(scope, existing.folder, false);
  if (QFileInfo(existing.path).absolutePath() != QFileInfo(expectedDir).absoluteFilePath()
      || !existing.path.endsWith("_" + draftChecksum(draft) + kDraftExtension))
    saveDraftFile(scope, draft, existing.path, existing.folder);
  // Frozen commands already contain the payload, wire bytes and source bindings.
  // Publishing must never add copies to the operator's command library.
  snapshot["snapshot_sha256"] = digest(snapshot);
  writeJson(file, snapshot);
  return {{"status", "OK"}, {"publication", snapshot}};
}

QJsonObject TestSpecifications::import(const QString& method, const QJsonObject& p, const ResourceScope& scope) {
  const auto now = QDateTime::currentMSecsSinceEpoch();
  const auto modelKey = modelRoot(scope) + "|" + scope.modelId;
  for (auto it = previews_.begin(); it != previews_.end();) {
    if (it->expiresAt <= now) it = previews_.erase(it);
    else ++it;
  }
  if (method == "test.import.preview") {
    const auto pending = std::count_if(previews_.cbegin(), previews_.cend(), [](const Preview& preview) {
      return preview.applied.isEmpty();
    });
    require(pending < 12, "TEST_PREVIEW_LIMIT", "已有 12 份待处理的导入预览，请先保存或等待过期。");
    QTemporaryDir temporary;
    require(temporary.isValid(), "TEST_WORKBOOK_FAILED", "无法建立 Excel 临时工作目录。");
    const auto resourceId = p.value("resourceId").toString();
    QString path, name;
    if (!resourceId.isEmpty()) {
      path = scope.resolve(resourceId);
      name = QFileInfo(path).fileName();
      require(QFileInfo(path).size() <= kWorkbookLimit, "TEST_WORKBOOK_LIMIT", "Excel 文件不能超过 32 MiB。");
    } else {
      name = QFileInfo(p.value("fileName").toString()).fileName();
      const auto encoded = p.value("bytesBase64").toString();
      require(encoded.size() <= 4 * (kWorkbookLimit + 2) / 3, "TEST_WORKBOOK_LIMIT", "Excel 文件不能超过 32 MiB。");
      const auto bytes = QByteArray::fromBase64Encoding(encoded.toLatin1(), QByteArray::AbortOnBase64DecodingErrors);
      require(bytes && !bytes.decoded.isEmpty() && bytes.decoded.size() <= kWorkbookLimit,
        "TEST_WORKBOOK_INVALID", "请选择有效的 Excel 文件。");
      path = temporary.filePath("input." + QFileInfo(name).suffix().toLower());
      writeFile(path, bytes.decoded);
    }
    const auto extension = QFileInfo(name).suffix().toLower();
    require(extension == "xls" || extension == "xlsx", "TEST_WORKBOOK_INVALID", "请选择 .xls 或 .xlsx 工作簿。");
    const auto output = temporary.filePath("workbook.json");
    excelBridge("read", path, output, p.value("sheet").toString());
    const auto sheets = readJson(output, "TEST_WORKBOOK_INVALID").value("sheets").toArray();
    SheetLayout selected;
    QJsonArray sheetNames;
    for (const auto& entry : sheets) {
      const auto candidate = sheetLayout(entry.toObject());
      if (candidate.headerIndex < 0) continue;
      sheetNames.append(candidate.name);
      if (selected.headerIndex < 0) selected = candidate;
    }
    require(selected.headerIndex >= 0, "TEST_WORKBOOK_LAYOUT_UNKNOWN",
      "未识别到 7 列／11 列工作程序或飞行程序判读表，请检查表头。");

    QHash<QString, QJsonArray> catalog;
    QString catalogWarning;
    if (selected.format != "FLIGHT") {
      try {
        const auto protocols = scope.enumerate({"xml", "json"}, {}, RequestGuard::deadline(), {}, "tc_protocol");
        for (const auto& entry : protocols) {
          const auto protocol = entry.toObject().value("resourceId");
          auto request = scopedRequest(p, {{"protocolResourceId", protocol}, {"limit", 160}});
          for (;;) {
            const auto response = tc_.call("tc.command.list", request);
            for (const auto& rawCommand : response.value("commands").toArray()) {
              const auto command = rawCommand.toObject();
              const auto code = command.value("command_id").toString();
              if (!code.isEmpty()) catalog[code.toUpper()].append(QJsonObject{{"command_source", "protocol_command"},
                {"protocol_resource_id", protocol}, {"command_id", code}, {"parameters", QJsonObject{}}});
            }
            if (!response.value("nextOffset").isDouble()) break;
            request["offset"] = response.value("nextOffset");
          }
        }
        const auto binaries = scope.enumerate({"bin"}, {}, RequestGuard::deadline(), {}, "command_library");
        for (const auto& entry : binaries) {
          const auto file = entry.toObject();
          const auto code = QFileInfo(file.value("name").toString()).completeBaseName();
          if (!code.isEmpty()) catalog[code.toUpper()].append(QJsonObject{{"command_source", "bin"},
            {"bin_resource_id", file.value("resourceId")}, {"command_id", code}});
        }
      } catch (const RuntimeError& error) {
        if (interruption(error)) throw;
        catalogWarning = error.message;
      }
    }

    QJsonArray rows, steps;
    bool t0Seen = false;
    static const QRegularExpression descriptionCode(R"(^(?:BC|YKE|YKM|PSS|ZK|KC)[0-9]+$)");
    static const QRegularExpression injectionCode(R"(^(?:YKE|YKM)[0-9]*$)");
    static const QRegularExpression tmReference(R"(^(?:TM|TME|TMB|THIS)\.)", QRegularExpression::CaseInsensitiveOption);
    for (int line = selected.headerIndex + 1; line < selected.rows.size(); ++line) {
      RequestGuard::checkpoint();
      const auto original = selected.rows[line].toObject();
      const auto values = original.value("cells").toArray();
      QSet<int> invalid;
      for (const auto& column : original.value("invalid_columns").toArray()) invalid.insert(column.toInt(-1));
      bool blockedCells = false;
      bool populated = false;
      for (auto it = selected.columns.cbegin(); it != selected.columns.cend(); ++it) {
        if (it.key() == "sequence") continue;
        if (invalid.contains(it.value())) blockedCells = true;
        else if (!cell(values, it.value()).isEmpty()) populated = true;
      }
      if (!blockedCells && !populated) continue;
      const auto read = [&](const QString& name) { return cell(values, selected.columns.value(name, -1)); };
      const auto num = original.value("number").toInt();
      const auto id = QString("row-%1").arg(num);
      QString title = read("description");
      QString commandText = read("command");
      QString condition = read("condition");
      QString mark = read("mark");
      QString expectedTime = read("expected");
      QString timeoutText = read("timeout");
      QString keyword = read("keyword").toUpper();
      QJsonArray issues, atoms;
      auto report = [&](const QString& code, const QString& message, const QString& field) {
        issues.append(problem(code, message, id, field));
      };
      QString kind = "TEXT";
      QJsonObject payload;
      bool manual = keyword == "PLUSE" || keyword == "PAUSE";
      bool t0 = mark.compare("T0", Qt::CaseInsensitive) == 0;
      bool misplaced = false;
      for (auto* content : {&keyword, &commandText, &condition, &expectedTime, &timeoutText}) {
        if (content->compare("T0", Qt::CaseInsensitive) != 0) continue;
        misplaced = true;
        if (mark.isEmpty() || t0) { t0 = true; content->clear(); }
      }
      if (misplaced) {
        if (t0) report("TEST_T0_RELOCATED", "已将独立 T0 移到标志列。", "establishes_anchor");
        else report("TEST_T0_MARK_CONFLICT", "标志列已有内容，无法自动归位 T0。", "establishes_anchor");
      }
      if (!mark.isEmpty() && !t0)
        report("TEST_IMPORT_MARK_UNKNOWN", "原标志已保留在预览源行，请核对其用途。", "establishes_anchor");
      if (t0 && t0Seen) report("TEST_T0_DUPLICATED", "另有步骤建立 T0，请确认唯一建立点。", "establishes_anchor");
      auto dispatch = timing(expectedTime);
      if (dispatch.isEmpty()) {
        report("TEST_IMPORT_TIME_INVALID", "期望时间需要秒数、T0:秒数或 F:秒数。", "dispatch");
        dispatch = timing({});
      }
      int timeout = 0;
      if (!timeoutText.isEmpty()) {
        const auto parsed = timing(timeoutText);
        if (parsed.isEmpty() || parsed.value("anchor") != "PREVIOUS_STEP")
          report("TEST_IMPORT_TIMEOUT_INVALID", "等待上限需要填写非负秒数，0 或留空表示不限时。", "expectation");
        else timeout = parsed.value("delay_ms").toInt();
      }
      if (selected.format == "FLIGHT") {
        QStringList label;
        for (const auto& part : {read("phase"), read("action")}) if (!part.isEmpty()) label.append(part);
        title = label.join("：");
        const auto ref = read("parameter"), value = read("reference"), range = read("range");
        if (!ref.isEmpty() || !value.isEmpty() || !range.isEmpty()) {
          const auto criterion = flightCriterion(ref, value, range);
          if (criterion.isEmpty()) report("TEST_FLIGHT_CRITERION_INVALID", "请核对遥测代号、参考值和公差。", "expectation");
          else { atoms.append(criterion); kind = "VERDICT"; }
        }
      } else {
        const bool legacyControl = keyword == "PAR" || keyword == "CHANGE" || keyword == "HOLD" || keyword == "CALL";
        const bool telemetry = tmReference.match(commandText).hasMatch();
        if (!condition.isEmpty()) {
          static const QRegularExpression operatorStart(R"(^(?:[=<>!≥≤]|大于|小于|等于|不等于))");
          if (telemetry && operatorStart.match(condition).hasMatch()) {
            const auto criterion = flightCriterion(commandText, condition, {});
            if (criterion.isEmpty()) report("TEST_CRITERION_REVIEW_REQUIRED", "请核对迁移后的遥测判据。", "expectation");
            else atoms.append(criterion);
          } else {
            atoms.append(QJsonObject{{"kind", "FORMULA"}, {"expression", condition}, {"partial_logic", true}});
          }
        }
        if (legacyControl) {
          report("TEST_IMPORT_CONTROL_REVIEW", keyword + " 已保留为说明，请改写为单线步骤或过程监视。", "step_kind");
          atoms = {};
        } else if ((telemetry || commandText.isEmpty()) && !atoms.isEmpty() && keyword != "TEXT") {
          kind = "VERDICT";
        }
        if (!blockedCells && !legacyControl && !telemetry && keyword != "TEXT" && (kind != "VERDICT" || !commandText.isEmpty())
            && (!manual || !commandText.isEmpty()) && (!misplaced || t0)) {
          const auto direct = tokens(commandText);
          const auto described = tokens(title);
          QStringList detected;
          if (catalog.contains(commandText.trimmed().toUpper())) detected.append(commandText.trimmed().toUpper());
          for (const auto& code : direct)
            if (catalog.contains(code) && !detected.contains(code)) detected.append(code);
          const bool unresolvedExplicitCommand = !commandText.isEmpty() && detected.isEmpty();
          for (const auto& code : described)
            if (descriptionCode.match(code).hasMatch() && catalog.contains(code) && !detected.contains(code)) detected.append(code);
          QStringList unknownInjection;
          for (const auto& code : direct + described)
            if (injectionCode.match(code).hasMatch() && !catalog.contains(code) && !unknownInjection.contains(code)) unknownInjection.append(code);
          QJsonArray candidates;
          for (const auto& code : detected)
            for (const auto& entry : catalog.value(code)) candidates.append(entry);
          if (!unknownInjection.isEmpty()) {
            report("TEST_IMPORT_INJECTION_MISSING", "型号库缺少指令代号：" + unknownInjection.join("、"), "payload");
          } else if (!catalogWarning.isEmpty() && (!commandText.isEmpty() || !detected.isEmpty())) {
            report("TEST_IMPORT_CATALOG_UNAVAILABLE", "指令库未完整读取：" + catalogWarning, "payload");
          } else if (unresolvedExplicitCommand) {
            report("TEST_IMPORT_COMMAND_UNMATCHED", "指令列未精确匹配型号中的协议或 BIN，请核对原代号。", "payload");
          } else if (candidates.size() > 1) {
            report("TEST_IMPORT_COMMAND_AMBIGUOUS", "多个资源精确命中代号，请人工选择：" + detected.join("、"), "payload");
          } else if (candidates.size() == 1) {
            payload = candidates.first().toObject();
            try {
              tc_.previewForTesting(payloadRequest(p, payload));
              kind = "COMMAND";
            } catch (const RuntimeError& error) {
              if (interruption(error)) throw;
              report(error.code, "指令已定位，仍需补全：" + error.message, "payload");
            }
          }
        }
      }
      if (title.isEmpty()) title = commandText.isEmpty() ? QString("原表第 %1 行").arg(num) : commandText;
      if (blockedCells) {
        kind = "TEXT";
        manual = false;
        t0 = false;
        dispatch = timing({});
        payload = {};
        atoms = {};
        report("TEST_IMPORT_EXCEL_FORMULA", "步骤列含 Excel 公式或错误值，已转为说明，请改成明确的文本或数值后复查。", "row");
      }
      t0Seen = t0Seen || t0;
      QJsonObject step{{"step_id", id}, {"sequence", steps.size() + 1}, {"step_kind", kind}, {"step_name", title.left(240)},
        {"description", title}, {"require_manual_confirm", manual}, {"dispatch", dispatch}, {"payload", payload}};
      if (t0) step["establishes_anchor"] = "T0";
      if (!atoms.isEmpty() && kind != "TEXT")
        step["expectation"] = QJsonObject{{"mode", "HYBRID"}, {"logic", "AND"}, {"timeout_ms", timeout}, {"stable_for_ms", 0}, {"atoms", atoms}};
      if (kind == "TEXT" && !issues.isEmpty())
        step["import_needs_resolution"] = true;
      steps.append(step);
      rows.append(QJsonObject{{"row_number", num}, {"original", values}, {"step", step}, {"original_command", commandText},
        {"status", issues.isEmpty() ? "OK" : "WARNING"}, {"diagnostics", issues}, {"import_diagnostics", issues}});
    }
    require(!steps.isEmpty() && steps.size() <= kMaxSteps, "TEST_WORKBOOK_EMPTY", "所选工作表没有可转换的测试步骤。");
    const auto specName = p.value("name").toString(QFileInfo(name).completeBaseName() + " / " + selected.name);
    const auto draft = normalizeDraft({{"name", specName.left(240)}, {"version", "1.0"}, {"steps", steps}}, scope);
    const auto id = uniqueId();
    QJsonObject value{{"preview_id", id}, {"revision", uniqueId()}, {"format", selected.format}, {"sheet", selected.name},
      {"available_sheets", sheetNames}, {"rows", rows}, {"specification", draft}};
    previews_.insert(id, {modelKey, now + 600000, value, {}});
    return {{"status", "OK"}, {"preview", value}};
  }
  const auto id = p.value("previewId").toString();
  auto preview = previews_.find(id);
  require(preview != previews_.end() && preview->modelKey == modelKey, "TEST_PREVIEW_EXPIRED", "导入预览已过期，请重新导入工作簿。");
  require(preview->value.value("revision") == p.value("expectedRevision"), "VERSION_CONFLICT", "导入预览已变化，请刷新后编辑。");
  if (!preview->applied.isEmpty()) {
    require(method == "test.import.apply", "TEST_PREVIEW_APPLIED", "该预览已保存为草稿。");
    return {{"status", "OK"}, {"specification", preview->applied}};
  }
  if (method == "test.import.recheck") {
    auto incoming = p.value("specification").toObject();
    incoming["specification_id"] = preview->value.value("specification").toObject().value("specification_id");
    auto draft = normalizeDraft(incoming, scope);
    auto steps = draft.value("steps").toArray();
    for (qsizetype i = 0; i < steps.size(); ++i) {
      auto step = steps[i].toObject();
      if (step.value("step_kind") != "TEXT") step.remove("import_needs_resolution");
      steps[i] = step;
    }
    draft["steps"] = steps;
    const auto check = preflight(draft, p, scope);
    auto rows = preview->value.value("rows").toArray();
    QHash<QString, QJsonObject> byId;
    QHash<QString, QJsonArray> errorsByStep, warningsByStep;
    for (const auto& entry : steps) {
      const auto step = entry.toObject();
      byId.insert(step.value("step_id").toString(), step);
    }
    for (const auto& error : check.value("errors").toArray())
      errorsByStep[error.toObject().value("step_id").toString()].append(error);
    for (const auto& warning : check.value("warnings").toArray())
      warningsByStep[warning.toObject().value("step_id").toString()].append(warning);
    for (int i = 0; i < rows.size(); ++i) {
      auto row = rows[i].toObject();
      const auto current = row.value("step").toObject();
      const auto stepId = current.value("step_id").toString();
      const auto revised = byId.value(stepId);
      QJsonArray diagnostics;
      if (current == revised || revised.value("import_needs_resolution").toBool())
        diagnostics = row.value("import_diagnostics").toArray();
      const auto rowErrors = errorsByStep.value(stepId);
      for (const auto& error : rowErrors) diagnostics.append(error);
      for (const auto& warning : warningsByStep.value(stepId)) diagnostics.append(warning);
      row["step"] = revised;
      row["diagnostics"] = diagnostics;
      row["status"] = !rowErrors.isEmpty() ? "ERROR" : diagnostics.isEmpty() ? "OK" : "WARNING";
      rows[i] = row;
    }
    preview->value["rows"] = rows;
    preview->value["revision"] = uniqueId();
    preview->value["specification"] = draft;
    preview->expiresAt = now + 600000;
    return {{"status", "OK"}, {"preview", preview->value}};
  }
  if (method == "test.import.apply") {
    const auto draft = saveDraft(preview->value.value("specification").toObject(), {}, scope);
    preview->value = {{"revision", preview->value.value("revision")}};
    preview->applied = draft;
    return {{"status", "OK"}, {"specification", draft}};
  }
  require(method == "test.import.exportConverted", "METHOD_NOT_FOUND", "未知测试细则导入接口。");
  const auto target = p.value("saveTo").toObject();
  const auto sourceId = target.value("sourceId").toString();
  const auto relative = target.value("relativePath").toString();
  require(QFileInfo(relative).suffix().compare("xlsx", Qt::CaseInsensitive) == 0,
    "TEST_WORKBOOK_INVALID", "请使用 .xlsx 文件名。");
  const auto path = scope.destination(sourceId, relative);
  require(!QFileInfo::exists(path), "RESOURCE_EXISTS", "导出目标已存在，请另选文件名。");
  QTemporaryDir temporary;
  require(temporary.isValid(), "TEST_WORKBOOK_FAILED", "无法建立 Excel 临时工作目录。");
  const auto input = temporary.filePath("converted.json");
  const auto output = temporary.filePath("converted.xlsx");
  QJsonArray rows;
  const auto specification = preview->value.value("specification").toObject();
  for (const auto& entry : specification.value("steps").toArray()) {
    const auto step = entry.toObject();
    const auto expectation = step.value("expectation").toObject();
    const auto dispatch = step.value("dispatch").toObject();
    QStringList expressions;
    for (const auto& atom : expectation.value("atoms").toArray()) expressions.append(expressionFrom(atom.toObject()));
    const auto condition = expressions.size() <= 1 ? expressions.value(0)
      : "(" + expressions.join(expectation.value("logic") == "OR" ? ") || (" : ") && (") + ")";
    QString expected;
    if (dispatch.value("mode") == "DELAY") {
      if (dispatch.value("anchor") == "ANCHOR_T0") expected = "T0:";
      else if (dispatch.value("anchor") == "ANCHOR_F0") expected = "F:";
      expected += QString::number(dispatch.value("delay_ms").toDouble() / 1000, 'g', 12);
    }
    const auto stepKind = step.value("step_kind");
    auto keyword = QString{};
    if (step.value("require_manual_confirm").toBool()) keyword = "PLUSE";
    else if (stepKind == "TEXT") keyword = "TEXT";
    rows.append(QJsonArray{keyword, step.value("description").toString(step.value("step_name").toString()),
      stepKind == "COMMAND" ? step.value("payload").toObject().value("command_id").toString() : QString{},
      condition, step.value("establishes_anchor").toString(), expected,
      expectation.contains("timeout_ms") ? QString::number(expectation.value("timeout_ms").toDouble() / 1000, 'g', 12) : QString{}});
  }
  writeJson(input, {{"rows", rows}});
  excelBridge("write", input, output);
  require(!QFileInfo::exists(path), "RESOURCE_EXISTS", "导出目标已存在，请另选文件名。");
  writeFile(path, readBounded(output, kWorkbookLimit));
  return {{"status", "OK"}, {"resourceId", ResourceScope::id(sourceId, relative)}, {"file", fileMetadata(path)}};
}

} // namespace vtsuite
