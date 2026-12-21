#include "HistoryIndexedResult.h"
#include "HistoryCacheCoordinator.h"
#include "HistorySql.h"
#include "HistorySqliteCancellation.h"
#include "HistorySampleStore.h"
#include <QJsonDocument>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QDir>
#include <QLockFile>
#include <QMap>
#include <QSet>
#include <QVector>
#include <QRegularExpression>
#include <algorithm>
#include <limits>
#include <tuple>
#include <cmath>

using namespace HistorySql;
namespace {
void check(const std::atomic_bool& cancel) { if (cancel.load()) fail("CANCELLED"); }
QStringList ids(const QJsonObject& manifest) {
    QStringList result;
    for (const auto& value : manifest.value("ids").toArray()) result.append(value.toString());
    return result;
}
QString placeholders(int count) { QStringList result; while (count--) result.append("?"); return result.join(','); }
// engineering_value is REAL-affinity (schema v3): scalar values come back as
// double QVariants, arrays/empty remain text. Format doubles with the same
// 'g',17 exactness the writer used so display text is never lossy.
QString engineeringText(const QVariant& value) {
    if (value.metaType().id()==QMetaType::Double) return QString::number(value.toDouble(),'g',17);
    return value.toString();
}
struct ReadPhaseMetrics {
    qint64 connectionCount=0,connectionNs=0,prepareBindNs=0,execNs=0,consumeNs=0,rows=0,totalNs=0;
    QJsonObject toJson() const {
        return {{"connection_open_count",connectionCount},{"connection_open_ms",double(connectionNs)/1000000.0},
            {"prepare_bind_ms",double(prepareBindNs)/1000000.0},{"exec_ms",double(execNs)/1000000.0},
            {"row_consume_ms",double(consumeNs)/1000000.0},{"rows_consumed",rows},{"total_ms",double(totalNs)/1000000.0},
            {"timing_scope","total includes connection open, prepare/bind, exec, row consumption and optional EXPLAIN; row consumption includes conversion; exec excludes EXPLAIN; connection close is not separately timed"}};
    }
};
qint64 explainOnce(QSqlDatabase& db,const QString& statement,const std::function<void(QSqlQuery&)>& bind,
    const QString& phase,QJsonArray* plans) {
    if(!plans)return 0;
    QSqlQuery explain(db);explain.prepare("EXPLAIN QUERY PLAN "+statement);bind(explain);exec(explain);
    while(explain.next())plans->append(QJsonObject{{"phase",phase},{"id",explain.value(0).toInt()},
        {"parent",explain.value(1).toInt()},{"detail",explain.value(3).toString()}});
    return 1;
}
QJsonObject readManifest(QSqlDatabase& db) {
    auto query = sql(db, "SELECT json FROM indexed_manifest WHERE id=1");
    if (!query.next()) fail("查询结果索引清单缺失。");
    return QJsonDocument::fromJson(query.value(0).toByteArray()).object();
}
bool hasRuntimeColumns(QSqlDatabase& db,const QString& table) {
    QSet<QString> fields;auto columns=sql(db,"PRAGMA table_info("+table+")");while(columns.next())fields.insert(columns.value(1).toString());
    return fields.contains("runtime_applicability")&&fields.contains("runtime_raw_bit_width")&&fields.contains("runtime_raw_signed");
}
void attach(QSqlDatabase& db, const QString& file) {
    if(!QFileInfo::exists(file))fail("历史样本缓存已不存在，请重新执行查询。");
    QSqlQuery query(db); query.prepare("ATTACH DATABASE ? AS samples_source");
    query.addBindValue(file); exec(query);
}
void detach(QSqlDatabase& db) { sql(db, "DETACH DATABASE samples_source"); }
QString view(QSqlDatabase& db) {
    auto query = sql(db, "SELECT sampling FROM indexed_manifest WHERE id=1");
    return query.next() ? query.value(0).toString() : QStringLiteral("raw");
}
QString sampleSql(int selectedCount) {
    // CROSS JOIN keeps the bounded frame row range first, followed by PK lookups.
    return "SELECT r.row_id,s.id,s.raw_value,s.engineering_value,s.raw_hex,s.source_hex,NULL,CASE WHEN COALESCE(s.engineering_value,'')='' THEN 0 ELSE 1 END,NULL,f.receive_ns,NULL,(f.source||'|'||f.channel),0,f.source,f.channel,f.seq,f.logical FROM frame_refs r CROSS JOIN samples_source.sample s CROSS JOIN samples_source.frame f WHERE s.seq=r.seq AND s.logical=r.logical AND f.seq=s.seq AND f.logical=s.logical AND r.row_id>? AND r.row_id<=? AND r.source_index=? AND s.id IN ("+placeholders(selectedCount)+") ORDER BY r.row_id,s.id";
}
QJsonObject sampleJson(const HistoryIndexedResult::TypedSample& sample,const QJsonObject& definition) {
    auto value=definition.value("column_definitions").toObject().value(sample.telemetryId).toObject();
    value.insert("id",sample.telemetryId);value.insert("stable_ref",sample.telemetryId);
    value.insert("session",sample.session);value.insert("record_file",sample.recordFile);
    const QString frameId=sample.session+':'+QString::number(sample.sequence)+':'+QString::number(sample.logicalFrame);
    value.insert("logical_frame_id",frameId);value.insert("raw_frame_ref",frameId);
    value.insert("decoder_version",definition.value("decoder_version"));value.insert("bit_width",sample.bitWidth);
    value.insert("sequence",QString::number(sample.sequence));value.insert("logical_frame",sample.logicalFrame);
    value.insert("receive_ns",QString::number(sample.receiveNs));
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
static QJsonArray rawPageColumnar(QSqlDatabase& db, const QJsonObject& definition, qint64 after, int limit);
QJsonArray rawPage(QSqlDatabase& db, const QJsonObject& definition, qint64 after, int limit) {
    const auto srcList=definition.value("sources").toArray();
    if(definition.value("sample_store").toString()==QStringLiteral("columnar-v3"))
        return rawPageColumnar(db,definition,after,limit);
    QSqlQuery references(db);
    references.prepare("SELECT row_id,source_index,seq,logical,time_ns,domain,segment,session FROM frame_refs WHERE row_id>? ORDER BY row_id LIMIT ?");
    references.addBindValue(after); references.addBindValue(qBound(1,limit,1000)); exec(references);
    QMap<qint64,QJsonObject> rows;
    QSet<int> sourceIndices;
    qint64 last = after;
    const bool production = definition.value("time_basis").toString()=="production";
    while (references.next()) {
        const qint64 rowId = references.value(0).toLongLong(); last=rowId;
        sourceIndices.insert(references.value(1).toInt());
        const QString session = references.value(7).toString();
        const QString segment = production ? session+':'+references.value(6).toString() : session;
        const QString identity=session+'|'+references.value(2).toString()+'|'+references.value(3).toString();
        rows.insert(rowId, {{"row_id",QString::number(rowId)}, {"time_ns",references.value(4).toString()},
            {"time_basis",definition.value("time_basis")}, {"clock_domain",production?references.value(5).toString():QString("receive")},
            {"time_segment",segment}, {"frame_id",identity}, {"cells",QJsonObject{}}});
    }
    references.finish();
    const auto selected=ids(definition);
    const auto sources=definition.value("sources").toArray();
    const auto columns=definition.value("column_definitions").toObject();
    for (int sourceIndex : sourceIndices) {
        const auto source=sources.at(sourceIndex).toObject();
        attach(db,source.value("file").toString());
        QSqlQuery samples(db);
        samples.prepare(sampleSql(selected.size()));
        samples.addBindValue(after); samples.addBindValue(last); samples.addBindValue(sourceIndex);
        for (const auto& id : selected) samples.addBindValue(id);
        exec(samples);
        while (samples.next()) {
            const qint64 rowId=samples.value(0).toLongLong();
            auto row=rows.value(rowId); const QString id=samples.value(1).toString();
            const QString frameId=source.value("session").toString()+':'+samples.value(15).toString()+':'+samples.value(16).toString();
            QJsonObject context{{"record_file",source.value("record_file")},{"session",source.value("session")},
                {"sequence",samples.value(15).toString()},{"logical_frame",samples.value(16).toInt()},
                {"logical_frame_id",frameId},{"raw_frame_ref",frameId},{"decoder_version",definition.value("decoder_version")},
                {"receive_ns",samples.value(9).toString()},{"clock_domain",samples.value(11).toString()},
                {"time_segment",source.value("session").toString()+':'+samples.value(12).toString()},
                {"source",samples.value(13).toString()},{"channel",samples.value(14).toString()}};
            if (!samples.value(10).isNull()) context.insert("production_ns",samples.value(10).toString());
            auto cell=columns.value(id).toObject(); cell.insert("id",id); cell.insert("stable_ref",id);
            static const QStringList fields{"raw_value","engineering_value","raw_hex","source_hex","enum_text","quality","bit_width"};
            for (int index=0;index<fields.size();++index)
                cell.insert(fields[index], index>=5 ? QJsonValue(samples.value(index+2).toInt())
                    : index==1 ? QJsonValue(engineeringText(samples.value(index+2)))
                    : QJsonValue(samples.value(index+2).toString()));
            auto cells=row.value("cells").toObject(); cells.insert(id,cell); row.insert("cells",cells);
            row.insert("frame_context",context); rows.insert(rowId,row);
        }
        samples.finish(); detach(db);
    }
    QJsonArray result; for (auto it=rows.cbegin();it!=rows.cend();++it) result.append(it.value());
    return result;
}
// Restore only this page's frame identities from the manifested sample layer.
// Recording source_index plus (seq,logical) isolates sessions; physical sequence
// is unique within a recording even when packets arrive from multiple streams.
static QJsonArray rawPageColumnar(QSqlDatabase& db,const QJsonObject& definition,qint64 after,int limit) {
    QSqlQuery refs(db);refs.prepare("SELECT row_id,source_index,seq,logical,time_ns,domain,segment,session FROM frame_refs WHERE row_id>? ORDER BY row_id LIMIT ?");
    refs.addBindValue(after);refs.addBindValue(qBound(1,limit,1000));exec(refs);
    QMap<qint64,QJsonObject> rows;
    QHash<int,QHash<QPair<qint64,int>,qint64>> keys;
    QHash<int,QPair<qint64,qint64>> ranges;
    while(refs.next()) {
        const qint64 rowId=refs.value(0).toLongLong(),time=refs.value(4).toLongLong();const int index=refs.value(1).toInt();
        keys[index].insert({refs.value(2).toLongLong(),refs.value(3).toInt()},rowId);
        if(!ranges.contains(index))ranges.insert(index,{time,time});else {ranges[index].first=qMin(ranges[index].first,time);ranges[index].second=qMax(ranges[index].second,time);}
        rows.insert(rowId,{{"row_id",QString::number(rowId)},{"time_ns",QString::number(time)},
            {"time_basis",definition.value("time_basis")},{"clock_domain","receive"},
            {"time_segment",refs.value(7).toString()},{"frame_id",refs.value(7).toString()+'|'+refs.value(2).toString()+'|'+refs.value(3).toString()},
            {"cells",QJsonObject{}}});
    }
    refs.finish();const auto sources=definition.value("sources").toArray();std::atomic_bool cancel{false};
    for(auto it=keys.cbegin();it!=keys.cend();++it) {
        const auto source=sources[it.key()].toObject();const QString file=source.value("file").toString();Connection catalog(file,true);
        HistorySampleStore::read(catalog.db,file,source.value("session").toString(),ids(definition),ranges[it.key()].first,ranges[it.key()].second,
            source.value("upper_sequence").toString().toLongLong(),cancel,[&](const auto& sample) {
                const auto key=it.value().constFind({sample.sequence,sample.logicalFrame});if(key==it.value().cend())return true;
                auto& row=rows[*key];auto cells=row.value("cells").toObject();const auto cell=sampleJson(sample,definition);
                cells.insert(sample.telemetryId,cell);row.insert("cells",cells);row.insert("frame_context",cell);return true;
            });
    }
    QJsonArray result;for(const auto& row:rows)result.append(row);return result;
}
// The display sampling view keeps only a page of cells. Its index contains
// frame identity/time metadata, never a second full history of wide JSON rows.
QString secondExpression() {
    return QStringLiteral("(time_ns/1000000000-CASE WHEN time_ns<0 AND time_ns%1000000000<>0 THEN 1 ELSE 0 END)");
}
QString secondGroupsSql() {
    return "SELECT "+secondExpression()+" AS tick,domain,segment,session FROM frame_refs GROUP BY tick,domain,segment,session";
}
QString secondGroupKey(qint64 tick,const QString& domain,qint64 segment,const QString& session) {
    return QString::fromUtf8(QJsonDocument(QJsonArray{QString::number(tick),domain,QString::number(segment),session}).toJson(QJsonDocument::Compact));
}
qint64 secondEdge(qint64 tick,bool end=false) {
    return qint64(std::clamp<long double>(static_cast<long double>(tick)*1000000000LL+(end?999999999LL:0LL),
        std::numeric_limits<qint64>::min(),std::numeric_limits<qint64>::max()));
}
QJsonArray secondPageColumnar(QSqlDatabase& db,const QJsonObject& definition,qint64 after,int limit) {
    QSqlQuery groups(db);groups.prepare(secondGroupsSql()+" ORDER BY tick,domain,segment,session LIMIT ? OFFSET ?");
    groups.addBindValue(qBound(1,limit,1000));groups.addBindValue(qMax<qint64>(0,after));exec(groups);
    QMap<qint64,QJsonObject> rows;QHash<QString,qint64> wanted;QSet<QString> sessions;
    qint64 firstTick=std::numeric_limits<qint64>::max(),lastTick=std::numeric_limits<qint64>::min(),ordinal=after;
    while(groups.next()) {
        const auto tick=groups.value(0).toLongLong(),segment=groups.value(2).toLongLong();
        const auto domain=groups.value(1).toString(),session=groups.value(3).toString();
        const auto key=secondGroupKey(tick,domain,segment,session);const auto rowId=++ordinal;
        wanted.insert(key,rowId);sessions.insert(session);firstTick=qMin(firstTick,tick);lastTick=qMax(lastTick,tick);
        rows.insert(rowId,{{"row_id",QString::number(rowId)},{"time_ns",QString::number(secondEdge(tick))},
            {"time_basis","receive"},{"clock_domain",domain},{"time_segment",session+':'+QString::number(segment)},
            {"frame_id",QStringLiteral("second:")+key},{"cells",QJsonObject{}}});
    }
    groups.finish();if(rows.isEmpty())return {};
    const qint64 from=qMax(secondEdge(firstTick),definition.value("from_ns").toString().toLongLong());
    const qint64 to=qMin(secondEdge(lastTick,true),definition.value("to_ns").toString().toLongLong());
    std::atomic_bool cancel{false};const auto selected=ids(definition);
    for(const auto& sourceValue:definition.value("sources").toArray()) {
        const auto source=sourceValue.toObject();const auto session=source.value("session").toString();
        if(!sessions.contains(session))continue;
        const QString file=source.value("file").toString();Connection catalog(file,true);
        HistorySampleStore::read(catalog.db,file,session,selected,from,to,source.value("upper_sequence").toString().toLongLong(),cancel,
            [&](const auto& sample) {
                if(sample.quality!=DataQuality::Valid)return true;
                const auto tick=sample.timeNs/1000000000LL-(sample.timeNs<0&&sample.timeNs%1000000000LL?1:0);
                const auto found=wanted.constFind(secondGroupKey(tick,sample.clockDomain,sample.segment,sample.session));
                if(found==wanted.cend())return true;
                auto& row=rows[*found];auto cells=row.value("cells").toObject();auto value=sampleJson(sample,definition);
                cells.insert(sample.telemetryId,value);row.insert("cells",cells);row.insert("frame_context",value);return true;
            });
    }
    QJsonArray result;for(const auto& row:rows)result.append(row);return result;
}
// Columnar fast-path for forEachSample frames-view: emit one structured sample
// per (frame,id) in the SQLite path's order (frame row_id ascending, then id
// byte-ascending within each frame). Mirrors sampleSql's flat field mapping,
// including the plain QVariant(double).toString() formatting for engineering_value.
static void forEachSampleColumnar(QSqlDatabase& db,const QJsonObject& definition,const std::function<bool(const QJsonObject&)>& visitor) {
    qint64 after=0,ordinal=0;const auto selected=ids(definition);
    for(;;) {
        const auto page=rawPageColumnar(db,definition,after,500);if(page.isEmpty())return;
        for(const auto& item:page) {const auto row=item.toObject();after=row.value("row_id").toString().toLongLong();
            const auto cells=row.value("cells").toObject();
            for(const auto& id:selected)if(cells.contains(id)){auto sample=cells.value(id).toObject();sample.insert("row_id",QString::number(++ordinal));if(!visitor(sample))return;}
        }
    }
}
}

namespace HistoryIndexedResult {
bool runtimePayloadColumns(QSqlDatabase& database,const QString& table) {return hasRuntimeColumns(database,table);}
QJsonObject manifest(const QString& file) {
    auto lease=HistoryCacheCoordinator::acquire({file});
    Connection database(file,true);const auto result=readManifest(database.db);
    HistoryCacheCoordinator::registerResult(file,result,false);
    auto sources=HistoryCacheCoordinator::acquireResult(file);return result;
}
static QVector<SourceWindow> windowsForManifest(const QJsonObject& definition,qint64 fromNs,qint64 toNs) {
    QVector<SourceWindow> result;
    const qint64 begin=qMax(fromNs,definition.value("from_ns").toString().toLongLong());
    const qint64 end=qMin(toNs,definition.value("to_ns").toString().toLongLong());
    if(begin>end)return result;
    for(const auto& value:definition.value("sources").toArray()) {
        const auto source=value.toObject();
        if(definition.value("time_basis").toString()=="receive"
            &&source.contains("min_receive_ns")&&source.contains("max_receive_ns")
            &&(source.value("max_receive_ns").toString().toLongLong()<begin
               ||source.value("min_receive_ns").toString().toLongLong()>end))continue;
        result.append({source.value("file").toString(),source.value("record_file").toString(),
            source.value("session").toString(),definition.value("time_basis").toString(),
            source.value("upper_sequence").toString().toLongLong(),begin,end,source.value("state_projection").toBool()});
    }
    return result;
}
QVector<SourceWindow> sourceWindows(const QString& file,qint64 fromNs,qint64 toNs) {
    return windowsForManifest(manifest(file),fromNs,toNs);
}
QJsonObject prepareLatestStateIndexes(const QJsonObject& definition,qint64 fromNs,qint64 toNs,
    const std::atomic_bool& cancel,const std::function<void(const QJsonObject&)>& progress) {
    QVector<SourceWindow> sources;QSet<QString> seen;
    for(const auto& source:windowsForManifest(definition,fromNs,toNs)) {
        const auto path=QFileInfo(source.file).absoluteFilePath();
#ifdef Q_OS_WIN
        const auto key=path.toCaseFolded();
#else
        const auto key=path;
#endif
        if(seen.contains(key))continue;
        seen.insert(key);sources.append(source);
    }
    const auto storageBytes=[](const QString& path) {
        qint64 bytes=0;for(const auto& suffix:QStringList{QString(),QStringLiteral("-wal"),QStringLiteral("-shm")}) {
            const QFileInfo info(path+suffix);if(info.exists())bytes+=info.size();
        }return bytes;
    };
    QElapsedTimer total;total.start();qint64 completedTables=0,createdTables=0,reusedTables=0;
    qint64 sourceBytesBefore=0,sourceBytesAfter=0;
    for(qsizetype sourceIndex=0;sourceIndex<sources.size();++sourceIndex) {
        check(cancel);const auto& source=sources[sourceIndex];
        if(source.file.isEmpty()||!QFileInfo::exists(source.file))fail("回放样本索引缺少随机定位所需的数据段。");
        const qint64 before=storageBytes(source.file);sourceBytesBefore+=before;QElapsedTimer sourceTimer;sourceTimer.start();
        {
            auto lease=HistoryCacheCoordinator::acquire({source.file});Connection database(source.file);
            auto sampleTable=sql(database.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='sample'");
            if(!sampleTable.next())fail("回放样本索引缺少 sample 表，无法准备随机定位索引。");
            sampleTable.finish();
            QStringList tables{QStringLiteral("sample")};
            if(source.replayStateProjection) {
                auto stateTable=sql(database.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='replay_state_sample'");
                if(stateTable.next())tables.append(QStringLiteral("replay_state_sample"));
                stateTable.finish();
            }
            for(const auto& table:tables) {
                check(cancel);const QString index=table+QStringLiteral("_id_receive");
                QSqlQuery exists(database.db);exists.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=? AND tbl_name=?");
                exists.addBindValue(index);exists.addBindValue(table);exec(exists);
                const bool alreadyPrepared=exists.next();exists.finish();
                if(alreadyPrepared)++reusedTables;
                else {
                    // The real cache uses rowid tables. MAX(rowid) is a cheap
                    // conservative row upper bound; bounded key inspection
                    // estimates index plus WAL without scanning the sample DB.
                    auto rows=sql(database.db,"SELECT COALESCE(MAX(rowid),0) FROM "+table);rows.next();const auto rowUpper=rows.value(0).toLongLong();rows.finish();
                    auto keys=sql(database.db,"SELECT COALESCE(MAX(length(id)),0) FROM (SELECT id FROM "+table+" LIMIT 256)");keys.next();const auto keyChars=keys.value(0).toLongLong();keys.finish();
                    const qint64 rowEstimate=qMax<qint64>(128,keyChars*4+64);
                    const qint64 estimate=rowUpper>std::numeric_limits<qint64>::max()/rowEstimate/2?std::numeric_limits<qint64>::max():rowUpper*rowEstimate*2;
                    QString reason;if(!HistoryCacheCoordinator::diskWriteAllowed(estimate,source.file,&reason))fail(reason);
                    check(cancel);HistorySqliteCancellation cancellation(database.db,cancel);
                    if(progress)progress({{"phase","prepare_latest_state_indexes"},{"index_state","building"},
                        {"index_source_completed",sourceIndex},{"index_source_count",sources.size()},
                        {"index_source_file",QFileInfo(source.file).fileName()},{"index_table",table},{"safe_sql_cancel",true}});
                    try {sql(database.db,"CREATE INDEX "+index+" ON "+table+"(id,receive_ns,seq,logical)");}
                    catch(...){check(cancel);throw;}
                    check(cancel);++createdTables;
                }
                ++completedTables;
            }
            check(cancel);
        }
        const qint64 after=storageBytes(source.file);sourceBytesAfter+=after;
        if(progress)progress({{"phase","prepare_latest_state_indexes"},
            {"index_source_completed",sourceIndex+1},{"index_source_count",sources.size()},
            {"index_table_completed",completedTables},
            {"index_tables_created",createdTables},{"index_tables_reused",reusedTables},
            {"index_source_file",QFileInfo(source.file).fileName()},
            {"index_source_elapsed_ms",sourceTimer.elapsed()},
            {"index_source_bytes_before",before},{"index_source_bytes_after",after},
            {"index_source_bytes_delta",after-before},
            {"index_storage_bytes_before",sourceBytesBefore},{"index_storage_bytes_after",sourceBytesAfter},
            {"index_storage_bytes_delta",sourceBytesAfter-sourceBytesBefore}});
    }
    check(cancel);
    return {{"complete",true},{"source_count",sources.size()},{"table_count",completedTables},
        {"tables_created",createdTables},{"tables_reused",reusedTables},
        {"elapsed_ms",total.elapsed()},{"storage_bytes_before",sourceBytesBefore},
        {"storage_bytes_after",sourceBytesAfter},{"storage_bytes_delta",sourceBytesAfter-sourceBytesBefore},
        {"index_name_suffix","_id_receive"}};
}
bool replayRuntimeCovered(const QJsonObject& definition,qint64 fromNs,qint64 toNs,const std::atomic_bool& cancel,bool includeState) {
    // Runtime payload columns (runtime_applicability / runtime_raw_bit_width /
    // runtime_raw_signed) were removed in sample payload v4. They are recomputed
    // from the static column definitions at read time, so there is nothing left
    // to backfill and every complete range is trivially covered.
    Q_UNUSED(includeState);
    for(const auto& source:windowsForManifest(definition,fromNs,toNs)) {
        check(cancel);if(!QFileInfo::exists(source.file))return false;
    }
    return true;
}
QString typedColumns(Projection projection,bool runtimeColumns) {
    if(runtimeColumns) {
        const QString common="s.id,s.receive_ns,NULL,s.engineering_value,s.quality,(f.source||'|'||f.channel),0,s.seq,s.logical,s.enum_text,s.raw_value,";
        return common+(projection==Projection::Replay?QString("s.raw_hex,s.source_hex,f.source,f.channel,s.bit_width"):QString("NULL,NULL,f.source,f.channel,s.bit_width"))
            +",s.runtime_applicability,s.runtime_raw_bit_width,s.runtime_raw_signed";
    }
    // Payload v4 keeps the historical 19-column projection shape so readers'
    // index mapping is stable; the nine columns dropped from the schema
    // (production_ns/segment/domain/enum_text/bit_width/quality/runtime_*)
    // are substituted with derived constants here and recomputed from the
    // static column definitions where a consumer still needs them.
    const QString common="s.id,s.receive_ns,NULL,s.engineering_value,CASE WHEN COALESCE(s.engineering_value,'')='' THEN 0 ELSE 1 END,(f.source||'|'||f.channel),0,s.seq,s.logical,NULL,s.raw_value,";
    return common+(projection==Projection::Replay?QString("s.raw_hex,s.source_hex,f.source,f.channel,NULL"):QString("NULL,NULL,f.source,f.channel,NULL"))
        +QString(",NULL,NULL,NULL");
}
TypedSample typedSample(const QSqlQuery& query,const SourceWindow& source,Projection projection) {
    TypedSample result;
    result.telemetryId=query.value(0).toString();result.receiveNs=query.value(1).toLongLong();
    if(!query.value(2).isNull())result.productionNs=query.value(2).toLongLong();
    result.timeNs=source.timeBasis=="production"?result.productionNs.value_or(0):result.receiveNs;
    result.engineeringValue=query.value(3).toDouble(&result.numericValid);
    result.numericValid=result.numericValid&&std::isfinite(result.engineeringValue)&&query.value(4).toInt()==int(DataQuality::Valid);
    result.quality=DataQuality(query.value(4).toInt());result.clockDomain=query.value(5).toString();
    result.segment=query.value(6).toLongLong();result.sequence=query.value(7).toLongLong();
    result.logicalFrame=query.value(8).toInt();result.enumText=query.value(9).toString();
    result.bitWidth=query.value(15).toInt();
    if(!query.value(16).isNull())result.runtimeApplicability=query.value(16).toInt();
    if(!query.value(17).isNull())result.runtimeRawBitWidth=query.value(17).toInt();
    if(!query.value(18).isNull())result.runtimeRawSigned=query.value(18).toBool();
    result.rawValue=query.value(10).toString();result.session=source.session;result.recordFile=source.recordFile;
    result.source=query.value(13).toString();result.channel=query.value(14).toString();
    if(projection==Projection::Replay) {
        result.engineeringText=engineeringText(query.value(3));
        result.rawHex=query.value(11).toString();result.sourceBytes=QByteArray::fromHex(query.value(12).toByteArray());
    }
    // Preserve the stored decoder/runtime slot here. Whether it represents a
    // physical raw observation is decided by the current definition at display.
    return result;
}
// Reads one telemetry variable's samples from the columnar sidecar, recovering
// the frame's source/channel from a pre-loaded frame lookup keyed by (seq,logical).
// Sample order inside a .col is decode order == (receive_ns, seq, logical), so a
// range scan [fromNs,toNs] with seq<=upperSequence matches the SQLite
// ORDER BY receive_ns,seq,logical result exactly. Samples whose frame is not in
// the current source window's frame table are skipped (multi-source safety).
static bool forEachTypedSampleColumnar(const SourceWindow& source,const QStringList& selected,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,Projection projection,TypedReadTimings* timings) {
    QElapsedTimer timer;timer.start();Connection catalog(source.file,true);
    if(timings){timings->connectionOpenNs+=timer.nsecsElapsed();++timings->sources;}
    timer.restart();const bool completed=HistorySampleStore::read(catalog.db,source.file,source.session,selected,source.fromNs,source.toNs,source.upperSequence,cancel,
        [&](const auto& sample){
            if(timings)++timings->rows;
            if(projection==Projection::Replay)return visitor(sample);
            // Preserve the public Plot projection: exact numeric/state values
            // remain available, physical byte payload is requested separately.
            auto projected=sample;projected.rawHex.clear();projected.sourceBytes.clear();
            return visitor(projected);
        });
    if(timings)timings->rowReadAndVisitNs+=timer.nsecsElapsed();
    return completed;
}
static QVector<LatestStreamBoundary> readRawBoundaryEventsProfiled(const QJsonArray& frozenBounds,qint64 fromNs,qint64 toNs,
    const std::atomic_bool& cancel,QJsonObject* diagnostics,QJsonArray* queryPlans,
    bool prepareFullPrefix=false,const std::function<void(const QJsonObject&)>& prefixProgress={}) {
    ScopedSqlMetrics sqlMetrics;QElapsedTimer total;total.start();ReadPhaseMetrics phase;
    QVector<LatestStreamBoundary> result;qint64 statements=0,elapsedNs=0,explainStatements=0,explainNs=0,indexBuildNs=0,indexedPackets=0;
    qint64 setupNs=0,prefixProbeNs=0,copyReadNs=0,copyWriteNs=0,commitNs=0,endpointNs=0,commits=0;
    bool prefixPlanCaptured=false,endpointPlanCaptured=false;int physicalSynchronous=0;QString physicalJournal="not_opened";
    int prefixSourcesCompleted=0;QJsonArray prefixSources;const qint64 prefixSourceCount=prepareFullPrefix?frozenBounds.size():0;
    for(const auto& value:frozenBounds) {
        check(cancel);const auto frozen=value.toObject();
        if(frozen.value("max_receive_ns").toString().toLongLong()<fromNs||frozen.value("min_receive_ns").toString().toLongLong()>toNs)continue;
        const QString record=frozen.value("record_file").toString(),session=frozen.value("session").toString();
        const qint64 upper=frozen.value("upper_sequence").toString().toLongLong();
        QElapsedTimer sourceTimer;sourceTimer.start();const qint64 sourcePacketsBefore=indexedPackets;
        QElapsedTimer open;open.start();Connection database(record,true);++phase.connectionCount;phase.connectionNs+=open.nsecsElapsed();
        QElapsedTimer timer;timer.start();QElapsedTimer step;step.start();auto schema=sql(database.db,"PRAGMA user_version");++statements;phase.execNs+=step.nsecsElapsed();step.restart();
        if(!schema.next()||(schema.value(0).toInt()!=1&&schema.value(0).toInt()!=3&&schema.value(0).toInt()!=4))fail(QStringLiteral("回放记录schema不受支持；原文件未修改。"));
        const int schemaVersion=schema.value(0).toInt();schema.finish();phase.consumeNs+=step.nsecsElapsed();
        if(frozen.contains("record_schema")&&schemaVersion!=frozen.value("record_schema").toInt())fail(QStringLiteral("固定回放记录schema已变化。"));
        step.restart();auto identity=sql(database.db,"SELECT id FROM session");++statements;phase.execNs+=step.nsecsElapsed();step.restart();
        if(!identity.next()||identity.value(0).toString()!=session)fail(QStringLiteral("固定回放记录会话已变化。"));identity.finish();phase.consumeNs+=step.nsecsElapsed();
        const QString physicalRoot=QDir(QFileInfo(record).absolutePath()).filePath(".history-index");
        if(!QDir().mkpath(physicalRoot))fail(QStringLiteral("无法创建物理报文旁路索引目录；原始记录未修改。"));
        const QString physicalFile=QDir(physicalRoot).filePath("physical-"+QFileInfo(record).completeBaseName()+QString("-s%1.sqlite").arg(schemaVersion));
        HistoryCacheCoordinator::registerRoot(QFileInfo(record).absolutePath());
        if(!QFileInfo::exists(physicalFile)){QString reason;if(!HistoryCacheCoordinator::diskWriteAllowed(65536,physicalFile,&reason))fail(reason);}
        auto physicalLease=HistoryCacheCoordinator::acquire({physicalFile});
        QLockFile physicalLock(lockFilePath(physicalFile+".lock"));
        if(!physicalLock.tryLock(1000))fail(QStringLiteral("物理报文索引正由另一定位任务更新，请重试。"));
        check(cancel);open.restart();Connection physical(physicalFile);++phase.connectionCount;phase.connectionNs+=open.nsecsElapsed();
        QElapsedTimer indexTimer;indexTimer.start();QElapsedTimer operation;operation.start();
        // This database is rebuildable metadata only. The original recording's
        // journal and reliability settings are never changed.
        auto journal=sql(physical.db,"PRAGMA journal_mode=WAL");if(!journal.next()||journal.value(0).toString().compare("wal",Qt::CaseInsensitive)!=0)fail(QStringLiteral("无法启用物理旁路索引WAL。"));physicalJournal="WAL";journal.finish();
        auto synchronous=sql(physical.db,"PRAGMA synchronous");if(synchronous.next())physicalSynchronous=synchronous.value(0).toInt();synchronous.finish();
        sql(physical.db,"CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT)");
        sql(physical.db,"CREATE TABLE IF NOT EXISTS physical_packet(seq INTEGER PRIMARY KEY,receive_ns INTEGER NOT NULL,source TEXT NOT NULL,channel TEXT NOT NULL)");
        sql(physical.db,"CREATE INDEX IF NOT EXISTS physical_packet_stream_receive ON physical_packet(source,channel,receive_ns,seq)");
        sql(physical.db,"CREATE TABLE IF NOT EXISTS physical_stream(source TEXT,channel TEXT,PRIMARY KEY(source,channel))");
        const QString expected=QString::fromUtf8(QJsonDocument(QJsonObject{{"session",session},{"schema",schemaVersion},{"record_file",QFileInfo(record).absoluteFilePath()}}).toJson(QJsonDocument::Compact));
        auto known=sql(physical.db,"SELECT value FROM metadata WHERE key='identity'");const bool identityKnown=known.next();
        if(identityKnown&&known.value(0).toString()!=expected)fail(QStringLiteral("物理索引记录身份不一致；请重建旁路索引，原始记录未修改。"));known.finish();
        if(!identityKnown){QSqlQuery saveIdentity(physical.db);saveIdentity.prepare("INSERT INTO metadata VALUES('identity',?)");saveIdentity.addBindValue(expected);exec(saveIdentity);}
        auto coverage=sql(physical.db,"SELECT value FROM metadata WHERE key='indexed_upper'");qint64 indexedUpper=coverage.next()?coverage.value(0).toLongLong():0;coverage.finish();
        const qint64 indexedUpperBefore=indexedUpper;
        setupNs+=operation.nsecsElapsed();
        // A late packet may have an earlier receive time. MAX(seq) is therefore
        // exact, whereas the last timestamp's sequence is not a safe prefix bound.
        // Without INDEXED BY, SQLite's MAX optimization walks the seq primary
        // key backwards through future packets. The time index is covering and
        // reads only the receive-time prefix, including late/backdated packets.
        const QString prefixStatement="SELECT COALESCE(MAX(seq),0) FROM packet INDEXED BY packet_time WHERE receive_ns<=:target AND seq<=:upper";
        qint64 requiredUpper=upper;
        if(!prepareFullPrefix&&indexedUpper<upper) {
            const auto bindPrefix=[&](QSqlQuery& query){query.bindValue(":target",toNs);query.bindValue(":upper",upper);};
            if(queryPlans&&!prefixPlanCaptured){step.restart();explainStatements+=explainOnce(database.db,prefixStatement,bindPrefix,"physical_prefix_probe",queryPlans);explainNs+=step.nsecsElapsed();prefixPlanCaptured=true;}
            operation.restart();QSqlQuery required(database.db);required.prepare(prefixStatement);bindPrefix(required);exec(required);required.next();requiredUpper=required.value(0).toLongLong();required.finish();prefixProbeNs+=operation.nsecsElapsed();
        } else if(!prepareFullPrefix&&indexedUpper>=upper) {
            // The sidecar's indexed_upper is a committed contiguous sequence
            // prefix. Once it reaches this frozen upper bound, endpoint SQL can
            // apply the exact receive-time cutoff directly; rescanning packet_time
            // to recompute MAX(seq) for every target is unnecessary.
            requiredUpper=upper;
        }
        QSqlQuery directory(physical.db),saveUpper(physical.db);QSet<QString> writtenStreams;
        directory.prepare("INSERT OR IGNORE INTO physical_stream VALUES(?,?)");saveUpper.prepare("INSERT OR REPLACE INTO metadata VALUES('indexed_upper',?)");
        while(indexedUpper<requiredUpper) {
            check(cancel);operation.restart();QSqlQuery packets(database.db);packets.prepare("SELECT seq,receive_ns,source,channel FROM packet WHERE seq>? AND seq<=? ORDER BY seq LIMIT 16384");packets.addBindValue(indexedUpper);packets.addBindValue(requiredUpper);exec(packets);
            QVector<QVariantList> rows;qint64 nextUpper=indexedUpper;
            while(packets.next()){check(cancel);nextUpper=packets.value(0).toLongLong();rows.append({packets.value(0),packets.value(1),packets.value(2),packets.value(3)});}packets.finish();
            copyReadNs+=operation.nsecsElapsed();
            if(nextUpper<=indexedUpper)fail(QStringLiteral("物理报文索引游标未推进。"));
            qint64 estimatedBytes=0;
            for(const auto& row:rows)estimatedBytes+=(64+row[2].toString().toUtf8().size()+row[3].toString().toUtf8().size())*5;
            QString budgetReason;if(!HistoryCacheCoordinator::diskWriteAllowed(estimatedBytes,physicalFile,&budgetReason))fail(budgetReason);
            operation.restart();
            if(!physical.db.transaction())fail(physical.db.lastError().text());
            try {
                for(int begin=0;begin<rows.size();begin+=128) {
                    check(cancel);const int count=qMin(128,int(rows.size())-begin);QStringList values;for(int i=0;i<count;++i)values.append("(?,?,?,?)");
                    QSqlQuery insert(physical.db);insert.prepare("INSERT OR IGNORE INTO physical_packet VALUES "+values.join(','));
                    for(int i=0;i<count;++i)for(const auto& field:rows[begin+i])insert.addBindValue(field);exec(insert);
                    for(int i=0;i<count;++i){const auto& row=rows[begin+i];const QString stream=row[2].toString()+QChar(31)+row[3].toString();
                        if(writtenStreams.contains(stream))continue;directory.bindValue(0,row[2]);directory.bindValue(1,row[3]);exec(directory);writtenStreams.insert(stream);}
                }
                check(cancel);
                saveUpper.bindValue(0,QString::number(nextUpper));exec(saveUpper);
                copyWriteNs+=operation.nsecsElapsed();operation.restart();
                if(!physical.db.commit())fail(physical.db.lastError().text());commitNs+=operation.nsecsElapsed();++commits;indexedUpper=nextUpper;indexedPackets+=rows.size();
            } catch(...) {physical.db.rollback();throw;}
        }
        check(cancel);
        if(prepareFullPrefix) {
            const bool complete=indexedUpper>=upper;
            if(!complete)fail(QStringLiteral("物理报文旁路索引未覆盖固定记录上界，不能标记区间准备完成。"));
            ++prefixSourcesCompleted;
            const qint64 added=indexedPackets-sourcePacketsBefore;
            QJsonObject sourceProgress{{"record_file",QFileInfo(record).fileName()},
                {"upper_sequence",QString::number(upper)},{"indexed_upper_before",QString::number(indexedUpperBefore)},
                {"indexed_upper_after",QString::number(indexedUpper)},{"packets_added",QString::number(added)},
                {"elapsed_ms",sourceTimer.elapsed()},{"complete",complete}};
            prefixSources.append(sourceProgress);
            if(prefixProgress)prefixProgress({{"phase","prepare_physical_boundary_indexes"},
                {"physical_index_source_completed",prefixSourcesCompleted},{"physical_index_source_count",prefixSourceCount},
                {"physical_index_packets_added",QString::number(indexedPackets)},
                {"physical_index_source_packets_added",QString::number(added)},
                {"physical_index_source_file",QFileInfo(record).fileName()},
                {"physical_index_source_indexed_upper_before",QString::number(indexedUpperBefore)},
                {"physical_index_source_indexed_upper_after",QString::number(indexedUpper)},
                {"physical_index_source_elapsed_ms",sourceTimer.elapsed()},
                {"physical_index_sources_complete",prefixSourcesCompleted==prefixSourceCount}});
        }
        indexBuildNs+=indexTimer.nsecsElapsed();
        const auto endpoint=[&](const QString& order){return "SELECT p.source,p.channel,p.receive_ns,p.seq FROM physical_stream d CROSS JOIN physical_packet p WHERE p.seq=(SELECT q.seq FROM physical_packet q WHERE q.source=d.source AND q.channel=d.channel AND q.receive_ns>=:lower AND q.receive_ns<=:target AND q.seq<=:upper ORDER BY q.receive_ns "+order+",q.seq "+order+" LIMIT 1)";};
        const QString statement=endpoint("ASC")+" UNION ALL "+endpoint("DESC")+" ORDER BY 3,4";
        const auto bind=[&](QSqlQuery& query){query.bindValue(":lower",fromNs);query.bindValue(":target",toNs);query.bindValue(":upper",upper);};
        if(queryPlans&&!endpointPlanCaptured){step.restart();explainStatements+=explainOnce(physical.db,statement,bind,"raw_boundary",queryPlans);explainNs+=step.nsecsElapsed();endpointPlanCaptured=true;}
        operation.restart();
        step.restart();QSqlQuery query(physical.db);query.prepare(statement);bind(query);phase.prepareBindNs+=step.nsecsElapsed();
        step.restart();exec(query);++statements;phase.execNs+=step.nsecsElapsed();step.restart();
        QHash<QString,LatestStreamBoundary> first,last;
        while(query.next()) {
            check(cancel);++phase.rows;LatestStreamBoundary boundary;boundary.window={QString{},record,session,QStringLiteral("receive"),upper,fromNs,toNs};
            boundary.source=query.value(0).toString();boundary.channel=query.value(1).toString();const auto stream=boundary.source+QChar(31)+boundary.channel;
            boundary.timeNs=query.value(2).toLongLong();boundary.sequence=query.value(3).toLongLong();boundary.rawBoundary=true;
            boundary.rawReceiveNs=boundary.timeNs;boundary.rawSequence=boundary.sequence;
            if(!first.contains(stream))first.insert(stream,boundary);last.insert(stream,boundary);
        }
        query.finish();phase.consumeNs+=step.nsecsElapsed();endpointNs+=operation.nsecsElapsed();elapsedNs+=timer.nsecsElapsed();
        for(auto it=first.begin();it!=first.end();++it){result.append(it.value());const auto end=last.value(it.key());if(end.sequence!=it->sequence)result.append(end);}
    }
    phase.totalNs=total.nsecsElapsed();auto rawPhase=phase.toJson();
    rawPhase.insert("physical_index_build_ms",double(indexBuildNs)/1000000.0);
    const QJsonObject physicalPhases{{"setup_ms",double(setupNs)/1000000.0},{"prefix_probe_ms",double(prefixProbeNs)/1000000.0},
        {"copy_read_ms",double(copyReadNs)/1000000.0},{"copy_write_ms",double(copyWriteNs)/1000000.0},
        {"commit_ms",double(commitNs)/1000000.0},{"endpoint_ms",double(endpointNs)/1000000.0},
        {"commit_count",commits},{"commit_batch_packets",16384},{"journal_mode",physicalJournal},{"synchronous",physicalSynchronous},
        {"scope","setup/prefix_probe/copy_read/copy_write/commit are included in physical_index_build_ms; endpoint is separate; prefix_probe and endpoint exclude EXPLAIN"}};
    rawPhase.insert("physical_index_phases",physicalPhases);
    rawPhase.insert("exec_scope","schema/record identity and endpoint SELECT exec; physical index setup/prefix probe/copy/commit are included in physical_index_build_ms");
    check(cancel);
    const bool fullPrefixComplete=prepareFullPrefix&&prefixSourcesCompleted==prefixSourceCount;
    if(diagnostics)*diagnostics={{"raw_boundary_statements",qint64(sqlMetrics.snapshot().statements)-explainStatements},{"raw_boundary_consume_ns",elapsedNs},
        {"raw_boundary_phase",rawPhase},{"raw_boundary_sql_exec",sqlMetrics.snapshot().toJson()},
        {"physical_index_build_ms",double(indexBuildNs)/1000000.0},{"physical_index_packets_added",indexedPackets},
        {"physical_index_prefix_complete",fullPrefixComplete},{"physical_index_source_count",prefixSourceCount},
        {"physical_index_sources_completed",prefixSourcesCompleted},{"physical_index_sources",prefixSources},
        {"physical_index_phases",physicalPhases},
        {"raw_boundary_explain_statements",explainStatements},{"raw_boundary_explain_ms",double(explainNs)/1000000.0}};
    return result;
}
QVector<LatestStreamBoundary> readRawBoundaryEvents(const QJsonArray& frozenBounds,qint64 fromNs,qint64 toNs,
    const std::atomic_bool& cancel,QJsonObject* diagnostics) {
    return readRawBoundaryEventsProfiled(frozenBounds,fromNs,toNs,cancel,diagnostics,nullptr);
}
QJsonObject preparePhysicalBoundaryIndexes(const QJsonArray& frozenBounds,const std::atomic_bool& cancel,
    const std::function<void(const QJsonObject&)>& progress) {
    if(frozenBounds.isEmpty())return {{"complete",true},{"source_count",0},{"packets_added","0"},
        {"elapsed_ms",0},{"scope","empty fixed recording set"}};
    qint64 fromNs=std::numeric_limits<qint64>::max(),toNs=std::numeric_limits<qint64>::min();
    for(const auto& value:frozenBounds) {
        const auto bound=value.toObject();bool fromOk=false,toOk=false;
        const qint64 from=bound.value("min_receive_ns").toString().toLongLong(&fromOk);
        const qint64 to=bound.value("max_receive_ns").toString().toLongLong(&toOk);
        if(!fromOk||!toOk||from>to)fail(QStringLiteral("固定记录缺少有效接收时间边界，无法准备物理报文索引。"));
        fromNs=qMin(fromNs,from);toNs=qMax(toNs,to);
    }
    QJsonObject diagnostics;QElapsedTimer timer;timer.start();
    const auto ignored=readRawBoundaryEventsProfiled(frozenBounds,fromNs,toNs,cancel,&diagnostics,nullptr,true,progress);
    Q_UNUSED(ignored);
    if(!diagnostics.value("physical_index_prefix_complete").toBool()
        ||diagnostics.value("physical_index_sources_completed").toInt()!=frozenBounds.size())
        fail(QStringLiteral("物理报文旁路索引未覆盖全部固定记录上界。"));
    const auto rawPhase=diagnostics.value("raw_boundary_phase").toObject();
    return {{"complete",true},{"source_count",frozenBounds.size()},
        {"packets_added",QString::number(diagnostics.value("physical_index_packets_added").toInteger())},
        {"elapsed_ms",timer.elapsed()},{"physical_index_build_ms",diagnostics.value("physical_index_build_ms")},
        {"physical_index_phases",diagnostics.value("physical_index_phases")},
        {"source_results",diagnostics.value("physical_index_sources")},
        {"scope","physical packet receive-time/source/channel/sequence metadata through each fixed upper_sequence; payloads not read"},
        {"prefix_prepare_phase_ms",rawPhase.value("total_ms")}};
}
QVector<LatestStreamBoundary> readRawWindowBoundaryEvents(const QJsonArray& frozenBounds,qint64 fromNs,qint64 toNs,
    const std::atomic_bool& cancel,QJsonObject* diagnostics) {
    ScopedSqlMetrics sqlMetrics;QElapsedTimer total;total.start();ReadPhaseMetrics phase;
    QVector<LatestStreamBoundary> result;
    for(const auto& value:frozenBounds) {
        check(cancel);const auto frozen=value.toObject();
        if(frozen.value("max_receive_ns").toString().toLongLong()<fromNs||frozen.value("min_receive_ns").toString().toLongLong()>toNs)continue;
        const QString record=frozen.value("record_file").toString(),session=frozen.value("session").toString();
        const qint64 upper=frozen.value("upper_sequence").toString().toLongLong();
        QElapsedTimer step;step.start();Connection database(record,true);++phase.connectionCount;phase.connectionNs+=step.nsecsElapsed();
        step.restart();auto schema=sql(database.db,"PRAGMA user_version");phase.execNs+=step.nsecsElapsed();
        if(!schema.next()||(schema.value(0).toInt()!=1&&schema.value(0).toInt()!=3&&schema.value(0).toInt()!=4))fail(QStringLiteral("回放记录schema不受支持；原文件未修改。"));
        if(frozen.contains("record_schema")&&schema.value(0).toInt()!=frozen.value("record_schema").toInt())fail(QStringLiteral("固定回放记录schema已变化。"));schema.finish();
        step.restart();auto identity=sql(database.db,"SELECT id FROM session");phase.execNs+=step.nsecsElapsed();
        if(!identity.next()||identity.value(0).toString()!=session)fail(QStringLiteral("固定回放记录会话已变化。"));identity.finish();
        step.restart();QSqlQuery query(database.db);
        query.prepare("SELECT seq,receive_ns,source,channel FROM packet INDEXED BY packet_time WHERE receive_ns>=? AND receive_ns<=? AND seq<=? ORDER BY receive_ns,seq");
        query.addBindValue(fromNs);query.addBindValue(toNs);query.addBindValue(upper);phase.prepareBindNs+=step.nsecsElapsed();
        step.restart();exec(query);phase.execNs+=step.nsecsElapsed();step.restart();
        while(query.next()) {
            check(cancel);++phase.rows;LatestStreamBoundary boundary;
            boundary.window={QString{},record,session,QStringLiteral("receive"),upper,fromNs,toNs};
            boundary.sequence=query.value(0).toLongLong();boundary.timeNs=query.value(1).toLongLong();
            boundary.source=query.value(2).toString();boundary.channel=query.value(3).toString();boundary.rawBoundary=true;
            boundary.rawSequence=boundary.sequence;boundary.rawReceiveNs=boundary.timeNs;
            result.append(std::move(boundary));
        }
        query.finish();phase.consumeNs+=step.nsecsElapsed();
    }
    check(cancel);phase.totalNs=total.nsecsElapsed();
    if(diagnostics)*diagnostics={{"raw_boundary_statements",qint64(sqlMetrics.snapshot().statements)},{"raw_boundary_phase",phase.toJson()},
        {"physical_index_packets_added",0},{"window_physical_metadata_rows",phase.rows},
        {"raw_boundary_policy","every physical packet in bounded receive-time window; restored prefix unchanged; no raw payload read or physical sidecar writes"},
        {"raw_boundary_sql_exec",sqlMetrics.snapshot().toJson()}};
    return result;
}

// Columnar latest-state resolution for one stream. Replaces the SQLite `sample`
// latest-sample PK lookup: for each selected id, scan the .col backwards from
// the range end and take the first sample whose frame maps to this stream's
// (source,channel). Mirrors ORDER BY receive_ns DESC,seq DESC,logical DESC
// LIMIT 1. Covers replayStateProjection too: the .col series is a superset of
// the sparse replay_state_sample projection, so reading it directly is at
// least as accurate (and matches the cursor's load()).
static QVector<LatestSample> latestSamplesColumnar(const LatestStreamBoundary& boundary,const QStringList& selected,
    qint64 fromNs,qint64 toNs,const std::atomic_bool& cancel,qint64* priorValidProbes) {
    Connection catalog(boundary.window.file,true);QHash<QString,LatestSample> latest;
    const auto observe=[&](const TypedSample& sample) {
        if(sample.source!=boundary.source||sample.channel!=boundary.channel)return true;
        auto it=latest.find(sample.telemetryId);
        const auto newer=[&]{return it==latest.end()||std::tie(sample.timeNs,sample.sequence,sample.logicalFrame)>std::tie(it->sample.timeNs,it->sample.sequence,it->sample.logicalFrame);};
        std::optional<qint64> valid=it==latest.end()?std::optional<qint64>{}:it->lastValidReceiveNs;
        if(sample.quality==DataQuality::Valid&&(!valid||sample.receiveNs>*valid))valid=sample.receiveNs;
        if(newer()){LatestSample value;value.sample=sample;value.lastValidReceiveNs=valid;latest.insert(sample.telemetryId,std::move(value));}
        else it->lastValidReceiveNs=valid;
        return true;
    };
    HistorySampleStore::read(catalog.db,boundary.window.file,boundary.window.session,selected,fromNs,toNs,boundary.window.upperSequence,cancel,observe);
    // Sparse state is a state checkpoint, never complete sample coverage.
    if(boundary.window.replayStateProjection)for(const auto& id:selected) {
        check(cancel);QSqlQuery query(catalog.db);query.prepare("SELECT "+typedColumns(Projection::Replay,true)+" FROM replay_state_sample s JOIN frame f ON f.seq=s.seq AND f.logical=s.logical WHERE s.id=? AND s.receive_ns>=? AND s.receive_ns<=? AND s.seq<=? ORDER BY s.receive_ns,s.seq,s.logical");
        query.addBindValue(id);query.addBindValue(fromNs);query.addBindValue(toNs);query.addBindValue(boundary.window.upperSequence);exec(query);
        while(query.next())observe(typedSample(query,boundary.window,Projection::Replay));
    }
    QVector<LatestSample> result;for(const auto& id:selected)if(latest.contains(id)){auto value=latest.value(id);if(value.sample.quality!=DataQuality::Valid)++*priorValidProbes;result.append(std::move(value));}return result;
}

LatestState readLatestState(const QString& file,qint64 fromNs,qint64 toNs,
    const QString& timeline,const QJsonArray& frozenBounds,const std::atomic_bool& cancel,const QStringList& subset,QJsonArray* queryPlans) {
    Q_UNUSED(timeline); // production-time basis removed with payload v4 (receive time only)
    auto cacheLease=HistoryCacheCoordinator::acquireResult(file);
    ScopedSqlMetrics sqlMetrics;
    check(cancel);QElapsedTimer total;total.start();LatestState result;
    qint64 statements=0,sqlConsumeNs=0,frameSelects=0,rawSelects=0,batchSelects=0,idProbes=0,stateIdProbes=0,priorValidProbes=0,conversionNs=0,explainStatements=0;
    ReadPhaseMetrics manifestPhase,framePhase,samplePhase;QJsonObject rawMetrics;qint64 explainNs=0;
    QJsonObject definition;QElapsedTimer step;step.start();
    {
        QElapsedTimer open;open.start();Connection database(file,true);++manifestPhase.connectionCount;manifestPhase.connectionNs+=open.nsecsElapsed();
        QElapsedTimer read;read.start();auto query=sql(database.db,"SELECT json FROM indexed_manifest WHERE id=1");++statements;manifestPhase.execNs+=read.nsecsElapsed();read.restart();
        if(!query.next())fail("查询结果索引清单缺失。");
        definition=QJsonDocument::fromJson(query.value(0).toByteArray()).object();++manifestPhase.rows;query.finish();manifestPhase.consumeNs+=read.nsecsElapsed();
    }
    manifestPhase.totalNs=step.nsecsElapsed();sqlConsumeNs+=manifestPhase.totalNs;
    HistoryCacheCoordinator::registerResult(file,definition,false);
    auto sourceLease=HistoryCacheCoordinator::acquireResult(file);
    // Payload v4 dropped production_ns: the sample cache stores receive time only.
    fromNs=qMax(fromNs,definition.value("from_ns").toString().toLongLong());
    toNs=qMin(toNs,definition.value("to_ns").toString().toLongLong());
    if(fromNs>toNs){result.diagnostics={{"sql_exec",sqlMetrics.snapshot().toJson()},{"latest_state_samples",0}};return result;}
    const auto available=ids(definition);const QSet<QString> availableSet(available.begin(),available.end());
    auto selected=subset.isEmpty()?available:subset;selected.removeDuplicates();
    for(const auto& id:selected)if(!availableSet.contains(id))fail(QStringLiteral("变量不属于本次已完成查询：")+id);
    const auto windows=windowsForManifest(definition,fromNs,toNs);
    const auto key=[](const QString& source,const QString& channel){return source+QChar(31)+channel;};
    const auto newer=[](const LatestStreamBoundary& a,const LatestStreamBoundary& b) {
        if(a.timeNs!=b.timeNs)return a.timeNs>b.timeNs;
        if(a.window.session!=b.window.session)return a.window.session>b.window.session;
        if(a.sequence!=b.sequence)return a.sequence>b.sequence;
        return a.logicalFrame>b.logicalFrame;
    };
    QHash<QString,LatestStreamBoundary> indexedLatest;
    // First establish all final stream boundaries. Do not run thousands of ID
    // lookups in old recordings whose results will subsequently be discarded.
    for(const auto& window:windows) {
        check(cancel);QElapsedTimer phaseTotal;phaseTotal.start();QElapsedTimer open;open.start();Connection database(window.file,true);++framePhase.connectionCount;framePhase.connectionNs+=open.nsecsElapsed();const QString clock=QStringLiteral("receive_ns");
        auto directory=sql(database.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='frame_stream'");++statements;
        const bool hasDirectory=directory.next();directory.finish();
        const QString statement=hasDirectory?QString("SELECT f.source,f.channel,(f.source||'|'||f.channel),0,f.")+clock+",f.seq,f.logical FROM frame_stream d CROSS JOIN frame f WHERE f.rowid=(SELECT p.rowid FROM frame p "
            "WHERE p.source=d.source AND p.channel=d.channel AND p."+clock+">=:lower AND p."+clock+"<=:target AND p.seq<=:upper"
            " ORDER BY p."+clock+" DESC,p.seq DESC,p.logical DESC LIMIT 1) ORDER BY f."+clock+" DESC,f.seq DESC,f.logical DESC":
            "WITH newest AS (SELECT source,channel,MAX("+clock+") stamp FROM frame WHERE "+clock+">=:lower AND "+clock+"<=:target AND seq<=:upper GROUP BY source,channel) "
            "SELECT f.source,f.channel,(f.source||'|'||f.channel),0,f."+clock+",f.seq,f.logical FROM newest n JOIN frame f ON f.source=n.source AND f.channel=n.channel AND f."+clock+"=n.stamp WHERE f.seq<=:upper"
            " ORDER BY f."+clock+" DESC,f.seq DESC,f.logical DESC";
        const auto bind=[&](QSqlQuery& query){query.bindValue(":lower",fromNs);query.bindValue(":target",toNs);query.bindValue(":upper",window.upperSequence);};
        if(queryPlans&&frameSelects==0){step.restart();explainStatements+=explainOnce(database.db,statement,bind,"frame_boundary",queryPlans);explainNs+=step.nsecsElapsed();}
        step.restart();QSqlQuery query(database.db);query.prepare(statement);bind(query);framePhase.prepareBindNs+=step.nsecsElapsed();
        step.restart();QElapsedTimer execution;execution.start();exec(query);framePhase.execNs+=execution.nsecsElapsed();++statements;++frameSelects;QSet<QString> seen;QElapsedTimer consume;consume.start();
        while(query.next()) {
            check(cancel);++framePhase.rows;LatestStreamBoundary boundary;boundary.window=window;boundary.source=query.value(0).toString();boundary.channel=query.value(1).toString();
            const auto stream=key(boundary.source,boundary.channel);if(seen.contains(stream))continue;seen.insert(stream);
            boundary.clockDomain=query.value(2).toString();boundary.segment=query.value(3).toLongLong();boundary.timeNs=query.value(4).toLongLong();
            boundary.sequence=query.value(5).toLongLong();boundary.logicalFrame=query.value(6).toInt();boundary.indexed=true;
            if(!indexedLatest.contains(stream)||newer(boundary,indexedLatest.value(stream)))indexedLatest.insert(stream,boundary);
        }
        query.finish();framePhase.consumeNs+=consume.nsecsElapsed();sqlConsumeNs+=step.nsecsElapsed();framePhase.totalNs+=phaseTotal.nsecsElapsed();
    }
    QHash<QString,LatestStreamBoundary> latest=indexedLatest;
    if(!frozenBounds.isEmpty()) {
        QHash<QString,LatestStreamBoundary> physical;
        for(const auto& boundary:readRawBoundaryEventsProfiled(frozenBounds,fromNs,toNs,cancel,&rawMetrics,queryPlans)) {
            const auto stream=key(boundary.source,boundary.channel);
            if(!physical.contains(stream)||newer(boundary,physical.value(stream)))physical.insert(stream,boundary);
        }
        rawSelects=rawMetrics.value("raw_boundary_statements").toInteger();statements+=rawSelects;sqlConsumeNs+=rawMetrics.value("raw_boundary_consume_ns").toInteger();
        explainStatements+=rawMetrics.value("raw_boundary_explain_statements").toInteger();explainNs+=qint64(rawMetrics.value("raw_boundary_explain_ms").toDouble()*1000000.0);
        latest.clear();
        for(auto it=physical.begin();it!=physical.end();++it) {
            auto boundary=it.value();const auto indexed=indexedLatest.constFind(it.key());
            if(indexed!=indexedLatest.cend()&&indexed->window.session==boundary.window.session
                &&QFileInfo(indexed->window.recordFile).absoluteFilePath().compare(QFileInfo(boundary.window.recordFile).absoluteFilePath(),Qt::CaseInsensitive)==0) {
                auto merged=indexed.value();merged.rawBoundary=true;merged.rawReceiveNs=boundary.rawReceiveNs;merged.rawSequence=boundary.rawSequence;boundary=std::move(merged);
            }
            latest.insert(it.key(),boundary);
        }
    }
    QStringList streams=latest.keys();streams.sort();
    for(const auto& stream:streams) {
        check(cancel);const auto boundary=latest.value(stream);result.boundaries.append(boundary);
        if(!boundary.indexed)continue; // A real new recording can have no decodable/current-protocol samples yet.
        {
            Connection sampleCatalog(boundary.window.file,true);
            if(HistorySampleStore::isColumnar(sampleCatalog.db)) {
                for(const auto& v:latestSamplesColumnar(boundary,selected,fromNs,toNs,cancel,&priorValidProbes))result.samples.append(v);
                continue;
            }
        }
        QElapsedTimer phaseTotal;phaseTotal.start();QElapsedTimer open;open.start();Connection database(boundary.window.file,true);++samplePhase.connectionCount;samplePhase.connectionNs+=open.nsecsElapsed();const QString clock=QStringLiteral("receive_ns");
        bool stateProjection=boundary.window.replayStateProjection;
        const bool sampleRuntime=hasRuntimeColumns(database.db,"sample");
        if(stateProjection){auto table=sql(database.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='replay_state_sample'");++statements;stateProjection=table.next();table.finish();}
        const bool stateRuntime=stateProjection&&hasRuntimeColumns(database.db,"replay_state_sample");
        constexpr int batchSize=256;
        QSqlQuery query(database.db);QString preparedStatement;
        for(qsizetype begin=0;begin<selected.size();begin+=batchSize) {
            check(cancel);const int count=int(qMin<qsizetype>(batchSize,selected.size()-begin));QStringList placeholders;
            for(int i=0;i<count;++i)placeholders.append(QString("(:id%1)").arg(i));
            // The wanted rows drive PK lookups. Each ID still performs an indexed
            // probe; batching removes Qt prepare/exec overhead, not that real work.
            QString statement="WITH wanted(id) AS (VALUES "+placeholders.join(',')+") SELECT "+typedColumns(Projection::Replay,sampleRuntime)+
                ",CASE WHEN COALESCE(s.engineering_value,'')<>'' THEN s.receive_ns ELSE (SELECT v.receive_ns FROM sample v JOIN frame vf ON vf.seq=v.seq AND vf.logical=v.logical "
                "WHERE v.id=s.id AND v."+clock+">=:lower AND v."+clock+"<=:target AND v.seq<=:upper AND vf.source=f.source AND vf.channel=f.channel AND COALESCE(v.engineering_value,'')<>'' ORDER BY v."+clock+" DESC,v.seq DESC,v.logical DESC LIMIT 1) END "
                "FROM wanted w CROSS JOIN sample s CROSS JOIN frame f WHERE s.rowid=(SELECT p.rowid FROM sample p JOIN frame pf ON pf.seq=p.seq AND pf.logical=p.logical "
                "WHERE p.id=w.id AND p."+clock+">=:lower AND p."+clock+"<=:target AND p.seq<=:upper AND pf.source=:source AND pf.channel=:channel "
                "ORDER BY p."+clock+" DESC,p.seq DESC,p.logical DESC LIMIT 1) AND f.seq=s.seq AND f.logical=s.logical";
            if(stateProjection) {
                stateIdProbes+=2*count;
                const QStringList tables{QStringLiteral("sample"),QStringLiteral("replay_state_sample")};
                QStringList validCandidates,candidates,payloads;
                for(const auto& table:tables)validCandidates.append("SELECT * FROM (SELECT v.receive_ns,v."+clock+" stamp,v.seq,v.logical FROM "+table+" v JOIN frame vf ON vf.seq=v.seq AND vf.logical=v.logical "
                    "WHERE v.id=s.id AND v."+clock+">=:lower AND v."+clock+"<=:target AND v.seq<=:upper AND vf.source=f.source AND vf.channel=f.channel AND COALESCE(v.engineering_value,'')<>'' "
                    "ORDER BY v."+clock+" DESC,v.seq DESC,v.logical DESC LIMIT 1)");
                const QString lastValid="CASE WHEN COALESCE(s.engineering_value,'')<>'' THEN s.receive_ns ELSE (SELECT receive_ns FROM ("+validCandidates.join(" UNION ALL ")+") ORDER BY stamp DESC,seq DESC,logical DESC LIMIT 1) END last_valid_receive";
                for(int origin=0;origin<tables.size();++origin) {
                    const auto& table=tables[origin];
                    // Only identity/order keys enter the window's temporary
                    // rows. Large HEX/array text and last-valid probes belong
                    // exclusively to the one winning real sample.
                    candidates.append("SELECT w.id,"+QString::number(origin)+" origin,s.rowid payload_rowid,s."+clock+" sort_time,s.seq,s.logical FROM wanted w CROSS JOIN "+table+" s "
                        "WHERE s.rowid=(SELECT p.rowid FROM "+table+" p JOIN frame pf ON pf.seq=p.seq AND pf.logical=p.logical WHERE p.id=w.id "
                        "AND p."+clock+">=:lower AND p."+clock+"<=:target AND p.seq<=:upper AND pf.source=:source AND pf.channel=:channel ORDER BY p."+clock+" DESC,p.seq DESC,p.logical DESC LIMIT 1)");
                    payloads.append("SELECT "+typedColumns(Projection::Replay,origin==0?sampleRuntime:stateRuntime)+","+lastValid+" FROM winners w CROSS JOIN "+table+" s CROSS JOIN frame f "
                        "WHERE w.origin="+QString::number(origin)+" AND s.rowid=w.payload_rowid AND f.seq=s.seq AND f.logical=s.logical");
                }
                statement="WITH wanted(id) AS (VALUES "+placeholders.join(',')+"), candidates AS ("+candidates.join(" UNION ALL ")+"), ranked AS (SELECT candidates.*,ROW_NUMBER() OVER(PARTITION BY id ORDER BY sort_time DESC,seq DESC,logical DESC,origin ASC) ordinal FROM candidates), "
                    "winners AS MATERIALIZED (SELECT id,origin,payload_rowid FROM ranked WHERE ordinal=1) "+payloads.join(" UNION ALL ");
            }
            const auto bind=[&](QSqlQuery& query) {
                for(int i=0;i<count;++i)query.bindValue(QString(":id%1").arg(i),selected[begin+i]);
                query.bindValue(":lower",fromNs);query.bindValue(":target",toNs);
                query.bindValue(":upper",boundary.window.upperSequence);query.bindValue(":source",boundary.source);query.bindValue(":channel",boundary.channel);
            };
            if(queryPlans&&batchSelects==0) {
                step.restart();explainStatements+=explainOnce(database.db,statement,bind,"latest_sample",queryPlans);explainNs+=step.nsecsElapsed();
            }
            step.restart();if(preparedStatement!=statement){query.prepare(statement);preparedStatement=statement;}bind(query);samplePhase.prepareBindNs+=step.nsecsElapsed();
            step.restart();QElapsedTimer execution;execution.start();exec(query);samplePhase.execNs+=execution.nsecsElapsed();++statements;++batchSelects;idProbes+=count;QElapsedTimer consume;consume.start();
            while(query.next()) {
                check(cancel);++samplePhase.rows;QElapsedTimer conversion;conversion.start();LatestSample value;value.sample=typedSample(query,boundary.window,Projection::Replay);
                if(!query.value(19).isNull())value.lastValidReceiveNs=query.value(19).toLongLong();
                if(value.sample.quality!=DataQuality::Valid)++priorValidProbes;
                result.samples.append(std::move(value));conversionNs+=conversion.nsecsElapsed();
            }
            query.finish();samplePhase.consumeNs+=consume.nsecsElapsed();sqlConsumeNs+=step.nsecsElapsed();
        }
        samplePhase.totalNs+=phaseTotal.nsecsElapsed();
    }
    result.diagnostics={{"latest_state_sql_statements",qint64(sqlMetrics.snapshot().statements)},{"sql_exec",sqlMetrics.snapshot().toJson()},{"frame_boundary_selects",frameSelects},{"raw_boundary_statements",rawSelects},
        {"sample_batch_statements",batchSelects},{"explain_statements",explainStatements},{"requested_id_probes",idProbes},{"prior_valid_probes",priorValidProbes},
        {"sql_consume_ms",double(sqlConsumeNs)/1000000.0},{"typed_conversion_ms",double(conversionNs)/1000000.0},
        {"latest_state_total_ms",double(total.nsecsElapsed())/1000000.0},{"latest_state_samples",result.samples.size()},{"latest_state_streams",result.boundaries.size()}};
    const auto rawPhase=rawMetrics.value("raw_boundary_phase").toObject();
    result.diagnostics.insert("latest_state_phases",QJsonObject{{"manifest",manifestPhase.toJson()},
        {"frame_boundary",framePhase.toJson()},{"raw_boundary",rawPhase},{"latest_sample",samplePhase.toJson()}});
    result.diagnostics.insert("connection_open_count",manifestPhase.connectionCount+framePhase.connectionCount+samplePhase.connectionCount+rawPhase.value("connection_open_count").toInteger());
    result.diagnostics.insert("connection_open_ms",double(manifestPhase.connectionNs+framePhase.connectionNs+samplePhase.connectionNs)/1000000.0+rawPhase.value("connection_open_ms").toDouble());
    result.diagnostics.insert("prepare_bind_ms",double(manifestPhase.prepareBindNs+framePhase.prepareBindNs+samplePhase.prepareBindNs)/1000000.0+rawPhase.value("prepare_bind_ms").toDouble());
    result.diagnostics.insert("explain_ms",double(explainNs)/1000000.0);
    result.diagnostics.insert("state_projection_id_probes",stateIdProbes);
    result.diagnostics.insert("physical_index_build_ms",rawMetrics.value("physical_index_build_ms"));
    result.diagnostics.insert("physical_index_packets_added",rawMetrics.value("physical_index_packets_added"));
    result.diagnostics.insert("physical_index_phases",rawMetrics.value("physical_index_phases"));
    result.diagnostics.insert("timing_scope","latest_state_total_ms includes all phases and optional EXPLAIN; sql_consume_ms includes manifest full time, frame/sample exec plus row consumption, and raw boundary work excluding record connection open (raw includes physical sidecar connection/setup/copy, prepare/bind and optional EXPLAIN); physical_index_build_ms is included in raw_boundary total; typed_conversion_ms is included in latest_sample row_consume_ms; sql_exec includes optional EXPLAIN");
    return result;
}

void forEachTypedSample(const QString& file,const QStringList& requested,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,Projection projection,
    std::optional<qint64> fromNs,std::optional<qint64> toNs) {
    if(!visitor)return;check(cancel);
    auto cacheLease=HistoryCacheCoordinator::acquireResult(file);
    const auto definition=manifest(file);
    forEachTypedSample(definition,cacheLease,requested,cancel,visitor,projection,fromNs,toNs);
}
void forEachTypedSample(const QJsonObject& definition,const QStringList& requested,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,Projection projection,
    std::optional<qint64> fromNs,std::optional<qint64> toNs) {
    if(!visitor)return;check(cancel);
    const auto windows=windowsForManifest(definition,fromNs.value_or(definition.value("from_ns").toString().toLongLong()),
        toNs.value_or(definition.value("to_ns").toString().toLongLong()));
    QStringList files;for(const auto& source:windows)files.append(source.file);
    auto sourceLease=HistoryCacheCoordinator::acquire(files);
    forEachTypedSample(definition,sourceLease,requested,cancel,visitor,projection,fromNs,toNs);
}
void forEachTypedSample(const QJsonObject& definition,std::shared_ptr<void> sourceOwner,
    const QStringList& requested,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,Projection projection,
    std::optional<qint64> fromNs,std::optional<qint64> toNs,TypedReadTimings* timings) {
    if(timings)*timings={};
    if(!visitor)return;check(cancel);
    const auto available=ids(definition);
    auto selected=requested.isEmpty()?available:requested;selected.removeDuplicates();
    for(const auto& id:selected)if(!available.contains(id))fail(QStringLiteral("变量不属于本次已完成查询：")+id);
    const auto windows=windowsForManifest(definition,fromNs.value_or(definition.value("from_ns").toString().toLongLong()),
        toNs.value_or(definition.value("to_ns").toString().toLongLong()));
    if(!windows.isEmpty()&&!sourceOwner)fail(QStringLiteral("读取绘图样本需要有效的缓存使用凭证。"));
    for(const auto& source:windows) {
        QString phase=QStringLiteral("open"),activeId;
        try {
        // Payload-v4 columnar sidecar: when present, stream samples from the
        // mmap .col files (source/channel recovered from the frame table) and
        // skip the SQLite sample-table pagination entirely.
        Connection sampleCatalog(source.file,true);
        if(HistorySampleStore::isColumnar(sampleCatalog.db)) {
            if(!forEachTypedSampleColumnar(source,selected,cancel,visitor,projection,timings))return;
            continue;
        }
        QElapsedTimer connectionTimer;if(timings)connectionTimer.start();
        Connection database(source.file,true);
        const bool runtimeColumns=hasRuntimeColumns(database.db,"sample");
        if(timings){timings->connectionOpenNs+=connectionTimer.nsecsElapsed();++timings->sources;}
        const QString time=QStringLiteral("receive_ns"); // payload v4: production_ns dropped
        for(const auto& id:selected) {
            activeId=id;
            qint64 previousTime=0,previousSequence=0;int previousLogical=0;bool started=false;
            for(;;) {
                check(cancel);QSqlQuery query(database.db);
                QString statement="SELECT "+typedColumns(projection,runtimeColumns)+" FROM sample s";
                statement+=" JOIN frame f ON f.seq=s.seq AND f.logical=s.logical";
                statement+=" WHERE s.id=? AND s."+time+">=? AND s."+time+"<=? AND s.seq<=?";
                if(started)statement+=" AND s."+time+">=? AND (s."+time+",s.seq,s.logical)>(?,?,?)";
                statement+=" ORDER BY s."+time+",s.seq,s.logical LIMIT 4096";
                const auto queryFailure=[&](const QString& operation){const auto error=query.lastError();
                    fail(QStringLiteral("%1 SQLite native=%2: %3; SQL=%4").arg(operation,error.nativeErrorCode(),error.text(),statement));};
                phase=QStringLiteral("prepare");if(!query.prepare(statement))queryFailure(phase);
                query.addBindValue(id);query.addBindValue(source.fromNs);query.addBindValue(source.toNs);query.addBindValue(source.upperSequence);
                if(started){query.addBindValue(previousTime);query.addBindValue(previousTime);query.addBindValue(previousSequence);query.addBindValue(previousLogical);}
                phase=QStringLiteral("execute");QElapsedTimer statementTimer;if(timings)statementTimer.start();
                try{exec(query);}catch(const std::exception&){queryFailure(phase);}
                if(timings)timings->statementExecNs+=statementTimer.nsecsElapsed();
                phase=QStringLiteral("step");QElapsedTimer rowTimer;if(timings)rowTimer.start();int count=0;
                while(query.next()) {
                    check(cancel);const auto sample=typedSample(query,source,projection);
                    previousTime=sample.timeNs;previousSequence=sample.sequence;previousLogical=sample.logicalFrame;started=true;++count;
                    if(timings)++timings->rows;
                    if(!visitor(sample)){if(timings)timings->rowReadAndVisitNs+=rowTimer.nsecsElapsed();return;}
                }
                if(query.lastError().isValid())queryFailure(phase);
                if(timings)timings->rowReadAndVisitNs+=rowTimer.nsecsElapsed();
                query.finish();if(count<4096)break;
            }
        }
        }catch(const std::exception& error){
            const QString message=QString::fromUtf8(error.what());if(message==QStringLiteral("CANCELLED"))throw;
            fail(QStringLiteral("绘图样本读取失败 [%1] id=%2 phase=%3: %4").arg(source.file,activeId,phase,message));
        }
    }
}
void forEachPlotSample(const QJsonObject& definition,std::shared_ptr<void> sourceOwner,
    const QStringList& requested,const std::atomic_bool& cancel,const std::function<bool(const TypedSample&)>& visitor,
    std::optional<qint64> fromNs,std::optional<qint64> toNs,bool rawMode,TypedReadTimings* timings) {
    if(timings)*timings={};if(!visitor)return;check(cancel);
    if(definition.value("sample_store").toString()!="columnar-v3") {
        forEachTypedSample(definition,sourceOwner,requested,cancel,visitor,Projection::Replay,fromNs,toNs,timings);return;
    }
    const auto selected=requested.isEmpty()?ids(definition):requested;
    for(const auto& id:selected)if(!ids(definition).contains(id))fail(QStringLiteral("变量不属于本次已完成查询：")+id);
    const auto windows=windowsForManifest(definition,fromNs.value_or(definition.value("from_ns").toString().toLongLong()),toNs.value_or(definition.value("to_ns").toString().toLongLong()));
    if(!windows.isEmpty()&&!sourceOwner)fail(QStringLiteral("绘图读取需要有效缓存使用凭证。"));
    for(const auto& source:windows) {
        check(cancel);QElapsedTimer timer;timer.start();Connection catalog(source.file,true);
        if(timings){timings->connectionOpenNs+=timer.nsecsElapsed();++timings->sources;}timer.restart();
        const bool complete=HistorySampleStore::readPlot(catalog.db,source.file,source.session,selected,source.fromNs,source.toNs,source.upperSequence,cancel,
            [&](const auto& sample){if(timings)++timings->rows;return visitor(sample);},rawMode);
        if(timings)timings->rowReadAndVisitNs+=timer.nsecsElapsed();if(!complete)return;
    }
}
bool exists(const QString& file) {
    Connection database(file,true);
    auto query=sql(database.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='indexed_manifest'");
    return query.next();
}
// Builds the indexed result (frame_refs membership + per-id sample counts) from
// the columnar sidecar instead of the SQLite sample table. The frame table (seq,
// logical, receive_ns, source, channel) stays in SQLite — it is small (frames,
// not samples) and is the join key that recovers source/channel per sample.
static QJsonObject createColumnar(const QString& file,const QJsonObject& definition,const std::atomic_bool& cancel) {
    HistoryCacheCoordinator::registerTemporary(file);
    auto outputLease=HistoryCacheCoordinator::acquire({file});
    QStringList sourceFiles;for(const auto& value:definition.value("sources").toArray())sourceFiles.append(value.toObject().value("file").toString());
    auto sourceLease=HistoryCacheCoordinator::acquire(sourceFiles);
    check(cancel);QElapsedTimer total;total.start();qint64 memberMs=0,countMs=0,orderMs=0; Connection output(file);
    sql(output.db,"CREATE TABLE indexed_manifest(id INTEGER PRIMARY KEY,json TEXT NOT NULL,sampling TEXT NOT NULL)");
    const bool onlySamples=definition.value("result_view").toString()=="samples";
    if(!onlySamples) {
        sql(output.db,"CREATE TABLE frame_pending(source_index INTEGER,seq INTEGER,logical INTEGER,time_ns INTEGER,domain TEXT,segment INTEGER,session TEXT,PRIMARY KEY(source_index,seq,logical))");
        sql(output.db,"CREATE TABLE frame_refs(row_id INTEGER PRIMARY KEY,source_index INTEGER,seq INTEGER,logical INTEGER,time_ns INTEGER,domain TEXT,segment INTEGER,session TEXT)");
    }
    QSqlQuery save(output.db); save.prepare("INSERT INTO indexed_manifest VALUES(1,?,'raw')");
    auto storedDefinition=definition;storedDefinition.insert("state","BUILDING");
    save.addBindValue(QString::fromUtf8(QJsonDocument(storedDefinition).toJson(QJsonDocument::Compact))); exec(save);
    const auto selected=ids(definition); const auto sources=definition.value("sources").toArray();
    const bool samplesOnly=definition.value("result_view").toString()=="samples";
    const qint64 fromNs=definition.value("from_ns").toString().toLongLong();
    const qint64 toNs=definition.value("to_ns").toString().toLongLong();
    qint64 sampleCount=0; QJsonArray plans; QSet<QString> foundIds;QHash<QString,qint64> sampleCounts;
    for (int index=0;index<sources.size();++index) {
        check(cancel); const auto source=sources[index].toObject();
        const QString sourceFile=source.value("file").toString();
        const qint64 upper=source.value("upper_sequence").toString().toLongLong();
        const QString session=source.value("session").toString();
        Connection database(sourceFile,true);
        if(!HistorySampleStore::isColumnar(database.db))fail(QStringLiteral("完整列式样本清单缺失，请重新查询。"));
        if(!samplesOnly&&!output.db.transaction())fail(output.db.lastError().text());
        QVector<TypedSample> frameBatch;frameBatch.reserve(128);
        const auto flushFrameBatch=[&] {
            if(frameBatch.isEmpty())return;QStringList placeholders;for(int i=0;i<frameBatch.size();++i)placeholders.append("(?,?,?,?,?,?,?)");
            QSqlQuery insert(output.db);insert.prepare("INSERT OR IGNORE INTO frame_pending VALUES "+placeholders.join(','));
            for(const auto& sample:frameBatch){insert.addBindValue(index);insert.addBindValue(sample.sequence);insert.addBindValue(sample.logicalFrame);
                insert.addBindValue(sample.timeNs);insert.addBindValue(sample.clockDomain);insert.addBindValue(sample.segment);insert.addBindValue(session);}
            exec(insert);frameBatch.clear();
        };
        QElapsedTimer countTimer;countTimer.start();
        QStringList scanIds=selected;
        if(samplesOnly) {
            scanIds.clear();const auto listed=HistorySampleStore::blocks(database.db,sourceFile,session,selected,fromNs,toNs,upper);
            for(const auto& id:selected) {
                QVector<HistorySampleStore::Block> column;for(const auto& block:listed)if(block.id==id)column.append(block);
                std::sort(column.begin(),column.end(),[](const auto& a,const auto& b){return a.minSequence<b.minSequence;});
                bool whole=true;qint64 endSequence=-1,count=0;
                for(const auto& block:column){if(block.minTime<fromNs||block.maxTime>toNs||block.maxSequence>upper||block.minSequence<=endSequence){whole=false;break;}endSequence=block.maxSequence;count+=block.count;}
                if(!whole){scanIds.append(id);continue;}
                if(count){sampleCount+=count;sampleCounts[id]+=count;foundIds.insert(id);}
            }
        }
        if(!scanIds.isEmpty())HistorySampleStore::read(database.db,sourceFile,session,scanIds,fromNs,toNs,upper,cancel,[&](const TypedSample& sample) {
            ++sampleCount;++sampleCounts[sample.telemetryId];foundIds.insert(sample.telemetryId);
            if(!samplesOnly){frameBatch.append(sample);if(frameBatch.size()>=128)flushFrameBatch();}
            return true;
        });
        flushFrameBatch();countMs+=countTimer.elapsed();
        if(!samplesOnly&&!output.db.commit())fail(output.db.lastError().text());
    }
    check(cancel);
    qint64 rowCount=0;
    if(!samplesOnly) {
        if (!output.db.transaction()) fail(output.db.lastError().text());QElapsedTimer timer;timer.start();
        sql(output.db,"INSERT INTO frame_refs(source_index,seq,logical,time_ns,domain,segment,session) SELECT source_index,seq,logical,time_ns,domain,segment,session FROM frame_pending ORDER BY time_ns,domain,segment,session,seq,logical,source_index");
        sql(output.db,"DROP TABLE frame_pending");
        if(!output.db.commit())fail(output.db.lastError().text());
        auto rows=sql(output.db,"SELECT COUNT(*) FROM frame_refs");rows.next();rowCount=rows.value(0).toLongLong();rows.finish();orderMs=timer.elapsed();
    }
    const qint64 maximum=definition.value("max_samples").toString(QString::number(std::numeric_limits<qint64>::max())).toLongLong();
    if(sampleCount>maximum)fail(QStringLiteral("结果超过样本预算，请缩小范围；结果未标记完成。"));
    check(cancel);storedDefinition.insert("state","COMPLETED");storedDefinition.insert("samples",QString::number(sampleCount));
    QJsonObject counts;for(auto it=sampleCounts.cbegin();it!=sampleCounts.cend();++it)counts.insert(it.key(),QString::number(it.value()));storedDefinition.insert("sample_counts",counts);
    QElapsedTimer manifestTimer;manifestTimer.start();
    QSqlQuery complete(output.db);complete.prepare("UPDATE indexed_manifest SET json=? WHERE id=1");
    complete.addBindValue(QString::fromUtf8(QJsonDocument(storedDefinition).toJson(QJsonDocument::Compact)));exec(complete);
    const qint64 manifestSaveMs=manifestTimer.elapsed();
    QStringList found=foundIds.values();std::sort(found.begin(),found.end());
    HistoryCacheCoordinator::registerResult(file,definition);
    return {{"samples",QString::number(sampleCount)},{"result_rows",QString::number(rowCount)}, {"found_ids",QJsonArray::fromStringList(found)},
        {"sql_plans",plans},{"result_view",samplesOnly?QString("samples"):QString("frames")},
        {"manifest_save_ms",QString::number(manifestSaveMs)},
        {"indexed_phase_ms",QJsonObject{{"frame_membership",QString::number(memberMs)},{"sample_count",QString::number(countMs)},{"global_order",QString::number(orderMs)},{"complete_result",QString::number(total.elapsed())}}}};
}
QJsonObject create(const QString& file,const QJsonObject& definition,const std::atomic_bool& cancel) {
    const auto srcList=definition.value("sources").toArray();
    if(definition.value("sample_store").toString()==QStringLiteral("columnar-v3"))
        return createColumnar(file,definition,cancel);
    HistoryCacheCoordinator::registerTemporary(file);
    auto outputLease=HistoryCacheCoordinator::acquire({file});
    QStringList sourceFiles;for(const auto& value:definition.value("sources").toArray())sourceFiles.append(value.toObject().value("file").toString());
    auto sourceLease=HistoryCacheCoordinator::acquire(sourceFiles);
    check(cancel);QElapsedTimer total;total.start();qint64 memberMs=0,countMs=0,orderMs=0; Connection output(file);
    sql(output.db,"CREATE TABLE indexed_manifest(id INTEGER PRIMARY KEY,json TEXT NOT NULL,sampling TEXT NOT NULL)");
    const bool onlySamples=definition.value("result_view").toString()=="samples";
    if(!onlySamples) {
        sql(output.db,"CREATE TABLE frame_pending(source_index INTEGER,seq INTEGER,logical INTEGER,time_ns INTEGER,domain TEXT,segment INTEGER,session TEXT,PRIMARY KEY(source_index,seq,logical))");
        sql(output.db,"CREATE TABLE frame_refs(row_id INTEGER PRIMARY KEY,source_index INTEGER,seq INTEGER,logical INTEGER,time_ns INTEGER,domain TEXT,segment INTEGER,session TEXT)");
    }
    QSqlQuery save(output.db); save.prepare("INSERT INTO indexed_manifest VALUES(1,?,'raw')");
    auto storedDefinition=definition;storedDefinition.insert("state","BUILDING");
    save.addBindValue(QString::fromUtf8(QJsonDocument(storedDefinition).toJson(QJsonDocument::Compact))); exec(save);
    const auto selected=ids(definition); const auto sources=definition.value("sources").toArray();
    const bool samplesOnly=definition.value("result_view").toString()=="samples";
    // Payload v4 stores receive time only; domain/segment were dropped and are
    // derived as (source|channel, 0) for the replay boundary ordering below.
    const QString time="receive_ns";
    qint64 sampleCount=0; QJsonArray plans; QSet<QString> foundIds;QHash<QString,qint64> sampleCounts;
    for (int index=0;index<sources.size();++index) {
        check(cancel); const auto source=sources[index].toObject(); attach(output.db,source.value("file").toString());
        if (!output.db.transaction()) fail(output.db.lastError().text());
        const QString filter="s.id IN ("+placeholders(selected.size())+")";
        const QString selection="SELECT ?,f.seq,f.logical,f."+time+",(f.source||'|'||f.channel),0,? FROM samples_source.frame f WHERE f."+time+">=? AND f."+time+"<=? AND f.seq<=? AND EXISTS(SELECT 1 FROM samples_source.sample s WHERE s.seq=f.seq AND s.logical=f.logical AND "+filter+")";
        const auto bindRange=[&](QSqlQuery& query) {query.addBindValue(definition.value("from_ns").toString().toLongLong());query.addBindValue(definition.value("to_ns").toString().toLongLong());query.addBindValue(source.value("upper_sequence").toString().toLongLong());};
        const auto bindFrames=[&](QSqlQuery& query) {query.addBindValue(index);query.addBindValue(source.value("session").toString());bindRange(query);for(const auto& id:selected)query.addBindValue(id);};
        if(!samplesOnly) {
            QSqlQuery plan(output.db);plan.prepare("EXPLAIN QUERY PLAN "+selection);bindFrames(plan);exec(plan);
            while(plan.next())plans.append(plan.value(3).toString());plan.finish();
            QElapsedTimer timer;timer.start();QSqlQuery insert(output.db);insert.prepare("INSERT INTO frame_pending "+selection);bindFrames(insert);exec(insert);insert.finish();memberMs+=timer.elapsed();
        }
        const QString countSelection="SELECT COUNT(*) FROM samples_source.sample s WHERE s.id=? AND s."+time+">=? AND s."+time+"<=? AND s.seq<=?";
        if(!selected.isEmpty()){
            QSqlQuery countPlan(output.db);countPlan.prepare("EXPLAIN QUERY PLAN "+countSelection);countPlan.addBindValue(selected.first());bindRange(countPlan);exec(countPlan);while(countPlan.next())plans.append(countPlan.value(3).toString());countPlan.finish();
        }
        QElapsedTimer countTimer;countTimer.start();QSqlQuery count(output.db);count.prepare(countSelection);
        for(const auto& id:selected){
            check(cancel);count.bindValue(0,id);count.bindValue(1,definition.value("from_ns").toString().toLongLong());count.bindValue(2,definition.value("to_ns").toString().toLongLong());count.bindValue(3,source.value("upper_sequence").toString().toLongLong());exec(count);count.next();const auto number=count.value(0).toLongLong();count.finish();
            if(number>0){foundIds.insert(id);sampleCount+=number;sampleCounts[id]+=number;}
        }
        countMs+=countTimer.elapsed();
        if(!output.db.commit())fail(output.db.lastError().text());
        detach(output.db);
    }
    check(cancel);
    qint64 rowCount=0;
    if(!samplesOnly) {
        if (!output.db.transaction()) fail(output.db.lastError().text());QElapsedTimer timer;timer.start();
        sql(output.db,"INSERT INTO frame_refs(source_index,seq,logical,time_ns,domain,segment,session) SELECT source_index,seq,logical,time_ns,domain,segment,session FROM frame_pending ORDER BY time_ns,domain,segment,session,seq,logical,source_index");
        sql(output.db,"DROP TABLE frame_pending");
        if(!output.db.commit())fail(output.db.lastError().text());
        auto rows=sql(output.db,"SELECT COUNT(*) FROM frame_refs");rows.next();rowCount=rows.value(0).toLongLong();rows.finish();orderMs=timer.elapsed();
    }
    const qint64 maximum=definition.value("max_samples").toString(QString::number(std::numeric_limits<qint64>::max())).toLongLong();
    if(sampleCount>maximum)fail(QStringLiteral("结果超过样本预算，请缩小范围；结果未标记完成。"));
    check(cancel);storedDefinition.insert("state","COMPLETED");storedDefinition.insert("samples",QString::number(sampleCount));
    QJsonObject counts;for(auto it=sampleCounts.cbegin();it!=sampleCounts.cend();++it)counts.insert(it.key(),QString::number(it.value()));storedDefinition.insert("sample_counts",counts);
    QElapsedTimer manifestTimer;manifestTimer.start();
    QSqlQuery complete(output.db);complete.prepare("UPDATE indexed_manifest SET json=? WHERE id=1");
    complete.addBindValue(QString::fromUtf8(QJsonDocument(storedDefinition).toJson(QJsonDocument::Compact)));exec(complete);
    const qint64 manifestSaveMs=manifestTimer.elapsed();
    QStringList found=foundIds.values();std::sort(found.begin(),found.end());
    HistoryCacheCoordinator::registerResult(file,definition);
    return {{"samples",QString::number(sampleCount)},{"result_rows",QString::number(rowCount)}, {"found_ids",QJsonArray::fromStringList(found)},
        {"sql_plans",plans},{"result_view",samplesOnly?QString("samples"):QString("frames")},
        {"manifest_save_ms",QString::number(manifestSaveMs)},
        {"indexed_phase_ms",QJsonObject{{"frame_membership",QString::number(memberMs)},{"sample_count",QString::number(countMs)},{"global_order",QString::number(orderMs)},{"complete_result",QString::number(total.elapsed())}}}};
}
QJsonArray page(const QString& file,qint64 after,int limit,bool raw) {
    auto cacheLease=HistoryCacheCoordinator::acquireResult(file);
    Connection database(file,true);
    const auto definition=readManifest(database.db);HistoryCacheCoordinator::registerResult(file,definition,false);
    auto sourceLease=HistoryCacheCoordinator::acquireResult(file);
    if(definition.value("result_view").toString()=="samples")fail(QStringLiteral("图像查询数据没有宽表视图，请使用数据查询。"));
    if(!raw && view(database.db)=="second") {
        if(definition.value("sample_store").toString()=="columnar-v3")return secondPageColumnar(database.db,definition,after,limit);
        QSqlQuery query(database.db);query.prepare("SELECT row_id,json FROM indexed_second WHERE row_id>? ORDER BY row_id LIMIT ?");query.addBindValue(after);query.addBindValue(qBound(1,limit,1000));exec(query);
        QJsonArray rows;while(query.next()){auto row=QJsonDocument::fromJson(query.value(1).toByteArray()).object();row.insert("row_id",query.value(0).toString());rows.append(row);}return rows;
    }
    return rawPage(database.db,definition,after,limit);
}
void forEachRow(const QString& file,const std::function<bool(const QJsonObject&)>& visitor,bool raw) {
    if(!visitor)return;
    auto cacheLease=HistoryCacheCoordinator::acquireResult(file);
    Connection database(file,true);const auto definition=readManifest(database.db);qint64 after=0;
    HistoryCacheCoordinator::registerResult(file,definition,false);auto sourceLease=HistoryCacheCoordinator::acquireResult(file);
    if(definition.value("result_view").toString()=="samples")fail(QStringLiteral("图像查询数据没有宽表视图，请使用数据查询。"));
    if(!raw && view(database.db)=="second") {
        if(definition.value("sample_store").toString()=="columnar-v3") {
            for(;;){const auto rows=secondPageColumnar(database.db,definition,after,500);if(rows.isEmpty())return;
                for(const auto& value:rows){const auto row=value.toObject();after=row.value("row_id").toString().toLongLong();if(!visitor(row))return;}}
        }
        auto query=sql(database.db,"SELECT row_id,json FROM indexed_second ORDER BY row_id");
        while(query.next()){auto row=QJsonDocument::fromJson(query.value(1).toByteArray()).object();row.insert("row_id",query.value(0).toString());if(!visitor(row))return;}return;
    }
    for(;;){const auto rows=rawPage(database.db,definition,after,500);if(rows.isEmpty())break;for(const auto& value:rows){const auto row=value.toObject();after=row.value("row_id").toString().toLongLong();if(!visitor(row))return;}}
}
void forEachSample(const QString& file,const std::function<bool(const QJsonObject&)>& visitor) {
    if(!visitor)return;
    auto cacheLease=HistoryCacheCoordinator::acquireResult(file);
    Connection database(file,true);
    const auto definition=readManifest(database.db);
    HistoryCacheCoordinator::registerResult(file,definition,false);auto sourceLease=HistoryCacheCoordinator::acquireResult(file);
    if(definition.value("result_view").toString()=="samples") {
        std::atomic_bool cancel{false};qint64 ordinal=0;
        forEachTypedSample(file,{},cancel,[&](const TypedSample& sample){
            auto value=definition.value("column_definitions").toObject().value(sample.telemetryId).toObject();
            value.insert("id",sample.telemetryId);value.insert("stable_ref",sample.telemetryId);value.insert("session",sample.session);value.insert("record_file",sample.recordFile);
            const QString frameId=sample.session+':'+QString::number(sample.sequence)+':'+QString::number(sample.logicalFrame);
            value.insert("logical_frame_id",frameId);value.insert("raw_frame_ref",frameId);value.insert("decoder_version",definition.value("decoder_version"));value.insert("bit_width",sample.bitWidth);
            value.insert("sequence",QString::number(sample.sequence));value.insert("logical_frame",sample.logicalFrame);
            value.insert("receive_ns",QString::number(sample.receiveNs));if(sample.productionNs)value.insert("production_ns",QString::number(*sample.productionNs));
            value.insert("clock_domain",sample.clockDomain);value.insert("time_segment",sample.session+':'+QString::number(sample.segment));
            value.insert("raw_value",sample.rawValue);value.insert("raw_hex",sample.rawHex);value.insert("source_hex",QString::fromLatin1(sample.sourceBytes.toHex().toUpper()));
            value.insert("engineering_value",sample.engineeringText);
            value.insert("enum_text",sample.enumText);value.insert("quality",int(sample.quality));value.insert("source",sample.source);value.insert("channel",sample.channel);value.insert("row_id",QString::number(++ordinal));
            if(sample.runtimeApplicability)value.insert("runtime_applicability",*sample.runtimeApplicability);
            if(sample.runtimeRawBitWidth)value.insert("runtime_raw_bit_width",*sample.runtimeRawBitWidth);
            if(sample.runtimeRawSigned)value.insert("runtime_raw_signed",*sample.runtimeRawSigned);
            return visitor(value);
        },Projection::Replay);return;
    }
    const auto srcList=definition.value("sources").toArray();
    if(definition.value("sample_store").toString()==QStringLiteral("columnar-v3")) {
        forEachSampleColumnar(database.db,definition,visitor);
        return;
    }
    const auto selected=ids(definition);
    const auto sources=definition.value("sources").toArray();
    const auto columns=definition.value("column_definitions").toObject();
    qint64 after=0,ordinal=0;
    for(;;) {
        QSqlQuery references(database.db);
        references.prepare("SELECT row_id,source_index FROM frame_refs WHERE row_id>? ORDER BY row_id LIMIT 500");
        references.addBindValue(after);exec(references);
        qint64 last=after;
        QSet<int> sourceIndices;
        while(references.next()) {
            last=references.value(0).toLongLong();
            sourceIndices.insert(references.value(1).toInt());
        }
        references.finish();
        if(last==after)return;
        // Only this bounded batch of structured samples is retained. Plot and
        // Report never create a wide row, cells map, or derived sampling view.
        QMap<qint64,QVector<QJsonObject>> samplesByFrame;
        for(int sourceIndex:sourceIndices) {
            const auto source=sources.at(sourceIndex).toObject();
            attach(database.db,source.value("file").toString());
            QSqlQuery query(database.db);query.prepare(sampleSql(selected.size()));
            query.addBindValue(after);query.addBindValue(last);query.addBindValue(sourceIndex);
            for(const auto& id:selected)query.addBindValue(id);
            exec(query);
            while(query.next()) {
                const QString id=query.value(1).toString();
                auto sample=columns.value(id).toObject();
                sample.insert("id",id);sample.insert("stable_ref",id);
                static const QStringList fields{"raw_value","engineering_value","raw_hex","source_hex","enum_text","quality","bit_width"};
                for(int index=0;index<fields.size();++index)
                    sample.insert(fields[index],index>=5?QJsonValue(query.value(index+2).toInt()):QJsonValue(query.value(index+2).toString()));
                const QString session=source.value("session").toString();
                const QString frameId=session+':'+query.value(15).toString()+':'+query.value(16).toString();
                sample.insert("record_file",source.value("record_file"));sample.insert("session",session);
                sample.insert("sequence",query.value(15).toString());sample.insert("logical_frame",query.value(16).toInt());
                sample.insert("logical_frame_id",frameId);sample.insert("raw_frame_ref",frameId);
                sample.insert("decoder_version",definition.value("decoder_version"));
                sample.insert("receive_ns",query.value(9).toString());
                if(!query.value(10).isNull())sample.insert("production_ns",query.value(10).toString());
                sample.insert("clock_domain",query.value(11).toString());
                sample.insert("time_segment",session+':'+query.value(12).toString());
                sample.insert("source",query.value(13).toString());sample.insert("channel",query.value(14).toString());
                samplesByFrame[query.value(0).toLongLong()].append(sample);
            }
            query.finish();detach(database.db);
        }
        for(auto it=samplesByFrame.begin();it!=samplesByFrame.end();++it)
            for(auto& sample:it.value()) {
                sample.insert("row_id",QString::number(++ordinal));
                if(!visitor(sample))return;
            }
        after=last;
    }
}
QJsonArray samplePage(const QString& file,qint64 after,int limit) {
    QJsonArray result;const int count=qBound(1,limit,1000);
    forEachSample(file,[&](const QJsonObject& sample){if(sample.value("row_id").toString().toLongLong()>after)result.append(sample);return result.size()<count;});return result;
}
qint64 setSampling(const QString& file,const QString& sampling,const std::atomic_bool& cancel) {
    if(sampling!="raw" && sampling!="second")fail("未知采样方式。");check(cancel);
    auto cacheLease=HistoryCacheCoordinator::acquireResult(file);
    Connection database(file);
    const auto description=readManifest(database.db);
    if(description.value("result_view").toString()=="samples")fail(QStringLiteral("图像查询数据不提供宽表重采样。"));
    if(description.value("sample_store").toString()=="columnar-v3") {
        HistorySqliteCancellation cancellation(database.db,cancel);
        if(sampling=="second")sql(database.db,"CREATE INDEX IF NOT EXISTS frame_second_page ON frame_refs("+secondExpression()+",domain,segment,session)");
        check(cancel);QSqlQuery update(database.db);update.prepare("UPDATE indexed_manifest SET sampling=? WHERE id=1");
        update.addBindValue(sampling);exec(update);
        auto count=sql(database.db,sampling=="raw"?"SELECT COUNT(*) FROM frame_refs":"SELECT COUNT(*) FROM ("+secondGroupsSql()+")");
        count.next();return count.value(0).toLongLong();
    }
    if(sampling=="second") {
        auto known=sql(database.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='indexed_second'");const bool exists=known.next();known.finish();
        if(!exists) {
            if(!database.db.transaction())fail(database.db.lastError().text());sql(database.db,"CREATE TABLE indexed_second(row_id INTEGER PRIMARY KEY,time_ns INTEGER,json TEXT)");
            QSqlQuery insert(database.db);insert.prepare("INSERT INTO indexed_second(time_ns,json) VALUES(?,?)");
            QMap<QString,QJsonObject> buckets;qint64 previous=std::numeric_limits<qint64>::min();
            const auto flush=[&]{for(auto it=buckets.begin();it!=buckets.end();++it){insert.bindValue(0,it->value("time_ns").toString().toLongLong());insert.bindValue(1,QString::fromUtf8(QJsonDocument(it.value()).toJson(QJsonDocument::Compact)));exec(insert);}buckets.clear();};
            try {
                forEachRow(file,[&](const QJsonObject& row){check(cancel);const auto ns=row.value("time_ns").toString().toLongLong();const qint64 second=ns/1000000000LL-(ns<0&&ns%1000000000LL?1:0);if(previous!=second){flush();previous=second;}const QString key=row.value("clock_domain").toString()+'|'+row.value("time_segment").toString();auto bucket=buckets.value(key);if(bucket.isEmpty()){bucket=row;bucket.insert("time_ns",QString::number(second*1000000000LL));bucket.insert("cells",QJsonObject{});}auto cells=bucket.value("cells").toObject();const auto current=row.value("cells").toObject();const auto context=row.value("frame_context").toObject();for(auto it=current.begin();it!=current.end();++it)if(it.value().toObject().value("quality").toInt()==1){auto cell=context;const auto value=it.value().toObject();for(auto field=value.begin();field!=value.end();++field)cell.insert(field.key(),field.value());cells.insert(it.key(),cell);}bucket.insert("cells",cells);buckets.insert(key,bucket);return true;},true);
                flush();check(cancel);if(!database.db.commit())fail(database.db.lastError().text());
            }catch(...){database.db.rollback();throw;}
        }
    }
    check(cancel);QSqlQuery update(database.db);update.prepare("UPDATE indexed_manifest SET sampling=? WHERE id=1");update.addBindValue(sampling);exec(update);
    auto count=sql(database.db,sampling=="raw"?"SELECT COUNT(*) FROM frame_refs":"SELECT COUNT(*) FROM indexed_second");count.next();return count.value(0).toLongLong();
}
}
