#include "SimpleHistory.h"
#include "history/HistorySql.h"
#include <QFileInfo>
struct HistoryPlotGapAccumulator::State {QString session;};
HistoryPlotGapAccumulator::HistoryPlotGapAccumulator(QString session):state_(std::make_shared<State>()){state_->session=std::move(session);}
void HistoryPlotGapAccumulator::observe(qint64,const QString&,const QString&){}
bool HistoryPlotGapAccumulator::streamCalibrated(const QString&,const QString&)const{return false;}
void HistoryPlotGapAccumulator::setLastObservation(qint64,const QString&,const QString&){}
QJsonArray HistoryPlotGapAccumulator::finish(){return {};}
std::shared_ptr<const HistoryQueryDataHandle> HistoryPlotDataReader::open(const QString& file,std::shared_ptr<void> owner,quint64 generation,bool locked,const QString& root){
    auto result=std::const_pointer_cast<HistoryQueryDataHandle>(openManifest(file,VtmHistory::SimpleHistory::manifest(file),owner,locked,root));result->protocolGeneration=generation?generation:result->protocolGeneration;return result;
}
std::shared_ptr<const HistoryQueryDataHandle> HistoryPlotDataReader::openManifest(const QString& file,const QJsonObject& manifest,std::shared_ptr<void> owner,bool locked,const QString& root){
    if(!VtmHistory::SimpleHistory::isSimple(manifest))HistorySql::fail("旧历史结果缓存已退出正式读取路径，请重新查询原始记录。");
    auto handle=std::make_shared<HistoryQueryDataHandle>();handle->resultFile=file;handle->manifest=manifest;handle->owner=owner;handle->timeBasis=manifest.value("time_basis").toString("receive");handle->fromNs=manifest.value("from_ns").toString().toLongLong();handle->toNs=manifest.value("to_ns").toString().toLongLong();handle->protocolGeneration=manifest.value("protocol_generation").toString().toULongLong();handle->queryLockHeld=locked;handle->queryLockRoot=root;
    for(const auto& id:manifest.value("ids").toArray())handle->telemetryIds.append(id.toString());return handle;
}
std::shared_ptr<const VtmPlot::PlotDataSet> HistoryPlotDataReader::read(const std::shared_ptr<const HistoryQueryDataHandle>& h,const QStringList& ids,const std::atomic_bool& c,HistoryPlotReadTimings* t){HistoryPlotWindowRequest r;r.ids=ids.isEmpty()?h->telemetryIds:ids;r.fromNs=h->fromNs;r.toNs=h->toNs;return readWindow(h,r,c,t);}
std::shared_ptr<const VtmPlot::PlotDataSet> HistoryPlotDataReader::readWindow(const std::shared_ptr<const HistoryQueryDataHandle>& h,const HistoryPlotWindowRequest& r,const std::atomic_bool& c,HistoryPlotReadTimings* t){return VtmHistory::SimpleHistory::plot(h,r,c,t);}
std::shared_ptr<const VtmPlot::PlotDataSet> HistoryPlotDataReader::readNearestWindow(const std::shared_ptr<const HistoryQueryDataHandle>& h,const QStringList& ids,qint64 time,quint64 generation,const QVector<VtmPlot::TimeGap>&,const std::atomic_bool& c,HistoryPlotReadTimings* t){return VtmHistory::SimpleHistory::nearest(h,ids,time,generation,c,t);}
std::shared_ptr<const VtmPlot::PlotDataSet> HistoryPlotDataReader::readReferenceWindow(
    const std::shared_ptr<const HistoryQueryDataHandle>& handle,const QStringList& ids,
    qint64 target,quint64 generation,const std::atomic_bool& cancel,HistoryPlotReadTimings* timings)
{
    return VtmHistory::SimpleHistory::nearest(handle,ids,target,generation,cancel,timings,true);
}
QString HistoryPlotDataReader::windowRequestKey(const HistoryPlotWindowRequest& request){QStringList entries;const auto add=[&](QStringList ids,qint64 from,qint64 to,VtmPlot::Type type,const QHash<QString,QString>& modes,bool continuity,bool transitions){ids.removeDuplicates();ids.sort();for(const auto& id:ids)entries.append(QStringList{QString::number(from),QString::number(to),id,modes.value(id,request.valueMode),QString::number(int(type)),QString::number(continuity),QString::number(transitions)}.join(QChar(0x1f)));};if(request.panels.isEmpty())add(request.ids,request.fromNs,request.toNs,request.plotType,{},request.preserveContinuity,request.preserveTransitions);else for(const auto& p:request.panels)add(p.ids.isEmpty()?request.ids:p.ids,p.hasTimeRange?p.fromNs:request.fromNs,p.hasTimeRange?p.toNs:request.toNs,p.plotType,p.valueModes,p.preserveContinuity,p.preserveTransitions);entries.sort();return entries.join(QChar(0x1d));}
std::shared_ptr<const VtmPlot::PlotDataSet> HistoryPlotDataReader::fromWindowSamples(const std::shared_ptr<const HistoryQueryDataHandle>&,const HistoryPlotWindowRequest&,const QHash<QString,QVector<HistoryIndexedResult::TypedSample>>&,const QVector<VtmPlot::TimeGap>&,const std::atomic_bool&,HistoryPlotReadTimings*){HistorySql::fail("旧全量TypedSample绘图入口已停用。");return {};}
void HistoryPlotDataReader::appendSamples(VtmPlot::PlotDataSet& data,QVector<TelemetryPlotSample>&& samples,const std::atomic_bool& cancel){for(auto& sample:samples){if(cancel.load())HistorySql::fail("CANCELLED");data.samples[sample.telemetryId].append(std::move(sample));}}
void HistoryPlotDataReader::finalizeSampleOrder(VtmPlot::PlotDataSet& data,const std::atomic_bool& cancel,qint64* elapsed){QElapsedTimer timer;timer.start();for(auto i=data.samples.begin();i!=data.samples.end();++i){if(cancel.load())HistorySql::fail("CANCELLED");std::stable_sort(i->begin(),i->end(),[](const auto& a,const auto& b){return std::tie(a.receiveTimestampNs,a.physicalSequence,a.logicalFrame,a.observationOrdinal)<std::tie(b.receiveTimestampNs,b.physicalSequence,b.logicalFrame,b.observationOrdinal);});}if(elapsed)*elapsed=timer.elapsed();}
bool HistoryPlotDataReader::persistPlotDataSnapshot(const std::shared_ptr<const HistoryQueryDataHandle>&,const VtmPlot::PlotDataSet&,const std::atomic_bool&,qint64* elapsed,qint64* bytes,QString* reason){if(elapsed)*elapsed=0;if(bytes)*bytes=0;if(reason)*reason="持久图像快照已移除。";return false;}
std::shared_ptr<const VtmPlot::PlotDataSet> HistoryPlotDataReader::cachedPlotData(const std::shared_ptr<const HistoryQueryDataHandle>&,const QStringList&,quint64){return {};}
void HistoryPlotDataReader::rememberPlotData(const std::shared_ptr<const HistoryQueryDataHandle>&,const QStringList&,std::shared_ptr<const VtmPlot::PlotDataSet>,quint64){}
void HistoryPlotDataReader::publishContinuityGaps(QSqlDatabase&,const QString&,const QString&,qint64,const QJsonArray&){}
QJsonArray HistoryPlotDataReader::gapsForWindow(const QString&,const QString&,qint64,const QVector<HistoryPlotGapObservation>&,qint64,qint64,const std::atomic_bool&,bool* complete,HistoryPlotGapTimings*,QJsonArray*,bool,bool,QVector<HistoryPlotGapProof>*){if(complete)*complete=false;return {};}
void HistoryPlotDataReader::persistGapProofs(const QVector<HistoryPlotGapProof>&,const std::atomic_bool&,QSqlDatabase*){}
bool HistoryPlotDataReader::queryWindowGapEvidenceMatches(const QJsonObject& m){return VtmHistory::SimpleHistory::isSimple(m);}
