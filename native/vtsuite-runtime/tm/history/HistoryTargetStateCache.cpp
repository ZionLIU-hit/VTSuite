#include "HistoryTargetStateCache.h"
#include "HistoryCacheCoordinator.h"
#include "HistoryTargetRecovery.h"
#include "HistoryRecordReader.h"
#include "HistorySql.h"
#include "core/TelemetryRawFormatter.h"
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QElapsedTimer>
#include <QLockFile>
#include <QDateTime>
#include <QFile>
#include <QJsonParseError>
#include <QUuid>
#include <cmath>
#include <limits>

using namespace HistorySql;
namespace {
constexpr auto recoveryVersion="target-recovery-2";
QString compact(const QJsonObject& value) {return QString::fromUtf8(QJsonDocument(value).toJson(QJsonDocument::Compact));}
QString precise(double value) {return std::isfinite(value)?QString::number(value,'g',17):QString{};}
QString exactNumber(double v) {return std::isfinite(v)?QString::number(v,'g',17):std::isnan(v)?QString("NaN"):v>0?QString("+Infinity"):QString("-Infinity");}
double number(const QString& v) {
    if(v=="NaN")return std::numeric_limits<double>::quiet_NaN();
    if(v=="+Infinity")return std::numeric_limits<double>::infinity();
    if(v=="-Infinity")return -std::numeric_limits<double>::infinity();
    bool ok=false;const double result=v.toDouble(&ok);if(!ok||!std::isfinite(result))fail("Invalid cached floating value");return result;
}
QString array(const QVector<double>& values) {QJsonArray result;for(double x:values)result.append(exactNumber(x));return QString::fromUtf8(QJsonDocument(result).toJson(QJsonDocument::Compact));}
QString array(const QStringList& values) {return QString::fromUtf8(QJsonDocument(QJsonArray::fromStringList(values)).toJson(QJsonDocument::Compact));}
QStringList strings(const QString& text) {
    QJsonParseError error;const auto doc=QJsonDocument::fromJson(text.toUtf8(),&error);
    if(error.error!=QJsonParseError::NoError||!doc.isArray())fail("Invalid cached runtime array");
    QStringList result;for(const auto& x:doc.array()){if(!x.isString())fail("Invalid cached runtime array element");result.append(x.toString());}return result;
}
QJsonObject object(const QByteArray& text) {
    QJsonParseError error;const auto doc=QJsonDocument::fromJson(text,&error);
    if(error.error!=QJsonParseError::NoError||!doc.isObject())fail("Invalid cached state JSON");return doc.object();
}
qint64 integer(const QString& text) {bool ok=false;const auto result=text.toLongLong(&ok);if(!ok)fail("Invalid cached integer");return result;}
quint64 unsignedInteger(const QString& text) {bool ok=false;const auto result=text.toULongLong(&ok);if(!ok||text.startsWith('-'))fail("Invalid cached unsigned integer");return result;}
QByteArray hexBytes(const QString& text) {
    if(text.size()%2)fail("Invalid cached hexadecimal bytes");
    for(const auto ch:text)if(!ch.isDigit()&&!(ch>='a'&&ch<='f')&&!(ch>='A'&&ch<='F'))fail("Invalid cached hexadecimal bytes");
    return QByteArray::fromHex(text.toLatin1());
}
void check(const std::atomic_bool& cancel) {if(cancel.load())fail("CANCELLED");}
QString key(const QJsonObject& manifest,qint64 target) {
    return compact({{"version",recoveryVersion},{"decoder",manifest.value("decoder_version")},
        {"protocol",manifest.value("decoder_fingerprint")},{"bounds",manifest.value("target_fixed_bounds")},
        {"target_ns",QString::number(target)}});
}
QString checkpointIdentity(const QJsonObject& manifest) {
    return compact({{"version",recoveryVersion},{"decoder",manifest.value("decoder_version")},
        {"protocol",manifest.value("decoder_fingerprint")},{"bounds",manifest.value("target_fixed_bounds")},
        {"time_basis",manifest.value("time_basis")}});
}
QJsonObject sample(const TelemetryDefinition& definition,const HistoryTargetObservation& observation) {
    const auto& value=observation.value;
    QString raw,engineering,status;
    if(value.quality==DataQuality::Valid) {
        raw=value.rawInteger.isEmpty()?precise(value.rawValue):value.rawInteger;
        engineering=precise(value.engineeringValue);
        if(!definition.enumMapping.isEmpty()) {
            bool ok=false;const auto code=raw.toLongLong(&ok);
            status=ok&&definition.enumMapping.contains(code)?definition.enumMapping.value(code):QStringLiteral("未定义状态码 %1").arg(raw);
        }
        if(definition.elementCount>1) {
            QJsonArray rawArray,engineeringArray;
            for(int i=0;i<value.rawArray.size();++i)rawArray.append(i<value.rawIntegerArray.size()?value.rawIntegerArray[i]:precise(value.rawArray[i]));
            for(double x:value.engineeringArray)engineeringArray.append(precise(x));
            raw=QString::fromUtf8(QJsonDocument(rawArray).toJson(QJsonDocument::Compact));
            engineering=QString::fromUtf8(QJsonDocument(engineeringArray).toJson(QJsonDocument::Compact));
        }
    }
    return {{"id",definition.id},{"source",observation.source},{"channel",observation.channel},
        {"session",observation.session},{"record_file",observation.recordFile},{"clock_domain",observation.clockDomain},
        {"time_segment",QString::number(observation.segment)},{"sequence",QString::number(observation.sequence)},
        {"logical_frame",observation.logicalFrame},{"receive_ns",QString::number(observation.receiveNs)},
        {"raw_value",raw},{"engineering_value",engineering},{"raw_hex",formatTelemetryLogicalRaw(definition,value)},
        {"source_hex",QString::fromLatin1(value.sourceRawBytes.toHex())},{"enum_text",status},{"quality",int(value.quality)},
        {"bit_width",value.logicalRawBitWidth>0?value.logicalRawBitWidth:definition.bitWidth},{"applicability",int(value.applicability)},
        {"has_prior_valid_sample",value.hasValidSample},{"last_valid_sample_ns",QString::number(value.lastValidSampleTimestampNs)},
        {"r_raw",exactNumber(value.rawValue)},{"r_engineering",exactNumber(value.engineeringValue)},
        {"r_integer",value.rawInteger},{"r_raw_array",array(value.rawArray)},{"r_engineering_array",array(value.engineeringArray)},
        {"r_integer_array",array(value.rawIntegerArray)},{"r_hex_array",array(value.logicalRawHexArray)},
        {"r_hex",value.logicalRawHex},{"r_bytes",QString::fromLatin1(value.rawBytes.toHex())},{"r_source_bytes",QString::fromLatin1(value.sourceRawBytes.toHex())},
        {"r_width",QString::number(value.logicalRawBitWidth)},{"r_signed",value.logicalRawSigned?"1":"0"},
        {"r_time",QString::number(value.sourceTimestampNs)},{"r_receive",QString::number(value.receiveTimestampNs)},
        {"r_sequence",QString::number(value.updateSequence)},{"r_alarm",QString::number(int(value.alarmLevel))},
        {"r_source",value.observation.sourceId},{"r_epoch",value.observation.streamEpoch},{"r_domain",value.observation.clockDomain},
        {"r_segment",QString::number(value.observation.timeSegment)}};
}
// Column names are the shared row mapping for writes and reads; no whole-screen
// JSON blob is stored. Integer timestamps/raw values never traverse double.
const QStringList fields{"id","source","channel","session","record_file","clock_domain","time_segment","sequence","logical_frame","receive_ns","raw_value","engineering_value","raw_hex","source_hex","enum_text","quality","bit_width","applicability","has_prior_valid_sample","last_valid_sample_ns",
    "r_raw","r_engineering","r_integer","r_raw_array","r_engineering_array","r_integer_array","r_hex_array","r_hex","r_bytes","r_source_bytes","r_width","r_signed","r_time","r_receive","r_sequence","r_alarm","r_source","r_epoch","r_domain","r_segment"};

constexpr qint64 diskBudget=64LL*1024*1024;
void validateSchema(QSqlDatabase& db) {
    // Version 2 predates explicit metadata. Its complete row count and typed
    // columns below are sufficient to reuse a real old point without rewriting it.
    auto version=sql(db,"PRAGMA user_version");if(!version.next())fail("Cache version absent");
    const int value=version.value(0).toInt();if(value!=0&&value!=2)fail("Unsupported target state cache format");version.finish();
    sql(db,"SELECT id,key,target_ns,complete,boundaries,last_frames,measurement FROM target_state LIMIT 0").finish();
    sql(db,"SELECT target_id,"+fields.join(',')+" FROM target_observation LIMIT 0").finish();
    auto tables=sql(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='target_cache_metadata'");
    const bool metadata=tables.next();tables.finish();
    if(metadata){auto format=sql(db,"SELECT value FROM target_cache_metadata WHERE key='format_version'");if(!format.next()||format.value(0).toString()!="2")fail("Unsupported target state cache metadata");}
}
void initializeCache(QSqlDatabase& db) {
    sql(db,"CREATE TABLE IF NOT EXISTS target_state(id INTEGER PRIMARY KEY,key TEXT UNIQUE,target_ns INTEGER,complete INTEGER,boundaries TEXT,last_frames TEXT,measurement TEXT)");
    QStringList columns;for(const auto& name:fields)columns.append(name+" TEXT");
    sql(db,"CREATE TABLE IF NOT EXISTS target_observation(target_id INTEGER,"+columns.join(',')+",PRIMARY KEY(target_id,source,channel,id))");
    validateSchema(db);sql(db,"PRAGMA user_version=2");
    sql(db,"CREATE TABLE IF NOT EXISTS target_cache_metadata(key TEXT PRIMARY KEY,value TEXT)");
    sql(db,"INSERT OR IGNORE INTO target_cache_metadata VALUES('format_version','2')");
    // Additive sidecar table: old exact target rows remain readable, but only
    // checkpoints written with the complete-state payload can seed recovery.
    sql(db,"CREATE TABLE IF NOT EXISTS target_checkpoint(target_id INTEGER PRIMARY KEY,identity TEXT NOT NULL,target_ns INTEGER NOT NULL,payload TEXT NOT NULL)");
    sql(db,"CREATE INDEX IF NOT EXISTS target_checkpoint_identity_time ON target_checkpoint(identity,target_ns DESC)");
    sql(db,"CREATE TABLE IF NOT EXISTS target_checkpoint_prior_valid(target_id INTEGER NOT NULL,source TEXT NOT NULL,channel TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(target_id,source,channel,id))");
}
bool tableExists(QSqlDatabase& db,const QString& name) {
    QSqlQuery query(db);query.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");query.addBindValue(name);exec(query);return query.next();
}
bool hasCompleteCheckpoint(QSqlDatabase& db,qint64 targetId,const QJsonObject& manifest,qint64 target) {
    if(!tableExists(db,"target_checkpoint")||!tableExists(db,"target_checkpoint_prior_valid"))return false;
    QSqlQuery query(db);query.prepare("SELECT identity,target_ns,payload FROM target_checkpoint WHERE target_id=?");query.addBindValue(targetId);exec(query);
    if(!query.next())return false;QJsonParseError error;const auto document=QJsonDocument::fromJson(query.value(2).toByteArray(),&error);
    if(error.error!=QJsonParseError::NoError||!document.isObject())return false;const auto value=document.object();
    const QString storedIdentity=query.value(0).toString();const qint64 storedTarget=query.value(1).toLongLong();query.finish();
    bool targetRowsOk=false;const qint64 targetRows=value.value("target_state_rows_written").toString().toLongLong(&targetRowsOk);
    if(!targetRowsOk||targetRows<0)return false;
    QSqlQuery rows(db);rows.prepare("SELECT COUNT(*),COALESCE(SUM(CASE WHEN CAST(r_time AS INTEGER)>? OR CAST(r_receive AS INTEGER)>? OR CAST(r_receive AS INTEGER)<>CAST(receive_ns AS INTEGER) OR (CAST(has_prior_valid_sample AS INTEGER)=1 AND CAST(last_valid_sample_ns AS INTEGER)>?) THEN 1 ELSE 0 END),0) FROM target_observation WHERE target_id=?");
    rows.addBindValue(target);rows.addBindValue(target);rows.addBindValue(target);rows.addBindValue(targetId);exec(rows);
    if(!rows.next()||rows.value(0).toLongLong()!=targetRows||rows.value(1).toLongLong()!=0)return false;rows.finish();
    auto required=sql(db,QString("SELECT COUNT(*) FROM target_observation WHERE target_id=%1 AND quality<>1 AND CAST(has_prior_valid_sample AS INTEGER)=1").arg(targetId));
    if(!required.next())return false;const qint64 requiredPrior=required.value(0).toLongLong();required.finish();
    auto prior=sql(db,QString("SELECT COUNT(*) FROM target_checkpoint_prior_valid WHERE target_id=%1").arg(targetId));
    if(!prior.next()||prior.value(0).toLongLong()!=requiredPrior)return false;prior.finish();
    return storedIdentity==checkpointIdentity(manifest)&&storedTarget==target
        &&value.value("checkpoint_version").toInt()==1&&value.value("checkpoint_identity").toString()==checkpointIdentity(manifest)
        &&value.value("target_ns").toString().toLongLong()==target&&value.value("time_basis").toString()=="receive"
        &&value.value("target_fixed_bounds")==manifest.value("target_fixed_bounds")
        &&value.value("context_catalog").isArray()&&value.value("file_cursors").isObject()
        &&value.value("current_contexts").isObject()&&value.value("stream_boundaries").isObject()
        &&value.value("last_frame_times").isObject();
}
QString quarantineCache(const QString& file) {
    // Caller derives file from the live request, never from an arbitrary imported
    // manifest. Preserve the broken SQLite and its WAL/SHM together for diagnosis.
    const auto suffix=".invalid-"+QDateTime::currentDateTimeUtc().toString("yyyyMMddHHmmsszzz")+'-'+QUuid::createUuid().toString(QUuid::Id128).left(8);
    const auto destination=file+suffix;
    for(const auto& side:QStringList{"","-wal","-shm"})if(QFileInfo::exists(file+side)&&!QFile::rename(file+side,destination+side))fail("Cannot preserve damaged target state cache");
    return destination;
}
QString targetQueryLock(const QString& file) {
    return lockFilePath(QDir(QFileInfo(file).absolutePath()).absoluteFilePath("../query.lock"));
}
QString pinDirectory(const QString& file) {return file+".pins";}
QSet<qint64> protectedPoints(const QString& file) {
    QSet<qint64> result;QDir root(pinDirectory(file));
    for(const auto& point:root.entryInfoList(QDir::Dirs|QDir::NoDotAndDotDot)) {
        bool ok=false;const auto id=point.fileName().toLongLong(&ok);if(!ok)continue;
        QDir owners(point.absoluteFilePath());
        for(const auto& claim:owners.entryInfoList({"*.lock"},QDir::Files)) {
            QLockFile probe(lockFilePath(claim.absoluteFilePath()));probe.setStaleLockTime(0);
            if(!probe.tryLock(0))result.insert(id);else probe.unlock();
        }
        if(owners.isEmpty())root.rmdir(point.fileName());
    }
    return result;
}
QJsonObject cacheStorage(QSqlDatabase& db,const QString& file) {
    auto pages=sql(db,"PRAGMA page_count");pages.next();const auto pageCount=pages.value(0).toLongLong();pages.finish();
    auto free=sql(db,"PRAGMA freelist_count");free.next();const auto freeCount=free.value(0).toLongLong();free.finish();
    auto size=sql(db,"PRAGMA page_size");size.next();const auto pageSize=size.value(0).toLongLong();size.finish();
    return {{"target_cache_logical_bytes",QString::number((pageCount-freeCount)*pageSize)},
        {"target_cache_free_page_bytes",QString::number(freeCount*pageSize)},
        {"target_cache_allocated_bytes",QString::number(QFileInfo(file).size())},
        {"target_cache_wal_bytes",QString::number(QFileInfo(file+"-wal").size())},
        {"target_cache_budget_bytes",QString::number(diskBudget)},
        {"target_cache_budget_exceeded",(pageCount-freeCount)*pageSize>diskBudget}};
}
qint64 trimCache(QSqlDatabase& db,const QString& file,qint64 protectedId) {
    // FIFO by immutable insertion id. The point just delivered is always retained.
    // No record database, decoder checkpoint or sample-index file is a target.
    auto pinned=protectedPoints(file);pinned.insert(protectedId);
    qint64 removed=0;
    while(cacheStorage(db,file).value("target_cache_logical_bytes").toString().toLongLong()>diskBudget) {
        auto oldest=sql(db,"SELECT id FROM target_state ORDER BY id");qint64 id=0;
        while(oldest.next())if(!pinned.contains(oldest.value(0).toLongLong())){id=oldest.value(0).toLongLong();break;}
        oldest.finish();if(!id)break;
        if(!db.transaction())fail(db.lastError().text());
        try {sql(db,QString("DELETE FROM target_checkpoint_prior_valid WHERE target_id=%1").arg(id));sql(db,QString("DELETE FROM target_checkpoint WHERE target_id=%1").arg(id));sql(db,QString("DELETE FROM target_observation WHERE target_id=%1").arg(id));sql(db,QString("DELETE FROM target_state WHERE id=%1").arg(id));if(!db.commit())fail(db.lastError().text());}
        catch(...){db.rollback();throw;}
        ++removed;
    }
    // Freed pages are reusable even while another page holds this file. Do not
    // claim a physical shrink or VACUUM across active readers/file owners.
    if(removed)sql(db,"PRAGMA wal_checkpoint(PASSIVE)").finish();
    return removed;
}
}
bool HistoryTargetStateCache::eligible(const HistoryQueryRequest& r) {
    return r.timeBasis=="receive"&&r.currentProtocol&&r.currentProtocol->isLoaded()&&r.useFixedBounds&&!r.fixedBounds.isEmpty();
}
std::shared_ptr<void> HistoryTargetStateCache::protect(const QJsonObject& manifest,qint64 target,const std::atomic_bool& cancel) {
    const auto file=manifest.value("target_state_file").toString();if(file.isEmpty()||!QFileInfo::exists(file))return {};
    auto family=HistoryCacheCoordinator::acquire({file});QLockFile writer(targetQueryLock(file));
    while(!writer.tryLock(25)){check(cancel);if(writer.error()!=QLockFile::LockFailedError)fail("Cannot pin required replay state");}
    Connection db(file,true);QSqlQuery point(db.db);point.prepare("SELECT id FROM target_state WHERE key=? AND complete=1");
    point.addBindValue(key(manifest,target));exec(point);if(!point.next())return {};const auto id=point.value(0).toLongLong();point.finish();
    const auto directory=QDir(pinDirectory(file)).filePath(QString::number(id));
    if(!QDir().mkpath(directory))fail("Cannot create replay state ownership directory");
    auto lock=std::make_shared<QLockFile>(lockFilePath(QDir(directory).filePath(QUuid::createUuid().toString(QUuid::Id128)+".lock")));
    lock->setStaleLockTime(0);if(!lock->tryLock(0))fail("Cannot protect required replay state");
    return std::shared_ptr<void>(lock.get(),[lock,family,directory,file](void*)mutable{lock->unlock();lock.reset();QDir().rmdir(directory);QDir().rmdir(pinDirectory(file));family.reset();});
}
QJsonObject HistoryTargetStateCache::manifest(const HistoryQueryRequest& r) {
    r.currentProtocol->ensureCurrent(r.protocolGeneration);
    const auto fingerprint=r.currentProtocol->decodeFingerprint(r.protocolGeneration);
    const auto version=HistoryQuery::cacheDecoderVersion();
    const auto directory=QDir(r.root).filePath(".history-index/q"+version.section('-',-1)+"-"+fingerprint.left(24));
    QStringList ids;r.currentProtocol->configure(r.protocolGeneration,[&](const auto& definitions,const auto&){for(const auto& d:definitions)ids.append(d.id);});
    return {{"ids",QJsonArray::fromStringList(ids)},{"sources",QJsonArray{}},{"from_ns",QString::number(r.fromNs)},
        {"to_ns",QString::number(r.fromNs)},{"time_basis",r.timeBasis},{"result_view","samples"},{"index_projection","replay_state"},
        {"raw_samples_complete",false},{"decoder_version",version},{"decoder_fingerprint",fingerprint},
        {"target_fixed_bounds",r.fixedBounds},{"target_state_file",QDir(directory).filePath("target-state-v2.sqlite")}};
}
bool HistoryTargetStateCache::read(const QJsonObject& manifest,qint64 target,const std::atomic_bool& cancel,HistoryReplayPosition* position) {
    check(cancel);if(!position)return false;try {const auto file=manifest.value("target_state_file").toString();if(file.isEmpty()||!QFileInfo::exists(file))return false;
    auto cacheLease=HistoryCacheCoordinator::acquire({file});
    Connection c(file,true);if(!c.db.transaction())fail(c.db.lastError().text());validateSchema(c.db);
    QSqlQuery header(c.db);header.prepare("SELECT id,boundaries,last_frames,measurement FROM target_state WHERE key=? AND complete=1");
    header.addBindValue(key(manifest,target));exec(header);if(!header.next())return false;
    HistoryReplayPosition result;result.timeNs=target;
    const qint64 targetId=header.value(0).toLongLong();
    result.streamBoundaries=object(header.value(1).toByteArray());
    result.lastFrameTimes=object(header.value(2).toByteArray());
    for(const auto& item:result.lastFrameTimes){if(!item.isString()||integer(item.toString())>target)fail("Invalid cached frame boundary");}
    for(const auto& item:result.streamBoundaries)if(!item.isString())fail("Invalid cached stream boundary");
    const auto provenance=object(header.value(3).toByteArray());
    const auto expectedRows=integer(provenance.value("target_state_rows_written").toString());if(expectedRows<0)fail("Invalid cached row count");
    result.diagnostics={{"target_state_cache_hit",true},{"target_state_exact_ns",QString::number(target)},
        {"target_recovery_provenance",provenance}};
    header.finish();QSqlQuery rows(c.db);rows.prepare("SELECT "+fields.join(',')+" FROM target_observation WHERE target_id=? ORDER BY source,channel,id");
    rows.addBindValue(targetId);exec(rows);
    QHash<QString,int> definitionIndices;const auto ids=manifest.value("ids").toArray();for(int i=0;i<ids.size();++i)definitionIndices.insert(ids[i].toString(),i);
    while(rows.next()) {
        check(cancel);QJsonObject row;
        for(int i=0;i<fields.size();++i)if(rows.value(i).isNull())fail("Incomplete cached observation");
        for(int i=0;i<fields.size();++i) {
            if(fields[i]=="has_prior_valid_sample"){const auto flag=integer(rows.value(i).toString());if(flag!=0&&flag!=1)fail("Invalid cached validity flag");row.insert(fields[i],flag==1);}
            else if(fields[i]=="logical_frame"||fields[i]=="quality"||fields[i]=="bit_width"||fields[i]=="applicability")row.insert(fields[i],rows.value(i).toInt());
            else row.insert(fields[i],rows.value(i).toString());
        }
        row.insert("stable_ref",row.value("id"));row.insert("_replay_time_ns",row.value("receive_ns"));row.insert("_replay_ordinal",row.value("sequence"));
        HistoryTargetObservation observation;
        observation.source=row.value("source").toString();observation.channel=row.value("channel").toString();observation.session=row.value("session").toString();
        observation.recordFile=row.value("record_file").toString();observation.clockDomain=row.value("clock_domain").toString();
        observation.receiveNs=integer(row.value("receive_ns").toString());observation.sequence=integer(row.value("sequence").toString());
        observation.logicalFrame=row.value("logical_frame").toInt();observation.segment=unsignedInteger(row.value("time_segment").toString());
        observation.definitionIndex=definitionIndices.value(row.value("id").toString(),-1);
        if(observation.definitionIndex<0||observation.receiveNs>target||observation.sequence<0)fail("Cached observation outside target identity");
        bool member=false;for(const auto& item:manifest.value("target_fixed_bounds").toArray()) {const auto bound=item.toObject();if(bound.value("record_file").toString()==observation.recordFile&&bound.value("session").toString()==observation.session&&observation.sequence<=integer(bound.value("upper_sequence").toString())){member=true;break;}}
        if(!member)fail("Cached observation outside frozen membership");
        for(const auto& name:QStringList{"quality","applicability","bit_width","logical_frame"}){const auto n=integer(rows.value(fields.indexOf(name)).toString());if(n<0||(name=="quality"&&n>3)||(name=="applicability"&&n>2))fail("Invalid cached enum or frame integer");}
        auto& v=observation.value;v.rawValue=number(row.value("r_raw").toString());v.engineeringValue=number(row.value("r_engineering").toString());
        v.rawInteger=row.value("r_integer").toString();if(!v.rawInteger.isEmpty()){if(v.rawInteger.startsWith('-'))integer(v.rawInteger);else unsignedInteger(v.rawInteger);}for(const auto& x:strings(row.value("r_raw_array").toString()))v.rawArray.append(number(x));
        for(const auto& x:strings(row.value("r_engineering_array").toString()))v.engineeringArray.append(number(x));
        v.rawIntegerArray=strings(row.value("r_integer_array").toString());v.logicalRawHexArray=strings(row.value("r_hex_array").toString());
        v.logicalRawHex=row.value("r_hex").toString();v.rawBytes=hexBytes(row.value("r_bytes").toString());v.sourceRawBytes=hexBytes(row.value("r_source_bytes").toString());
        v.logicalRawBitWidth=int(integer(row.value("r_width").toString()));if(v.logicalRawBitWidth<0)fail("Invalid cached bit width");if(row.value("r_signed").toString()!="1"&&row.value("r_signed").toString()!="0")fail("Invalid cached boolean");v.logicalRawSigned=row.value("r_signed").toString()=="1";
        const qint64 runtimeTime=integer(row.value("r_time").toString());
        const qint64 runtimeReceive=integer(row.value("r_receive").toString());
        const qint64 lastValid=integer(row.value("last_valid_sample_ns").toString());
        const bool hasValid=row.value("has_prior_valid_sample").toBool();
        if(runtimeTime>target||runtimeReceive>target||runtimeReceive!=observation.receiveNs||(hasValid&&lastValid>target))
            fail("Invalid cached runtime time");
        v.sourceTimestampNs=runtimeTime;v.receiveTimestampNs=runtimeReceive;v.updateSequence=unsignedInteger(row.value("r_sequence").toString());
        const auto alarm=integer(row.value("r_alarm").toString());if(alarm<0||alarm>2)fail("Invalid cached alarm");v.alarmLevel=AlarmLevel(alarm);v.quality=DataQuality(row.value("quality").toInt());v.applicability=TelemetryApplicability(row.value("applicability").toInt());
        v.hasValidSample=hasValid;v.lastValidSampleTimestampNs=lastValid;
        v.observation.sourceId=row.value("r_source").toString();v.observation.streamEpoch=row.value("r_epoch").toString();v.observation.clockDomain=row.value("r_domain").toString();v.observation.timeSegment=unsignedInteger(row.value("r_segment").toString());
        result.recoveredObservations.append(observation);
        for(const auto& field:fields)if(field.startsWith("r_"))row.remove(field);
        result.samples.append(row);
    }
    if(rows.lastError().isValid()||result.samples.size()!=expectedRows)fail("Incomplete cached target rows");
    rows.finish();result.samplesRead=result.samples.size();check(cancel);
    if(!c.db.commit())fail(c.db.lastError().text());*position=std::move(result);return true;
    }catch(const std::exception&){check(cancel);return false;}
}
bool HistoryTargetStateCache::readNearestCheckpoint(const QJsonObject& manifest,qint64 target,
        const std::atomic_bool& cancel,QJsonObject* checkpoint) {
    check(cancel);if(!checkpoint)return false;
    try {
        const QString file=manifest.value("target_state_file").toString();
        if(file.isEmpty()||!QFileInfo::exists(file))return false;
        auto lease=HistoryCacheCoordinator::acquire({file});Connection c(file,true);
        if(!c.db.transaction())fail(c.db.lastError().text());validateSchema(c.db);
        if(!tableExists(c.db,"target_checkpoint"))return false;
        const QString identityValue=checkpointIdentity(manifest);
        struct Candidate {qint64 id=0,target=0;QByteArray payload;};QVector<Candidate> candidates;
        QSqlQuery rows(c.db);rows.prepare("SELECT c.target_id,c.target_ns,c.payload FROM target_checkpoint c JOIN target_state s ON s.id=c.target_id WHERE c.identity=? AND c.target_ns<? AND s.complete=1 ORDER BY c.target_ns DESC,c.target_id DESC");
        rows.addBindValue(identityValue);rows.addBindValue(target);exec(rows);
        while(rows.next())candidates.append({rows.value(0).toLongLong(),rows.value(1).toLongLong(),rows.value(2).toByteArray()});rows.finish();
        const auto bounds=manifest.value("target_fixed_bounds").toArray();
        const auto parseJsonArray=[](const QString& text) {QJsonParseError error;const auto document=QJsonDocument::fromJson(text.toUtf8(),&error);if(error.error!=QJsonParseError::NoError||!document.isArray())fail("Invalid complete replay checkpoint array");return document.array();};
        for(const auto& candidate:candidates) {
            check(cancel);QJsonParseError parse;const auto document=QJsonDocument::fromJson(candidate.payload,&parse);
            if(parse.error!=QJsonParseError::NoError||!document.isObject())continue;
            const auto value=document.object();bool valid=true;bool targetOk=false;
            const qint64 savedTarget=value.value("target_ns").toString().toLongLong(&targetOk);
            valid=valid&&targetOk&&savedTarget==candidate.target&&savedTarget<target
                &&value.value("checkpoint_version").toInt()==1
                &&value.value("checkpoint_identity").toString()==identityValue
                &&value.value("time_basis").toString()=="receive"
                &&value.value("decoder_version")==manifest.value("decoder_version")
                &&value.value("decoder_fingerprint")==manifest.value("decoder_fingerprint")
                &&value.value("target_fixed_bounds")==manifest.value("target_fixed_bounds")
                &&value.value("file_cursors").isObject()
                &&value.value("current_contexts").isObject()
                &&value.value("stream_boundaries").isObject()
                &&value.value("last_frame_times").isObject()
                &&value.value("context_catalog").isArray();
            const auto cursors=value.value("file_cursors").toObject();
            for(const auto& boundValue:bounds) {
                const auto bound=boundValue.toObject();const auto cursor=cursors.value(bound.value("record_file").toString()).toObject();
                bool sequenceOk=false,receiveOk=false;const qint64 sequence=cursor.value("sequence").toString().toLongLong(&sequenceOk);
                const qint64 receive=cursor.value("receive_ns").toString().toLongLong(&receiveOk);
                if(!sequenceOk||!receiveOk||cursor.value("session")!=bound.value("session")
                   ||sequence<0||sequence>bound.value("upper_sequence").toString().toLongLong()
                   ||receive>savedTarget||(sequence==0&&receive!=0)) {valid=false;break;}
            }
            const auto ids=manifest.value("ids").toArray();QSet<QString> knownIds;for(const auto& id:ids)knownIds.insert(id.toString());
            QHash<QString,QJsonObject> contexts;const auto contextKey=[](const QString& session,const QString& domain){return session+QChar(31)+domain;};
            if(valid)for(const auto& contextValue:value.value("context_catalog").toArray()) {
                const auto source=contextValue.toObject();const QString record=source.value("record_file").toString();
                const QString session=source.value("session").toString(),domain=source.value("domain").toString();
                bool member=false;for(const auto& boundValue:bounds){const auto bound=boundValue.toObject();if(bound.value("record_file").toString()==record&&bound.value("session").toString()==session){member=true;break;}}
                if(!member||domain.isEmpty()){valid=false;break;}
                const QString keyValue=contextKey(session,domain);if(contexts.contains(keyValue)){valid=false;break;}
                contexts.insert(keyValue,QJsonObject{{"record_file",record},{"session",session},{"domain",domain},
                    {"runtime",QJsonArray{}},{"latest",QJsonArray{}},{"prior_valid",QJsonArray{}},{"actual_applicable",QJsonArray{}}});
            }
            if(!valid)continue;
            bool expectedOk=false;const qint64 expectedRows=value.value("target_state_rows_written").toString().toLongLong(&expectedOk);
            if(!expectedOk||expectedRows<0)continue;
            QSqlQuery observations(c.db);observations.prepare("SELECT "+fields.join(',')+" FROM target_observation WHERE target_id=? ORDER BY source,channel,id");
            observations.addBindValue(candidate.id);exec(observations);qint64 observedRows=0;QSet<QString> requiredPrior;
            while(observations.next()) {
                check(cancel);QVariantList column;for(int i=0;i<fields.size();++i){if(observations.value(i).isNull()){valid=false;break;}column.append(observations.value(i));}
                if(!valid)break;QJsonObject row;
                for(int i=0;i<fields.size();++i) {
                    const auto& name=fields[i];
                    if(name=="has_prior_valid_sample") {const qint64 flag=integer(column[i].toString());if(flag<0||flag>1){valid=false;break;}row.insert(name,flag==1);}
                    else if(name=="logical_frame"||name=="quality"||name=="bit_width"||name=="applicability")row.insert(name,column[i].toInt());
                    else row.insert(name,column[i].toString());
                }
                if(!valid)break;const QString id=row.value("id").toString(),session=row.value("session").toString(),domain=row.value("clock_domain").toString();
                if(!knownIds.contains(id)||!contexts.contains(contextKey(session,domain))){valid=false;break;}
                bool sequenceOk=false,receiveOk=false;const qint64 sequence=row.value("sequence").toString().toLongLong(&sequenceOk);
                const qint64 receive=row.value("receive_ns").toString().toLongLong(&receiveOk);
                if(!sequenceOk||!receiveOk||sequence<0||receive>savedTarget){valid=false;break;}
                bool boundMember=false;for(const auto& boundValue:bounds){const auto bound=boundValue.toObject();if(bound.value("record_file").toString()==row.value("record_file").toString()&&bound.value("session").toString()==session&&sequence<=bound.value("upper_sequence").toString().toLongLong()){boundMember=true;break;}}
                if(!boundMember){valid=false;break;}
                const QJsonObject observationContext{{"source_id",row.value("r_source")},{"stream_epoch",row.value("r_epoch")},
                    {"clock_domain",row.value("r_domain")},{"time_segment",row.value("r_segment")}};
                const QJsonObject runtime{{"id",id},{"raw",row.value("r_raw")},{"engineering",row.value("r_engineering")},
                    {"integer",row.value("r_integer")},{"hex",row.value("r_hex")},{"bytes",row.value("r_bytes")},
                    {"source_bytes",row.value("r_source_bytes")},{"raw_array",parseJsonArray(row.value("r_raw_array").toString())},
                    {"engineering_array",parseJsonArray(row.value("r_engineering_array").toString())},
                    {"integer_array",parseJsonArray(row.value("r_integer_array").toString())},{"hex_array",parseJsonArray(row.value("r_hex_array").toString())},
                    {"width",integer(row.value("r_width").toString())},{"signed",row.value("r_signed").toString()=="1"},
                    {"time_ns",row.value("r_time")},{"receive_ns",row.value("r_receive")},{"quality",row.value("quality").toInt()},
                    {"alarm",integer(row.value("r_alarm").toString())},{"update_sequence",row.value("r_sequence")},
                    {"has_valid_sample",row.value("has_prior_valid_sample")},{"last_valid_ns",row.value("last_valid_sample_ns")},
                    {"applicability",row.value("applicability").toInt()},{"observation",observationContext}};
                QJsonObject latest=runtime;latest.insert("record_file",row.value("record_file"));latest.insert("session",session);
                latest.insert("source",row.value("source"));latest.insert("channel",row.value("channel"));latest.insert("clock_domain",domain);
                latest.insert("sequence",row.value("sequence"));latest.insert("receive_ns",row.value("receive_ns"));
                latest.insert("logical_frame",row.value("logical_frame").toInt());latest.insert("segment",row.value("time_segment"));
                auto context=contexts.value(contextKey(session,domain));auto runtimes=context.value("runtime").toArray();runtimes.append(runtime);context.insert("runtime",runtimes);
                auto latestValues=context.value("latest").toArray();latestValues.append(latest);context.insert("latest",latestValues);
                if(row.value("quality").toInt()!=int(DataQuality::Valid)&&row.value("has_prior_valid_sample").toBool())
                    requiredPrior.insert(contextKey(session,domain)+QChar(31)+id);
                if(row.value("applicability").toInt()==int(TelemetryApplicability::Applicable)){auto applied=context.value("actual_applicable").toArray();applied.append(id);context.insert("actual_applicable",applied);}
                contexts.insert(contextKey(session,domain),context);++observedRows;
            }
            observations.finish();
            if(!valid||observedRows!=expectedRows)continue;
            QSqlQuery prior(c.db);prior.prepare("SELECT payload FROM target_checkpoint_prior_valid WHERE target_id=? ORDER BY source,channel,id");prior.addBindValue(candidate.id);exec(prior);
            QSet<QString> restoredPrior;
            while(prior.next()) {
                check(cancel);QJsonParseError error;const auto document=QJsonDocument::fromJson(prior.value(0).toByteArray(),&error);
                if(error.error!=QJsonParseError::NoError||!document.isObject()){valid=false;break;}
                const auto observation=document.object();const QString id=observation.value("id").toString();
                const QString session=observation.value("session").toString(),domain=observation.value("clock_domain").toString();
                if(!knownIds.contains(id)||!contexts.contains(contextKey(session,domain))||observation.value("quality").toInt()!=int(DataQuality::Valid)
                   ||observation.value("receive_ns").toString().toLongLong()>savedTarget){valid=false;break;}
                const QString priorKey=contextKey(session,domain)+QChar(31)+id;
                if(!requiredPrior.contains(priorKey)||restoredPrior.contains(priorKey)){valid=false;break;}
                restoredPrior.insert(priorKey);
                auto context=contexts.value(contextKey(session,domain));auto values=context.value("prior_valid").toArray();values.append(observation);context.insert("prior_valid",values);contexts.insert(contextKey(session,domain),context);
            }
            prior.finish();if(!valid||restoredPrior!=requiredPrior)continue;
            QJsonArray checkpointContexts;for(auto it=contexts.cbegin();it!=contexts.cend();++it)checkpointContexts.append(it.value());
            auto complete=value;complete.insert("contexts",checkpointContexts);
            const auto current=complete.value("current_contexts").toObject();
            for(auto it=current.begin();it!=current.end();++it)
                if(!contexts.contains(it.value().toString())){valid=false;break;}
            if(valid){if(!c.db.commit())fail(c.db.lastError().text());*checkpoint=complete;return true;}
        }
        return false;
    } catch(const std::exception&) {check(cancel);return false;}
}
QJsonObject HistoryTargetStateCache::ensure(const HistoryQueryRequest& request,const QJsonObject& manifest,qint64 target,const std::atomic_bool& cancel,std::function<void(const QString&)> stageObserver,bool requireCompleteCheckpoint) {
    const auto stage=[&](const QString& name){if(stageObserver)stageObserver(name);};
    QElapsedTimer wall;wall.start();request.currentProtocol->ensureCurrent(request.protocolGeneration);check(cancel);
    stage("target_manifest");
    const auto verifiedManifest=HistoryTargetStateCache::manifest(request);
    const QString file=verifiedManifest.value("target_state_file").toString();
    stage("target_source_lease");
    HistoryCacheCoordinator::registerRoot(request.root);
    auto cacheLease=HistoryCacheCoordinator::acquire({file});
    stage("target_checkpoint_lease");
    QStringList checkpointFiles;
    for(const auto& value:request.fixedBounds) {const auto bound=value.toObject();int schema=bound.value("record_schema").toInt();
        if(schema<=0){HistoryRecordReader record(bound.value("record_file").toString());schema=record.schemaVersion();}
        checkpointFiles.append(QFileInfo(file).dir().filePath(bound.value("session").toString()+QString("-s%1.sqlite").arg(schema)));}
    auto checkpointLease=HistoryCacheCoordinator::acquire(checkpointFiles);
    stage("target_directory");
    if(QDir::cleanPath(QFileInfo(manifest.value("target_state_file").toString()).absoluteFilePath()).compare(QDir::cleanPath(QFileInfo(file).absoluteFilePath()),Qt::CaseInsensitive)!=0||key(manifest,target)!=key(verifiedManifest,target))fail("Target-state cache manifest does not match request");
    if(!QDir().mkpath(QFileInfo(file).absolutePath()))fail("Cannot create history target-state index");
    QLockFile lock(lockFilePath(QDir(request.root).filePath(".history-index/query.lock")));
    stage("target_query_lock_wait");
    while(!lock.tryLock(25)){check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);if(lock.error()!=QLockFile::LockFailedError)fail("Cannot lock history target-state index");}
    stage("target_query_lock_acquired");
    // The same lock as sample indexing prevents two worker sessions from racing
    // completion/checkpoint writes; originals remain read-only.
    QString quarantined;
    if(QFileInfo::exists(file)) {
        stage("target_existing_check");
        bool usable=true;try {Connection probe(file,true);validateSchema(probe.db);auto integrity=sql(probe.db,"PRAGMA quick_check(1)");usable=integrity.next()&&integrity.value(0).toString()=="ok";}catch(const std::exception&){check(cancel);usable=false;}
        if(!usable){check(cancel);quarantined=quarantineCache(file);}
    }
    stage("target_sql_open");Connection c(file);sql(c.db,"PRAGMA journal_mode=WAL");initializeCache(c.db);
    HistoryReplayPosition cached;
    stage("target_hit_read");
    bool skipIncompleteExact=false;
    qint64 exactCheckpointId=0;
    if(requireCompleteCheckpoint) {
        QSqlQuery exact(c.db);exact.prepare("SELECT id FROM target_state WHERE key=? AND complete=1");
        exact.addBindValue(key(manifest,target));exec(exact);
        if(exact.next())exactCheckpointId=exact.value(0).toLongLong();exact.finish();
        skipIncompleteExact=exactCheckpointId>0&&!hasCompleteCheckpoint(c.db,exactCheckpointId,verifiedManifest,target);
    }
    if(requireCompleteCheckpoint&&exactCheckpointId>0&&!skipIncompleteExact) {
        stage("target_trim_wait");qint64 evicted=0;stage("target_trim_execute");evicted=trimCache(c.db,file,exactCheckpointId);
        stage("target_complete");auto result=QJsonObject{{"coverage_hit",true},{"target_state_cache_hit",true},{"full_state_checkpoint_hit",true},
            {"query_preparations",0},{"raw_packets_read","0"},{"target_cache_evicted_points",QString::number(evicted)},
            {"window_prepare_ns",QString::number(wall.nsecsElapsed())}};
        const auto storage=cacheStorage(c.db,file);for(auto it=storage.begin();it!=storage.end();++it)result.insert(it.key(),it.value());return result;
    }
    if(!skipIncompleteExact&&read(manifest,target,cancel,&cached)) {
        QSqlQuery saved(c.db);saved.prepare("SELECT id FROM target_state WHERE key=?");saved.addBindValue(key(manifest,target));exec(saved);if(!saved.next())fail("Target state identity missing");const auto retained=saved.value(0).toLongLong();saved.finish();
        const bool completeCheckpoint=hasCompleteCheckpoint(c.db,retained,verifiedManifest,target);
        if(!requireCompleteCheckpoint||completeCheckpoint) {
            stage("target_trim_wait");qint64 evicted=0;stage("target_trim_execute");evicted=trimCache(c.db,file,retained);
            stage("target_complete");
            auto result=QJsonObject{{"coverage_hit",true},{"target_state_cache_hit",true},{"full_state_checkpoint_hit",completeCheckpoint},
                {"query_preparations",0},{"raw_packets_read","0"},{"new_raw_packets_read","0"},{"decoded_frames","0"},
                {"target_state_read_rows",QString::number(cached.samples.size())},{"target_cache_format_version",2},
                {"target_cache_budget_bytes",QString::number(diskBudget)},{"target_cache_evicted_points",QString::number(evicted)},
                {"window_prepare_ns",QString::number(wall.nsecsElapsed())}};
            const auto storage=cacheStorage(c.db,file);for(auto it=storage.begin();it!=storage.end();++it)result.insert(it.key(),it.value());return result;
        }
    }
    stage("target_checkpoint_read");QJsonObject priorCheckpoint;
    const bool checkpointHit=HistoryTargetStateCache::readNearestCheckpoint(verifiedManifest,target,cancel,&priorCheckpoint);
    stage("target_recovery");HistoryTargetRecoveryResult recovered;bool checkpointRejected=false;
    try {recovered=HistoryTargetRecovery::recover(request,target,cancel,stageObserver,priorCheckpoint);}
    catch(const std::exception& error) {
        const QString message=QString::fromUtf8(error.what());
        if(priorCheckpoint.isEmpty()||!message.startsWith("Invalid complete replay checkpoint"))throw;
        check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);checkpointRejected=true;
        recovered=HistoryTargetRecovery::recover(request,target,cancel,stageObserver,{});
    }
    QVector<TelemetryDefinition> definitions;
    request.currentProtocol->configure(request.protocolGeneration,[&](const auto& values,const auto&){definitions=values;});
    stage("target_format");QElapsedTimer format;format.start();QVector<QJsonObject> values;values.reserve(recovered.observations.size());
    for(const auto& observation:recovered.observations){check(cancel);values.append(sample(definitions.at(observation.definitionIndex),observation));}
    const auto formatNs=format.nsecsElapsed();QElapsedTimer write;write.start();
    QString budgetReason;
    qint64 estimatedBytes=0;for(const auto& value:values)estimatedBytes+=compact(value).toUtf8().size()*2+512;
    if(!HistoryCacheCoordinator::diskWriteAllowed(estimatedBytes,file,&budgetReason))fail(budgetReason);
    qint64 checkpointRows=0;
    for(const auto& checkpoint:recovered.decoderCheckpoints) {
        check(cancel);QJsonObject bound;for(const auto& item:request.fixedBounds)if(item.toObject().value("record_file").toString()==checkpoint.recordFile){bound=item.toObject();break;}
        if(bound.isEmpty())fail("Checkpoint recording is outside frozen membership");
        HistoryRecordReader reader(checkpoint.recordFile);const int schema=reader.schemaVersion();
        const auto indexFile=QFileInfo(file).dir().filePath(checkpoint.session+QString("-s%1.sqlite").arg(schema));
        stage("target_checkpoint_write_lease");
        auto indexLease=HistoryCacheCoordinator::acquire({indexFile});
        stage("target_checkpoint_write");
        Connection index(indexFile);sql(index.db,"PRAGMA journal_mode=WAL");sql(index.db,"CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT)");
        const auto configuration=manifest.value("decoder_version").toString()+'|'+manifest.value("decoder_fingerprint").toString()+QString("|record_schema=%1").arg(schema);
        auto existing=sql(index.db,"SELECT value FROM metadata WHERE key='configuration'");if(existing.next()&&existing.value(0).toString()!=configuration)fail("Decoder checkpoint index configuration mismatch");existing.finish();
        sql(index.db,"CREATE TABLE IF NOT EXISTS decoder_checkpoint(seq INTEGER,scope TEXT,receive_ns INTEGER,json TEXT NOT NULL,PRIMARY KEY(seq,scope))");
        if(!index.db.transaction())fail(index.db.lastError().text());
        try {
            QSqlQuery config(index.db);config.prepare("INSERT OR IGNORE INTO metadata VALUES('configuration',?)");config.addBindValue(configuration);exec(config);
            QSqlQuery save(index.db);save.prepare("INSERT OR REPLACE INTO decoder_checkpoint VALUES(?,?,?,?)");save.addBindValue(checkpoint.sequence);save.addBindValue(checkpoint.scope);save.addBindValue(checkpoint.receiveNs);save.addBindValue(compact(checkpoint.checkpoint));exec(save);
            check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);if(!index.db.commit())fail(index.db.lastError().text());++checkpointRows;
        }catch(...){index.db.rollback();throw;}
    }
    qint64 committedId=0;
    stage("target_cache_write");
    if(!c.db.transaction())fail(c.db.lastError().text());
    try {
        const auto identity=key(manifest,target);
        QSqlQuery begin(c.db);begin.prepare("INSERT INTO target_state(key,target_ns,complete) VALUES(?,?,0) ON CONFLICT(key) DO UPDATE SET complete=0");begin.addBindValue(identity);begin.addBindValue(target);exec(begin);
        QSqlQuery id(c.db);id.prepare("SELECT id FROM target_state WHERE key=?");id.addBindValue(identity);exec(id);if(!id.next())fail("Target state identity missing");const qint64 targetId=id.value(0).toLongLong();committedId=targetId;id.finish();
        QSqlQuery remove(c.db);remove.prepare("DELETE FROM target_observation WHERE target_id=?");remove.addBindValue(targetId);exec(remove);
        QStringList marks;for(int i=0;i<=fields.size();++i)marks.append("?");
        QSqlQuery insert(c.db);insert.prepare("INSERT OR REPLACE INTO target_observation VALUES("+marks.join(',')+")");
        for(const auto& value:values){check(cancel);insert.bindValue(0,targetId);for(int i=0;i<fields.size();++i)insert.bindValue(i+1,value.value(fields[i]).toVariant());exec(insert);}
        auto diagnostics=recovered.diagnostics;diagnostics.remove("classification");diagnostics.insert("target_format_ns",QString::number(formatNs));diagnostics.insert("target_state_rows_written",QString::number(values.size()));
        QSqlQuery finish(c.db);finish.prepare("UPDATE target_state SET complete=1,boundaries=?,last_frames=?,measurement=? WHERE id=?");
        finish.addBindValue(compact(recovered.streamBoundaries));finish.addBindValue(compact(recovered.lastFrameTimes));finish.addBindValue(compact(diagnostics));finish.addBindValue(targetId);exec(finish);
        if(recovered.fullStateCheckpoint.isEmpty())fail("Complete replay checkpoint was not produced");
        auto fullCheckpoint=recovered.fullStateCheckpoint;
        fullCheckpoint.insert("checkpoint_identity",checkpointIdentity(verifiedManifest));
        const auto allContexts=fullCheckpoint.take("contexts").toArray();QJsonArray activeContexts;
        QSet<QString> activeContextKeys;
        const auto activeStreams=fullCheckpoint.value("current_contexts").toObject();
        for(auto it=activeStreams.begin();it!=activeStreams.end();++it)
            activeContextKeys.insert(it.value().toString());
        for(const auto& value:allContexts) {
            const auto context=value.toObject();const QString contextKey=context.value("session").toString()+QChar(31)+context.value("domain").toString();
            if(activeContextKeys.contains(contextKey))activeContexts.append(QJsonObject{{"record_file",context.value("record_file")},
                {"session",context.value("session")},{"domain",context.value("domain")}});
        }
        fullCheckpoint.insert("context_catalog",activeContexts);fullCheckpoint.insert("target_state_rows_written",QString::number(values.size()));
        QSqlQuery saveCheckpoint(c.db);saveCheckpoint.prepare("INSERT OR REPLACE INTO target_checkpoint(target_id,identity,target_ns,payload) VALUES(?,?,?,?)");
        saveCheckpoint.addBindValue(targetId);saveCheckpoint.addBindValue(checkpointIdentity(verifiedManifest));saveCheckpoint.addBindValue(target);
        saveCheckpoint.addBindValue(compact(fullCheckpoint));exec(saveCheckpoint);
        QSqlQuery clearPrior(c.db);clearPrior.prepare("DELETE FROM target_checkpoint_prior_valid WHERE target_id=?");clearPrior.addBindValue(targetId);exec(clearPrior);
        QSqlQuery savePrior(c.db);savePrior.prepare("INSERT OR REPLACE INTO target_checkpoint_prior_valid(target_id,source,channel,id,payload) VALUES(?,?,?,?,?)");
        for(const auto& item:recovered.priorValidCheckpoint) {
            check(cancel);const auto observation=item.toObject();savePrior.bindValue(0,targetId);savePrior.bindValue(1,observation.value("source"));
            savePrior.bindValue(2,observation.value("channel"));savePrior.bindValue(3,observation.value("id"));
            savePrior.bindValue(4,compact(observation));exec(savePrior);
        }
        check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);if(!c.db.commit())fail(c.db.lastError().text());
    }catch(...){c.db.rollback();throw;}
    stage("target_trim_wait");qint64 evicted=0;stage("target_trim_execute");evicted=trimCache(c.db,file,committedId);
    auto result=recovered.diagnostics;result.insert("target_cache_format_version",2);result.insert("target_cache_budget_bytes",QString::number(diskBudget));result.insert("target_cache_evicted_points",QString::number(evicted));result.insert("target_cache_disk_bytes",QString::number(QFileInfo(file).size()+QFileInfo(file+"-wal").size()));if(!quarantined.isEmpty())result.insert("target_cache_quarantined_file",quarantined);result.insert("target_state_cache_hit",false);if(!result.contains("raw_packets_read"))result.insert("raw_packets_read",result.value("light_route_packets"));
    const auto storage=cacheStorage(c.db,file);for(auto it=storage.begin();it!=storage.end();++it)result.insert(it.key(),it.value());
    if(requireCompleteCheckpoint&&storage.value("target_cache_budget_exceeded").toBool())
        fail(QStringLiteral("活动回放必需状态已超过检查点额度，已停止可选检查点准备。"));
    result.insert("decoded_frames",result.value("routed_logical_frames"));result.insert("query_preparations",0);
    result.insert("target_state_rows_written",QString::number(values.size()));result.insert("target_format_ns",QString::number(formatNs));
    result.insert("decoder_checkpoint_rows_written",QString::number(checkpointRows));
    result.insert("full_state_checkpoint_written",true);result.insert("full_state_checkpoint_version",1);
    result.insert("prior_full_state_checkpoint_used",checkpointHit);
    result.insert("prior_full_state_checkpoint_rejected",checkpointRejected);
    if(checkpointHit){result.insert("prior_checkpoint_target_ns",priorCheckpoint.value("target_ns"));result.insert("prior_checkpoint_identity",checkpointIdentity(verifiedManifest));}
    result.insert("target_state_write_ns",QString::number(write.nsecsElapsed()));result.insert("window_prepare_ns",QString::number(wall.nsecsElapsed()));
    result.insert("preparation_timing_scope","exact target recovery; does not establish raw windows or prefix coverage");stage("target_complete");return result;
}
