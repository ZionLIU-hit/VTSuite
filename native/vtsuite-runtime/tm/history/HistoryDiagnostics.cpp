#include "core/TelemetryProtocolAccess.h"
#include "HistoryDiagnostics.h"
#include "HistoryStore.h"
#include "HistoryQuery.h"
#include "HistoryResult.h"
#include "HistorySql.h"
#include "RawPacketCodec.h"
#include "ProtocolJsonCodec.h"
#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QSaveFile>
#include <QElapsedTimer>
#include <QThread>
using namespace HistorySql;
namespace {
void write(const QString& path,const QByteArray& bytes){QSaveFile file(path);if(!file.open(QIODevice::WriteOnly)||file.write(bytes)!=bytes.size()||!file.commit())fail(file.errorString());}

QJsonObject syntheticTelemetryModel()
{
    const QJsonObject apid{{QStringLiteral("id"),QStringLiteral("apid")},
        {QStringLiteral("startBit"),0},{QStringLiteral("width"),16},
        {QStringLiteral("byteOrder"),QStringLiteral("BigEndian")}};
    const QJsonObject packetTemplate{{QStringLiteral("id"),QStringLiteral("synthetic-template")},
        {QStringLiteral("fields"),QJsonArray{apid}},
        {QStringLiteral("payload"),QJsonObject{{QStringLiteral("offsetBit"),16}}}};
    const QJsonObject packet{{QStringLiteral("id"),QStringLiteral("synthetic-packet")},
        {QStringLiteral("name"),QStringLiteral("synthetic-packet")},
        {QStringLiteral("templateId"),QStringLiteral("synthetic-template")},
        {QStringLiteral("match"),QJsonArray{QJsonObject{
            {QStringLiteral("fieldId"),QStringLiteral("apid")},{QStringLiteral("value"),0x0610}}}}};
    return {{QStringLiteral("schemaVersion"),QStringLiteral("1.0")},
        {QStringLiteral("offsetBase"),QStringLiteral("payload_start")},
        {QStringLiteral("templates"),QJsonArray{packetTemplate}},
        {QStringLiteral("packets"),QJsonArray{packet}}};
}

QByteArray syntheticPacket(int index)
{
    // A real routable frame: APID 0x0610 followed by three independent fields.
    QByteArray raw=QByteArray::fromHex("0610");
    for(int field=0;field<3;++field)raw.append(char((index+field)%251));
    return raw;
}
}
QJsonObject HistoryDiagnostics::run(const QString& output,int packets) {
    if(packets<1||packets>100000)fail(QStringLiteral("packets 必须在 1–100000。"));
    if(QFileInfo::exists(output))fail(QStringLiteral("离线测试输出目录必须尚不存在，避免覆盖已有数据。"));
    if(!QDir().mkpath(output))fail(QStringLiteral("无法创建测试目录。"));
    const auto root=QDir(output).filePath("synthetic-history");
    const auto model=syntheticTelemetryModel();
    const QJsonObject metadata{{QStringLiteral("schemaVersion"),QStringLiteral("1.0")},
        {QStringLiteral("protocolName"),QStringLiteral("Offline history diagnostic")},
        {QStringLiteral("telemetryModel"),model}};
    QVector<TelemetryDefinition> definitions;QStringList ids;
    for(int i=0;i<3;++i){TelemetryDefinition d;d.id=QStringLiteral("synthetic_%1").arg(i);d.name=d.id;d.subsystem=QStringLiteral("synthetic-packet");d.dataType=TelemetryDataType::UInt8;d.bitWidth=8;d.streamPosition=i;d.declaredLength=1;d.elementLength=1;d.scale=0.25;definitions.append(d);ids.append(d.id);}
    const auto protocol=ProtocolJsonCodec::toJsonObject(definitions,metadata);
    write(QDir(output).filePath("synthetic-protocol.json"),QJsonDocument(protocol).toJson());
    HistoryStore store;QString error;if(!store.start(root,&error))fail(error);
    QElapsedTimer timer;timer.start();
    while(store.status().value("state").toString()=="STARTING"&&timer.elapsed()<10000)QThread::msleep(5);
    if(store.status().value("state").toString()!="RECORDING")fail(store.status().value("error").toString());
    timer.restart();const qint64 base=1700000000000000000LL;
    for(int i=0;i<packets;++i){const QByteArray raw=syntheticPacket(i);
        if(!store.append(raw,QStringLiteral("synthetic-source"),"main",base+i*1000000LL))fail(store.status().value("error").toString());}
    store.stop();const auto status=store.status();const auto writeMs=timer.elapsed();
    const auto files=QDir(root).entryList({"*.sqlite"},QDir::Files);if(files.size()!=1)fail(QStringLiteral("会话文件数不符。"));
    bool structure=false,content=true;int count=0;
    {Connection c(QDir(root).filePath(files[0]),true);auto check=sql(c.db,"PRAGMA integrity_check");structure=check.next()&&check.value(0).toString()=="ok";check.finish();
      auto rows=sql(c.db,"SELECT seq,receive_ns,raw,raw_length FROM packet ORDER BY seq");while(rows.next()){
        QByteArray expected=QByteArray::fromHex("0610");
        for(int field=0;field<3;++field)expected.append(char((count+field)%251));
        content=content&&rows.value(0).toInt()==count+1&&rows.value(1).toLongLong()==base+count*1000000LL&&RawPacketCodec::decode(rows.value(2).toByteArray(),rows.value(3).toLongLong(),4)==expected;++count;}}
    HistoryQueryRequest request;request.currentProtocol=std::make_shared<HistoryCurrentProtocol>();request.currentProtocol->setCurrent(definitions,metadata);request.protocolGeneration=request.currentProtocol->generation();request.root=root;request.observationRoot=QDir(output).filePath("observations");request.ids=ids;request.fromNs=base;request.toNs=base+packets*1000000LL;
    std::atomic_bool cancel{false};const auto resultPath=QDir(output).filePath("query-result.sqlite");
    const auto query=HistoryQuery::run(request,resultPath,cancel);
    HistoryQuery::exportCsv(resultPath,QDir(output).filePath("csv"),query,cancel);
    HistoryResult::exportFile(resultPath,QDir(output).filePath("wide-results.csv"),ids,"both",false,cancel,false,true);
    HistoryResult::exportFile(resultPath,QDir(output).filePath("wide-results.xlsx"),ids,"both",true,cancel,false,true);
    const bool pass=structure&&content&&count==packets&&query.value("samples").toString().toLongLong()==packets*3LL;
    QJsonObject summary{{"schema_version",1},{"state",pass?"PASS":"FAIL"},{"test_kind","current_protocol_storage_and_query_microtest"},
      {"definitions",3},{"physical_fields_per_packet",3},{"input_packets",packets},{"verified_packets",count},
      {"integrity_check",structure?"ok":"failed"},{"byte_sequence_match",content},{"write_and_drain_ms",QString::number(writeMs)},
      {"recording",status},{"query",query},{"cache_condition","warm OS cache"},
      {"not_validated",QJsonArray{"real UDP load","GUI latency","power loss","disk full","plots","DOCX","laboratory devices"}}};
    write(QDir(output).filePath("summary.json"),QJsonDocument(summary).toJson());
    const QString report=QStringLiteral("# VTM 本地历史数据库离线测试\n\n结果：%1\n\n类型：存储直灌与当前协议查询微测试；不是 UDP/GUI/真实设备证明。\n\n当前协议定义 3 个，每包有效字段 3 个，输入 %2 包；逐包原文与顺序核对 %3。\n\nSQLite integrity_check：%4。写入及排空 %5 ms，历史查询 %6 ms，返回 %7 样本。\n\n使用 WAL + synchronous=FULL；热 OS 缓存。真正断电、磁盘满、实验室设备、绘图及 DOCX 未验证。\n")
      .arg(pass?"PASS":"FAIL").arg(packets).arg(count).arg(structure?"ok":"failed").arg(writeMs).arg(query.value("elapsed_ms").toString(),query.value("samples").toString());
    write(QDir(output).filePath("report.md"),report.toUtf8());
    write(QDir(output).filePath("report.html"),("<!doctype html><meta charset=\"utf-8\"><title>VTM 历史测试</title><pre>"+report.toHtmlEscaped()+"</pre>").toUtf8());
    return summary;
}
