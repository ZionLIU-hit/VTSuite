#include "TestingRunner.h"
#include "TestRecords.h"
#include "TelemetryHealth.h"
#include "DispatchStop.h"
#include "StepPlan.h"
#include "EventStore.h"
#include "RequestGuard.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "TcService.h"
#include "TmService.h"
#include "monitoring/MonitoringProfile.h"
#include "testverdict/TestingWindow.h"

#include <QCryptographicHash>
#include <QDateTime>
#include <QDebug>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QHostAddress>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLockFile>
#include <QMessageAuthenticationCode>
#include <QNetworkDatagram>
#include <QNetworkInterface>
#include <QQueue>
#include <QSaveFile>
#include <QSet>
#include <QSqlError>
#include <QSqlQuery>
#include <QTimer>
#include <QUdpSocket>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <optional>
#include <tuple>
#include <utility>

namespace vtsuite {
namespace {
constexpr int TickMs = 25;
constexpr qint64 NsPerMs = 1000000;
constexpr qint64 MaxDelayMs = std::numeric_limits<qint64>::max() / 4 / NsPerMs;

qint64 delayNs(qint64 ms) {
  require(ms >= 0 && ms <= MaxDelayMs,
          "INVALID_DELAY", "延时超出计时范围。");
  return ms * NsPerMs;
}
qint64 ceilMs(qint64 ns) { return (ns + NsPerMs - 1) / NsPerMs; }

constexpr int GuardPollMs = 250;
constexpr int GrantLifetimeMs = 30 * 60 * 1000;
constexpr qint64 ManualConfirmLifetimeMs = 24LL * 60 * 60 * 1000;
constexpr int MaximumQueued = 100;
constexpr int MaximumJudgeSessions = 32;
constexpr int MaximumRecentRuns = 32;
constexpr int ObservedBufferLength = 256;

QString newId() { return QUuid::createUuid().toString(QUuid::WithoutBraces); }
QString utcNow() { return QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs); }
qint64 utcNowNs() { return QDateTime::currentMSecsSinceEpoch() * qint64(1000000); }
QString compact(const QJsonObject& value) {
  return QString::fromUtf8(QJsonDocument(value).toJson(QJsonDocument::Compact));
}
QJsonObject ok(QJsonObject fields = {}) {
  fields["status"] = "OK";
  return fields;
}
qint64 integer(const QJsonValue& value) {
  return value.isString() ? value.toString().toLongLong() : value.toInteger();
}
QJsonArray atoms(const QJsonObject& group) {
  auto criteria = group.value("atoms").toArray();
  if (criteria.isEmpty()) criteria = group.value("criteria").toArray();
  if (criteria.isEmpty() && (group.contains("expression") || group.contains("telemetry_ref"))) criteria.append(group);
  return criteria;
}
QJsonArray baselineCriteria(const QJsonObject& group) {
  auto criteria = atoms(group);
  for (auto it = criteria.begin(); it != criteria.end(); ++it) {
    auto criterion = it->toObject();
    if (!criterion.contains("max_age_ms")) criterion["max_age_ms"] = group.value("max_age_ms").toInt(3000);
    *it = criterion;
  }
  return criteria;
}
QString queuePath(const ResourceScope& scope, bool create) {
  const QFileInfo registered(scope.rootPath);
  const auto canonical = registered.canonicalFilePath();
  require(registered.isDir() && !registered.isSymLink() && !registered.isJunction() && !canonical.isEmpty(),
    "ROOT_REQUIRED", "请先为型号登记一个可用的主目录。");
  QDir path(canonical);
  for (const auto& name : {QStringLiteral(".vtsuite"), QStringLiteral("testing")}) {
    const QFileInfo part(path.filePath(name));
    require(!part.isSymLink() && !part.isJunction() && (!part.exists() || part.isDir()),
      "OUTSIDE_REGISTERED_SCOPE", "测试队列目录已重定向或类型无效。");
    if (!part.exists() && create) require(path.mkdir(name), "TEST_QUEUE_SAVE_FAILED", "无法创建测试队列目录。");
    path.setPath(part.filePath());
  }
  const QFileInfo file(path.filePath("queue.json"));
  require(!file.isSymLink() && !file.isJunction() && (!file.exists() || file.isFile()),
    "OUTSIDE_REGISTERED_SCOPE", "测试队列文件已重定向或类型无效。");
  return file.filePath();
}
std::unique_ptr<QLockFile> lockQueue(const ResourceScope& scope) {
  auto lock = std::make_unique<QLockFile>(queuePath(scope, true) + ".lock");
  require(lock->tryLock(0), "TEST_QUEUE_BUSY", "另一个窗口正在更新测试队列，请刷新后重试。");
  return lock;
}
// Each active run has a separate lease, including concurrent judge sessions.
QString publicationLease(const QString& id, int revision) {
  // Keep the lease name short for long Windows model paths. A prefix collision
  // can only conservatively block deletion, never expose a running version.
  const auto key = QCryptographicHash::hash(id.toUtf8() + ':' + QByteArray::number(revision), QCryptographicHash::Sha256);
  return "run-" + QString::fromLatin1(key.left(10).toHex()) + "-";
}
QJsonArray readQueue(const ResourceScope& scope) {
  const auto path = queuePath(scope, false);
  if (!QFileInfo::exists(path)) return {};
  QJsonParseError error;
  const auto object = QJsonDocument::fromJson(readBounded(path, 8 * 1024 * 1024), &error).object();
  require(error.error == QJsonParseError::NoError && object.value("modelId") == scope.modelId && object.value("queue").isArray(),
    "TEST_QUEUE_INVALID", "测试队列记录无法读取，请检查当前型号主目录。");
  return object.value("queue").toArray();
}
void writeQueue(const ResourceScope& scope, const QJsonArray& queue) {
  QSaveFile file(queuePath(scope, true));
  const auto bytes = QJsonDocument(QJsonObject{{"schemaVersion", 1}, {"modelId", scope.modelId}, {"queue", queue}}).toJson();
  require(bytes.size() <= 8 * 1024 * 1024 && file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size() && file.commit(),
    "TEST_QUEUE_SAVE_FAILED", QStringLiteral("无法保存测试队列。%1").arg(file.errorString()));
}
int itemIndex(const QJsonArray& queue, const QString& itemId) {
  for (int i = 0; i < queue.size(); ++i) if (queue.at(i).toObject().value("queueItemId") == itemId) return i;
  throw RuntimeError("TEST_QUEUE_ITEM_NOT_FOUND", "未找到当前型号的队列项。");
}
QString stepId(const QJsonObject& step) { return step.value("step_id").toString(); }
QString stepName(const QJsonObject& step) { return step.value("step_name").toString(stepId(step)); }
QString stepKind(const QJsonObject& step) { return step.value("step_kind").toString(); }
QString jumpTarget(const QJsonObject& step) {
  return step.value("target_step_id").toString(step.value("payload").toObject().value("target_step_id").toString());
}
QJsonArray allCommands(const QJsonObject& frozen) {
  auto commands = frozen.value("compiled_commands").toArray();
  for (const auto& branch : frozen.value("compiled_branches").toArray()) {
    auto group = branch.toObject().value("compiled_commands").toArray();
    for (const auto& entry : group) {
      auto command = entry.toObject();
      command["branch_id"] = branch.toObject().value("branch_id");
      commands.append(command);
    }
  }
  return commands;
}
QJsonObject normalizeEndStrategy(const QJsonValue& raw) {
  if (!raw.isObject()) return QJsonObject{{"mode", "IMMEDIATE"}};
  const auto input = raw.toObject();
  const auto mode = input.value("mode").toString("IMMEDIATE").trimmed().toUpper();
  require(mode == "IMMEDIATE" || mode == "FIXED_DURATION" || mode == "UNTIL_CONDITION" || mode == "MANUAL",
    "INVALID_END_STRATEGY", "结束策略必须是 IMMEDIATE、FIXED_DURATION、UNTIL_CONDITION 或 MANUAL。");
  QJsonObject out{{"mode", mode}};
  if (mode == "FIXED_DURATION") {
    const double seconds = input.contains("durationSeconds") ? input.value("durationSeconds").toDouble(-1)
      : input.value("durationMs").toDouble(-1) / 1000.0;
    require(std::isfinite(seconds) && seconds > 0 && seconds <= 7 * 86400,
      "INVALID_END_STRATEGY", "固定时长监视必须是 0 至 7 天之间的正数秒。");
    out["durationSeconds"] = seconds;
    out["durationMs"] = qRound64(seconds * 1000.0);
  } else if (mode == "UNTIL_CONDITION") {
    const auto group = input.contains("criteriaGroup") ? input.value("criteriaGroup").toObject()
      : input.value("criteria_group").toObject();
    require(!atoms(group).isEmpty(), "INVALID_END_STRATEGY", "按条件结束策略必须配置至少一条遥测判据。");
    out["criteriaGroup"] = group;
    if (input.contains("timeoutSeconds") || input.contains("timeoutMs")) {
      const double timeoutSec = input.contains("timeoutSeconds") ? input.value("timeoutSeconds").toDouble(-1)
        : input.value("timeoutMs").toInteger(-1) / 1000.0;
      require(std::isfinite(timeoutSec) && timeoutSec >= 0 && timeoutSec <= 7 * 86400
          && (timeoutSec == 0 || qRound64(timeoutSec * 1000.0) > 0),
        "INVALID_END_STRATEGY", "结束条件等待上限必须是 0 至 7 天之间的秒数。");
      if (timeoutSec > 0) {
        out["timeoutSeconds"] = timeoutSec;
        out["timeoutMs"] = qRound64(timeoutSec * 1000.0);
      }
    }
    for (const auto* key : {"startDelayMs", "stableForMs", "afterConditionDelayMs"}) {
      const auto ms = input.contains(key) ? input.value(key).toInteger(-1) : 0;
      require(ms >= 0 && ms <= 7 * 86400000, "INVALID_END_STRATEGY",
        "结束条件开始延时、持续满足时间和触发后延时必须是 0 至 7 天之间的整数毫秒。");
      out[key] = ms;
    }
    const auto start = out.value("startDelayMs").toInteger();
    const auto timeout = out.value("timeoutMs").toInteger();
    require(timeout == 0 || (timeout > start && timeout >= start + out.value("stableForMs").toInteger()),
      "INVALID_END_STRATEGY", "等待上限须大于开始延时，且不得小于开始延时与持续满足时间之和。");
  }
  return out;
}
QJsonObject withTiming(const QJsonObject& original, const QJsonObject& updates) {
  auto out = original;
  for (const auto& key : {"t0PresetSeconds", "f0OffsetSeconds"}) {
    if (!updates.contains(key)) continue;
    const auto value = updates.value(key);
    if (value.isNull()) {
      out.remove(key);
      continue;
    }
    require(value.isDouble() && std::isfinite(value.toDouble()) && std::abs(value.toDouble()) <= 7 * 86400,
      "INVALID_TIME_PRESET", "时间预置必须是七天范围内的秒数。");
    out[key] = value;
  }
  if (updates.contains("sendCommands")) {
    require(updates.value("sendCommands").isBool(), "INVALID_ARGUMENT", "sendCommands 必须是布尔值。");
    out["sendCommands"] = updates.value("sendCommands").toBool();
  } else if (!out.contains("sendCommands")) {
    out["sendCommands"] = true;
  }
  if (updates.contains("skipCommandWait")) {
    require(updates.value("skipCommandWait").isBool(), "INVALID_ARGUMENT", "skipCommandWait 必须是布尔值。");
    out["skipCommandWait"] = updates.value("skipCommandWait").toBool();
  }
  if (updates.contains("endStrategy")) {
    if (updates.value("endStrategy").isNull()) out.remove("endStrategy");
    else out["endStrategy"] = normalizeEndStrategy(updates.value("endStrategy"));
  }
  return out;
}
QSet<QString> strings(const QJsonArray& values, const char* code = "INVALID_ARGUMENT") {
  QSet<QString> result;
  for (const auto& value : values) {
    const auto id = value.toString();
    require(!id.isEmpty() && !result.contains(id), code, "列表包含空标识或重复标识。");
    result.insert(id);
  }
  return result;
}
QJsonArray selection(const QJsonArray& steps, const QJsonObject& params, bool allowEmpty = false) {
  QJsonArray result;
  QSet<QString> desired;
  if (params.contains("selectedSteps")) {
    require(params.value("selectedSteps").isArray(), "INVALID_STEP_SELECTION", "复测步骤需要使用 ID 列表。");
    desired = strings(params.value("selectedSteps").toArray(), "INVALID_STEP_SELECTION");
  }
  for (const auto& value : steps) {
    const auto id = stepId(value.toObject());
    if (!params.contains("selectedSteps") || desired.remove(id)) result.append(id);
  }
  require((allowEmpty && steps.isEmpty() && desired.isEmpty()) || (!result.isEmpty() && desired.isEmpty()),
    "INVALID_STEP_SELECTION", "至少选择一个已发布步骤，且所有选择必须属于同一发布版本。");
  return result;
}
void verifyOperator(const ResourceScope& scope, const QString& secret, const QString& expected, const QJsonObject& params) {
  const auto proof = QMessageAuthenticationCode::hash(expected.toUtf8(), secret.toUtf8(), QCryptographicHash::Sha256).toHex();
  const auto supplied = params.value("operatorProof").toString().toLatin1();
  unsigned int diff = static_cast<unsigned int>(proof.size() ^ supplied.size());
  for (qsizetype i = 0; i < proof.size() && i < supplied.size(); ++i) diff |= static_cast<unsigned char>(proof.at(i) ^ supplied.at(i));
  require(!secret.isEmpty() && !expected.isEmpty() && scope.actor.value("kind") == "ui" && diff == 0
    && params.value("bindingMessage") == expected, "HUMAN_APPROVAL_REQUIRED", "本操作需要人工确认当前审核内容。");
}
}

bool TestingRunner::validExpectationTiming(const QJsonObject& expectation) {
  const auto ms = [](const QJsonValue& value) {
    return value.isUndefined() || value.isNull() ? 0 : value.toInteger(-1);
  };
  const auto timeout = ms(expectation.value("timeout_ms"));
  const auto stable = ms(expectation.value("stable_for_ms"));
  const auto startDelay = ms(expectation.value("start_delay_ms"));
  const auto afterDelay = ms(expectation.value("after_condition_delay_ms"));
  const auto maxAgeVal = expectation.value("max_age_ms");
  if (!maxAgeVal.isUndefined() && !maxAgeVal.isNull()) {
    const auto maxAge = maxAgeVal.toInteger(-1);
    if (maxAge < 1 || maxAge > MaxDelayMs) return false;
  }
  return timeout >= 0 && timeout <= MaxDelayMs
    && stable >= 0 && stable <= MaxDelayMs
    && startDelay >= 0 && startDelay <= MaxDelayMs
    && afterDelay >= 0 && afterDelay <= MaxDelayMs
    && (timeout == 0 || (timeout >= startDelay + stable && (startDelay == 0 || timeout > startDelay)));
}

struct TestingRunner::Impl {
  struct ObservedCommand {
    QByteArray wire, payload;
    qint64 atNs = 0;
    QString source, target;
  };
  struct ActiveMonitor {
    QString action;
    QJsonObject guard;
  };
  // Retain transitions, extrema and the final sample seen by the evaluator. Full-rate
  // samples belong to telemetry recording, never to a test step archive.
  struct JudgementEvidence {
    QJsonObject timing;
    std::map<std::tuple<int, QString, QString, QString, QString>, QJsonObject> extrema;

    void observe(const QString& result, const QJsonArray& diagnostics, const QString& nowNs) {
      if (timing.isEmpty()) return;
      if (result == "TRUE") {
        if (!timing.contains("firstMatchedNs")) timing["firstMatchedNs"] = nowNs;
        if (!timing.contains("stableStartNs")) timing["stableStartNs"] = nowNs;
      } else {
        timing.remove("stableStartNs");
        if (result == "FALSE") {
          if (!timing.contains("firstViolationNs")) timing["firstViolationNs"] = nowNs;
          timing["lastViolationNs"] = nowNs;
        }
      }
      for (const auto& entry : diagnostics) {
        const auto row = entry.toObject();
        if (row.value("reason") != "READY" && row.value("reason") != "CONDITION_UNMET") continue;
        const auto sample = row.value("referenced_sample").toObject(row);
        const auto value = sample.value("value");
        const auto received = sample.value("receive_time_ns");
        const auto id = sample.value("telemetry_id").toString();
        if (!value.isDouble() || id.isEmpty() || integer(received) <= 0) continue;
        const int index = row.value("criterionIndex").toInt();
        const auto source = sample.value("source_id").toString(), packet = sample.value("packet_id").toString();
        const auto reference = row.value("reference").toString();
        auto& range = extrema[{index, source, packet, id, reference}];
        if (range.isEmpty()) {
          range = {{"criterionIndex", index}, {"telemetryId", id}, {"reference", reference},
            {"min", value}, {"minNs", received}, {"max", value}, {"maxNs", received}};
          if (!source.isEmpty()) range["sourceId"] = source;
          if (!packet.isEmpty()) range["packetId"] = packet;
        } else if (value.toDouble() < range.value("min").toDouble()) {
          range["min"] = value;
          range["minNs"] = received;
        } else if (value.toDouble() > range.value("max").toDouble()) {
          range["max"] = value;
          range["maxNs"] = received;
        }
        // Keep the final evaluated reading separately from the range for reports.
        range["last"] = value;
        range["lastNs"] = received;
      }
    }
  };
  struct Run {
    QString id, mode, state = "RUNNING", startedAtUtc, finishedAtUtc, failureCode, message;
    ResourceScope scope;
    QJsonObject nativeScope, publication, item, tmFingerprint, recordingContext;
    QJsonArray plan, rows, abnormalities, monitorEvents;
    QHash<QString, QJsonObject> frozen;
    QHash<QString, int> stepIndices;
    QSet<QString> selected, monitorAlarmIds;
    int index = 0;
    qint64 eventCursor = 0;
    QElapsedTimer clock;
    std::shared_ptr<std::atomic_bool> cancellation = std::make_shared<std::atomic_bool>(false);
    QTimer timer;
    qint64 pausedAtNs = -1, pausedTotalNs = 0;
    std::optional<qint64> wakeAtNs;
    qint64 phaseStartedNs = 0, matchedAtNs = -1, dispatchReadyNs = -1, dispatchMatchedAtNs = -1, lastSafetyAt = -1000;
    qint64 startedAtNs = 0, observationFloorNs = 0, stepActivationNs = 0;
    qint64 expectationReadyNs = 0;
    std::optional<qint64> expectationEndNs;
    QHash<QString, qint64> branchMatchedAtNs;
    struct Continuity {
      std::shared_ptr<TestingWindow> window = std::make_shared<TestingWindow>();
      qint64 lastPollNs = 0;
    };
    QHash<QString, Continuity> continuity, phaseContinuity;
    QHash<QString, QJsonObject> branchContexts;
    std::optional<qint64> t0Ns, f0Ns;
    QJsonObject confirmation, branch, criterionContext, dispatchContext, expectation, observedBaseline;
    JudgementEvidence judgement;
    QJsonArray commandSequence;
    int commandIndex = 0;
    bool confirmed = false, anyFailed = false, monitorFailed = false, monitorIncomplete = false, requiresTelemetry = false, skipCommandWait = false;
    bool archived = false, warnOnTelemetryInterruption = false;
    QJsonObject telemetryInterruptions;
    QJsonObject unpersistedEvidence;
    QString pendingDigest, archiveMessage;
    QString activePhase;
    QJsonObject endStrategy, postMonitorContext;
    qint64 postMonitorStartedNs = 0, postMonitorReadyNs = 0;
    std::optional<qint64> postMonitorEndNs;
    QHash<QString, ActiveMonitor> activeMonitors;
    QHash<QString, QString> wholeRuleActions;
    struct PhaseRuleRuntime {
      QString ruleId, startPhaseId, endPhaseId, action;
    };
    struct PhaseRuntime {
      QString id, name, kind, parentId;
      QJsonObject enter, exit;
      QString status = QStringLiteral("PENDING");
      qint64 waitStartedNs = -1, matchedAtNs = -1, exitMatchedAtNs = -1;
      qint64 enteredAtNs = -1, exitedAtNs = -1;
      QString enteredAtUtc, exitedAtUtc, failureReason;
      QJsonObject enterContext, exitContext;
      int lastSelectedStepIndex = -1;
    };
    QVector<PhaseRuntime> phases;
    QHash<QString, int> phaseIndexById;
    QVector<PhaseRuleRuntime> phaseRuleBindings;
    bool phaseFollowActive = false;
    QQueue<ObservedCommand> observations;
    ObservedCommand lastMatch;
    QString mirrorKey;
    std::unique_ptr<QLockFile> executionLock, publicationLock;
    std::shared_ptr<QLockFile> controlLease;

    Run(ResourceScope scope, QJsonObject arguments) : scope(std::move(scope)), nativeScope(std::move(arguments)) {}
    // Phase deadlines are relative to this run's monotonic, pause-adjusted
    // clock. Round only at API boundaries and when arming the Qt timer.
    qint64 timeNs() const { return (pausedAtNs >= 0 ? pausedAtNs : clock.nsecsElapsed()) - pausedTotalNs; }
    void freeze() { if (pausedAtNs < 0) pausedAtNs = clock.nsecsElapsed(); }
    void unfreeze() {
      if (pausedAtNs < 0) return;
      for (auto& track : continuity) track.lastPollNs = timeNs();
      for (auto& track : phaseContinuity) track.lastPollNs = timeNs();
      pausedTotalNs += clock.nsecsElapsed() - pausedAtNs;
      pausedAtNs = -1;
    }
    bool active() const { return state == "RUNNING" || state == "PAUSED" || state == "WAITING_CONFIRMATION"; }
    QJsonObject current() const { return index >= 0 && index < plan.size() ? plan.at(index).toObject() : QJsonObject{}; }
    QJsonObject currentRow() const { return index >= 0 && index < rows.size() ? rows.at(index).toObject() : QJsonObject{}; }
    bool execute() const { return mode == "EXECUTE"; }
  };
  struct Mirror {
    std::unique_ptr<QUdpSocket> socket;
    QSet<QString> listeners;
  };
  struct Grant {
    QString modelId, binding;
    QJsonObject item, publication;
    qint64 expires = 0;
  };

  TcService& tc;
  TmService& tm;
  EventStore& events;
  QString secret;
  PublicationLoader loadPublication;
  ArchiveWriter archive;
  ArchiveAcknowledger acknowledgeArchive;
  std::shared_ptr<DispatchStop> dispatchStop;
  std::map<QString, std::unique_ptr<Run>> runs;
  QHash<QString, Grant> grants;
  std::map<QString, Mirror> mirrors;

  Impl(TcService& tc, TmService& tm, EventStore& events, QString secret,
       PublicationLoader publication, ArchiveWriter archive, ArchiveAcknowledger acknowledgeArchive)
    : tc(tc), tm(tm), events(events), secret(std::move(secret)), loadPublication(std::move(publication)), archive(std::move(archive)),
      acknowledgeArchive(std::move(acknowledgeArchive)) {}
  ~Impl() {
    for (auto& [id, run] : runs) if (run->active()) {
      try { finish(*run, "STOPPED", "RUNTIME_STOPPED", "运行服务已关闭。"); }
      catch (const std::exception& e) { qWarning() << "VTSuite testing run close:" << e.what(); }
    }
  }

  const Run* executingRun() const {
    for (const auto& [id, run] : runs) if (run->active() && run->execute()) return run.get();
    return nullptr;
  }
  bool ticking = false;
  // Never re-enter a tick. Look each run up again; a tick may start or prune runs.
  void serviceDue() {
    if (ticking) return;
    QStringList due;
    for (const auto& [id, run] : runs)
      if (run->active() && run->timer.isActive() && run->timer.remainingTime() == 0) due.append(id);
    for (const auto& id : due) {
      const auto it = runs.find(id);
      if (it == runs.end() || !it->second->active() || !it->second->timer.isActive()) continue;
      it->second->timer.stop();
      tick(*it->second);
    }
  }
  Run& find(const ResourceScope& scope, const QJsonObject& params) {
    const auto it = runs.find(params.value("runId").toString());
    require(it != runs.end() && it->second->scope.modelId == scope.modelId, "TEST_RUN_NOT_FOUND", "未找到当前型号的运行任务。");
    return *it->second;
  }
  QJsonObject tmCall(const Run& run, const QString& method, QJsonObject params = {},
                     const std::shared_ptr<TestingWindow>& window = {}) {
    params["modelId"] = run.scope.modelId;
    params["scope"] = run.nativeScope;
    if (method == "tm.testing.checkpoint" && run.warnOnTelemetryInterruption) {
      const auto& phase = run.activePhase;
      if (phase == "DISPATCH")
        params["healthCriteria"] = atoms(run.current().value("dispatch").toObject().value("criteria_group").toObject());
      else if (phase == "EXPECTATION") params["healthCriteria"] = atoms(run.expectation);
      else if (phase == "POST_MONITOR") params["healthCriteria"] = atoms(run.endStrategy.value("criteriaGroup").toObject());
    }
    return tm.call(method, params, window);
  }
  QString archiveStatus(const Run& run) const {
    if (!archive) return "DISABLED";
    if (run.archived) return "ARCHIVED";
    return run.pendingDigest.isEmpty() ? "UNPERSISTED" : "PENDING";
  }
  QJsonObject withoutDatagramBytes(QJsonObject row) const {
    auto receipts = row.value("sentCommands").toArray();
    if (receipts.isEmpty()) return row;
    for (auto it = receipts.begin(); it != receipts.end(); ++it) {
      auto receipt = it->toObject();
      receipt.remove("hex");
      receipt.remove("commandHex");
      *it = receipt;
    }
    row["sentCommands"] = receipts;
    return row;
  }
  QJsonObject json(const Run& run, bool includeEvidence = true, bool forArchive = false) const {
    const auto nowNs = run.timeNs();
    const auto elapsed = nowNs / NsPerMs;
    // A diagnostic can be one scheduler tick older than this snapshot. Sample
    // the active deadline against exactly the same clock as elapsedMs and T0.
    auto current = run.currentRow();
    auto diagnostics = current.value("diagnostics").toArray();
    if (diagnostics.size() == 1 && diagnostics.first().toObject().contains("deadlineElapsedMs")) {
      auto wait = diagnostics.first().toObject();
      wait["remainingMs"] = qMax<qint64>(0, wait.value("deadlineElapsedMs").toInteger() - elapsed);
      current["diagnostics"] = QJsonArray{wait};
    }
    QJsonObject snapshot{{"runId", run.id}, {"mode", run.mode}, {"status", run.state}, {"name", run.item.value("name")},
      {"modelId", run.scope.modelId}, {"specificationId", run.item.value("specificationId")},
      {"publicationRevision", run.item.value("publicationRevision")}, {"queueItemId", run.item.value("queueItemId")},
      {"sendCommands", run.execute()}, {"activePhase", run.activePhase}, {"monitorFailed", run.monitorFailed},
      {"stepId", stepId(run.current())}, {"currentStepIndex", run.index}, {"currentStep", withoutDatagramBytes(current)},
      {"startedAtUtc", run.startedAtUtc}, {"finishedAtUtc", run.finishedAtUtc}, {"elapsedMs", elapsed},
      {"failureCode", run.failureCode}, {"message", run.message}, {"confirmation", run.confirmation}};
    if (run.warnOnTelemetryInterruption) snapshot["telemetryInterruptions"] = run.telemetryInterruptions;
    if (!forArchive && !run.active() && archive) {
      snapshot["archiveStatus"] = archiveStatus(run);
      if (!run.archiveMessage.isEmpty()) snapshot["archiveMessage"] = run.archiveMessage;
    }
    if (!run.endStrategy.isEmpty()) snapshot["endStrategy"] = run.endStrategy;
    if (run.activePhase == "POST_MONITOR") {
      const qint64 elapsedMs = qMax<qint64>(0, elapsed - run.postMonitorStartedNs / NsPerMs);
      snapshot["postMonitorElapsedMs"] = elapsedMs;
      if (run.endStrategy.value("mode").toString() == "FIXED_DURATION") {
        const qint64 totalMs = run.endStrategy.value("durationMs").toInteger(0);
        snapshot["postMonitorRemainingMs"] = qMax<qint64>(0, totalMs - elapsedMs);
      } else if (run.endStrategy.value("mode") == "UNTIL_CONDITION") {
        if (nowNs < run.postMonitorReadyNs) {
          snapshot["postMonitorPhase"] = "START_DELAY";
          snapshot["postMonitorRemainingMs"] = ceilMs(run.postMonitorReadyNs - nowNs);
        } else if (run.postMonitorEndNs) {
          snapshot["postMonitorPhase"] = "AFTER_CONDITION_DELAY";
          snapshot["postMonitorRemainingMs"] = ceilMs(qMax<qint64>(0, *run.postMonitorEndNs - nowNs));
        } else if (run.matchedAtNs >= 0) {
          snapshot["postMonitorPhase"] = "STABILIZING";
          snapshot["postMonitorStableElapsedMs"] = (nowNs - run.matchedAtNs) / NsPerMs;
        } else {
          snapshot["postMonitorPhase"] = "WAITING_CONDITION";
        }
      }
    }
    if (!run.recordingContext.isEmpty()) snapshot["recordingContext"] = run.recordingContext;
    if (run.t0Ns) snapshot["t0ElapsedMs"] = *run.t0Ns / NsPerMs;
    if (run.f0Ns) snapshot["f0ElapsedMs"] = *run.f0Ns / NsPerMs;
    if (!run.phases.isEmpty()) {
      QJsonArray phaseRows;
      for (const auto& ph : run.phases) {
        QJsonObject pRow{
          {"phase_id", ph.id}, {"name", ph.name}, {"kind", ph.kind}, {"status", ph.status},
        };
        if (!ph.parentId.isEmpty()) pRow["parent_phase_id"] = ph.parentId;
        if (!ph.enteredAtUtc.isEmpty()) pRow["enteredAtUtc"] = ph.enteredAtUtc;
        if (!ph.exitedAtUtc.isEmpty()) pRow["exitedAtUtc"] = ph.exitedAtUtc;
        if (ph.enteredAtNs >= 0) pRow["enteredElapsedMs"] = ph.enteredAtNs / NsPerMs;
        if (ph.exitedAtNs >= 0) {
          pRow["exitedElapsedMs"] = ph.exitedAtNs / NsPerMs;
          if (ph.enteredAtNs >= 0) pRow["durationMs"] = qMax<qint64>(0, (ph.exitedAtNs - ph.enteredAtNs) / NsPerMs);
        } else if (ph.enteredAtNs >= 0 && ph.status == "ACTIVE") {
          pRow["durationMs"] = qMax<qint64>(0, (nowNs - ph.enteredAtNs) / NsPerMs);
        }
        if (!ph.failureReason.isEmpty()) pRow["failureReason"] = ph.failureReason;
        phaseRows.append(pRow);
      }
      snapshot["phases"] = phaseRows;
    }
    if (includeEvidence) {
      QJsonArray rows;
      if (forArchive) {
        rows = run.rows;
        if (!current.isEmpty()) rows.replace(run.index, current);
      } else {
        for (qsizetype i = 0; i < run.rows.size(); ++i)
          rows.append(withoutDatagramBytes(i == run.index ? current : run.rows.at(i).toObject()));
      }
      snapshot["steps"] = rows;
      snapshot["abnormals"] = run.abnormalities;
      snapshot["monitorEvents"] = run.monitorEvents;
    }
    return snapshot;
  }
  void publishEvent(const Run& run, const QString& type, const QString& status, const QString& message, QJsonObject detail = {}) {
    if (!run.recordingContext.isEmpty()) detail["recordingContext"] = run.recordingContext;
    events.append({{"modelId", run.scope.modelId}, {"source", "testing"}, {"type", type}, {"status", status},
      {"severity", status == "FAIL" || status == "ALARM" ? "warning" : "info"}, {"summary", message},
      {"runId", run.id}, {"stepId", stepId(run.current())}, {"details", detail}});
  }
  // Emit only transitions from the monitoring engine and terminal step outcomes.
  // The observation timestamp stays separate from the event store's append time.
  QString publishVerdict(const Run& run, QJsonObject event, bool alarm) {
    if (!run.recordingContext.isEmpty()) event["recordingContext"] = run.recordingContext;
    const auto kind = event.value("kind").toString();
    if (event.value("event_id").toString().isEmpty()) event["event_id"] = newId();
    if (event.value("occurred_at_utc").toString().isEmpty()) event["occurred_at_utc"] = utcNow();
    events.append({{"modelId", run.scope.modelId}, {"source", "testing"}, {"type", "tm.verdict." + kind.toLower()},
      {"status", kind}, {"severity", alarm ? "warning" : "info"}, {"summary", event.value("rule_name").toString() + " · " + kind},
      {"runId", run.id}, {"stepId", stepId(run.current())}, {"details", event}});
    return event.value("event_id").toString();
  }
  void abnormal(Run& run, const QString& code, const QString& message, const QJsonArray& diagnostics = {},
                const QString& verdictEventId = {}) {
    QJsonObject entry{{"abnormalId", newId()}, {"runId", run.id}, {"stepId", stepId(run.current())},
      {"code", code}, {"message", message}, {"timestampUtc", utcNow()}, {"startedAtUtc", run.currentRow().value("startedAtUtc")},
      {"diagnostics", diagnostics}, {"acknowledgements", QJsonArray{}}};
    if (!verdictEventId.isEmpty()) entry["verdict_event_id"] = verdictEventId;
    run.abnormalities.append(entry);
    publishEvent(run, "test.run.abnormal", "ALARM", message, entry);
  }
  QString closeJudgement(Run& run, const QString& verdict, const QString& reason, const QString& endNs) {
    if (run.judgement.timing.isEmpty()) return {};
    auto result = run.judgement.timing;
    result["endNs"] = endNs;
    result["verdict"] = verdict;
    if (!reason.isEmpty()) result["reason"] = reason;
    // A selected branch can override the expectation from the parent step.
    result["criteria"] = run.expectation;
    QJsonArray ranges;
    for (const auto& item : run.judgement.extrema) ranges.append(item.second);
    if (!ranges.isEmpty()) result["extrema"] = ranges;
    replaceCurrent(run, {{"judgement", result}});
    run.judgement = {};
    const auto kind = verdict == "PASS" ? "STEP_PASSED" : verdict == "FAIL" ? "STEP_FAILED" : "STEP_INCOMPLETE";
    const auto diagnostics = run.currentRow().value("diagnostics").toArray();
    return publishVerdict(run, {{"test_monitor_scope", "STEP"}, {"kind", kind},
      {"rule_id", stepId(run.current())}, {"rule_name", stepName(run.current())},
      {"evidence", QJsonObject{{"criteria", diagnostics}, {"reason", reason},
        {"startNs", result.value("startNs")}, {"endNs", endNs}}}}, verdict == "FAIL");
  }
  void commitEvidence(Run& run, bool retry = false) {
    try {
      if (!run.pendingDigest.isEmpty()) {
        run.archived = TestRecords::retryArchive(run.scope, run.id, run.pendingDigest);
      } else {
        const auto result = archive(run.scope, run.unpersistedEvidence, run.publication);
        if (result.value("archivePending").toBool()) run.pendingDigest = result.value("evidenceSha256").toString();
        else run.archived = true;
      }
      if (run.archived || !run.pendingDigest.isEmpty()) run.unpersistedEvidence = {};
      run.archiveMessage = run.archived ? QString{} : QStringLiteral("证据已暂存，等待完成归档。");
    } catch (const std::exception& e) {
      run.archiveMessage = (run.pendingDigest.isEmpty() ? QStringLiteral("证据未持久化，请勿退出，检查磁盘后将自动重试。")
                                                       : QStringLiteral("待归档证据校验失败，请核对档案目录。"))
        + QString::fromUtf8(e.what());
    }
    if (!run.archived) {
      // Unpersisted runs are pinned. The timer dies with its run, and a
      // durable pending file is also recoverable by the next record reader.
      QTimer::singleShot(5000, &run.timer, [this, &run] { commitEvidence(run, true); });
    }
    if (!retry || run.archived) {
      try {
        if (!run.archived) publishEvent(run, "test.run.archivePending", "ALARM", run.archiveMessage);
        else if (retry) publishEvent(run, "test.run.archived", "OK", "运行证据已补充归档。");
      } catch (const std::exception& e) { qWarning() << "Test archive alert failed:" << e.what(); }
    }
  }
  void finish(Run& run, const QString& state, const QString& code = {}, const QString& message = {}) {
    if (!run.active()) return;
    run.continuity.clear();
    if (run.execute() && dispatchStop) dispatchStop->bind({}, {});
    run.timer.stop();
    run.freeze();
    run.state = state == "STOPPED" && code != "OPERATOR_STOPPED" ? QStringLiteral("ABORTED") : state;
    run.failureCode = code;
    run.message = message;
    run.finishedAtUtc = utcNow();
    // An unavailable event database must not prevent archival or leave the
    // execution lock held. The judgement row is set before event publication.
    try { closeJudgement(run, "INCOMPLETE", code, QString::number(utcNowNs())); }
    catch (const std::exception& e) { qWarning() << "Test judgement event failed:" << e.what(); }
    run.confirmation = {};
    closeMirror(run);
    run.executionLock.reset();
    run.controlLease.reset();
    bool monitorAborted = false;
    const bool completed = state == "PASS" || (state == "FAIL" && code.isEmpty());
    const QString reason = completed ? "TEST_COMPLETED" : code == "OPERATOR_STOPPED" ? "OPERATOR_STOPPED" : "TEST_INTERRUPTED";
    for (const auto& key : run.activeMonitors.keys()) {
      try { monitorAborted = consumeMonitor(run, key, "finish", reason) || monitorAborted; }
      catch (const std::exception& e) {
        run.monitorIncomplete = true;
        qWarning() << "Testing monitor close:" << e.what();
      }
    }
    run.activeMonitors.clear();
    if (completed && (monitorAborted || run.monitorFailed)) {
      run.state = "FAIL";
      run.failureCode = monitorAborted ? QStringLiteral("PROCESS_MONITOR_ABORT") : QStringLiteral("PROCESS_MONITOR_FAILED");
      run.message = monitorAborted ? QStringLiteral("过程监视准则触发急停。") : QStringLiteral("过程监视准则存在失败或告警。");
    } else if (run.state == "PASS" && run.monitorIncomplete) {
      run.state = "INCOMPLETE";
      run.failureCode = "PROCESS_MONITOR_INCOMPLETE";
      run.message = QStringLiteral("过程监视未完成，缺少有效判读结果。");
    }
    for (int i = 0; i < run.rows.size(); ++i) {
      auto row = run.rows.at(i).toObject();
      if (row.value("status") == "PENDING" || row.value("status") == "WAITING") {
        row["status"] = i == run.index && run.state == "FAIL" ? "FAIL" : "NOT_RUN";
        if (i == run.index) {
          row["finishedAtUtc"] = run.finishedAtUtc;
          row["finishedElapsedMs"] = run.timeNs() / NsPerMs;
        }
        run.rows.replace(i, row);
      }
    }
    for (auto& ph : run.phases) {
      if (ph.status == "ACTIVE") {
        ph.status = completed ? QStringLiteral("COMPLETED")
          : run.state == "STOPPED" ? QStringLiteral("STOPPED") : QStringLiteral("INCOMPLETE");
        ph.exitedAtNs = run.timeNs();
        ph.exitedAtUtc = run.finishedAtUtc;
      } else if (ph.status == "WAITING_ENTER" || ph.status == "PENDING") {
        ph.status = QStringLiteral("NOT_RUN");
      }
    }
    if (archive && !run.archived) {
      auto document = json(run, true, true);
      document["abnormalities"] = document.take("abnormals");
      run.unpersistedEvidence = std::move(document);
      commitEvidence(run);
    }
    run.publicationLock.reset();
    try {
      publishEvent(run, "test.run.finished", run.state, run.message.isEmpty() ? QStringLiteral("测试运行已结束。") : run.message,
                   {{"archiveStatus", archiveStatus(run)}, {"archiveMessage", run.archiveMessage}});
    } catch (const std::exception& e) { qWarning() << "Test completion event failed:" << e.what(); }
  }
  void failStep(Run& run, const QString& code, const QString& message, const QString& verdictEventId = {}) {
    auto row = run.currentRow();
    abnormal(run, code, message, row.value("diagnostics").toArray(), verdictEventId);
    row["status"] = "FAIL";
    row["finishedAtUtc"] = utcNow();
    row["finishedElapsedMs"] = run.timeNs() / NsPerMs;
    row["message"] = message;
    run.rows.replace(run.index, row);
    run.anyFailed = true;
    if (run.execute()) finish(run, "FAIL", code, message);
    else advance(run, false);
  }
  void replaceCurrent(Run& run, const QJsonObject& changes) {
    auto row = run.currentRow();
    for (auto i = changes.begin(); i != changes.end(); ++i) row[i.key()] = i.value();
    run.rows.replace(run.index, row);
  }
  void waitForDelay(Run& run, qint64 deadline, qint64 now) {
    run.wakeAtNs = deadline;
    replaceCurrent(run, {{"diagnostics", QJsonArray{QJsonObject{{"reason", "WAITING_DELAY"},
      {"deadlineElapsedMs", deadline / NsPerMs}, {"remainingMs", ceilMs(deadline - now)}}}}});
  }
  void setPhase(Run& run, const QString& phase) {
    run.continuity.clear();
    run.phaseStartedNs = run.timeNs();
    run.wakeAtNs.reset();
    run.matchedAtNs = -1;
    updatePhase(run, phase);
  }
  void updatePhase(Run& run, const QString& phase) {
    run.activePhase = phase;
    replaceCurrent(run, {{"phase", phase}});
  }
  static bool hasEnabledMonitors(const QJsonObject& publication) {
    const auto profile = monitorSnapshot(publication).value("profile").toObject();
    for (const auto& group : profile.value("groups").toArray()) {
      for (const auto& rule : group.toObject().value("rules").toArray()) {
        if (rule.toObject().value("enabled").toBool()) return true;
      }
    }
    for (const auto& value : publication.value("specification").toObject().value("phases").toArray()) {
      const auto ph = value.toObject();
      const auto em = ph.value("enter").toObject().value("mode").toString();
      const auto xm = ph.value("exit").toObject().value("mode").toString();
      if (em == "CONDITION" || xm == "CONDITION" || xm == "DURATION") return true;
    }
    return false;
  }
  QJsonObject makeItem(const QJsonObject& publication, const QJsonObject& params) const {
    const auto spec = publication.value("specification").toObject();
    const auto steps = spec.value("steps").toArray();
    const bool monitorOnly = steps.isEmpty() && hasEnabledMonitors(publication);
    require(!steps.isEmpty() || monitorOnly, "PUBLICATION_INVALID", "发布版本没有已固化的步骤或启用的过程监视规则。");
    return withTiming({{"queueItemId", params.value("queueItemId").toString()},
      {"specificationId", publication.value("specification_id")}, {"publicationRevision", publication.value("publication_revision")},
      {"name", spec.value("name")}, {"selectedSteps", selection(steps, params, monitorOnly)}}, params);
  }
  QJsonObject selectedPublication(const ResourceScope& scope, const QJsonObject& params) const {
    auto publication = loadPublication(scope, params);
    if (publication.contains("publication")) publication = publication.value("publication").toObject();
    require(!publication.value("snapshot_sha256").toString().isEmpty(), "PUBLICATION_INVALID", "发布版本缺少固化校验值。");
    return publication;
  }
  QJsonObject queueCall(const QString& method, const QJsonObject& params, const ResourceScope& scope) {
    if (method == "test.queue.list") return ok({{"queue", readQueue(scope)}});
    const auto lock = lockQueue(scope);
    auto queue = readQueue(scope);
    const auto id = params.value("queueItemId").toString();
    if (method == "test.queue.add") {
      require(queue.size() < MaximumQueued, "TEST_QUEUE_FULL", "测试运行队列已满。");
      const auto publication = selectedPublication(scope, params);
      auto item = makeItem(publication, params);
      validateSelection(publication, item);
      item["queueItemId"] = newId();
      item["queuedAtUtc"] = utcNow();
      queue.append(item);
      writeQueue(scope, queue);
      return ok({{"item", item}, {"queue", queue}});
    }
    if (method == "test.queue.reorder") {
      const auto order = params.value("queueItemIds").toArray();
      require(order.size() == queue.size(), "TEST_QUEUE_CHANGED", "队列已有变化，请刷新后重试。");
      strings(order, "INVALID_QUEUE_ORDER");
      QJsonArray sorted;
      for (const auto& value : order) sorted.append(queue.at(itemIndex(queue, value.toString())));
      writeQueue(scope, sorted);
      return ok({{"queue", sorted}});
    }
    if (method == "test.queue.clear") {
      writeQueue(scope, QJsonArray{});
      return ok({{"queue", QJsonArray{}}});
    }
    const int index = itemIndex(queue, id);
    if (method == "test.queue.remove") {
      queue.removeAt(index);
      writeQueue(scope, queue);
      return ok({{"queue", queue}});
    }
    if (method == "test.queue.updateSelection") {
      auto item = withTiming(queue.at(index).toObject(), params);
      const auto publication = selectedPublication(scope, item);
      const auto steps = publication.value("specification").toObject().value("steps").toArray();
      const bool monitorOnly = steps.isEmpty() && hasEnabledMonitors(publication);
      if (params.contains("selectedSteps")) item["selectedSteps"] = selection(steps, params, monitorOnly);
      validateSelection(publication, item);
      queue.replace(index, item);
      writeQueue(scope, queue);
      return ok({{"item", item}, {"queue", queue}});
    }
    throw RuntimeError("METHOD_NOT_FOUND", "未知测试队列操作。");
  }
  void validateSelection(const QJsonObject& publication, const QJsonObject& item) const {
    const auto selected = strings(item.value("selectedSteps").toArray(), "INVALID_STEP_SELECTION");
    const auto specification = publication.value("specification").toObject();
    const auto steps = specification.value("steps").toArray();
    QHash<QString, int> stepIndices;
    QList<int> selectedPrefix{0};
    for (const auto& entry : steps) {
      const auto step = entry.toObject();
      stepIndices.insert(stepId(step), selectedPrefix.size() - 1);
      selectedPrefix.append(selectedPrefix.last() + (selected.contains(stepId(step)) ? 1 : 0));
    }
    const bool monitorOnly = steps.isEmpty() && hasEnabledMonitors(publication);
    require((monitorOnly && selected.isEmpty()) || (!selected.isEmpty() && selectedPrefix.last() == selected.size()),
      "INVALID_STEP_SELECTION", "请至少选择一个步骤，且所选步骤须属于当前固化版本。");
    // All selected jumps need a target. Only jumps on the actual forward path
    // can bypass a T0 source, and only reachable steps can use or establish T0.
    bool hasT0 = item.contains("t0PresetSeconds");
    int t0Source = -1;
    int nextReachable = 0;
    for (int i = 0; i < steps.size(); ++i) {
      const auto step = steps.at(i).toObject();
      const bool establishesT0 = step.value("establishes_anchor") == "T0";
      const bool reachable = i >= nextReachable && selected.contains(stepId(step));
      if (stepKind(step) == "JUMP" && selected.contains(stepId(step))) {
        const auto target = stepIndices.value(jumpTarget(step), -1);
        require(target > i, "PUBLICATION_INVALID", "固化版本的跳转目标无效。");
        if (!selected.contains(jumpTarget(step)))
          throw RuntimeError("INVALID_STEP_SELECTION",
            QStringLiteral("第 %1 步跳转至第 %2 步，请同时勾选目标步骤。").arg(i + 1).arg(target + 1));
        if (reachable) nextReachable = target;
      }
      if (reachable && !hasT0 && step.value("dispatch").toObject().value("anchor") == "ANCHOR_T0") {
        const auto reason = t0Source < 0 ? QStringLiteral("之前没有建立 T0 的步骤")
          : selected.contains(stepId(steps.at(t0Source).toObject()))
            ? QStringLiteral("跳转越过了建立 T0 的第 %1 步").arg(t0Source + 1)
            : QStringLiteral("未勾选建立 T0 的第 %1 步").arg(t0Source + 1);
        throw RuntimeError("T0_NOT_AVAILABLE",
          QStringLiteral("第 %1 步依赖 T0，%2。请调整勾选或设置 T0 预置。").arg(i + 1).arg(reason));
      }
      if (establishesT0) {
        t0Source = i;
        if (reachable) hasT0 = true;
      }
    }
    const auto guards = monitorSnapshot(publication).value("step_scoped_guards").toArray();
    for (const auto& entry : guards) {
      const auto guard = entry.toObject();
      const auto start = stepIndices.value(guard.value("start_step_id").toString(), -1);
      const auto end = stepIndices.value(guard.value("end_step_id").toString(), -1);
      require(start >= 0 && end >= start, "PUBLICATION_INVALID", "过程准则区间的已发布起止步骤无效。");
      const bool selectedInside = selectedPrefix.at(end + 1) > selectedPrefix.at(start);
      if (!selectedInside) continue;
      QStringList missing;
      if (!selected.contains(guard.value("start_step_id").toString())) missing.append(QStringLiteral("起始步骤 %1").arg(start + 1));
      if (!selected.contains(guard.value("end_step_id").toString())) missing.append(QStringLiteral("结束步骤 %1").arg(end + 1));
      if (!missing.isEmpty())
        throw RuntimeError("INVALID_GUARD_SELECTION",
          QStringLiteral("已选择过程准则区间内的步骤，请同时勾选%1。").arg(missing.join(QStringLiteral("、"))));
    }
  }
  QJsonObject review(const ResourceScope& scope, const QJsonObject& params) {
    require(scope.actor.value("kind") == "ui", "HUMAN_APPROVAL_REQUIRED", "请从测试工作台审阅发令清单。");
    require(!executingRun(), "EXECUTE_BUSY", "已有主动执行任务，结束后可启动下一项。");
    const auto itemId = params.value("queueItemId").toString();
    QJsonObject item, publication;
    if (itemId.isEmpty()) {
      publication = selectedPublication(scope, params);
      item = makeItem(publication, params);
    } else {
      const auto queue = readQueue(scope);
      item = queue.at(itemIndex(queue, itemId)).toObject();
      publication = selectedPublication(scope, item);
    }
    validateSelection(publication, item);
    const auto selected = strings(item.value("selectedSteps").toArray());
    QJsonArray commands, interfaces;
    QSet<QString> verified;
    for (const auto& entry : publication.value("frozen_steps").toArray()) {
      const auto step = entry.toObject();
      if (!selected.contains(stepId(step))) continue;
      for (const auto& value : allCommands(step)) {
        // A queue item containing a selected send must fail before grant
        // creation. Pure judgement and no-send selections stay available.
        tc.requireCommunication();
        auto command = value.toObject();
        const auto key = compact({{"interface", command.value("interface_snapshot")}, {"resource", command.value("dependency")}});
        if (!verified.contains(key)) {
          tc.checkFrozenForTesting(scope, command, true);
          verified.insert(key);
        }
        command["step_id"] = stepId(step);
        command.remove("dependency");
        commands.append(command);
        const auto config = command.value("interface_snapshot");
        if (!interfaces.contains(config)) interfaces.append(config);
      }
    }
    const auto expires = QDateTime::currentMSecsSinceEpoch() + GrantLifetimeMs;
    const auto id = newId();
    const auto message = compact({{"operation", "test.execute.start"}, {"modelId", scope.modelId}, {"grantId", id},
      {"item", item}, {"snapshotSha256", publication.value("snapshot_sha256")}, {"interfaces", interfaces}, {"expiresUtcMs", expires}});
    const auto response = QJsonObject{{"status", "REVIEW_REQUIRED"}, {"grantId", id}, {"bindingMessage", message},
      {"commands", commands}, {"item", item}, {"expiresUtcMs", expires}};
    require(QJsonDocument(response).toJson(QJsonDocument::Compact).size() < 850000,
      "EXECUTE_REVIEW_TOO_LARGE", "本次发令清单超过可审核范围。请按步骤选择较小的复测批次。");
    for (auto it = grants.begin(); it != grants.end();) {
      // A newer review replaces all earlier outstanding approvals for this model.
      if (it->modelId == scope.modelId || it->expires < expires - GrantLifetimeMs) it = grants.erase(it);
      else ++it;
    }
    grants.insert(id, {scope.modelId, message, item, publication, expires});
    return response;
  }
  void buffer(Run& run, ObservedCommand observation) {
    if (run.observations.size() == ObservedBufferLength) run.observations.dequeue();
    run.observations.enqueue(std::move(observation));
  }
  void openMirror(Run& run, const QJsonObject& config) {
    if (config.isEmpty()) return;
    require(tc.communicationEnabled() && tm.communicationEnabled(), "CAPABILITY_DISABLED",
      "通信已关闭，不能监听遥控指令镜像。可取消镜像后进行离线判读。");
    QHostAddress address(config.value("address").toString());
    const int port = config.value("port").toInt();
    require(!address.isNull() && port > 0 && port <= 65535, "MIRROR_INVALID", "指令镜像地址或 UDP 端口无效。");
    const auto key = address.toString() + '/' + QString::number(port) + '/' + config.value("interfaceAddress").toString();
    const auto existing = mirrors.find(key);
    if (existing != mirrors.end()) {
      existing->second.listeners.insert(run.id);
      run.mirrorKey = key;
      return;
    }
    auto receiver = std::make_unique<QUdpSocket>();
    const auto bindAddress = address.isMulticast()
      ? QHostAddress(address.protocol() == QAbstractSocket::IPv6Protocol ? QHostAddress::AnyIPv6 : QHostAddress::AnyIPv4)
      : address;
    const auto bindMode = address.isMulticast() ? QUdpSocket::ShareAddress | QUdpSocket::ReuseAddressHint
                                               : QUdpSocket::BindMode(QUdpSocket::DontShareAddress);
    require(receiver->bind(bindAddress, quint16(port), bindMode),
      "MIRROR_BIND_FAILED", receiver->errorString());
    if (address.isMulticast()) {
      const QHostAddress local(config.value("interfaceAddress").toString());
      QNetworkInterface selected;
      if (config.contains("interfaceAddress")) {
        require(!local.isNull(), "MIRROR_INVALID", "镜像接收网卡地址无效。");
        for (const auto& iface : QNetworkInterface::allInterfaces())
          for (const auto& candidate : iface.addressEntries()) if (candidate.ip() == local) selected = iface;
        require(selected.isValid(), "MIRROR_INTERFACE_INVALID", "镜像接收网卡地址不属于本机。");
      }
      const bool joined = selected.isValid() ? receiver->joinMulticastGroup(address, selected) : receiver->joinMulticastGroup(address);
      require(joined, "MIRROR_JOIN_FAILED", receiver->errorString());
    }
    auto* socket = receiver.get();
    QObject::connect(socket, &QUdpSocket::readyRead, socket, [this, key] { drainMirror(key); });
    mirrors.emplace(key, Mirror{std::move(receiver), QSet<QString>{run.id}});
    run.mirrorKey = key;
  }
  void drainMirror(const QString& key) {
    const auto found = mirrors.find(key);
    if (found == mirrors.end()) return;
    auto& mirror = found->second;
    for (int i = 0; i < 256 && mirror.socket->hasPendingDatagrams(); ++i) {
      const auto datagram = mirror.socket->receiveDatagram(65527);
      if (!datagram.isValid()) continue;
      const ObservedCommand observation{datagram.data(), {}, utcNowNs(), QStringLiteral("udp-mirror"), {}};
      for (const auto& id : mirror.listeners) {
        const auto run = runs.find(id);
        if (run != runs.end() && run->second->active()) buffer(*run->second, observation);
      }
    }
    if (mirror.socket->hasPendingDatagrams()) QTimer::singleShot(0, mirror.socket.get(), [this, key] { drainMirror(key); });
  }
  void closeMirror(Run& run) {
    if (run.mirrorKey.isEmpty()) return;
    const auto found = mirrors.find(std::exchange(run.mirrorKey, {}));
    if (found == mirrors.end()) return;
    found->second.listeners.remove(run.id);
    if (found->second.listeners.isEmpty()) mirrors.erase(found);
  }
  qint64 eventTail(const QString& modelId) {
    QSqlQuery query(events.database());
    query.prepare("SELECT COALESCE(MAX(seq),0) FROM events WHERE modelId=?");
    query.addBindValue(modelId);
    require(query.exec() && query.next(), "EVENT_STORE_ERROR", query.lastError().text());
    return query.value(0).toLongLong();
  }
  void observeLocal(Run& run) {
    QSqlQuery query(events.database());
    query.prepare("SELECT seq,timestampUtc,body FROM events WHERE modelId=? AND seq>? AND type='tc.send.udpWritten' ORDER BY seq LIMIT 200");
    query.addBindValue(run.scope.modelId); query.addBindValue(run.eventCursor);
    require(query.exec(), "EVENT_STORE_ERROR", query.lastError().text());
    int count = 0;
    while (query.next()) {
      ++count;
      run.eventCursor = query.value(0).toLongLong();
      const auto details = QJsonDocument::fromJson(query.value(2).toByteArray()).object().value("details").toObject();
      auto observed = integer(details.value("sentAtNs"));
      if (!observed) observed = QDateTime::fromString(query.value(1).toString(), Qt::ISODateWithMs).toMSecsSinceEpoch() * qint64(1000000);
      buffer(run, {QByteArray::fromHex(details.value("hex").toString().toLatin1()),
        QByteArray::fromHex(details.value("commandHex").toString().toLatin1()), observed, QStringLiteral("local-tc"), details.value("targetType").toString()});
    }
    query.finish();
    if (count < 200) run.eventCursor = eventTail(run.scope.modelId);
  }
  bool stepUsesTelemetry(const QJsonObject& step, const QJsonObject& frozen) const {
    if (!atoms(step.value("dispatch").toObject().value("criteria_group").toObject()).isEmpty() || !atoms(step.value("expectation").toObject()).isEmpty()) return true;
    for (const auto& entry : frozen.value("compiled_branches").toArray()) {
      const auto branch = entry.toObject();
      if (!atoms(branch.value("criteria_group").toObject()).isEmpty() || !atoms(branch.value("expectation").toObject()).isEmpty()) return true;
    }
    return false;
  }
  void initializePlan(Run& run) {
    const auto spec = run.publication.value("specification").toObject();
    run.plan = spec.value("steps").toArray();
    run.warnOnTelemetryInterruption = spec.value("telemetry_interruption_warning").toObject().value("enabled").toBool();
    const auto monitor = monitorSnapshot(run);
    run.requiresTelemetry = !monitor.value("profile").toObject().isEmpty();
    run.selected = strings(run.item.value("selectedSteps").toArray(), "INVALID_STEP_SELECTION");
    for (const auto& entry : run.publication.value("frozen_steps").toArray()) run.frozen[stepId(entry.toObject())] = entry.toObject();
    for (int i = 0; i < run.plan.size(); ++i) {
      const auto step = run.plan.at(i).toObject();
      const auto id = stepId(step);
      require(!id.isEmpty() && !run.stepIndices.contains(id), "PUBLICATION_INVALID", "发布版本的步骤标识重复或缺失。");
      run.stepIndices[id] = i;
      const bool included = run.selected.contains(id);
      QJsonObject row{{"stepId", id}, {"name", stepName(step)}, {"kind", stepKind(step)}, {"diagnostics", QJsonArray{}},
        {"status", included ? "PENDING" : "SKIPPED_BY_SELECTION"}, {"phase", "QUEUED"}};
      if (step.contains("phase_id")) row["phaseId"] = step.value("phase_id");
      run.rows.append(row);
      if (included) {
        const auto frozen = run.frozen.value(id);
        require(validExpectationTiming(step.value("expectation").toObject()), "PUBLICATION_INVALID", "结果判读时间无效。");
        for (const auto& entry : frozen.value("compiled_branches").toArray())
          require(validExpectationTiming(entry.toObject().value("expectation").toObject()),
            "PUBLICATION_INVALID", "分支结果判读时间无效。");
        run.requiresTelemetry = run.requiresTelemetry || stepUsesTelemetry(step, frozen);
      }
    }
    if (run.item.contains("t0PresetSeconds")) run.t0Ns = -qRound64(run.item.value("t0PresetSeconds").toDouble() * 1000) * NsPerMs;
    run.f0Ns = run.item.contains("f0OffsetSeconds") ? -qRound64(run.item.value("f0OffsetSeconds").toDouble() * 1000) * NsPerMs : 0;

    const auto rawPhases = spec.value("phases").toArray();
    for (int pi = 0; pi < rawPhases.size(); ++pi) {
      const auto phObj = rawPhases.at(pi).toObject();
      const auto pid = phObj.value("phase_id").toString().trimmed();
      if (pid.isEmpty() || run.phaseIndexById.contains(pid)) continue;
      Run::PhaseRuntime ph;
      ph.id = pid;
      ph.name = phObj.value("name").toString(pid);
      ph.kind = phObj.value("kind").toString(pid == "__vts_initial_setup__" ? "INITIAL" : "PHASE");
      ph.parentId = phObj.value("parent_phase_id").toString().trimmed();
      ph.enter = phObj.value("enter").toObject();
      ph.exit = phObj.value("exit").toObject();
      if (!atoms(ph.enter).isEmpty() || !atoms(ph.exit).isEmpty()) run.requiresTelemetry = true;
      run.phaseIndexById.insert(pid, run.phases.size());
      run.phases.append(ph);
    }
    if (!run.phases.isEmpty()) {
      for (int si = 0; si < run.plan.size(); ++si) {
        const auto step = run.plan.at(si).toObject();
        if (!run.selected.contains(stepId(step))) continue;
        auto pid = step.value("phase_id").toString().trimmed();
        int depthGuard = 0;
        while (!pid.isEmpty() && run.phaseIndexById.contains(pid) && depthGuard++ < 8) {
          auto& ph = run.phases[run.phaseIndexById.value(pid)];
          ph.lastSelectedStepIndex = qMax(ph.lastSelectedStepIndex, si);
          pid = ph.parentId;
        }
      }
    }
  }
  Run& start(const QString& mode, const ResourceScope& scope, const QJsonObject& params, const QJsonObject& item, const QJsonObject& publication) {
    auto run = std::make_unique<Run>(scope, params.value("scope").toObject());
    run->id = newId();
    run->mode = mode;
    run->startedAtUtc = utcNow();
    run->publication = publication;
    run->item = item;
    const auto prefix = publicationLease(item.value("specificationId").toString(), item.value("publicationRevision").toInt());
    const auto leases = QFileInfo(queuePath(scope, true)).absoluteDir();
    run->publicationLock = std::make_unique<QLockFile>(leases.filePath(prefix + run->id.left(16) + ".lock"));
    run->publicationLock->setStaleLockTime(0);
    require(run->publicationLock->tryLock(0), "TEST_STORAGE_BUSY", "无法锁定运行所需的细则版本。");
    run->eventCursor = eventTail(scope.modelId);
    run->startedAtNs = utcNowNs();
    run->observationFloorNs = run->startedAtNs;
    if (item.contains("endStrategy")) run->endStrategy = normalizeEndStrategy(item.value("endStrategy"));
    else if (params.contains("endStrategy")) run->endStrategy = normalizeEndStrategy(params.value("endStrategy"));
    else run->endStrategy = normalizeEndStrategy(publication.value("specification").toObject().value("end_strategy"));
    if (mode != "EXECUTE") {
      const bool hasMirror = !params.value("mirror").toObject().isEmpty();
      if (params.contains("skipCommandWait")) run->skipCommandWait = params.value("skipCommandWait").toBool();
      else if (item.contains("skipCommandWait")) run->skipCommandWait = item.value("skipCommandWait").toBool();
      else if (item.contains("sendCommands") && !item.value("sendCommands").toBool()) run->skipCommandWait = !hasMirror;
      else if (params.contains("sendCommands") && !params.value("sendCommands").toBool()) run->skipCommandWait = !hasMirror;
    }
    initializePlan(*run);
    if (run->endStrategy.value("mode").toString() == "UNTIL_CONDITION") run->requiresTelemetry = true;
    // Recording belongs to the telemetry connection, including for runs
    // that do not themselves require telemetry (e.g. command-only tests).
    const auto status = tmCall(*run, "tm.recording.status").value("recording").toObject();
    // Freeze the same recorder identity for the archive and subsequent events.
    // A recording started later never belongs to this run implicitly.
    if (status.value("active").toBool())
      run->recordingContext = TmService::recordingContext(status.value("path").toString(), status.value("raw").toObject());
    if (run->requiresTelemetry || run->warnOnTelemetryInterruption) {
      run->tmFingerprint = tmCall(*run, "tm.testing.checkpoint");
      if (run->requiresTelemetry && run->execute()) {
        require(run->tmFingerprint.value("listening").toBool(), "TELEMETRY_NOT_LISTENING", "主动执行前请开始接收遥测。");
        verifyTelemetryFingerprint(*run, run->tmFingerprint, true);
      } else if (run->requiresTelemetry) verifyReviewedTelemetryProtocol(*run, run->tmFingerprint, true);
    }
    if (run->execute()) {
      const auto path = QFileInfo(queuePath(scope, true)).absolutePath();
      run->executionLock = std::make_unique<QLockFile>(QDir(path).filePath("execute.lock"));
      run->controlLease = tc.claimControl();
      run->executionLock->setStaleLockTime(0);
      require(run->executionLock->tryLock(0), "EXECUTE_BUSY", "该型号已有另一运行实例在主动执行。");
    } else openMirror(*run, params.value("mirror").toObject());
    auto& active = *run;
    const auto id = run->id;
    while (runs.size() >= MaximumRecentRuns + MaximumJudgeSessions) {
      auto oldest = runs.end();
      for (auto it = runs.begin(); it != runs.end(); ++it) {
        if (!it->second->active() && it->second->unpersistedEvidence.isEmpty() && (oldest == runs.end() || it->second->finishedAtUtc < oldest->second->finishedAtUtc)) oldest = it;
      }
      if (oldest == runs.end()) break;
      runs.erase(oldest);
    }
    active.clock.start();
    try {
      initializeMonitor(active);
      publishEvent(active, "test.run.started", mode, mode == "EXECUTE" ? QStringLiteral("主动执行已由操作员授权。") : QStringLiteral("伴随判读已开始。"));
    } catch (...) {
      closeMirror(active);
      for (const auto& key : active.activeMonitors.keys()) {
        try { consumeMonitor(active, key, "finish", "TEST_INTERRUPTED"); } catch (...) {}
      }
      throw;
    }
    runs.emplace(id, std::move(run));
    if (active.execute() && dispatchStop) dispatchStop->bind(active.scope.modelId, id);
    // A short delay in one run must not increase polling in other sessions.
    active.timer.setSingleShot(true);
    active.timer.setTimerType(Qt::PreciseTimer);
    QObject::connect(&active.timer, &QTimer::timeout, &active.timer, [this, &active] { tick(active); });
    active.timer.start(0);
    return active;
  }
  QJsonObject startExecute(const ResourceScope& scope, const QJsonObject& params) {
    require(!executingRun(), "EXECUTE_BUSY", "已有主动执行任务运行。");
    const auto grantId = params.value("grantId").toString();
    const auto it = grants.find(grantId);
    require(it != grants.end() && it->modelId == scope.modelId && it->expires > QDateTime::currentMSecsSinceEpoch(),
      "APPROVAL_EXPIRED", "发令审核已过期或已使用，请重新审阅。");
    const auto grant = *it;
    verifyOperator(scope, secret, grant.binding, params);
    // Consume the authorization before creating any dispatchable run.
    grants.erase(it);
    const auto queueLock = lockQueue(scope);
    const auto publication = selectedPublication(scope, grant.item);
    require(publication.value("snapshot_sha256") == grant.publication.value("snapshot_sha256"), "PUBLICATION_CHANGED", "审核后已发布版本的指纹改变，请重新审阅。");
    const auto queued = grant.item.value("queueItemId").toString();
    QJsonArray remaining;
    if (!queued.isEmpty()) {
      remaining = readQueue(scope);
      const auto index = itemIndex(remaining, queued);
      require(remaining.at(index).toObject() == grant.item, "TEST_QUEUE_CHANGED", "审核后队列项或所选步骤已改变，请重新审阅。");
      remaining.removeAt(index);
    }
    auto& run = start("EXECUTE", scope, params, grant.item, publication);
    if (!queued.isEmpty()) {
      try { writeQueue(scope, remaining); }
      catch (...) { finish(run, "STOPPED", "TEST_QUEUE_SAVE_FAILED", "队列状态无法保存，本次执行未发送任何指令。"); throw; }
    }
    return ok({{"run", json(run)}});
  }
  QJsonObject startJudge(const ResourceScope& scope, const QJsonObject& params) {
    int count = 0;
    for (const auto& [id, run] : runs) if (run->active() && !run->execute()) ++count;
    require(count < MaximumJudgeSessions, "JUDGE_LIMIT", "伴随判读会话已达上限。");
    const auto queued = params.value("queueItemId").toString();
    QJsonArray remaining;
    const auto queueLock = lockQueue(scope);
    QJsonObject item, publication;
    if (!queued.isEmpty()) {
      remaining = readQueue(scope);
      const auto index = itemIndex(remaining, queued);
      item = withTiming(remaining.at(index).toObject(), params);
      publication = selectedPublication(scope, item);
      validateSelection(publication, item);
      remaining.removeAt(index);
    } else {
      publication = selectedPublication(scope, params);
      auto start = params;
      const auto id = params.value("startStepId").toString();
      if (!id.isEmpty()) {
        QJsonArray suffix;
        bool found = false;
        for (const auto& entry : publication.value("specification").toObject().value("steps").toArray()) {
          const auto candidate = stepId(entry.toObject());
          if (candidate == id) found = true;
          if (found) suffix.append(candidate);
        }
        require(found, "INVALID_START_STEP", "指定起始步不属于此发布版本。");
        start["selectedSteps"] = suffix;
      }
      item = makeItem(publication, start);
    }
    auto& run = this->start("JUDGE", scope, params, item, publication);
    if (!queued.isEmpty()) {
      try { writeQueue(scope, remaining); }
      catch (...) { finish(run, "STOPPED", "TEST_QUEUE_SAVE_FAILED", "队列状态无法保存。"); throw; }
    }
    return ok({{"run", json(run)}});
  }
  void verifyReviewedTelemetryProtocol(const Run& run, const QJsonObject& current, bool checkFiles) const {
    const auto version = current.value("protocolVersion").toString();
    const auto resource = current.value("resourceId").toString();
    require(!version.isEmpty() && !resource.isEmpty(), "PROTOCOL_REQUIRED", "当前型号未加载遥测协议。");
    const auto dependencies = run.publication.value("dependency_fingerprint").toObject();
    const auto reviewed = dependencies.value("tm_protocol_sha256").toString();
    const auto reviewedResource = dependencies.value("tm_protocol_resource_id").toString();
    require((reviewed.isEmpty() || reviewed == version) && (reviewedResource.isEmpty() || reviewedResource == resource),
      "TELEMETRY_CHANGED", "当前遥测协议不同于审核时版本。");
    if (checkFiles) require(fileVersion(run.scope.resolveKind(resource, "tm_protocol")) == version,
      "TELEMETRY_CHANGED", "当前已登记的遥测协议文件在运行期间发生变化。");
  }
  void verifyTelemetryFingerprint(const Run& run, const QJsonObject& current, bool checkFiles) const {
    for (const auto& key : {"protocolVersion", "resourceId", "generation", "receiverEpoch"})
      require(current.value(key) == run.tmFingerprint.value(key), "TELEMETRY_CHANGED", "遥测协议或监听代次已改变，测试已保护停止。");
    verifyReviewedTelemetryProtocol(run, current, checkFiles);
  }
  void ensureSafety(Run& run, bool beforeSend = false) {
    const bool checkFiles = beforeSend || run.clock.elapsed() - run.lastSafetyAt >= GuardPollMs;
    if (!checkFiles) return;
    run.lastSafetyAt = run.clock.elapsed();
    if (run.requiresTelemetry || run.warnOnTelemetryInterruption) {
      const auto now = tmCall(run, "tm.testing.checkpoint");
      if (run.requiresTelemetry) {
        require(now.value("listening").toBool(), "TELEMETRY_STOPPED", "遥测监听已停止，主动执行急停。");
        verifyTelemetryFingerprint(run, now, true);
      }
      checkTelemetryInterruption(run, now);
    }
    if (!beforeSend) {
      // Any remaining selected target can invalidate the batch. Resource checks
      // for the active step also run before each individual physical write.
      QSet<QString> verifiedInterfaces, verifiedResources;
      for (int i = run.index; i < run.plan.size(); ++i) {
        const auto id = stepId(run.plan.at(i).toObject());
        if (!run.selected.contains(id)) continue;
        for (const auto& entry : allCommands(run.frozen.value(id))) {
          const auto command = entry.toObject();
          const auto key = command.value("interface_snapshot").toObject().value("interfaceId").toString(command.value("target_type").toString());
          if (i == run.index) {
            const auto signature = compact({{"interface", command.value("interface_snapshot")}, {"resource", command.value("dependency")}});
            if (!verifiedResources.contains(signature)) {
              tc.checkFrozenForTesting(run.scope, command, true);
              verifiedResources.insert(signature);
              verifiedInterfaces.insert(key);
            }
          } else if (!verifiedInterfaces.contains(key)) {
            tc.checkFrozenForTesting(run.scope, command, false);
            verifiedInterfaces.insert(key);
          }
        }
      }
    }
  }
  void checkTelemetryInterruption(Run& run, const QJsonObject& checkpoint) {
    if (!run.warnOnTelemetryInterruption) return;
    const auto config = run.publication.value("specification").toObject().value("telemetry_interruption_warning").toObject();
    const auto channels = checkpoint.value("telemetryHealth").toObject().value("channels").toArray();
    const auto alarms = TelemetryHealth::interruptions(channels, run.startedAtNs, utcNowNs(),
      config.value("timeout_ms").toInt(3000), run.telemetryInterruptions);
    for (const auto& alarm : alarms)
      abnormal(run, "TELEMETRY_INTERRUPTION", alarm.toObject().value("message").toString(), QJsonArray{alarm});
  }
  void startMonitor(Run& run, const QString& key, const QJsonObject& profile, const QJsonArray& ids,
                    const QJsonArray& excludes, const QString& action, const QJsonObject& guard = {}) {
    const auto monitorId = run.id + '/' + key;
    const auto result = tmCall(run, "tm.testing.monitor.start", {{"monitorId", monitorId}, {"profile", profile}, {"ruleIds", ids}, {"excludedRuleIds", excludes}});
    if (result.value("started").toBool()) run.activeMonitors.insert(key, ActiveMonitor{action, guard});
  }
  bool consumeMonitor(Run& run, const QString& key, const QString& operation, const QString& reason = {}) {
    QJsonObject params{{"monitorId", run.id + '/' + key}};
    if (!reason.isEmpty()) params["reason"] = reason;
    const auto reply = tmCall(run, "tm.testing.monitor." + operation, params);
    const auto monitor = run.activeMonitors.value(key);
    bool abort = false;
    for (const auto& value : reply.value("events").toArray()) {
      auto event = value.toObject();
      event["test_monitor_scope"] = monitor.guard.isEmpty() ? "GLOBAL" : "PHASE";
      if (!monitor.guard.isEmpty()) {
        if (monitor.guard.contains("start_step_id")) event["phase_start_step_id"] = monitor.guard.value("start_step_id");
        if (monitor.guard.contains("end_step_id")) event["phase_end_step_id"] = monitor.guard.value("end_step_id");
        if (monitor.guard.contains("phase_id")) event["phase_id"] = monitor.guard.value("phase_id");
        if (monitor.guard.contains("phase_name")) event["phase_name"] = monitor.guard.value("phase_name");
        if (monitor.guard.contains("until_phase_id")) event["until_phase_id"] = monitor.guard.value("until_phase_id");
      }
      run.monitorEvents.append(event);
      const auto kind = event.value("kind").toString();
      if (kind == "JUDGEMENT_CYCLE_ENDED" || kind == "RULE_INCOMPLETE") {
        const auto result = event.value("evidence").toObject().value("result").toString();
        if (result == "INDETERMINATE") run.monitorIncomplete = true;
        if (result == "FAIL") run.anyFailed = run.monitorFailed = true;
      }
      const auto related = event.value("related_event_id").toString();
      const bool isLoss = kind == "RULE_FAILED" && !run.monitorAlarmIds.contains(related);
      const bool alarm = monitoringEventIsNewAlarm(event) || isLoss;
      QString verdictId;
      if (!event.value("rule_id").toString().isEmpty() && (alarm || monitoringEventIsImportant(event)
          || kind == "EVENT_STARTED" || kind == "EVENT_ENDED" || kind == "JUDGEMENT_CYCLE_STARTED"
          || kind == "JUDGEMENT_CYCLE_ENDED" || kind == "RULE_PASSED" || kind == "RULE_COMPLETED"))
        verdictId = publishVerdict(run, event, alarm);
      if (alarm) {
        run.monitorAlarmIds.insert(event.value("event_id").toString());
        run.anyFailed = true;
        run.monitorFailed = true;
        abnormal(run, "PROCESS_MONITOR_ALARM", QStringLiteral("过程准则告警：%1").arg(event.value("rule_name").toString()), QJsonArray{event}, verdictId);
        const auto eventRuleId = event.value("rule_id").toString(event.value("ruleId").toString());
        const auto action = key == "whole"
          ? run.wholeRuleActions.value(eventRuleId, monitor.action)
          : monitor.action;
        abort = abort || (run.execute() && action == "ABORT_TEST");
      }
    }
    return abort;
  }
  static QJsonObject monitorSnapshot(const QJsonObject& publication) {
    if (publication.contains("monitoring_snapshot")) return publication.value("monitoring_snapshot").toObject();
    return publication.value("specification").toObject().value("monitoring_snapshot").toObject();
  }
  static QJsonObject monitorSnapshot(const Run& run) { return monitorSnapshot(run.publication); }
  void initializeMonitor(Run& run) {
    const auto snap = monitorSnapshot(run);
    const auto profile = snap.value("profile").toObject();
    if (profile.isEmpty()) return;
    QSet<QString> scopedIds;
    QJsonArray scoped;
    for (const auto& entry : snap.value("step_scoped_guards").toArray()) {
      const auto ruleId = entry.toObject().value("rule_id").toString();
      if (!ruleId.isEmpty() && !scopedIds.contains(ruleId)) {
        scopedIds.insert(ruleId);
        scoped.append(ruleId);
      }
    }
    const auto phaseBindings = snap.value("phaseBindings").toObject();
    QHash<QString, QString> ruleActionMap;
    QSet<QString> enabledRuleIds;
    for (const auto& group : profile.value("groups").toArray()) {
      for (const auto& entry : group.toObject().value("rules").toArray()) {
        const auto rule = entry.toObject();
        const auto ruleId = rule.value("rule_id").toString(rule.value("ruleId").toString());
        if (ruleId.isEmpty()) continue;
        if (rule.value("enabled").toBool(true)) enabledRuleIds.insert(ruleId);
        const auto action = rule.value("alarm_action").toString("ALARM").trimmed().toUpper();
        ruleActionMap.insert(ruleId, action == "ABORT_TEST" ? QStringLiteral("ABORT_TEST") : QStringLiteral("ALARM"));
      }
    }
    run.phaseRuleBindings.clear();
    for (auto it = phaseBindings.constBegin(); it != phaseBindings.constEnd(); ++it) {
      const auto ruleId = it.key();
      const auto b = it.value().toObject();
      const auto startPid = b.value("phase_id").toString().trimmed();
      if (ruleId.isEmpty() || startPid.isEmpty() || !run.phaseIndexById.contains(startPid)) continue;
      if (!scopedIds.contains(ruleId)) {
        scopedIds.insert(ruleId);
        scoped.append(ruleId);
      }
      if (!enabledRuleIds.contains(ruleId)) continue;
      const auto endMode = b.value("end_mode").toString("PHASE_END");
      const QString endPid = endMode == "UNTIL_PHASE_END"
        ? b.value("until_phase_id").toString(startPid).trimmed()
        : endMode == "SESSION_END" ? QString{} : startPid;
      run.phaseRuleBindings.append({ruleId, startPid, endPid, ruleActionMap.value(ruleId, QStringLiteral("ALARM"))});
    }
    run.wholeRuleActions.clear();
    for (const auto& group : profile.value("groups").toArray()) {
      for (const auto& entry : group.toObject().value("rules").toArray()) {
        const auto rule = entry.toObject();
        const auto ruleId = rule.value("rule_id").toString(rule.value("ruleId").toString());
        if (ruleId.isEmpty() || scopedIds.contains(ruleId)) continue;
        const auto action = rule.value("alarm_action").toString("ALARM").trimmed().toUpper();
        run.wholeRuleActions.insert(ruleId, action == "ABORT_TEST" ? QStringLiteral("ABORT_TEST") : QStringLiteral("ALARM"));
      }
    }
    startMonitor(run, "whole", profile, {}, scoped, "ALARM");
  }
  static QString phaseMonitorKey(qsizetype index) {
    return QStringLiteral("phase-%1").arg(index);
  }
  void monitorAtStepStart(Run& run) {
    const auto snap = monitorSnapshot(run);
    const auto profile = snap.value("profile").toObject();
    const auto guards = snap.value("step_scoped_guards").toArray();
    for (qsizetype i = 0; i < guards.size(); ++i) {
      const auto guard = guards.at(i).toObject();
      const auto id = guard.value("rule_id").toString();
      const auto first = run.stepIndices.value(guard.value("start_step_id").toString(), -1);
      const auto last = run.stepIndices.value(guard.value("end_step_id").toString(), -1);
      require(first >= 0 && last >= first && !id.isEmpty(), "PUBLICATION_INVALID", "过程准则区间绑定无效。");
      const auto key = phaseMonitorKey(i);
      if (first <= run.index && run.index <= last && !run.activeMonitors.contains(key))
        startMonitor(run, key, profile, QJsonArray{id}, {}, guard.value("violation_action").toString("ALARM"), guard);
    }
  }
  bool monitorAtStepEnd(Run& run, int through) {
    bool abort = false;
    const auto guards = monitorSnapshot(run).value("step_scoped_guards").toArray();
    for (qsizetype i = 0; i < guards.size(); ++i) {
      const auto guard = guards.at(i).toObject();
      const auto key = phaseMonitorKey(i);
      const auto last = run.stepIndices.value(guard.value("end_step_id").toString(), -1);
      if (run.index <= last && last <= through && run.activeMonitors.contains(key)) {
        abort = consumeMonitor(run, key, "finish", "PHASE_COMPLETED") || abort;
        run.activeMonitors.remove(key);
      }
    }
    return abort;
  }
  bool pollMonitors(Run& run) {
    for (const auto& key : run.activeMonitors.keys()) if (consumeMonitor(run, key, "poll")) return true;
    return false;
  }
  static QString phaseRuleMonitorKey(const QString& ruleId) {
    return QStringLiteral("prule-%1").arg(ruleId);
  }
  void startPhaseBoundMonitors(Run& run, const Run::PhaseRuntime& ph) {
    const auto profile = monitorSnapshot(run).value("profile").toObject();
    if (profile.isEmpty()) return;
    for (const auto& binding : run.phaseRuleBindings) {
      if (binding.startPhaseId != ph.id) continue;
      const auto key = phaseRuleMonitorKey(binding.ruleId);
      if (run.activeMonitors.contains(key)) continue;
      QJsonObject guard{{"phase_id", ph.id}, {"phase_name", ph.name}};
      if (!binding.endPhaseId.isEmpty() && binding.endPhaseId != ph.id) {
        guard["until_phase_id"] = binding.endPhaseId;
      }
      startMonitor(run, key, profile, QJsonArray{binding.ruleId}, {}, binding.action, guard);
    }
  }
  bool stopPhaseBoundMonitors(Run& run, const Run::PhaseRuntime& phase) {
    bool abort = false;
    for (const auto& binding : run.phaseRuleBindings) {
      if (binding.endPhaseId != phase.id) continue;
      const auto key = phaseRuleMonitorKey(binding.ruleId);
      if (!run.activeMonitors.contains(key)) continue;
      const bool early = phase.lastSelectedStepIndex >= run.index;
      abort = consumeMonitor(run, key, "finish", early ? "TEST_INTERRUPTED" : "PHASE_COMPLETED") || abort;
      run.activeMonitors.remove(key);
    }
    return abort;
  }
  bool exitPhaseAt(Run& run, int phaseIdx, qint64 now) {
    bool abort = false;
    auto& ph = run.phases[phaseIdx];
    if (ph.status != "ACTIVE") return false;
    // Parent-exit hard cutoff: close any active or waiting child subphases first.
    for (int ci = 0; ci < run.phases.size(); ++ci) {
      if (run.phases[ci].parentId != ph.id) continue;
      if (run.phases[ci].status == "ACTIVE") abort = exitPhaseAt(run, ci, now) || abort;
      else if (run.phases[ci].status == "WAITING_ENTER" || run.phases[ci].status == "PENDING")
        run.phases[ci].status = QStringLiteral("SKIPPED");
    }
    ph.status = QStringLiteral("COMPLETED");
    ph.exitedAtNs = now;
    ph.exitedAtUtc = utcNow();
    run.phaseContinuity.remove(QStringLiteral("phase-exit:") + ph.id);
    abort = stopPhaseBoundMonitors(run, ph) || abort;
    publishEvent(run, "test.phase.exited", "OK", QStringLiteral("阶段已结束：%1").arg(ph.name),
      {{"phaseId", ph.id}, {"phaseName", ph.name}});
    return abort;
  }
  void enterPhaseAt(Run& run, int phaseIdx, qint64 now) {
    auto& ph = run.phases[phaseIdx];
    ph.status = QStringLiteral("ACTIVE");
    ph.enteredAtNs = now;
    ph.enteredAtUtc = utcNow();
    ph.exitMatchedAtNs = -1;
    run.phaseContinuity.remove(QStringLiteral("phase-enter:") + ph.id);
    if (ph.exit.value("mode").toString() == "CONDITION" && !atoms(ph.exit).isEmpty()) {
      ph.exitContext = captureTrigger(run, ph.exit, QStringLiteral("phase-exit:") + ph.id);
    }
    startPhaseBoundMonitors(run, ph);
    publishEvent(run, "test.phase.entered", "OK", QStringLiteral("进入阶段：%1").arg(ph.name),
      {{"phaseId", ph.id}, {"phaseName", ph.name}});
  }
  bool hasAutonomousPhasesRemaining(const Run& run) const {
    for (const auto& ph : run.phases) {
      if (ph.status == "COMPLETED" || ph.status == "FAILED" || ph.status == "SKIPPED") continue;
      const auto em = ph.enter.value("mode").toString();
      const auto xm = ph.exit.value("mode").toString();
      if (ph.status == "WAITING_ENTER" && em == "CONDITION") return true;
      if (ph.status == "PENDING" && (em == "CONDITION" || xm == "CONDITION" || xm == "DURATION")) return true;
      if (ph.status == "ACTIVE" && (xm == "CONDITION" || xm == "DURATION")) return true;
    }
    return false;
  }
  // Returns true if run should terminate immediately (either aborted by monitor or phase transition failed in EXECUTE).
  bool childrenReady(const Run& run, const QString& parent) const {
    for (const auto& child : run.phases) {
      if (child.parentId != parent) continue;
      if (child.status == "PENDING" || child.status == "WAITING_ENTER") return false;
      if (child.status != "ACTIVE") continue;
      const auto mode = child.exit.value("mode").toString("NEXT_PHASE");
      if ((mode != "NEXT_PHASE" && mode != "PARENT_EXIT") || run.index <= child.lastSelectedStepIndex
          || !childrenReady(run, child.id)) return false;
    }
    return true;
  }
  bool tickPhases(Run& run) {
    if (run.phases.isEmpty()) return false;
    bool changed = true;
    int guardLoops = 0;
    while (changed && guardLoops++ <= 2 * run.phases.size()) {
      changed = false;
      const qint64 now = run.timeNs();
      // Collect distinct parent scopes ("" for root, plus any ACTIVE parent phase IDs).
      QStringList activeParents{QString{}};
      for (const auto& ph : run.phases) if (ph.status == "ACTIVE") activeParents.append(ph.id);

      for (const auto& parentId : activeParents) {
        if (!parentId.isEmpty() && run.phases[run.phaseIndexById.value(parentId)].status != "ACTIVE") continue;
        QVector<int> siblings;
        for (int i = 0; i < run.phases.size(); ++i) {
          if (run.phases[i].parentId == parentId) siblings.append(i);
        }
        for (int k = 0; k < siblings.size(); ++k) {
          const int idx = siblings[k];
          auto& ph = run.phases[idx];
          if (ph.status == "COMPLETED" || ph.status == "FAILED" || ph.status == "SKIPPED") continue;

          if (ph.status == "ACTIVE") {
            const auto exitMode = ph.exit.value("mode").toString(ph.kind == "INITIAL" ? "STEPS_COMPLETED" : "NEXT_PHASE");
            const auto timeout = ph.exit.value("timeout_ms").toInteger();
            if (exitMode == "CONDITION" && timeout > 0 && now - ph.enteredAtNs > delayNs(timeout)
                && (ph.exitMatchedAtNs < 0 || ph.exitMatchedAtNs + delayNs(ph.exit.value("stable_for_ms").toInteger()) > ph.enteredAtNs + delayNs(timeout))) {
              ph.status = "FAILED";
              ph.exitedAtNs = now; ph.exitedAtUtc = utcNow();
              ph.failureReason = QStringLiteral("等待阶段「%1」退出条件超时。").arg(ph.name);
              finish(run,"FAIL","PHASE_EXIT_TIMEOUT",ph.failureReason);
              return true;
            }
            if (exitMode == "STEPS_COMPLETED") {
              const bool stepsDone = ph.lastSelectedStepIndex < 0 || run.index > ph.lastSelectedStepIndex;
              const bool childrenDone = childrenReady(run, ph.id);
              if (stepsDone && childrenDone) {
                if (exitPhaseAt(run, idx, now)) {
                  finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
                  return true;
                }
                changed = true;
                break;
              }
            } else if (exitMode == "DURATION") {
              const qint64 durNs = delayNs(ph.exit.value("duration_ms").toInteger());
              if (now - ph.enteredAtNs >= durNs) {
                if (exitPhaseAt(run, idx, now)) {
                  finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
                  return true;
                }
                changed = true;
                break;
              } else {
                const qint64 wake = ph.enteredAtNs + durNs;
                run.wakeAtNs = run.wakeAtNs ? qMin(*run.wakeAtNs, wake) : wake;
              }
            } else if (exitMode == "CONDITION" && !atoms(ph.exit).isEmpty()) {
              QJsonArray diag;
              const qint64 stableMs = ph.exit.value("stable_for_ms").toInteger();
              const bool okExit = evaluate(run, ph.exit, ph.exitContext, diag, stableMs, ph.exitMatchedAtNs,
                                           QStringLiteral("phase-exit:") + ph.id) == "TRUE";
              if (!okExit) ph.exitMatchedAtNs = -1;
              else {
                if (ph.exitMatchedAtNs < 0) ph.exitMatchedAtNs = now;
                const qint64 stableAt = ph.exitMatchedAtNs + delayNs(stableMs);
                if (now >= stableAt) {
                  if (exitPhaseAt(run, idx, now)) {
                    finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
                    return true;
                  }
                  changed = true;
                  break;
                }
                run.wakeAtNs = run.wakeAtNs ? qMin(*run.wakeAtNs, stableAt) : stableAt;
              }
            }
            // If exitMode == "NEXT_PHASE" and all steps of `ph` are done, allow sibling `k + 1` to listen for its enter condition!
            const bool canLookAhead = exitMode == "NEXT_PHASE" && childrenReady(run,ph.id) &&
              (ph.lastSelectedStepIndex < 0 || run.index > ph.lastSelectedStepIndex) && (k + 1 < siblings.size());
            if (!canLookAhead) break;
            continue;
          }

          // `ph` is PENDING or WAITING_ENTER. Check if predecessor allows `ph` to listen.
          if (k > 0) {
            const auto& prev = run.phases[siblings[k - 1]];
            const bool prevFinished = prev.status == "COMPLETED" || prev.status == "FAILED" || prev.status == "SKIPPED";
            const bool prevHandoverReady = prev.status == "ACTIVE" &&
              prev.exit.value("mode").toString("NEXT_PHASE") == "NEXT_PHASE" &&
              (prev.lastSelectedStepIndex < 0 || run.index > prev.lastSelectedStepIndex);
            if (!prevFinished && !prevHandoverReady) break;
          }

          if (ph.status == "PENDING") {
            ph.status = QStringLiteral("WAITING_ENTER");
            ph.waitStartedNs = now;
            ph.matchedAtNs = -1;
            if (ph.enter.value("mode").toString() == "CONDITION" && !atoms(ph.enter).isEmpty()) {
              ph.enterContext = captureTrigger(run, ph.enter, QStringLiteral("phase-enter:") + ph.id);
            }
          }

          const auto enterMode = ph.enter.value("mode").toString(ph.kind == "INITIAL" ? "IMMEDIATE" : "AFTER_PREVIOUS");
          if (enterMode != "CONDITION" || atoms(ph.enter).isEmpty()) {
            if (k > 0 && run.phases[siblings[k - 1]].status == "ACTIVE") {
              if (exitPhaseAt(run, siblings[k - 1], now)) {
                finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
                return true;
              }
            }
            enterPhaseAt(run, idx, now);
            changed = true;
            break;
          }

          QJsonArray diag;
          const qint64 stableMs = ph.enter.value("stable_for_ms").toInteger();
          const qint64 timeoutMs = ph.enter.value("timeout_ms").toInteger();
          const bool matched = evaluate(run, ph.enter, ph.enterContext, diag, stableMs, ph.matchedAtNs,
                                        QStringLiteral("phase-enter:") + ph.id) == "TRUE";
          const qint64 deadline = ph.waitStartedNs + delayNs(timeoutMs);
          if (!matched) ph.matchedAtNs = -1;
          else {
            if (ph.matchedAtNs < 0) ph.matchedAtNs = now;
            const qint64 stableAt = ph.matchedAtNs + delayNs(stableMs);
            if (timeoutMs == 0 || stableAt <= deadline) {
              if (now >= stableAt) {
                if (k > 0 && run.phases[siblings[k - 1]].status == "ACTIVE") {
                  if (exitPhaseAt(run, siblings[k - 1], now)) {
                    finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
                    return true;
                  }
                }
                enterPhaseAt(run, idx, now);
                changed = true;
                break;
              }
              run.wakeAtNs = run.wakeAtNs ? qMin(*run.wakeAtNs, stableAt) : stableAt;
            }
          }
          if (timeoutMs > 0) {
            if (now >= deadline) {
              ph.status = QStringLiteral("FAILED");
              ph.failureReason = QStringLiteral("等待阶段「%1」进入条件超时。").arg(ph.name);
              run.anyFailed = true;
              const auto eventId = publishVerdict(run, {{"test_monitor_scope", "PHASE"}, {"kind", "STEP_FAILED"},
                {"rule_id", ph.id}, {"rule_name", ph.name},
                {"evidence", QJsonObject{{"criteria", diag}, {"reason", "PHASE_TRANSITION_TIMEOUT"}}}}, true);
              abnormal(run, "PHASE_TRANSITION_TIMEOUT", ph.failureReason, diag, eventId);
              if (run.execute()) {
                finish(run, "FAIL", "PHASE_TRANSITION_TIMEOUT", ph.failureReason);
                return true;
              }
              changed = true;
              break;
            }
            run.wakeAtNs = run.wakeAtNs ? qMin(*run.wakeAtNs, deadline) : deadline;
          }
          break;
        }
        if (changed) break;
      }
    }
    return false;
  }
  static int nextSelectedStep(const Run& run, int index) {
    while (index < run.plan.size() && !run.selected.contains(stepId(run.plan.at(index).toObject()))) ++index;
    return index;
  }
  enum class ConditionState { Waiting, Satisfied, TimedOut };
  // Only a continuous run of TRUE counts. With no time limit and no active
  // stability window, leave wakeAtNs unset for the normal telemetry poll.
  ConditionState checkCondition(Run& run, bool matches, qint64 now, qint64 stableMs, qint64 timeoutMs) {
    run.wakeAtNs.reset();
    const auto deadline = run.phaseStartedNs + delayNs(timeoutMs);
    if (!matches) run.matchedAtNs = -1;
    else {
      if (run.matchedAtNs < 0) run.matchedAtNs = now;
      const auto stableAt = run.matchedAtNs + delayNs(stableMs);
      if (timeoutMs == 0 || stableAt <= deadline) {
        if (now >= stableAt) return ConditionState::Satisfied;
        run.wakeAtNs = stableAt;
      }
    }
    if (timeoutMs > 0) {
      if (now >= deadline) return ConditionState::TimedOut;
      if (!run.wakeAtNs) run.wakeAtNs = deadline;
    }
    return ConditionState::Waiting;
  }
  void enterPostMonitor(Run& run) {
    run.continuity.clear();
    run.activePhase = "POST_MONITOR";
    run.postMonitorStartedNs = run.timeNs();
    run.phaseStartedNs = run.postMonitorStartedNs;
    run.matchedAtNs = -1;
    run.wakeAtNs.reset();
    const auto mode = run.endStrategy.value("mode").toString("IMMEDIATE");
    if (mode == "UNTIL_CONDITION") {
      const auto group = run.endStrategy.value("criteriaGroup").toObject();
      run.postMonitorContext = captureTrigger(run, group);
      run.postMonitorReadyNs = run.postMonitorStartedNs + delayNs(run.endStrategy.value("startDelayMs").toInteger());
      run.wakeAtNs = run.postMonitorReadyNs;
    } else if (mode == "FIXED_DURATION") {
      run.wakeAtNs = run.postMonitorStartedNs + delayNs(run.endStrategy.value("durationMs").toInteger());
    }
    publishEvent(run, "test.run.postMonitoring", "RUNNING", QStringLiteral("步骤已完成，继续执行过程监视。"), {{"endStrategy", run.endStrategy}});
  }
  void evaluatePostMonitor(Run& run) {
    const auto mode = run.endStrategy.value("mode").toString("MANUAL");
    if (run.phaseFollowActive && mode == "IMMEDIATE") {
      if (!hasAutonomousPhasesRemaining(run)) {
        finish(run, run.anyFailed ? QStringLiteral("FAIL") : QStringLiteral("PASS"));
      }
      return;
    }
    const qint64 elapsed = run.timeNs() - run.postMonitorStartedNs;
    if (mode == "FIXED_DURATION") {
      const qint64 required = delayNs(run.endStrategy.value("durationMs").toInteger());
      if (elapsed >= required) {
        finish(run, run.anyFailed ? QStringLiteral("FAIL") : QStringLiteral("PASS"));
      } else {
        run.wakeAtNs = run.postMonitorStartedNs + required;
      }
      return;
    }
    if (mode == "UNTIL_CONDITION") {
      if (run.timeNs() < run.postMonitorReadyNs) {
        run.wakeAtNs = run.postMonitorReadyNs;
        return;
      }
      if (!run.postMonitorEndNs) {
        const auto group = run.endStrategy.value("criteriaGroup").toObject();
        QJsonArray diagnostics;
        const auto stableFor = run.endStrategy.value("stableForMs").toInteger();
        const bool matches = evaluate(run, group, run.postMonitorContext, diagnostics,
                                      stableFor, run.matchedAtNs) == "TRUE";
        const auto now = run.timeNs();
        const auto state = checkCondition(run, matches, now, stableFor,
          run.endStrategy.value("timeoutMs").toInteger());
        if (state == ConditionState::TimedOut) {
          const auto eventId = publishVerdict(run, {{"test_monitor_scope", "STEP"}, {"kind", "STEP_FAILED"},
            {"rule_name", "结束步"}, {"evidence", QJsonObject{{"criteria", diagnostics}, {"reason", "POST_MONITOR_TIMEOUT"}}}}, true);
          abnormal(run, "POST_MONITOR_TIMEOUT", QStringLiteral("等待结束监视条件超时。"), diagnostics, eventId);
          finish(run, "FAIL", "POST_MONITOR_TIMEOUT", QStringLiteral("等待结束监视条件超时。"));
          return;
        }
        if (state == ConditionState::Waiting) return;
        publishVerdict(run, {{"test_monitor_scope", "STEP"}, {"kind", "END_TRIGGERED"}, {"rule_name", "结束步"},
          {"evidence", QJsonObject{{"criteria", diagnostics}, {"afterConditionDelayMs", run.endStrategy.value("afterConditionDelayMs")}}}}, false);
        // Latch once. The remaining delay ignores condition changes and the
        // trigger deadline, but tickRun still polls safety and process guards.
        run.continuity.clear();
        run.postMonitorEndNs = now + delayNs(run.endStrategy.value("afterConditionDelayMs").toInteger());
      }
      if (run.timeNs() >= *run.postMonitorEndNs)
        finish(run, run.anyFailed ? QStringLiteral("FAIL") : QStringLiteral("PASS"));
      else run.wakeAtNs = run.postMonitorEndNs;
      return;
    }
    // MANUAL mode continues until operator calls test.run.finishMonitoring or stop.
  }
  void enterStep(Run& run, qint64 observedCompletionNs = 0) {
    run.index = nextSelectedStep(run, run.index);
    if (tickPhases(run)) return;
    if (run.index >= run.plan.size()) {
      auto mode = run.endStrategy.value("mode").toString("IMMEDIATE");
      if (mode == "IMMEDIATE" && hasAutonomousPhasesRemaining(run)) {
        run.phaseFollowActive = true;
        enterPostMonitor(run);
        return;
      }
      if (run.plan.isEmpty() && mode == "IMMEDIATE") {
        mode = "MANUAL";
        run.endStrategy = QJsonObject{{"mode", "MANUAL"}};
      }
      if (mode != "IMMEDIATE") {
        enterPostMonitor(run);
        return;
      }
      finish(run, run.anyFailed ? QStringLiteral("FAIL") : QStringLiteral("PASS"));
      return;
    }
    const auto phaseId = run.current().value("phase_id").toString();
    if (run.phaseIndexById.contains(phaseId)) {
      const auto& phase = run.phases[run.phaseIndexById.value(phaseId)];
      if (phase.status == "PENDING" || phase.status == "WAITING_ENTER") {
        updatePhase(run, "WAIT_PHASE");
        replaceCurrent(run, {{"status","WAITING"},{"diagnostics",QJsonArray{QJsonObject{{"reason","WAITING_PHASE_ENTER"},{"phaseName",phase.name}}}}});
        return;
      }
      if (phase.status != "ACTIVE") {
        finish(run,"FAIL","PHASE_NOT_ACTIVE",QStringLiteral("步骤所属阶段「%1」没有生效。").arg(phase.name));
        return;
      }
    }
    run.stepActivationNs = run.activePhase.isEmpty() ? run.startedAtNs
      : observedCompletionNs > 0 ? observedCompletionNs : utcNowNs();
    run.commandSequence = {};
    run.commandIndex = 0;
    run.confirmed = false;
    run.dispatchReadyNs = -1;
    run.dispatchMatchedAtNs = -1;
    run.branchMatchedAtNs.clear();
    run.expectationReadyNs = 0;
    run.expectationEndNs.reset();
    run.expectation = run.current().value("expectation").toObject();
    run.branch = {};
    run.criterionContext = {};
    run.observedBaseline = {};
    setPhase(run, "DISPATCH");
    run.dispatchContext = captureTrigger(run, run.current().value("dispatch").toObject().value("criteria_group").toObject());
    run.branchContexts.clear();
    if (run.execute()) {
      for (const auto& entry : run.frozen.value(stepId(run.current())).value("compiled_branches").toArray()) {
        const auto branch = entry.toObject();
        const auto key = branch.value("branch_id").toString();
        run.branchContexts[key] = captureTrigger(run, branch.value("criteria_group").toObject(), key);
      }
    }
    replaceCurrent(run, {{"status", "WAITING"}, {"startedAtUtc", utcNow()},
                         {"startedElapsedMs", run.phaseStartedNs / NsPerMs}});
    const auto dispatch = run.current().value("dispatch").toObject();
    if (dispatch.value("delay_ms").toInteger() > 0) {
      const auto until = dispatchDeadline(run, dispatch);
      const auto now = run.timeNs();
      if (until && *until > now) waitForDelay(run, *until, now);
      else run.wakeAtNs = until;
    }
    monitorAtStepStart(run);
  }
  void advance(Run& run, bool passed, qint64 observedCompletionNs = 0) {
    const auto current = run.current();
    const bool jumps = passed && stepKind(current) == "JUMP";
    const auto target = jumps ? run.stepIndices.value(jumpTarget(current), -1) : run.index + 1;
    require(!jumps || (target > run.index && target < run.plan.size()), "INVALID_JUMP", "已发布跳转的目标无效。");
    const auto next = nextSelectedStep(run, target);
    if (monitorAtStepEnd(run, next - 1)) {
      finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
      return;
    }
    if (!passed) {
      run.index = next;
      enterStep(run);
      return;
    }
    const auto established = current.value("establishes_anchor").toString() == "T0";
    if (established) {
      run.t0Ns = observedCompletionNs > 0 ? qMax<qint64>(0, observedCompletionNs - run.startedAtNs) : run.timeNs();
    }
    replaceCurrent(run, {{"status", "PASS"}, {"finishedAtUtc", utcNow()}, {"finishedElapsedMs", run.timeNs() / NsPerMs}, {"anchorEstablished", established ? QStringLiteral("T0") : QString{}}});
    if (jumps) {
      for (int i = run.index + 1; i < target; ++i) {
        auto skipped = run.rows.at(i).toObject();
        if (skipped.value("status") == "PENDING") {
          skipped["status"] = "SKIPPED_BY_FLOW";
          run.rows.replace(i, skipped);
        }
      }
    }
    run.index = next;
    enterStep(run, observedCompletionNs);
  }
  QJsonObject captureTrigger(Run& run, const QJsonObject& group, const QString& branch = {}) {
    const auto criteria = baselineCriteria(group);
    if (criteria.isEmpty()) return {};
    auto window = std::make_shared<TestingWindow>();
    const bool any = group.value("logic").toString().compare("OR", Qt::CaseInsensitive) == 0;
    const auto captured = tmCall(run, "tm.testing.captureBaseline", {{"criteria", criteria}, {"any", any}}, window);
    const bool pending = !captured.value("valid").toBool();
    if (pending) (branch.startsWith("phase-") ? run.phaseContinuity : run.continuity)[branch].window = std::move(window);
    const auto baseline = captured.value("baseline").toObject();
    if (!pending && baseline.isEmpty()) return {};
    return {{"baseline", baseline}, {"awaiting_baseline", pending}, {"trigger_generation", captured.value("generation")},
            {"trigger_receiver_epoch", captured.value("receiverEpoch")}};
  }
  QJsonObject capture(Run& run, const QJsonArray& criteria, qint64 beforeReceiveNs = 0,
                      bool* valid = nullptr, QJsonArray* diagnostics = nullptr) {
    if (valid) *valid = true;
    if (diagnostics) *diagnostics = QJsonArray{};
    if (criteria.isEmpty()) return {};
    QJsonObject params{{"criteria", criteria}};
    if (beforeReceiveNs > 0) params["before_receive_ns"] = QString::number(beforeReceiveNs);
    const auto result = tmCall(run, "tm.testing.captureBaseline", params);
    if (valid) *valid = result.value("valid").toBool(true);
    if (diagnostics) *diagnostics = result.value("diagnostics").toArray();
    auto baseline = result.value("baseline").toObject();
    if (baseline.contains("baseline") && baseline.contains("valid")) baseline = baseline.value("baseline").toObject();
    return {{"baseline", baseline}, {"waterline_sequence", result.value("sequence")},
      {"waterline_receive_ns", result.value("receiveNs")}};
  }
  static void appendDiagnostics(const QJsonArray& criteria, const QJsonArray& results, QJsonArray& diagnostics) {
    int i = 0;
    require(results.size() == criteria.size(), "VERDICT_EVALUATION_FAILED", "判据内核未返回完整结果。");
    for (const auto& value : results) {
      const auto evaluated = value.toObject();
      const auto state = evaluated.value("state").toString();
      for (const auto& row : evaluated.value("diagnostics").toArray()) {
        auto decorated = row.toObject(); decorated["criterionIndex"] = i; decorated["criterionState"] = state;
        decorated["criterion"] = criteria.at(i);
        diagnostics.append(decorated);
      }
      ++i;
    }
  }
  QString evaluate(Run& run, const QJsonObject& group, const QJsonObject& base, QJsonArray& diagnostics,
                   qint64 stableFor, qint64& matchedAt, const QString& branch = {}) {
    const auto criteria = atoms(group);
    if (criteria.isEmpty()) return "TRUE";
    auto context = base;
    context["max_age_ms"] = group.value("max_age_ms").toInt(3000);
    const bool any = group.value("logic").toString().compare("OR", Qt::CaseInsensitive) == 0;
    const bool boundary = branch.startsWith("phase-");
    auto& tracks = boundary ? run.phaseContinuity : run.continuity;
    auto* track = stableFor > 0 || base.value("awaiting_baseline").toBool() ? &tracks[branch] : nullptr;
    const auto reply = tmCall(run, "tm.testing.evaluate", {{"criteria", criteria}, {"context", context}, {"any", any}},
                              track ? track->window : nullptr);
    appendDiagnostics(criteria, reply.value("results").toArray(), diagnostics);
    const auto state = reply.value("state").toString();
    if (track) {
      const auto interruption = reply.value("interruption").toObject();
      if (!interruption.isEmpty()) {
        matchedAt = -1;
        if (!boundary && run.activePhase == "EXPECTATION") {
          QJsonArray evidence;
          appendDiagnostics(criteria, interruption.value("results").toArray(), evidence);
          run.judgement.observe(interruption.value("state").toString(), evidence, interruption.value("timeNs").toString());
        }
      }
      // Translate the TM worker's monotonic duration into the runner's
      // pause-adjusted clock. Never credit time before the previous poll.
      const auto now = run.timeNs();
      if (state == "TRUE" && matchedAt < 0) {
        matchedAt = qMax(track->lastPollNs, now - integer(reply.value("continuousNs")));
        if (!boundary && run.activePhase == "EXPECTATION") {
          auto& timing = run.judgement.timing;
          timing["stableStartNs"] = reply.value("continuousStartNs");
          if (!timing.contains("firstMatchedNs")) timing["firstMatchedNs"] = reply.value("continuousStartNs");
        }
      }
      track->lastPollNs = now;
    }
    return state;
  }
  bool timedOut(const Run& run, const QJsonObject& options, int defaultMs = 15000) const {
    return run.timeNs() - run.phaseStartedNs >= options.value("timeout_ms").toInt(defaultMs) * NsPerMs;
  }
  bool dispatchTimedOut(const Run& run, const QJsonObject& dispatch, qint64 startedNs) const {
    // Anchors and branch selection share the step's trigger limit. Keep the
    // legacy guard for steps which have no trigger condition.
    if (dispatch.value("mode") != "CONDITION" && atoms(dispatch.value("criteria_group").toObject()).isEmpty())
      return timedOut(run, dispatch);
    const auto limit = dispatch.value("timeout_ms");
    if (limit.isUndefined() || limit.isNull()) return false;
    const auto ms = limit.toInteger(-1);
    require(ms >= 0, "PUBLICATION_INVALID", "触发条件等待上限必须是非负整数毫秒。");
    return ms > 0 && (run.timeNs() - startedNs) / NsPerMs >= ms;
  }
  std::optional<qint64> dispatchDeadline(const Run& run, const QJsonObject& dispatch) const {
    const auto anchor = dispatch.value("anchor").toString("TEST_STARTED");
    std::optional<qint64> origin = 0;
    if (anchor == "ANCHOR_T0") origin = run.t0Ns;
    else if (anchor == "ANCHOR_F0") origin = run.f0Ns;
    else if (anchor == "ANCHOR_PHASE") {
      const auto pid = run.current().value("phase_id").toString().trimmed();
      if (!pid.isEmpty() && run.phaseIndexById.contains(pid)) {
        const auto entered = run.phases[run.phaseIndexById.value(pid)].enteredAtNs;
        origin = entered >= 0 ? std::optional<qint64>(entered) : std::nullopt;
      } else {
        origin = std::nullopt;
      }
    }
    else if (anchor == "STEP_STARTED" || anchor == "PREVIOUS_STEP") origin = run.phaseStartedNs;
    if (!origin) return std::nullopt;
    return *origin + delayNs(dispatch.value("delay_ms").toInteger());
  }
  bool dispatchReady(Run& run) {
    const auto stepPid = run.current().value("phase_id").toString().trimmed();
    if (!stepPid.isEmpty() && run.phaseIndexById.contains(stepPid)) {
      const auto& ph = run.phases[run.phaseIndexById.value(stepPid)];
      if (ph.status == "PENDING" || ph.status == "WAITING_ENTER") {
        replaceCurrent(run, {{"diagnostics", QJsonArray{QJsonObject{{"reason", "WAITING_PHASE_ENTER"}, {"phaseName", ph.name}}}}});
        return false;
      }
      if (ph.status == "FAILED" || ph.status == "SKIPPED") {
        failStep(run, "PHASE_NOT_ENTERED", QStringLiteral("所属阶段「%1」未成功进入。").arg(ph.name));
        return false;
      }
    }
    const auto dispatch = run.current().value("dispatch").toObject();
    const auto until = dispatchDeadline(run, dispatch);
    if (!until) {
      const auto anchor = dispatch.value("anchor").toString();
      replaceCurrent(run, {{"diagnostics", QJsonArray{QJsonObject{{"reason", "ANCHOR_UNAVAILABLE"}, {"anchor", anchor}}}}});
      if (dispatchTimedOut(run, dispatch, run.phaseStartedNs)) failStep(run, "ANCHOR_UNAVAILABLE", QStringLiteral("等待 %1 时间锚点超时。").arg(anchor));
      return false;
    }
    const auto checkedAt = run.timeNs();
    const qint64 remaining = *until - checkedAt;
    if (remaining > 0) {
      waitForDelay(run, *until, checkedAt);
      return false;
    }
    // Keep the elapsed trigger wait separate from command I/O, operator
    // confirmation and verdict time. A recheck must not overwrite this edge.
    const auto anchor = dispatch.value("anchor").toString();
    if ((anchor == "PREVIOUS_STEP" || anchor == "STEP_STARTED") && *until > run.phaseStartedNs
        && !run.currentRow().contains("delayWaitMs"))
      replaceCurrent(run, {{"delayWaitMs", (checkedAt - run.phaseStartedNs) / NsPerMs}});
    const auto group = dispatch.value("criteria_group").toObject();
    require(dispatch.value("mode") != "CONDITION" || !atoms(group).isEmpty(), "PUBLICATION_INVALID", "已发布条件触发步骤缺少判据。");
    if (run.dispatchReadyNs < 0) {
      QJsonArray diagnostics;
      const qint64 stableFor = group.value("stable_for_ms").toInteger();
      const auto evalState = evaluate(run, group, run.dispatchContext, diagnostics, stableFor, run.dispatchMatchedAtNs);
      const qint64 windowStartNs = qMax(run.phaseStartedNs, *until);
      const qint64 limitMs = dispatch.value("timeout_ms").toInteger();
      const qint64 evalNow = run.timeNs();
      if (evalState != "TRUE") {
        run.dispatchMatchedAtNs = -1;
        replaceCurrent(run, {{"diagnostics", diagnostics}});
        if (dispatchTimedOut(run, dispatch, windowStartNs))
          failStep(run, "DISPATCH_TIMEOUT", "等待触发判据超时。");
        else if (limitMs > 0)
          run.wakeAtNs = windowStartNs + delayNs(limitMs);
        return false;
      }
      if (run.dispatchMatchedAtNs < 0) run.dispatchMatchedAtNs = evalNow;
      const qint64 stableAt = run.dispatchMatchedAtNs + delayNs(stableFor);
      if (limitMs > 0 && stableAt > windowStartNs + delayNs(limitMs) && evalNow >= windowStartNs + delayNs(limitMs)) {
        replaceCurrent(run, {{"diagnostics", diagnostics}});
        failStep(run, "DISPATCH_TIMEOUT", "等待触发判据超时。");
        return false;
      }
      if (evalNow < stableAt) {
        const qint64 elapsedMs = (evalNow - run.dispatchMatchedAtNs) / NsPerMs;
        diagnostics.append(QJsonObject{{"reason", "WAITING_STABILITY"}, {"elapsedMs", elapsedMs}, {"requiredMs", stableFor}});
        replaceCurrent(run, {{"diagnostics", diagnostics}});
        run.wakeAtNs = limitMs > 0 ? qMin(stableAt, windowStartNs + delayNs(limitMs)) : stableAt;
        return false;
      }
      run.dispatchReadyNs = evalNow;
      run.continuity.remove(QString{});
      if (!atoms(group).isEmpty()) {
        replaceCurrent(run, {
          {"triggerDiagnostics", diagnostics},
          {"triggerMetAtUtc", utcNow()},
          {"triggerLogic", group.value("logic").toString("AND")},
        });
      }
    }
    const auto afterCondition = run.dispatchReadyNs + delayNs(dispatch.value("after_condition_delay_ms").toInteger());
    const auto afterNow = run.timeNs();
    if (afterCondition > afterNow) {
      waitForDelay(run, afterCondition, afterNow);
      return false;
    }
    replaceCurrent(run, {{"diagnostics", QJsonArray{}}});
    return true;
  }
  void bindBranch(Run& run, const QJsonObject& branch) {
    run.branch = branch;
    const auto expectation = branch.value("expectation").toObject();
    if (!expectation.isEmpty()) run.expectation = expectation;
    run.commandSequence = branch.value("compiled_commands").toArray();
    replaceCurrent(run, {{"branchId", branch.value("branch_id")}});
  }
  bool chooseBranch(Run& run, const QJsonArray& branches) {
    QJsonArray diagnostics;
    QJsonObject selected;
    bool unknown = false;
    for (const auto& branch : branches) {
      const auto item = branch.toObject();
      const auto branchKey = item.value("branch_id").toString();
      const auto criteria = item.value("criteria_group").toObject();
      require(!atoms(criteria).isEmpty(), "PUBLICATION_INVALID", "已发布发令分支缺少触发判据。");
      const qint64 stableFor = criteria.value("stable_for_ms").toInteger();
      auto matchedAt = run.branchMatchedAtNs.value(branchKey, -1);
      const auto state = evaluate(run, criteria, run.branchContexts.value(branchKey), diagnostics, stableFor, matchedAt, branchKey);
      unknown = unknown || state == "INDETERMINATE";
      if (state != "TRUE") {
        run.branchMatchedAtNs.remove(branchKey);
        continue;
      }
      if (stableFor > 0) {
        const qint64 now = run.timeNs();
        run.branchMatchedAtNs.insert(branchKey, matchedAt);
        const qint64 stableAt = matchedAt + delayNs(stableFor);
        if (now < stableAt) {
          unknown = true;
          run.wakeAtNs = run.wakeAtNs ? qMin(*run.wakeAtNs, stableAt) : stableAt;
          diagnostics.append(QJsonObject{{"reason", "WAITING_STABILITY"}, {"branchId", branchKey},
            {"elapsedMs", (now - run.branchMatchedAtNs.value(branchKey)) / NsPerMs}, {"requiredMs", stableFor}});
          continue;
        }
      }
      if (!selected.isEmpty()) {
        failStep(run, "BRANCH_AMBIGUOUS", "同时命中多个发令分支，已停止以等待人工复核。");
        return false;
      }
      selected = item;
    }
    replaceCurrent(run, {{"diagnostics", diagnostics}});
    if (selected.isEmpty() || unknown) {
      if (dispatchTimedOut(run, run.current().value("dispatch").toObject(), run.phaseStartedNs)) failStep(run, "BRANCH_TIMEOUT", "未在有效期内唯一确定发令分支。");
      return false;
    }
    if (run.confirmed && !run.branch.isEmpty() && selected.value("branch_id") != run.branch.value("branch_id")) {
      failStep(run, "APPROVED_BRANCH_CHANGED", "人工确认后分支条件改变，需要重新审核并启动。");
      return false;
    }
    replaceCurrent(run, {{"triggerDiagnostics", diagnostics}, {"triggerMetAtUtc", utcNow()}});
    bindBranch(run, selected);
    return true;
  }
  void prompt(Run& run) {
    const auto expires = QDateTime::currentMSecsSinceEpoch() + ManualConfirmLifetimeMs;
    auto commands = run.commandSequence;
    for (int i = 0; i < commands.size(); ++i) {
      auto command = commands.at(i).toObject();
      command.remove("dependency");
      commands.replace(i, command);
    }
    const auto id = stepId(run.current());
    const auto binding = compact({{"operation", "test.execute.confirmStep"}, {"modelId", run.scope.modelId}, {"runId", run.id},
      {"stepId", id}, {"branchId", run.branch.value("branch_id")}, {"publicationSha256", run.publication.value("snapshot_sha256")},
      {"expiresUtcMs", expires}, {"nonce", newId()}});
    run.confirmation = {{"bindingMessage", binding}, {"commands", commands}, {"stepId", id}, {"expiresUtcMs", expires}};
    updatePhase(run, "MANUAL_CONFIRMATION");
    run.freeze();
    run.state = "WAITING_CONFIRMATION";
    // Process guard observations continue while dispatch/expectation clocks pause.
    publishEvent(run, "test.run.confirmationRequired", "WAITING_CONFIRMATION", "测试步骤等待人工确认。");
  }
  void startExpectation(Run& run, QJsonObject context = {}, qint64 observedCompletionNs = 0) {
    run.criterionContext = std::move(context);
    setPhase(run, "EXPECTATION");
    run.expectationEndNs.reset();
    const qint64 startDelay = run.expectation.value("start_delay_ms").toInteger();
    run.expectationReadyNs = run.phaseStartedNs + delayNs(startDelay);
    const qint64 holdTotal = startDelay + run.expectation.value("stable_for_ms").toInteger()
      + run.expectation.value("after_condition_delay_ms").toInteger();
    if (!atoms(run.expectation).isEmpty()) {
      run.judgement.timing["startNs"] = QString::number(utcNowNs());
      // Start evaluating promptly after the baseline, receive waterline and
      // optional start delay have elapsed.
      run.wakeAtNs = run.expectationReadyNs;
    } else if (holdTotal > 0) {
      run.matchedAtNs = run.phaseStartedNs;
      run.expectationEndNs = run.phaseStartedNs + delayNs(holdTotal);
      run.wakeAtNs = run.expectationEndNs;
    } else {
      replaceCurrent(run, {{"verdict", "TRUE"}, {"diagnostics", QJsonArray{}}});
      advance(run, true, observedCompletionNs);
    }
  }
  void executeCommand(Run& run) {
    if (run.commandIndex >= run.commandSequence.size()) {
      startExpectation(run, run.criterionContext);
      return;
    }
    ensureSafety(run, true);
    require(!pollMonitors(run), "PROCESS_MONITOR_ABORT", "过程准则触发急停，未继续发令。");
    const auto checkpoint = run.requiresTelemetry ? tmCall(run, "tm.testing.checkpoint") : QJsonObject{};
    if (run.requiresTelemetry) {
      require(checkpoint.value("listening").toBool(), "TELEMETRY_STOPPED", "遥测监听已停止，主动执行急停。");
      verifyTelemetryFingerprint(run, checkpoint, false);
    }
    if (run.commandIndex == 0) {
      bool baselineValid = true;
      QJsonArray baselineDiagnostics;
      run.criterionContext = capture(run, baselineCriteria(run.expectation), 0, &baselineValid, &baselineDiagnostics);
      if (!baselineValid) {
        replaceCurrent(run, {{"diagnostics", baselineDiagnostics}});
        failStep(run, "BASELINE_MISSING", "发令前所需基线遥测未就绪，已阻止发送物理指令。");
        return;
      }
    }
    auto command = run.commandSequence.at(run.commandIndex).toObject();
    // Restore the deduplicated view on this local copy only. The publication
    // and the compiled commands used for validation remain unchanged.
    const auto layouts = run.publication.value("review_layouts").toObject();
    const auto key = layouts.value("byCommand").toObject().value(command.value("physical_step_id").toString()).toString();
    if (!key.isEmpty()) command["review_layout"] = layouts.value("maps").toObject().value(key);
    const auto receipt = tc.sendFrozenForTesting(run.scope, command, run.id, stepId(run.current()), run.recordingContext, dispatchStop.get());
    auto sent = run.currentRow().value("sentCommands").toArray();
    sent.append(receipt);
    replaceCurrent(run, {{"sentCommands", sent}});
    if (dispatchStop && dispatchStop->requested()) {
      finish(run, "STOPPED", "OPERATOR_STOPPED", "当前指令已写入，已停止后续执行。");
      return;
    }
    if (run.requiresTelemetry) {
      // Preserve the later sequence captured while taking the baseline.
      const auto prior = integer(run.criterionContext.value("waterline_sequence"));
      run.criterionContext["waterline_sequence"] = QString::number(qMax(prior, integer(checkpoint.value("sequence"))));
      run.criterionContext["waterline_generation"] = checkpoint.value("generation");
      run.criterionContext["waterline_receiver_epoch"] = checkpoint.value("receiverEpoch");
      run.criterionContext["waterline_receive_ns"] = receipt.value("sentAtNs");
      run.criterionContext["waterline_monotonic_ns"] = receipt.value("responseBoundaryNs");
    }
    ++run.commandIndex;
    if (run.commandIndex == run.commandSequence.size()) startExpectation(run, run.criterionContext);
  }
  QByteArray frozenBytes(const QJsonObject& command, const char* key) const {
    return QByteArray::fromHex(command.value(key).toString().toLatin1());
  }
  bool matches(const ObservedCommand& observed, const QJsonObject& command) const {
    const auto wire = frozenBytes(command, "wire_hex");
    const auto payload = frozenBytes(command, "command_payload_hex");
    if (!observed.target.isEmpty() && observed.target != command.value("target_type").toString()) return false;
    if (!observed.wire.isEmpty() && observed.wire == wire) return true;
    // The local send event provides the encoder payload separately from its
    // transport envelope. A mirror may also provide a bare command payload.
    if (command.value("semantics") != "command_payload") return false;
    return observed.payload.isEmpty() ? !observed.wire.isEmpty() && observed.wire == payload : observed.payload == payload;
  }
  bool duplicated(const Run& run, const ObservedCommand& observed) const {
    if (run.lastMatch.atNs == 0 || run.lastMatch.source == observed.source || std::abs(observed.atNs - run.lastMatch.atNs) > 20 * 1000000LL) return false;
    return (!observed.wire.isEmpty() && (observed.wire == run.lastMatch.wire || observed.wire == run.lastMatch.payload))
      || (!observed.payload.isEmpty() && (observed.payload == run.lastMatch.wire || observed.payload == run.lastMatch.payload));
  }
  void waitForObserved(Run& run) {
    const auto frozen = run.frozen.value(stepId(run.current()));
    const auto branches = frozen.value("compiled_branches").toArray();
    while (!run.observations.isEmpty()) {
      const auto observed = run.observations.dequeue();
      if (observed.atNs < run.observationFloorNs || duplicated(run, observed)) continue;
      if (!branches.isEmpty() && run.branch.isEmpty()) {
        QJsonObject selected;
        for (const auto& entry : branches) {
          const auto branch = entry.toObject();
          const auto commands = branch.value("compiled_commands").toArray();
          if (commands.isEmpty() || !matches(observed, commands.first().toObject())) continue;
          if (!selected.isEmpty()) {
            failStep(run, "AMBIGUOUS_COMMAND", "所见报文与多个已发布分支匹配，未推断现场执行分支。");
            return;
          }
          selected = branch;
        }
        if (selected.isEmpty()) continue;
        bindBranch(run, selected);
      }
      if (run.commandIndex >= run.commandSequence.size()) break;
      const auto command = run.commandSequence.at(run.commandIndex).toObject();
      if (!matches(observed, command)) continue;
      if (run.commandIndex == 0) {
        run.observedBaseline = capture(run, baselineCriteria(run.expectation), observed.atNs);
        run.observedBaseline.remove("waterline_sequence");
      }
      run.lastMatch = observed;
      run.observationFloorNs = observed.atNs;
      auto seen = run.currentRow().value("observedCommands").toArray();
      seen.append(QJsonObject{{"source", observed.source}, {"receiveTimeNs", QString::number(observed.atNs)},
        {"commandId", command.value("command_id")}, {"physicalStepId", command.value("physical_step_id")}});
      replaceCurrent(run, {{"observedCommands", seen}, {"observedCommandCount", ++run.commandIndex}});
      if (run.commandIndex != run.commandSequence.size()) continue;
      auto context = run.observedBaseline;
      context["waterline_receive_ns"] = QString::number(observed.atNs);
      // A local send/mirror may already have elicited telemetry by the time
      // the scheduler sees it. Its timestamp is the authoritative waterline.
      startExpectation(run, context, observed.atNs);
      return;
    }
    const auto dispatch = run.current().value("dispatch").toObject();
    replaceCurrent(run, {{"diagnostics", QJsonArray{QJsonObject{{"reason", "WAITING_COMMAND"},
      {"matchedCount", run.commandIndex}, {"expectedCount", run.commandSequence.size()}}}}});
    // The command observation guard is independent of an unlimited verdict.
    const auto verdictLimit = run.expectation.value("timeout_ms").toInt();
    const auto timeout = dispatch.value("observed_command_timeout_ms").toInt(verdictLimit > 0 ? verdictLimit : 15000);
    if (run.timeNs() - run.phaseStartedNs >= timeout * NsPerMs) {
      run.observationFloorNs = utcNowNs();
      failStep(run, "COMMAND_NOT_OBSERVED", "等待已发布指令报文超时。");
    }
  }
  void dispatchStep(Run& run) {
    const auto current = run.current();
    const auto frozen = run.frozen.value(stepId(current));
    const auto branches = frozen.value("compiled_branches").toArray();
    if (!dispatchReady(run)) return;
    if (run.execute() && !branches.isEmpty()) {
      if (!chooseBranch(run, branches)) return;
    } else run.commandSequence = frozen.value("compiled_commands").toArray();
    const auto kind = stepKind(current);
    require(kind != "CALL", "PUBLICATION_INVALID", "发布版本包含未经展开的调用步骤。");
    require(kind != "VERDICT" || !atoms(run.expectation).isEmpty(), "PUBLICATION_INVALID", "已发布判读步骤缺少预期判据。");
    const bool command = kind == "COMMAND" || kind == "CONDITIONAL_SINGLE" || kind == "BRANCH" || !branches.isEmpty() || !run.commandSequence.isEmpty();
    require(!command || !run.commandSequence.isEmpty() || (!run.execute() && !branches.isEmpty()), "PUBLICATION_INVALID", "已发布发令步骤缺少固化报文。");
    if (run.execute() && current.value("require_manual_confirm").toBool() && !run.confirmed) {
      prompt(run);
      return;
    }
    if (!command) {
      auto context = capture(run, baselineCriteria(run.expectation));
      context.remove("waterline_receive_ns");
      context.remove("waterline_sequence");
      startExpectation(run, context);
      return;
    }
    if (run.execute()) {
      setPhase(run, "SENDING");
      executeCommand(run);
      return;
    }
    if (run.skipCommandWait) {
      if (atoms(run.expectation).isEmpty()) {
        replaceCurrent(run, {{"status", "SKIPPED"}, {"finishedAtUtc", utcNow()}, {"finishedElapsedMs", run.timeNs() / NsPerMs}, {"message", QStringLiteral("无发令模式已跳过纯发令步骤。")}});
        const auto next = nextSelectedStep(run, run.index + 1);
        if (monitorAtStepEnd(run, next - 1)) {
          finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
          return;
        }
        run.index = next;
        enterStep(run);
        return;
      }
      auto context = capture(run, baselineCriteria(run.expectation));
      context["waterline_receive_ns"] = QString::number(utcNowNs());
      context.remove("waterline_sequence");
      startExpectation(run, context);
      return;
    }
    const auto dispatch = current.value("dispatch").toObject();
    const auto anchor = dispatch.value("anchor").toString();
    const auto delay = delayNs(dispatch.value("delay_ms").toInteger());
    qint64 boundaryNs = run.stepActivationNs;
    if (anchor == "ANCHOR_T0" && run.t0Ns) boundaryNs = qMax(boundaryNs, run.startedAtNs + *run.t0Ns + delay);
    else if (anchor == "ANCHOR_F0" && run.f0Ns) boundaryNs = qMax(boundaryNs, run.startedAtNs + *run.f0Ns + delay);
    else if (anchor == "ANCHOR_PHASE") {
      const auto pid = current.value("phase_id").toString().trimmed();
      const auto entered = (!pid.isEmpty() && run.phaseIndexById.contains(pid))
        ? run.phases[run.phaseIndexById.value(pid)].enteredAtNs : -1;
      if (entered >= 0) boundaryNs = qMax(boundaryNs, run.startedAtNs + entered + delay);
    }
    else if (anchor == "STEP_STARTED" || anchor == "PREVIOUS_STEP") boundaryNs += delay;
    else boundaryNs = qMax(boundaryNs, run.startedAtNs + delay);
    if (!atoms(dispatch.value("criteria_group").toObject()).isEmpty()) {
      const auto afterDelay = delayNs(dispatch.value("after_condition_delay_ms").toInteger());
      boundaryNs = qMax(boundaryNs, run.startedAtNs + run.dispatchReadyNs + afterDelay);
    }
    run.observationFloorNs = qMax(run.observationFloorNs, boundaryNs);
    setPhase(run, "WAIT_COMMAND");
    waitForObserved(run);
  }
  void evaluateStep(Run& run) {
    auto time = run.timeNs();
    if (atoms(run.expectation).isEmpty()) {
      if (run.expectationEndNs && time < *run.expectationEndNs) {
        run.wakeAtNs = run.expectationEndNs;
        return;
      }
      replaceCurrent(run, {{"verdict", "TRUE"}, {"diagnostics", QJsonArray{}}});
      advance(run, true);
      return;
    }
    if (time < run.expectationReadyNs) {
      const qint64 elapsedMs = (time - run.phaseStartedNs) / NsPerMs;
      const qint64 requiredMs = run.expectation.value("start_delay_ms").toInteger();
      replaceCurrent(run, {{"diagnostics", QJsonArray{QJsonObject{{"reason", "WAITING_START_DELAY"},
        {"elapsedMs", elapsedMs}, {"requiredMs", requiredMs}}}}});
      run.wakeAtNs = run.expectationReadyNs;
      return;
    }
    if (!run.expectationEndNs) {
      QJsonArray diagnostics;
      const auto stableFor = run.expectation.value("stable_for_ms").toInteger();
      const auto result = evaluate(run, run.expectation, run.criterionContext, diagnostics, stableFor, run.matchedAtNs);
      if (stableFor > 0) time = run.timeNs();
      const auto state = checkCondition(run, result == "TRUE", time, stableFor, run.expectation.value("timeout_ms").toInteger());
      const auto stableElapsed = run.matchedAtNs < 0 ? 0 : (time - run.matchedAtNs) / NsPerMs;
      if (result == "TRUE" && stableFor > stableElapsed) diagnostics.append(QJsonObject{
        {"reason", "WAITING_STABILITY"}, {"elapsedMs", stableElapsed}, {"requiredMs", stableFor}});
      replaceCurrent(run, {{"diagnostics", diagnostics}, {"verdict", result}, {"stableElapsedMs", stableElapsed}, {"stableRequiredMs", stableFor}});
      const auto nowNs = QString::number(utcNowNs());
      run.judgement.observe(result, diagnostics, nowNs);
      if (state == ConditionState::TimedOut) {
        const auto eventId = closeJudgement(run, "FAIL", "EXPECTATION_TIMEOUT", nowNs);
        failStep(run, "EXPECTATION_TIMEOUT", "预期判据未在超时前持续满足。", eventId);
        return;
      }
      if (state == ConditionState::Waiting) return;
      run.continuity.clear();
      run.expectationEndNs = time + delayNs(run.expectation.value("after_condition_delay_ms").toInteger());
    }
    if (time >= *run.expectationEndNs) {
      closeJudgement(run, "PASS", {}, QString::number(utcNowNs()));
      advance(run, true);
    } else {
      run.wakeAtNs = run.expectationEndNs;
    }
  }
  void tickRun(Run& run) {
    if (run.execute() && dispatchStop && dispatchStop->requested()) {
      finish(run, "STOPPED", "OPERATOR_STOPPED", "操作员停止运行任务。");
      return;
    }
    if (run.execute()) ensureSafety(run);
    else {
      observeLocal(run);
      if ((run.requiresTelemetry || run.warnOnTelemetryInterruption) && run.clock.elapsed() - run.lastSafetyAt >= GuardPollMs) {
        run.lastSafetyAt = run.clock.elapsed();
        const auto checkpoint = tmCall(run, "tm.testing.checkpoint");
        if (run.requiresTelemetry) verifyReviewedTelemetryProtocol(run, checkpoint, false);
        checkTelemetryInterruption(run, checkpoint);
      }
    }
    if (pollMonitors(run)) {
      finish(run, "FAIL", "PROCESS_MONITOR_ABORT", "过程准则触发急停。");
      return;
    }
    if (run.state == "WAITING_CONFIRMATION" && integer(run.confirmation.value("expiresUtcMs")) <= QDateTime::currentMSecsSinceEpoch()) {
      failStep(run, "APPROVAL_EXPIRED", "人工确认超时，主动执行已停止。");
      return;
    }
    if (run.state != "RUNNING") return;
    if (tickPhases(run)) return;
    if (run.activePhase.isEmpty() || run.activePhase == "WAIT_PHASE") enterStep(run);
    else {
      const auto phaseId = run.current().value("phase_id").toString();
      if (run.phaseIndexById.contains(phaseId) && run.phases[run.phaseIndexById.value(phaseId)].status != "ACTIVE") {
        finish(run,"FAIL","PHASE_ENDED_EARLY","阶段已结束，未完成的步骤不再继续。");
        return;
      }
    }
    if (!run.active()) return;
    if (run.activePhase == "DISPATCH") dispatchStep(run);
    else if (run.activePhase == "SENDING") executeCommand(run);
    else if (run.activePhase == "WAIT_COMMAND") waitForObserved(run);
    else if (run.activePhase == "EXPECTATION") evaluateStep(run);
    else if (run.activePhase == "POST_MONITOR") evaluatePostMonitor(run);
  }
  void tick(Run& task) {
    if (!task.active()) return;
    struct Reentry { bool& flag; bool previous; ~Reentry() { flag = previous; } } reentry{ticking, ticking};
    ticking = true;
    task.wakeAtNs.reset();
    // A review may lend this thread to the scheduler. Its cancellation token,
    // deadline and core checkpoints belong to that RPC, not the active run.
    RequestGuard runGuard(task.cancellation, 0);
    try { tickRun(task); }
    catch (const std::exception& e) {
      const auto* error = dynamic_cast<const RuntimeError*>(&e);
      const auto code = error ? error->code : QStringLiteral("TEST_RUNTIME_FAILED");
      const auto message = error ? error->message : QString::fromUtf8(e.what());
      try {
        if (code == "OPERATOR_STOPPED") {
          finish(task, "STOPPED", code, message);
          return;
        }
        try { abnormal(task, code, message, task.currentRow().value("diagnostics").toArray()); }
        catch (const std::exception& logError) { qWarning() << "Testing abnormal publication failed:" << logError.what(); }
        finish(task, "FAIL", code, message);
      } catch (const std::exception& endError) {
        task.state = "FAIL";
        task.failureCode = code;
        task.message = message;
        closeMirror(task);
        qWarning() << "Testing failure publication failed:" << endError.what();
      }
    }
    if (!task.active()) return;
    // Continue polling safety, telemetry and monitors at the regular cadence.
    // A nearer absolute deadline gets its own earlier wake-up. Recheck the
    // clock and all guards on that wake-up, never dispatch from a timer alone.
    int wait = TickMs;
    if (task.state == "RUNNING" && task.wakeAtNs) {
      const auto remaining = *task.wakeAtNs - task.timeNs();
      wait = remaining <= 0 ? 0 : int(qMin<qint64>(TickMs, ceilMs(remaining)));
    }
    task.timer.start(wait);
  }
  QJsonArray list(const ResourceScope& scope, bool judgeOnly) const {
    QList<QJsonObject> selected;
    for (const auto& [id, run] : runs)
      if (run->scope.modelId == scope.modelId && (!judgeOnly || !run->execute())) selected.append(json(*run, false));
    std::sort(selected.begin(), selected.end(), [](const auto& lhs, const auto& rhs) {
      return lhs.value("startedAtUtc").toString() > rhs.value("startedAtUtc").toString();
    });
    QJsonArray out;
    for (const auto& run : selected) out.append(run);
    return out;
  }
  QJsonObject acknowledge(Run& run, const ResourceScope& scope, const QJsonObject& params) {
    require(scope.actor.value("kind") == "ui", "HUMAN_APPROVAL_REQUIRED", "异常解除需要操作员填写原因。");
    const auto reason = params.value("reason").toString().trimmed();
    require(!reason.isEmpty() && reason.size() <= 2000, "INVALID_ARGUMENT", "请填写不超过 2000 字的解除原因。");
    auto requested = params.value("abnormalIds").toArray();
    if (requested.isEmpty() && params.contains("abnormalId")) requested.append(params.value("abnormalId"));
    auto ids = strings(requested, "INVALID_ABNORMAL_SELECTION");
    require(!ids.isEmpty(), "INVALID_ABNORMAL_SELECTION", "至少选择一条测试异常。");
    auto result = run.abnormalities;
    const auto operatorName = scope.actor.value("operatorName").toString(scope.actor.value("sessionId").toString("operator"));
    const QJsonObject entry{{"operator", operatorName}, {"timestampUtc", utcNow()}, {"reason", reason}};
    for (int i = 0; i < result.size(); ++i) {
      auto abnormal = result.at(i).toObject();
      if (!ids.remove(abnormal.value("abnormalId").toString())) continue;
      auto acknowledgements = abnormal.value("acknowledgements").toArray();
      require(acknowledgements.isEmpty(), "ALREADY_ACKNOWLEDGED", "所选异常已解除，请刷新异常列表。");
      acknowledgements.append(entry);
      abnormal["acknowledgements"] = acknowledgements;
      result.replace(i, abnormal);
    }
    require(ids.isEmpty(), "ABNORMAL_NOT_FOUND", "所选异常不属于此运行任务。");
    if (!run.active() && acknowledgeArchive) {
      require(run.archived, "TEST_RECORD_BUSY", "运行证据归档后才可解除异常。");
      acknowledgeArchive(scope, params);
    }
    publishEvent(run, "test.run.abnormalAcknowledged", "OK", "操作员已记录测试异常解除原因。",
      {{"abnormalIds", requested}, {"acknowledgement", entry}});
    run.abnormalities = result;
    return ok({{"run", json(run)}});
  }
  QJsonObject controls(const QString& method, const QJsonObject& params, const ResourceScope& scope) {
    auto& run = find(scope, params);
    require(run.execute() == method.startsWith("test.execute."), "MODE_MISMATCH", "此控制操作与运行模式不一致。");
    require(scope.actor.value("kind") == "ui", "HUMAN_APPROVAL_REQUIRED", "请从测试工作台控制运行任务。");
    if (method.endsWith(".stop")) {
      finish(run, "STOPPED", "OPERATOR_STOPPED", "操作员停止运行任务。");
    } else if (method == "test.execute.pause") {
      require(run.state == "RUNNING", "INVALID_RUN_STATE", "仅可暂停运行中的主动任务。");
      run.freeze();
      run.state = "PAUSED";
    } else if (method == "test.execute.resume") {
      require(run.state == "PAUSED", "INVALID_RUN_STATE", "仅可恢复已暂停的主动任务。");
      run.unfreeze();
      run.state = "RUNNING";
      run.timer.start(0);
    } else if (method == "test.execute.confirmStep") {
      require(run.state == "WAITING_CONFIRMATION" && run.confirmation.value("stepId") == params.value("stepId")
        && integer(run.confirmation.value("expiresUtcMs")) > QDateTime::currentMSecsSinceEpoch(),
        "APPROVAL_EXPIRED", "当前没有等待人工确认的已审核步骤。");
      verifyOperator(scope, secret, run.confirmation.value("bindingMessage").toString(), params);
      publishEvent(run, "test.run.stepConfirmed", "OK", "操作员已确认固化指令。");
      run.confirmation = {};
      run.confirmed = true;
      run.unfreeze();
      run.state = "RUNNING";
      run.timer.start(0);
      updatePhase(run, "DISPATCH");
    } else throw RuntimeError("METHOD_NOT_FOUND", "未知测试运行控制操作。");
    return ok({{"run", json(run)}});
  }
  QJsonObject call(const QString& method, const QJsonObject& params, const ResourceScope& scope) {
    if (method.startsWith("test.queue.")) return queueCall(method, params, scope);
    if (method == "test.execute.reviewGrant") return review(scope, params);
    if (method == "test.execute.start") return startExecute(scope, params);
    if (method == "test.judge.start") return startJudge(scope, params);
    if (method == "test.judge.list") return ok({{"runs", list(scope, true)}});
    if (method == "test.run.snapshot" && params.value("runId").toString().isEmpty()) return ok({{"runs", list(scope, false)}});
    if (method == "test.run.snapshot" || method == "test.judge.state") {
      auto& run = find(scope, params);
      require(method != "test.judge.state" || !run.execute(), "MODE_MISMATCH", "当前任务不是伴随判读。");
      // Fetch rules only for the row explicitly opened by the operator. The
      // periodic live snapshot stays independent of the size of the rules.
      if (method == "test.run.snapshot" && params.contains("planStepId")) {
        const auto id = params.value("planStepId").toString();
        const auto index = run.stepIndices.value(id, -1);
        require(index >= 0, "STEP_NOT_FOUND", "本次运行中没有该步骤。");
        const auto branches = run.frozen.value(id).value("compiled_branches").toArray();
        return ok({{"runId", run.id}, {"stepPlan", monitorStepPlan(run.plan.at(index).toObject(), branches)}});
      }
      return ok({{"run", json(run)}});
    }
    if (method == "test.run.finishMonitoring") {
      auto& run = find(scope, params);
      require(scope.actor.value("kind") == "ui", "HUMAN_APPROVAL_REQUIRED", "请从测试工作台结束监视任务。");
      finish(run, run.anyFailed ? QStringLiteral("FAIL") : QStringLiteral("PASS"));
      return ok({{"run", json(run)}});
    }
    if (method == "test.run.ackAbnormal") {
      const auto found = runs.find(params.value("runId").toString());
      if (found == runs.end() && acknowledgeArchive) return acknowledgeArchive(scope, params);
      return acknowledge(find(scope, params), scope, params);
    }
    if (method.startsWith("test.execute.") || method == "test.judge.stop") return controls(method, params, scope);
    throw RuntimeError("METHOD_NOT_FOUND", "未知测试运行操作。");
  }
};

TestingRunner::TestingRunner(TcService& tc, TmService& tm, EventStore& events, QString operatorSecret,
    PublicationLoader publication, ArchiveWriter archive, ArchiveAcknowledger acknowledgeArchive)
  : impl_(std::make_unique<Impl>(tc, tm, events, std::move(operatorSecret), std::move(publication), std::move(archive), std::move(acknowledgeArchive))) {}
TestingRunner::~TestingRunner() = default;
void TestingRunner::setDispatchStop(std::shared_ptr<DispatchStop> stop) {
  impl_->dispatchStop = std::move(stop);
}
std::unique_ptr<QLockFile> TestingRunner::guardPublicationRemoval(const ResourceScope& scope, const QString& id, int revision) {
  auto lock = lockQueue(scope);
  for (const auto& value : readQueue(scope)) {
    const auto item = value.toObject();
    require(!item.value("specificationId").toString().isEmpty() && item.value("publicationRevision").toInt() > 0,
      "TEST_QUEUE_INVALID", "测试队列记录无效，请先检查队列。");
    require(item.value("specificationId") != id || item.value("publicationRevision") != revision,
      "PUBLICATION_QUEUED", "该版本已加入测试序列，请先从序列中移除。");
  }
  const auto leases = QFileInfo(queuePath(scope, false)).absoluteDir();
  for (const auto& file : leases.entryList({publicationLease(id, revision) + "*.lock"}, QDir::Files)) {
    QLockFile probe(leases.filePath(file));
    probe.setStaleLockTime(0);
    require(probe.tryLock(0), "PUBLICATION_RUNNING", "该版本正在执行或伴随判读，请结束运行后再删除。");
  }
  return lock;
}
bool TestingRunner::isExecuting() const { return impl_->executingRun() != nullptr; }
bool TestingRunner::isExecuting(const ResourceScope& scope, const QString& specificationId) const {
  const auto* run = impl_->executingRun();
  return run && run->scope.modelId == scope.modelId && run->item.value("specificationId") == specificationId;
}
void TestingRunner::serviceDue() { impl_->serviceDue(); }
QJsonObject TestingRunner::call(const QString& method, const QJsonObject& params, const ResourceScope& scope) {
  return impl_->call(method, params, scope);
}
}
