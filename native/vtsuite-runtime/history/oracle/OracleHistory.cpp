#include "OracleHistory.h"
#include "OracleConnection.h"
#include "OracleValueCodec.h"
#include "TdmHistory.h"
#include "protocol/ProtocolJsonCodec.h"
#include <QCryptographicHash>
#include <cmath>
#include <limits>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QMap>
#include <QSaveFile>
#include <QSqlError>
#include <QSqlQuery>
#include <QSet>
#include <stdexcept>
#include <tuple>
#include <deque>

namespace VtmOracle::History {
namespace {
[[noreturn]] void fail(const QString& message){throw std::runtime_error(message.toUtf8().constData());}
void check(const std::atomic_bool& cancel){if(cancel.load())fail(QStringLiteral("CANCELLED"));}
QSqlQuery select(QSqlDatabase& db,const QString& statement,const QVariantList& values={}) {
    QSqlQuery q(db);
    q.setForwardOnly(true);
    if(!q.prepare(statement))fail(q.lastError().text());
    for(const QVariant& v:values)q.addBindValue(v);
    if(!q.exec())fail(q.lastError().text());
    return q;
}
bool next(QSqlQuery& q){
    if(q.next())return true;
    if(q.lastError().isValid())fail(q.lastError().text());
    return false;
}
QVariantList readColumns(QSqlQuery& q,int count){
    // Some forward-only ODBC drivers require SQLGetData in ascending column order.
    QVariantList fields;fields.reserve(count);
    for(int i=0;i<count;++i)fields.append(q.value(i));
    return fields;
}
QString databaseKey(){
    const auto endpoint=OracleConnection::dsn().toUtf8()+'\0'+OracleConnection::user().toUtf8();
    return QString::fromLatin1(QCryptographicHash::hash(endpoint,QCryptographicHash::Sha256).toHex());
}
QStringList idsOf(const QJsonObject& m) {return m.value("ids").toVariant().toStringList();}
qint64 integer(const QJsonObject& m,const char* field){return m.value(QLatin1String(field)).toVariant().toLongLong();}
bool legacy(const QString& id){return id.startsWith(QStringLiteral("tdm:"));}
QJsonArray nativeBounds(const QString& id,qint64 from,qint64 to){
    OracleConnection connection;
    QString sql=QStringLiteral("SELECT s.session_id,s.state,s.raw_upper,s.obs_upper,s.protocol_hash,s.obs_error,"
        "(SELECT MIN(p.receive_ns) FROM vtm_packet p WHERE p.session_id=s.session_id AND p.seq<=s.raw_upper),"
        "(SELECT MAX(p.receive_ns) FROM vtm_packet p WHERE p.session_id=s.session_id AND p.seq<=s.raw_upper),"
        "(SELECT MIN(p.seq) FROM vtm_packet p WHERE p.session_id=s.session_id AND p.seq>s.obs_upper AND p.seq<=s.raw_upper "
        "AND p.receive_ns BETWEEN TO_NUMBER(?) AND TO_NUMBER(?)),"
        "(SELECT MAX(p.seq) FROM vtm_packet p WHERE p.session_id=s.session_id AND p.seq>s.obs_upper AND p.seq<=s.raw_upper "
        "AND p.receive_ns BETWEEN TO_NUMBER(?) AND TO_NUMBER(?)),"
        "(SELECT MIN(p.receive_ns) FROM vtm_packet p WHERE p.session_id=s.session_id AND p.seq>s.obs_upper AND p.seq<=s.raw_upper "
        "AND p.receive_ns BETWEEN TO_NUMBER(?) AND TO_NUMBER(?)) "
        "FROM vtm_session s WHERE s.raw_upper>0");
    QVariantList binds{QString::number(from),QString::number(to),QString::number(from),QString::number(to),
                       QString::number(from),QString::number(to)};
    if(!id.isEmpty()){sql+=" AND s.session_id=?";binds.append(id);}
    sql+=" AND EXISTS (SELECT 1 FROM vtm_packet p WHERE p.session_id=s.session_id AND p.seq<=s.raw_upper "
         "AND p.receive_ns BETWEEN TO_NUMBER(?) AND TO_NUMBER(?)) ORDER BY s.started_ns DESC,s.session_id";
    binds.append(QString::number(from));binds.append(QString::number(to));
    auto q=select(connection.db(),sql,binds);
    QJsonArray out;
    while(next(q)){
        const auto fields=readColumns(q,11);const QString session=fields[0].toString();
        const qint64 first=fields[6].toLongLong(),last=fields[7].toLongLong();
        if(fields[6].isNull()||last<from||first>to)continue;
        out.append(QJsonObject{{"session",session},{"file",session},{"record_file",session},{"name",session},
            {"state",fields[1].toString()},{"upper_sequence",fields[2].toString()},
            {"obs_upper",fields[3].toString()},{"protocol_hash",fields[4].toString()},
            {"observation_error",fields[5].toString()},{"pending_first",fields[8].toString()},{"pending_last",fields[9].toString()},
            {"pending_from_ns",fields[10].toString()},{"min_receive_ns",QString::number(first)},
            {"max_receive_ns",QString::number(last)}});
    }
    return out;
}
QJsonObject variableRecord(QSqlQuery& q){
    const auto fields=readColumns(q,7);
    const auto enumsText=fields[6].toString().toUtf8();
    QJsonObject enums;
    if(!enumsText.isEmpty()){
        const auto document=QJsonDocument::fromJson(enumsText);
        if(!document.isObject())fail(QStringLiteral("Invalid Oracle telemetry enumeration"));
        enums=document.object();
    }
    return {{"id",fields[0].toString()},{"name",fields[1].toString()},{"unit",fields[2].toString()},
        {"type",fields[3].toInt()},{"bit_width",fields[4].toInt()},{"state",fields[5].toInt()!=0},{"enums",enums}};
}
struct Filter { QString where; QVariantList binds; };
QStringList qualifiedParts(const QString& identifier){
    if(!identifier.startsWith("vtm-variable:"))return {};
    const auto object=QJsonDocument::fromJson(QByteArray::fromBase64(identifier.mid(13).toLatin1(),QByteArray::Base64UrlEncoding));
    const auto fields=object.array();
    if(fields.size()!=2||!fields[0].isString()||!fields[1].isString())return {};
    return {fields[0].toString(),fields[1].toString()};
}
Filter nativeFilter(const QJsonArray& sources,const QStringList& ids,qint64 from,qint64 to){
    Filter f;f.binds={QString::number(from),QString::number(to)};
    QStringList fences,idFilters;
    for(const auto& entry:sources){
        const auto s=entry.toObject();
        fences.append("(o.session_id=? AND o.seq<=TO_NUMBER(?))");
        f.binds.append(s.value("session").toString());f.binds.append(s.value("obs_upper").toString());
    }
    QMap<QString,QStringList> variablesBySession;
    for(const auto& id:ids){
        const auto parts=qualifiedParts(id);
        variablesBySession[parts.isEmpty()?QString():parts.first()].append(parts.isEmpty()?id:parts.last());
    }
    for(auto it=variablesBySession.cbegin();it!=variablesBySession.cend();++it){
        const auto& variables=it.value();
        // Each IN group stays below the Oracle 11g expression limit.
        for(qsizetype offset=0;offset<variables.size();offset+=500){
            QStringList marks;
            if(!it.key().isEmpty())f.binds.append(it.key());
            for(qsizetype k=offset;k<qMin(offset+500,variables.size());++k){marks.append("?");f.binds.append(variables[k]);}
            const QString in="v.telemetry_id IN ("+marks.join(',')+")";
            idFilters.append(it.key().isEmpty()?in:"(o.session_id=? AND "+in+")");
        }
    }
    f.where=" WHERE o.time_ns BETWEEN TO_NUMBER(?) AND TO_NUMBER(?) AND ("+fences.join(" OR ")+") AND ("+idFilters.join(" OR ")+")";
    return f;
}
using Frame=std::tuple<qint64,QString,qint64,int>;
Frame frame(const Sample& s){return {s.timeNs,s.session,s.sequence,s.logicalFrame};}
}

QString archiveVariableId(const QString& session,const QString& telemetryId){
    return QStringLiteral("vtm-variable:")+QString::fromLatin1(
      QJsonDocument(QJsonArray{session,telemetryId}).toJson(QJsonDocument::Compact)
        .toBase64(QByteArray::Base64UrlEncoding|QByteArray::OmitTrailingEquals));
}

bool replaceSecondValue(const QJsonObject& previous,const QJsonObject& next){
    const auto valid=int(DataQuality::Valid);
    return previous.value("quality").toInt() != valid || next.value("quality").toInt() == valid;
}

QJsonArray sessions(){return nativeBounds({},std::numeric_limits<qint64>::min(),std::numeric_limits<qint64>::max());}

QJsonArray variables(const QString& session){
    if(legacy(session))return TdmHistory::variables(session);
    OracleConnection connection;
    auto q=select(connection.db(),QStringLiteral("SELECT telemetry_id,name,unit,type_id,bit_width,is_state,enums_json "
        "FROM vtm_variable WHERE session_id=? ORDER BY var_key"),{session});
    QJsonArray result;
    while(next(q))result.append(variableRecord(q));
    return result;
}

QJsonArray bounds(const HistoryQueryRequest& r){
    if(r.useFixedBounds)return r.fixedBounds;
    if(r.fromNs>r.toNs)fail(QStringLiteral("Invalid history time range"));
    QString session=r.recordFile;
    if(session.isEmpty() && legacy(r.root))session=r.root;
    if(session.isEmpty() && !r.ids.isEmpty() && legacy(r.ids.first())){
        session=r.ids.first().section(':',0,1);
        for(const auto& id:r.ids)
            if(id.section(':',0,1)!=session)fail(QStringLiteral("Choose a single TDM task per query"));
    }
    auto captured=legacy(session)?TdmHistory::bounds(session,r.fromNs,r.toNs):nativeBounds(session,r.fromNs,r.toNs);
    const auto key=databaseKey();
    for(qsizetype i=0;i<captured.size();++i){auto entry=captured[i].toObject();entry.insert("database_key",key);captured[i]=entry;}
    return captured;
}

QJsonObject manifest(const QString& path){
    QFile file(path);
    if(!file.open(QIODevice::ReadOnly))fail(file.errorString());
    QJsonParseError error;
    const auto doc=QJsonDocument::fromJson(file.readAll(),&error);
    if(error.error!=QJsonParseError::NoError || !doc.isObject())fail(QStringLiteral("Invalid Oracle history query descriptor"));
    return doc.object();
}
QJsonObject writeDescriptor(const QString& path,const QJsonObject& m){
    if(!QDir().mkpath(QFileInfo(path).absolutePath()))fail(QStringLiteral("Cannot create query result directory"));
    QSaveFile file(path);
    const auto bytes=QJsonDocument(m).toJson(QJsonDocument::Compact);
    if(!file.open(QIODevice::WriteOnly)||file.write(bytes)!=bytes.size()||!file.commit())fail(file.errorString());
    return m;
}

void verifyDatabase(const QJsonObject& m){
    if(m.value("database_key").toString()!=databaseKey())fail(QStringLiteral("Oracle connection changed since this query was created"));
}

namespace {
struct DirectedPage{bool descending=false;int limit=0;std::optional<Sample> after;};
struct OffsetPage{qint64 skip=0;int limit=0;bool frames=false;};
auto orderKey(const Sample& s){return std::tie(s.timeNs,s.session,s.sequence,s.logicalFrame,s.observationOrdinal,s.telemetryId);}
void visitImpl(const QJsonObject& m,const QStringList& supplied,const std::atomic_bool& cancel,const Visitor& visitor,
           std::optional<qint64> begin,std::optional<qint64> end,std::optional<qint64> nearestTarget,const DirectedPage* page,const OffsetPage* offset=nullptr){
    check(cancel);
    verifyDatabase(m);
    const auto sources=m.value("sources").toArray();
    const qint64 from=qMax(begin.value_or(integer(m,"from_ns")),integer(m,"from_ns"));
    const qint64 to=qMin(end.value_or(integer(m,"to_ns")),integer(m,"to_ns"));
    const auto allowed=idsOf(m);
    const auto ids=supplied.isEmpty()?allowed:supplied;
    if(!supplied.isEmpty()){
        const QSet<QString> selected(allowed.cbegin(),allowed.cend());
        for(const auto& id:ids)if(!selected.contains(id))fail(QStringLiteral("Telemetry field is outside the query: %1").arg(id));
    }
    if(from>to||ids.isEmpty()||sources.isEmpty())return;
    if(legacy(sources.first().toObject().value("session").toString())){
        if(!page){TdmHistory::forEachSample(sources,ids,from,to,cancel,visitor);check(cancel);return;}
        std::deque<Sample> tail;
        bool keep=true;int emitted=0;
        std::optional<Frame> currentFrame;
        QVector<Sample> frameSamples;
        const auto flush=[&](){
            std::sort(frameSamples.begin(),frameSamples.end(),[](const Sample& a,const Sample& b){return orderKey(a)<orderKey(b);});
            for(const auto& s:frameSamples){
                if(page->after&&(page->descending?orderKey(s)>=orderKey(*page->after):orderKey(s)<=orderKey(*page->after)))continue;
                if(page->descending){tail.push_back(s);if(tail.size()>size_t(page->limit))tail.pop_front();}
                else if(!visitor(s)||++emitted>=page->limit){keep=false;break;}
            }
            frameSamples.clear();return keep;
        };
        TdmHistory::forEachSample(sources,ids,from,to,cancel,[&](const Sample& s){
            const auto row=frame(s);if(currentFrame&&row!=*currentFrame&&!flush())return false;
            currentFrame=row;frameSamples.append(s);return true;
        });
        check(cancel);if(keep)flush();
        for(auto it=tail.rbegin();it!=tail.rend();++it){check(cancel);if(!visitor(*it))break;}
        return;
    }
    OracleConnection connection;
    // Dictionary metadata belongs to the session that recorded the observation.
    QHash<QString,QHash<QString,VtmHistory::Variable>> dictionaries;
    auto filter=nativeFilter(sources,ids,from,to);
    for(const auto& entry:sources){
        const auto s=entry.toObject();const auto id=s.value("session").toString();
        QHash<QString,VtmHistory::Variable> dict;
        for(const auto& vEntry:s.value("variables").toArray()){
            const auto x=vEntry.toObject();
            VtmHistory::Variable v;
            v.id=x.value("id").toString();v.name=x.value("name").toString();v.unit=x.value("unit").toString();
            v.type=TelemetryDataType(x.value("type").toInt());v.bitWidth=x.value("bit_width").toInt();v.state=x.value("state").toBool();
            const auto enums=x.value("enums").toObject();
            for(auto it=enums.begin();it!=enums.end();++it)v.enums.insert(it.key().toLongLong(),it.value().toString());
            dict.insert(v.id,v);
        }
        dictionaries.insert(id,dict);
    }
    const QString columns=QStringLiteral("o.session_id,v.telemetry_id,o.seq,o.logical_frame,o.ordinal,"
        "o.time_ns,o.receive_ns,o.production_ns,d.source_name,d.channel_name,d.clock_name,d.segment_id,"
        "o.quality,o.applicability,o.raw_kind,o.eng_kind,o.raw_value,o.eng_value");
    const QString tables=" FROM vtm_observation o JOIN vtm_variable v ON v.session_id=o.session_id AND v.var_key=o.var_key "
                         "JOIN vtm_domain d ON d.session_id=o.session_id AND d.domain_key=o.domain_key";
    const QStringList order{"o.time_ns","o.session_id","o.seq","o.logical_frame","o.ordinal","v.telemetry_id"};
    if(page&&page->after){
        const auto& cursor=*page->after;
        const auto parts=qualifiedParts(cursor.telemetryId);
        const QStringList values{QString::number(cursor.timeNs),cursor.session,QString::number(cursor.sequence),
            QString::number(cursor.logicalFrame),QString::number(cursor.observationOrdinal),
            parts.isEmpty()?cursor.telemetryId:parts.last()};
        QStringList comparisons;
        for(qsizetype level=0;level<order.size();++level){
            QStringList terms;
            for(qsizetype i=0;i<=level;++i){
                const QString op=i<level?"=":page->descending?"<":">";
                terms.append(order[i]+op+(i==1||i==5?"?":"TO_NUMBER(?)"));filter.binds.append(values[i]);
            }
            comparisons.append("("+terms.join(" AND ")+")");
        }
        filter.where+=" AND ("+comparisons.join(" OR ")+")";
    }
    QString statement;
    if(nearestTarget){
        statement="SELECT * FROM (SELECT "+columns+
            ",DENSE_RANK() OVER(PARTITION BY o.session_id,o.var_key,o.domain_key,SIGN(o.time_ns-TO_NUMBER(?)) "
            "ORDER BY ABS(o.time_ns-TO_NUMBER(?))) distance_rank"+tables+filter.where+") WHERE distance_rank=1 "
            "ORDER BY time_ns,session_id,seq,logical_frame,ordinal,telemetry_id";
        filter.binds.prepend(QString::number(*nearestTarget));filter.binds.prepend(QString::number(*nearestTarget));
    }else if(offset){
        const QString rank=offset->frames?"DENSE_RANK() OVER(ORDER BY o.time_ns,o.session_id,o.seq,o.logical_frame)":
                                          "ROW_NUMBER() OVER(ORDER BY "+order.join(',')+")";
        statement="SELECT * FROM (SELECT "+columns+","+rank+" page_rank"+tables+filter.where+
            ") WHERE page_rank>TO_NUMBER(?) AND page_rank<=TO_NUMBER(?) ORDER BY time_ns,session_id,seq,logical_frame,ordinal,telemetry_id";
        filter.binds.append(QString::number(offset->skip));
        filter.binds.append(QString::number(offset->skip+qMin<qint64>(offset->limit,std::numeric_limits<qint64>::max()-offset->skip)));
    }else{
        QStringList ordering;
        for(const auto& field:order)ordering.append(field+(page&&page->descending?" DESC":" ASC"));
        statement="SELECT "+columns+tables+filter.where+" ORDER BY "+ordering.join(',');
        if(page){
            statement="SELECT * FROM ("+statement+") WHERE ROWNUM<=TO_NUMBER(?)";filter.binds.append(QString::number(page->limit));
        }
    }
    auto q=select(connection.db(),statement,filter.binds);
    const QSet<QString> requested(ids.cbegin(),ids.cend());
    while(next(q)){
        check(cancel);
        const auto session=q.value(0).toString(),id=q.value(1).toString();
        const auto& dict=dictionaries.constFind(session).value();
        auto variable=dict.constFind(id);
        if(variable==dict.constEnd())fail(QStringLiteral("Oracle query dictionary is missing %1").arg(id));
        VtmHistory::Observation o;o.sequence=q.value(2).toLongLong();o.logical=q.value(3).toInt();o.ordinal=q.value(4).toInt();
        o.timeNs=q.value(5).toLongLong();o.receiveNs=q.value(6).toLongLong();if(!q.value(7).isNull())o.productionNs=q.value(7).toLongLong();
        VtmHistory::Domain d;d.source=q.value(8).toString();d.channel=q.value(9).toString();d.clock=q.value(10).toString();d.segment=q.value(11).toULongLong();
        o.quality=DataQuality(q.value(12).toInt());o.applicability=TelemetryApplicability(q.value(13).toInt());
        const auto rawKind=VtmHistory::ValueKind(q.value(14).toInt());
        const auto engKind=VtmHistory::ValueKind(q.value(15).toInt());
        o.raw=decodeValue(rawKind,q.value(16).toByteArray());
        o.engineering=decodeValue(engKind,q.value(17).toByteArray());
        using VtmHistory::ValueKind;
        Sample s;
        const auto qualified=archiveVariableId(session,id);
        s.telemetryId=requested.contains(qualified)?qualified:id;
        s.session=session;s.recordFile=session;s.sequence=o.sequence;s.logicalFrame=o.logical;
        s.observationOrdinal=o.ordinal;s.timeNs=o.timeNs;s.receiveNs=o.receiveNs;s.productionNs=o.productionNs;
        s.source=d.source;s.channel=d.channel;s.clockDomain=d.clock;s.segment=d.segment;s.quality=o.quality;
        s.rawValue=o.raw.exactText();s.engineeringText=o.engineering.exactText();s.engineeringValue=o.engineering.number();
        s.typedRaw=o.raw;s.typedEngineering=o.engineering;
        s.numericValid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;
        s.bitWidth=variable->bitWidth;s.runtimeApplicability=int(o.applicability);
        s.runtimeRawSigned=o.raw.kind==ValueKind::Signed;s.runtimeRawBitWidth=o.raw.kind==ValueKind::Null?0:s.bitWidth;
        if(o.raw.kind==ValueKind::Signed||o.raw.kind==ValueKind::Unsigned){
            const quint64 mask=s.bitWidth>0&&s.bitWidth<64?(quint64(1)<<s.bitWidth)-1:~quint64(0);
            s.rawHex=QString::number(o.raw.bits&mask,16).toUpper().rightJustified(qMax(1,(s.bitWidth+3)/4),'0');
            s.enumText=variable->enums.value(qint64(o.raw.bits));
        }else if(variable->state&&s.numericValid&&std::isfinite(s.engineeringValue)&&std::abs(s.engineeringValue)<=9007199254740992.0&&std::trunc(s.engineeringValue)==s.engineeringValue){
            s.enumText=variable->enums.value(qint64(s.engineeringValue));
        }
        if(!visitor(s))return;
    }
}

}
void visit(const QJsonObject& m,const QStringList& ids,const std::atomic_bool& cancel,const Visitor& visitor,
           std::optional<qint64> from,std::optional<qint64> to,std::optional<qint64> nearestTarget){
    visitImpl(m,ids,cancel,visitor,from,to,nearestTarget,nullptr);
}
void visitPage(const QJsonObject& m,const QStringList& ids,const std::atomic_bool& cancel,const Visitor& visitor,
               qint64 from,qint64 to,bool descending,int limit,const std::optional<Sample>& after){
    if(limit<=0)return;
    if(after){if(descending)to=qMin(to,after->timeNs);else from=qMax(from,after->timeNs);}
    const DirectedPage page{descending,limit,after};visitImpl(m,ids,cancel,visitor,from,to,{},&page);
}

QJsonObject run(const HistoryQueryRequest& r,const QString& path,const std::atomic_bool& cancel,
                const std::function<void(qint64)>& progress){
    check(cancel);
    if(r.timeBasis!="receive")fail(QStringLiteral("Oracle history uses receive time"));
    const QString endpoint=databaseKey();
    auto selected=bounds(r);
    QStringList ids=r.allTelemetry?QStringList{}:r.ids;
    ids.removeDuplicates();
    const QSet<QString> requested(ids.begin(),ids.end());
    QJsonArray sources,warnings;
    QJsonObject definitions,names;
    const QString fingerprint;
    for(const auto& item:selected){
        check(cancel);
        auto source=item.toObject();
        const QString session=source.value("session").toString();
        if(source.contains("database_key")&&source.value("database_key").toString()!=endpoint)
            fail(QStringLiteral("Frozen history session belongs to a different Oracle connection"));
        if(!source.value("pending_first").toString().isEmpty()){
            source.insert("live_partial",true);
            source.insert("live_covered_through_sequence",source.value("obs_upper"));
            QString warning=QStringLiteral("会话 %1 已提交参数至包序号 %2。所选时段内序号 %3 至 %4 的原始包尚缺参数记录。")
                .arg(session,source.value("obs_upper").toString(),source.value("pending_first").toString(),source.value("pending_last").toString());
            if(!source.value("observation_error").toString().isEmpty())warning+=" "+source.value("observation_error").toString();
            warnings.append(warning);
        }
        QJsonArray selectedVars;
        for(const auto& entry:variables(session)){
            auto v=entry.toObject();const QString id=v.value("id").toString();
            const QString qualified=legacy(session)?id:archiveVariableId(session,id);
            const QString columnId=requested.contains(qualified)?qualified:id;
            if(!r.allTelemetry&&!requested.contains(columnId))continue;
            if(!v.contains("data_type"))v.insert("data_type",v.value("type"));
            if(v.value("data_type").isString()){
                TelemetryDataType type;
                if(!ProtocolJsonCodec::dataTypeFromString(v.value("data_type").toString(),&type))
                    fail(QStringLiteral("Unsupported TDM field type for %1").arg(id));
                v.insert("data_type",int(type));
            }
            v.insert("has_enum",v.value("state").toBool()||!v.value("enums").toObject().isEmpty());
            v.insert("enum",v.value("enums").toObject());selectedVars.append(v);
            if(!definitions.contains(columnId)){
                auto column=v;
                column["id"]=columnId;
                column["telemetryId"]=id;
                column["sourceId"]=session;
                if(columnId!=id&&selected.size()>1){
                    column["name"]=v.value("name").toString()+" · "+session;
                }
                definitions.insert(columnId,column);names.insert(columnId,column.value("name"));
                if(r.allTelemetry)ids.append(columnId);
            }
        }
        source.insert("variables",selectedVars);sources.append(source);
    }
    if(!r.allTelemetry&&ids.isEmpty())fail(QStringLiteral("Select at least one telemetry field"));
    if(!r.allTelemetry)for(const auto& id:ids)if(!definitions.contains(id))
        fail(QStringLiteral("所选变量不在当前归档目录中。请刷新变量后重新选择。"));
    QJsonObject m{{"sample_store","oracle-v1"},{"state","COMPLETED"},{"from_ns",QString::number(r.fromNs)},
        {"to_ns",QString::number(r.toNs)},{"time_basis",r.timeBasis},{"ids",QJsonArray::fromStringList(ids)},
        {"sampling","raw"},{"sources",sources},{"bounds",selected},{"definitions",definitions},{"column_names",names},
        {"database_key",endpoint},{"result_view",r.samplesOnly?"samples":"frames"},{"decoder_version","oracle-v1"},
        {"protocol_generation",QStringLiteral("0")},{"decoder_fingerprint",fingerprint}};
    qint64 samples=0,frames=0;
    if(!ids.isEmpty()&&!sources.isEmpty()&&!legacy(sources.first().toObject().value("session").toString())){
        OracleConnection connection;
        const auto filter=nativeFilter(sources,ids,r.fromNs,r.toNs);
        auto q=select(connection.db(),"SELECT COUNT(*),NVL(SUM(n),0) FROM (SELECT COUNT(*) n FROM vtm_observation o "
            "JOIN vtm_variable v ON v.session_id=o.session_id AND v.var_key=o.var_key"+filter.where+
            " GROUP BY o.time_ns,o.session_id,o.seq,o.logical_frame)",filter.binds);
        if(!next(q))fail(QStringLiteral("Oracle query count is unavailable"));
        frames=q.value(0).toLongLong();samples=q.value(1).toLongLong();
        if(samples>r.maxSamples&&r.maxSamples>0)fail(QStringLiteral("Oracle history sample limit exceeded"));
    }else{
        std::optional<Frame> previous;
        visit(m,{},cancel,[&](const Sample& s){
            if(++samples>r.maxSamples && r.maxSamples>0)fail(QStringLiteral("Oracle history sample limit exceeded"));
            const auto key=frame(s);
            if(!previous||key!=*previous){++frames;previous=key;}
            if(progress&&samples%4096==0)progress(samples);
            return true;
        });
    }
    check(cancel);
    m.insert("samples",QString::number(samples));m.insert("rows",QString::number(frames));m.insert("result_rows",QString::number(frames));
    if(!samples)m.insert("reason",sources.isEmpty()?"NO_RECORDS_IN_TIME_RANGE":"NO_MATCHING_TELEMETRY");
    if(!warnings.isEmpty()){
        m.insert("state","PARTIAL");m.insert("live_partial",true);m.insert("reason","ORACLE_OBSERVATION_PREFIX");m.insert("warnings",warnings);
    }
    if(progress)progress(samples);
    return writeDescriptor(path,m);
}

bool nativeSources(const QJsonObject& m){
    const auto sources=m.value("sources").toArray();
    return !sources.isEmpty()&&!legacy(sources.first().toObject().value("session").toString());
}

QJsonArray samplePage(const QJsonObject& m,qint64 skip,int limit){
    skip=qMax<qint64>(0,skip);limit=qBound(1,limit,1000);
    const OffsetPage offset{skip,limit,false};
    const bool serverPage=nativeSources(m);
    qint64 index=serverPage?skip:0;
    std::atomic_bool cancel=false;QJsonArray found;
    visitImpl(m,{},cancel,[&](const Sample& s){
        if(++index>skip){
            auto sample=HistoryIndexedResult::resultSample(s,m);sample.insert("row_id",QString::number(index));found.append(sample);
        }
        return found.size()<limit;
    },{},{},{},nullptr,serverPage?&offset:nullptr);
    return found;
}

void rows(const QJsonObject& m,bool raw,const std::atomic_bool& cancel,const std::function<bool(const QJsonObject&)>& visitor,qint64 skip,int limit){
    const bool sampled=!raw&&m.value("sampling").toString("raw")!="raw";
    skip=qMax<qint64>(skip,0);
    const bool serverPage=!sampled&&limit>0&&nativeSources(m);
    const OffsetPage offset{skip,limit,true};
    qint64 index=serverPage?skip:0;
    int emitted=0;
    bool keep=true;
    std::optional<Frame> active;
    QMap<QStringList,QJsonObject> buckets;
    std::optional<qint64> activeSecond;
    auto flush=[&](){
        for(auto i=buckets.begin();i!=buckets.end();++i){
            i->insert("row_id",QString::number(++index));
            if(index<=skip)continue;
            if(!visitor(i.value())||(limit>0&&++emitted>=limit)){keep=false;break;}
        }
        buckets.clear();return keep;
    };
    visitImpl(m,{},cancel,[&](const Sample& s){
        const auto key=frame(s);
        const qint64 second=s.timeNs/1000000000LL-(s.timeNs<0&&s.timeNs%1000000000LL!=0);
        if((sampled?activeSecond&&*activeSecond!=second:active&&*active!=key)&&!flush())return false;
        active=key;activeSecond=second;
        const QStringList domain=sampled?QStringList{s.session,s.source,s.channel,s.clockDomain,QString::number(s.segment)}:QStringList{};
        auto& row=buckets[domain];const auto value=HistoryIndexedResult::resultSample(s,m);
        auto cells=row.value("cells").toObject();
        if(!sampled||replaceSecondValue(cells.value(s.telemetryId).toObject(),value))
            cells.insert(s.telemetryId,value);
        row.insert("cells",cells);
        row.insert("time_ns",QString::number(sampled?qMax(second,std::numeric_limits<qint64>::min()/1000000000LL)*1000000000LL:s.timeNs));
        row.insert("frame_context",value);row.insert("clock_domain",s.clockDomain);row.insert("time_segment",QString::number(s.segment));
        return true;
    },{},{},{},nullptr,serverPage?&offset:nullptr);
    if(keep)flush();
}

QJsonObject rawPacket(const QString& session,qint64 seq){
    if(legacy(session))return TdmHistory::rawPacket(session,seq,TdmHistory::archiveZone());
    OracleConnection connection;
    auto q=select(connection.db(),"SELECT receive_ns,source_name,channel_name,raw_length,raw_data FROM vtm_packet "
                                  "WHERE session_id=? AND seq=TO_NUMBER(?)",{session,QString::number(seq)});
    if(!next(q))fail(QStringLiteral("Oracle packet not found"));
    const auto fields=readColumns(q,5);const auto bytes=fields[4].toByteArray();
    if(fields[3].toLongLong()!=bytes.size())fail(QStringLiteral("Incomplete Oracle packet payload"));
    return {{"session",session},{"record_file",session},{"sequence",QString::number(seq)},{"receive_ns",fields[0].toString()},
            {"source",fields[1].toString()},{"channel",fields[2].toString()},{"datagram_hex",QString::fromLatin1(bytes.toHex(' '))}};
}

QJsonObject rawPacket(const QJsonObject& definition,const QString& session,qint64 seq){
    verifyDatabase(definition);
    for(const auto& entry:definition.value("sources").toArray()){
        const auto source=entry.toObject();
        if(source.value("session").toString()!=session)continue;
        if(seq<1||seq>integer(source,"upper_sequence"))break;
        if(legacy(session)){
            const auto limits=source.value("group_uppers").toObject();
            const auto group=QString::number(seq>>32);
            if(!limits.contains(group)||(seq&0xffffffffLL)>limits.value(group).toString().toLongLong())break;
            const QTimeZone zone(source.value("time_zone").toString().toUtf8());
            if(!zone.isValid())fail(QStringLiteral("归档查询的时区无效，请重新查询。"));
            return TdmHistory::rawPacket(session,seq,zone);
        }
        return rawPacket(session,seq);
    }
    fail(QStringLiteral("所选数据包不在本次查询的归档范围内。"));
}

QVector<HistoryIndexedResult::LatestStreamBoundary> boundaries(const QJsonArray& sources,qint64 from,qint64 to,const std::atomic_bool& cancel){
    QVector<HistoryIndexedResult::LatestStreamBoundary> result;
    for(const auto& item:sources){
        check(cancel);const auto source=item.toObject();const auto session=source.value("session").toString();
        if(legacy(session))continue;
        const auto upper=integer(source,"upper_sequence");
        OracleConnection connection;
        auto q=select(connection.db(),"SELECT source_name,channel_name,receive_ns,seq FROM ("
            "SELECT source_name,channel_name,receive_ns,seq,ROW_NUMBER() OVER(PARTITION BY source_name,channel_name ORDER BY receive_ns,seq) lo,"
            "ROW_NUMBER() OVER(PARTITION BY source_name,channel_name ORDER BY receive_ns DESC,seq DESC) hi "
            "FROM vtm_packet WHERE session_id=? AND seq<=TO_NUMBER(?) AND receive_ns BETWEEN TO_NUMBER(?) AND TO_NUMBER(?)) "
            "WHERE lo=1 OR hi=1 ORDER BY receive_ns,seq",{session,QString::number(upper),QString::number(from),QString::number(to)});
        while(next(q)){
            check(cancel);HistoryIndexedResult::LatestStreamBoundary b;
            b.window={session,session,session,"receive",upper,from,to,false};b.source=q.value(0).toString();b.channel=q.value(1).toString();
            b.clockDomain=b.source+'|'+b.channel;b.timeNs=b.rawReceiveNs=q.value(2).toLongLong();b.sequence=b.rawSequence=q.value(3).toLongLong();
            b.rawBoundary=true;result.append(b);
        }
    }
    return result;
}
}
