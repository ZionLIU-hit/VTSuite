#include "TmService.h"
#include "EventStore.h"
#include "RuntimeError.h"
#include "monitoring/MonitoringProfileCodec.h"
#include <QtTest>
#include <QTemporaryDir>
#include <QMutex>
using namespace vtsuite;
class MonitoringServiceTest:public QObject {
 Q_OBJECT
 QJsonObject scope(const QString& directory,QString model="monitor-test") {return {{"modelId",model},{"scope",QJsonObject{{"modelId",model},{"rootPath",directory},{"sources",QJsonArray{QJsonObject{{"id","files"},{"modelId",model},{"type","directory"},{"absolutePath",directory},{"resourceKind","tm_protocol"}}}}}}};}
 void open(TmService& tm,QJsonObject p){p["protocol"]=QJsonObject{{"schemaVersion","2.0"},{"protocolName","状态监视回归"},{"protocolId","monitor"},{"telemetry",QJsonArray{QJsonObject{{"id","A"},{"name","电压"},{"dataType","UInt8"},{"streamPosition",0},{"declaredLength",1}}}}};p["saveTo"]=QJsonObject{{"sourceId","files"},{"relativePath","protocol.json"}};p["activate"]=true;tm.call("tm.protocol.create",p);}
 QJsonObject profile(){MonitoringProfile p;p.profileId="profile-test";p.name="电压监视";MonitoringGroup g;g.groupId="g";g.name="常规";MonitoringRule r;r.ruleId="r";r.name="电压下限";r.requirement="HOLD";r.intervalEntryWindowMs=0;MonitoringCriterion c;c.criterionId="c";c.telemetryId="A";c.op="greater_equal";c.value=10;r.assertionCriteria.append(c);g.rules.append(r);p.groups.append(g);return MonitoringProfileCodec::toJsonObject(p);}
private slots:
 void reportFreezesRulesAndUsesExistingRecording(){
  QTemporaryDir dir;
  auto p=scope(dir.path());
  QString sessionId, file, recordingId;
  QJsonArray published;
  QMutex mutex;
  {
   TmService tm(dir.path(),[&](QJsonObject e){QMutexLocker guard(&mutex);published.append(e);});
   open(tm,p);
   auto frozen=profile();
   auto group=frozen.value("groups").toArray().first().toObject();
   auto rule=group.value("rules").toArray().first().toObject();
   rule["report"]=QJsonObject{{"plot","always"},{"beforeSec",13}};
   group["rules"]=QJsonArray{rule};
   frozen["groups"]=QJsonArray{group};
   p["profile"]=frozen;
   tm.call("tm.monitor.save",p);
   p.remove("profile");
   p["profileId"]="profile-test";
   tm.call("tm.monitor.start",p);
   QVERIFY(!tm.call("tm.recording.status",p).value("recording").toObject().value("active").toBool());
   tm.call("tm.monitor.stop",p);
   p["saveTo"]=QJsonObject{{"sourceId","files"},{"relativePath","test.sqlite"}};
   tm.call("tm.recording.start",p);
   p.remove("saveTo");
   const auto recording=tm.call("tm.recording.status",p).value("recording").toObject();
   file=recording.value("path").toString();
   recordingId=recording.value("raw").toObject().value("session_id").toString();
   QVERIFY(!file.isEmpty());
   QVERIFY(!recordingId.isEmpty());
   sessionId=tm.call("tm.monitor.start",p).value("runtime").toObject().value("sessionId").toString();
   QVERIFY(!sessionId.isEmpty());
   auto inject=p;
   inject["apply"]=true;
   for(int i=0;i<50;++i) {
    inject["hex"]=i%2==0?"05":"14";
    tm.call("tm.decode",inject);
   }
   tm.call("tm.monitor.stop",p);
   QVERIFY(tm.call("tm.recording.status",p).value("recording").toObject().value("active").toBool());
   tm.call("tm.recording.stop",p);
   auto edit=p;
   edit["profile"]=profile();
   tm.call("tm.monitor.save",edit);
  }
  const QJsonObject location{{"databasePath",file},{"recordingId",recordingId}};
  bool linked = false, withoutRecording = false;
  for(const auto& value:published){
   const auto event=value.toObject();
   if(event.value("source")!="monitoring")continue;
   const auto details=event.value("details").toObject();
   if(event.value("runId").toString()==sessionId){
    QCOMPARE(details.value("recordingContext").toObject(),location);
    QCOMPARE(details.value("recording_context").toObject(),location);
    linked = true;
   } else {
    QVERIFY(!details.contains("recordingContext"));
    withoutRecording = true;
   }
  }
  QVERIFY(linked && withoutRecording);
  TmService reopened(dir.path());
  p["sessionId"]=sessionId;
  const auto session=reopened.call("tm.monitor.sessions",p).value("session").toObject();
  const auto frozen=session.value("profile").toObject().value("groups").toArray().first().toObject()
     .value("rules").toArray().first().toObject().value("report").toObject();
  QCOMPARE(frozen.value("plot").toString(),QString("always"));
  QCOMPARE(frozen.value("beforeSec").toInt(),13);
  QString cursor="0";
  int count=0;
  do {
   p["reportCursor"]=cursor;
   const auto page=reopened.call("tm.monitor.events",p);
   QVERIFY(!page.value("events").toArray().isEmpty());
   for(const auto& row:page.value("events").toArray()){
    const auto event=row.toObject();
    QCOMPARE(event.value("session_id").toString(),sessionId);
    QCOMPARE(event.value("recording_context").toObject(),location);
    ++count;
   }
   const auto next=page.value("nextCursor").toString();
   QVERIFY(next.isEmpty()||next.toLongLong()>cursor.toLongLong());
   cursor=next;
  } while(!cursor.isEmpty());
  QCOMPARE(count,session.value("event_count").toInt());
  QVERIFY(count>1);
 }
 void dataToAlarmRecoveryAcknowledgementAndRestart(){
  QTemporaryDir dir;QMutex mutex;QJsonArray published;
  {
   TmService tm(dir.path(),[&](QJsonObject e){QMutexLocker guard(&mutex);published.append(e);});auto p=scope(dir.path());open(tm,p);
   p["profile"]=profile();QCOMPARE(tm.call("tm.monitor.save",p).value("status").toString(),QString("OK"));p.remove("profile");p["profileId"]="profile-test";
   tm.call("tm.monitor.start",p);auto inject=p;inject["apply"]=true;inject["hex"]="05";tm.call("tm.decode",inject);
   auto state=tm.call("tm.monitor.status",p).value("runtime").toObject().value("rules").toArray().first().toObject();QVERIFY2(state.value("activeAlarm").toBool(),qPrintable(QJsonDocument(state).toJson()));
   p["eventId"]=state.value("alarmEventId");tm.call("tm.monitor.acknowledge",p);QVERIFY(tm.call("tm.monitor.status",p).value("runtime").toObject().value("rules").toArray().first().toObject().value("acknowledged").toBool());
   inject["hex"]="14";tm.call("tm.decode",inject);QVERIFY(!tm.call("tm.monitor.status",p).value("runtime").toObject().value("rules").toArray().first().toObject().value("activeAlarm").toBool());
   bool blocked=false;try{tm.call("tm.protocol.close",p);}catch(const RuntimeError& e){blocked=e.code=="MONITOR_RUNNING";}QVERIFY(blocked);
   tm.call("tm.monitor.pause",p);QCOMPARE(tm.call("tm.monitor.status",p).value("runtime").toObject().value("state").toString(),QString("PAUSED"));tm.call("tm.monitor.resume",p);tm.call("tm.monitor.stop",p);
   QMutexLocker guard(&mutex);QVERIFY(std::any_of(published.begin(),published.end(),[](const QJsonValue& v){return v.toObject().value("type")=="tm.verdict.alarm_started";}));
  }
  TmService reopened(dir.path());auto p=scope(dir.path());p["profileId"]="profile-test";QCOMPARE(reopened.call("tm.monitor.get",p).value("profile").toObject().value("name").toString(),QString("电压监视"));QVERIFY(!reopened.call("tm.monitor.sessions",p).value("sessions").toArray().isEmpty());QVERIFY(!reopened.call("tm.monitor.events",p).value("events").toArray().isEmpty());
  const auto other=reopened.call("tm.monitor.list",scope(dir.path(),"other-model"));QVERIFY(other.value("profiles").toArray().isEmpty());
 }
 void templatesAndMissingReferences(){QTemporaryDir dir;TmService tm(dir.path());auto p=scope(dir.path());open(tm,p);p["profile"]=profile();tm.call("tm.monitor.save",p);p["template"]=QJsonObject{{"templateId","template-test"},{"name","电压模板"},{"folder","电源"},{"profile",profile()}};tm.call("tm.monitor.template.save",p);p["templateId"]="template-test";const auto instance=tm.call("tm.monitor.template.instantiate",p).value("profile").toObject();QVERIFY(instance.value("profile_id")!="profile-test");p["profile"]=instance;tm.call("tm.monitor.save",p);QCOMPARE(tm.call("tm.monitor.list",p).value("profiles").toArray().size(),2);p["templateIds"]=QJsonArray{"template-test"};const auto composed=tm.call("tm.monitor.template.compose",p).value("profile").toObject();QVERIFY(composed.value("groups").toArray().size()>=1);auto bad=profile();auto groups=bad["groups"].toArray();auto g=groups[0].toObject();auto rules=g["rules"].toArray();auto r=rules[0].toObject();auto a=r["assertion"].toObject();auto criteria=a["criteria"].toArray();auto criterion=criteria[0].toObject();criterion["telemetry_id"]="MISSING";criteria[0]=criterion;a["criteria"]=criteria;r["assertion"]=a;rules[0]=r;g["rules"]=rules;groups[0]=g;bad["groups"]=groups;p["profile"]=bad;QCOMPARE(tm.call("tm.monitor.validate",p).value("validation").toObject().value("status").toString(),QString("ERROR"));}
 void clearingDisplayPreservesArchiveAndNewEvents(){QTemporaryDir dir;QString eventId;{EventStore store(dir.path());const auto old=store.append({{"modelId","one"},{"type","tm.verdict.alarm_started"},{"status","ALARM_STARTED"},{"summary","原事件"}});eventId=old["eventId"].toString();store.append({{"modelId","two"},{"type","tc.send.finished"},{"status","OK"}});store.clearDisplay("one");QVERIFY(store.query("one",{}).value("events").toArray().isEmpty());QCOMPARE(store.query("two",{}).value("events").toArray().size(),1);QCOMPARE(store.query("one",{{"includeCleared",true}}).value("events").toArray().size(),1);store.append({{"modelId","one"},{"type","tm.verdict.alarm_recovered"},{"status","ALARM_RECOVERED"}});QCOMPARE(store.query("one",{}).value("events").toArray().size(),1);}EventStore reopened(dir.path());QCOMPARE(reopened.query("one",{}).value("events").toArray().size(),1);QCOMPARE(reopened.describe("one",eventId)["summary"].toString(),QString("原事件"));}
};
QTEST_GUILESS_MAIN(MonitoringServiceTest)
#include "test_monitoring_service.moc"
