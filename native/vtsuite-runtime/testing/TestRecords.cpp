#include "TestRecords.h"
#include "StepPlan.h"

#include "RequestGuard.h"
#include "ResourceScope.h"
#include "RpcPageBudget.h"
#include "RuntimeError.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLockFile>
#include <QProcess>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSet>
#include <QTemporaryDir>
#include <QUuid>
#include <climits>
#include <memory>
#include <utility>
#include <vector>

namespace vtsuite {
namespace {
constexpr qint64 maxRecordBytes = 128 * 1024 * 1024;
constexpr qint64 maxExportBytes = 256 * 1024 * 1024;
constexpr int maxChunkBytes = 256 * 1024;

QString utcNow() { return QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs); }
QString uniqueId() { return QUuid::createUuid().toString(QUuid::WithoutBraces); }
QString sha256(const QByteArray& bytes) {
  return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

QJsonValue firstValue(const QJsonObject& object, std::initializer_list<const char*> names) {
  for (const auto* name : names) {
    const auto value = object.value(QLatin1StringView(name));
    if (!value.isUndefined() && !value.isNull()) return value;
  }
  return QJsonValue::Null;
}

QString checkedRunId(QString id) {
  static const QRegularExpression allowed(QStringLiteral("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$"));
  require(allowed.match(id).hasMatch(), "INVALID_ARGUMENT", "运行编号无效。");
  return id;
}

QString checkedChildDirectory(const QString& parent, const QString& name, bool create) {
  const auto path = QDir(parent).filePath(name);
  QFileInfo info(path);
  require(!info.isSymLink() && !info.isJunction(), "OUTSIDE_REGISTERED_SCOPE", "测试档案目录不能是链接。");
  if (!info.exists()) {
    if (!create) return {};
    require(QDir(parent).mkdir(name) || QFileInfo(path).isDir(), "TEST_RECORD_DIRECTORY_ERROR", "无法建立测试档案目录。");
    info.refresh();
  }
  require(info.isDir() && !info.isSymLink() && !info.isJunction() && !info.canonicalFilePath().isEmpty(),
          "OUTSIDE_REGISTERED_SCOPE", "测试档案目录不可访问。");
  return info.canonicalFilePath();
}

QString recordDirectory(const ResourceScope& scope, const QString& leaf, bool create) {
  const QFileInfo root(scope.rootPath);
  require(root.isAbsolute() && root.isDir() && !root.isSymLink() && !root.isJunction(),
          "ROOT_REQUIRED", "型号主目录不可访问。");
  const auto canonicalRoot = root.canonicalFilePath();
  require(!canonicalRoot.isEmpty(), "ROOT_REQUIRED", "型号主目录不可访问。");
  const auto settings = checkedChildDirectory(canonicalRoot, ".vtsuite", create);
  if (settings.isEmpty()) return {};
  const auto testing = checkedChildDirectory(settings, "testing", create);
  if (testing.isEmpty()) return {};
  const auto directory = checkedChildDirectory(testing, leaf, create);
  if (directory.isEmpty()) return directory;
  // Two model records may share a catalog root. Keep their files separated.
  return checkedChildDirectory(directory, sha256(scope.modelId.toUtf8()), create);
}

QString recordPath(const QString& directory, const QString& runId) {
  return QDir(directory).filePath("run-" + checkedRunId(runId) + ".json");
}

QJsonArray abnormalRows(const QJsonObject& run) {
  return firstValue(run, {"abnormalities", "abnormals", "anomalies"}).toArray();
}

QJsonArray monitorRows(const QJsonObject& run) {
  return firstValue(run, {"monitorEvents", "monitoringEvents", "monitoring_events"}).toArray();
}

QString abnormalId(const QJsonObject& abnormal) {
  return firstValue(abnormal, {"abnormalId", "id", "eventId"}).toString();
}

QJsonObject readJson(const QString& path, qint64 maxBytes = maxRecordBytes) {
  const QFileInfo info(path);
  require(info.isFile() && !info.isSymLink() && !info.isJunction(), "TEST_RECORD_NOT_FOUND", "未找到当前型号中的测试档案。");
  QJsonParseError error;
  const auto parsed = QJsonDocument::fromJson(readBounded(path, maxBytes), &error);
  require(error.error == QJsonParseError::NoError && parsed.isObject(), "TEST_RECORD_CORRUPT", "测试档案损坏或不完整。");
  return parsed.object();
}

QString evidenceHash(const QJsonObject& run, const QJsonObject& publication) {
  return sha256(QJsonDocument(QJsonArray{run, publication}).toJson(QJsonDocument::Compact));
}

QJsonObject readRecord(const QString& path, const ResourceScope& scope, bool verify = true,
                       const QString& pendingId = {}) {
  auto record = readJson(path);
  if (!pendingId.isEmpty()) {
    require(record.value("modelId") == scope.modelId &&
            record.value("summary").toObject().value("runId") == pendingId,
            "TEST_RECORD_CORRUPT", "待归档证据与所属型号或运行编号不符。");
  }
  require(record.value("modelId") == scope.modelId, "TEST_RECORD_NOT_FOUND", "未找到当前型号中的测试档案。");
  require(record.value("schemaVersion") == 1, "TEST_RECORD_CORRUPT", "测试档案格式无法读取。");
  if (verify) {
    const auto run = record.value("run").toObject();
    const auto publication = record.value("publication").toObject();
    require(record.value("evidenceSha256") == evidenceHash(run, publication), "TEST_RECORD_CORRUPT", "测试档案证据校验失败。");
    require(record.value("summary").toObject().value("runId") == firstValue(run, {"runId", "run_id", "id"}),
            "TEST_RECORD_CORRUPT", "测试档案编号校验失败。");
  }
  return record;
}

void saveNewJson(const QString& path, const QJsonObject& object, qint64 maxBytes = maxRecordBytes) {
  const QFileInfo info(path);
  require(!info.exists() && !info.isSymLink() && !info.isJunction(), "TEST_RECORD_EXISTS", "档案已经存在。");
  const auto contents = QJsonDocument(object).toJson(QJsonDocument::Compact);
  require(contents.size() <= maxBytes, "TEST_RECORD_TOO_LARGE", "测试档案超出单文件容量。");
  QSaveFile file(path);
  file.setDirectWriteFallback(false);
  require(file.open(QIODevice::WriteOnly), "TEST_RECORD_WRITE_FAILED", file.errorString());
  require(file.write(contents) == contents.size() && file.commit(), "TEST_RECORD_WRITE_FAILED", file.errorString());
}

void lockRecords(QLockFile& lock) {
  RequestGuard::checkpoint();
  require(lock.tryLock(1000), "TEST_RECORD_BUSY", "测试档案正在由其他工作台写入，请重试。");
}

QString pendingPath(const QString& directory, const QString& runId) {
  return QDir(directory).filePath("pending-" + checkedRunId(runId) + ".json");
}

// Both files live in the same directory. A crash leaves either the complete
// pending record or the complete final record, never a separately written index.
bool publishPending(const QString& directory, const QString& runId, const ResourceScope& scope,
                    const QString& digest, const QJsonObject& staged) {
  const auto finalPath = recordPath(directory, runId);
  const auto pending = pendingPath(directory, runId);
  require(staged.value("summary").toObject().value("runId") == runId && staged.value("evidenceSha256") == digest,
          "TEST_RECORD_CORRUPT", "待归档证据与运行编号或摘要不符。");
  if (QFileInfo::exists(finalPath)) {
    require(readRecord(finalPath, scope).value("evidenceSha256") == digest,
            "TEST_RECORD_EXISTS", "此运行编号已存在不同的归档证据。");
    return QFile::remove(pending);
  }
  return QFile::rename(pending, finalPath);
}

// The caller holds both the directory lock and this run's claim. Only a
// directory listing may skip malformed staged evidence. Never suppress errors
// from an existing final record, publication, cancellation or file access.
struct PendingWarnings {
  int count = 0;
  QJsonArray files;
};

void recoverClaimed(const ResourceScope& scope, const QString& directory, const QFileInfo& file,
                    PendingWarnings* warnings = nullptr) {
  QString runId;
  QJsonObject staged;
  try {
    runId = checkedRunId(file.completeBaseName().mid(8));
    staged = readRecord(file.filePath(), scope, true, runId);
  } catch (const RuntimeError& error) {
    if (!warnings || (error.code != "TEST_RECORD_CORRUPT" && error.code != "RESOURCE_TOO_LARGE" &&
                      error.code != "INVALID_ARGUMENT")) throw;
    ++warnings->count;
    if (warnings->files.size() < 5)
      warnings->files.append(QJsonObject{{"fileName", file.fileName()}, {"code", error.code}});
    return;
  }
  require(publishPending(directory, runId, scope, staged.value("evidenceSha256").toString(), staged),
          "TEST_RECORD_WRITE_FAILED", "已有待归档证据，暂时无法完成归档。");
}

void recoverPending(const ResourceScope& scope, const QString& requested, PendingWarnings* warnings = nullptr) {
  const auto directory = recordDirectory(scope, "records", false);
  if (directory.isEmpty()) return;
  const auto files = QDir(directory).entryInfoList({requested.isEmpty() ? QStringLiteral("pending-*.json")
    : QStringLiteral("pending-") + checkedRunId(requested) + ".json"}, QDir::Files | QDir::NoSymLinks);
  if (files.isEmpty()) return;
  QLockFile lock(QDir(directory).filePath(".write.lock"));
  lockRecords(lock);
  for (const auto& file : files) {
    RequestGuard::checkpoint();
    QLockFile claim(file.filePath() + ".lock");
    if (!claim.tryLock(0)) {
      require(claim.error() == QLockFile::LockFailedError, "TEST_RECORD_WRITE_FAILED", "无法锁定待归档证据。");
      continue;
    }
    if (!QFileInfo::exists(file.filePath())) continue;
    recoverClaimed(scope, directory, file, warnings);
  }
}

QJsonArray readDispositions(const QString& directory, const QString& runId, const QJsonObject& record) {
  const auto run = record.value("run").toObject();
  auto result = firstValue(run, {"acknowledgements", "dispositions"}).toArray();
  QSet<QString> alreadyListed;
  for (const auto& entry : result) {
    const auto id = entry.toObject().value("acknowledgementId").toString();
    if (!id.isEmpty()) alreadyListed.insert(id);
  }
  for (const auto& row : abnormalRows(run)) {
    const auto abnormal = row.toObject();
    for (const auto& entry : abnormal.value("acknowledgements").toArray()) {
      auto disposition = entry.toObject();
      const auto id = disposition.value("acknowledgementId").toString();
      if (!id.isEmpty() && alreadyListed.contains(id)) continue;
      if (!id.isEmpty()) alreadyListed.insert(id);
      if (!disposition.contains("abnormalId") && !disposition.contains("abnormalIds"))
        disposition["abnormalId"] = abnormalId(abnormal);
      result.append(disposition);
    }
  }
  const auto journal = checkedChildDirectory(directory, "ack-" + checkedRunId(runId), false);
  if (journal.isEmpty()) return result;
  const auto files = QDir(journal).entryInfoList({"ack-*.json"}, QDir::Files | QDir::NoSymLinks, QDir::Name);
  for (const auto& file : files) {
    const auto disposition = readJson(file.absoluteFilePath(), 256 * 1024);
    require(disposition.value("runId") == runId && disposition.value("modelId") == record.value("modelId"),
            "TEST_RECORD_CORRUPT", "异常处置记录与运行档案不一致。");
    result.append(disposition);
  }
  return result;
}

int intParameter(const QJsonObject& p, const char* key, int fallback, int minimum, int maximum) {
  const auto value = p.value(QLatin1StringView(key));
  const auto integer = value.isUndefined() ? fallback : value.toInt(-1);
  require(integer >= minimum && integer <= maximum, "INVALID_ARGUMENT", "档案请求的分页范围无效。");
  return integer;
}

QJsonObject listRecords(const ResourceScope& scope, const QJsonObject& parameters) {
  const auto offset = intParameter(parameters, "offset", 0, 0, INT_MAX);
  const auto limit = intParameter(parameters, "limit", 30, 1, 200);
  PendingWarnings warnings;
  recoverPending(scope, {}, &warnings);
  const auto directory = recordDirectory(scope, "records", false);
  if (directory.isEmpty()) return {{"records", QJsonArray{}}, {"total", 0}, {"nextOffset", QJsonValue::Null}};
  const auto files = QDir(directory).entryInfoList({"run-*.json"}, QDir::Files | QDir::NoSymLinks, QDir::Time);
  const auto total = files.size();
  QJsonObject result;
  if (warnings.count)
    result["pendingWarning"] = QJsonObject{{"count", warnings.count}, {"files", warnings.files}};
  RpcPageBudget budget(result);
  QJsonArray records;
  for (qsizetype i = offset; i < total && records.size() < limit; ++i) {
    const auto record = readRecord(files.at(i).absoluteFilePath(), scope, false);
    if (!budget.append(records, record.value("summary").toObject())) break;
  }
  const auto next = offset + records.size();
  result["records"] = records;
  result["total"] = total;
  result["nextOffset"] = next < total ? QJsonValue(next) : QJsonValue::Null;
  return result;
}

QJsonArray pageRows(const QJsonArray& rows, int offset, int limit, RpcPageBudget& budget, bool summaryOnly) {
  QJsonArray result;
  for (int i = offset; i < rows.size() && result.size() < limit; ++i) {
    auto row = rows.at(i).isObject() ? rows.at(i).toObject() : QJsonObject{{"value", rows.at(i)}};
    if (summaryOnly && QJsonDocument(row).toJson(QJsonDocument::Compact).size() > 4096) {
      QJsonObject summary{{"detailsDeferred", true}};
      for (const auto* key : {"id", "abnormalId", "eventId", "event_id", "stepId", "name", "status", "reason",
                              "severity", "summary", "message", "timestampUtc", "acknowledgedAtUtc",
                              "kind", "rule_name", "event_class", "occurred_at_utc"}) {
        const auto value = row.value(QLatin1StringView(key));
        if (value.isString()) summary[QLatin1StringView(key)] = value.toString().left(240);
      }
      const auto acknowledgements = row.value("acknowledgements").toArray();
      if (!acknowledgements.isEmpty()) {
        const auto last = acknowledgements.last().toObject();
        summary["acknowledgements"] = QJsonArray{QJsonObject{{"actor", last.value("actor")},
            {"reason", last.value("reason").toString().left(240)}, {"timestampUtc", last.value("timestampUtc")}}};
      }
      row = std::move(summary);
    }
    if (!budget.append(result, row)) break;
  }
  return result;
}

QJsonArray withDispositions(const QJsonArray& abnormalities, const QJsonArray& dispositions) {
  QHash<QString, QJsonArray> dispositionsByAbnormal;
  for (const auto& value : dispositions) {
    auto action = value.toObject();
    const auto actor = firstValue(action, {"actor", "operator"});
    if (actor.isObject()) {
      const auto name = firstValue(actor.toObject(), {"displayName", "name", "userId", "sessionId"}).toString();
      action["actor"] = name.isEmpty() ? QStringLiteral("工作台操作员") : name;
    } else if (actor.isString()) action["actor"] = actor;
    if (!action.contains("timestampUtc")) action["timestampUtc"] = action.value("acknowledgedAtUtc");
    const auto ids = action.take("abnormalIds").toArray();
    for (const auto& id : ids) dispositionsByAbnormal[id.toString()].append(action);
    if (ids.isEmpty() && !abnormalId(action).isEmpty()) dispositionsByAbnormal[abnormalId(action)].append(action);
  }
  QJsonArray displayed;
  for (const auto& value : abnormalities) {
    auto row = value.toObject();
    row["acknowledgements"] = dispositionsByAbnormal.value(abnormalId(row));
    displayed.append(row);
  }
  return displayed;
}

// Project the published expectation for skipped steps and legacy records.
// Never infer an unselected branch, nor mutate the hashed run.
QJsonArray stepsWithExpectations(const QJsonArray& steps, const QJsonObject& publication, bool includePlans) {
  QHash<QString, QJsonObject> plans;
  QHash<QString, QJsonObject> defaults;
  QHash<QString, QJsonArray> branches;
  for (const auto& entry : publication.value("specification").toObject().value("steps").toArray()) {
    const auto item = entry.toObject();
    const auto group = item.value("expectation").toObject();
    if (includePlans) plans.insert(item.value("step_id").toString(), item);
    if (!group.isEmpty()) defaults.insert(item.value("step_id").toString(), group);
  }
  for (const auto& entry : publication.value("frozen_steps").toArray()) {
    const auto item = entry.toObject();
    const auto options = item.value("compiled_branches").toArray();
    if (!options.isEmpty()) branches.insert(item.value("step_id").toString(), options);
  }
  QJsonArray result;
  for (const auto& entry : steps) {
    auto step = entry.toObject();
    const auto id = step.value("stepId").toString();
    if (includePlans && plans.contains(id)) step["stepPlan"] = monitorStepPlan(plans.value(id), branches.value(id));
    if (!step.contains("judgement") && !step.contains("expectation")) {
      auto group = defaults.value(id);
      const auto branchId = step.value("branchId").toString();
      if (!branchId.isEmpty()) {
        for (const auto& option : branches.value(id)) {
          const auto branch = option.toObject();
          if (branch.value("branch_id") != branchId) continue;
          const auto overrideGroup = branch.value("expectation").toObject();
          if (!overrideGroup.isEmpty()) group = overrideGroup;
          break;
        }
      }
      if (!group.isEmpty()) step["expectation"] = group;
    }
    result.append(step);
  }
  return result;
}

QJsonObject getRecord(const QJsonObject& record, const QJsonArray& dispositions, const QJsonObject& parameters) {
  const auto offset = intParameter(parameters, "offset", 0, 0, INT_MAX);
  const auto limit = intParameter(parameters, "limit", 30, 1, 200);
  const auto section = parameters.value("section").toString("steps");
  require(section == "steps" || section == "abnormalities" || section == "acknowledgements" || section == "monitorEvents" || section == "monitorRules",
          "INVALID_ARGUMENT", "测试档案分页分区无效。");
  auto run = record.value("run").toObject();
  const auto publication = record.value("publication").toObject();
  const auto steps = stepsWithExpectations(run.take("steps").toArray(), publication,
    section == "steps" && parameters.value("includeStepPlans").toBool());
  const auto abnormalities = withDispositions(abnormalRows(run), dispositions), monitors = monitorRows(run);
  for (const auto* key : {"abnormalities", "abnormals", "anomalies", "monitorEvents", "monitoringEvents",
                          "monitoring_events", "acknowledgements", "dispositions", "publication", "wireHex", "events",
                          "currentStep", "confirmation"})
    run.remove(QLatin1StringView(key));
  QJsonObject result{{"summary", record.value("summary")}, {"run", run}, {"evidenceSha256", record.value("evidenceSha256")},
                     {"stepTotal", steps.size()}, {"abnormalTotal", abnormalities.size()},
                     {"acknowledgementTotal", dispositions.size()}, {"monitorEventTotal", monitors.size()}};
  // Use the run's frozen definitions even if the live profile or publication has been removed.
  const auto frozen = publication.value("monitoring_snapshot").toObject();
  const auto original = publication.value("specification").toObject().value("monitoring_snapshot").toObject();
  const auto profile = frozen.value("profile").toObject(original.value("profile").toObject());
  const auto sources = frozen.value("sourceByRule").toObject(original.value("sourceByRule").toObject());
  const auto spec = publication.value("specification").toObject();
  const auto phases = frozen.value("phases").toArray(spec.value("phases").toArray());
  if (!phases.isEmpty()) result["phasePlan"] = phases;
  if (spec.contains("initial_state_note")) result["initialStateNote"] = spec.value("initial_state_note");
  const auto phaseBindings = frozen.value("phaseBindings").toObject(original.value("phaseBindings").toObject());
  if (!phaseBindings.isEmpty()) result["phaseBindings"] = phaseBindings;
  auto reports = frozen.value("reportByRule").toObject(original.value("reportByRule").toObject());
  QJsonArray rules;
  int ruleCount = 0;
  for (const auto& group : profile.value("groups").toArray()) {
    for (const auto& entry : group.toObject().value("rules").toArray()) {
      const auto rule = entry.toObject();
      const auto id = rule.value("rule_id").toString(rule.value("ruleId").toString());
      if (id.isEmpty()) continue;
      if (!reports.contains(id) && rule.value("report").isObject()) reports[id] = rule.value("report");
      ++ruleCount;
      if (section != "monitorRules") continue;
      const auto source = sources.value(id).toObject();
      QJsonObject row{{"rule_id", id}, {"name", rule.value("name")},
                      {"sourceName", source.value("profileName").toString(profile.value("name").toString())},
                      {"groupName", source.value("groupName").toString(group.toObject().value("name").toString())}};
      for (const auto* key : {"enabled", "assertion", "judgement_interval", "timing", "alarm_direction"})
        if (rule.contains(key)) row.insert(key, rule.value(key));
      rules.append(row);
    }
  }
  result["monitorRuleTotal"] = ruleCount;
  if (!reports.isEmpty()) result["reportByRule"] = reports;
  RpcPageBudget budget(result, 730 * 1024);
  RpcPageBudget supportingBudget({}, 120 * 1024);
  for (const auto& [key, values] : {std::pair{section, section == "steps" ? steps : section == "abnormalities" ? abnormalities :
      section == "acknowledgements" ? dispositions : section == "monitorRules" ? rules : monitors},
      std::pair{QStringLiteral("steps"), steps}, std::pair{QStringLiteral("abnormalities"), abnormalities},
      std::pair{QStringLiteral("acknowledgements"), dispositions}, std::pair{QStringLiteral("monitorEvents"), monitors}}) {
    if (result.contains(key)) continue;
    const bool supporting = key != section;
    const auto page = pageRows(values, supporting ? 0 : offset, supporting ? qMin(8, limit) : limit,
                               supporting ? supportingBudget : budget, supporting);
    result[key] = page;
    if (key == section) {
      const auto next = offset + page.size();
      result["total"] = values.size();
      result["nextOffset"] = next < values.size() ? QJsonValue(next) : QJsonValue::Null;
    }
  }
  return result;
}

QString mimeType(const QString& extension) {
  if (extension == "csv") return "text/csv;charset=utf-8";
  if (extension == "xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
}

QJsonObject exportMetadata(const QString& path) {
  const QFileInfo info(path);
  return {{"name", info.fileName()}, {"path", path}, {"mimeType", mimeType(info.suffix())},
          {"bytes", info.size()}, {"downloadId", info.fileName()}};
}

QJsonObject exportChunk(const ResourceScope& scope, const QJsonObject& parameters) {
  const auto id = parameters.value("downloadId").toString();
  static const QRegularExpression allowed(QStringLiteral("^run-[a-zA-Z0-9_-]{1,96}-[a-f0-9-]{36}\\.(csv|xlsx|docx)$"));
  require(allowed.match(id).hasMatch(), "INVALID_ARGUMENT", "归档下载标识无效。");
  const auto directory = recordDirectory(scope, "exports", false);
  require(!directory.isEmpty(), "TEST_EXPORT_NOT_FOUND", "导出文件不可访问。");
  const auto path = QDir(directory).filePath(id);
  const QFileInfo info(path);
  require(info.isFile() && !info.isSymLink() && !info.isJunction(), "TEST_EXPORT_NOT_FOUND", "导出文件不可访问。");
  QFile input(path);
  require(input.open(QIODevice::ReadOnly), "TEST_EXPORT_NOT_FOUND", "导出文件不可访问。");
  const auto offset = intParameter(parameters, "offset", 0, 0, maxExportBytes);
  const auto size = input.size();
  const auto limit = intParameter(parameters, "limit", maxChunkBytes, 1, maxChunkBytes);
  require(size <= maxExportBytes && offset <= size && input.seek(offset), "INVALID_ARGUMENT", "下载偏移量超出文件范围。");
  RequestGuard::checkpoint();
  const auto data = input.read(limit);
  require(input.error() == QFileDevice::NoError && data.size() == qMin<qint64>(limit, size - offset),
          "TEST_EXPORT_FAILED", "读取导出文件失败。");
  const auto next = offset + data.size();
  auto metadata = exportMetadata(path);
  metadata["base64"] = QString::fromLatin1(data.toBase64());
  metadata["offset"] = offset;
  metadata["nextOffset"] = next < size ? QJsonValue(next) : QJsonValue::Null;
  return metadata;
}

void executeRenderer(const QString& format, const QString& input, const QString& output) {
  const QDir application(QCoreApplication::applicationDirPath());
  const auto python = application.filePath("python/python.exe");
  const auto script = application.filePath("tools/testing/document_renderer.py");
  require(QFileInfo(python).isFile() && QFileInfo(script).isFile(), "DOCUMENT_RUNTIME_MISSING", "离线测试报告运行依赖不完整。");
  QProcess process;
  process.start(python, {"-I", "-B", script, format, input, output}, QIODevice::ReadOnly);
  require(process.waitForStarted(3000), "DOCUMENT_RUNTIME_FAILED", "无法启动离线测试报告渲染器。");
  QElapsedTimer timer;
  timer.start();
  try {
    while (!process.waitForFinished(50)) {
      RequestGuard::checkpoint();
      require(timer.elapsed() < 120000, "DOCUMENT_TIMEOUT", "测试报告导出超时。");
    }
  } catch (...) {
    process.kill();
    process.waitForFinished(3000);
    throw;
  }
  const auto details = QString::fromUtf8(process.readAllStandardError().left(4096)).trimmed();
  require(process.exitStatus() == QProcess::NormalExit && process.exitCode() == 0,
          "TEST_EXPORT_FAILED", details.isEmpty() ? QStringLiteral("测试报告渲染失败。") : details);
}

QJsonObject exportRecord(const ResourceScope& scope, const QString& runId, const QJsonObject& record,
                         const QJsonArray& dispositions, const QString& format) {
  const auto directory = recordDirectory(scope, "exports", true);
  QTemporaryDir build(QDir(directory).filePath(".report-XXXXXX"));
  require(build.isValid(), "TEST_EXPORT_FAILED", "无法创建报告生成目录。");
  const auto snapshotFile = build.filePath("snapshot.json");
  auto snapshot = record;
  snapshot["acknowledgements"] = dispositions;
  saveNewJson(snapshotFile, snapshot, maxExportBytes);
  const auto generated = build.filePath("report." + format);
  executeRenderer(format, snapshotFile, generated);
  const QFileInfo generatedInfo(generated);
  require(generatedInfo.isFile() && generatedInfo.size() > 0 && generatedInfo.size() <= maxExportBytes,
          "TEST_EXPORT_FAILED", "报告文件为空或超出大小限制。");
  const auto destination = QDir(directory).filePath("run-" + runId + "-" + uniqueId() + "." + format);
  const auto digest = fileVersion(generated, maxExportBytes);
  RequestGuard::checkpoint();
  require(QFile::rename(generated, destination), "TEST_EXPORT_FAILED", "无法保存导出文件。");
  auto result = exportMetadata(destination);
  auto reportName = record.value("summary").toObject().value("name").toString().trimmed();
  reportName.replace(QRegularExpression(QStringLiteral(R"([<>:"/\\|?*\x00-\x1f])")), QStringLiteral("_"));
  if (!reportName.isEmpty()) result["name"] = QStringLiteral("测试报告-%1-%2.%3").arg(reportName.left(80), runId.left(8), format);
  result["sha256"] = digest;
  return result;
}
}

QJsonObject TestRecords::archive(const ResourceScope& scope, const QJsonObject& run, const QJsonObject& publication) const {
  const auto runId = checkedRunId(firstValue(run, {"runId", "run_id", "id"}).toString());
  const auto directory = recordDirectory(scope, "records", true);
  const auto pending = pendingPath(directory, runId);
  QLockFile claim(pending + ".lock");
  lockRecords(claim);
  const auto path = recordPath(directory, runId), digest = evidenceHash(run, publication);
  if (QFileInfo::exists(path)) {
    const auto previous = readRecord(path, scope);
    require(previous.value("evidenceSha256") == digest, "TEST_RECORD_EXISTS", "此运行编号已存在不同的归档证据。");
    return previous.value("summary").toObject();
  }
  const auto spec = firstValue(publication, {"specification", "spec", "source_spec"}).toObject();
  const auto revision = firstValue(publication, {"publication_revision", "publicationRevision", "rev", "revision"});
  auto specId = firstValue(publication, {"specification_id", "specificationId", "specId"});
  if (specId.isNull()) specId = firstValue(spec, {"specification_id", "specificationId", "specId"});
  auto name = firstValue(spec, {"name", "title"});
  if (name.isNull()) name = firstValue(publication, {"name", "title"});
  if (name.isNull()) name = firstValue(run, {"name", "title", "specName"});
  const QJsonObject summary{{"runId", runId}, {"modelId", scope.modelId}, {"specificationId", specId}, {"name", name},
      {"publicationRevision", revision}, {"mode", run.value("mode")}, {"status", firstValue(run, {"status", "state"})},
      {"startedAtUtc", firstValue(run, {"startedAtUtc", "started_at_utc", "startedUtc", "startedAt"})},
      {"finishedAtUtc", firstValue(run, {"finishedAtUtc", "finished_at_utc", "finishedUtc", "finishedAt"})},
      {"archivedAtUtc", utcNow()}, {"stepCount", run.value("steps").toArray().size()}, {"abnormalCount", abnormalRows(run).size()}};
  QJsonObject staged{{"schemaVersion", 1}, {"modelId", scope.modelId}, {"summary", summary}, {"run", run},
                     {"publication", publication}, {"evidenceSha256", digest}};
  if (QFileInfo::exists(pending)) {
    staged = readRecord(pending, scope);
    require(staged.value("evidenceSha256") == digest, "TEST_RECORD_EXISTS", "此运行编号已存在不同的待归档证据。");
  } else saveNewJson(pending, staged);
  QLockFile lock(QDir(directory).filePath(".write.lock"));
  auto result = staged.value("summary").toObject();
  if (!lock.tryLock(0) || !publishPending(directory, runId, scope, digest, staged)) {
    result["archivePending"] = true;
    result["evidenceSha256"] = digest;
  }
  return result;
}

bool TestRecords::retryArchive(const ResourceScope& scope, const QString& id, const QString& digest) {
  const auto directory = recordDirectory(scope, "records", false);
  if (directory.isEmpty()) return false;
  QLockFile lock(QDir(directory).filePath(".write.lock"));
  if (!lock.tryLock(0)) return false;
  const auto pending = pendingPath(directory, id);
  QLockFile claim(pending + ".lock");
  if (!claim.tryLock(0)) return false;
  if (QFileInfo::exists(pending)) return publishPending(directory, id, scope, digest, readRecord(pending, scope));
  const auto finalPath = recordPath(directory, id);
  return QFileInfo::exists(finalPath) && readRecord(finalPath, scope).value("evidenceSha256") == digest;
}

QJsonObject TestRecords::acknowledge(const ResourceScope& scope, const QJsonObject& parameters) const {
  require(scope.actor.value("kind") == "ui", "OPERATOR_REQUIRED", "异常解除须由工作台操作员确认。");
  const auto runId = checkedRunId(parameters.value("runId").toString());
  const auto reason = parameters.value("reason").toString().trimmed();
  require(!reason.isEmpty() && reason.size() <= 2000, "INVALID_ARGUMENT", "请填写 1 至 2000 字的异常解除原因。");
  auto ids = parameters.value("abnormalIds").toArray();
  if (ids.isEmpty() && parameters.value("abnormalId").isString()) ids.append(parameters.value("abnormalId"));
  require(!ids.isEmpty() && ids.size() <= 100, "INVALID_ARGUMENT", "请选择 1 至 100 项需解除的异常。");
  const auto directory = recordDirectory(scope, "records", false);
  require(!directory.isEmpty(), "TEST_RECORD_NOT_FOUND", "未找到当前型号中的测试档案。");
  QLockFile lock(QDir(directory).filePath(".write.lock"));
  lockRecords(lock);
  const auto record = readRecord(recordPath(directory, runId), scope);
  QSet<QString> known, disposed, selection;
  for (const auto& abnormal : abnormalRows(record.value("run").toObject())) known.insert(abnormalId(abnormal.toObject()));
  for (const auto& disposition : readDispositions(directory, runId, record)) {
    const auto object = disposition.toObject();
    for (const auto& id : object.value("abnormalIds").toArray()) disposed.insert(id.toString());
    disposed.insert(abnormalId(object));
  }
  for (const auto& value : ids) {
    const auto id = value.toString();
    require(!id.isEmpty() && id.size() <= 256 && known.contains(id), "TEST_ABNORMAL_NOT_FOUND", "所选异常不存在。");
    require(!selection.contains(id), "INVALID_ARGUMENT", "同一异常只能选择一次。");
    require(!disposed.contains(id), "TEST_ABNORMAL_ALREADY_ACKNOWLEDGED", "所选异常已解除，请刷新档案。");
    selection.insert(id);
  }
  const auto acknowledgementId = uniqueId();
  const QJsonObject body{{"acknowledgementId", acknowledgementId}, {"runId", runId}, {"modelId", scope.modelId},
      {"abnormalIds", ids}, {"reason", reason}, {"acknowledgedAtUtc", utcNow()}, {"operator", scope.actor}};
  const auto journal = checkedChildDirectory(directory, "ack-" + runId, true);
  const auto order = QString::number(QDateTime::currentMSecsSinceEpoch());
  saveNewJson(QDir(journal).filePath("ack-" + order + "-" + acknowledgementId + ".json"), body, 256 * 1024);
  return body;
}

QJsonObject TestRecords::remove(const ResourceScope& scope, const QJsonObject& parameters) const {
  require(scope.actor.value("kind") == "ui", "OPERATOR_REQUIRED", "删除历史记录须由工作台操作员确认。");
  QStringList ids;
  QSet<QString> seen;
  const auto incoming = parameters.value("runIds").toArray();
  if (!incoming.isEmpty()) {
    for (const auto& entry : incoming) {
      const auto id = checkedRunId(entry.toString());
      if (!seen.contains(id)) { seen.insert(id); ids.append(id); }
    }
  } else if (parameters.contains("runId")) {
    const auto id = checkedRunId(parameters.value("runId").toString());
    seen.insert(id);
    ids.append(id);
  }
  require(!ids.isEmpty() && ids.size() <= 100, "INVALID_ARGUMENT", "请选择 1 至 100 条需删除的历史记录。");
  const auto directory = recordDirectory(scope, "records", false);
  if (directory.isEmpty()) return {{"deleted", QJsonArray{}}};
  QLockFile lock(QDir(directory).filePath(".write.lock"));
  lockRecords(lock);
  // Resolve only selected IDs before removing any evidence. Hold their claims
  // through deletion so a concurrent archive cannot recreate a deleted run.
  std::vector<std::unique_ptr<QLockFile>> claims;
  for (const auto& runId : ids) {
    RequestGuard::checkpoint();
    const auto pending = pendingPath(directory, runId);
    auto claim = std::make_unique<QLockFile>(pending + ".lock");
    require(claim->tryLock(0), "TEST_RECORD_BUSY", "所选记录正在归档，请稍后重试。");
    claims.push_back(std::move(claim));
    const QFileInfo file(pending);
    if (file.exists()) recoverClaimed(scope, directory, file);
  }
  QJsonArray deleted;
  for (const auto& runId : ids) {
    RequestGuard::checkpoint();
    const auto path = recordPath(directory, runId);
    const QFileInfo fileInfo(path);
    if (fileInfo.exists()) {
      require(fileInfo.isFile() && !fileInfo.isSymLink() && !fileInfo.isJunction(),
              "OUTSIDE_REGISTERED_SCOPE", "测试档案文件不能是链接。");
      require(QFile::remove(path), "TEST_RECORD_DELETE_FAILED", "无法删除测试档案文件。");
      deleted.append(runId);
    }
    const auto ackPath = QDir(directory).filePath("ack-" + runId);
    const QFileInfo ackInfo(ackPath);
    if (ackInfo.exists()) {
      require(ackInfo.isDir() && !ackInfo.isSymLink() && !ackInfo.isJunction(),
              "OUTSIDE_REGISTERED_SCOPE", "异常解除目录不能是链接。");
      QDir ackDir(ackPath);
      require(ackDir.removeRecursively(), "TEST_RECORD_DELETE_FAILED", "无法清理异常解除记录。");
    }
  }
  return {{"deleted", deleted}};
}

QJsonObject TestRecords::call(const QString& method, const QJsonObject& parameters, const ResourceScope& scope) const {
  const auto ok = [](QJsonObject result) {
    result["status"] = "OK";
    return result;
  };
  if (method == "test.record.list") return ok(listRecords(scope, parameters));
  if (method == "test.record.delete") return ok(remove(scope, parameters));
  if (parameters.contains("runId") && method != "test.record.exportChunk")
    recoverPending(scope, checkedRunId(parameters.value("runId").toString()));
  if (method == "test.record.exportChunk") return ok(exportChunk(scope, parameters));
  if (method == "test.record.ackAbnormal") return ok(acknowledge(scope, parameters));
  require(method == "test.record.get" || method == "test.record.draft" || method == "test.record.exportCsv" || method == "test.record.exportXlsx"
          || method == "test.record.exportDocx", "METHOD_NOT_FOUND", "未知测试档案操作。");
  const auto runId = checkedRunId(parameters.value("runId").toString());
  const auto directory = recordDirectory(scope, "records", false);
  require(!directory.isEmpty(), "TEST_RECORD_NOT_FOUND", "未找到当前型号中的测试档案。");
  const auto record = readRecord(recordPath(directory, runId), scope);
  const auto dispositions = readDispositions(directory, runId, record);
  if (method == "test.record.get") return ok(getRecord(record, dispositions, parameters));
  if (method == "test.record.draft") {
    // Recover only editable source from the verified archive, never a launchable publication.
    require(scope.actor.value("kind") == "ui", "OPERATOR_REQUIRED", "请从运行记录中修订细则。");
    const auto publication = record.value("publication").toObject();
    const auto id = parameters.value("specificationId").toString();
    const int revision = parameters.value("publicationRevision").toInt();
    auto draft = publication.value("source_specification").isObject()
      ? publication.value("source_specification").toObject() : publication.value("specification").toObject();
    require(record.value("summary").toObject().value("runId") == runId && !id.isEmpty() && revision > 0
            && publication.value("specification_id") == id && publication.value("publication_revision").toInt() == revision
            && draft.value("specification_id") == id && draft.value("steps").isArray()
            && (!draft.contains("model_id") || draft.value("model_id") == scope.modelId),
            "TEST_RECORD_MISMATCH", "运行档案与所选细则版本不一致，无法恢复草稿。");
    draft["review_status"] = "DRAFT";
    draft.remove("revision");
    return ok({{"draft", draft}});
  }
  const auto format = method.mid(QStringLiteral("test.record.export").size()).toLower();
  return ok(exportRecord(scope, runId, record, dispositions, format));
}
}
