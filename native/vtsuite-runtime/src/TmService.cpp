#include "RpcPageBudget.h"
#include <optional>
#include "TmService.h"
#include "testing/TelemetryHealth.h"
#include "core/SearchMatcher.h"
#include "MonitoringService.h"
#include "ResourceScope.h"
#include "RecordingCleanup.h"
#include "ProtocolCommit.h"
#include "ProtocolVersionSnapshot.h"
#include "RuntimeError.h"
#include "RequestGuard.h"
#include "core/TelemetryStore.h"
#include "testverdict/VerdictEngine.h"
#include "testverdict/TestingWindow.h"
#include "core/TelemetryRawFormatter.h"
#include "core/TelemetryProtocolAccess.h"
#include "formula/FormulaEngine.h"
#include "protocol/ProtocolJsonCodec.h"
#include "protocol/ProtocolIssueQuery.h"
#include "protocol/ProtocolImportDraft.h"
#include "protocol/XmlProtocolCodec.h"
#include "protocol/LegacyConversion.h"
#include "protocol/LegacyFrameDecoder.h"
#include "protocol/DatagramRouting.h"
#include "datasource/UdpTelemetrySource.h"
#include "history/HistoryStore.h"
#include "history/HistoryCurrentProtocol.h"
#include "history/simple/ObservationRecorder.h"
#include <QDateTime>
#include <QDebug>
#include <QCryptographicHash>
#include <QCoreApplication>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QRegularExpression>
#include <QSaveFile>
#include <QScopeGuard>
#include <QNetworkInterface>
#include <QProcess>
#include <QTimer>
#include <QTemporaryDir>
#include <QSqlDatabase>
#include <QSqlQuery>
#include <QSqlError>
#include <QUuid>
#include <QSet>
#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <deque>
#include <vector>

namespace vtsuite {
namespace {
constexpr int PageLimit = 1000;
QJsonObject ok() { return {{"status", "OK"}}; }
qint64 nowNs() { return QDateTime::currentMSecsSinceEpoch() * 1000000LL; }
QString qualityName(DataQuality q) { switch(q) { case DataQuality::Valid:return "VALID";case DataQuality::Stale:return "STALE";case DataQuality::ParseError:return "PARSE_ERROR";default:return "INVALID"; } }
QString mappedProtocolId(const QJsonObject& metadata,const QString& sourceId,const QString& runtimeId,const QString& field) {
  for(const auto& value:metadata.value("protocolSources").toArray()){
    const auto source=value.toObject();if(source.value("sourceId").toString()!=sourceId)continue;
    for(const auto& mapping:source.value(field).toArray()){
      const auto item=mapping.toObject();if(item.value("runtimeId").toString()==runtimeId)return item.value("originalId").toString(runtimeId);
    }
  }
  return runtimeId;
}
QString runtimeProtocolId(const QJsonObject& metadata,const QString& sourceId,const QString& originalId,const QString& field) {
  for(const auto& value:metadata.value("protocolSources").toArray()){
    const auto source=value.toObject();if(source.value("sourceId").toString()!=sourceId)continue;
    for(const auto& mapping:source.value(field).toArray()){
      const auto item=mapping.toObject();if(item.value("originalId").toString()==originalId)return item.value("runtimeId").toString(originalId);
    }
  }
  return originalId;
}
QJsonObject identity(const TelemetryDefinition& d, const QString& sid = {}, const QString& pid = {},const QJsonObject& metadata={}) {
  QString source = sid, packet = pid;
  for(const auto& binding:d.packetBindings){const bool owns=sid.isEmpty()||binding.sourceId==sid||(binding.sourceId.isEmpty()&&binding.resolvedPacket&&binding.resolvedPacket->sourceIds.contains(sid));if(!owns||(!pid.isEmpty()&&binding.packetId!=pid))continue;if(source.isEmpty())source=binding.sourceId;if(source.isEmpty()&&binding.resolvedPacket)source=binding.resolvedPacket->sourceIds.value(0);if(packet.isEmpty())packet=binding.packetId;break;}
  if(source.isEmpty()&&!d.sourceIds.isEmpty()) source=d.sourceIds.first();
  return {{"sourceId",source},{"packetId",mappedProtocolId(metadata,source,packet,"packetIds")},{"telemetryId",mappedProtocolId(metadata,source,d.id,"telemetryIds")}};
}
QJsonValue publicCondition(const QJsonValue& value,const QString& sourceId,const QJsonObject& metadata){
  if(value.isArray()){QJsonArray output;for(const auto& child:value.toArray())output.append(publicCondition(child,sourceId,metadata));return output;}
  if(!value.isObject())return value;
  QJsonObject output=value.toObject();
  for(auto it=output.begin();it!=output.end();++it){if(it.key()=="telemetryId"&&it.value().isString())it.value()=mappedProtocolId(metadata,sourceId,it.value().toString(),"telemetryIds");else it.value()=publicCondition(it.value(),sourceId,metadata);}
  return output;
}
QJsonObject publicDefinition(const TelemetryDefinition& definition,const QJsonObject& metadata,const QJsonObject& selectedIdentity={}){
  auto item=ProtocolJsonCodec::definitionToJsonObject(definition);
  const auto publicIdentity=selectedIdentity.isEmpty()?identity(definition,{}, {},metadata):selectedIdentity;
  const auto sourceId=publicIdentity.value("sourceId").toString();
  item["identity"]=publicIdentity;item["id"]=publicIdentity.value("telemetryId");
  QJsonArray bindings;
  for(const auto& value:item.value("packetBindings").toArray()){
    auto binding=value.toObject();QString source=binding.value("sourceId").toString();
    if(source.isEmpty())for(const auto& nativeBinding:definition.packetBindings)if(nativeBinding.packetId==binding.value("packetId").toString()){source=nativeBinding.sourceId;if(source.isEmpty()&&nativeBinding.resolvedPacket)source=nativeBinding.resolvedPacket->sourceIds.value(0);break;}
    binding["packetId"]=mappedProtocolId(metadata,source,binding.value("packetId").toString(),"packetIds");
    if(!source.isEmpty())binding["sourceId"]=source;
    bindings.append(binding);
  }
  if(item.contains("packetBindings"))item["packetBindings"]=bindings;
  if(item.contains("signTelemetryId"))item["signTelemetryId"]=mappedProtocolId(metadata,sourceId,item.value("signTelemetryId").toString(),"telemetryIds");
  if(item.contains("sourceFieldId"))item["sourceFieldId"]=mappedProtocolId(metadata,sourceId,item.value("sourceFieldId").toString(),"telemetryIds");
  if(item.contains("decodeCondition"))item["decodeCondition"]=publicCondition(item.value("decodeCondition"),sourceId,metadata);
  auto conversion=item.value("conversion").toObject();auto formula=conversion.value("formula").toObject();
  if(!formula.isEmpty()){
    auto dependencies=formula.value("dependencies").toArray();for(int index=0;index<dependencies.size();++index)dependencies[index]=mappedProtocolId(metadata,sourceId,dependencies[index].toString(),"telemetryIds");formula["dependencies"]=dependencies;
    QHash<QString,QString> replacements;
    for(const auto& source:metadata.value("protocolSources").toArray())if(source.toObject().value("sourceId")==sourceId)for(const auto& mapping:source.toObject().value("telemetryIds").toArray()){const auto entry=mapping.toObject();replacements.insert(entry.value("runtimeId").toString(),entry.value("originalId").toString());}
    const auto expression=formula.value("expression").toString();const QRegularExpression token("(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])");QString restored;qsizetype prior=0;auto matches=token.globalMatch(expression);
    while(matches.hasNext()){const auto match=matches.next();restored+=expression.mid(prior,match.capturedStart()-prior);restored+=replacements.value(match.captured(),match.captured());prior=match.capturedEnd();}restored+=expression.mid(prior);formula["expression"]=restored;conversion["formula"]=formula;item["conversion"]=conversion;
  }
  return item;
}
bool matches(const TelemetryDefinition& d, const QJsonObject& ref,const QJsonObject& metadata={}) {
  const auto sid=ref.value("sourceId").toString(), pid=runtimeProtocolId(metadata,sid,ref.value("packetId").toString(),"packetIds");
  const auto telemetryId=runtimeProtocolId(metadata,sid,ref.value("telemetryId").toString(),"telemetryIds");
  if(telemetryId!=d.id && telemetryId!=d.originalId && !d.aliases.contains(telemetryId) && !d.aliases.contains(ref.value("telemetryId").toString())) return false;
  if(sid.isEmpty()&&pid.isEmpty()) return true;
  for(const auto& b:d.packetBindings) if((sid.isEmpty()||sid==b.sourceId||(b.sourceId.isEmpty()&&b.resolvedPacket&&b.resolvedPacket->sourceIds.contains(sid)))&&(pid.isEmpty()||pid==b.packetId)) return true;
  return pid.isEmpty()&&(sid.isEmpty()||d.sourceIds.contains(sid));
}
QJsonValue number(double n) { return std::isfinite(n)?QJsonValue(n):QJsonValue(QJsonValue::Null); }
// Both live-value and sample APIs use the same lossless number encoding.
template<class Value>
std::pair<QJsonValue, QJsonValue> sampleNumbers(const TelemetryDefinition& d, const Value& v, bool has) {
  QJsonValue raw=QJsonValue(QJsonValue::Null), eng=raw;
  if(has) {
    if(!v.rawIntegerArray.isEmpty()) raw=QJsonArray::fromStringList(v.rawIntegerArray);
    else if(!v.rawArray.isEmpty()) { QJsonArray a;for(double n:v.rawArray)a.append(number(n));raw=a; }
    else if(!v.rawInteger.isEmpty()) raw=v.rawInteger;
    else raw=number(v.rawValue);
    if(!v.engineeringArray.isEmpty()){QJsonArray a;for(double n:v.engineeringArray)a.append(number(n));eng=a;}else eng=number(v.engineeringValue);
    if(!v.rawInteger.isEmpty()&&!d.formula.has_value()&&d.scale.value_or(1.0)==1.0&&d.bias==0.0&&(!d.engineeringType.has_value()||(*d.engineeringType!=TelemetryDataType::Float32&&*d.engineeringType!=TelemetryDataType::Float64)))eng=v.rawInteger;
  }
  return {raw, eng};
}
QJsonObject valueJson(const TelemetryStore& store,int i,const QString& version,const QJsonObject& ref={},const QJsonObject& metadata={}) {
  const auto& d=store.definition(i); const auto& v=store.runtimeValue(i); const bool has=v.hasValidSample||v.updateSequence>0;const bool engineeringConfigured=d.scale.has_value()||d.formula.has_value();
  const auto ident=identity(d,ref.value("sourceId").toString(),ref.value("packetId").toString(),metadata);
  auto [raw, eng] = sampleNumbers(d, v, has);
  QString display;
  if (has) {
    bool integerOk=false; const qint64 enumKey=v.rawInteger.isEmpty()?qint64(v.rawValue):v.rawInteger.toLongLong(&integerOk);
    if(v.rawInteger.isEmpty()) integerOk=std::isfinite(v.rawValue);
    display=integerOk&&d.enumMapping.contains(enumKey)?d.enumMapping.value(enumKey):eng.isString()?eng.toString():QString::number(v.engineeringValue,'g',16);if(!engineeringConfigured){eng=QJsonValue(QJsonValue::Null);if(!(integerOk&&d.enumMapping.contains(enumKey)))display.clear();}
  }
  return {{"identity",ident},{"telemetryId",ident.value("telemetryId")},{"name",d.name},{"variableName",d.sourceSymbol},{"rawValue",raw},{"engineeringValue",eng},{"displayValue",display},{"rawHex",formatTelemetryLogicalRaw(d,v)},{"sourceRawHex",QString::fromLatin1(v.sourceRawBytes.toHex().toUpper())},{"unit",d.unit},{"sampleTimeNs",has?QJsonValue(QString::number(v.sourceTimestampNs)):QJsonValue(QJsonValue::Null)},{"receiveTimeNs",has?QJsonValue(QString::number(v.receiveTimestampNs)):QJsonValue(QJsonValue::Null)},{"quality",has?qualityName(v.quality):"NO_DATA"},{"hasData",has},{"hasValidSample",v.hasValidSample},{"updateSequence",QString::number(v.updateSequence)},{"source",v.observation.sourceId},{"streamEpoch",v.observation.streamEpoch},{"protocolVersion",version}};
}
struct Document {QString resourceId,path,version;QJsonObject protocol,metadata;QVector<TelemetryDefinition> definitions;bool formalJson=false;};
struct PreparedImport {QJsonObject reviewedDraft;Document formal;QJsonArray extraIssues;bool valid=false;};
struct ImportSnapshot {QString draftId;QJsonObject document;std::shared_ptr<const PreparedImport> prepared;};
bool samePhysicalDocument(const Document& a,const Document& b) {
  return a.version==b.version&&QDir::cleanPath(QFileInfo(a.path).absoluteFilePath()).compare(QDir::cleanPath(QFileInfo(b.path).absoluteFilePath()),Qt::CaseInsensitive)==0;
}
struct PreparedRecording {
  std::unique_ptr<HistoryStore> raw;
  std::unique_ptr<VtmHistory::ObservationRecorder> typed;
  QString path;
};
// Drain in write order, then release both writers and their shared file guard
// before inspecting the files. Never use decoded sample count as a proxy for
// an empty capture: malformed datagrams still need to be preserved.
void closeRecording(std::unique_ptr<HistoryStore>& raw,
                    std::unique_ptr<VtmHistory::ObservationRecorder>& typed,
                    QString& path, bool automatic) {
  if (raw) raw->stop();
  if (typed) typed->stop();
  bool empty = false;
  if (automatic && raw && typed) {
    const auto capture = raw->status();
    const auto observations = typed->status();
    empty = capture.value("state") == "STOPPED" && capture.value("accepted") == "0"
        && capture.value("rejected") == "0" && capture.value("committed") == "0"
        && observations.value("state") == "STOPPED" && observations.value("stored_rows") == "0";
  }
  typed.reset();
  raw.reset();
  if (empty) {
    try {
      if (removeEmptyAutomaticRecording(path)) path.clear();
    } catch (const std::exception& error) {
      qWarning() << "Empty recording cleanup deferred:" << error.what();
    }
  }
}
// Keep frame-local values, not display JSON, on the receiver thread. The
// underlying Qt strings and arrays are shared until the store changes them.
struct RealtimeValue {
  int index;
  DataQuality quality;
  bool hasData;
  quint64 updateSequence;
  qint64 sourceTimestampNs, receiveTimestampNs;
  double rawValue, engineeringValue;
  QString rawInteger, streamEpoch;
  QStringList rawIntegerArray;
  QVector<double> rawArray, engineeringArray;

  RealtimeValue(int i, const TelemetryRuntimeValue& v)
    : index(i), quality(v.quality), hasData(v.hasValidSample || v.updateSequence > 0),
      updateSequence(v.updateSequence), sourceTimestampNs(v.sourceTimestampNs), receiveTimestampNs(v.receiveTimestampNs),
      rawValue(v.rawValue), engineeringValue(v.engineeringValue), rawInteger(v.rawInteger), streamEpoch(v.observation.streamEpoch),
      rawIntegerArray(v.rawIntegerArray), rawArray(v.rawArray), engineeringArray(v.engineeringArray) {}

  qsizetype bytes() const {
    qsizetype n = sizeof(*this) + (rawInteger.size() + streamEpoch.size()) * sizeof(QChar)
      + (rawArray.size() + engineeringArray.size()) * sizeof(double);
    for (const auto& item : rawIntegerArray) n += sizeof(item) + item.size() * sizeof(QChar);
    return n;
  }

  QJsonObject json(const TelemetryDefinition& definition, const QJsonObject& id) const {
    auto [raw, eng] = sampleNumbers(definition, *this, hasData);
    if (!definition.scale && !definition.formula) eng = QJsonValue::Null;
    return {{"identity",id},{"rawValue",raw},{"engineeringValue",eng},
            {"quality",hasData ? qualityName(quality) : "NO_DATA"},
            {"receiveTimeNs",hasData ? QJsonValue(QString::number(receiveTimestampNs)) : QJsonValue(QJsonValue::Null)},
            {"sampleTimeNs",hasData ? QJsonValue(QString::number(sourceTimestampNs)) : QJsonValue(QJsonValue::Null)},
            {"updateSequence",QString::number(updateSequence)},{"hasData",hasData},{"streamEpoch",streamEpoch}};
  }
};

struct RealtimeSampleBatch {
  quint64 sequence;
  qint64 timestampNs;
  QString channel;
  int ordinal;
  QVector<RealtimeValue> values;
  qsizetype bytes;
};
struct ImportProtocolSet {
  QString resourceId;
  QString version;
  QString currentSourceId;
  QJsonObject rootProtocol;
  QJsonArray sources;
  std::map<QString,QJsonObject> originalProtocols;
  std::map<QString,QJsonObject> workingProtocols;
  std::map<QString,bool> reviewed;
  std::map<QString,QJsonArray> sourceIssues;
};
struct Model {
  ProtocolVersionSnapshot savedProtocol;
  QString id;
  std::map<QString,Document> documents;QString active;TelemetryStore store;FormulaEngine formulas;
  std::unique_ptr<UdpTelemetrySource> source;QString lastError;QByteArray lastRaw;QString lastChannel,lastSender; qint64 lastReceive=0;
  std::map<QString,std::unique_ptr<UdpTelemetrySource>> receivers;
  TelemetryHealth linkHealth;
  QJsonArray healthCriteria;
  QMap<int, QString> healthReferences;
  quint64 receiverEpoch = 0; // Independent of protocol/decode generation.
  std::deque<RealtimeSampleBatch> realtimeSamples;qsizetype realtimeSampleBytes=0;QString sampleEpoch=QUuid::createUuid().toString(QUuid::WithoutBraces);quint64 sampleSequence=0;
  QHash<QString,QJsonObject> captureRequests;
  QJsonObject activeImportDraft;QString importDraftId,importResourceId,importVersion;
  std::shared_ptr<const PreparedImport> preparedImport;
  std::optional<ImportProtocolSet> importProtocolSet;
  std::unique_ptr<HistoryStore> recording;std::unique_ptr<VtmHistory::ObservationRecorder> observations;QString recordingPath;bool automaticRecording=false;quint64 liveSequence=0,generation=1;TelemetryRecordToken rawToken;
  std::shared_ptr<HistoryCurrentProtocol> historyProtocol;
  QJsonObject receiver;
  std::unique_ptr<MonitoringService> monitoring;
  std::vector<std::weak_ptr<TestingWindow>> testingWindows;
  void stopRecording() {
    closeRecording(recording, observations, recordingPath, automaticRecording);
    rawToken = {};
    automaticRecording = false;
  }
  ~Model() {
    for (auto& [id, receiver] : receivers) receiver->stop();
    if (source) source->stop();
    stopRecording();
  }
};
QJsonArray updatedImportSetSources(ImportProtocolSet& set) {
  QJsonArray output;
  for(const auto& summaryValue:set.sources) {
    auto summary=summaryValue.toObject();
    const auto id=summary.value("sourceId").toString();
    const auto issues=set.sourceIssues.find(id);
    if(issues!=set.sourceIssues.end()) {
      int errors=0,warnings=0;
      for(const auto& issueValue:issues->second) {
        const auto issue=issueValue.toObject();
        if(protocolIssueSeverity(issue)=="error")++errors;
        else if(protocolIssueSeverity(issue)=="warning")++warnings;
      }
      summary["errorTotal"]=errors;summary["warningTotal"]=warnings;
    }
    summary["reviewed"]=set.reviewed[id];
    output.append(summary);
  }
  set.sources=output;
  return output;
}
bool receiving(const Model& model){for(const auto& [id,receiver]:model.receivers)if(receiver->isRunning())return true;return false;}
QJsonObject compactProtocol(QJsonObject protocol) {
  protocol.remove("telemetry");
  protocol.remove("protocolSources");
  QJsonArray sources;
  for(const auto& value:protocol.value("sources").toArray()){auto s=value.toObject();auto p=s.value("protocol").toObject();s["telemetryCount"]=p.value("telemetry").toArray().size();s["protocol"]=compactProtocol(p);sources.append(s);}
  if(protocol.contains("sources"))protocol["sources"]=sources;
  return protocol;
}
QJsonObject compactMetadata(QJsonObject metadata){metadata.remove("protocolSources");return compactProtocol(metadata);}
void validatePrecisePositionEdits(const QJsonArray& original, const QJsonArray& edited)
{
  QHash<QString, QJsonObject> precise;
  for(const auto& value:original) {
    const auto field=value.toObject();
    if(!field.value("positions").toArray().isEmpty())
      precise.insert(field.value("id").toString(),field);
  }
  if(precise.isEmpty())return;
  for(const auto& value:edited) {
    const auto field=value.toObject();
    const auto id=field.value("id").toString();
    const auto before=precise.constFind(id);
    if(before==precise.cend())continue;
    const auto oldPositions=before->value("positions").toArray();
    const auto positions=field.value("positions").toArray();
    // Without positions the formal layout is implicit. The editor decides
    // when an existing exact selection may be converted to that form.
    if(positions.isEmpty())continue;
    const auto start=field.value("streamPosition").toInteger();
    const auto startBit=field.value("streamBit").toInt(7);
    const auto width=field.value("bitWidth").toInteger();
    const auto size=field.value("declaredLength").toInteger();
    if(positions==oldPositions&&start==before->value("streamPosition").toInteger()
       &&startBit==before->value("streamBit").toInt(7)&&width==before->value("bitWidth").toInteger()
       &&size==before->value("declaredLength").toInteger())continue;
    const auto message=QStringLiteral("遥测 %1 的精确 positions 与起始位置、位宽或物理占用不一致。请整体移动或保留精确取位。").arg(id);
    qint64 first=std::numeric_limits<qint64>::max(),last=-1,selected=0;
    int leadingBit=-1;
    for(const auto& item:positions) {
      const auto position=item.toObject();
      const auto byte=position.value("byteOffset").toInteger(-1);
      const int bit=position.value("bit").toInt(-2);
      require(byte>=0&&bit>=-1&&bit<=7,"EXPLICIT_POSITIONS_MISMATCH",message);
      if(byte<first) {first=byte;leadingBit=-1;}
      if(byte==first)leadingBit=qMax(leadingBit,bit<0?7:bit);
      last=qMax(last,byte);
      selected+=bit<0?8:1;
    }
    require(start==first&&startBit==leadingBit&&size>0&&last-first==size-1
            &&(width==0||width==selected),"EXPLICIT_POSITIONS_MISMATCH",message);
  }
}
QJsonObject patchedProtocol(QJsonObject protocol,const QJsonObject& p) {
  const QString sourceId=p.value("protocolSourceId").toString();
  if(protocol.value("documentType")=="vtm.protocol-set") {
    require(!sourceId.isEmpty(),"SOURCE_REQUIRED","请指定协议集来源 protocolSourceId。");
    auto sources=protocol.value("sources").toArray();bool found=false;
    for(int i=0;i<sources.size();++i){auto source=sources[i].toObject();if(source.value("sourceId")!=sourceId)continue;auto child=p;child.remove("protocolSourceId");source["protocol"]=patchedProtocol(source.value("protocol").toObject(),child);sources[i]=source;found=true;break;}
    require(found,"SOURCE_NOT_FOUND","协议集中未找到指定来源。");protocol["sources"]=sources;return protocol;
  }
  const auto original=protocol.value("telemetry").toArray();
  auto fields=original;
  for(const auto& cv:p.value("changes").toArray()) {const auto change=cv.toObject();const int i=change.value("index").toInt(-1);require(i>=0&&i<=fields.size(),"INVALID_ARGUMENT","字段修改索引越界。");
    if(change.value("definition").isNull()){require(i<fields.size(),"INVALID_ARGUMENT","删除索引越界。");fields.removeAt(i);}
    else {require(change.value("definition").isObject(),"INVALID_ARGUMENT","字段定义必须是对象。");if(change.value("insert").toBool())fields.insert(i,change.value("definition"));else if(i==fields.size())fields.append(change.value("definition"));else fields[i]=change.value("definition");}
  }
  validatePrecisePositionEdits(original,fields);
  protocol["telemetry"]=fields;const auto metadata=p.value("metadata").toObject();for(auto it=metadata.begin();it!=metadata.end();++it)if(it.key()!="telemetry")protocol[it.key()]=it.value();return protocol;
}
QJsonArray protocolIssues(const QJsonObject& protocol) {
  QJsonArray issues;
  if(protocol.value("documentType")=="vtm.protocol-set") {
    for(const auto& sv:protocol.value("sources").toArray()){const auto source=sv.toObject();for(const auto& iv:protocolIssues(source.value("protocol").toObject())){auto issue=iv.toObject();issue["sourceId"]=source.value("sourceId");issues.append(issue);}}return issues;
  }
  ProtocolImportDraft draft;QString error;
  const QJsonObject document{{"schema_version","1.0"},{"draft_id","editor-validation"},{"source_document","editor"},{"protocol",protocol},{"issues",QJsonArray{}},{"statistics",QJsonObject{}}};
  if(!draft.loadFromJson(document,&error)||!draft.replaceProtocol(protocol,&error))return {QJsonObject{{"severity","error"},{"code","PROTOCOL_INVALID"},{"message",error}}};
  for(const auto& value:draft.issues()){auto issue=value.toObject();if(issue.contains("telemetry_id"))issue["telemetryId"]=issue.value("telemetry_id");issues.append(issue);}return issues;
}
void rejectDeletedConditionReferences(const QJsonValue& condition) {
  if(condition.isArray()){for(const auto& child:condition.toArray())rejectDeletedConditionReferences(child);return;}if(!condition.isObject())return;const auto object=condition.toObject();require(!object.value("telemetryId").toString().startsWith("__deleted__"),"CONDITION_REFERENCE_DELETED","解码条件引用了已删除的遥测，请修复后再保存。");for(auto it=object.begin();it!=object.end();++it)if(it.value().isObject()||it.value().isArray())rejectDeletedConditionReferences(it.value());
}
void parseProtocol(const QJsonObject& protocol, QVector<TelemetryDefinition>* definitions,QJsonObject* metadata,bool allowEmpty=false) {
  if(allowEmpty&&protocol.value("documentType")=="vtm.protocol-set"&&protocol.value("sources").isArray()&&protocol.value("sources").toArray().isEmpty()){
    require(!protocol.value("protocolSetId").toString().trimmed().isEmpty()&&!protocol.value("protocolSetName").toString().trimmed().isEmpty()&&protocol.value("schemaVersion")=="1.0","PROTOCOL_INVALID","空协议集的 ID、名称和 schemaVersion 无效。");*metadata=protocol;definitions->clear();return;
  }
  QString error;require(ProtocolJsonCodec::loadFromObject(protocol,definitions,&error,metadata),"PROTOCOL_INVALID",error);
  TelemetryStore store;require(store.initialize(*definitions,&error),"PROTOCOL_INVALID",error);
  for(const auto& definition:*definitions){rejectDeletedConditionReferences(definition.decodeCondition);for(const auto& binding:definition.packetBindings)if(binding.resolvedPacket)rejectDeletedConditionReferences(binding.resolvedPacket->condition);}
  FormulaEngine formulas;QStringList errors;require(formulas.configure(*definitions,&errors),"FORMULA_INVALID",errors.join('\n'));
  QStringList structural;for(const auto& value:protocolIssues(protocol)){const auto issue=value.toObject();if(issue.value("severity")=="error")structural.append(issue.value("telemetry_id").toString()+": "+issue.value("message").toString());}require(structural.isEmpty(),"PROTOCOL_INVALID",structural.mid(0,20).join('\n')+(structural.size()>20?QString("\n另有 %1 个错误，请分页读取校验诊断。").arg(structural.size()-20):QString()));
}
// The export dialog shifts each saved source independently. Only the legacy
// exportEdsByteOffset API is absolute. Routing, headers and bit numbers stay put.
static void applyExportOffset(QJsonObject& protocol, int requested, bool relative) {
  if (protocol.value("documentType") == "vtm.protocol-set") {
    auto sources = protocol.value("sources").toArray();
    for (auto it = sources.begin(); it != sources.end(); ++it) {
      auto source = it->toObject();
      auto child = source.value("protocol").toObject();
      applyExportOffset(child, requested, relative);
      source["protocol"] = child;
      *it = source;
    }
    protocol["sources"] = sources;
    return;
  }
  const int baseline = protocol.value("edsByteOffset").toInt();
  const int delta = relative ? requested : requested - baseline;
  require(baseline + delta >= -65535 && baseline + delta <= 65535, "INVALID_EXPORT_OFFSET",
          QStringLiteral("偏移后的协议位置超出范围。"));
  if (!delta) return;
  auto fields = protocol.value("telemetry").toArray();
  for (auto it = fields.begin(); it != fields.end(); ++it) {
    auto field = it->toObject();
    if (field.value("isDerived").toBool()) continue;
    const auto shift = [&](const QJsonValue& address, qint64 span = 1) {
      const qint64 byte = address.toInteger(-1);
      if (byte < 0 || byte > 65535 || byte + delta < 0 || byte + delta > 65535 - span)
        throw RuntimeError("INVALID_EXPORT_OFFSET", QStringLiteral("遥测 %1 偏移 %2 字节后超出报文范围。")
          .arg(field.value("id").toString()).arg(delta));
      return byte + delta;
    };
    const auto start = field.value("streamPosition");
    if (!start.isNull() && !start.isUndefined() && start.toInteger(-2) != -1)
      field["streamPosition"] = shift(start, qMax<qint64>(1, field.value("declaredLength").toInteger(1)));
    auto positions = field.value("positions").toArray();
    if (!positions.isEmpty()) {
      for (auto pos = positions.begin(); pos != positions.end(); ++pos) {
        auto position = pos->toObject();
        position["byteOffset"] = shift(position.value("byteOffset"));
        *pos = position;
      }
      field["positions"] = positions;
    }
    *it = field;
  }
  protocol["telemetry"] = fields;
  protocol["edsByteOffset"] = baseline + delta;
}

void validateProtocolSetForSourceMutation(const QJsonObject& protocol) {
  const QString setName=protocol.value("protocolSetName").toString().trimmed();
  const QString setId=protocol.value("protocolSetId").toString().trimmed();
  require(protocol.value("documentType")=="vtm.protocol-set","PROTOCOL_SET_REQUIRED","目标文件不是遥测协议集。");
  require(protocol.value("schemaVersion")=="1.0","PROTOCOL_SET_SCHEMA_INVALID",QString("协议集“%1” schemaVersion 必须为 1.0。").arg(setName.isEmpty()?QStringLiteral("（未命名）"):setName));
  require(!setId.isEmpty(),"PROTOCOL_SET_ID_MISSING",QString("协议集“%1”缺少 protocolSetId。").arg(setName.isEmpty()?QStringLiteral("（未命名）"):setName));
  require(!setName.isEmpty(),"PROTOCOL_SET_NAME_MISSING",QString("目标协议集 %1 缺少 protocolSetName。").arg(setId));
  require(protocol.value("sources").isArray(),"PROTOCOL_SET_SOURCES_MISSING",QString("协议集“%1”缺少 sources 数组。").arg(setName));
  QSet<QString> ids;
  const auto sources=protocol.value("sources").toArray();
  for(int index=0;index<sources.size();++index){
    const auto source=sources[index].toObject();
    const auto label=source.value("groupName").toString().trimmed();
    const auto prefix=QString("协议集“%1”第 %2 个来源%3").arg(setName).arg(index+1).arg(label.isEmpty()?QString():QString("“%1”").arg(label));
    require(sources[index].isObject(),"PROTOCOL_SET_SOURCE_INVALID",QString("%1必须是对象。").arg(prefix));
    const auto id=source.value("sourceId").toString().trimmed();
    require(!id.isEmpty(),"PROTOCOL_SET_SOURCE_ID_MISSING",QString("%1缺少 sourceId。").arg(prefix));
    require(!ids.contains(id),"PROTOCOL_SET_SOURCE_ID_DUPLICATE",QString("%1的 sourceId“%2”重复。").arg(prefix,id));
    ids.insert(id);
    require(!label.isEmpty(),"PROTOCOL_SET_SOURCE_NAME_MISSING",QString("%1缺少 groupName。").arg(prefix));
    require(!source.value("originalFilename").toString().trimmed().isEmpty(),"PROTOCOL_SET_SOURCE_FILENAME_MISSING",QString("%1缺少 originalFilename。").arg(prefix));
    require(source.value("protocol").isObject(),"PROTOCOL_SET_SOURCE_PROTOCOL_MISSING",QString("%1缺少 protocol 对象。").arg(prefix));
    require(source.value("protocol").toObject().value("documentType")!="vtm.protocol-set","PROTOCOL_SET_NESTED",QString("%1不能嵌套另一个遥测协议集。").arg(prefix));
  }
}
QJsonObject readOrdinaryProtocolSource(const ResourceScope& scope,const QString& resourceId,QString* originalFilename) {
  const auto sourcePath=scope.resolveKind(resourceId,"tm_protocol");
  const auto fileName=QFileInfo(sourcePath).fileName();
  QJsonParseError parseError;
  const auto document=QJsonDocument::fromJson(readBounded(sourcePath,64*1024*1024),&parseError);
  require(parseError.error==QJsonParseError::NoError&&document.isObject(),"SOURCE_PROTOCOL_INVALID",
    QString("来源文件“%1”不是合法 JSON 对象：%2").arg(fileName,parseError.errorString()));
  auto protocol=document.object();
  require(protocol.value("documentType")!="vtm.protocol-set","SOURCE_IS_PROTOCOL_SET",
    QString("文件“%1”是遥测协议集，不能作为普通协议来源加入另一个协议集。").arg(fileName));
  if(protocol.value("protocolName").toString().trimmed().isEmpty())
    protocol["protocolName"]=fileName;
  QVector<TelemetryDefinition> definitions;QJsonObject metadata;
  try{parseProtocol(protocol,&definitions,&metadata,false);}
  catch(const RuntimeError& error){throw RuntimeError("SOURCE_PROTOCOL_INVALID",QString("普通遥测来源“%1”无效：%2").arg(fileName,error.message));}
  if(originalFilename)*originalFilename=fileName;
  return ProtocolJsonCodec::storageObject(protocol);
}
Document readDocument(const ResourceScope& scope,const QString& rid) {
  Document d;d.resourceId=rid;d.path=scope.resolveKind(rid,"tm_protocol");d.version=fileVersion(d.path);
  const auto ext=QFileInfo(d.path).suffix().toLower();QString error;
  const auto bytes=readBounded(d.path,64*1024*1024);QJsonParseError parseError;
  const auto json=QJsonDocument::fromJson(bytes,&parseError);
  if(parseError.error==QJsonParseError::NoError&&json.isObject()) {
    d.protocol=json.object();parseProtocol(d.protocol,&d.definitions,&d.metadata,true);d.protocol=ProtocolJsonCodec::storageObject(d.protocol);d.formalJson=true;
  }else if(ext=="xml"||ext=="lzp") {
    require(XmlProtocolCodec::loadFromFile(d.path,&d.definitions,&error,&d.metadata),"PROTOCOL_IMPORT_FAILED",error);
    d.protocol=ProtocolJsonCodec::toJsonObject(d.definitions,d.metadata,&error);require(error.isEmpty(),"PROTOCOL_IMPORT_FAILED",error);
  }else{
    require(false,"PROTOCOL_INVALID",parseError.error==QJsonParseError::NoError?QStringLiteral("JSON 根节点必须是对象。"):parseError.errorString());
  }
  return d;
}
QJsonObject documentJson(const Document& d,const QJsonObject& p) {
  if(!p.value("protocolSourceId").toString().isEmpty()&&d.protocol.value("documentType")=="vtm.protocol-set") {
    for(const auto& source:d.protocol.value("sources").toArray())if(source.toObject().value("sourceId")==p.value("protocolSourceId")) {Document child=d;child.protocol=source.toObject().value("protocol").toObject();QString error;require(ProtocolJsonCodec::loadFromObject(child.protocol,&child.definitions,&error,&child.metadata),"PROTOCOL_INVALID",error);auto next=p;next.remove("protocolSourceId");auto result=documentJson(child,next);result["protocolSourceId"]=p.value("protocolSourceId");return result;}
    throw RuntimeError("SOURCE_NOT_FOUND","协议集中未找到指定来源。");
  }
  const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(200),PageLimit);
  QJsonObject result{{"status","OK"},{"resourceId",d.resourceId},{"version",d.version},{"file",fileMetadata(d.path)},
    {"protocol",compactProtocol(d.protocol)},{"metadata",compactMetadata(d.metadata)},
    {"definitions",QJsonArray{}},{"telemetry",QJsonArray{}},{"total",d.definitions.size()},{"offset",offset},{"limit",limit}};
  if(p.value("includeHistoryFingerprint").toBool()){
    QJsonArray fields;
    for(const auto& definition:d.definitions) fields.append(ProtocolJsonCodec::definitionToJsonObject(definition));
    const QJsonObject configuration{{"definitions",fields},{"metadata",d.metadata},{"datagram_framing_schema",2}};
    result["historyFingerprint"]=QString::fromLatin1(QCryptographicHash::hash(
      QJsonDocument(configuration).toJson(QJsonDocument::Compact),QCryptographicHash::Sha256).toHex());
  }
  RpcPageBudget budget(result);
  QJsonArray definitions;
  for(int index=offset;index<d.definitions.size()&&definitions.size()<limit;++index){
    auto item=publicDefinition(d.definitions[index],d.metadata);
    item["index"]=index;
    if(!budget.append(definitions,item,2))break;
  }
  result["definitions"]=definitions;
  result["telemetry"]=definitions;
  result["nextOffset"]=offset<d.definitions.size()-definitions.size()?QJsonValue(offset+definitions.size()):QJsonValue(QJsonValue::Null);
  return result;
}
QString targetVersion(const QString& target, bool overwrite, const QString& expected = {}) {
  if (!overwrite) return {};
  if (!expected.isEmpty()) return expected;
  return QFileInfo::exists(target) ? fileVersion(target) : QString{};
}
void writeJson(const QString& path,const QJsonObject& value,bool overwrite) {
  const auto expected = targetVersion(path, overwrite);
  commitProtocol(path, ProtocolJsonCodec::toReadableJson(value), expected, "FILE_EXISTS");
}
void waitForBridge(QProcess& process) {
  QElapsedTimer timer;timer.start();try{while(!process.waitForFinished(50)){QCoreApplication::processEvents(QEventLoop::ExcludeUserInputEvents,10);RequestGuard::checkpoint();require(timer.elapsed()<120000,"DOCUMENT_TIMEOUT","协议文档处理超过 120 秒。");}}catch(...){process.kill();process.waitForFinished();throw;}
}
QJsonObject bridgeImport(const QString& path,const QString& stateDirectory) {
  const auto app=QCoreApplication::applicationDirPath();const auto python=QDir(app).filePath("python/python.exe"),bridge=QDir(app).filePath("tools/word_bridge/main.py");
  require(QFileInfo::exists(python)&&QFileInfo::exists(bridge),"DOCUMENT_RUNTIME_MISSING","离线 Word/Excel 协议运行依赖不完整。");
  QDir().mkpath(QDir(stateDirectory).filePath("tm-imports"));QTemporaryDir temporary(QDir(stateDirectory).filePath("tm-imports/import-XXXXXX"));require(temporary.isValid(),"IMPORT_FAILED","无法创建型号协议导入草稿目录。");const auto output=temporary.filePath("draft.json");
  QProcess process;process.setProgram(python);process.setArguments({bridge,QFileInfo(path).suffix().compare("docx",Qt::CaseInsensitive)==0?"protocol-import":"protocol-xls-import","--input",path,"--output",output});process.start();require(process.waitForStarted(3000),"DOCUMENT_RUNTIME_FAILED",process.errorString());
  waitForBridge(process);
  require(process.exitStatus()==QProcess::NormalExit&&process.exitCode()==0,"PROTOCOL_IMPORT_FAILED",QString::fromUtf8(process.readAllStandardError()));QJsonParseError error;const auto doc=QJsonDocument::fromJson(readBounded(output,64*1024*1024),&error);require(error.error==QJsonParseError::NoError&&doc.isObject(),"PROTOCOL_IMPORT_FAILED",error.errorString());return doc.object();
}
// Packet workbooks are requested sequentially, once per packet. Keep the
// interpreter warm only for that burst. It only sees temporary bridge files.
class PacketWorkbookExporter final {
  QProcess process;
  QTimer idle;
  std::optional<Document> snapshot;
  bool busy = false;
  void stop() {
    idle.stop();
    snapshot.reset();
    if (process.state() != QProcess::NotRunning) {
      process.closeWriteChannel();
      if (!process.waitForFinished(300)) {process.kill(); process.waitForFinished(1000);}
    }
    process.readAllStandardOutput();
    process.readAllStandardError();
  }
public:
  PacketWorkbookExporter() {
    idle.setSingleShot(true);
    QObject::connect(&idle, &QTimer::timeout, &idle, [this]{stop();});
  }
  ~PacketWorkbookExporter() {stop();}
  Document saved(const ResourceScope& scope, const QString& rid) {
    // Resolve authorisation on each call, and never reuse a live decoder's
    // snapshot. Hashing is cheaper than parsing every field for every packet.
    const auto path = scope.resolveKind(rid,"tm_protocol");
    if (!snapshot || snapshot->resourceId != rid || snapshot->path != path ||
        snapshot->version != fileVersion(path)) snapshot = readDocument(scope,rid);
    if (!busy) idle.start(15000);
    return *snapshot;
  }
  void write(const QString& python, const QString& bridge, const QString& input, const QString& output) {
    require(!busy,"EXPORT_BUSY","请等待当前工作簿完成导出。");
    busy = true;
    idle.stop();
    try {
      if (process.state() == QProcess::NotRunning) {
        process.start(python,QStringList{bridge,"protocol-xlsx-worker"});
        require(process.waitForStarted(3000),"DOCUMENT_RUNTIME_FAILED",process.errorString());
      }
      auto command = QJsonDocument(QJsonObject{{"input",input},{"output",output}}).toJson(QJsonDocument::Compact);
      command += '\n';
      require(process.write(command)==command.size(),"EXPORT_FAILED",process.errorString());
      QElapsedTimer timer;timer.start();
      while (!process.canReadLine()) {
        process.waitForReadyRead(50);
        QCoreApplication::processEvents(QEventLoop::ExcludeUserInputEvents,10);
        RequestGuard::checkpoint();
        require(process.state()!=QProcess::NotRunning,"EXPORT_FAILED",QString::fromUtf8(process.readAllStandardError()));
        require(timer.elapsed()<120000,"DOCUMENT_TIMEOUT","协议文档处理超过 120 秒。");
      }
      const auto reply = QJsonDocument::fromJson(process.readLine()).object();
      require(reply.value("ok").toBool(),"EXPORT_FAILED",reply.value("message").toString("工作簿导出失败。"));
      busy = false;
      idle.start(15000);
    } catch (...) {
      stop();
      busy = false;
      throw;
    }
  }
};
void bridgeExport(const QJsonObject& protocol,const QVector<TelemetryDefinition>& definitions,const QString& target,const QString& stateDirectory,PacketWorkbookExporter* exporter,const QString& expectedVersion) {
  const auto app=QCoreApplication::applicationDirPath(),python=QDir(app).filePath("python/python.exe"),bridge=QDir(app).filePath("tools/word_bridge/main.py");require(QFileInfo::exists(python)&&QFileInfo::exists(bridge),"DOCUMENT_RUNTIME_MISSING","离线协议文档导出运行依赖不完整。");
  QDir().mkpath(QDir(stateDirectory).filePath("tm-exports"));QTemporaryDir temporary(QDir(stateDirectory).filePath("tm-exports/export-XXXXXX"));require(temporary.isValid(),"EXPORT_FAILED","无法创建协议导出工作目录。");const auto input=temporary.filePath("protocol.json");auto bridgeProtocol=protocol;
  // XLSX carries canonical definitions. Only the older adapters need the
  // extra flat aliases, which would otherwise shadow edited conversions.
  if(QFileInfo(target).suffix().compare("xlsx",Qt::CaseInsensitive)!=0) {
    QHash<QString,const TelemetryDefinition*> typed;
    for(const auto& definition:definitions)typed.insert(definition.id,&definition);
    QJsonArray bridgeFields;
    for(const auto& value:protocol.value("telemetry").toArray()){
      auto field=value.toObject();
      if(!field.contains("endianness"))field["endianness"]="BigEndian";
      const auto conversion=field.value("conversion").toObject();
      for(const auto& key:{"scale","bias","formula"})if(conversion.contains(key))field[key]=conversion.value(key);
      if(const auto* definition=typed.value(field.value("id").toString(),nullptr)){
        field["scale"]=definition->scale.has_value()?QJsonValue(*definition->scale):QJsonValue(QJsonValue::Null);
        field["bias"]=definition->bias;
      }
      bridgeFields.append(field);
    }
    bridgeProtocol["telemetry"]=bridgeFields;
  }
  const auto output=temporary.filePath(QFileInfo(target).fileName());
  const auto ext=QFileInfo(target).suffix().toLower();
  if(ext=="xlsx"){
    // The private bridge transport does not need human-readable indentation.
    QFile file(input);
    require(file.open(QIODevice::WriteOnly|QIODevice::NewOnly),"EXPORT_FAILED",file.errorString());
    const auto payload=QJsonDocument(bridgeProtocol).toJson(QJsonDocument::Compact);
    require(file.write(payload)==payload.size() && file.flush(),"EXPORT_FAILED",file.errorString());
    file.close();
    RequestGuard::checkpoint();
  } else writeJson(input,bridgeProtocol,false);
  if(exporter && ext=="xlsx")exporter->write(python,bridge,input,output);
  else {
    QProcess process;process.setProgram(python);
    process.setArguments({bridge,ext=="docx"?"protocol-export":"protocol-xls-export","--input",input,"--output",output});
    process.start();require(process.waitForStarted(3000),"DOCUMENT_RUNTIME_FAILED",process.errorString());
    waitForBridge(process);
    require(process.exitStatus()==QProcess::NormalExit&&process.exitCode()==0,"EXPORT_FAILED",QString::fromUtf8(process.readAllStandardError()));
  }
  commitProtocol(target, readBounded(output, 64 * 1024 * 1024), expectedVersion, "FILE_EXISTS");
}
QJsonObject importArguments(QJsonObject p) {
  ResourceScope scope(p);
  if(p.contains("payloadDraftId")){
    const auto id=p.value("payloadDraftId").toString();
    require(QRegularExpression("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$").match(id).hasMatch(),"INVALID_ARGUMENT","协议草稿载荷 ID 无效。");
    const auto root=QFileInfo(scope.rootPath).canonicalFilePath();
    require(!root.isEmpty(),"ROOT_REQUIRED","型号主目录不可访问。");
    const auto file=QDir(root).filePath(".vtsuite/tm-drafts/"+id+".payload.json");
    const QFileInfo info(file);
    require(info.isFile()&&!info.isSymLink()&&info.canonicalFilePath().compare(file,Qt::CaseInsensitive)==0,"OUTSIDE_REGISTERED_SCOPE","协议草稿载荷超出型号目录。");
    QJsonParseError error;
    const auto payload=QJsonDocument::fromJson(readBounded(file,64*1024*1024),&error);
    require(error.error==QJsonParseError::NoError&&payload.isObject(),"PROTOCOL_INVALID","协议草稿载荷无效。");
    for(const auto& key:{"changes","protocol","metadata","protocolSourceId","source","page"})
      if(payload.object().contains(key))p[key]=payload.object().value(key);
    p.remove("payloadDraftId");
  }
  return p;
}
std::shared_ptr<const PreparedImport> prepareImportReview(const ImportSnapshot& snapshot,const QJsonObject& p) {
  const auto currentProtocol=snapshot.document.value("protocol").toObject();
  if(snapshot.prepared&&snapshot.prepared->reviewedDraft==snapshot.document&&(!p.contains("protocol")||p.value("protocol").toObject()==currentProtocol)&&p.value("changes").toArray().isEmpty()&&p.value("metadata").toObject().isEmpty())return snapshot.prepared;
  auto prepared=std::make_shared<PreparedImport>();QString error;QJsonObject formal;
  if(currentProtocol.value("documentType")=="vtm.protocol-set") {
    auto protocol=p.value("protocol").isObject()?p.value("protocol").toObject():p.value("changes").isArray()?patchedProtocol(currentProtocol,p):currentProtocol;
    prepared->reviewedDraft=snapshot.document;prepared->reviewedDraft["protocol"]=protocol;prepared->valid=true;
    for(const auto& issue:snapshot.document.value("issues").toArray())if(issue.toObject().value("severity")=="error")prepared->valid=false;
    try{parseProtocol(protocol,&prepared->formal.definitions,&prepared->formal.metadata,true);}catch(const RuntimeError& failure){prepared->valid=false;prepared->extraIssues.append(QJsonObject{{"severity","error"},{"code",failure.code},{"message",failure.message}});}
    if(prepared->valid)formal=ProtocolJsonCodec::storageObject(protocol);
  } else {
    auto validationDocument=snapshot.document;
    if(validationDocument.contains("protocolSetSourceId")){
      QJsonArray currentIssues;
      for(const auto& value:validationDocument.value("issues").toArray())
        if(!value.toObject().value("protocolSetTransient").toBool())currentIssues.append(value);
      validationDocument["issues"]=currentIssues;
    }
    ProtocolImportDraft draft;require(draft.loadFromJson(validationDocument,&error),"PROTOCOL_IMPORT_FAILED",error);
    const auto candidate=p.value("protocol").isObject()?p.value("protocol").toObject():p.value("changes").isArray()?patchedProtocol(draft.protocol(),p):draft.protocol();
    require(draft.replaceProtocol(candidate,&error),"PROTOCOL_IMPORT_FAILED",error);prepared->reviewedDraft=draft.toJson();prepared->valid=!draft.hasErrors();
    if(prepared->valid){
      require(draft.confirm(&error),"PROTOCOL_IMPORT_REVIEW_REQUIRED",error);require(draft.toFormalProtocol(&formal,&error),"PROTOCOL_IMPORT_REVIEW_REQUIRED",error);
      if(formal.value("telemetry").toArray().size()!=candidate.value("telemetry").toArray().size()){
        prepared->valid=false;
        const auto candidateTelemetry=candidate.value("telemetry").toArray();
        for(int draftRow=0;draftRow<candidateTelemetry.size();++draftRow){
          const auto definition=candidateTelemetry.at(draftRow).toObject();
          if(definition.value("availability").toString()!="conversion_unsupported")continue;
          const auto conversion=definition.value("unsupportedConversion").toObject();
          const auto table=definition.value("sourceTableIndex");
          const auto row=definition.value("sourceRowIndex");
          QJsonObject issue{{"severity","error"},{"code","CONVERSION_FUNCTION_SKIPPED"},
            {"field","conversion"},{"telemetryId",definition.value("id")},
            {"telemetryName",definition.value("name")},{"name",definition.value("name")},
            {"functionCode",conversion.value("code")},{"functionName",conversion.value("name")},
            {"parameters",conversion.value("parameters")},
            {"originalValue",conversion.value("rawCoefficient")},
            {"draftId",snapshot.draftId},{"draftRowIndex",draftRow},
            {"stableDefinitionId",QStringLiteral("%1:%2:%3")
                .arg(definition.value("sourceDocument").toString())
                .arg(table.toInt(-1)).arg(row.toInt(-1))},
            {"message",QStringLiteral("遥测 %1 的换算函数 %2（%3）导致正式协议遗漏定义；请修正后保存。")
                .arg(definition.value("id").toString(),conversion.value("name").toString(),
                     conversion.value("code").toString())},
            {"suggestion",QStringLiteral("原换算函数和参数已保留。请设置受支持的换算或等价公式。")}};
          if(table.isDouble())issue["table_index"]=table;
          if(row.isDouble())issue["row_index"]=row;
          if(snapshot.document.contains("protocolSetSourceId"))
            issue["sourceId"]=snapshot.document.value("protocolSetSourceId");
          prepared->extraIssues.append(issue);
        }
        if(prepared->extraIssues.isEmpty())prepared->extraIssues.append(QJsonObject{
          {"severity","error"},{"code","IMPORT_DEFINITION_UNREPRESENTABLE"},
          {"draftId",snapshot.draftId},
          {"message",QStringLiteral("导入草稿包含 %1 条定义，正式协议仅能规范化 %2 条。请检查导入诊断，禁止跳过或删除定义。")
            .arg(candidate.value("telemetry").toArray().size())
            .arg(formal.value("telemetry").toArray().size())}});
        return prepared;
      }
      try {
        require(ProtocolJsonCodec::loadFromObject(formal,&prepared->formal.definitions,&error,&prepared->formal.metadata),"PROTOCOL_INVALID",error);
        TelemetryStore store;require(store.initialize(prepared->formal.definitions,&error),"PROTOCOL_INVALID",error);FormulaEngine formulas;QStringList errors;require(formulas.configure(prepared->formal.definitions,&errors),"FORMULA_INVALID",errors.join('\n'));
        for(const auto& definition:prepared->formal.definitions){rejectDeletedConditionReferences(definition.decodeCondition);for(const auto& binding:definition.packetBindings)if(binding.resolvedPacket)rejectDeletedConditionReferences(binding.resolvedPacket->condition);}
      }catch(const RuntimeError& failure){prepared->valid=false;prepared->extraIssues.append(QJsonObject{{"severity","error"},{"code",failure.code},{"message",failure.message}});}
    }
  }
  if(prepared->valid)prepared->formal.protocol=ProtocolJsonCodec::storageObject(formal);
  RequestGuard::checkpoint();return prepared;
}
struct ImportedDraft {
  QJsonObject document;
  QString resourceId, version;
  QJsonObject protocolSetRoot;
  QJsonArray protocolSetSources;
  QString protocolSetSourceId;
  std::map<QString,QJsonObject> protocolSetOriginals;
  std::map<QString,QJsonArray> protocolSetIssues;
};

QJsonObject jsonProtocolImportDraft(const QJsonObject& protocol,const QString& sourceDocument,
                                    const QString& sourceId) {
  QJsonObject document{{"schema_version","1.0"},
    {"draft_id",QUuid::createUuid().toString(QUuid::WithoutBraces)},
    {"source_document",sourceDocument},{"protocol",protocol},{"issues",QJsonArray{}},
    {"tables",QJsonArray{}},
    {"statistics",QJsonObject{{"telemetry_count",protocol.value("telemetry").toArray().size()}}}};
  ProtocolImportDraft draft;QString error;
  require(draft.loadFromJson(document,&error),"PROTOCOL_IMPORT_FAILED",error);
  require(draft.replaceProtocol(protocol,&error),"PROTOCOL_IMPORT_FAILED",error);
  document=draft.toJson();
  document["protocolSetSourceId"]=sourceId;
  return document;
}

QJsonArray protocolSetImportSources(const QJsonObject& root,const QString& sourceDocument,
                                    std::map<QString,QJsonObject>* drafts,std::map<QString,QJsonObject>* originals,
                                    std::map<QString,QJsonArray>* sourceIssues) {
  const auto sources=root.value("sources").toArray();
  require(root.value("documentType")=="vtm.protocol-set"&&root.value("schemaVersion")=="1.0"
      &&!root.value("protocolSetId").toString().trimmed().isEmpty()
      &&!root.value("protocolSetName").toString().trimmed().isEmpty()
      &&!sources.isEmpty(),"PROTOCOL_SET_INVALID","协议集头信息或来源列表无效，原始文件未修改。");
  QSet<QString> seen;
  QJsonArray summaries;
  for(const auto& value:sources) {
    const auto source=value.toObject();
    const auto id=source.value("sourceId").toString().trimmed();
    require(!id.isEmpty()&&!seen.contains(id)&&!source.value("protocol").toObject().isEmpty(),
      "PROTOCOL_SET_INVALID","协议集来源缺少唯一 sourceId 或协议定义，不能安全创建来源草稿。");
    seen.insert(id);
    const auto protocol=source.value("protocol").toObject();
    const auto draft=jsonProtocolImportDraft(protocol,sourceDocument,id);
    QJsonArray issues=draft.value("issues").toArray();
    try {
      QVector<TelemetryDefinition> definitions;QJsonObject metadata;QString error;
      parseProtocol(protocol,&definitions,&metadata,true);
    } catch(const RuntimeError& failure) {
      issues.append(QJsonObject{{"severity","error"},{"code",failure.code},{"sourceId",id},
        {"protocolSetTransient",true},{"message",failure.message}});
    }
    int errors=0,warnings=0;
    for(auto issue:issues) {
      auto entry=issue.toObject();entry["sourceId"]=id;
      if(protocolIssueSeverity(entry)=="error")++errors;else if(protocolIssueSeverity(entry)=="warning")++warnings;
    }
    auto sourceDraft=draft;sourceDraft["issues"]=issues;
    auto statistics=sourceDraft.value("statistics").toObject();
    statistics["error_count"]=errors;statistics["warning_count"]=warnings;
    sourceDraft["statistics"]=statistics;
    const auto filename=source.value("originalFilename").toString();
    const auto group=source.value("groupName").toString();
    summaries.append(QJsonObject{{"sourceId",id},{"groupName",group},
      {"originalFilename",filename},{"errorTotal",errors},{"warningTotal",warnings},
      {"reviewed",errors==0&&warnings==0}});
    if(drafts)drafts->emplace(id,sourceDraft);
    if(originals)originals->emplace(id,protocol);
    if(sourceIssues)sourceIssues->emplace(id,issues);
  }
  return summaries;
}

// Decode spreadsheet formulas before the first preview. The issue must refer
// to the original row so users can correct a bad coefficient in the workbook.
void prepareWorkbookConversions(QJsonObject& draft) {
  auto protocol=draft.value("protocol").toObject();
  auto items=protocol.value("telemetry").toArray();
  auto issues=draft.value("issues").toArray();
  for(qsizetype i=0;i<items.size();++i) {
    auto field=items[i].toObject();
    QString message;
    bool valid=true;
    const bool unresolved=field.value("availability")=="conversion_unresolved";
    const bool edited=field.take("_compileSourceFunction").toBool();
    if(edited)items[i]=field;
    if(edited || unresolved || (!field.contains("conversion") && !field.contains("signTelemetryId")
        && !field.contains("scale") && !field.contains("formula"))) {
      valid=LegacyConversion::apply(&field,&message);
      items[i]=field;
    }
    if(message.isEmpty())continue;
    issues.append(QJsonObject{
      {"severity",valid?"warning":"error"},
      {"code",valid?"CONVERSION_FUNCTION_UNRESOLVED":"WORKBOOK_CONVERSION_INVALID"},
      {"field","conversion"},{"telemetryId",field.value("id")},{"telemetryName",field.value("name")},
      {"functionCode",field.value("sourceFunction")},{"originalValue",field.value("sourceCoefficient")},
      {"table_index",field.value("sourceTableIndex")},{"row_index",field.value("sourceRowIndex")},
      {"draftRowIndex",int(i)},{"message",message}});
  }
  protocol["telemetry"]=items;
  draft["protocol"]=protocol;
  draft["issues"]=issues;
  auto statistics=draft.value("statistics").toObject();
  int errors=0,warnings=0;
  for(const auto& issue:issues) {
    if(issue.toObject().value("severity")=="error")++errors;
    if(issue.toObject().value("severity")=="warning")++warnings;
  }
  statistics["error_count"]=errors;
  statistics["warning_count"]=warnings;
  draft["statistics"]=statistics;
}

ImportedDraft readImportDraft(const QJsonObject& p,const QString& stateDirectory) {
  ResourceScope scope(p);
  const auto rid=p.value("resourceId").toString();
  const auto file=scope.resolveKind(rid,"tm_protocol");
  const auto ext=QFileInfo(file).suffix().toLower();
  if(ext=="xml"||ext=="lzp") {QJsonObject draft;QString error;require(XmlProtocolCodec::importDraft(file,&draft,&error),"PROTOCOL_IMPORT_FAILED",error);return {draft,rid,fileVersion(file)};}
  if(ext=="docx"||ext=="xls"||ext=="xlsx") {
    auto draft=bridgeImport(file,stateDirectory);QString error;
    if(ext=="xlsx")prepareWorkbookConversions(draft);
    const auto imported=draft.value("protocol").toObject();bool needsProjection=false;
    for(const auto& value:imported.value("telemetry").toArray()){
      const auto legacy=value.toObject().value("legacy").toObject();
      for(auto it=legacy.begin();it!=legacy.end();++it)if(it.key()!="compatibilityDataType")needsProjection=true;
    }
    if(needsProjection){QVector<TelemetryDefinition> definitions;QJsonObject metadata;require(ProtocolJsonCodec::loadFromObject(imported,&definitions,&error,&metadata),"PROTOCOL_IMPORT_FAILED",error);const auto projected=ProtocolJsonCodec::toJsonObject(definitions,metadata,&error);require(error.isEmpty(),"PROTOCOL_IMPORT_FAILED",error);draft["protocol"]=projected;}
    ProtocolImportDraft checked;require(checked.loadFromJson(draft,&error),"PROTOCOL_IMPORT_FAILED",error);return {checked.toJson(),rid,fileVersion(file)};
  }
  require(ext=="json","FORMAT_UNSUPPORTED","当前遥测协议支持 JSON、XML、XLSX、LZP、DOCX 和 XLS。");
  const auto bytes=readBounded(file,64*1024*1024);
  QJsonParseError parseError;const auto parsed=QJsonDocument::fromJson(bytes,&parseError);
  require(parseError.error==QJsonParseError::NoError&&parsed.isObject(),"PROTOCOL_INVALID",parseError.errorString());
  const auto root=parsed.object();
  if(root.value("documentType")=="vtm.protocol-set") {
    const auto version=fileVersion(file);
    std::map<QString,QJsonObject> sourceDrafts,originals;
    std::map<QString,QJsonArray> sourceIssues;
    auto summaries=protocolSetImportSources(root,file,&sourceDrafts,&originals,&sourceIssues);
    const auto requested=p.value("protocolSourceId").toString();
    QString selected=requested;
    if(selected.isEmpty()) {
      for(const auto& summaryValue:summaries) {
        const auto summary=summaryValue.toObject();
        if(summary.value("errorTotal").toInt()>0) {selected=summary.value("sourceId").toString();break;}
      }
      if(selected.isEmpty())for(const auto& summaryValue:summaries) {
        const auto summary=summaryValue.toObject();
        if(summary.value("warningTotal").toInt()>0) {selected=summary.value("sourceId").toString();break;}
      }
      if(selected.isEmpty())selected=summaries.first().toObject().value("sourceId").toString();
    }
    require(sourceDrafts.contains(selected),"SOURCE_NOT_FOUND","协议集不存在指定来源。");
    auto document=sourceDrafts.at(selected);document["protocolSetSources"]=summaries;
    return {document,rid,version,root,summaries,selected,originals,sourceIssues};
  }
  auto d=readDocument(scope,rid);
  QJsonObject draft{{"schema_version","1.0"},{"draft_id",QUuid::createUuid().toString(QUuid::WithoutBraces)},
    {"source_document",file},{"protocol",d.protocol},{"issues",QJsonArray{}},{"tables",QJsonArray{}},
    {"statistics",QJsonObject{{"telemetry_count",d.definitions.size()}}}};
  return {draft,rid,d.version};
}
}
class TmWorker final : public QObject {
public:
  explicit TmWorker(QString state, MonitoringEventSink sink):stateDirectory(std::move(state)),eventSink(std::move(sink)){}
  MonitoringEventSink eventSink;
  QJsonObject call(const QString&,const QJsonObject&,const std::shared_ptr<TestingWindow>& window = {});
  QJsonObject acceptImport(ImportedDraft imported,const QJsonObject& p){
    ResourceScope scope(p);auto& m=model(scope);
    if(!imported.protocolSetRoot.isEmpty()){
      ImportProtocolSet set;set.resourceId=imported.resourceId;set.version=imported.version;
      set.currentSourceId=imported.protocolSetSourceId;set.rootProtocol=imported.protocolSetRoot;
      set.sources=imported.protocolSetSources;set.originalProtocols=imported.protocolSetOriginals;
      set.workingProtocols=imported.protocolSetOriginals;set.sourceIssues=imported.protocolSetIssues;
      for(const auto& summaryValue:set.sources){
        const auto summary=summaryValue.toObject();
        set.reviewed[summary.value("sourceId").toString()]=summary.value("reviewed").toBool();
      }
      m.importProtocolSet=std::move(set);
    } else m.importProtocolSet.reset();
    return stageImport(m,std::move(imported.document),imported.resourceId,imported.version,p);
  }
  ImportSnapshot importSnapshot(const QJsonObject& p){ResourceScope scope(p);auto& m=model(scope);require(!m.activeImportDraft.isEmpty()&&p.value("draftId").toString()==m.importDraftId,"IMPORT_DRAFT_REPLACED","导入草稿已被新导入替换，请重新读取。");return {m.importDraftId,m.activeImportDraft,m.preparedImport};}
  QJsonObject acceptImportReview(const ImportSnapshot&,std::shared_ptr<const PreparedImport>,const QJsonObject&,bool confirm);
  std::unique_ptr<PacketWorkbookExporter> packetExporter;
  QString stateDirectory;std::map<QString,std::unique_ptr<Model>> models;
  HistoryCallContext historyContext(const QString& modelId) const {
    HistoryCallContext context;context.modelId=modelId;
    context.cacheDirectory=QDir(stateDirectory).filePath(QStringLiteral("history-cache/")+modelId);
    const auto found=models.find(modelId);
    if(found==models.end())return context;
    context.currentProtocol=found->second->historyProtocol;
    if(context.currentProtocol)context.protocolGeneration=context.currentProtocol->generation();
    return context;
  }
private:
  Model& model(const ResourceScope& scope){auto& m=models[scope.modelId];if(!m){m=std::make_unique<Model>();m->id=scope.modelId;m->historyProtocol=std::make_shared<HistoryCurrentProtocol>();m->monitoring=std::make_unique<MonitoringService>(&m->store,QDir(stateDirectory).filePath("monitoring/"+scope.modelId),scope.modelId,eventSink);}return *m;}
  void reportFault(Model& model, const QString& type, const QString& summary, const QString& error, QJsonObject details = {}) {
    model.lastError = error;
    if (!eventSink) return;
    details["error"] = error;
    eventSink({{"modelId", model.id}, {"source", "telemetry"}, {"type", type},
      {"status", "FAILED"}, {"severity", "error"}, {"summary", summary}, {"details", details}});
  }
  Document& document(Model& m,const ResourceScope& scope,const QString& rid,bool reload=false){auto actual=rid.isEmpty()?m.active:rid;require(!actual.isEmpty(),"PROTOCOL_REQUIRED","请先打开遥测协议。");auto it=m.documents.find(actual);if(it==m.documents.end()||reload){auto d=readDocument(scope,actual);m.documents[actual]=std::move(d);}else scope.resolveKind(actual,"tm_protocol");return m.documents.at(actual);}
  bool isActiveDocument(Model& m,const ResourceScope& scope,const QString& rid){if(m.active.isEmpty())return false;if(rid.isEmpty()||rid==m.active)return true;return samePhysicalDocument(document(m,scope,rid),m.documents.at(m.active));}
  void activate(Model&,const Document&);
  std::unique_ptr<UdpTelemetrySource> makeReceiver(Model&,const Document&,const UdpTelemetrySource::Config&);
  void apply(Model&,TelemetryBatch,const QString& receiverId = {});
  QJsonObject status(Model&);
  QJsonObject importPage(Model&,const QJsonObject&);
  QJsonObject stageImport(Model&,QJsonObject,const QString&,const QString&,const QJsonObject&);
  QJsonObject switchImportSource(Model&,const QJsonObject&);
  PreparedRecording prepareRecording(Model&,const ResourceScope&,const QJsonObject&,const Document&,quint64,HistoryStore::Origin);
  void recordRaw(Model&,const QByteArray&,const QString&,const QString&,qint64,UdpTelemetrySource* receiver=nullptr);
};
void TmWorker::activate(Model& m,const Document& d){
  const auto active=m.documents.find(m.active);if(active!=m.documents.end()&&samePhysicalDocument(active->second,d))return;
  require(!receiving(m),"RECEIVER_RUNNING","请先停止接收，再切换或修改生效协议。");require(!m.recording,"RECORDING_RUNNING","请先停止记录，再切换协议。");
  require(!m.monitoring->active(),"MONITOR_RUNNING","请先停止状态监视，再切换生效协议。");
  TelemetryStore candidate;QString error;require(candidate.initialize(d.definitions,&error),"PROTOCOL_INVALID",error);FormulaEngine formulas;QStringList errors;require(formulas.configure(d.definitions,&errors),"FORMULA_INVALID",errors.join('\n'));
  UdpTelemetrySource::Config config;config.mainEnabled=true;config.dynamicsEnabled=false;auto source=makeReceiver(m,d,config);
  const auto path=QDir::cleanPath(QFileInfo(d.path).absoluteFilePath());for(auto it=m.documents.begin();it!=m.documents.end();)if(it->first!=d.resourceId&&it->second.version!=d.version&&QDir::cleanPath(QFileInfo(it->second.path).absoluteFilePath()).compare(path,Qt::CaseInsensitive)==0)it=m.documents.erase(it);else ++it;
  m.historyProtocol->setCurrent(d.definitions,d.metadata);m.generation=m.historyProtocol->generation();source->setDecodeGeneration(m.generation);m.receivers.clear();m.linkHealth = {};m.healthCriteria = {};m.healthReferences.clear();m.store=std::move(candidate);m.formulas=std::move(formulas);m.source=std::move(source);m.active=d.resourceId;m.savedProtocol.publish(d.path,d.version);m.realtimeSamples.clear();m.realtimeSampleBytes=0;m.sampleSequence=0;m.sampleEpoch=QUuid::createUuid().toString(QUuid::WithoutBraces);m.lastError.clear();
}
std::unique_ptr<UdpTelemetrySource> TmWorker::makeReceiver(Model& m,const Document& d,const UdpTelemetrySource::Config& config){
  auto source=std::make_unique<UdpTelemetrySource>();QString error;
  if(!d.definitions.isEmpty())require(source->configure(config,d.definitions,&error,d.metadata.value("telemetryModel").toObject(),d.metadata),"DECODER_CONFIGURATION_FAILED",error);
  QObject::connect(source.get(),&UdpTelemetrySource::batchReady,this,[this,&m,id=config.configurationId](const TelemetryBatch& batch){
    apply(m,batch,id);
  });
  auto* receiver=source.get();QObject::connect(source.get(),&UdpTelemetrySource::rawDatagramReceived,this,[this,&m,receiver,id=config.configurationId](const QByteArray& bytes,const QString& sender,const QString& channel,qint64 ns){
    m.linkHealth.raw(id,ns);
    m.lastRaw=bytes;m.lastSender=sender;m.lastChannel=channel;m.lastReceive=ns;recordRaw(m,bytes,sender,channel,ns,receiver);});
  QObject::connect(source.get(),&UdpTelemetrySource::errorOccurred,this,[&m](const QString& e){m.lastError=e;});QObject::connect(source.get(),&UdpTelemetrySource::packetRejected,this,[&m](const QString& e){m.lastError=e;});
  QObject::connect(receiver, &UdpTelemetrySource::socketFailure, this, [this, &m, receiver, id = config.configurationId](const QString& error) {
    const auto it = m.receivers.find(id);
    if (it == m.receivers.end() || it->second.get() != receiver) return;
    reportFault(m, "tm.source.interrupted", "遥测接收通道发生 UDP 错误。", error, {{"configurationId", id}});
  });
  QObject::connect(source.get(),&UdpTelemetrySource::rejectedDatagramCaptured,this,[&m,receiver](const QString& channelId,const QString& path,const QJsonObject& diagnostic){auto result=receiver->lastRejectedCapture();result["channelId"]=channelId;result["path"]=path;result["diagnostic"]=diagnostic;for(auto it=m.captureRequests.begin();it!=m.captureRequests.end();++it)if(it.value().value("configurationId")==channelId&&it.value().value("state")=="WAITING"){result["captureId"]=it.key();it.value()=result;break;}});
  QObject::connect(source.get(),&UdpTelemetrySource::rawPacketProcessed,this,[&m](const TelemetryRecordToken& token,quint64 generation){if(m.observations)m.observations->packetProcessed(token,generation);});
  source->setDecodeGeneration(m.generation);return source;
}
void TmWorker::recordRaw(Model& m,const QByteArray& bytes,const QString& sender,const QString& channel,qint64 ns,UdpTelemetrySource* receiver){
  m.rawToken={};if(!m.recording)return;
  const auto epoch=receiver?receiver->currentStreamEpoch(channel):QString("offline");
  m.rawToken=m.recording->appendWithToken(bytes,sender,channel,ns,epoch);
  if(receiver)receiver->setPendingRawRecord(m.rawToken);
  if(m.observations&&m.rawToken.isValid())m.observations->packetStarted(m.rawToken,m.generation,sender,channel,ns,epoch);
}
void TmWorker::apply(Model& m,TelemetryBatch batch,const QString& receiverId){
  const auto observedNs = m.testingWindows.empty() ? 0 : nowNs();
  if (!m.testingWindows.empty()) {
    std::erase_if(m.testingWindows, [&](const auto& weak) {
      const auto window = weak.lock();
      if (!window) return true;
      window->beforeBatch(m.store, m.generation, m.receiverEpoch, m.liveSequence, observedNs);
      return false;
    });
  }
  batch.batchSequence=++m.liveSequence;QSet<int> changed;for(const auto& u:batch.updates)changed.insert(u.telemetryIndex);m.store.applyBatch(batch);QStringList errors;const auto calculated=m.formulas.evaluateChanged(&m.store,changed,&errors);for(int i:calculated)changed.insert(i);if(!errors.isEmpty())m.lastError=errors.join('\n');
  // Offline injection and rejected packets cannot refresh live channel health.
  if (!receiverId.isEmpty()) {
    for (int index : changed) {
      if (index < 0 || index >= m.store.size()) continue;
      const auto& sample = m.store.runtimeValue(index);
      m.linkHealth.sample(receiverId, index, batch.timestampNs,
                          sample.quality == DataQuality::Valid && sample.receiveTimestampNs == batch.timestampNs);
    }
  }
  // Formula outputs and decoded fields form one atomic observation.
  for (const auto& weak : m.testingWindows)
    if (const auto window = weak.lock())
      window->afterBatch(m.store, changed, m.liveSequence, observedNs);
  if(!m.active.isEmpty()&&!changed.isEmpty()){
    constexpr qsizetype MaxRealtimeBatches = 4096, MaxRealtimeBytes = 16 * 1024 * 1024;
    constexpr qsizetype overhead = sizeof(RealtimeSampleBatch);
    RealtimeSampleBatch sample{++m.sampleSequence, batch.timestampNs, batch.sourceChannel,
      batch.logicalFrameOrdinal, {}, overhead + qsizetype(batch.sourceChannel.size() * sizeof(QChar))};
    auto indices = changed.values();
    std::sort(indices.begin(), indices.end());
    sample.values.reserve(qMin<qsizetype>(indices.size(), MaxRealtimeBytes / sizeof(RealtimeValue)));
    for (int index : indices) {
      if (index < 0 || index >= m.store.size()) continue;
      const auto& value = sample.values.emplaceBack(index, m.store.runtimeValue(index));
      sample.bytes += value.bytes();
      if (sample.bytes > MaxRealtimeBytes) {
        sample.values = QVector<RealtimeValue>{};
        sample.bytes = overhead + qsizetype(sample.channel.size() * sizeof(QChar));
        break;
      }
    }
    m.realtimeSampleBytes += sample.bytes;
    m.realtimeSamples.push_back(std::move(sample));
    while (m.realtimeSamples.size() > MaxRealtimeBatches || m.realtimeSampleBytes > MaxRealtimeBytes) {
      m.realtimeSampleBytes -= m.realtimeSamples.front().bytes;
      m.realtimeSamples.pop_front();
    }
  }
  if(m.monitoring){
    auto effective=batch;
    for(int index:calculated){TelemetryUpdate update; update.telemetryIndex=index; effective.updates.append(update);}
    m.monitoring->applyBatch(effective);
  }
  if(m.observations&&batch.rawRecord.isValid())m.observations->recordDecodedFrame(batch.rawRecord,m.generation,batch.logicalFrameOrdinal,batch.timestampNs,batch);
}QJsonObject TmWorker::status(Model& m){
  bool main=false,dynamics=false;quint64 received=0,decoded=0,rejected=0;int port=0,dynamicsPort=0;QJsonArray receivers;
  for(const auto& [id,source]:m.receivers){main=main||source->isMainRunning();dynamics=dynamics||source->isDynamicsRunning();received+=source->receivedDatagramCount();decoded+=source->decodedPacketCount();rejected+=source->rejectedPacketCount();if(source->localPort())port=source->localPort();if(source->localDynamicsPort())dynamicsPort=source->localDynamicsPort();auto diagnostic=source->channelDiagnostics();diagnostic["configurationId"]=id;receivers.append(diagnostic);}
  const auto activeVersion=m.active.isEmpty()?QString():m.documents.at(m.active).version;
  auto savedVersion=activeVersion;
  if(!m.active.isEmpty()){
    savedVersion=m.savedProtocol.read(m.documents.at(m.active).path,activeVersion);
  }
  return {{"status","OK"},{"receiverEpoch",QString::number(m.receiverEpoch)},{"activeVersion",activeVersion},{"savedVersion",savedVersion},{"savedVersionRefreshing",!m.active.isEmpty()&&m.savedProtocol.refreshing()},{"pendingApply",activeVersion!=savedVersion},{"state",main||dynamics?"RECEIVING":m.active.isEmpty()?"IDLE":"READY"},{"activeResourceId",m.active},{"protocolVersion",m.active.isEmpty()?QString():m.documents.at(m.active).version},{"definitionCount",m.store.size()},{"running",main||dynamics},{"mainRunning",main},{"dynamicsRunning",dynamics},{"port",port},{"dynamicsPort",dynamicsPort},{"receivedDatagrams",double(received)},{"decodedPackets",double(decoded)},{"rejectedPackets",double(rejected)},{"receivers",receivers},{"telemetryHealth",m.linkHealth.snapshot()},{"valueUpdates",QString::number(m.store.totalValueUpdates())},{"lastError",m.lastError},{"configuration",m.receiver},{"recording",QJsonObject{{"active",(m.recording&&m.recording->status().value("state")=="RECORDING")},{"path",m.recordingPath},{"raw",m.recording?m.recording->status():QJsonObject{}},{"typed",m.observations?m.observations->status():QJsonObject{}}}}};
}
QJsonObject TmWorker::importPage(Model& m,const QJsonObject& p){
  require(!m.activeImportDraft.isEmpty()&&p.value("draftId").toString()==m.importDraftId,"IMPORT_DRAFT_REPLACED","导入草稿已被新导入替换，请重新读取当前来源。");
  auto protocol=m.activeImportDraft.value("protocol").toObject();const auto sourceId=p.value("protocolSourceId").toString();
  if(!sourceId.isEmpty()){bool found=false;for(const auto& value:protocol.value("sources").toArray())if(value.toObject().value("sourceId")==sourceId){protocol=value.toObject().value("protocol").toObject();found=true;break;}require(found,"SOURCE_NOT_FOUND","导入协议集中不存在该来源。");}
  const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(200),PageLimit);
  auto telemetry=protocol.value("telemetry").toArray();
  if(protocol.value("documentType")=="vtm.protocol-set"){QVector<TelemetryDefinition> definitions;QJsonObject metadata;QString error;require(ProtocolJsonCodec::loadFromObject(protocol,&definitions,&error,&metadata),"PROTOCOL_IMPORT_FAILED",error);for(const auto& definition:definitions)telemetry.append(publicDefinition(definition,metadata));}
  QJsonArray allIssues=m.activeImportDraft.value("issues").toArray();
  if(m.preparedImport)for(const auto& issue:m.preparedImport->extraIssues)allIssues.append(issue);
  int errorTotal=0,warningTotal=0;
  for(int index=0;index<allIssues.size();++index){
    auto issueValue=allIssues.at(index);
    auto issue=normalizeProtocolIssue(issueValue.toObject());
    if(m.importProtocolSet)issue.insert(QStringLiteral("sourceId"),m.importProtocolSet->currentSourceId);
    issue.insert(QStringLiteral("draftId"),m.importDraftId);
    issue.insert(QStringLiteral("resourceId"),m.importResourceId);
    if(!m.importVersion.isEmpty())issue.insert(QStringLiteral("protocolVersion"),m.importVersion);
    if(protocolIssueSeverity(issue)==QStringLiteral("error"))++errorTotal;
    else if(protocolIssueSeverity(issue)==QStringLiteral("warning"))++warningTotal;
    allIssues.replace(index,issue);
  }
  const QString filter=p.value("issueSeverity").toString(QStringLiteral("all")).toLower();
  require(filter==QStringLiteral("error")||filter==QStringLiteral("warning")||filter==QStringLiteral("all"),
      "INVALID_ARGUMENT","问题筛选级别必须为 error、warning 或 all。");
  const auto filtered=filterProtocolIssues(allIssues,filter,p.value("issueQuery").toString());
  QJsonArray definitions,issues;
  QJsonObject issuePaging{{"issueSeverity",filter},
                          {"issueQuery",p.value("issueQuery").toString()}};
  pageProtocolIssues(filtered,p.value("issueOffset").toInt(),p.value("issueLimit").toInt(100),&issuePaging);
  auto header=compactProtocol(protocol);
  const bool duplicate=protocol.value("documentType")!="vtm.protocol-set";
  if(duplicate)header["telemetry"]=QJsonArray{};
  auto draftHeader=m.activeImportDraft;draftHeader.remove("protocol");draftHeader.remove("issues");draftHeader.remove("tables");
  QJsonObject result{{"status","OK"},{"resourceId",m.importResourceId},{"version",m.importVersion},{"draftId",m.importDraftId},
    {"draft",draftHeader},{"protocol",header},{"definitions",QJsonArray{}},{"total",telemetry.size()},{"offset",offset},{"limit",limit},
    {"issues",issues},{"errorTotal",errorTotal},{"warningTotal",warningTotal},{"issueTotal",allIssues.size()},
    {"tableCount",m.activeImportDraft.value("tables").toArray().size()},{"requiresConfirmation",true}};
  for(auto it=issuePaging.begin();it!=issuePaging.end();++it)result.insert(it.key(),it.value());
  if(m.importProtocolSet){
    result["protocolSetResourceId"]=m.importProtocolSet->resourceId;
    result["protocolSetSourceId"]=m.importProtocolSet->currentSourceId;
    result["protocolSetSources"]=updatedImportSetSources(*m.importProtocolSet);
    for(const auto& sourceValue:m.importProtocolSet->sources)
      if(sourceValue.toObject().value("sourceId").toString()==m.importProtocolSet->currentSourceId){
        result["sourceName"]=sourceValue.toObject().value("originalFilename").toString();
        break;
      }
  }
  RpcPageBudget budget(result);
  for(int i=offset;i<telemetry.size()&&definitions.size()<limit;++i)
    if(!budget.append(definitions,telemetry[i].toObject(),duplicate?2:1))break;
  if(duplicate){header["telemetry"]=definitions;result["protocol"]=header;}
  result["definitions"]=definitions;
  result["nextOffset"]=offset<telemetry.size()-definitions.size()?QJsonValue(offset+definitions.size()):QJsonValue(QJsonValue::Null);
  return result;
}
QJsonObject TmWorker::stageImport(Model& m,QJsonObject draft,const QString& rid,const QString& version,const QJsonObject& p){
  m.preparedImport.reset();m.activeImportDraft=std::move(draft);m.importDraftId=QUuid::createUuid().toString(QUuid::WithoutBraces);m.importResourceId=p.value("transientImport").toBool()?QString():rid;m.importVersion=version;auto parameters=p;parameters["draftId"]=m.importDraftId;return importPage(m,parameters);
}
QJsonObject TmWorker::switchImportSource(Model& m,const QJsonObject& p) {
  const auto draftId=p.value("draftId").toString();
  require(m.importProtocolSet.has_value()&&!m.activeImportDraft.isEmpty()
      &&draftId==m.importDraftId,"IMPORT_DRAFT_REPLACED","导入草稿已被替换，请重新读取当前来源。");
  auto& set=*m.importProtocolSet;
  const auto currentId=set.currentSourceId;
  ProtocolImportDraft currentDraft;QString error;
  auto currentDocument=m.activeImportDraft;
  QJsonArray currentIssues;
  for(const auto& value:currentDocument.value("issues").toArray())
    if(!value.toObject().value("protocolSetTransient").toBool())currentIssues.append(value);
  currentDocument["issues"]=currentIssues;
  require(currentDraft.loadFromJson(currentDocument,&error),"PROTOCOL_IMPORT_FAILED",error);
  if(p.value("sourceEdited").toBool()){
    const auto candidate=p.value("protocol").isObject()?p.value("protocol").toObject():currentDraft.protocol();
    require(currentDraft.replaceProtocol(candidate,&error),"PROTOCOL_IMPORT_FAILED",error);
    set.workingProtocols[currentId]=candidate;
    auto issues=currentDraft.issues();
    try {
      QVector<TelemetryDefinition> definitions;QJsonObject metadata;
      parseProtocol(candidate,&definitions,&metadata,true);
    } catch(const RuntimeError& failure) {
      issues.append(QJsonObject{{"severity","error"},{"code",failure.code},
        {"sourceId",currentId},{"protocolSetTransient",true},{"message",failure.message}});
    }
    set.sourceIssues[currentId]=issues;
    set.reviewed[currentId]=false;
  }
  const auto targetId=p.value("protocolSourceId").toString();
  require(set.workingProtocols.contains(targetId),"SOURCE_NOT_FOUND","协议集不存在指定来源。");
  const auto sourceDocument=m.activeImportDraft.value("source_document").toString();
  set.currentSourceId=targetId;
  auto targetDocument=jsonProtocolImportDraft(set.workingProtocols.at(targetId),sourceDocument,targetId);
  targetDocument["protocolSetSourceId"]=targetId;
  targetDocument["protocolSetSources"]=updatedImportSetSources(set);
  m.activeImportDraft=targetDocument;
  m.importDraftId=QUuid::createUuid().toString(QUuid::WithoutBraces);
  m.preparedImport.reset();
  return importPage(m,QJsonObject{{"draftId",m.importDraftId}});
}
QJsonObject TmWorker::acceptImportReview(const ImportSnapshot& snapshot,std::shared_ptr<const PreparedImport> prepared,const QJsonObject& p,bool confirm){
  ResourceScope scope(p);auto& m=model(scope);require(m.importDraftId==snapshot.draftId&&m.activeImportDraft==snapshot.document,"IMPORT_DRAFT_REPLACED","导入草稿在校验期间已改变，请重新读取并校验。");RequestGuard::checkpoint();
  if(!confirm){
    if(m.importProtocolSet){
      const auto sourceId=m.importProtocolSet->currentSourceId;
      const auto candidate=prepared->reviewedDraft.value("protocol").toObject();
      m.importProtocolSet->workingProtocols[sourceId]=candidate;
      QJsonArray issues=prepared->reviewedDraft.value("issues").toArray();
      for(auto issue:prepared->extraIssues){auto entry=issue.toObject();entry["sourceId"]=sourceId;entry["protocolSetTransient"]=true;issues.append(entry);}
      m.importProtocolSet->sourceIssues[sourceId]=issues;
      int errors=0,warnings=0;for(const auto& value:issues){if(protocolIssueSeverity(value.toObject())=="error")++errors;else if(protocolIssueSeverity(value.toObject())=="warning")++warnings;}
      const bool candidateHasWarnings=warnings>0;
      const bool reviewed=p.value("confirmSource").toBool()&&prepared->valid
          &&(!candidateHasWarnings||p.value("confirmWarnings").toBool());
      m.importProtocolSet->reviewed[sourceId]=reviewed;
      if(reviewed&& !prepared->formal.protocol.isEmpty())
        m.importProtocolSet->workingProtocols[sourceId]=prepared->formal.protocol;
      else if(!prepared->valid||!p.value("confirmSource").toBool()
          ||(candidateHasWarnings&&!p.value("confirmWarnings").toBool()))
        m.importProtocolSet->reviewed[sourceId]=false;
      auto updated=prepared->reviewedDraft;
      updated["issues"]=issues;
      auto statistics=updated.value("statistics").toObject();
      statistics["error_count"]=errors;statistics["warning_count"]=warnings;
      updated["statistics"]=statistics;
      updated["protocolSetSourceId"]=sourceId;
      updated["protocolSetSources"]=updatedImportSetSources(*m.importProtocolSet);
      m.activeImportDraft=updated;
    } else m.activeImportDraft=prepared->reviewedDraft;
    m.preparedImport=prepared;
    auto result=importPage(m,p);
    result["valid"]=prepared->valid;
    if(m.importProtocolSet){
      bool allReviewed=true;
      for(const auto& sourceValue:m.importProtocolSet->sources){
        const auto id=sourceValue.toObject().value("sourceId").toString();
        allReviewed=allReviewed&&m.importProtocolSet->reviewed[id];
      }
      result["protocolSetAllSourcesReviewed"]=allReviewed;
      result["protocolSetSourceReviewed"]=m.importProtocolSet->reviewed[m.importProtocolSet->currentSourceId];
    }
    return result;
  }
  require(prepared->valid,"PROTOCOL_IMPORT_REVIEW_REQUIRED","导入来源或定义仍有未解决错误，请先修正并重新校验。");
  if(m.importProtocolSet){
    auto& set=*m.importProtocolSet;
    const auto currentId=set.currentSourceId;
    require(set.reviewed[currentId],"PROTOCOL_SET_SOURCE_REVIEW_REQUIRED","请先在来源编辑器校验并确认当前来源。");
    for(const auto& sourceValue:set.sources){
      const auto id=sourceValue.toObject().value("sourceId").toString();
      require(set.reviewed[id],"PROTOCOL_SET_SOURCE_REVIEW_REQUIRED","协议集中仍有未校验或未确认警告的来源，请逐项修正后再保存。");
      const auto issues=set.sourceIssues[id];
      require(std::none_of(issues.cbegin(),issues.cend(),[](const QJsonValue& value){return protocolIssueSeverity(value.toObject())=="error";}),
          "PROTOCOL_SET_SOURCE_HAS_ERRORS","协议集中仍有未解决错误，禁止保存。");
    }
  }
  const auto destination=p.value("saveTo").toObject();const auto target=scope.destination(destination.value("sourceId").toString(),destination.value("relativePath").toString());require(QFileInfo(target).suffix().compare("json",Qt::CaseInsensitive)==0,"FORMAT_CONVERSION_REQUIRED","规范协议请保存为 JSON 文件。");
  const auto targetPath=QDir::cleanPath(QFileInfo(target).absoluteFilePath());
  const bool activeTarget=!m.active.isEmpty()&&QDir::cleanPath(QFileInfo(m.documents.at(m.active).path).absoluteFilePath()).compare(targetPath,Qt::CaseInsensitive)==0;
  const bool busy=receiving(m)||bool(m.recording);
  const bool immediate=p.value("activate").toBool();
  require(!immediate||!busy,"RECEIVER_RUNNING","请先停止接收和记录，再主动切换协议。");
  const auto destinationVersion = targetVersion(target, p.value("overwrite").toBool(), p.value("expectedTargetVersion").toString());
  if(activeTarget){
    const auto currentVersion=fileVersion(target);
    const auto importPath=m.importResourceId.isEmpty()?QString():scope.resolveKind(m.importResourceId,"tm_protocol");
    const bool sameImportTarget=QDir::cleanPath(QFileInfo(importPath).absoluteFilePath()).compare(targetPath,Qt::CaseInsensitive)==0;
    const auto expected=p.value("expectedTargetVersion").toString(sameImportTarget?m.importVersion:m.documents.at(m.active).version);
    require(currentVersion==expected,"VERSION_CONFLICT","目标协议已经改变，请重新读取后再确认覆盖。");
  }
  Document d=prepared->formal;
  if(m.importProtocolSet){
    auto root=m.importProtocolSet->rootProtocol;
    auto rootSources=root.value("sources").toArray();
    for(qsizetype index=0;index<rootSources.size();++index){
      auto source=rootSources.at(index).toObject();const auto id=source.value("sourceId").toString();
      const auto edited=m.importProtocolSet->workingProtocols.find(id);
      const auto original=m.importProtocolSet->originalProtocols.find(id);
      if(edited!=m.importProtocolSet->workingProtocols.end()
          &&original!=m.importProtocolSet->originalProtocols.end()
          &&edited->second!=original->second){
        source["protocol"]=edited->second;rootSources[index]=source;
      }
    }
    root["sources"]=rootSources;
    QString error;
    require(ProtocolJsonCodec::loadFromObject(root,&d.definitions,&error,&d.metadata),"PROTOCOL_INVALID",error);
    TelemetryStore store;require(store.initialize(d.definitions,&error),"PROTOCOL_INVALID",error);
    FormulaEngine formulas;QStringList formulaErrors;
    require(formulas.configure(d.definitions,&formulaErrors),"FORMULA_INVALID",formulaErrors.join('\n'));
    for(const auto& definition:d.definitions)rejectDeletedConditionReferences(definition.decodeCondition);
    d.protocol=ProtocolJsonCodec::storageObject(root);
  }
  if((activeTarget||immediate)&&!d.definitions.isEmpty()){
    UdpTelemetrySource candidate;UdpTelemetrySource::Config config;config.dynamicsEnabled=false;QString error;
    require(candidate.configure(config,d.definitions,&error,d.metadata.value("telemetryModel").toObject(),d.metadata),"DECODER_CONFIGURATION_FAILED",error);
  }
  d.resourceId=ResourceScope::id(destination.value("sourceId").toString(),destination.value("relativePath").toString());
  d.path=target;
  d.version = commitProtocol(target, ProtocolJsonCodec::toReadableJson(d.protocol), destinationVersion, "FILE_EXISTS");
  const bool pending=activeTarget&&busy;
  if(pending)m.savedProtocol.publish(d.path,d.version);
  if(!pending){
    if(activeTarget||immediate)activate(m,d);
    for(auto it=m.documents.begin();it!=m.documents.end();)
      if(it->first!=d.resourceId&&it->first!=m.active&&QDir::cleanPath(QFileInfo(it->second.path).absoluteFilePath()).compare(targetPath,Qt::CaseInsensitive)==0)it=m.documents.erase(it);else ++it;
    m.documents[d.resourceId]=d;
  }
  m.activeImportDraft=prepared->reviewedDraft;m.activeImportDraft["confirmed"]=true;m.activeImportDraft["status"]="Validated";m.preparedImport.reset();
  const auto activeVersion=m.active.isEmpty()?QString():m.documents.at(m.active).version;
  return {{"status","OK"},{"resourceId",d.resourceId},{"version",d.version},{"file",fileMetadata(target)},
    {"total",d.definitions.size()},{"activeVersion",activeVersion},{"savedVersion",d.version},{"pendingApply",pending&&activeVersion!=d.version},{"registerOutput",m.importResourceId.isEmpty()}};

}
QJsonObject TmWorker::call(const QString& method,const QJsonObject& incoming,
                           const std::shared_ptr<TestingWindow>& window){
  auto p=importArguments(incoming);ResourceScope scope(p);
  auto& m=model(scope);
  if(method.startsWith("tm.monitor.") || method.startsWith("tm.testing.monitor.")){
    QJsonObject binding;
    if(!m.active.isEmpty()){const auto& d=m.documents.at(m.active);binding={{"protocol_set_id",d.metadata.value("protocolSetId")},{"protocol_set_name",d.metadata.value("protocolSetName")},{"resource_id",d.resourceId},{"version",d.version}};}
    if (method.startsWith("tm.testing.monitor.")) return m.monitoring->testingCall(method, p, binding);
    const auto recording = method == "tm.monitor.start" && m.recording
      ? TmService::recordingContext(m.recordingPath, m.recording->status()) : QJsonObject{};
    return m.monitoring->call(method,p,scope,binding,recording);
  }
  if (method.startsWith("tm.testing.")) {
    const auto* active = m.active.isEmpty() ? nullptr : &m.documents.at(m.active);
    const auto version = active ? active->version : QString();
    const VerdictEngine::TestingPacketId resolvePacket = [metadata = active ? active->metadata : QJsonObject{}](const QString& source, const QString& packet) {
      return runtimeProtocolId(metadata, source, packet, "packetIds");
    };
    const auto now = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
    const bool listening = std::any_of(m.receivers.begin(), m.receivers.end(), [](const auto& entry) {
      return entry.second->isMainRunning() || entry.second->isDynamicsRunning();
    });
    QJsonObject checkpoint{{"status", "OK"}, {"modelId", scope.modelId}, {"resourceId", m.active},
      {"protocolVersion", version}, {"generation", QString::number(m.generation)}, {"listening", listening},
      {"receiverEpoch", QString::number(m.receiverEpoch)},
      {"sequence", QString::number(m.store.totalValueUpdates())}, {"receiveNs", QString::number(m.lastReceive)},
      {"nowNs", QString::number(now)}};
    if (method == "tm.testing.checkpoint") {
      const auto criteria = p.value("healthCriteria").toArray();
      if (m.healthCriteria != criteria) {
        QMap<int, QString> references;
        for (const auto& atom : criteria) {
          const auto validation = VerdictEngine::validateTestingCriterion(m.store, atom.toObject(), resolvePacket);
          for (const auto& ref : validation.value("references").toArray()) {
            const auto index = m.store.indexForReference(ref.toString());
            if (index >= 0) references.insert(index, ref.toString());
          }
        }
        m.healthReferences = references;
        m.healthCriteria = criteria;
      }
      checkpoint["telemetryHealth"] = m.linkHealth.snapshot(m.healthReferences);
      return checkpoint;
    }
    if (method == "tm.testing.validate") {
      const auto criterion = p.value("criterion").toObject();
      const auto atoms = criterion.value("atoms").toArray();
      auto validation = VerdictEngine::validateTestingCriterion(m.store, criterion, resolvePacket);
      if (!atoms.isEmpty()) {
        QJsonArray compiled;
        QJsonArray references;
        validation = {{"valid", true}};
        for (const auto& atom : atoms) {
          const auto result = VerdictEngine::validateTestingCriterion(m.store, atom.toObject(), resolvePacket);
          if (!result.value("valid").toBool()) { validation = result; break; }
          for (const auto& reference : result.value("references").toArray()) references.append(reference);
          compiled.append(result.value("compiled"));
        }
        if (validation.value("valid").toBool()) {
          validation["references"] = references;
          validation["compiled"] = compiled;
        }
      }
      for (auto it = validation.begin(); it != validation.end(); ++it) checkpoint.insert(it.key(), it.value());
      return checkpoint;
    }
    const auto subscribe = [&](const QJsonArray& criteria, const QJsonObject& context, bool any) {
      std::erase_if(m.testingWindows, [](const auto& weak) { return weak.expired(); });
      constexpr size_t MaxTestingWindows = 1024;
      require(m.testingWindows.size() < MaxTestingWindows, "VERDICT_STREAM_GAP",
              "连续判读窗口数量超限，无法保证判据连续性。");
      window->bind(m.store, m.generation, m.receiverEpoch, m.liveSequence, criteria, context, any, resolvePacket);
      m.testingWindows.emplace_back(window);
    };
    if (method == "tm.testing.captureBaseline") {
      const auto beforeReceiveNs = p.value("before_receive_ns").toVariant().toLongLong();
      require(!p.contains("before_receive_ns") || beforeReceiveNs > 0,
              "INVALID_ARGUMENT", "发令接收时标必须为正整数纳秒。");
      const auto captured = VerdictEngine::captureTestingBaseline(
          m.store, p.value("criteria").toArray(), beforeReceiveNs, resolvePacket);
      // Only trigger capture supplies a window. An execution or observed
      // command baseline may never be filled by a post-command sample.
      if (window && !beforeReceiveNs && !captured.value("valid").toBool())
        subscribe(p.value("criteria").toArray(), {{"baseline", captured.value("baseline")}, {"awaiting_baseline", true}},
                  p.value("any").toBool());
      for (auto it = captured.begin(); it != captured.end(); ++it) checkpoint.insert(it.key(), it.value());
      return checkpoint;
    }
    if (method == "tm.testing.evaluate") {
      auto context = p.value("context").toObject();
      if (context.contains("trigger_generation"))
        require(context.value("trigger_generation") == checkpoint.value("generation")
                && context.value("trigger_receiver_epoch") == checkpoint.value("receiverEpoch"),
                "TELEMETRY_CHANGED", "触发基线所属的协议或接收代次已改变。");
      if (context.contains("waterline_generation"))
        require(listening && context.value("waterline_generation") == checkpoint.value("generation"),
                "TELEMETRY_CHANGED", "发令后监听已停止或接收代次改变，不能使用新代次的样本判读。");
      if (context.contains("waterline_receiver_epoch"))
        require(listening && context.value("waterline_receiver_epoch") == checkpoint.value("receiverEpoch"),
                "TELEMETRY_CHANGED", "发令后遥测接收通道已停止或重启，无法沿用发令前的接收代次。");
      if (p.value("criteria").isArray()) {
        const auto criteria = p.value("criteria").toArray();
        const bool any = p.value("any").toBool();
        if (!window) return TestingWindow::evaluate(m.store, criteria, context, any, resolvePacket, now);
        if (!window->subscribed()) subscribe(criteria, context, any);
        require(window->intact(m.generation, m.receiverEpoch, m.liveSequence), "VERDICT_STREAM_GAP",
                "连续判读期间遥测代次改变或批次不连续，无法确认连续满足。");
        return window->read(m.store, now);
      }
      context["now_ns"] = QString::number(now);
      auto evaluated = VerdictEngine::evaluateTestingCriterion(
          m.store, p.value("criterion").toObject(), context, resolvePacket);
      evaluated["status"] = "OK";
      return evaluated;
    }
  }
  if(method=="tm.runtime.status"||method=="tm.source.status")return status(m);
  if(method=="tm.recording.status")return status(m);
  if(method=="tm.protocol.importPage"){if(!m.importResourceId.isEmpty())scope.resolveKind(m.importResourceId,"tm_protocol");return importPage(m,p);}
  if(method=="tm.protocol.importSource")return switchImportSource(m,p);
  if(method=="tm.protocol.importTablePage"||method=="tm.protocol.importRemap"){
    require(!m.activeImportDraft.isEmpty()&&p.value("draftId").toString()==m.importDraftId,"IMPORT_DRAFT_REPLACED","导入草稿已被新导入替换，请重新读取。");const auto sourceTables=m.activeImportDraft.value("tables").toArray();const int tableIndex=p.contains("tableIndex")?p.value("tableIndex").toInt():sourceTables.isEmpty()?0:sourceTables.first().toObject().value("table_index").toInt();
    if(method=="tm.protocol.importRemap"){ProtocolImportDraft draft;QString error;require(draft.loadFromJson(m.activeImportDraft,&error),"PROTOCOL_IMPORT_FAILED",error);require(draft.remapTableFields(tableIndex,p.value("fieldToColumn").toObject(),&error),"IMPORT_MAPPING_INVALID",error);m.preparedImport.reset();m.activeImportDraft=draft.toJson();auto result=importPage(m,p);result["valid"]=!draft.hasErrors();return result;}
    const auto tables=m.activeImportDraft.value("tables").toArray();QJsonArray headers;for(const auto& value:tables){auto header=value.toObject();header["rowTotal"]=header.value("rows").toArray().size();header.remove("rows");headers.append(header);}QJsonObject table;for(const auto& value:tables)if(value.toObject().value("table_index").toInt(-1)==tableIndex){table=value.toObject();break;}require(!table.isEmpty(),"IMPORT_TABLE_NOT_FOUND","导入草稿中不存在所选来源表。");const auto allRows=table.value("rows").toArray();
    const int offset=qMax(0,p.value("rowOffset").toInt()),limit=qBound(1,p.value("rowLimit").toInt(30),100);
    table.remove("rows");
    QJsonObject result{{"status","OK"},{"draftId",m.importDraftId},{"table",table},{"tables",headers},{"rows",QJsonArray{}},{"rowTotal",allRows.size()},{"rowOffset",offset},{"rowLimit",limit}};
    RpcPageBudget budget(result);QJsonArray rows;
    for(int i=offset;i<allRows.size()&&rows.size()<limit;++i)if(!budget.append(rows,allRows[i].toObject()))break;
    result["rows"]=rows;
    result["nextRowOffset"]=offset<allRows.size()-rows.size()?QJsonValue(offset+rows.size()):QJsonValue(QJsonValue::Null);
    return result;
  }
  if(method=="tm.protocol.close"){
    require(!m.monitoring->active(),"MONITOR_RUNNING","请先停止状态监视，再取消加载协议。");
    const auto id=p.value("resourceId").toString(m.active);
    const auto active=m.documents.find(m.active);
    const auto requested=m.documents.find(id);
    const bool unload=active!=m.documents.end()&&(id==m.active||(requested!=m.documents.end()&&samePhysicalDocument(active->second,requested->second)));
    if(unload){
      require(!receiving(m),"RECEIVER_RUNNING","请先停止接收，再取消加载协议。");
      require(!m.recording,"RECORDING_RUNNING","请先停止记录，再取消加载协议。");
      m.documents.erase(active);
      m.active.clear();
      m.source.reset();
      m.receivers.clear();
      m.linkHealth = {}; m.healthCriteria = {}; m.healthReferences.clear();
      m.store=TelemetryStore{};
      m.realtimeSamples.clear();
      m.realtimeSampleBytes=0;
      m.formulas=FormulaEngine{};
      m.lastRaw.clear();m.lastChannel.clear();m.lastSender.clear();m.lastReceive=0;
      m.receiver={};m.rawToken={};m.lastError.clear();m.historyProtocol->setCurrent({},{});m.generation=m.historyProtocol->generation();
    }
    m.documents.erase(id);
    return {{"status","OK"},{"resourceId",id},{"runtimeRetained",false}};
  }
  if(method=="tm.protocolSet.create") {
    auto next=p;auto source=p.value("protocol").toObject();if(source.isEmpty())source=QJsonObject{{"documentType","vtm.protocol-set"},{"schemaVersion","1.0"},{"protocolSetId",p.value("protocolSetId").toString(QUuid::createUuid().toString(QUuid::WithoutBraces))},{"protocolSetName",p.value("name").toString("新协议集")},{"sources",QJsonArray{}}};next["protocol"]=source;return call("tm.protocol.create",next);
  }
  if(method.startsWith("tm.protocolSet.")) {
    const auto rid=p.value("resourceId").toString(m.active);
    const bool readOnly=method=="tm.protocolSet.describe"||method=="tm.protocolSet.sources"||method=="tm.protocolSet.exportSource";
    const auto d=readOnly?document(m,scope,rid):readDocument(scope,rid);
    require(d.protocol.value("documentType")=="vtm.protocol-set","PROTOCOL_SET_REQUIRED","请选择真正的 Protocol Set 文档。");auto protocol=d.protocol;auto sources=protocol.value("sources").toArray();const auto sourceId=p.value("protocolSourceId").toString();int selected=-1;for(int i=0;i<sources.size();++i)if(sources[i].toObject().value("sourceId")==sourceId){selected=i;break;}
    QString addedProtocolSourceId;
    if(method=="tm.protocolSet.describe"||method=="tm.protocolSet.sources")return documentJson(d,p);
    if(method=="tm.protocolSet.exportSource"){auto next=p;next["protocolSourceId"]=sourceId;return call("tm.protocol.export",next);}
    QString sourceVersion;
    if(p.contains("sourceResourceId")){sourceVersion=fileVersion(scope.resolveKind(p.value("sourceResourceId").toString(),"tm_protocol"));if(p.contains("expectedSourceVersion"))require(sourceVersion==p.value("expectedSourceVersion").toString(),"VERSION_CONFLICT","待导入来源已改变，请重新审查。");}
    if(method=="tm.protocolSet.pageSave"||method=="tm.protocolSet.pageRemove") {
      auto pages=protocol.value("displayViews").toArray();auto page=p.value("page").toObject();const auto pageId=page.value("id").toString(p.value("pageId").toString());require(!pageId.isEmpty(),"INVALID_ARGUMENT","页面 ID 不能为空。");int index=-1;for(int i=0;i<pages.size();++i)if(pages[i].toObject().value("pageId")==pageId){index=i;break;}
      if(method=="tm.protocolSet.pageRemove"){require(index>=0,"PAGE_NOT_FOUND","协议集中不存在该显示页面。");pages.removeAt(index);}
      else {require(!page.value("name").toString().trimmed().isEmpty()&&page.value("references").isArray(),"INVALID_ARGUMENT","页面名称和遥测引用不能为空。");for(const auto& ref:page.value("references").toArray()){auto value=ref.toObject();require(value.contains("sourceId")&&value.contains("packetId")&&!value.value("telemetryId").toString().isEmpty(),"INVALID_ARGUMENT","页面引用必须包含来源、分包和遥测身份。");}QJsonObject stored{{"pageId",pageId},{"name",page.value("name")},{"group",page.value("group").toString()},{"order",page.value("order").toInt()},{"layout",page.value("layout").toObject()},{"telemetry",page.value("references")}};if(index>=0)pages[index]=stored;else pages.append(stored);}
      protocol["displayViews"]=pages;
    }else if(method=="tm.protocolSet.add") {
      validateProtocolSetForSourceMutation(protocol);
      auto source=p.value("source").toObject();auto embedded=source.value("protocol").toObject();
      QString filename=QFileInfo(source.value("originalFilename").toString()).fileName();
      if(p.contains("sourceResourceId")){
        embedded=readOrdinaryProtocolSource(scope,p.value("sourceResourceId").toString(),&filename);
      }
      require(!embedded.isEmpty(),"SOURCE_PROTOCOL_MISSING",QString("协议集“%1”新增来源缺少 protocol 对象。").arg(protocol.value("protocolSetName").toString()));
      require(embedded.value("documentType")!="vtm.protocol-set","SOURCE_IS_PROTOCOL_SET",QString("协议集“%1”不能作为普通协议来源加入协议集。").arg(protocol.value("protocolSetName").toString()));
      if(filename.isEmpty()&&!embedded.value("protocolName").toString().trimmed().isEmpty())filename=embedded.value("protocolName").toString().trimmed()+QStringLiteral(".json");
      require(!filename.trimmed().isEmpty(),"PROTOCOL_SET_SOURCE_FILENAME_MISSING",QString("协议集“%1”新增来源缺少原始文件名。").arg(protocol.value("protocolSetName").toString()));
      if(embedded.value("protocolName").toString().trimmed().isEmpty())embedded["protocolName"]=filename;
      QVector<TelemetryDefinition> incomingDefinitions;QJsonObject incomingMetadata;
      try{parseProtocol(embedded,&incomingDefinitions,&incomingMetadata,false);}
      catch(const RuntimeError& error){throw RuntimeError("SOURCE_PROTOCOL_INVALID",QString("新增来源“%1”无效：%2").arg(filename,error.message));}
      embedded=ProtocolJsonCodec::storageObject(embedded);
      QString suppliedName=source.value("groupName").toString().trimmed();
      if(suppliedName.isEmpty())suppliedName=source.value("name").toString().trimmed();
      if(suppliedName.isEmpty())suppliedName=p.value("name").toString().trimmed();
      QString groupName=suppliedName;
      if(groupName.isEmpty())groupName=embedded.value("protocolName").toString().trimmed();
      if(groupName.isEmpty())groupName=filename;
      QString channel=source.contains("channel")?source.value("channel").toString().trimmed().toLower():p.value("channel").toString("unbound").trimmed().toLower();
      if(channel.isEmpty())channel=QStringLiteral("unbound");
      require(channel=="unbound"||channel=="onboard"||channel=="dynamics","PROTOCOL_SET_SOURCE_CHANNEL_INVALID",
        QString("协议集“%1”来源 channel 只能为 unbound、onboard 或 dynamics。").arg(protocol.value("protocolSetName").toString()));
      QString id=source.value("sourceId").toString().trimmed();
      if(id.isEmpty())id=sourceId.trimmed();
      if(id.isEmpty())id=QUuid::createUuid().toString(QUuid::WithoutBraces);
      for(int index=0;index<sources.size();++index)require(sources[index].toObject().value("sourceId").toString()!=id,
        "PROTOCOL_SET_SOURCE_ID_DUPLICATE",QString("协议集“%1”新增来源的 sourceId“%2”与第 %3 个来源重复。").arg(protocol.value("protocolSetName").toString(),id).arg(index+1));
      require(!groupName.trimmed().isEmpty(),"PROTOCOL_SET_SOURCE_NAME_MISSING",QString("协议集“%1”新增来源缺少 groupName。").arg(protocol.value("protocolSetName").toString()));
      require(!filename.trimmed().isEmpty(),"PROTOCOL_SET_SOURCE_FILENAME_MISSING",QString("协议集“%1”新增来源缺少 originalFilename。").arg(protocol.value("protocolSetName").toString()));
      sources.append(QJsonObject{{"sourceId",id},{"groupName",groupName},{"originalFilename",filename},{"channel",channel},{"protocol",embedded}});
      addedProtocolSourceId=id;
    }else {
      validateProtocolSetForSourceMutation(protocol);
      require(selected>=0,"SOURCE_NOT_FOUND","协议集中未找到指定来源。");auto source=sources[selected].toObject();
      if(method=="tm.protocolSet.remove"){
        for(const auto& view:protocol.value("displayViews").toArray())
          for(const auto& ref:view.toObject().value("telemetry").toArray())
            require(ref.toObject().value("sourceId")!=sourceId,"SOURCE_IN_USE","协议集显示页面仍引用此来源，请先移除引用。");
        sources.removeAt(selected);
      }
      else {
        if(method=="tm.protocolSet.rename")source["groupName"]=p.value("name");
        else if(method=="tm.protocolSet.channel")source["channel"]=p.value("channel");
        else if(method=="tm.protocolSet.replace"||method=="tm.protocolSet.reimport") {
          auto embedded=p.value("source").toObject().value("protocol").toObject();
          if(p.contains("sourceResourceId")){
            QString filename;embedded=readOrdinaryProtocolSource(scope,p.value("sourceResourceId").toString(),&filename);source["originalFilename"]=filename;
          }else{
            const QString filename=QFileInfo(p.value("source").toObject().value("originalFilename").toString()).fileName();
            if(!filename.isEmpty())source["originalFilename"]=filename;
          }
          require(!embedded.isEmpty(),"SOURCE_PROTOCOL_MISSING",QString("协议集“%1”的来源“%2”缺少 protocol 对象。").arg(protocol.value("protocolSetName").toString(),source.value("groupName").toString()));
          require(embedded.value("documentType")!="vtm.protocol-set","SOURCE_IS_PROTOCOL_SET",QString("协议集“%1”的来源“%2”不能替换为另一个协议集。").arg(protocol.value("protocolSetName").toString(),source.value("groupName").toString()));
          if(embedded.value("protocolName").toString().trimmed().isEmpty())embedded["protocolName"]=source.value("originalFilename").toString();
          QVector<TelemetryDefinition> replacementDefinitions;QJsonObject replacementMetadata;
          try{parseProtocol(embedded,&replacementDefinitions,&replacementMetadata,false);}
          catch(const RuntimeError& error){throw RuntimeError("SOURCE_PROTOCOL_INVALID",QString("协议集“%1”的来源“%2”替换协议无效：%3").arg(protocol.value("protocolSetName").toString(),source.value("groupName").toString(),error.message));}
          source["protocol"]=ProtocolJsonCodec::storageObject(embedded);
        }else throw RuntimeError("METHOD_NOT_FOUND","未实现的协议集操作。");sources[selected]=source;
      }
    }
    protocol["sources"]=sources;
    if(p.value("dryRun").toBool()){require(p.value("version").toString()==fileVersion(d.path)&&p.value("version").toString()==d.version,"VERSION_CONFLICT","协议集已经改变，请重新审查。");QVector<TelemetryDefinition> defs;QJsonObject metadata;parseProtocol(protocol,&defs,&metadata,true);QJsonObject result{{"status","OK"},{"valid",true},{"protocol",compactProtocol(protocol)},{"total",defs.size()},{"version",d.version},{"resourceId",d.resourceId},{"sourceVersion",sourceVersion}};if(!addedProtocolSourceId.isEmpty())result["addedProtocolSourceId"]=addedProtocolSourceId;return result;}
    auto next=p;next.remove("protocolSourceId");next["resourceId"]=rid;next["protocol"]=protocol;auto result=call("tm.protocol.update",next);if(!addedProtocolSourceId.isEmpty())result["addedProtocolSourceId"]=addedProtocolSourceId;return result;
  }
  if(method=="tm.protocol.list") {
    const auto all=scope.enumerate({"json","xml","lzp","docx","xls","xlsx"},p.value("sourceId").toString(),qint64(p.value("deadlineUtcMs").toDouble()),p.value("relativeDirectory").toString(),"tm_protocol");
    QHash<QString,QJsonObject> owners;
    for(const auto& value:scope.sources) {
      const auto owner=value.toObject();
      owners.insert(owner.value("id").toString(),owner);
    }
    QList<QJsonObject> filtered;
    for(const auto& value:all) {
      auto item=value.toObject();
      if(p.value("protocolSetsOnly").toBool()){
        const auto file=item.value("path").toString();
        try{
          QJsonParseError parseError;
          const auto document=QJsonDocument::fromJson(readBounded(file,64*1024*1024),&parseError);
          if(parseError.error!=QJsonParseError::NoError||!document.isObject())continue;
          const auto protocol=document.object();
          if(protocol.value("documentType")!="vtm.protocol-set"||!protocol.value("sources").isArray())continue;
        }catch(const RuntimeError& error){
          if(error.code=="REQUEST_CANCELLED"||error.code=="REQUEST_TIMEOUT")throw;
          continue;
        }
      }
      const auto relative=QDir(scope.rootPath).relativeFilePath(item.value("path").toString());
      if(relative.compare(".vtsuite",Qt::CaseInsensitive)==0||relative.startsWith(".vtsuite/",Qt::CaseInsensitive))continue;
      const auto owner=owners.value(item.value("sourceId").toString());
      const auto category=owner.value("category").toString();
      if(p.contains("category")&&p.value("category")!=QJsonValue(category))continue;
      const auto displayName=owner.value("displayName").toString();
      item["displayName"]=owner.value("type")=="file"&&!displayName.isEmpty()?QJsonValue(displayName):item.value("name");
      item["category"]=category;
      filtered.append(item);
    }
    std::sort(filtered.begin(),filtered.end(),[](const auto& left,const auto& right){
      return left.value("path").toString()<right.value("path").toString();
    });
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(200),PageLimit);
    const int total=filtered.size();
    QJsonObject result{{"status","OK"},{"items",QJsonArray{}},{"total",total},{"offset",offset},{"limit",limit},{"activeResourceId",m.active}};
    RpcPageBudget budget(result);
    QJsonArray items;
    for(int index=offset;index<total&&items.size()<limit;++index)if(!budget.append(items,filtered[index]))break;
    result["items"]=items;
    result["nextOffset"]=offset<total-items.size()?QJsonValue(offset+items.size()):QJsonValue(QJsonValue::Null);
    return result;
  }
  if(method=="tm.formula.preview"){QHash<QString,double> variables;const auto obj=p.value("variables").toObject();for(auto it=obj.begin();it!=obj.end();++it)variables[it.key()]=it.value().toDouble();double result;QString error;require(m.formulas.evaluatePreview(p.value("expression").toString(),variables,&result,&error),"FORMULA_INVALID",error);return {{"status","OK"},{"value",number(result)}};}
  if(method=="tm.protocol.validate"){
    QString error;QVector<TelemetryDefinition> definitions;QJsonObject metadata;QJsonArray issues;
    auto candidate=p.value("protocol").toObject();
    bool candidateReady=true;
    try{
      if(candidate.isEmpty()&&p.contains("resourceId")){
        const auto d=readDocument(scope,p.value("resourceId").toString());
        require(p.value("version").toString()==d.version,"VERSION_CONFLICT","协议已改变，请重新加载。");
        candidate=patchedProtocol(d.protocol,p);
      }
    }catch(const RuntimeError& e){
      candidateReady=false;
      issues.append(QJsonObject{{"severity","error"},{"code",e.code},{"message",e.message}});
    }
    if(candidateReady){
      issues=protocolIssues(candidate);
      try{
        parseProtocol(candidate,&definitions,&metadata,true);
      }catch(const RuntimeError& e){
        bool hasDetailedError=false;
        for(const QJsonValue& value:issues)
          hasDetailedError=hasDetailedError||protocolIssueSeverity(value.toObject())==QStringLiteral("error");
        if(!hasDetailedError)
          issues.append(QJsonObject{{"severity","error"},{"code",e.code},{"message",e.message}});
      }
    }
    int errorTotal=0,warningTotal=0;
    for(int index=0;index<issues.size();++index){auto issue=normalizeProtocolIssue(issues.at(index).toObject());if(p.contains("resourceId"))issue.insert(QStringLiteral("resourceId"),p.value("resourceId"));if(p.contains("version"))issue.insert(QStringLiteral("protocolVersion"),p.value("version"));if(p.contains("protocolSourceId")&&!issue.contains("sourceId"))issue.insert(QStringLiteral("sourceId"),p.value("protocolSourceId"));if(protocolIssueSeverity(issue)==QStringLiteral("error"))++errorTotal;else if(protocolIssueSeverity(issue)==QStringLiteral("warning"))++warningTotal;issues.replace(index,issue);}
    const bool valid=errorTotal==0;
    const QString filter=p.value("issueSeverity").toString(QStringLiteral("all")).toLower();
    require(filter==QStringLiteral("error")||filter==QStringLiteral("warning")||filter==QStringLiteral("all"),
      "INVALID_ARGUMENT","问题筛选级别必须为 error、warning 或 all。");
    const auto filtered=filterProtocolIssues(issues,filter,p.value("issueQuery").toString());
    QJsonObject result{{"status","OK"},{"valid",valid},{"issueTotal",issues.size()},
      {"errorTotal",errorTotal},{"warningTotal",warningTotal},{"total",definitions.size()},
      {"issueSeverity",filter},{"issueQuery",p.value("issueQuery").toString()}};
    pageProtocolIssues(filtered,p.value("issueOffset").toInt(),p.value("issueLimit").toInt(100),&result);
    return result;
  }
  if(method=="tm.protocol.open"||method=="tm.protocol.describe"||method=="tm.protocol.snapshot"){
    if(method=="tm.protocol.open"){auto loaded=readDocument(scope,p.value("resourceId").toString());require(!p.value("requireProtocolSet").toBool()||loaded.protocol.value("documentType")=="vtm.protocol-set","PROTOCOL_SET_REQUIRED","这是单份协议，请在型号库把它添加为协议集来源，再加载协议集。");const auto response=documentJson(loaded,p);activate(m,loaded);const auto id=loaded.resourceId;m.documents[id]=std::move(loaded);return response;}if(p.value("saved").toBool()){
      const auto rid=p.value("resourceId").toString(m.active);
      return documentJson(readDocument(scope,rid),p);
    }
    auto& d=document(m,scope,p.value("resourceId").toString());return documentJson(d,p);
  }
  if(method=="tm.protocol.create"||method=="tm.protocol.update"||method=="tm.protocol.patch"){
    const auto rid=p.value("resourceId").toString();std::optional<Document> previous;QJsonObject protocol=p.value("protocol").toObject();
    if(!rid.isEmpty()){previous=readDocument(scope,rid);const auto version=p.value("version").toString(p.value("baseVersion").toString());require(!version.isEmpty()&&version==fileVersion(previous->path)&&version==previous->version,"VERSION_CONFLICT","协议已改变，请重新加载后审查修改。");if(method=="tm.protocol.patch"){
      const bool wholeSetSaveAs = p.value("saveTo").isObject() && previous->protocol.value("documentType") == "vtm.protocol-set"
        && p.value("protocolSourceId").toString().isEmpty() && p.value("changes").toArray().isEmpty() && p.value("metadata").toObject().isEmpty();
      protocol=wholeSetSaveAs ? previous->protocol : patchedProtocol(previous->protocol,p);
    }}
    auto destination=p.value("saveTo").toObject();QString target=destination.isEmpty()&&previous?previous->path:scope.destination(destination.value("sourceId").toString(),destination.value("relativePath").toString());
    const auto destinationVersion = previous && target == previous->path ? previous->version
        : targetVersion(target, p.value("overwrite").toBool(), p.value("expectedTargetVersion").toString());
    QVector<TelemetryDefinition> definitions;QJsonObject metadata;parseProtocol(protocol,&definitions,&metadata,true);protocol=ProtocolJsonCodec::storageObject(protocol);
    if((p.value("activate").toBool()||(previous&&m.active==previous->resourceId))&&!definitions.isEmpty()){UdpTelemetrySource candidate;UdpTelemetrySource::Config config;config.dynamicsEnabled=false;QString error;require(candidate.configure(config,definitions,&error,metadata.value("telemetryModel").toObject(),metadata),"DECODER_CONFIGURATION_FAILED",error);}
    require(QFileInfo(target).suffix().compare("json",Qt::CaseInsensitive)==0
        || (previous&&previous->formalJson&&destination.isEmpty()),
      "FORMAT_CONVERSION_REQUIRED","规范协议请保存为 JSON 文件。");
    const auto targetPath=QDir::cleanPath(QFileInfo(target).absoluteFilePath());
    if(!destination.isEmpty()&&previous)
      require(QDir::cleanPath(QFileInfo(previous->path).absoluteFilePath()).compare(targetPath,Qt::CaseInsensitive)!=0,
        "SAME_PROTOCOL_DESTINATION","另存位置与原协议相同，请选择其他文件名。");
    const bool activeTarget=!m.active.isEmpty()&&QDir::cleanPath(QFileInfo(m.documents.at(m.active).path).absoluteFilePath()).compare(targetPath,Qt::CaseInsensitive)==0;
    require(method!="tm.protocol.create"||!activeTarget||p.value("activate").toBool(),"ACTIVE_PROTOCOL_TARGET","新协议不能覆盖当前已加载协议，请选择其他文件名。");
    const bool busy=receiving(m)||bool(m.recording);
    require(!p.value("activate").toBool()||!busy,"RECEIVER_RUNNING","请先停止接收和记录，再主动切换协议。");
    if(activeTarget&&!definitions.isEmpty()){
      UdpTelemetrySource candidate;UdpTelemetrySource::Config config;config.dynamicsEnabled=false;QString error;
      require(candidate.configure(config,definitions,&error,metadata.value("telemetryModel").toObject(),metadata),"DECODER_CONFIGURATION_FAILED",error);
    }
    const auto writtenVersion = commitProtocol(target, ProtocolJsonCodec::toReadableJson(protocol), destinationVersion, "FILE_EXISTS");
    const auto targetId=destination.isEmpty()?rid:ResourceScope::id(destination.value("sourceId").toString(),destination.value("relativePath").toString());
    Document d;d.resourceId=targetId;d.path=target;d.version=writtenVersion;d.protocol=protocol;d.metadata=metadata;d.definitions=definitions;d.formalJson=true;
    if(activeTarget&&busy){
      m.savedProtocol.publish(d.path,d.version);
      auto result=documentJson(d,p);
      result["activeVersion"]=m.documents.at(m.active).version;
      result["savedVersion"]=d.version;
      result["pendingApply"]=d.version!=m.documents.at(m.active).version;
      return result;
    }
    if(activeTarget||p.value("activate").toBool())activate(m,d);
    for(auto it=m.documents.begin();it!=m.documents.end();)
      if(it->first!=targetId&&it->first!=m.active&&QDir::cleanPath(QFileInfo(it->second.path).absoluteFilePath()).compare(targetPath,Qt::CaseInsensitive)==0)it=m.documents.erase(it);else ++it;
    m.documents[targetId]=std::move(d);return documentJson(m.documents.at(targetId),p);
  }
  if(method=="tm.protocol.export"){
    // An export launched from the file tree addresses the saved version. Do
    // not replace a live decoder's older snapshot during an active recording.
    const auto rid=p.value("resourceId").toString(m.active);
    std::optional<Document> saved;
    const bool packetWorkbook=!p.value("packetId").toString().isEmpty()
      && p.value("saveTo").toObject().value("relativePath").toString().endsWith(".xlsx",Qt::CaseInsensitive);
    if(packetWorkbook && !packetExporter)packetExporter=std::make_unique<PacketWorkbookExporter>();
    if(p.value("saved").toBool())saved=packetWorkbook ? packetExporter->saved(scope,rid) : readDocument(scope,rid);
    const auto& d=saved ? *saved : document(m,scope,rid);
    if(p.contains("version"))
      require(p.value("version")==d.version,"VERSION_CONFLICT","协议已改变，请重新选择导出内容。");
    const auto dest=p.value("saveTo").toObject();
    const auto target=scope.destination(dest.value("sourceId").toString(),dest.value("relativePath").toString());
    const bool relative = p.contains("exportByteDelta");
    const bool absolute = p.contains("exportEdsByteOffset");
    require(!(relative && absolute), "INVALID_EXPORT_OFFSET", "请只指定一种导出偏移。");
    const bool offsetRequested = relative || absolute;
    const int requested = p.value(relative ? "exportByteDelta" : "exportEdsByteOffset").toInt(65536);
    if (offsetRequested)
      require(requested >= -65535 && requested <= 65535, "INVALID_EXPORT_OFFSET",
              QStringLiteral("位置偏移须为 −65535 至 65535 之间的整数字节数。"));
    if(offsetRequested||!p.value("protocolSourceId").toString().isEmpty()||!p.value("packetId").toString().isEmpty())
      require(!QFileInfo::exists(target)||QFileInfo(target)!=QFileInfo(d.path),
              "INVALID_DESTINATION","请另选文件名，导出不能覆盖原协议。");
    const auto destinationVersion = targetVersion(target, p.value("overwrite").toBool(), p.value("expectedTargetVersion").toString());
    require(p.value("overwrite").toBool()||!QFileInfo::exists(target),"FILE_EXISTS","导出目标已存在，需要确认覆盖。");
    QString error;
    auto protocol=d.protocol;auto definitions=d.definitions;auto metadata=d.metadata;const auto sid=p.value("protocolSourceId").toString();if(!sid.isEmpty()){bool found=false;for(const auto& s:protocol.value("sources").toArray())if(s.toObject().value("sourceId")==sid){protocol=s.toObject().value("protocol").toObject();found=true;break;}require(found,"SOURCE_NOT_FOUND","协议集中未找到该来源。");parseProtocol(protocol,&definitions,&metadata,true);}
    const auto packetId=p.value("packetId").toString();
    if(!packetId.isEmpty()){
      require(protocol.value("documentType")!="vtm.protocol-set","SOURCE_REQUIRED","请先选择要导出的分包所属来源。");
      auto model=protocol.value("telemetryModel").toObject();
      QJsonArray packets;
      QString name;
      for(const auto& value:model.value("packets").toArray()){
        const auto packet=value.toObject();
        if(packet.value("id")==packetId){packets.append(packet);name=packet.value("name").toString();}
      }
      require(packets.size()==1,"PACKET_NOT_FOUND","协议中不存在指定分包。");
      QJsonArray telemetry;
      for(const auto& value:protocol.value("telemetry").toArray()){
        auto field=value.toObject();
        const auto all=field.value("packetBindings").toArray();
        QJsonArray bindings;
        for(const auto& binding:all)if(binding.toObject().value("packetId")==packetId)bindings.append(binding);
        if(bindings.isEmpty()&&!(all.isEmpty()&&!name.isEmpty()&&field.value("subsystem")==name))continue;
        if(!bindings.isEmpty())field["packetBindings"]=bindings;
        telemetry.append(field);
      }
      require(!telemetry.isEmpty(),"PACKET_EMPTY","所选分包没有可独立导出的遥测。");
      // Keep hidden XLSX metadata self-contained. Unrelated packet routes,
      // conditions and display layouts must not travel with a single packet.
      const auto packet=packets.first().toObject();
      QJsonArray templates;
      for(const auto& value:model.value("templates").toArray())
        if(value.toObject().value("id")==packet.value("templateId"))templates.append(value);
      model["templates"]=templates;
      model["packets"]=packets;
      protocol["telemetryModel"]=model;
      protocol["telemetry"]=telemetry;
      protocol["packetOrder"]=QJsonArray{name.isEmpty()?packetId:name};
      for(const auto& key:{"telemetryIdPacketSequences","telemetryIdPacketSuffixes"}){
        auto map=protocol.value(key).toObject();
        if(map.contains(name))protocol[key]=QJsonObject{{name,map.value(name)}};
        else protocol.remove(key);
      }
      if(protocol.value("telemetryIdDefaultPacket")!=name)protocol.remove("telemetryIdDefaultPacket");
      protocol.remove("displayViews");
      QJsonObject conditions;
      const auto originalConditions=protocol.value("conditionDefinitions").toObject();
      const auto keepCondition=[&](const QJsonObject& object){
        const auto id=object.value("conditionRef").toString();
        if(originalConditions.contains(id))conditions[id]=originalConditions.value(id);
      };
      keepCondition(packet);
      for(const auto& field:telemetry)keepCondition(field.toObject());
      if(conditions.isEmpty())protocol.remove("conditionDefinitions");
      else protocol["conditionDefinitions"]=conditions;
    }
    // Apply after extraction so unrelated packet fields cannot block a
    // single-packet export. Reparse before opening any output file.
    const bool shift = absolute || (relative && requested != 0);
    if (shift) applyExportOffset(protocol, requested, relative);
    if (shift || !packetId.isEmpty()) parseProtocol(protocol,&definitions,&metadata,true);
    if (!packetId.isEmpty()) {
      FormulaEngine formulas;QStringList errors;
      require(formulas.configure(definitions,&errors),"PACKET_DEPENDENCY_REQUIRED",errors.join('\n'));
      for(const auto& value:protocolIssues(protocol))
        require(value.toObject().value("severity")!="error","PACKET_DEPENDENCY_REQUIRED",value.toObject().value("message").toString());
    }
    const auto extension=QFileInfo(target).suffix().toLower();
    if(extension=="xml") {
      require(protocol.value("documentType")!="vtm.protocol-set","FORMAT_UNSUPPORTED","完整协议集请导出 JSON；XML 请单独导出来源。");
      const auto format=p.value("xmlFormat").toString("satellite");
      require(format=="satellite"||format=="telemetryProtocol","FORMAT_UNSUPPORTED","未知遥测 XML 格式。");
      const auto save = format=="telemetryProtocol" ? XmlProtocolCodec::saveToFile : XmlProtocolCodec::saveSatelliteToFile;
      commitProtocolExport(target, destinationVersion, "FILE_EXISTS", [&](const QString& staged) {
        require(save(staged,definitions,metadata.value("protocolId").toString(),metadata.value("protocolName").toString(),&error,metadata),"EXPORT_FAILED",error);
      });
    }
    else if(extension=="docx"||extension=="xls"||extension=="xlsx"){require(protocol.value("documentType")!="vtm.protocol-set","FORMAT_UNSUPPORTED","完整协议集请导出 JSON；文档格式请单独导出来源。");bridgeExport(ProtocolJsonCodec::storageObject(protocol),definitions,target,stateDirectory,packetWorkbook ? packetExporter.get() : nullptr, destinationVersion);}
    else {require(extension=="json","FORMAT_UNSUPPORTED","遥测协议导出支持 JSON、XML、XLSX、DOCX 和 XLS。");commitProtocol(target,ProtocolJsonCodec::toReadableJson(ProtocolJsonCodec::storageObject(protocol)),destinationVersion,"FILE_EXISTS");}
    return {{"status","OK"},{"file",fileMetadata(target)},{"resourceId",ResourceScope::id(dest.value("sourceId").toString(),dest.value("relativePath").toString())}};
  }
  if(method=="tm.telemetry.search"||method=="tm.telemetry.describe"){
    auto& d=document(m,scope,p.value("resourceId").toString());
    const SearchMatcher search(p.value("query").toString());
    const auto ref=p.value("reference").toObject();
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(100),PageLimit);
    QJsonObject result{{"status","OK"},{"resourceId",d.resourceId},{"version",d.version},{"items",QJsonArray{}},{"offset",offset},{"limit",limit}};
    RpcPageBudget budget(result);
    QJsonArray items;int total=0;bool full=false;
    for(int i=0;i<d.definitions.size();++i){
      const auto& f=d.definitions[i];
      if(!ref.isEmpty()&&!matches(f,ref,d.metadata))continue;
      const auto visibleId=identity(f,p.value("sourceId").toString(ref.value("sourceId").toString()),p.value("packetId").toString(ref.value("packetId").toString()),d.metadata).value("telemetryId").toString();
      if (!search({f.id, visibleId, f.originalId, f.name, f.sourceSymbol})) continue;
      const QJsonObject filter{{"telemetryId",visibleId},{"sourceId",p.value("sourceId")},{"packetId",p.value("packetId")}};
      if(!matches(f,filter,d.metadata))continue;
      if(total>=offset&&!full&&items.size()<limit){
        const auto publicIdentity=identity(f,p.value("sourceId").toString(ref.value("sourceId").toString()),p.value("packetId").toString(ref.value("packetId").toString()),d.metadata);
        auto item=publicDefinition(f,d.metadata,publicIdentity);
        item["index"]=i;
        full=!budget.append(items,item);
      }
      ++total;
    }
    result["items"]=items;
    result["total"]=total;
    result["nextOffset"]=offset<total-items.size()?QJsonValue(offset+items.size()):QJsonValue(QJsonValue::Null);
    return result;
  }
  if(method=="tm.telemetry.values"){
    require(!m.active.isEmpty(),"PROTOCOL_REQUIRED","请先激活遥测协议。");
    require(isActiveDocument(m,scope,p.value("resourceId").toString()),"PROTOCOL_NOT_ACTIVE","请求的协议不是当前生效协议。");
    const auto refs=p.value("references").toArray();
    require(refs.size()<=PageLimit,"PAGE_LIMIT","一次最多读取 1000 个遥测。");
    const auto knownValues=p.value("knownValues").toArray();
    const auto version=m.documents.at(m.active).version;
    const int total=refs.isEmpty()?m.store.size():refs.size();
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(refs.isEmpty()?200:PageLimit),PageLimit);
    QJsonObject result{{"status","OK"},{"items",QJsonArray{}},{"total",m.store.size()},{"protocolVersion",version},{"offset",offset},{"limit",limit}};
    RpcPageBudget budget(result);
    QJsonArray items;
    int nextIndex=offset;
    for(;nextIndex<total&&items.size()<limit;++nextIndex){
      QJsonObject item;
      const auto& activeDocument=m.documents.at(m.active);
      if(refs.isEmpty())item=valueJson(m.store,nextIndex,version,{},activeDocument.metadata);
      else {
        const auto ref=refs[nextIndex].toObject();
        const QString sourceId=ref.value("sourceId").toString();
        const QString telemetryId=runtimeProtocolId(activeDocument.metadata,sourceId,ref.value("telemetryId").toString(),"telemetryIds");
        int definitionIndex=m.store.indexForId(telemetryId);
        if(definitionIndex<0&&telemetryId!=ref.value("telemetryId").toString())definitionIndex=m.store.indexForId(ref.value("telemetryId").toString());
        if(definitionIndex>=0&&matches(m.store.definition(definitionIndex),ref,activeDocument.metadata))item=valueJson(m.store,definitionIndex,version,ref,activeDocument.metadata);
        if(item.isEmpty())item={{"identity",ref},{"hasData",false},{"quality","REFERENCE_INVALID"},{"rawValue",QJsonValue(QJsonValue::Null)},{"engineeringValue",QJsonValue(QJsonValue::Null)}};
      }
      if(nextIndex<knownValues.size()){
        const auto known=knownValues[nextIndex].toObject();
        const bool unchanged=known.value("identity")==item.value("identity")
          &&known.value("updateSequence")==item.value("updateSequence")
          &&known.value("quality")==item.value("quality")
          &&known.value("hasData")==item.value("hasData")
          &&known.value("streamEpoch")==item.value("streamEpoch");
        if(unchanged)continue;
      }
      if(!budget.append(items,item))break;
    }
    result["items"]=items;
    result["total"]=refs.isEmpty()?m.store.size():refs.size();
    result["nextOffset"]=nextIndex<total?QJsonValue(nextIndex):QJsonValue(QJsonValue::Null);
    return result;
  }
  if(method=="tm.samples.read"){
    require(!m.active.isEmpty(),"PROTOCOL_REQUIRED","请先激活遥测协议。");
    require(isActiveDocument(m,scope,p.value("resourceId").toString()),"PROTOCOL_NOT_ACTIVE","请求的协议不是当前生效协议。");
    const auto& document=m.documents.at(m.active);
    const auto refs=p.value("references").toArray();require(refs.size()<=PageLimit,"PAGE_LIMIT","一次最多筛选 1000 个遥测引用。");
    const QString epoch=p.value("epoch").toString();const QString cursor=p.value("cursor").toString();quint64 after=0;bool cursorValid=cursor.isEmpty(),cursorEpochMismatch=false;
    if(!cursor.isEmpty()){
      const int separator=cursor.lastIndexOf(':');bool ok=false;
      if(separator>0){if(cursor.left(separator)==m.sampleEpoch){after=cursor.mid(separator+1).toULongLong(&ok);cursorValid=ok;}else{cursorEpochMismatch=true;cursorValid=true;}}
    }
    require(cursor.isEmpty()||cursorValid,"INVALID_CURSOR","实时样本游标格式无效，请重新读取。");
    const auto cursorFor = [&](quint64 sequence) { return m.sampleEpoch + ":" + QString::number(sequence); };
    const quint64 oldestSequence = m.realtimeSamples.empty() ? m.sampleSequence : m.realtimeSamples.front().sequence;
    const QString oldest = cursorFor(oldestSequence), newest = cursorFor(m.sampleSequence);
    const bool gap=cursorEpochMismatch||(!epoch.isEmpty()&&epoch!=m.sampleEpoch)||(cursorValid&&after+1<oldestSequence);
    if(gap)after=oldestSequence?oldestSequence-1:0;
    const int limit=qBound(1,p.value("limit").toInt(64),128);
    QJsonObject result{{"status","OK"},{"snapshotId",m.sampleEpoch},{"protocolVersion",document.version},{"streamEpoch",m.sampleEpoch},{"items",QJsonArray{}},{"cursor",cursor},{"oldestCursor",oldest},{"newestCursor",newest},{"gap",gap},{"bufferedBytes",double(m.realtimeSampleBytes)},{"bufferedBatches",int(m.realtimeSamples.size())},{"limit",limit}};
    RpcPageBudget budget(result);QJsonArray items;QString next=cursor;
    // Resolve a reference at most once per distinct field on this page.
    QHash<int, QJsonObject> identities;
    quint64 scanned = after;
    for (const auto& sample : m.realtimeSamples) {
      if (sample.sequence <= after) continue;
      QJsonArray selected;
      for (const auto& value : sample.values) {
        const auto& definition = m.store.definition(value.index);
        auto found = identities.constFind(value.index);
        if (found == identities.cend()) {
          const auto id = identity(definition, {}, {}, document.metadata);
          bool include = refs.isEmpty();
          for (const auto& rv : refs) {
            const auto ref = rv.toObject();
            include = true;
            for (const auto key : {"sourceId","packetId","telemetryId"})
              if (!ref.value(key).toString().isEmpty() && ref.value(key) != id.value(key)) { include = false; break; }
            if (include) break;
          }
          found = identities.insert(value.index, include ? id : QJsonObject{});
        }
        if (!found->isEmpty()) selected.append(value.json(definition, found.value()));
      }
      if (!selected.isEmpty() || sample.values.isEmpty()) {
        QJsonObject item{{"batchSequence",QString::number(sample.sequence)},{"timestampNs",QString::number(sample.timestampNs)},
          {"sourceChannel",sample.channel},{"logicalFrameOrdinal",sample.ordinal},{"protocolVersion",document.version},
          {"streamEpoch",m.sampleEpoch},{"samples",selected}};
        if (sample.values.isEmpty()) item["gap"] = true;
        if (!budget.append(items,item)) {
          if (items.isEmpty()) throw RuntimeError("SAMPLE_BATCH_TOO_LARGE","单帧样本超过 IPC 页面上限，请缩小订阅变量范围。");
          break;
        }
      }
      scanned = sample.sequence;
      if (items.size() >= limit) break;
    }
    if (scanned > after) next = cursorFor(scanned);
    result["items"]=items;result["nextCursor"]=scanned>after?QJsonValue(next):QJsonValue(QJsonValue::Null);return result;
  }
  if(method=="tm.decode"){
    auto& d=document(m,scope,p.value("resourceId").toString());require(!d.definitions.isEmpty(),"PROTOCOL_SET_EMPTY","空协议集不能解码报文。");QByteArray bytes;auto hex=p.value("hex").toString();
    if(p.contains("packetResourceId")){const auto file=scope.resolve(p.value("packetResourceId").toString());bytes=readBounded(file,1024*1024);const auto ext=QFileInfo(file).suffix().toLower();if(p.value("packetFormat")=="hex"||ext=="hex"||ext=="txt"){hex=QString::fromUtf8(bytes);bytes.clear();}}
    if(bytes.isEmpty()){hex.remove(QRegularExpression("\\s+"));require(!hex.isEmpty()&&hex.size()%2==0&&QRegularExpression("^[0-9a-fA-F]+$").match(hex).hasMatch(),"INVALID_HEX","报文 HEX 必须由成对十六进制字符组成。");bytes=QByteArray::fromHex(hex.toLatin1());}
    const auto channel=TelemetryProtocolAccess::normalizedChannel(p.value("channel").toString());require(channel.isEmpty()||channel=="onboard"||channel=="dynamics","INVALID_ARGUMENT","接收通道必须为 telemetry/onboard 或 dynamics。");
    const QString configurationId=p.value("configurationId").toString();const auto receiverConfigurations=p.value("scope").toObject().value("receiverConfigurations").toObject();QVector<TelemetryDefinition> channelDefinitions=d.definitions;QVector<int> indices;for(int i=0;i<d.definitions.size();++i)indices.append(i);QJsonObject channelModel=d.metadata.value("telemetryModel").toObject();QStringList channelSources;
    if(!configurationId.isEmpty()){require(channel.isEmpty(),"INVALID_ARGUMENT","带接收通道配置的 decode 不要再传旧 channel 分类。");require(receiverConfigurations.contains(configurationId),"CONFIGURATION_NOT_FOUND","型号中未找到该接收通道。");const auto configuration=receiverConfigurations.value(configurationId).toObject();for(const auto& id:configuration.value("protocolSourceIds").toArray())if(id.isString())channelSources.append(id.toString());if(!channelSources.isEmpty()){QString modelError;channelModel=TelemetryProtocolAccess::modelForSources(d.metadata,channelSources,channelModel,&modelError);require(modelError.isEmpty(),"DECODER_CONFIGURATION_FAILED",modelError);const auto view=TelemetryProtocolAccess::forSources(d.definitions,channelSources);channelDefinitions=view.definitions;indices=view.indices;}else if(!configuration.value("channel").toString().isEmpty()){const auto view=TelemetryProtocolAccess::forChannel(d.definitions,d.metadata,configuration.value("channel").toString());channelDefinitions=view.definitions;indices=view.indices;}}
    LegacyFrameDecoder decoder,mainDecoder,dynamicsDecoder;QString error;
    if(channel.isEmpty()||!configurationId.isEmpty())require(decoder.configure(channelDefinitions,indices,channelModel,&error),"DECODER_CONFIGURATION_FAILED",error);
    if(configurationId.size()&&!channelSources.isEmpty()&&channelSources.size()>1)require(decoder.validateChannelSourceMatches(&error),"ROUTE_CONFLICT",error);
    bool mainAttempted=false,dynamicsAttempted=false,mainReady=false,dynamicsReady=false;QHash<int,QJsonObject> mainIdentities,dynamicsIdentities,resultIdentities;QJsonObject lastRoute;
    const auto channelDecoder=[&](bool dynamics)->LegacyFrameDecoder*{
      if(channel.isEmpty()||!configurationId.isEmpty())return &decoder;auto& attempted=dynamics?dynamicsAttempted:mainAttempted;auto& ready=dynamics?dynamicsReady:mainReady;auto& target=dynamics?dynamicsDecoder:mainDecoder;auto& identities=dynamics?dynamicsIdentities:mainIdentities;
      if(!attempted){attempted=true;const auto view=TelemetryProtocolAccess::forChannel(d.definitions,d.metadata,dynamics?"dynamics":"onboard");if(!view.definitions.isEmpty()){require(target.configure(view.definitions,view.indices,d.metadata.value("telemetryModel").toObject(),&error),"DECODER_CONFIGURATION_FAILED",error);ready=true;for(int i=0;i<view.definitions.size();++i)identities[view.indices[i]]=identity(view.definitions[i],{}, {},d.metadata);}}
      return ready?&target:nullptr;
    };
    TelemetryStore store;require(store.initialize(d.definitions,&error),"PROTOCOL_INVALID",error);FormulaEngine formulas;QStringList errors;require(formulas.configure(d.definitions,&errors),"FORMULA_INVALID",errors.join('\n'));
    ProtocolDatagramFraming framing;framing.configure(d.metadata.value("telemetryModel").toObject());const bool dynamics=channel=="dynamics";const auto ns=p.value("timestampNs").isString()?p.value("timestampNs").toString().toLongLong():nowNs();QVector<TelemetryBatch> batches;QSet<int> changed;int ordinal=0,updates=0;QJsonArray routes;
    routeTelemetryDatagram(bytes,dynamics,framing,[&](const QByteArray& frame,bool logicalDynamics,bool canonical,bool report){
      const int frameOrdinal=++ordinal;
      auto* selected=channelDecoder(logicalDynamics);if(!selected){if(report)errors.append("当前协议集在所选通道中没有可解码定义。");return false;}TelemetryBatch batch;QString reason;if(!selected->decodePacket(frame,ns,&batch,&reason,canonical)){if(report)errors.append(reason);return false;}lastRoute=selected->lastRouteSelection();
      batch.timestampNs=ns;batch.batchSequence=batches.size()+1;batch.logicalFrameOrdinal=frameOrdinal;batch.decodeGeneration=m.generation;batch.sourceChannel=logicalDynamics?"dynamics":"main";batch.observation={"offline",configurationId.isEmpty() ? "offline/" + batch.sourceChannel : "offline/config/" + configurationId,"GROUND_RECEIVE_UTC",0};
      store.applyBatch(batch);QSet<int> localChanged;for(const auto& update:batch.updates){localChanged.insert(update.telemetryIndex);changed.insert(update.telemetryIndex);if(!channel.isEmpty())resultIdentities[update.telemetryIndex]=(logicalDynamics?dynamicsIdentities:mainIdentities).value(update.telemetryIndex);}const auto calculated=formulas.evaluateChanged(&store,localChanged,&errors);for(int index:calculated){if(channel.isEmpty()||(logicalDynamics?dynamicsIdentities:mainIdentities).contains(index)){changed.insert(index);if(!channel.isEmpty())resultIdentities[index]=(logicalDynamics?dynamicsIdentities:mainIdentities).value(index);}}updates+=batch.updates.size();batches.append(batch);routes.append(lastRoute);return true;
    });
    if(batches.isEmpty()&&!errors.isEmpty())throw RuntimeError("DECODE_FAILED",errors.join('\n'),QJsonObject{{"errors",QJsonArray::fromStringList(errors)},{"logicalFrames",ordinal},{"channel",!configurationId.isEmpty()?configurationId:channel}});
    const int offset=qMax(0,p.value("offset").toInt()),limit=qBound(1,p.value("limit").toInt(200),PageLimit);
    QJsonObject result{{"status","OK"},{"items",QJsonArray{}},{"total",changed.size()},{"offset",offset},{"limit",limit},
      {"decoded",updates},{"logicalFrames",batches.size()},{"route",lastRoute},{"routes",routes},{"errors",QJsonArray::fromStringList(errors)},{"applied",p.value("apply").toBool()}};
    RpcPageBudget budget(result);
    QJsonArray items;auto order=changed.values();std::sort(order.begin(),order.end());
    for(int i=offset;i<order.size()&&items.size()<limit;++i)
      if(!budget.append(items,valueJson(store,order[i],d.version,resultIdentities.value(order[i]))))break;
    result["items"]=items;
    result["nextOffset"]=offset<order.size()-items.size()?QJsonValue(offset+items.size()):QJsonValue(QJsonValue::Null);
    if(p.value("apply").toBool()){require(!m.active.isEmpty()&&samePhysicalDocument(d,m.documents.at(m.active)),"PROTOCOL_NOT_ACTIVE","注入报文必须使用当前生效协议。");require(!receiving(m),"RECEIVER_RUNNING","离线注入前请停止实时接收。");recordRaw(m,bytes,"offline",!configurationId.isEmpty()?configurationId:dynamics?"dynamics":"main",ns);for(auto batch:batches){batch.rawRecord=m.rawToken;apply(m,batch);}if(m.observations&&m.rawToken.isValid())m.observations->packetProcessed(m.rawToken,m.generation);}
    return result;
  }
  if(method=="tm.source.list")return {{"status","OK"},{"items",p.value("scope").toObject().value("receiverConfigurations")}};
  if(method=="tm.source.interfaces") {
    QJsonArray interfaces;
    auto entries=QNetworkInterface::allInterfaces();
    std::sort(entries.begin(),entries.end(),[](const QNetworkInterface& left,const QNetworkInterface& right){
      const auto leftName=left.humanReadableName().isEmpty()?left.name():left.humanReadableName();
      const auto rightName=right.humanReadableName().isEmpty()?right.name():right.humanReadableName();
      const auto compared=QString::localeAwareCompare(leftName,rightName);
      return compared==0?left.name()<right.name():compared<0;
    });
    for(const auto& iface:entries){
      QJsonArray addresses;
      for(const auto& entry:iface.addressEntries())
        if(entry.ip().protocol()==QAbstractSocket::IPv4Protocol)
          addresses.append(QJsonObject{{"address",entry.ip().toString()},{"prefixLength",entry.prefixLength()}});
      if(addresses.isEmpty())continue;
      const auto flags=iface.flags();
      bool hasUsableIpv4=false;
      for(const auto& entry:iface.addressEntries())
        hasUsableIpv4=hasUsableIpv4||entry.ip().protocol()==QAbstractSocket::IPv4Protocol;
      const auto humanName=iface.humanReadableName().trimmed();
      interfaces.append(QJsonObject{{"id",iface.name()},{"name",humanName.isEmpty()?iface.name():humanName},
        {"interfaceName",iface.name()},{"addresses",addresses},{"up",flags.testFlag(QNetworkInterface::IsUp)},
        {"running",flags.testFlag(QNetworkInterface::IsRunning)},{"available",hasUsableIpv4
          &&flags.testFlag(QNetworkInterface::IsUp)&&flags.testFlag(QNetworkInterface::IsRunning)},
        {"loopback",flags.testFlag(QNetworkInterface::IsLoopBack)}});
    }
    return {{"status","OK"},{"interfaces",interfaces}};
  }
  if(method=="tm.source.validate"){
    auto configuration=p.value("configuration").toObject();const auto id=p.value("configurationId").toString();require(!id.isEmpty()&&configuration.value("id").toString()==id,"CONFIGURATION_INVALID","接收通道 ID 无效。");
    const auto address=QHostAddress(configuration.value("listenAddress").toString(configuration.value("bindAddress").toString("0.0.0.0")));require(!address.isNull(),"CONFIGURATION_INVALID","监听地址无效。");
    const int port=configuration.value("port").toInt();require(port>=1&&port<=65535,"CONFIGURATION_INVALID","接收端口必须为 1 到 65535。");
    const QString selectedInterface=configuration.value("interfaceName").toString(configuration.value("interfaceAddress").toString()).trimmed();
    QString canonicalInterface;
    if(!selectedInterface.isEmpty()){
      const QHostAddress legacyAddress(selectedInterface);
      bool found=false;
      for(const auto& iface:QNetworkInterface::allInterfaces()){
        bool hasUsableIpv4=false;
        for(const auto& entry:iface.addressEntries())hasUsableIpv4=hasUsableIpv4||entry.ip().protocol()==QAbstractSocket::IPv4Protocol;
        if(iface.name()==selectedInterface){canonicalInterface=iface.name();found=hasUsableIpv4&&iface.flags().testFlag(QNetworkInterface::IsUp)&&iface.flags().testFlag(QNetworkInterface::IsRunning);break;}
        if(!legacyAddress.isNull())for(const auto& entry:iface.addressEntries())if(entry.ip()==legacyAddress){canonicalInterface=iface.name();found=hasUsableIpv4&&iface.flags().testFlag(QNetworkInterface::IsUp)&&iface.flags().testFlag(QNetworkInterface::IsRunning);break;}
        if(!canonicalInterface.isEmpty())break;
      }
      require(found,"NETWORK_INTERFACE_UNAVAILABLE",QString("网络接口“%1”不存在、未连接或不可用；请选择可用网卡或自动选择。").arg(selectedInterface));
    }
    if(!configuration.value("multicastGroup").toString().isEmpty()){const QHostAddress group(configuration.value("multicastGroup").toString());require(!group.isNull()&&group.protocol()==QAbstractSocket::IPv4Protocol&&group.isMulticast(),"CONFIGURATION_INVALID","组播地址必须是 IPv4 组播地址。");}
    configuration["interfaceName"]=canonicalInterface;
    const auto resourceId=configuration.value("protocolResourceId").toString();if(resourceId.isEmpty()&&!configuration.contains("legacyChannel"))return {{"status","OK"},{"configurationId",id},{"interfaceName",canonicalInterface},{"validated",true}};
    auto& d=document(m,scope,resourceId);require(d.protocol.value("documentType")=="vtm.protocol-set","PROTOCOL_SET_REQUIRED","接收通道只能绑定正式协议集。");require(!d.definitions.isEmpty(),"PROTOCOL_SET_EMPTY","空协议集可以保存和管理来源，但不能配置接收通道。");
    UdpTelemetrySource::Config candidate;candidate.configurationId=id;UdpTelemetrySource::Channel channel;channel.id=id;channel.name=configuration.value("name").toString(id);channel.legacyChannel=configuration.value("legacyChannel").toString();channel.listenAddress=QHostAddress(configuration.value("listenAddress").toString("0.0.0.0"));channel.port=0;channel.enabled=true;channel.shareAddress=configuration.value("shareAddress").toBool(true);channel.networkInterfaceName=configuration.value("interfaceName").toString();for(const auto& value:configuration.value("protocolSourceIds").toArray())if(value.isString())channel.protocolSourceIds.append(value.toString());const auto group=configuration.value("multicastGroup").toString();if(!group.isEmpty())channel.multicastGroup=QHostAddress(group);candidate.channels.append(channel);candidate.mainEnabled=true;candidate.dynamicsEnabled=false;candidate.port=0;candidate.dynamicsPort=0;
    UdpTelemetrySource validator;QString error;require(validator.configure(candidate,d.definitions,&error,d.metadata.value("telemetryModel").toObject(),d.metadata),"DECODER_CONFIGURATION_FAILED",error);return {{"status","OK"},{"configurationId",id},{"interfaceName",canonicalInterface},{"sourceCount",channel.protocolSourceIds.size()},{"validated",true}};
  }
  if(method=="tm.source.start"){
    require(m.active.isEmpty()||!m.documents.at(m.active).definitions.isEmpty(),"PROTOCOL_SET_EMPTY","空协议集不能启动遥测接收。");
    require(m.source&&!m.active.isEmpty(),"PROTOCOL_REQUIRED","请先激活遥测协议。");require(isActiveDocument(m,scope,p.value("resourceId").toString()),"PROTOCOL_NOT_ACTIVE","请求的协议不是当前生效协议。");auto configs=p.value("scope").toObject().value("receiverConfigurations").toObject();const auto id=p.value("configurationId").toString();require(configs.contains(id),"CONFIGURATION_NOT_FOUND","请选择型号中已登记的遥测接收通道。");const auto c=configs.value(id).toObject();require(c.value("enabled").toBool(true),"CONFIGURATION_DISABLED","该遥测接收通道已禁用。");if(!c.value("protocolResourceId").toString().isEmpty())require(isActiveDocument(m,scope,c.value("protocolResourceId").toString()),"PROTOCOL_BINDING_MISMATCH","当前激活的协议集与接收通道绑定不一致。");UdpTelemetrySource::Config config;config.configurationId=id;UdpTelemetrySource::Channel channel;channel.id=id;channel.name=c.value("name").toString(id);channel.legacyChannel=c.value("channel").toString();channel.listenAddress=QHostAddress(c.value("listenAddress").toString(c.value("bindAddress").toString("0.0.0.0")));require(!channel.listenAddress.isNull(),"CONFIGURATION_INVALID","监听地址无效。");const int port=c.value("port").toInt();require(port>=1&&port<=65535,"CONFIGURATION_INVALID","接收端口必须为 1 到 65535。");channel.port=quint16(port);channel.enabled=true;channel.shareAddress=c.value("shareAddress").toBool(true);for(const auto& source:c.value("protocolSourceIds").toArray())if(source.isString())channel.protocolSourceIds.append(source.toString());channel.networkInterfaceName=c.value("interfaceName").toString(c.value("interfaceAddress").toString());config.channels.append(channel);config.mainEnabled=true;config.dynamicsEnabled=false;config.port=channel.port;config.dynamicsPort=0;config.listenAddress=channel.listenAddress;config.shareAddress=channel.shareAddress;config.networkInterfaceName=channel.networkInterfaceName;
    if(!config.networkInterfaceName.isEmpty()){
      const QHostAddress interfaceAddress(config.networkInterfaceName);bool found=false;
      for(const auto& iface:QNetworkInterface::allInterfaces()){
        bool hasIpv4=false;for(const auto& entry:iface.addressEntries())hasIpv4=hasIpv4||entry.ip().protocol()==QAbstractSocket::IPv4Protocol;
        bool addressMatches=iface.name()==config.networkInterfaceName;
        if(!addressMatches&&!interfaceAddress.isNull())for(const auto& entry:iface.addressEntries())addressMatches=addressMatches||entry.ip()==interfaceAddress;
        if(!addressMatches)continue;
        require(hasIpv4&&iface.flags().testFlag(QNetworkInterface::IsUp)&&iface.flags().testFlag(QNetworkInterface::IsRunning),"NETWORK_INTERFACE_UNAVAILABLE",QString("网络接口“%1”不存在、未连接或不可用；请选择可用网卡或自动选择。").arg(config.networkInterfaceName));
        config.networkInterfaceName=iface.name();channel.networkInterfaceName=iface.name();found=true;break;
      }
      require(found,"NETWORK_INTERFACE_UNAVAILABLE",QString("网络接口“%1”不存在于当前设备。").arg(config.networkInterfaceName));
    }
    if(!c.value("multicastGroup").toString().isEmpty()){channel.multicastGroup=QHostAddress(c.value("multicastGroup").toString());require(channel.multicastGroup.isMulticast(),"CONFIGURATION_INVALID","组播地址无效。");config.multicastGroup=channel.multicastGroup;}config.channels[0]=channel;if(m.receivers.contains(id)&&m.receivers.at(id)->isRunning())return status(m);
    const auto& active=m.documents.at(m.active);
    std::optional<Document> saved;
    if(!receiving(m)&&fileVersion(active.path)!=active.version){
      require(!m.recording,"RECORDING_RUNNING","请先结束旧版本的记录，再应用已保存协议。");
      saved=readDocument(scope,m.active);
    }
    const auto automaticDestination=p.value("automaticRecordingTo").toObject();
    const auto& nextDocument=saved?*saved:active;
    auto receiver=makeReceiver(m,nextDocument,config);
    std::optional<PreparedRecording> recording;
    if(!m.recording&&!automaticDestination.isEmpty())
      recording=prepareRecording(m,scope,automaticDestination,nextDocument,m.generation+(saved?1:0),HistoryStore::Origin::Automatic);
    // A bind or protocol activation failure can leave a prepared recording
    // without ever transferring it to the model.
    const auto rollback = qScopeGuard([&] {
      if (recording && recording->raw)
        closeRecording(recording->raw, recording->typed, recording->path, true);
    });
    m.lastError.clear();
    receiver->start();
    if (!receiver->isRunning()) {
      reportFault(m, "tm.source.startFailed", QString("遥测接收通道「%1」启动失败。").arg(channel.name),
        m.lastError, {{"configurationId", id}});
      throw RuntimeError("RECEIVER_START_FAILED", m.lastError);
    }
    if(saved){
      activate(m,*saved);
      receiver->setDecodeGeneration(m.generation);
      m.documents[saved->resourceId]=std::move(*saved);
    }
    if(recording){
      m.recordingPath=recording->path;
      m.recording=std::move(recording->raw);
      m.observations=std::move(recording->typed);
      m.automaticRecording=true;
    }
    m.linkHealth.start(id, channel.name);
    m.receivers[id] = std::move(receiver);
    ++m.receiverEpoch;
    m.receiver = c;
    return status(m);
  }
  if (method == "tm.source.stop") {
    const auto id = p.value("configurationId").toString();
    for (auto& [key, receiver] : m.receivers) {
      if ((!id.isEmpty() && key != id) || !receiver->isRunning()) continue;
      receiver->stop();
      ++m.receiverEpoch;
    }
    if (m.automaticRecording && !receiving(m)) return call("tm.recording.stop", p);
    return status(m);
  }
  if(method=="tm.source.raw")return {{"status","OK"},{"hex",QString::fromLatin1(m.lastRaw.toHex().toUpper())},{"channel",m.lastChannel},{"source",m.lastSender},{"receiveTimeNs",QString::number(m.lastReceive)},{"byteCount",m.lastRaw.size()}};
  if(method=="tm.source.captureNext"){require(bool(m.source),"PROTOCOL_REQUIRED","请先打开协议。");const auto dest=p.value("saveTo").toObject();const auto target=scope.destination(dest.value("sourceId").toString(),dest.value("relativePath").toString());require(p.value("overwrite").toBool()||!QFileInfo::exists(target),"FILE_EXISTS","下一帧导出目标已存在。");UdpTelemetrySource* receiver=nullptr;const auto id=p.value("configurationId").toString();for(auto& [key,candidate]:m.receivers)if((id.isEmpty()||key==id)&&candidate->isRunning()){receiver=candidate.get();break;}require(receiver,"RECEIVER_NOT_RUNNING","请先启动要捕获报文的接收器。");QString error;require(receiver->captureNextDecodedFrame(target,&error),"CAPTURE_FAILED",error);return {{"status","OK"},{"path",target}};}
  if(method=="tm.source.captureNextRejected"){
    const auto id=p.value("configurationId").toString();require(!id.isEmpty()&&m.receivers.contains(id)&&m.receivers.at(id)->isRunning(),"RECEIVER_NOT_RUNNING","请先启动要捕获失败报文的接收通道。");
    const auto dest=p.value("saveTo").toObject();const auto target=scope.destination(dest.value("sourceId").toString(),dest.value("relativePath").toString());require(p.value("overwrite").toBool()||!QFileInfo::exists(target),"FILE_EXISTS","失败报文捕获目标已存在。");
    const auto captureId=QUuid::createUuid().toString(QUuid::WithoutBraces);m.captureRequests[captureId]=QJsonObject{{"captureId",captureId},{"configurationId",id},{"channelId",id},{"state","WAITING"},{"path",target}};QString error;
    if(!m.receivers.at(id)->captureNextRejectedDatagram(id,target,&error)){m.captureRequests.remove(captureId);throw RuntimeError("CAPTURE_FAILED",error);}
    return {{"status","OK"},{"captureId",captureId},{"state","WAITING"}};
  }
  if(method=="tm.source.captureStatus"){
    const auto captureId=p.value("captureId").toString();require(m.captureRequests.contains(captureId),"CAPTURE_NOT_FOUND","失败报文捕获请求不存在。");auto capture=m.captureRequests.value(captureId);if(capture.value("state")=="WAITING"){const auto id=capture.value("configurationId").toString();if(m.receivers.contains(id)){const auto latest=m.receivers.at(id)->lastRejectedCapture();if(!latest.isEmpty()&&latest.value("state")!="WAITING"){capture=latest;capture["captureId"]=captureId;capture["configurationId"]=id;m.captureRequests[captureId]=capture;}}}const auto current=m.captureRequests.value(captureId);QJsonObject result=current;result["status"]="OK";result["capture"]=current;return result;
  }
  if(method=="tm.source.captureCancel"){
    const auto captureId=p.value("captureId").toString();require(m.captureRequests.contains(captureId),"CAPTURE_NOT_FOUND","失败报文捕获请求不存在。");auto capture=m.captureRequests.value(captureId);if(capture.value("state")=="WAITING"){const auto id=capture.value("configurationId").toString();if(m.receivers.contains(id))m.receivers.at(id)->cancelRejectedCapture(id);capture["state"]="CANCELLED";m.captureRequests[captureId]=capture;}return {{"status","OK"},{"capture",m.captureRequests.value(captureId)}};
  }
  if(method=="tm.recording.start"){
    require(!m.active.isEmpty(),"PROTOCOL_REQUIRED","请先激活协议。");require(!m.recording,"RECORDING_RUNNING","记录已经启动，请先停止。");
    auto recording=prepareRecording(m,scope,p.value("saveTo").toObject(),m.documents.at(m.active),m.generation,HistoryStore::Origin::Manual);
    m.recordingPath=recording.path;
    m.recording=std::move(recording.raw);
    m.observations=std::move(recording.typed);
    return status(m);
  }
  if (method == "tm.recording.stop") {
    m.stopRecording();
    return status(m);
  }
  throw RuntimeError("METHOD_NOT_FOUND","未实现的遥测业务方法。");
}
PreparedRecording TmWorker::prepareRecording(Model& m,const ResourceScope& scope,const QJsonObject& destination,const Document& d,quint64 generation,HistoryStore::Origin origin){
  auto raw=std::make_unique<HistoryStore>();
  auto typed=std::make_unique<VtmHistory::ObservationRecorder>();
  QString error;
  QString root, session;
  try {
    const auto target = scope.destination(destination.value("sourceId").toString(), destination.value("relativePath").toString());
    root = QFileInfo(target).absolutePath();
    require(raw->start(root,&error,true,origin),"RECORDING_FAILED",error);
    const auto rawStatus=raw->status();
    session=rawStatus.value("session_id").toString(rawStatus.value("sessionId").toString());
    std::shared_ptr<HistoryCurrentProtocol> recordingProtocol;
    if(m.historyProtocol&&m.historyProtocol->isLoaded()&&d.resourceId==m.active
       &&generation==m.generation)recordingProtocol=m.historyProtocol;
    else {
      recordingProtocol=std::make_shared<HistoryCurrentProtocol>();
      recordingProtocol->setCurrent(d.definitions,d.metadata);
    }
    require(recordingProtocol&&recordingProtocol->isLoaded(),"PROTOCOL_REQUIRED","请先激活遥测协议，再启动历史记录。");
    const QString decodeFingerprint=recordingProtocol->decodeFingerprint(recordingProtocol->generation());
    require(typed->start(root,session,decodeFingerprint,d.definitions,generation,&error,
        raw->recordingFileGuard(),std::move(recordingProtocol)),"RECORDING_FAILED",error);
    writeJson(QDir(root).filePath(session+".protocol.json"),ProtocolJsonCodec::storageObject(d.protocol),false);
  } catch (const RuntimeError& error) {
    reportFault(m, "tm.recording.failed", "遥测记录启动失败。", error.message);
    throw;
  }
  QObject::connect(raw.get(),&HistoryStore::rawCommitted,typed.get(),&VtmHistory::ObservationRecorder::rawCommitted,Qt::DirectConnection);
  QObject::connect(raw.get(), &HistoryStore::fault, this, [this, &m](const QString& error) {
    reportFault(m, "tm.recording.failed", "原始遥测报文记录失败。", error);
  });
  QObject::connect(typed.get(), &VtmHistory::ObservationRecorder::failed, this, [this, &m](const QString& error) {
    reportFault(m, "tm.recording.failed", "遥测观测值记录失败。", error);
  });
  return {std::move(raw),std::move(typed),QDir(root).filePath(session+".sqlite")};
}
QJsonObject TmService::recordingContext(const QString& databasePath, const QJsonObject& rawStatus) {
  if (databasePath.isEmpty() || rawStatus.value("state") != "RECORDING") return {};
  QJsonObject context{{"databasePath", databasePath}};
  const auto session = rawStatus.value("session_id").toString(rawStatus.value("sessionId").toString());
  if (!session.isEmpty()) context["recordingId"] = session;
  return context;
}
TmService::TmService(QString state, std::function<void(QJsonObject)> sink, bool communicationEnabled)
  : stateDirectory_(state), worker_(new TmWorker(std::move(state), std::move(sink))),
    communicationEnabled_(communicationEnabled) {
  worker_->moveToThread(&thread_);
  thread_.start();
}
TmService::~TmService(){QMetaObject::invokeMethod(worker_,[this]{delete worker_;worker_=nullptr;},Qt::BlockingQueuedConnection);thread_.quit();thread_.wait();}
QJsonObject TmService::call(const QString& method,const QJsonObject& parameters,
                            const std::shared_ptr<TestingWindow>& window){
  if (method == "tm.source.start" || method == "tm.source.startAll")
    require(communicationEnabled_, "CAPABILITY_DISABLED", "遥测通信已关闭，不能启动接收。");
  QJsonObject result;std::exception_ptr error;const auto cancellation=RequestGuard::cancellation();const auto deadline=RequestGuard::deadline();
  auto onModel=[&](auto operation){QMetaObject::invokeMethod(worker_,[&]{try{RequestGuard guard(cancellation,deadline);RequestGuard::checkpoint();operation();RequestGuard::checkpoint();}catch(...){error=std::current_exception();}},Qt::BlockingQueuedConnection);if(error)std::rethrow_exception(error);};
  if (method == "tm.recording.recover") return recoverRecordings(ResourceScope(parameters));
  if(method.startsWith("tm.history.")){
    RequestGuard guard(cancellation,deadline);ResourceScope scope(parameters);HistoryCallContext context;
    onModel([&]{context=worker_->historyContext(scope.modelId);});
    return history_.call(method,parameters,cancellation,context);
  }
  if(method=="tm.protocol.importValidate"||method=="tm.protocol.importConfirm"){
    RequestGuard guard(cancellation,deadline);RequestGuard::checkpoint();auto p=importArguments(parameters);ImportSnapshot snapshot;onModel([&]{snapshot=worker_->importSnapshot(p);});auto prepared=prepareImportReview(snapshot,p);RequestGuard::checkpoint();onModel([&]{result=worker_->acceptImportReview(snapshot,prepared,p,method=="tm.protocol.importConfirm");});return result;
  }
  std::unique_ptr<ImportedDraft> imported;if(method=="tm.protocol.import"){RequestGuard guard(cancellation,deadline);RequestGuard::checkpoint();imported=std::make_unique<ImportedDraft>(readImportDraft(parameters,stateDirectory_));RequestGuard::checkpoint();}
  onModel([&]{result=imported?worker_->acceptImport(std::move(*imported),parameters):worker_->call(method,parameters,window);});return result;
}
}
