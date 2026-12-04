#include "SimpleHistory.h"
#include "history/HistoryRecordReader.h"
#include "history/HistorySql.h"
#include <QFileInfo>
#include <QMap>
#include <utility>
namespace HistoryIndexedResult {
QJsonObject manifest(const QString& file){return VtmHistory::SimpleHistory::manifest(file);}
QJsonObject resultSample(const TypedSample& sample,const QJsonObject& definition){
    auto columns=definition.value("definitions").toObject();
    if(columns.isEmpty())columns=definition.value("column_definitions").toObject();
    auto value=columns.value(sample.telemetryId).toObject();
    value.insert("id",sample.telemetryId);value.insert("stable_ref",sample.telemetryId);
    value.insert("session",sample.session);value.insert("record_file",sample.recordFile);
    const QString frameId=sample.session+':'+QString::number(sample.sequence)+':'+QString::number(sample.logicalFrame);
    value.insert("logical_frame_id",frameId);value.insert("raw_frame_ref",frameId);
    value.insert("decoder_version",definition.value("decoder_version"));value.insert("bit_width",sample.bitWidth);
    value.insert("sequence",QString::number(sample.sequence));value.insert("logical_frame",sample.logicalFrame);
    value.insert("time_ns",QString::number(sample.timeNs));value.insert("receive_ns",QString::number(sample.receiveNs));
    if(sample.productionNs)value.insert("production_ns",QString::number(*sample.productionNs));
    value.insert("clock_domain",sample.clockDomain);value.insert("time_segment",sample.session+':'+QString::number(sample.segment));
    value.insert("raw_value",sample.rawValue);value.insert("raw_hex",sample.rawHex);
    value.insert("source_hex",QString::fromLatin1(sample.sourceBytes.toHex().toUpper()));
    value.insert("engineering_value",sample.engineeringText);value.insert("enum_text",sample.enumText);
    value.insert("quality",int(sample.quality));value.insert("source",sample.source);value.insert("channel",sample.channel);
    if(sample.runtimeApplicability)value.insert("runtime_applicability",*sample.runtimeApplicability);
    if(sample.runtimeRawBitWidth)value.insert("runtime_raw_bit_width",*sample.runtimeRawBitWidth);
    if(sample.runtimeRawSigned)value.insert("runtime_raw_signed",*sample.runtimeRawSigned);
    return value;
}
ViewportPage viewportPage(const QJsonObject& definition,std::shared_ptr<void> sourceOwner,const QStringList& ids,
    qint64 fromNs,qint64 toNs,const ViewportFrameCursor& after,int pageSize,const std::atomic_bool& cancel){
    return VtmHistory::SimpleHistory::viewportPage(definition,std::move(sourceOwner),ids,fromNs,toNs,after,pageSize,cancel);
}
bool exists(const QString& file){if(!QFileInfo::exists(file))return false;try{return VtmHistory::SimpleHistory::isSimple(manifest(file));}catch(...){return false;}}
QJsonObject create(const QString& file,const QJsonObject& m,const std::atomic_bool& cancel){if(cancel.load())HistorySql::fail("CANCELLED");return VtmHistory::SimpleHistory::writeDescriptor(file,m);}
QVector<SourceWindow> sourceWindows(const QString& file,qint64 from,qint64 to){QVector<SourceWindow> out;const auto m=manifest(file);for(const auto& value:m.value("sources").toArray()){const auto s=value.toObject();out.append({s.value("file").toString(),s.value("record_file").toString(),s.value("session").toString(),"receive",s.value("upper_sequence").toString().toLongLong(),from,to,false});}return out;}
void forEachTypedSample(const QJsonObject& m,std::shared_ptr<void> owner,const QStringList& ids,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,Projection,std::optional<qint64> from,std::optional<qint64> to,TypedReadTimings* timings){
    Q_UNUSED(owner);VtmHistory::SimpleHistory::visit(m,ids,cancel,[&](const auto& o,const auto& v,const auto& d,const auto& source){if(timings)++timings->rows;return visitor(VtmHistory::SimpleHistory::typedSample(o,v,d,source));},from,to);
}
void forEachTypedSample(const QJsonObject& m,const QStringList& ids,const std::atomic_bool& cancel,const std::function<bool(const TypedSample&)>& visitor,Projection p,std::optional<qint64> from,std::optional<qint64> to){forEachTypedSample(m,{},ids,cancel,visitor,p,from,to,nullptr);}
void forEachTypedSample(const QString& file,const QStringList& ids,const std::atomic_bool& cancel,const std::function<bool(const TypedSample&)>& visitor,Projection p,std::optional<qint64> from,std::optional<qint64> to){forEachTypedSample(manifest(file),{},ids,cancel,visitor,p,from,to,nullptr);}
void forEachPlotSample(const QJsonObject& m,std::shared_ptr<void> owner,const QStringList& ids,const std::atomic_bool& cancel,const std::function<bool(const TypedSample&)>& visitor,std::optional<qint64> from,std::optional<qint64> to,bool,TypedReadTimings* timings){forEachTypedSample(m,owner,ids,cancel,visitor,Projection::Plot,from,to,timings);}
QJsonArray page(const QString& file,qint64 after,int limit,bool){return VtmHistory::SimpleHistory::page(file,after,limit);}
QJsonArray samplePage(const QString& file,qint64 after,int limit){return VtmHistory::SimpleHistory::samplePage(file,after,limit);}
void forEachRow(const QString& file,const std::function<bool(const QJsonObject&)>& visitor,bool){VtmHistory::SimpleHistory::forEachRow(file,visitor);}
void forEachSample(const QString& file,const std::function<bool(const QJsonObject&)>& visitor){std::atomic_bool cancel=false;qint64 row=0;VtmHistory::SimpleHistory::visit(manifest(file),{},cancel,[&](const auto& o,const auto& v,const auto& d,const auto& s){auto sample=VtmHistory::SimpleHistory::sampleJson(o,v,d,s);sample.insert("row_id",QString::number(++row));return visitor(sample);});}
qint64 setSampling(const QString& file,const QString& sampling,const std::atomic_bool& cancel){return VtmHistory::SimpleHistory::setSampling(file,sampling,cancel);}
bool replayRuntimeCovered(const QJsonObject& m,qint64,qint64,const std::atomic_bool& cancel,bool){if(cancel.load())HistorySql::fail("CANCELLED");return m.value("state").toString()=="COMPLETED"&&VtmHistory::SimpleHistory::isSimple(m);}
QJsonObject prepareLatestStateIndexes(const QJsonObject&,qint64,qint64,const std::atomic_bool&,const std::function<void(const QJsonObject&)>&){return {{"state","COMPLETED"},{"reason","persistent_observation_index"}};}
QJsonObject preparePhysicalBoundaryIndexes(const QJsonArray&,const std::atomic_bool&,const std::function<void(const QJsonObject&)>&){return {{"state","COMPLETED"},{"reason","raw_record_index"}};}
QVector<LatestStreamBoundary> readRawWindowBoundaryEvents(const QJsonArray& bounds,qint64 from,qint64 to,const std::atomic_bool& cancel,QJsonObject*){
    QVector<LatestStreamBoundary> out;for(const auto& value:bounds){if(cancel.load())HistorySql::fail("CANCELLED");const auto s=value.toObject();HistoryRecordReader reader(s.value("file").toString());const auto upper=s.value("upper_sequence").toString().toLongLong();const auto range=reader.packetRange(from,to,upper);if(!range.packetCount)continue;for(auto seq:{range.firstSequence,range.lastSequence}){const auto p=reader.rawPacket(seq);LatestStreamBoundary b;b.window={s.value("file").toString(),s.value("file").toString(),s.value("session").toString(),"receive",upper,from,to,false};b.source=p.source;b.channel=p.channel;b.clockDomain=p.source+'|'+p.channel;b.timeNs=p.receiveNs;b.sequence=p.sequence;b.rawBoundary=true;b.rawReceiveNs=p.receiveNs;b.rawSequence=p.sequence;out.append(b);}}return out;
}
QVector<LatestStreamBoundary> readRawBoundaryEvents(const QJsonArray& b,qint64 f,qint64 t,const std::atomic_bool& c,QJsonObject* d){return readRawWindowBoundaryEvents(b,f,t,c,d);}
LatestState readLatestState(const QString& file,qint64 from,qint64 to,const QString&,const QJsonArray& bounds,const std::atomic_bool& cancel,const QStringList& ids,QJsonArray*){
    LatestState result;QHash<QString,TypedSample> latest;forEachTypedSample(file,ids,cancel,[&](const auto& sample){const auto key=sample.session+QChar(0x1f)+sample.telemetryId+QChar(0x1f)+sample.source+QChar(0x1f)+sample.channel;auto i=latest.constFind(key);if(i==latest.cend()||std::tie(sample.timeNs,sample.sequence,sample.logicalFrame)>std::tie(i->timeNs,i->sequence,i->logicalFrame))latest.insert(key,sample);return true;},Projection::Replay,from,to);for(const auto& s:latest)result.samples.append({s,{}});result.boundaries=readRawBoundaryEvents(bounds,from,to,cancel);return result;
}
QString typedColumns(Projection,bool){HistorySql::fail("旧sample表SQL路径已停用。");return {};}
bool runtimePayloadColumns(QSqlDatabase&,const QString&){return false;}
TypedSample typedSample(const QSqlQuery&,const SourceWindow&,Projection){HistorySql::fail("旧sample表SQL路径已停用。");return {};}
}
