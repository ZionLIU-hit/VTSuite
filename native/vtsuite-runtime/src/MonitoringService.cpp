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
namespace vtsuite {
namespace {
QJsonObject encoded(const MonitoringTemplate& t) { return {{"templateId",t.templateId},{"name",t.name},{"description",t.description},{"folder",t.folder},{"profile",MonitoringProfileCodec::toJsonObject(t.profile)},{"sourceProtocol",t.sourceProtocol}}; }
bool isNumericScalarType(const QString& type)
{
    const QString normalized = type.trimmed().toLower();
    if (normalized.endsWith(QStringLiteral("array"))) return false;
    static const QRegularExpression integerPattern(QStringLiteral("^(?:u?int)(?:8|16|32|64)$"));
    return integerPattern.match(normalized).hasMatch()
        || normalized == QStringLiteral("float32")
        || normalized == QStringLiteral("float64")
        || normalized == QStringLiteral("double");
}

bool isDiscreteScalarType(const QString& type)
{
    const QString normalized = type.trimmed().toLower();
    return normalized == QStringLiteral("boolean") || normalized == QStringLiteral("enum")
        || normalized == QStringLiteral("bitfield");
}

bool isSupportedScalarType(const QString& type)
{
    return isNumericScalarType(type) || isDiscreteScalarType(type);
}

bool compatibleTelemetryTypes(const QString& savedType, const QString& currentType)
{
    if (savedType.compare(currentType, Qt::CaseInsensitive) == 0) return true;
    if (savedType.contains("Array", Qt::CaseInsensitive)
        || currentType.contains("Array", Qt::CaseInsensitive)) return false;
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
    sink({{"modelId",modelId},{"source","monitoring"},{"type","tm.verdict."+kind.toLower()},
      {"status",kind},{"severity",alarm?"warning":"info"},{"runId",e.value("session_id")},
      {"summary",e.value("rule_name").toString()+" · "+kind},{"details",e}});
  });
}
MonitoringService::~MonitoringService() { sessions_.stopAll(); QObject::disconnect(&sessions_,nullptr,&sessions_,nullptr); }
void MonitoringService::applyBatch(const TelemetryBatch& batch) {
  for(const auto& id:sessions_.activeProfileIds())if(auto* runtime=sessions_.existingRuntime(id))runtime->evaluateAppliedBatch(batch);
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
  QString error; QJsonArray errors,warnings,issues;
  const auto appendCriterionError=[&](const MonitoringRule& rule,const MonitoringCriterion& criterion,
                                      const QString& section,const QString& message,
                                      const QString& telemetryId=QString{}){
    errors.append(message);
    QJsonObject location{{"ruleId",rule.ruleId},{"ruleName",rule.name},
      {"criterionId",criterion.criterionId},{"section",section},{"field","telemetry"}};
    if(!telemetryId.isEmpty())location.insert("telemetryId",telemetryId);
    issues.append(QJsonObject{{"location",location},{"severity","error"},{"message",message}});
  };
  if(!MonitoringProfileCodec::validate(profile,&error))errors.append(error);
  if(!telemetry_||!telemetry_->size())errors.append("尚未加载遥测协议。");
  if(!profile.telemetryProtocol.isEmpty()&&profile.telemetryProtocol!=binding)warnings.append("当前协议与准则保存时不同；请核对遥测定义，必要时重新绑定。");
  if (!telemetry_ || !telemetry_->size())
    return {{"status", errors.isEmpty() ? "OK" : "ERROR"}, {"errors", errors}, {"warnings", warnings},{"issues",issues}};
  for(const auto& group:profile.groups)for(const auto& rule:group.rules){
    // Preserve drafts on disabled rules and inactive interval boundaries without
    // treating those references as dependencies of the current run.
    if (!rule.enabled) continue;
    QVector<const QVector<MonitoringCriterion>*> activeCriteria{&rule.assertionCriteria};
    if (rule.intervalStartType == QStringLiteral("CONDITION"))
      activeCriteria.append(&rule.intervalStartCriteria);
    if (rule.intervalEndType == QStringLiteral("CONDITION"))
      activeCriteria.append(&rule.intervalEndCriteria);
    for(const auto* criteria:activeCriteria)for(const auto& c:*criteria){
      const QString section=criteria==&rule.assertionCriteria?QStringLiteral("assertion")
        :criteria==&rule.intervalStartCriteria?QStringLiteral("start"):QStringLiteral("end");
      const bool calculated = !c.calculation.isEmpty();
      if (calculated && c.telemetryType.compare(QStringLiteral("Double"), Qt::CaseInsensitive) != 0)
        appendCriterionError(rule,c,section,rule.name+"：计算结果类型必须为Double。");
      auto savedDependencies=c.telemetryDefinitionSnapshot.value("dependencies").toArray();
      if(c.telemetryDefinitionSnapshot.contains("fields"))savedDependencies.append(c.telemetryDefinitionSnapshot);
      for(const auto& id:c.telemetryIds()){
        const int i=telemetry_->indexForReference(id);
        if(i<0){appendCriterionError(rule,c,section,rule.name+"：遥测不存在或不唯一："+id,id);continue;}
        const auto& d=telemetry_->definition(i);
        const auto type=ProtocolJsonCodec::dataTypeToString(d.dataType);
        if (!isSupportedScalarType(type)) {
          appendCriterionError(rule,c,section,rule.name+"：遥测 "+id+" 的类型不支持判读。",id);
          continue;
        }
        // For calculations telemetry_type is the result type (Double). Check
        // each dependency against its own saved input type. Never compare an
        // input directly to the calculation result type.
        QString savedInputType;
        for(const auto& entry:savedDependencies){
          const auto old=entry.toObject();
          if(old.value("telemetry_id").toString()==id){
            savedInputType=old.value("fields").toObject().value("dataType").toString();
            if(!savedInputType.isEmpty())break;
          }
        }
        if(!calculated){
          QStringList expectedTypes;
          if(!c.telemetryType.isEmpty())expectedTypes.append(c.telemetryType);
          if(!savedInputType.isEmpty()&&!expectedTypes.contains(savedInputType,Qt::CaseInsensitive))expectedTypes.append(savedInputType);
          for(const auto& expectedType:expectedTypes){
            if(!compatibleTelemetryTypes(expectedType,type))appendCriterionError(rule,c,section,rule.name+"：遥测 "+id+" 的类型不再兼容。",id);
            else if(expectedType.compare(type,Qt::CaseInsensitive)!=0)warnings.append(rule.name+"：遥测 "+id+" 的类型已变化。");
          }
          if(c.op.startsWith("enum_")&&d.enumMapping.isEmpty())
            appendCriterionError(rule,c,section,rule.name+"：遥测 "+id+" 缺少枚举映射。",id);
        }else if(savedInputType.isEmpty()){
          warnings.append(rule.name+"：计算输入 "+id+" 缺少输入类型快照，按当前类型支持性校验。");
        }else if(!compatibleTelemetryTypes(savedInputType,type)){
          appendCriterionError(rule,c,section,rule.name+"：计算输入 "+id+" 的类型不再兼容。",id);
        }else if(savedInputType.compare(type,Qt::CaseInsensitive)!=0){
          warnings.append(rule.name+"：计算输入 "+id+" 的类型已变化。");
        }
        for(const auto& entry:savedDependencies){const auto old=entry.toObject();if(old.value("telemetry_id")==id&&old.value("fields").toObject()!=fields(d))warnings.append(rule.name+"：遥测 "+id+" 的定义已变化。");}
      }
    }
  }
  return {{"status",errors.isEmpty()?(warnings.isEmpty()?"OK":"WARNING"):"ERROR"},{"errors",errors},{"warnings",warnings},{"issues",issues}};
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
    {"startedAt",r?r->startedAt():QString()},{"elapsedMs",r?r->elapsedMs():0},
    {"rules",rules},{"reminders",reminders},{"archive",r?r->eventArchiveStatus():QJsonObject{}}};
}
QJsonObject MonitoringService::call(const QString& method,const QJsonObject& p,const ResourceScope& scope,const QJsonObject& binding) {
  const auto op=method.mid(QString("tm.monitor.").size()),id=p.value("profileId").toString();QString error;
  const auto load=[&]{MonitoringProfile profile;require(profiles_.load(id,&profile,&error),"MONITOR_NOT_FOUND",error);return profile;};
  const auto editable=[&]{require(!sessions_.isActive(id),"MONITOR_RUNNING","请先停止此准则，再修改或删除。");};
  if(op=="workspace"){
    QJsonArray sessions;QStringList activeIds=sessions_.activeProfileIds();int occurrencePendingCount=0;
    for(const auto& profileId:activeIds){
      auto* runtime=sessions_.existingRuntime(profileId);if(!runtime)continue;
      QJsonObject ruleCounts{{"total",0},{"normal",0},{"passed",0},{"alarm",0},{"indeterminate",0}};
      for(const auto& snapshot:runtime->snapshots()){
        ruleCounts["total"]=ruleCounts.value("total").toInt()+1;
        const auto state=monitoringRuleStateText(snapshot.state).toLower();
        if(state=="normal")ruleCounts["normal"]=ruleCounts.value("normal").toInt()+1;
        else if(state=="passed")ruleCounts["passed"]=ruleCounts.value("passed").toInt()+1;
        else if(state=="alarm")ruleCounts["alarm"]=ruleCounts.value("alarm").toInt()+1;
        else if(state=="indeterminate")ruleCounts["indeterminate"]=ruleCounts.value("indeterminate").toInt()+1;
      }
      const int pending=sessions_.latestSessionPendingAlarmCount(profileId);occurrencePendingCount+=pending;
      auto summary=snapshot(profileId);summary.insert("profileName",runtime->profile().name);
      summary.insert("ruleCounts",ruleCounts);summary.insert("activeAlarmCount",runtime->activeAlarmCount());
      summary.insert("pendingAcknowledgementCount",pending);sessions.append(summary);
    }
    const int activeAlarmCount=sessions_.activeAlarmCount();
    return {{"status","OK"},{"sessions",sessions},{"activeProfileIds",QJsonArray::fromStringList(activeIds)},
      {"activeCount",activeIds.size()},{"activeAlarmCount",activeAlarmCount},
      {"occurrencePendingCount",occurrencePendingCount},
      {"latestSessionPendingAlarmCount",occurrencePendingCount},
      {"historicalPendingAlarmCount",sessions_.historicalPendingAlarmCount()}};
  }
  if(op=="list"){
    QJsonArray profiles;for(const auto& profile:profiles_.profiles(&error)){auto value=MonitoringProfileCodec::toJsonObject(profile);value["validation"]=validation(profile,binding);value["runtime"]=snapshot(profile.profileId);profiles.append(value);}
    require(error.isEmpty(),"MONITOR_READ_FAILED",error);return {{"status","OK"},{"profiles",profiles},{"binding",binding},{"activeCount",sessions_.activeCount()}};
  }
  if(op=="get"){const auto profile=load();return {{"status","OK"},{"profile",MonitoringProfileCodec::toJsonObject(profile)},{"validation",validation(profile,binding)},{"runtime",snapshot(id)}};}
  if(op=="save"||op=="validate"||op=="bind"){
    MonitoringProfile profile;require(MonitoringProfileCodec::fromJsonObject(p.value("profile").toObject(),&profile,&error),"MONITOR_INVALID",error);
    require(!sessions_.isActive(profile.profileId),"MONITOR_RUNNING","请先停止此准则，再保存修改。");
    const bool existingProfile=QFile::exists(profiles_.profileFilePath(profile.profileId));
    if(op=="bind")bind(profile,binding);
    else if(profile.telemetryProtocol.isEmpty()){
      if(existingProfile){
        // An older saved profile can lack calculation input snapshots. Record
        // the active protocol identity, but do not claim its current types were
        // the historical input types. Validation will warn and check support.
        profile.telemetryProtocol=binding;
      }else bind(profile,binding);
    }
    const auto check=validation(profile,binding);
    if(op=="save"){require(MonitoringProfileCodec::validate(profile,&error),"MONITOR_INVALID",error);require(profiles_.save(profile,&error),"MONITOR_SAVE_FAILED",error);}
    return {{"status","OK"},{"profile",MonitoringProfileCodec::toJsonObject(profile)},{"validation",check}};
  }
  if(op=="remove"){editable();require(profiles_.remove(id,&error),"MONITOR_REMOVE_FAILED",error);return {{"status","OK"}};}
  if(op=="start"){
    const auto profile=load();const auto check=validation(profile,binding);require(check.value("status")!="ERROR","MONITOR_INVALID",QString::fromUtf8(QJsonDocument(check).toJson(QJsonDocument::Compact)));
    require(sessions_.start(id,&error),"MONITOR_START_FAILED",error);return {{"status","OK"},{"runtime",snapshot(id)}};
  }
  if(op=="pause"||op=="resume"||op=="stop"||op=="stopAll"){
    const bool success=op=="pause"?sessions_.pause(id,&error):op=="resume"?sessions_.resume(id,&error):op=="stop"?sessions_.stop(id,&error):sessions_.stopAll(&error);
    require(success,"MONITOR_CONTROL_FAILED",error);return {{"status","OK"},{"runtime",snapshot(id)}};
  }
  if(op=="status")return {{"status","OK"},{"runtime",snapshot(id)},{"activeCount",sessions_.activeCount()},{"activeAlarmCount",sessions_.activeAlarmCount()},{"historicalPendingAlarmCount",sessions_.historicalPendingAlarmCount()}};
  if(op=="acknowledge"){require(sessions_.acknowledge(id,p.value("eventId").toString(),&error),"MONITOR_ACK_FAILED",error);return {{"status","OK"}};}
  if(op=="sessions"){const auto values=profiles_.sessions(id,&error);require(error.isEmpty(),"MONITOR_READ_FAILED",error);return {{"status","OK"},{"sessions",values}};}
  if(op=="clearEvents"){
    const auto tails=profiles_.eventStreamTails(&error);require(error.isEmpty(),"MONITOR_CLEAR_FAILED",error);
    const auto boundary=feed_.boundaryAfterClear(tails);require(profiles_.saveWorkspaceEventDisplayBoundary(boundary,&error),"MONITOR_CLEAR_FAILED",error);feed_.clear(boundary);return {{"status","OK"}};
  }
  if(op=="events"){
    const auto session=p.value("sessionId").toString();
    const auto category=p.value("category").toString();using View=MonitoringWorkspaceEventFeed::View;
    const auto view=category=="alarms"?View::Alarms:category=="important"?View::Important:category=="active"?View::ActiveAlarms:category=="pending"?View::PendingAlarms:category=="run"?View::Run:View::All;
    const auto profileFilterId=p.value("filterProfileId").toString(id);
    const auto sessionProfileId=id.isEmpty()?profileFilterId:id;
    if(!session.isEmpty())require(!sessionProfileId.isEmpty(),"MONITOR_INVALID","按会话查询事件时需要准则筛选。");
    auto events=session.isEmpty()?feed_.displayed(QString(),view,{}, {},profileFilterId):profiles_.sessionEvents(sessionProfileId,session,qMax(0,p.value("offset").toInt()),qBound(1,p.value("limit").toInt(100),200),&error);
    require(error.isEmpty(),"MONITOR_READ_FAILED",error);
    if(session.isEmpty()){QJsonArray recent;for(int i=qMax(0,events.size()-200);i<events.size();++i)recent.append(events[i]);events=recent;}
    QJsonArray eventProfiles;QSet<QString> seenProfiles;
    for(int i=0;i<events.size();++i){auto event=events[i].toObject();
      if(event.value("profile_id").toString().isEmpty()&&!id.isEmpty())event.insert("profile_id",id);
      if(event.value("source").toString().isEmpty())event.insert("source","monitoring");
      if(event.value("event_class").toString().isEmpty())event.insert("event_class",monitoringEventClass(event));
      event.insert("needs_acknowledgement",monitoringEventNeedsAcknowledgement(event)
          && !event.value("acknowledged").toBool());events[i]=event;
      const auto eventProfileId=event.value("profile_id").toString();
      if(!eventProfileId.isEmpty()&&!seenProfiles.contains(eventProfileId)){
        seenProfiles.insert(eventProfileId);QString profileName=event.value("profile_name").toString();
        if(profileName.isEmpty())if(auto* runtime=sessions_.existingRuntime(eventProfileId))profileName=runtime->profile().name;
        eventProfiles.append(QJsonObject{{"profileId",eventProfileId},{"profileName",profileName}});
      }
    }
    return {{"status","OK"},{"events",events},{"profiles",eventProfiles}};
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
}
