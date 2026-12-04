#include "HistoryResult.h"
#include "HistoryCacheCoordinator.h"
#include "HistoryIndexedResult.h"
#include "HistoryPlotDataReader.h"
#include "HistoryQuery.h"
#include "HistorySql.h"
#include "simple/SimpleHistory.h"
#include <QDateTime>
#include <QFile>
#include <QJsonDocument>
#include <QSaveFile>
#include <QTemporaryDir>
#include <QXmlStreamWriter>
#include <QDataStream>
#include <QSet>
#include <QMap>
#include <memory>
#include <limits>
using namespace HistorySql;
namespace {
void cancelled(const std::atomic_bool& flag) { if(flag.load()) fail("CANCELLED"); }
qint64 floorSecond(qint64 ns) { const auto q=ns/1000000000LL; return ns<0 && ns%1000000000LL ? q-1:q; }
QString field(const QJsonObject& sample,const QString& name) {
    if(name=="decoded") {
        if(sample.contains("quality")) {
            const auto quality=DataQuality(sample.value("quality").toInt());
            if(quality==DataQuality::ParseError)return QStringLiteral("解析失败");
            if(quality==DataQuality::Invalid)return QStringLiteral("无效");
        }
        if(!sample.value("enum_text").toString().isEmpty()) return sample.value("enum_text").toString();
        if(sample.value("has_enum").toBool()) return QStringLiteral("未定义状态 (%1)").arg(sample.value("raw_value").toString());
        return sample.value("engineering_value").toString();
    }
    return sample.value("raw_value").toString();
}
QString quote(QString s) { s.replace('"',QStringLiteral("\"\"")); return '"'+s+'"'; }
void write(QIODevice& out,const QByteArray& data) { if(out.write(data)!=data.size()) fail(out.errorString()); }
// ZIP's required CRC is format bookkeeping; no separate checksum artifacts.
quint32 crc(QFile& file,const std::atomic_bool& cancel) {
    quint32 c=0xffffffffU;
    while(!file.atEnd()) { cancelled(cancel); auto data=file.read(65536); if(data.isEmpty() && file.error()!=QFile::NoError) fail(file.errorString());
        for(unsigned char b:data) { c^=b; for(int k=0;k<8;++k)c=(c>>1)^((c&1)?0xedb88320U:0); }
    } file.seek(0); return c^0xffffffffU;
}
struct ZipEntry { QByteArray name; quint32 crc,size,offset; };
void zipFiles(QSaveFile& out,const QList<QPair<QString,QString>>& files,const std::atomic_bool& cancel) {
    QList<ZipEntry> entries; QDataStream s(&out); s.setByteOrder(QDataStream::LittleEndian);
    for(const auto& pair:files) { cancelled(cancel); QFile f(pair.second); if(!f.open(QIODevice::ReadOnly))fail(f.errorString());
        if(f.size()>std::numeric_limits<quint32>::max() || out.pos()>std::numeric_limits<quint32>::max())fail("XLSX 超过 ZIP32 容量，请缩小查询范围。");
        ZipEntry e{pair.first.toUtf8(),crc(f,cancel),quint32(f.size()),quint32(out.pos())};
        s<<quint32(0x04034b50)<<quint16(20)<<quint16(0x800)<<quint16(0)<<quint16(0)<<quint16(0)<<e.crc<<e.size<<e.size<<quint16(e.name.size())<<quint16(0);
        write(out,e.name); while(!f.atEnd()) { cancelled(cancel); write(out,f.read(65536)); } entries.append(e);
    }
    if(out.pos()>std::numeric_limits<quint32>::max())fail("XLSX 超过 ZIP32 容量。");
    quint32 start=quint32(out.pos());
    for(const auto& e:entries) { s<<quint32(0x02014b50)<<quint16(20)<<quint16(20)<<quint16(0x800)<<quint16(0)<<quint16(0)<<quint16(0)<<e.crc<<e.size<<e.size<<quint16(e.name.size())<<quint16(0)<<quint16(0)<<quint16(0)<<quint16(0)<<quint32(0)<<e.offset;write(out,e.name); }
    const quint32 size=quint32(out.pos())-start;
    s<<quint32(0x06054b50)<<quint16(0)<<quint16(0)<<quint16(entries.size())<<quint16(entries.size())<<size<<start<<quint16(0);
    if(s.status()!=QDataStream::Ok)fail(out.errorString());
}
QJsonObject physicalDisplaySample(QJsonObject sample) {
    // Formal decoder caches carry an internal calculation slot. UI/export raw
    // represents a physical observation, not that private runtime slot.
    if(sample.value("is_derived").toBool()&&!sample.value("is_derived_bit_field").toBool()
        &&(!sample.contains("runtime_raw_bit_width")||sample.value("runtime_raw_bit_width").toInt()==0)) {
        sample.insert("runtime_raw_value",sample.value("raw_value"));sample.insert("raw_value",QString{});sample.insert("raw_hex",QString{});
    }
    return sample;
}
QJsonObject physicalDisplayRow(QJsonObject row) {
    auto cells=row.value("cells").toObject();for(auto it=cells.begin();it!=cells.end();++it)it.value()=physicalDisplaySample(it.value().toObject());row.insert("cells",cells);return row;
}
bool isCompact(const QString& file) {
    return HistoryIndexedResult::exists(file)&&HistoryIndexedResult::manifest(file).value("compact_raw_image").toBool();
}
void forCompactSamples(const QString& file,const std::function<bool(const QJsonObject&)>& visitor) {
    std::atomic_bool cancel{false};auto handle=HistoryPlotDataReader::open(file);
    auto data=HistoryPlotDataReader::cachedPlotData(handle,handle->telemetryIds);
    if(!data)data=HistoryPlotDataReader::read(handle,handle->telemetryIds,cancel);
    HistoryQuery::forEachRawImageSample({data,handle->manifest},visitor);
}
void forCompactRows(const QString& file,const std::function<bool(const QJsonObject&)>& visitor,bool raw=false) {
    QString lastFrame;QJsonObject row,cells;bool keep=true;qint64 rowNumber=0;
    const auto visitRaw=[&](const std::function<bool(const QJsonObject&)>& accept) {
        lastFrame.clear();row={};cells={};keep=true;rowNumber=0;
        const auto flush=[&]{if(cells.isEmpty()||!keep)return;row.insert("cells",cells);row.insert("row_id",QString::number(++rowNumber));keep=accept(row);};
        forCompactSamples(file,[&](const QJsonObject& sample) {
            const auto frame=sample.value("session").toString()+'|'+sample.value("sequence").toString()+'|'+QString::number(sample.value("logical_frame").toInt());
            const auto id=sample.value("id").toString();
            if(frame!=lastFrame||cells.contains(id)){flush();if(!keep)return false;cells={};lastFrame=frame;row={{"time_ns",sample.value("receive_ns")},{"time_basis","receive"},{"clock_domain","receive"},{"time_segment",sample.value("session")},{"frame_id",frame}};}
            QJsonObject context,cell;static const QSet<QString> shared{"record_file","session","sequence","logical_frame","logical_frame_id","raw_frame_ref","decoder_version","receive_ns","production_ns","clock_domain","time_segment","source","channel"};
            for(auto it=sample.begin();it!=sample.end();++it)if(shared.contains(it.key()))context.insert(it.key(),it.value());else cell.insert(it.key(),it.value());
            row.insert("frame_context",context);cell.insert("sample_row_id",sample.value("row_id"));cells.insert(id,cell);return true;
        });flush();
    };
    Connection database(file,true);auto sampling=sql(database.db,"SELECT sampling FROM indexed_manifest WHERE id=1");const bool seconds=!raw&&sampling.next()&&sampling.value(0).toString()=="second";sampling.finish();
    if(!seconds){visitRaw(visitor);return;}
    QMap<QString,QJsonObject> buckets;qint64 previous=std::numeric_limits<qint64>::min(),outputRow=0;bool running=true;
    const auto flushBuckets=[&]{for(auto it=buckets.cbegin();it!=buckets.cend()&&running;++it){auto item=it.value();item.insert("row_id",QString::number(++outputRow));running=visitor(item);}buckets.clear();};
    visitRaw([&](const QJsonObject& value){const auto second=floorSecond(value.value("time_ns").toString().toLongLong());if(second!=previous){flushBuckets();previous=second;}if(!running)return false;
        const auto key=value.value("clock_domain").toString()+'|'+value.value("time_segment").toString();auto bucket=buckets.value(key);if(bucket.isEmpty()){bucket=value;bucket.insert("time_ns",QString::number(second*1000000000LL));bucket.insert("cells",QJsonObject{});}auto output=bucket.value("cells").toObject();const auto current=value.value("cells").toObject();for(auto it=current.begin();it!=current.end();++it)if(it.value().toObject().value("quality").toInt()==1)output.insert(it.key(),it.value());bucket.insert("cells",output);buckets.insert(key,bucket);return true;});flushBuckets();
}

}
namespace HistoryResult {
bool isIndexed(const QString& file) { return HistoryIndexedResult::exists(file); }
QJsonObject createIndexed(const QString& file,const QJsonObject& manifest,const std::atomic_bool& cancel) {
    return HistoryIndexedResult::create(file,manifest,cancel);
}
void forEachSample(const QString& file,const std::function<bool(const QJsonObject&)>& visitor) {
    if(isCompact(file)){forCompactSamples(file,visitor);return;}
    if(isIndexed(file)) { HistoryIndexedResult::forEachSample(file,[&](const QJsonObject& sample){return visitor(physicalDisplaySample(sample));});return; }
    Connection database(file,true);auto query=sql(database.db,"SELECT row_id,json FROM result ORDER BY row_id");
    while(query.next()) { auto sample=QJsonDocument::fromJson(query.value(1).toByteArray()).object();sample.insert("row_id",query.value(0).toString());if(!visitor(sample))break; }
}
QJsonArray samplePage(const QString& file,qint64 after,int limit) {
    if(isCompact(file)){QJsonArray rows;forCompactSamples(file,[&](const QJsonObject& row){if(row.value("row_id").toString().toLongLong()>after)rows.append(row);return rows.size()<qBound(1,limit,1000);});return rows;}
    if(isIndexed(file)){auto rows=HistoryIndexedResult::samplePage(file,after,limit);for(qsizetype i=0;i<rows.size();++i)rows[i]=physicalDisplaySample(rows[i].toObject());return rows;}
    Connection database(file,true);QSqlQuery query(database.db);query.prepare("SELECT row_id,json FROM result WHERE row_id>? ORDER BY row_id LIMIT ?");query.addBindValue(after);query.addBindValue(qBound(1,limit,1000));exec(query);QJsonArray samples;
    while(query.next()){auto sample=QJsonDocument::fromJson(query.value(1).toByteArray()).object();sample.insert("row_id",query.value(0).toString());samples.append(sample);}return samples;
}
QString telemetryTitle(const QString& id,const QJsonObject& names) {
    if(!names.contains(id))return id;
    const auto name=names.value(id).toString().trimmed();
    return name.isEmpty()?QStringLiteral("名称未保存（%1）").arg(id):QStringLiteral("%1（%2）").arg(name,id);
}
QVector<Column> columns(const QStringList& ids,const QString& mode,const QJsonObject& names) {
    QVector<Column> result{{{},QStringLiteral("时间"),"time"}};
    for(const auto& id:ids) {
        if(mode!="decoded")result.append({id,telemetryTitle(id,names)+QStringLiteral(" / 源码"),"raw"});
        if(mode!="raw")result.append({id,telemetryTitle(id,names)+QStringLiteral(" / 解码值"),"decoded"});
    } return result;
}
QStringList headers(const QStringList& ids,const QString& mode,const QJsonObject& names) { QStringList r;for(const auto& c:columns(ids,mode,names))r.append(c.title);return r; }
QString timeText(const QString& text,bool production) {
    bool ok=false; const qint64 ns=text.toLongLong(&ok); if(!ok)return {};
    const qint64 seconds=floorSecond(ns),fraction=ns-seconds*1000000000LL;
    if(production){const quint64 absolute=ns<0?quint64(-(ns+1))+1:quint64(ns);return (ns<0?QString("-"):QString{})+QString::number(absolute/1000000000ULL)+'.'+QString::number(absolute%1000000000ULL).rightJustified(9,'0');}
    return QDateTime::fromSecsSinceEpoch(seconds).toString("yyyy-MM-dd HH:mm:ss")+'.'+QString::number(fraction).rightJustified(9,'0');
}
QStringList cells(const QJsonObject& row,const QStringList& ids,const QString& mode) {
    QStringList result;auto samples=row.value("cells").toObject();
    for(const auto& c:columns(ids,mode))result.append(c.field=="time"?timeText(row.value("time_ns").toString(),row.value("time_basis").toString()=="production"):field(samples.value(c.id).toObject(),c.field));
    return result;
}
qint64 build(const QString& file,const QStringList& ids,const QString& basis,const QString& sampling,const std::atomic_bool& cancel,std::function<void(qint64)> onFirstPage) {
    Connection db(file); sql(db.db,"CREATE TABLE wide_result_raw(row_id INTEGER PRIMARY KEY, time_ns INTEGER NOT NULL, json TEXT NOT NULL)");
    sql(db.db,"CREATE VIEW wide_result AS SELECT row_id,time_ns,json FROM wide_result_raw");
    // SQL performs the global sort on exact integer ticks, including across files.
    const QString time=basis=="production"?"production_ns":"receive_ns";
    // HistoryQuery has already globally ordered result rows by exact ticks and
    // stable sequence keys. Consume that materialization once, without a second
    // JSON staging table or a second global sort.
    auto ordered=sql(db.db,"SELECT row_id,json FROM result ORDER BY row_id");
    QSqlQuery raw(db.db);raw.prepare("INSERT INTO wide_result_raw(time_ns,json) VALUES(?,?)");
    QString lastFrame;QJsonObject row,samples; qint64 rows=0; bool delivered=false;
    auto flush=[&]{if(samples.isEmpty())return;row.insert("cells",samples);raw.bindValue(0,row.value("time_ns").toString().toLongLong());raw.bindValue(1,QString::fromUtf8(QJsonDocument(row).toJson(QJsonDocument::Compact)));exec(raw);++rows;
        if(sampling!="second" && rows==500){if(!db.db.commit())fail(db.db.lastError().text());if(onFirstPage)onFirstPage(rows);delivered=true;if(!db.db.transaction())fail(db.db.lastError().text());}};
    if(!db.db.transaction())fail(db.db.lastError().text());
    while(ordered.next()) { cancelled(cancel);const auto sample=QJsonDocument::fromJson(ordered.value(1).toByteArray()).object();
        const auto ticks=sample.value(time).toString();
        const auto domain=basis=="production"?sample.value("clock_domain").toString():QString("receive");
        const auto segment=basis=="production"?sample.value("time_segment").toString():sample.value("session").toString();
        const auto frameIdentity=sample.value("session").toString()+'|'+sample.value("sequence").toString()+'|'+QString::number(sample.value("logical_frame").toInt());
        const QString frame=domain+'|'+segment+'|'+frameIdentity+'|'+ticks;
        // Duplicate updates of the same variable in one frame remain separate.
        if(frame!=lastFrame || samples.contains(sample.value("id").toString())) { flush();samples={};lastFrame=frame;
            row={{"time_ns",ticks},{"time_basis",basis},{"clock_domain",domain},{"time_segment",segment},{"frame_id",frameIdentity}}; }
        // A frame's identity is stored once, instead of once for each variable.
        QJsonObject context,cell;
        static const QSet<QString> shared{"record_file","session","sequence","logical_frame","logical_frame_id","raw_frame_ref","decoder_version","receive_ns","production_ns","clock_domain","time_segment","source","channel"};
        for(auto it=sample.begin();it!=sample.end();++it) {if(shared.contains(it.key()))context.insert(it.key(),it.value());else cell.insert(it.key(),it.value());}
        row.insert("frame_context",context);
        cell.insert("sample_row_id",ordered.value(0).toString());
        samples.insert(sample.value("id").toString(),cell);
    } flush();ordered.finish();if(!db.db.commit())fail(db.db.lastError().text());
    if(sampling=="second")return setSampling(file,sampling,cancel);
    if(!delivered && onFirstPage)onFirstPage(rows);
    return rows;
}
qint64 setSampling(const QString& file,const QString& sampling,const std::atomic_bool& cancel) {
    if(isCompact(file)){if(sampling!="raw"&&sampling!="second")fail(QStringLiteral("未知采样方式。"));cancelled(cancel);Connection db(file);QSqlQuery update(db.db);update.prepare("UPDATE indexed_manifest SET sampling=? WHERE id=1");update.addBindValue(sampling);exec(update);qint64 count=0;forCompactRows(file,[&](const QJsonObject&){cancelled(cancel);++count;return true;});return count;}
    if(isIndexed(file))return HistoryIndexedResult::setSampling(file,sampling,cancel);
    if(sampling!="raw" && sampling!="second")fail(QStringLiteral("未知采样方式。"));
    cancelled(cancel);Connection db(file);
    if(sampling=="second") {
        auto known=sql(db.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='wide_result_second'");const bool exists=known.next();known.finish();
        if(!exists) {
            if(!db.db.transaction())fail(db.db.lastError().text());
            sql(db.db,"CREATE TABLE wide_result_second(row_id INTEGER PRIMARY KEY,time_ns INTEGER NOT NULL,json TEXT NOT NULL)");
            auto source=sql(db.db,"SELECT json FROM wide_result_raw ORDER BY time_ns,row_id");QSqlQuery insert(db.db);insert.prepare("INSERT INTO wide_result_second(time_ns,json) VALUES(?,?)");
            QMap<QString,QJsonObject> buckets;qint64 previous=std::numeric_limits<qint64>::min();
            const auto flush=[&]{for(auto it=buckets.begin();it!=buckets.end();++it){const auto r=it.value();insert.bindValue(0,r.value("time_ns").toString().toLongLong());insert.bindValue(1,QString::fromUtf8(QJsonDocument(r).toJson(QJsonDocument::Compact)));exec(insert);}buckets.clear();};
            while(source.next()) {
                cancelled(cancel);auto row=QJsonDocument::fromJson(source.value(0).toByteArray()).object();const auto second=floorSecond(row.value("time_ns").toString().toLongLong());
                if(previous!=second){flush();previous=second;}
                const auto key=row.value("clock_domain").toString()+'|'+row.value("time_segment").toString();auto bucket=buckets.value(key);
                if(bucket.isEmpty()){bucket=row;bucket.insert("time_ns",QString::number(second*1000000000LL));bucket.insert("cells",QJsonObject{});}
                auto cells=bucket.value("cells").toObject();const auto current=row.value("cells").toObject();
                for(auto it=current.begin();it!=current.end();++it)if(it.value().toObject().value("quality").toInt()==1)cells.insert(it.key(),it.value());
                bucket.insert("cells",cells);buckets.insert(key,bucket);
            }
            flush();source.finish();cancelled(cancel);if(!db.db.commit())fail(db.db.lastError().text());
        }
    }
    cancelled(cancel);if(!db.db.transaction())fail(db.db.lastError().text());sql(db.db,"DROP VIEW wide_result");
    sql(db.db,sampling=="raw"?"CREATE VIEW wide_result AS SELECT row_id,time_ns,json FROM wide_result_raw":"CREATE VIEW wide_result AS SELECT row_id,time_ns,json FROM wide_result_second");
    if(!db.db.commit())fail(db.db.lastError().text());auto count=sql(db.db,"SELECT COUNT(*) FROM wide_result");count.next();return count.value(0).toLongLong();
}

QJsonArray page(const QString& file,qint64 after,int limit){if(isCompact(file)){QJsonArray rows;forCompactRows(file,[&](const QJsonObject& row){if(row.value("row_id").toString().toLongLong()>after)rows.append(row);return rows.size()<qBound(1,limit,1000);});return rows;}if(isIndexed(file)){auto rows=HistoryIndexedResult::page(file,after,limit);for(qsizetype i=0;i<rows.size();++i)rows[i]=physicalDisplayRow(rows[i].toObject());return rows;}Connection db(file,true);QSqlQuery q(db.db);q.prepare("SELECT row_id,json FROM wide_result WHERE row_id>? ORDER BY row_id LIMIT ?");q.addBindValue(after);q.addBindValue(qBound(1,limit,1000));exec(q);QJsonArray rows;
    while(q.next()){auto r=QJsonDocument::fromJson(q.value(1).toByteArray()).object();r.insert("row_id",q.value(0).toString());rows.append(r);}return rows;}
QJsonArray pageBeforeCount(const QString& file,qint64 after,int limit,bool& hasMore) {
    limit=qBound(1,limit,1000);
    auto rows=page(file,after,qMin(limit+1,1000));
    hasMore=rows.size()>limit;
    if(hasMore)rows.removeLast();
    else if(rows.size()==1000)hasMore=!page(file,after+limit,1).isEmpty();
    return rows;
}
void forEachRow(const QString& file,const std::function<bool(const QJsonObject&)>& visitor){if(isCompact(file)){forCompactRows(file,visitor);return;}if(isIndexed(file)){HistoryIndexedResult::forEachRow(file,[&](const QJsonObject& row){return visitor(physicalDisplayRow(row));});return;}Connection db(file,true);auto q=sql(db.db,"SELECT row_id,json FROM wide_result ORDER BY row_id");while(q.next()){auto r=QJsonDocument::fromJson(q.value(1).toByteArray()).object();r.insert("row_id",q.value(0).toString());if(!visitor(r))break;}}
void exportFile(const QString& file,const QString& destination,const QStringList& ids,const QString& mode,bool xlsx,const std::atomic_bool& cancel,bool production,bool rawResults,const QJsonObject& names) {
    cancelled(cancel);
    if(isIndexed(file)&&!isCompact(file)) {
        auto definition=HistoryIndexedResult::manifest(file);
        if(definition.value("result_view").toString()=="samples") {
            // Image queries keep only a complete-sample handle. Build bounded
            // frame membership only when the operator actually requests export.
            QTemporaryDir staging;if(!staging.isValid())fail(QStringLiteral("无法建立完整导出临时目录。"));
            definition.insert("result_view","frames");definition.insert("ids",QJsonArray::fromStringList(ids));
            const QString exportResult=staging.filePath("export.sqlite");
            HistoryIndexedResult::create(exportResult,definition,cancel);cancelled(cancel);
            exportFile(exportResult,destination,ids,mode,xlsx,cancel,production,true,names);return;
        }
    }
    Q_UNUSED(rawResults); // A full export always uses complete observations, independent of display sampling.
    QSaveFile out(destination);if(!out.open(QIODevice::WriteOnly))fail(out.errorString());
    const auto visitRows=[&](const std::function<void(const QJsonObject&)>& visitor) {
        if(isCompact(file)){forCompactRows(file,[&](const QJsonObject& row){cancelled(cancel);visitor(row);return true;},true);}
        else if(isIndexed(file)) {
            const auto consume=[&](const QJsonObject& row){cancelled(cancel);visitor(physicalDisplayRow(row));return true;};
            if(VtmHistory::SimpleHistory::isSimple(HistoryIndexedResult::manifest(file)))
                VtmHistory::SimpleHistory::forEachRow(file,consume,&cancel);
            else HistoryIndexedResult::forEachRow(file,consume,true);
        } else {
            Connection database(file,true);
            auto query=sql(database.db,"SELECT json FROM wide_result_raw ORDER BY row_id");
            while(query.next()){cancelled(cancel);visitor(QJsonDocument::fromJson(query.value(0).toByteArray()).object());}
        }
    };
    const auto h=headers(ids,mode,names);
    if(!xlsx){write(out,"\xEF\xBB\xBF");QStringList escaped;for(const auto& t:h)escaped.append(quote(t));write(out,(escaped.join(',')+"\r\n").toUtf8());
        visitRows([&](const QJsonObject& row){escaped.clear();for(const auto& t:cells(row,ids,mode))escaped.append(quote(t));write(out,(escaped.join(',')+"\r\n").toUtf8());});}
    else {
        if(h.size()>16384)fail("XLSX 超过 16384 列容量。");QTemporaryDir temp;if(!temp.isValid())fail("无法创建 XLSX 临时目录。");
        QVector<HistoryCacheCoordinator::Lease> stagingLeases;
        const auto protectStaging=[&](const QString& path){HistoryCacheCoordinator::registerTemporary(path);stagingLeases.append(HistoryCacheCoordinator::acquire({path}));};
        QList<QPair<QString,QString>> files; int sheet=0; qint64 rowNumber=0;std::unique_ptr<QFile> xml;std::unique_ptr<QXmlStreamWriter> w;
        auto xmlRow=[&](const QStringList& values){w->writeStartElement("row");w->writeAttribute("r",QString::number(++rowNumber));for(const auto& v:values){w->writeStartElement("c");w->writeAttribute("t","inlineStr");w->writeStartElement("is");w->writeStartElement("t");w->writeAttribute("xml:space","preserve");w->writeCharacters(v);w->writeEndElement();w->writeEndElement();w->writeEndElement();}w->writeEndElement();};
        auto finishSheet=[&]{if(!w)return;w->writeEndElement();w->writeEndElement();w->writeEndDocument();if(w->hasError() || xml->error()!=QFile::NoError)fail(xml->errorString());w.reset();xml->close();xml.reset();};
        auto startSheet=[&]{finishSheet();++sheet;rowNumber=0;const auto name=QString("xl/worksheets/sheet%1.xml").arg(sheet);const auto path=temp.filePath(QString("sheet%1.xml").arg(sheet));protectStaging(path);files.append({name,path});xml=std::make_unique<QFile>(path);if(!xml->open(QIODevice::WriteOnly))fail(xml->errorString());w=std::make_unique<QXmlStreamWriter>(xml.get());w->writeStartDocument();w->writeStartElement("worksheet");w->writeDefaultNamespace("http://schemas.openxmlformats.org/spreadsheetml/2006/main");w->writeStartElement("sheetData");xmlRow(h);};
        startSheet();visitRows([&](const QJsonObject& row){if(rowNumber>=1048576)startSheet();xmlRow(cells(row,ids,mode));});finishSheet();
        auto addText=[&](const QString& name,const QByteArray& content){auto path=temp.filePath(QString::number(files.size())+".xml");protectStaging(path);QFile f(path);if(!f.open(QIODevice::WriteOnly))fail(f.errorString());write(f,content);files.append({name,path});};
        QByteArray types="<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>";
        QByteArray book="<?xml version=\"1.0\" encoding=\"UTF-8\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>";
        QByteArray rels="<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">";
        for(int n=1;n<=sheet;++n){types+=QString("<Override PartName=\"/xl/worksheets/sheet%1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>").arg(n).toUtf8();book+=QString("<sheet name=\"结果%1\" sheetId=\"%1\" r:id=\"rId%1\"/>").arg(n).toUtf8();rels+=QString("<Relationship Id=\"rId%1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet%1.xml\"/>").arg(n).toUtf8();}
        addText("[Content_Types].xml",types+"</Types>");addText("xl/workbook.xml",book+"</sheets></workbook>");addText("xl/_rels/workbook.xml.rels",rels+"</Relationships>");
        addText("_rels/.rels","<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>");
        zipFiles(out,files,cancel);
    }
    Q_UNUSED(production);cancelled(cancel);if(!out.commit())fail(out.errorString());
}

void exportCellRows(const QString& destination,const QStringList& header,bool xlsx,
    const std::atomic_bool& cancel,const CellRowStream& stream) {
    cancelled(cancel);if(!stream)fail(QStringLiteral("完整数据导出没有可用的数据流。"));
    QSaveFile out(destination);if(!out.open(QIODevice::WriteOnly))fail(out.errorString());
    if(!xlsx) {
        write(out,"\xEF\xBB\xBF");QStringList escaped;
        for(const auto& value:header)escaped.append(quote(value));
        write(out,(escaped.join(',')+"\r\n").toUtf8());
        const auto sink=[&](const QStringList& values) {
            cancelled(cancel);if(values.size()!=header.size())fail(QStringLiteral("完整数据导出的列数与表头不一致。"));
            escaped.clear();for(const auto& value:values)escaped.append(quote(value));
            write(out,(escaped.join(',')+"\r\n").toUtf8());return true;
        };
        if(!stream(sink)) {cancelled(cancel);fail(QStringLiteral("完整数据导出流提前结束。"));}
    } else {
        if(header.size()>16384)fail(QStringLiteral("XLSX 超过 16384 列容量。"));
        QTemporaryDir temp;if(!temp.isValid())fail(QStringLiteral("无法创建 XLSX 临时目录。"));
        QVector<HistoryCacheCoordinator::Lease> stagingLeases;
        const auto protectStaging=[&](const QString& path) {
            HistoryCacheCoordinator::registerTemporary(path);stagingLeases.append(HistoryCacheCoordinator::acquire({path}));
        };
        QList<QPair<QString,QString>> files;int sheet=0;qint64 rowNumber=0;
        std::unique_ptr<QFile> xml;std::unique_ptr<QXmlStreamWriter> writer;
        const auto xmlRow=[&](const QStringList& values) {
            writer->writeStartElement("row");writer->writeAttribute("r",QString::number(++rowNumber));
            for(const auto& value:values) {
                writer->writeStartElement("c");writer->writeAttribute("t","inlineStr");writer->writeStartElement("is");
                writer->writeStartElement("t");writer->writeAttribute("xml:space","preserve");writer->writeCharacters(value);
                writer->writeEndElement();writer->writeEndElement();writer->writeEndElement();
            }
            writer->writeEndElement();
        };
        const auto finishSheet=[&] {
            if(!writer)return;writer->writeEndElement();writer->writeEndElement();writer->writeEndDocument();
            if(writer->hasError()||xml->error()!=QFile::NoError)fail(xml->errorString());
            writer.reset();xml->close();xml.reset();
        };
        const auto startSheet=[&] {
            finishSheet();++sheet;rowNumber=0;
            const QString entry=QStringLiteral("xl/worksheets/sheet%1.xml").arg(sheet);
            const QString path=temp.filePath(QStringLiteral("sheet%1.xml").arg(sheet));
            protectStaging(path);files.append({entry,path});xml=std::make_unique<QFile>(path);
            if(!xml->open(QIODevice::WriteOnly))fail(xml->errorString());
            writer=std::make_unique<QXmlStreamWriter>(xml.get());writer->writeStartDocument();
            writer->writeStartElement("worksheet");writer->writeDefaultNamespace("http://schemas.openxmlformats.org/spreadsheetml/2006/main");
            writer->writeStartElement("sheetData");xmlRow(header);
        };
        startSheet();
        const auto sink=[&](const QStringList& values) {
            cancelled(cancel);if(values.size()!=header.size())fail(QStringLiteral("完整数据导出的列数与表头不一致。"));
            if(rowNumber>=1048576)startSheet();xmlRow(values);return true;
        };
        const bool complete=stream(sink);finishSheet();
        if(!complete) {cancelled(cancel);fail(QStringLiteral("完整数据导出流提前结束。"));}
        const auto addText=[&](const QString& name,const QByteArray& content) {
            const QString path=temp.filePath(QString::number(files.size())+QStringLiteral(".xml"));
            protectStaging(path);QFile file(path);if(!file.open(QIODevice::WriteOnly))fail(file.errorString());
            write(file,content);files.append({name,path});
        };
        QByteArray types="<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>";
        QByteArray book="<?xml version=\"1.0\" encoding=\"UTF-8\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>";
        QByteArray rels="<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">";
        for(int index=1;index<=sheet;++index) {
            types+=QStringLiteral("<Override PartName=\"/xl/worksheets/sheet%1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>").arg(index).toUtf8();
            book+=QStringLiteral("<sheet name=\"结果%1\" sheetId=\"%1\" r:id=\"rId%1\"/>").arg(index).toUtf8();
            rels+=QStringLiteral("<Relationship Id=\"rId%1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet%1.xml\"/>").arg(index).toUtf8();
        }
        addText(QStringLiteral("[Content_Types].xml"),types+"</Types>");
        addText(QStringLiteral("xl/workbook.xml"),book+"</sheets></workbook>");
        addText(QStringLiteral("xl/_rels/workbook.xml.rels"),rels+"</Relationships>");
        addText(QStringLiteral("_rels/.rels"),"<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>");
        zipFiles(out,files,cancel);
    }
    cancelled(cancel);if(!out.commit())fail(out.errorString());
}
}
