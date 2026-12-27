#include "MonitoringService.h"
#include "ResourceScope.h"
#include "RuntimeError.h"
#include "monitoring/MonitoringProfileCodec.h"
#include "protocol/ProtocolJsonCodec.h"
#include "core/TelemetryStore.h"
#include <QDir>
#include <QFile>
#include <QJsonDocument>
#include <QSaveFile>
#include <QRegularExpression>
#include <utility>
namespace vtsuite {
namespace {
QJsonObject encoded(const MonitoringTemplate& t) { return {{"templateId",t.templateId},{"name",t.name},{"description",t.description},{"folder",t.folder},{"profile",MonitoringProfileCodec::toJsonObject(t.profile)},{"sourceProtocol",t.sourceProtocol}}; }
bool isNumericScalarType(const QString& type)
{
    return type.startsWith(QStringLiteral("UInt"), Qt::CaseInsensitive)
        || type.startsWith(QStringLiteral("Int"), Qt::CaseInsensitive)
        || type == QStringLiteral("Float32") || type == QStringLiteral("Float64");
}

bool isDiscreteScalarType(const QString& type)
{
    return type == QStringLiteral("Boolean") || type == QStringLiteral("Enum")
        || type == QStringLiteral("BitField");
}

bool compatibleTelemetryTypes(const QString& savedType, const QString& currentType)
{
    if (savedType == currentType) return true;
    if (savedType.contains("Array") || currentType.contains("Array")) return false;
    return (isNumericScalarType(savedType) && isNumericScalarType(currentType))
        || (isDiscreteScalarType(savedType) && isDiscreteScalarType(currentType));
}

QJsonObject semanticTelemetryDefinition(const TelemetryDefinition& definition)
{
    const QJsonObject serialized = ProtocolJsonCodec::definitionToJsonObject(definition);
    static const QStringList fields{
        QStringLiteral("dataType"), QStringLiteral("conversion"), QStringLiteral("semanticType"),
        QStringLiteral("positions"), QStringLiteral("packetBindings"), QStringLiteral("sourceIds"),
        QStringLiteral("endianness"), QStringLiteral("bitNumbering"),
        QStringLiteral("streamPosition"), QStringLiteral("streamBit"),
        QStringLiteral("declaredLength"), QStringLiteral("positionRule"),
        QStringLiteral("elementCount"), QStringLiteral("elementLength"),
        QStringLiteral("enumMapping"), QStringLiteral("bitMapping"),
        QStringLiteral("sourceFieldId"), QStringLiteral("isDerivedBitField"),
        QStringLiteral("bitLsb"), QStringLiteral("bitWidth"),
        QStringLiteral("bitFieldSigned"), QStringLiteral("signTelemetryId"),
        QStringLiteral("formula"), QStringLiteral("enabled"),
        QStringLiteral("availability"), QStringLiteral("unit"),
        QStringLiteral("payloadByteOrderOverride")};
    QJsonObject result;
    for (const QString& field : fields)
        if (serialized.contains(field)) result.insert(field, serialized.value(field));
    const QMap<QString, QJsonValue> defaults{
        {QStringLiteral("scale"), 1.0}, {QStringLiteral("bias"), 0.0},
        {QStringLiteral("endianness"), QStringLiteral("BigEndian")},
        {QStringLiteral("bitNumbering"), QStringLiteral("Unspecified")},
        {QStringLiteral("streamPosition"), -1}, {QStringLiteral("streamBit"), 7},
        {QStringLiteral("declaredLength"), -1}, {QStringLiteral("positionRule"), QString{}},
        {QStringLiteral("elementCount"), 1}, {QStringLiteral("elementLength"), -1},
        {QStringLiteral("enumMapping"), QJsonObject{}}, {QStringLiteral("bitMapping"), QJsonObject{}},
        {QStringLiteral("sourceFieldId"), QString{}}, {QStringLiteral("isDerivedBitField"), false},
        {QStringLiteral("bitLsb"), 0}, {QStringLiteral("bitWidth"), 0},
        {QStringLiteral("bitFieldSigned"), false}, {QStringLiteral("signTelemetryId"), QString{}},
        {QStringLiteral("formula"), QJsonObject{}}, {QStringLiteral("enabled"), true},
        {QStringLiteral("availability"), QStringLiteral("available")},
        {QStringLiteral("unit"), QString{}},
        {QStringLiteral("payloadByteOrderOverride"), QStringLiteral("inherit")}};
    for (auto it = defaults.cbegin(); it != defaults.cend(); ++it)
        if (!result.contains(it.key())) result.insert(it.key(), it.value());
    result.insert(QStringLiteral("decodeCondition"), definition.decodeCondition);
    return result;
}

QJsonObject fields(const TelemetryDefinition& d) { return semanticTelemetryDefinition(d); }
void saveJson(const QString& path,const QJsonObject& value) {
  QSaveFile file(path); require(file.open(QIODevice::WriteOnly),"MONITOR_SAVE_FAILED",file.errorString());
  const auto bytes=QJsonDocument(value).toJson(); require(file.write(bytes)==bytes.size()&&file.commit(),"MONITOR_SAVE_FAILED",file.errorString());
}
}
MonitoringService::MonitoringService(const TelemetryStore* telemetry,const QString& dir,QString modelId,MonitoringEventSink sink)
 :telemetry_(telemetry),profiles_(QDir(dir).filePath("profiles")),templates_(QDir(dir).filePath("templates")),sessions_(telemetry,&profiles_,nullptr) {
  feed_.setDisplayBoundary(profiles_.workspaceEventDisplayBoundary());
  for(const auto& event:profiles_.recentWorkspaceEvents())feed_.collect(event.toObject().value("profile_id").toString(),event.toObject());
  for(const auto& event:profiles_.workspaceAlarmEvents())feed_.collect(event.toObject().value("profile_id").toString(),event.toObject());
  QObject::connect(&sessions_,&MonitoringSessionManager::eventRecorded,&sessions_,[this,modelId,sink](const QString& id,const QJsonObject& e){
    feed_.collect(id,profiles_.annotateEventArchivePosition(id,e));
    if(!sink)return;
    const auto kind=e.value("kind").toString();
    const bool alarm=monitoringEventIsNewAlarm(e);
    auto details = e;
    if (e.contains("recording_context")) details["recordingContext"] = e.value("recording_context");
    sink({{"modelId",modelId},{"source","monitoring"},{"type","tm.verdict."+kind.toLower()},
      {"status",kind},{"severity",alarm?"warning":"info"},{"runId",e.value("session_id")},
      {"summary",e.value("rule_name").toString()+" · "+kind},{"details",details}});
  });
}
MonitoringService::~MonitoringService() { sessions_.stopAll(); QObject::disconnect(&sessions_,nullptr,&sessions_,nullptr); }
void MonitoringService::applyBatch(const TelemetryBatch& batch) {
  for(const auto& id:sessions_.activeProfileIds())if(auto* runtime=sessions_.existingRuntime(id))runtime->evaluateAppliedBatch(batch);
  for (const auto& [id, session] : testSessions_) session->runtime->evaluateAppliedBatch(batch);
}
void MonitoringService::bind(MonitoringProfile& profile,const QJsonObject& binding) const {
  profile.telemetryProtocol=binding;
  for(auto& group:profile.groups)for(auto& rule:group.rules)for(auto* criteria:{&rule.assertionCriteria,&rule.intervalStartCriteria,&rule.intervalEndCriteria})for(auto& c:*criteria){
    QJsonArray dependencies;
    for(const auto& id:c.telemetryIds()){const int index=telemetry_->indexForReference(id);if(index>=0){const auto& d=telemetry_->definition(index);dependencies.append(QJsonObject{{"telemetry_id",id},{"fields",fields(d)}});if(id==c.telemetryId){c.telemetryName=d.name;c.telemetryType=ProtocolJsonCodec::dataTypeToString(d.dataType);}}}
    c.telemetryDefinitionSnapshot={{"dependencies",dependencies}};
  }
}
QJsonObject MonitoringService::validation(const MonitoringProfile& profile,const QJsonObject& binding) const {
  QString error; QJsonArray errors,warnings;
  if(!MonitoringProfileCodec::validate(profile,&error))errors.append(error);
  if(!telemetry_||!telemetry_->size())errors.append("尚未加载遥测协议。");
  if(!profile.telemetryProtocol.isEmpty()&&profile.telemetryProtocol!=binding)warnings.append("当前协议与准则保存时不同；请核对遥测定义，必要时重新绑定。");
  for(const auto& group:profile.groups)for(const auto& rule:group.rules)for(const auto* criteria:{&rule.assertionCriteria,&rule.intervalStartCriteria,&rule.intervalEndCriteria})for(const auto& c:*criteria){
    for(const auto& id:c.telemetryIds()){
      const int i=telemetry_->indexForReference(id);
      if(i<0){(rule.enabled?errors:warnings).append(rule.name+"：遥测不存在或不唯一："+id);continue;}
      const auto& d=telemetry_->definition(i);
      const auto type=ProtocolJsonCodec::dataTypeToString(d.dataType);
      if(!c.telemetryType.isEmpty()&&!compatibleTelemetryTypes(c.telemetryType,type))(rule.enabled?errors:warnings).append(rule.name+"：遥测 "+id+" 的类型不再兼容。");
      else if(!c.telemetryType.isEmpty()&&c.telemetryType!=type)warnings.append(rule.name+"：遥测 "+id+" 的类型已变化。");
      if(c.op.startsWith("enum_")&&d.enumMapping.isEmpty())(rule.enabled?errors:warnings).append(rule.name+"：遥测 "+id+" 缺少枚举映射。");
      auto savedDependencies=c.telemetryDefinitionSnapshot.value("dependencies").toArray();if(c.telemetryDefinitionSnapshot.contains("fields"))savedDependencies.append(c.telemetryDefinitionSnapshot);
      for(const auto& entry:savedDependencies){const auto old=entry.toObject();if(old.value("telemetry_id")==id&&old.value("fields").toObject()!=fields(d))warnings.append(rule.name+"：遥测 "+id+" 的定义已变化。");}
    }
  }
  return {{"status",errors.isEmpty()?(warnings.isEmpty()?"OK":"WARNING"):"ERROR"},{"errors",errors},{"warnings",warnings}};
}
QJsonObject MonitoringService::snapshot(const QString& id) const {
  auto* r=sessions_.existingRuntime(id);QJsonArray rules,reminders;
  if(r){for(const auto& s:r->snapshots())rules.append(QJsonObject{
    {"ruleId",s.ruleId},{"groupId",s.groupId},{"mode",s.mode},{"state",monitoringRuleStateText(s.state)},{"stateText",monitoringRuleStateDisplayName(s.state)},
    {"intervalStarted",s.intervalStarted},{"intervalEnded",s.intervalEnded},{"startTruth",s.startTruth},{"endTruth",s.endTruth},{"assertionTruth",s.assertionTruth},
    {"intervalElapsedMs",s.intervalElapsedMs},{"intervalRemainingMs",s.intervalRemainingMs},{"cycleIndex",double(s.cycleIndex)},{"cycleResult",s.cycleResult},
    {"activeAlarm",s.activeAlarm},{"acknowledged",s.acknowledged},{"alarmEventId",s.alarmEventId},{"reason",s.indeterminateReasonText},{"evidence",s.latestEvidence}});
    for(const auto& v:r->updateReminders())reminders.append(QJsonObject{{"telemetryId",v.telemetryId},{"name",v.telemetryName},{"elapsedMs",v.elapsedMs},{"ruleIds",QJsonArray::fromStringList(v.ruleIds)}});
  }
  return {{"profileId",id},{"state",r?monitoringSessionStateText(r->sessionState()):"STOPPED"},{"sessionId",r?r->sessionId():QString()},
    {"elapsedMs",r?r->elapsedMs():0},{"rules",rules},{"reminders",reminders},{"archive",r?r->eventArchiveStatus():QJsonObject{}}};
}
QJsonObject MonitoringService::call(const QString& method,const QJsonObject& p,const ResourceScope& scope,const QJsonObject& binding,const QJsonObject& recordingContext) {
  const auto op=method.mid(QString("tm.monitor.").size()),id=p.value("profileId").toString();QString error;
  const auto load=[&]{MonitoringProfile profile;require(profiles_.load(id,&profile,&error),"MONITOR_NOT_FOUND",error);return profile;};
  const auto editable=[&]{require(!sessions_.isActive(id),"MONITOR_RUNNING","请先停止此准则，再修改或删除。");};
  if(op=="list"){
    QJsonArray profiles;for(const auto& profile:profiles_.profiles(&error)){auto value=MonitoringProfileCodec::toJsonObject(profile);value["validation"]=validation(profile,binding);value["runtime"]=snapshot(profile.profileId);profiles.append(value);}
    require(error.isEmpty(),"MONITOR_READ_FAILED",error);return {{"status","OK"},{"profiles",profiles},{"binding",binding},{"activeCount",sessions_.activeCount()}};
  }
  if(op=="get"){const auto profile=load();return {{"status","OK"},{"profile",MonitoringProfileCodec::toJsonObject(profile)},{"validation",validation(profile,binding)},{"runtime",snapshot(id)}};}
  if(op=="save"||op=="validate"||op=="bind"){
    MonitoringProfile profile;require(MonitoringProfileCodec::fromJsonObject(p.value("profile").toObject(),&profile,&error),"MONITOR_INVALID",error);
    require(!sessions_.isActive(profile.profileId),"MONITOR_RUNNING","请先停止此准则，再保存修改。");
    if(op=="bind"||profile.telemetryProtocol.isEmpty())bind(profile,binding);
    const auto check=validation(profile,binding);
    if(op=="save"){require(MonitoringProfileCodec::validate(profile,&error),"MONITOR_INVALID",error);require(profiles_.save(profile,&error),"MONITOR_SAVE_FAILED",error);}
    return {{"status","OK"},{"profile",MonitoringProfileCodec::toJsonObject(profile)},{"validation",check}};
  }
  if(op=="remove"){editable();require(profiles_.remove(id,&error),"MONITOR_REMOVE_FAILED",error);return {{"status","OK"}};}
  if(op=="start"){
    const auto profile=load();const auto check=validation(profile,binding);require(check.value("status")!="ERROR","MONITOR_INVALID",QString::fromUtf8(QJsonDocument(check).toJson(QJsonDocument::Compact)));
    if(!sessions_.isActive(id)) {
      sessions_.runtimeFor(id)->setEventContextProvider([recordingContext] { return recordingContext; });
    }
    require(sessions_.start(id,&error),"MONITOR_START_FAILED",error);return {{"status","OK"},{"runtime",snapshot(id)}};
  }
  if(op=="pause"||op=="resume"||op=="stop"||op=="stopAll"){
    const bool success=op=="pause"?sessions_.pause(id,&error):op=="resume"?sessions_.resume(id,&error):op=="stop"?sessions_.stop(id,&error):sessions_.stopAll(&error);
    require(success,"MONITOR_CONTROL_FAILED",error);return {{"status","OK"},{"runtime",snapshot(id)}};
  }
  if(op=="status")return {{"status","OK"},{"runtime",snapshot(id)},{"activeCount",sessions_.activeCount()},{"activeAlarmCount",sessions_.activeAlarmCount()},{"historicalPendingAlarmCount",sessions_.historicalPendingAlarmCount()}};
  if(op=="acknowledge"){require(sessions_.acknowledge(id,p.value("eventId").toString(),&error),"MONITOR_ACK_FAILED",error);return {{"status","OK"}};}
  if(op=="sessions" && !p.value("sessionId").toString().isEmpty()){
    auto data = profiles_.reportSession(id,p.value("sessionId").toString(),&error);
    require(error.isEmpty(),"MONITOR_READ_FAILED",error);
    return {{"status","OK"},{"session",data}};
  }
  if(op=="sessions"){const auto values=profiles_.sessions(id,&error);require(error.isEmpty(),"MONITOR_READ_FAILED",error);return {{"status","OK"},{"sessions",values}};}
  if(op=="clearEvents"){
    const auto tails=profiles_.eventStreamTails(&error);require(error.isEmpty(),"MONITOR_CLEAR_FAILED",error);
    const auto boundary=feed_.boundaryAfterClear(tails);require(profiles_.saveWorkspaceEventDisplayBoundary(boundary,&error),"MONITOR_CLEAR_FAILED",error);feed_.clear(boundary);return {{"status","OK"}};
  }
  if(op=="events"){
    const auto session=p.value("sessionId").toString();
    if (!session.isEmpty() && p.contains("reportCursor")) {
      bool ok = false;
      auto cursor = p.value("reportCursor").toString().toLongLong(&ok);
      require(ok && cursor >= 0,"INVALID_ARGUMENT","监视事件分页位置无效。");
      const auto events = profiles_.sessionEvents(id,session,0,200,&error,&cursor);
      require(error.isEmpty(),"MONITOR_READ_FAILED",error);
      return {{"status","OK"},{"events",events},{"nextCursor",cursor<0 ? QString{} : QString::number(cursor)}};
    }
    const auto category=p.value("category").toString();using View=MonitoringWorkspaceEventFeed::View;
    const auto view=category=="alarms"?View::Alarms:category=="important"?View::Important:category=="active"?View::ActiveAlarms:category=="pending"?View::PendingAlarms:category=="run"?View::Run:View::All;
    auto events=session.isEmpty()?feed_.displayed(id,view,{}, {},id):profiles_.sessionEvents(id,session,qMax(0,p.value("offset").toInt()),qBound(1,p.value("limit").toInt(100),200),&error);
    require(error.isEmpty(),"MONITOR_READ_FAILED",error);
    if(session.isEmpty()){QJsonArray recent;for(int i=qMax(0,events.size()-200);i<events.size();++i)recent.append(events[i]);events=recent;}
    return {{"status","OK"},{"events",events}};
  }
  if(op=="export"||op=="exportEvents"){
    const auto dest=p.value("saveTo").toObject();const auto path=scope.destination(dest.value("sourceId").toString(),dest.value("relativePath").toString());
    require(!QFile::exists(path)||p.value("overwrite").toBool(),"FILE_EXISTS","目标文件已存在。");
    if(op=="export")saveJson(path,MonitoringProfileCodec::toJsonObject(load()));
    else require(profiles_.exportSessionEvents(id,p.value("sessionId").toString(),path,&error),"MONITOR_EXPORT_FAILED",error);
    return {{"status","OK"},{"path",path}};
  }
  if(op=="import"){
    MonitoringProfile profile;require(profiles_.loadFile(scope.resolve(p.value("resourceId").toString()),&profile,&error),"MONITOR_IMPORT_FAILED",error);
    profile.profileId=createMonitoringId("profile");return {{"status","OK"},{"profile",MonitoringProfileCodec::toJsonObject(profile)},{"validation",validation(profile,binding)}};
  }
  if(op=="templates"){
    QJsonArray values;for(const auto& value:templates_.templates(&error))values.append(encoded(value));require(error.isEmpty(),"TEMPLATE_READ_FAILED",error);
    return {{"status","OK"},{"templates",values},{"folders",QJsonArray::fromStringList(templates_.folders())}};
  }
  if(op=="template.save"){
    const auto value=p.value("template").toObject();MonitoringTemplate t;t.templateId=value.value("templateId").toString();if(t.templateId.isEmpty())t.templateId=createMonitoringId("template");
    t.name=value.value("name").toString();t.description=value.value("description").toString();t.folder=value.value("folder").toString();t.sourceProtocol=binding;
    require(MonitoringProfileCodec::fromJsonObject(value.value("profile").toObject(),&t.profile,&error),"TEMPLATE_INVALID",error);
    require(templates_.save(t,&error),"TEMPLATE_SAVE_FAILED",error);return {{"status","OK"},{"template",encoded(t)}};
  }
  if(op=="template.update"){
    MonitoringTemplate target;MonitoringTemplateEditToken token;const auto templateId=p.value("templateId").toString();
    require(templates_.loadForEdit(templateId,&target,&token,&error),"TEMPLATE_NOT_FOUND",error);
    MonitoringProfile profile;require(MonitoringProfileCodec::fromJsonObject(p.value("profile").toObject(),&profile,&error),"MONITOR_INVALID",error);
    target.profile=monitoringProfileForTemplateUpdate(profile,target);require(templates_.saveEdited(target,token,&error),"TEMPLATE_SAVE_FAILED",error);return {{"status","OK"},{"template",encoded(target)}};
  }
  if(op=="template.export"){
    const auto dest=p.value("saveTo").toObject();const auto path=scope.destination(dest.value("sourceId").toString(),dest.value("relativePath").toString());require(!QFile::exists(path),"FILE_EXISTS","目标文件已存在。");require(templates_.exportFile(p.value("templateId").toString(),path,&error),"TEMPLATE_EXPORT_FAILED",error);return {{"status","OK"},{"path",path}};
  }
  if(op=="template.import"){
    MonitoringTemplate value;require(templates_.loadFile(scope.resolve(p.value("resourceId").toString()),&value,&error),"TEMPLATE_IMPORT_FAILED",error);value.templateId=createMonitoringId("template");return {{"status","OK"},{"template",encoded(value)}};
  }
  if(op=="template.remove"){require(templates_.remove(p.value("templateId").toString(),&error),"TEMPLATE_REMOVE_FAILED",error);return {{"status","OK"}};}
  if(op=="template.instantiate"){
    MonitoringTemplate t;require(templates_.load(p.value("templateId").toString(),&t,&error),"TEMPLATE_NOT_FOUND",error);
    const auto profile=instantiateMonitoringTemplate(t,telemetry_,binding,p.value("name").toString(t.name));
    return {{"status","OK"},{"profile",MonitoringProfileCodec::toJsonObject(profile)},{"validation",validation(profile,binding)}};
  }
  if(op=="template.compose"){
    auto draft=p.value("profile").toObject();auto header=draft;header["groups"]=QJsonArray{};
    MonitoringProfile additions;require(MonitoringProfileCodec::fromJsonObject(header,&additions,&error),"MONITOR_INVALID",error);QVector<MonitoringTemplate> values;
    for(const auto& value:p.value("templateIds").toArray()){MonitoringTemplate t;require(templates_.load(value.toString(),&t,&error),"TEMPLATE_NOT_FOUND",error);values.append(t);}
    require(composeMonitoringTemplates(&additions,values,telemetry_,&error),"TEMPLATE_COMPOSE_FAILED",error);
    const auto composed=MonitoringProfileCodec::toJsonObject(additions);auto groups=draft.value("groups").toArray();for(const auto& group:composed.value("groups").toArray())groups.append(group);draft["groups"]=groups;draft["metadata"]=composed.value("metadata");
    return {{"status","OK"},{"profile",draft}};
  }
  if(op=="template.folder"){
    const auto action=p.value("action").toString(),name=p.value("name").toString();
    const bool success=action=="remove"?templates_.removeFolder(name,&error):action=="rename"?templates_.renameFolder(name,p.value("newName").toString(),&error):templates_.addFolder(name,&error);
    require(success,"TEMPLATE_FOLDER_FAILED",error);return {{"status","OK"}};
  }
  throw RuntimeError("METHOD_NOT_FOUND","未知状态监视操作。");
}
QJsonObject MonitoringService::testingCall(const QString& method, const QJsonObject& params, const QJsonObject& binding) {
  const auto id = params.value("monitorId").toString();
  static const QRegularExpression monitorKey(QStringLiteral("^[a-f0-9-]{36}/.{1,128}$"));
  require(monitorKey.match(id).hasMatch(), "MONITOR_INVALID", "测试过程监视标识无效。");
  const auto operation = method.mid(QStringLiteral("tm.testing.monitor.").size());
  const auto found = testSessions_.find(id);
  if (operation == "start") {
    require(found == testSessions_.end(), "MONITOR_RUNNING", "测试过程准则已运行。");
    MonitoringProfile profile;
    QString error;
    require(MonitoringProfileCodec::fromJsonObject(params.value("profile").toObject(), &profile, &error), "MONITOR_INVALID", error);
    const auto included = params.value("ruleIds").toArray(), excluded = params.value("excludedRuleIds").toArray();
    bool enabled = false;
    for (auto& group : profile.groups) {
      group.rules.removeIf([&](const MonitoringRule& rule) {
        return (!included.isEmpty() && !included.contains(rule.ruleId)) || excluded.contains(rule.ruleId);
      });
      for (const auto& rule : group.rules) enabled = enabled || rule.enabled;
    }
    profile.groups.removeIf([](const MonitoringGroup& group) { return group.rules.isEmpty(); });
    if (!enabled) {
      require(included.isEmpty(), "MONITOR_INVALID", "步骤区间绑定了不存在或禁用的过程准则。");
      return {{"status", "OK"}, {"started", false}};
    }
    const auto reviewedVersion = profile.telemetryProtocol.value("version").toString();
    require(reviewedVersion.isEmpty() || reviewedVersion == binding.value("version").toString(),
      "TELEMETRY_CHANGED", "过程准则绑定的遥测协议同当前已加载版本不一致。");
    const auto check = validation(profile, binding);
    require(check.value("status") != "ERROR", "MONITOR_INVALID", QString::fromUtf8(QJsonDocument(check).toJson(QJsonDocument::Compact)));
    auto session = std::make_unique<TestSession>();
    session->runtime = std::make_unique<MonitoringRuntime>(telemetry_, nullptr);
    auto* entry = session.get();
    auto* runtime = entry->runtime.get();
    runtime->setEmbeddedTestSession(true);
    runtime->setEventContext({{"test_monitor_id", id}});
    QObject::connect(runtime, &MonitoringRuntime::eventRecorded, runtime, [entry](const QJsonObject& event) { entry->pendingEvents.append(event); });
    require(runtime->start(profile, &error), "MONITOR_START_FAILED", error);
    testSessions_.emplace(id, std::move(session));
    return {{"status", "OK"}, {"started", true}};
  }
  require(operation == "poll" || operation == "finish", "METHOD_NOT_FOUND", "未知测试过程监视操作。");
  if (found == testSessions_.end()) return {{"status", "OK"}, {"events", QJsonArray{}}};
  auto& session = *found->second;
  if (operation == "finish") {
    QString error;
    if (session.runtime->sessionState() != MonitoringSessionState::Stopped)
      require(session.runtime->finishTestSession(params.value("reason").toString("TEST_INTERRUPTED"), &error),
              "MONITOR_CONTROL_FAILED", error);
  }
  const auto events = std::exchange(session.pendingEvents, {});
  if (operation == "finish") testSessions_.erase(found);
  return {{"status", "OK"}, {"events", events}};
}
}
