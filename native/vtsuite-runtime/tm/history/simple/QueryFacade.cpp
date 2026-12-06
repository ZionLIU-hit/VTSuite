#include "SimpleHistory.h"
#include "history/HistoryResult.h"
#include "history/HistoryRecordReader.h"
#include "history/HistorySql.h"
#include <QDir>

QString HistoryQuery::cacheDecoderVersion(){return "persistent-observations-v1";}
int HistoryQuery::cacheSamplePayloadVersion(){return 1;}
QJsonArray HistoryQuery::captureRecordingBounds(const HistoryQueryRequest& r,QJsonObject* diagnostics){auto bounds=VtmHistory::SimpleHistory::recordingBounds(r);if(diagnostics)*diagnostics={{"recordings",bounds.size()}};return bounds;}
bool HistoryQuery::hasPackets(const QString& root,qint64 from,qint64 to){HistoryQueryRequest r;r.root=root;r.fromNs=from;r.toNs=to;return !captureRecordingBounds(r).isEmpty();}
QJsonObject HistoryQuery::run(const HistoryQueryRequest& r,const QString& file,const std::atomic_bool& cancel,
    std::function<void(qint64)> progress,std::function<void(const QJsonObject&)> firstPage,
    std::function<void(const QJsonObject&)> diagnostics,HistoryQueryPlanCache* reusable,
    std::function<void(const QString&)> ready,ImagePlotDataReady image){
    Q_UNUSED(reusable);return VtmHistory::SimpleHistory::run(r,file,cancel,progress,diagnostics,ready,image,nullptr,firstPage);
}
QJsonArray HistoryQuery::page(const QString& file,qint64 after,int limit){return VtmHistory::SimpleHistory::samplePage(file,after,limit);}
void HistoryQuery::forEachResultRow(const QString& file,const std::function<bool(const QJsonObject&)>& visitor){VtmHistory::SimpleHistory::forEachRow(file,visitor);}
QJsonObject HistoryQuery::rawPacket(const QString& root,const QString& session,qint64 sequence,const QString& record){
    const QString path=record.isEmpty()?QDir(root).filePath(session+".sqlite"):record;HistoryRecordReader reader(path);if(reader.sessionId()!=session)HistorySql::fail("原始记录session不匹配。");const auto packet=reader.rawPacket(sequence);
    return {{"session",session},{"sequence",QString::number(packet.sequence)},{"receive_ns",QString::number(packet.receiveNs)},{"source",packet.source},{"channel",packet.channel},{"byteCount",qint64(packet.raw.size())},{"datagram_hex",QString::fromLatin1(packet.raw.toHex(' '))}};
}
void HistoryQuery::exportCsv(const QString& file,const QString& directory,const QJsonObject& metadata,const std::atomic_bool& cancel){QStringList ids;for(const auto& id:metadata.value("ids").toArray())ids.append(id.toString());QDir().mkpath(directory);HistoryResult::exportFile(file,QDir(directory).filePath("history.csv"),ids,"both",false,cancel);}
HistoryRawImageResult HistoryQuery::runRawImage(const HistoryQueryRequest&,const std::atomic_bool&,std::function<void(const QJsonObject&)>,const QString&,ImagePlotDataReady){HistorySql::fail("旧 raw image 查询实验已退出；离线采集可运行 history_simple_native_capture 的 A 或 B1 候选。");return {};}
void HistoryQuery::forEachRawImageSample(const HistoryRawImageResult&,const std::function<bool(const QJsonObject&)>&){HistorySql::fail("旧raw image快照不再是完整样本来源。");}
