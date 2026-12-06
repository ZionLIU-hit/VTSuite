#include "history/HistoryChannelIdentity.h"
#include "HistoryQuery.h"
#include "HistoryCacheCoordinator.h"
#include "HistorySql.h"
#include "HistoryRecordReader.h"
#include "HistoryDecodePlan.h"
#include "HistoryResult.h"
#include "HistoryIndexedResult.h"
#include "HistoryPlotDataReader.h"
#include "HistoryPlotMemory.h"
#include "HistoryTime.h"
#include "ProtocolJsonCodec.h"
#include "LegacyFrameDecoder.h"
#include "DatagramRouting.h"
#include "TelemetryManager.h"
#include "core/TelemetryRawFormatter.h"
#include "HistorySampleStore.h"
#include "HistoryTrendSummary.h"
#include <QDir>
#include <QRegularExpression>
#include <QFileInfo>
#include <QFile>
#include <QDateTime>
#include <QJsonDocument>
#include <QElapsedTimer>
#include <QSaveFile>
#include <QLockFile>
#include <QSet>
#include <QCryptographicHash>
#include <QMutex>
#include <QMutexLocker>
#include <memory>
#include <map>
#include <cmath>
#include <limits>
#include <optional>
#include <tuple>
using namespace HistorySql;
namespace {
const QString decoderVersion=QStringLiteral("history-query-columnar-5");
constexpr int samplePayloadVersion=5;
QMutex rawVariableMutex;
QHash<QString,std::weak_ptr<const VtmPlot::PlotDataSet>> rawVariableCache;
std::shared_ptr<const VtmPlot::PlotDataSet> cachedRawVariable(const QString& key) {
    QMutexLocker guard(&rawVariableMutex);auto it=rawVariableCache.find(key);if(it==rawVariableCache.end())return {};
    auto result=it.value().lock();if(!result)rawVariableCache.erase(it);return result;
}
void rememberRawVariable(const QString& key,const std::shared_ptr<const VtmPlot::PlotDataSet>& value) {
    QMutexLocker guard(&rawVariableMutex);for(auto it=rawVariableCache.begin();it!=rawVariableCache.end();)if(it.value().expired())it=rawVariableCache.erase(it);else ++it;
    while(rawVariableCache.size()>=256)rawVariableCache.erase(rawVariableCache.begin());rawVariableCache.insert(key,value);
}
void checkCancel(const std::atomic_bool& cancel) { if(cancel.load()) fail(QStringLiteral("CANCELLED")); }
QString precise(double value) { return std::isfinite(value) ? QString::number(value,'g',17) : QString(); }
QByteArray json(const QJsonObject& object) { return QJsonDocument(object).toJson(QJsonDocument::Compact); }
bool currentSamplePayload(const QString& file) {
    if(!QFileInfo::exists(file))return false;
    Connection cache(file,true);auto version=sql(cache.db,"SELECT value FROM metadata WHERE key='sample_payload_version'");
    return version.next()&&version.value(0).toInt()==samplePayloadVersion;
}
struct Decoder {
    quint32 ordinal=0; // Query-local identity; never persisted as telemetry identity.
    TelemetryStore store;
    TelemetryManager manager{&store};
    LegacyFrameDecoder decoder;
    TelemetryBatch effective;
    bool directOnly=false;
    bool warming=false;
    bool queryExecution=false;
    LegacyFrameDecoder::WorkProfile warmProfile;
    const QString recordedChannel;
    Decoder(const HistoryDecodePlan& plan, const QString& channel, bool warmup, bool ordinaryQuery)
        : recordedChannel(channel) {
        QString error;
        if(!store.initialize(plan.definitions,&error)) fail(error);
        QStringList errors;
        if(!manager.configureFormulas(&errors)) fail(errors.join(';'));
        if(!(warmup?plan.configureWarmupDecoder(&decoder,&error,recordedChannel):plan.configureDecoder(&decoder,&error,recordedChannel))) fail(error);
        warming=warmup;
        queryExecution=ordinaryQuery;
        if(queryExecution)decoder.prepareHistoryQueryExecution();
        directOnly=decoder.routeConfiguration().isEmpty();
        QObject::connect(&manager,&TelemetryManager::batchAppliedDetailed,&manager,
            [this](const TelemetryBatch& batch,qint64){effective=batch;},Qt::DirectConnection);
    }
    void finishWarmup(const HistoryDecodePlan& plan) {
        if(!warming)return;
        warmProfile=decoder.workProfile();
        QString error;if(!plan.configureDecoder(&decoder,&error,recordedChannel))fail(error);
        if(queryExecution)decoder.prepareHistoryQueryExecution();
        warming=false;
    }
    LegacyFrameDecoder::WorkProfile workProfile() const {
        auto profile=decoder.workProfile();
        profile.routingNs+=warmProfile.routingNs;profile.extractionNs+=warmProfile.extractionNs;
        profile.diagnosticObjectsNs+=warmProfile.diagnosticObjectsNs;
        profile.diagnosticMaterializations+=warmProfile.diagnosticMaterializations;
        profile.calls+=warmProfile.calls;
        profile.fieldExtractions+=warmProfile.fieldExtractions;profile.preparedExtractions+=warmProfile.preparedExtractions;
        return profile;
    }
    void applyRecorded(const TelemetryBatch& decoded,qint64 receiveNs) {
        effective={};
        if(receiveNs>0) {manager.applyBatch(decoded);return;}
        auto recorded=decoded;recorded.timestampNs=receiveNs;
        for(auto& update:recorded.updates)update.timestampNs=receiveNs;
        QVector<QPair<bool,qint64>> priorValidity;priorValidity.reserve(store.size());
        for(int index=0;index<store.size();++index) {
            const auto& runtime=store.runtimeValue(index);
            priorValidity.append({runtime.hasValidSample,runtime.lastValidSampleTimestampNs});
        }
        manager.applyBatch(recorded);
        // TelemetryStore's missing-time fallback is correct for live batches,
        // but this packet has an explicit recorded time of zero. Restore the
        // recorded source/receive/last-valid values only on this sentinel path.
        for(const auto& update:effective.updates) {
            if(update.telemetryIndex<0||update.telemetryIndex>=store.size())continue;
            auto runtime=store.runtimeValue(update.telemetryIndex);
            runtime.sourceTimestampNs=update.timestampNs;
            runtime.receiveTimestampNs=receiveNs;
            if(runtime.quality==DataQuality::Valid) {
                runtime.hasValidSample=true;
                runtime.lastValidSampleTimestampNs=receiveNs;
            } else {
                runtime.hasValidSample=priorValidity.at(update.telemetryIndex).first;
                runtime.lastValidSampleTimestampNs=priorValidity.at(update.telemetryIndex).second;
            }
            store.restoreRuntimeValue(update.telemetryIndex,runtime);
        }
    }
    QJsonObject checkpoint(const QSet<QString>& stateIds) const {
        QJsonArray values;
        for(int i=0;i<store.size();++i) {
            if(!stateIds.contains(store.definition(i).id))continue;
            const auto& v=store.runtimeValue(i); if(!v.updateSequence) continue;
            QJsonArray raw,engineering; for(double x:v.rawArray) raw.append(precise(x));for(double x:v.engineeringArray)engineering.append(precise(x));
            values.append(QJsonObject{{"id",store.definition(i).id},{"raw",precise(v.rawValue)},{"eng",precise(v.engineeringValue)},
                {"integer",v.rawInteger},{"hex",v.logicalRawHex},{"bytes",QString::fromLatin1(v.rawBytes.toHex())},
                {"source",QString::fromLatin1(v.sourceRawBytes.toHex())},{"array",raw},
                {"integers",QJsonArray::fromStringList(v.rawIntegerArray)},{"hexes",QJsonArray::fromStringList(v.logicalRawHexArray)},
                {"width",v.logicalRawBitWidth},{"signed",v.logicalRawSigned},
                {"time",QString::number(v.sourceTimestampNs)},{"quality",int(v.quality)},
                {"engineering_array",engineering},{"receive_time",QString::number(v.receiveTimestampNs)},
                {"update_sequence",QString::number(v.updateSequence)},{"applicability",int(v.applicability)},{"alarm",int(v.alarmLevel)},
                {"has_valid_sample",v.hasValidSample},{"last_valid_time",QString::number(v.lastValidSampleTimestampNs)}});
        }
        return {{"values",values}};
    }
    void restore(const QJsonObject& checkpoint) {
        for(const auto& item:checkpoint.value("values").toArray()) {
            const auto j=item.toObject();TelemetryRuntimeValue v;
            v.rawValue=j.value("raw").toString().toDouble();v.engineeringValue=j.value("eng").toString().toDouble();
            v.rawInteger=j.value("integer").toString();v.logicalRawHex=j.value("hex").toString();
            v.rawBytes=QByteArray::fromHex(j.value("bytes").toString().toLatin1());v.sourceRawBytes=QByteArray::fromHex(j.value("source").toString().toLatin1());
            for(const auto& x:j.value("array").toArray())v.rawArray.append(x.toString().toDouble());
            for(const auto& x:j.value("engineering_array").toArray())v.engineeringArray.append(x.toString().toDouble());
            for(const auto& x:j.value("integers").toArray())v.rawIntegerArray.append(x.toString());
            for(const auto& x:j.value("hexes").toArray())v.logicalRawHexArray.append(x.toString());
            v.logicalRawBitWidth=j.value("width").toInt();v.logicalRawSigned=j.value("signed").toBool();
            v.sourceTimestampNs=j.value("time").toString().toLongLong();v.receiveTimestampNs=j.value("receive_time").toString().toLongLong();
            v.updateSequence=j.value("update_sequence").toString().toULongLong();v.quality=DataQuality(j.value("quality").toInt());
            v.applicability=TelemetryApplicability(j.value("applicability").toInt());v.alarmLevel=AlarmLevel(j.value("alarm").toInt());
            v.hasValidSample=j.value("has_valid_sample").toBool();v.lastValidSampleTimestampNs=j.value("last_valid_time").toString().toLongLong();
            const int index=store.indexForId(j.value("id").toString());
            if(index>=0)store.restoreRuntimeValue(index,v);
        }
    }
};
struct EncodedSampleValues {QString raw,engineering,logicalRawHex,enumText;int bitWidth=0;};
EncodedSampleValues encodeObservation(const TelemetryDefinition& d,const TelemetryRuntimeValue& v) {
    const bool observed=v.quality==DataQuality::Valid||!v.rawInteger.isEmpty()||!v.logicalRawHex.isEmpty()
        ||!v.rawArray.isEmpty()||(d.isDerived&&v.updateSequence>0);
    // A calculated observation can have an engineering value and no physical
    // raw value. Runtime width zero is distinct from an integer equal to zero.
    const bool rawObserved=observed&&!(d.isDerived&&v.logicalRawBitWidth==0);
    EncodedSampleValues result;
    // Internal sample indexes must retain the decoder runtime calculation slot.
    // Physical display absence is represented separately by rawExactText.
    result.raw=observed?(v.rawInteger.isEmpty()?precise(v.rawValue):v.rawInteger):QString{};
    const bool identityInteger=rawObserved&&!v.rawInteger.isEmpty()&&!d.formula&&!d.isDerived
        &&d.scale&&*d.scale==1.0&&d.bias==0.0;
    result.engineering=observed?(identityInteger?v.rawInteger:precise(v.engineeringValue)):QString{};
    // An identity-scaled integer has an exact engineering representation too.
    // Plot coordinates may be double, but exports/tooltips must not label a
    // rounded UInt64 coordinate as the exact observed value.
    if(!d.enumMapping.isEmpty()&&v.quality==DataQuality::Valid) {
        bool ok=false;const qint64 code=result.raw.toLongLong(&ok);
        result.enumText=ok&&d.enumMapping.contains(code)?d.enumMapping.value(code):QStringLiteral("未定义状态码 %1").arg(result.raw);
    }
    if(d.elementCount>1&&observed) {
        QJsonArray raw,engineering;
        for(int n=0;n<v.rawArray.size();++n)
            raw.append(n<v.rawIntegerArray.size()?v.rawIntegerArray[n]:precise(v.rawArray[n]));
        for(double value:v.engineeringArray)engineering.append(precise(value));
        result.raw=QString::fromUtf8(QJsonDocument(raw).toJson(QJsonDocument::Compact));
        result.engineering=QString::fromUtf8(QJsonDocument(engineering).toJson(QJsonDocument::Compact));
    }
    result.bitWidth=v.logicalRawBitWidth>0?v.logicalRawBitWidth:TelemetryRawFormatterDetail::defaultBitWidth(d);
    if(rawObserved) {
        if(d.elementCount<=1&&!v.logicalRawHex.isEmpty()) {
            const int digits=TelemetryRawFormatterDetail::hexDigitWidth(result.bitWidth);
            result.logicalRawHex=digits>0?v.logicalRawHex.rightJustified(digits,QLatin1Char('0')):v.logicalRawHex;
        } else result.logicalRawHex=formatTelemetryLogicalRaw(d,v);
    }
    return result;
}
TelemetryPlotSample plotObservation(const TelemetryDefinition& d,const TelemetryRuntimeValue& v,
    const QString& recordFile,const QString& session,qint64 sequence,int logical,qint64 time,
    const QString& domain,const QString& source,const QString& channel,
    const QString& frameKey,const QString& timeSegment) {
    const auto encoded=encodeObservation(d,v);TelemetryPlotSample sample;
    sample.telemetryId=d.id;sample.receiveTimestampNs=sample.originalReceiveTimestampNs=time;
    sample.batchKey=quint64(sequence);sample.physicalSequence=sequence;sample.logicalFrame=logical;
    sample.clockDomain=domain;sample.recordingSessionId=session;sample.timeSegment=timeSegment;
    sample.frameKey=frameKey;
    sample.recordFile=recordFile;sample.source=source;sample.channel=channel;
    sample.logicalRaw=encoded.raw;sample.rawExactText=sample.logicalRaw;
    sample.exactEngineeringText=encoded.engineering;sample.logicalRawHex=encoded.logicalRawHex;
    sample.sourceRawBytes=v.sourceRawBytes;sample.qualityCode=int(v.quality);
    sample.quality=v.quality==DataQuality::Valid?QStringLiteral("有效"):
        v.quality==DataQuality::Stale?QStringLiteral("过期"):
        v.quality==DataQuality::ParseError?QStringLiteral("解析失败"):QStringLiteral("无效");
    sample.bitWidth=encoded.bitWidth;sample.runtimeApplicability=int(v.applicability);
    sample.runtimeRawBitWidth=v.logicalRawBitWidth;sample.runtimeRawSigned=v.logicalRawSigned;
    sample.stateText=encoded.enumText;
    // P0-1: 'g',17 text round-trips IEEE-754 doubles exactly, so the numeric
    // fields can be read from the runtime values directly instead of
    // re-parsing the display strings back with QString::toDouble.
    // Arrays store a JSON array text that toDouble() would reject; keep them
    // non-numeric exactly as the original parse did.
    const bool engineeringOk=d.elementCount<=1&&!encoded.engineering.isEmpty();
    sample.engineeringValue=engineeringOk?v.engineeringValue:0.0;
    sample.valid=engineeringOk&&v.quality==DataQuality::Valid&&std::isfinite(v.engineeringValue);
    if(d.elementCount<=1&&v.quality==DataQuality::Valid) {
        if(!v.rawInteger.isEmpty()) {
            bool rawOk=false;const double rawValue=v.rawInteger.toDouble(&rawOk);
            if(rawOk&&std::isfinite(rawValue))sample.rawNumericValue=rawValue;
        } else if(!encoded.raw.isEmpty()&&std::isfinite(v.rawValue)) {
            sample.rawNumericValue=v.rawValue;
        }
    }
    if(d.isDerived&&v.logicalRawBitWidth==0){sample.rawExactText.clear();sample.rawNumericValue.reset();}
    return sample;
}
struct Bound {
    QString file, session, state, identity;
    qint64 upper = 0, minTime = 0, maxTime = 0;
    int recordSchema = 0;
};
QJsonArray recordCoverageGaps(QVector<QPair<qint64,qint64>> ranges) {
    std::sort(ranges.begin(),ranges.end(),[](const auto& a,const auto& b){return a.first<b.first;});
    QJsonArray result;if(ranges.isEmpty())return result;qint64 coveredTo=ranges.first().second;
    for(qsizetype i=1;i<ranges.size();++i) {
        if(coveredTo<ranges[i].first)result.append(QJsonObject{{"from_ns",QString::number(coveredTo)},
            {"to_ns",QString::number(ranges[i].first)},{"kind","record_gap"},{"time_basis","receive"}});
        coveredTo=qMax(coveredTo,ranges[i].second);
    }
    return result;
}
struct DeferredImageCoverage {
    QString cacheFile; qint64 start=0,last=0,upper=0; QStringList ids;
};
struct DeferredImageFile {
    QString cacheFile;qint64 upper=0,summaryFrom=0,summaryTo=0;bool hasRangeSummary=false;
    QVector<DeferredImageCoverage> blocks;
};
struct LocationStats {
    qint64 opened=0,hits=0,excludedWithoutOpen=0;
    QJsonObject json() const {return {{"raw_files_opened",opened},{"catalog_metadata_hits",hits},
        {"cached_files_excluded_without_open",excludedWithoutOpen},
        {"scope","record catalog selection only; excludes later packet and plot reads"}};}
};
QVector<Bound> locate(const HistoryQueryRequest& r, QSqlDatabase& catalog,QJsonArray& warnings,bool& partial,
                      LocationStats* stats=nullptr) {
    QVector<Bound> bounds; QMap<QString,int> identities;
    const auto files=r.recordFile.isEmpty()?QDir(r.root).entryList({"*.sqlite"},QDir::Files,QDir::Name):QStringList{QFileInfo(r.recordFile).fileName()};
    for(const auto& name:files) {
        const QString path=r.recordFile.isEmpty()?QDir(r.root).absoluteFilePath(name):QFileInfo(r.recordFile).absoluteFilePath(); QFileInfo info(path);
        QJsonObject frozen;
        if(r.useFixedBounds) {
            for(const auto& value:r.fixedBounds) {
                const auto candidate=value.toObject();
                if(QFileInfo(candidate.value("record_file").toString()).absoluteFilePath()==path){frozen=candidate;break;}
            }
            if(frozen.isEmpty())continue;
        }
        try {
            Bound b; b.file=path;
            QSqlQuery known(catalog); known.prepare("SELECT session,state,identity,upper_seq,min_ns,max_ns FROM recording WHERE path=? AND size=? AND modified=? AND state<>'RECORDING'");
            known.addBindValue(path); known.addBindValue(info.size()); known.addBindValue(info.lastModified().toMSecsSinceEpoch()); exec(known);
            if(known.next()) { if(stats)++stats->hits;b.session=known.value(0).toString(); b.state=known.value(1).toString(); b.identity=known.value(2).toString(); b.upper=known.value(3).toLongLong(); b.minTime=known.value(4).toLongLong(); b.maxTime=known.value(5).toLongLong(); }
            else {
                if(stats)++stats->opened;
                HistoryRecordReader reader(path);b.recordSchema=reader.schemaVersion();
                const auto metadata = reader.recordingMetadata();
                b.session = metadata.sessionId;
                b.state = metadata.state;
                b.identity = b.session + '|' + QString::number(metadata.startedNs);
                b.upper = metadata.upperSequence;
                b.minTime = metadata.minReceiveNs;
                b.maxTime = metadata.maxReceiveNs;
                QSqlQuery save(catalog); save.prepare("INSERT OR REPLACE INTO recording VALUES(?,?,?,?,?,?,?,?,?)");
                save.addBindValue(path); save.addBindValue(info.size()); save.addBindValue(info.lastModified().toMSecsSinceEpoch());
                save.addBindValue(b.session); save.addBindValue(b.state); save.addBindValue(b.identity); save.addBindValue(b.upper); save.addBindValue(b.minTime); save.addBindValue(b.maxTime); exec(save);
            }
            known.finish();
            if(r.useFixedBounds) {
                if(b.session!=frozen.value("session").toString())fail(QStringLiteral("固定记录会话已变化；请重新打开回放。"));
                b.upper=qMin(b.upper,frozen.value("upper_sequence").toString().toLongLong());
                if(frozen.contains("min_receive_ns"))b.minTime=frozen.value("min_receive_ns").toString().toLongLong();
                if(frozen.contains("max_receive_ns"))b.maxTime=frozen.value("max_receive_ns").toString().toLongLong();
            }
            if(QUuid(b.session).isNull()) fail(QStringLiteral("无效的原始会话身份"));
            if(r.timeBasis=="receive" && (b.maxTime<r.fromNs || b.minTime>r.toNs)) {
                if(stats&&b.recordSchema==0)++stats->excludedWithoutOpen;
                continue;
            }
            // Closed, unchanged recordings outside the range need no SQLite
            // connection. Read the schema only for an actual candidate; the
            // existing catalog format remains usable by earlier releases.
            if(b.recordSchema==0){if(stats)++stats->opened;HistoryRecordReader reader(path);b.recordSchema=reader.schemaVersion();}
            if(identities.contains(b.identity)) {
                auto& prior=bounds[identities.value(b.identity)];
                if(b.upper>prior.upper) prior=b;
                warnings.append(QStringLiteral("重复记录文件已按原始会话身份去重：%1").arg(name)); continue;
            }
            if(b.state=="FAULT" || b.state=="INTERRUPTED") { partial=true; warnings.append(QStringLiteral("会话 %1 存在记录中断，结果覆盖不完整。").arg(b.session)); }
            identities.insert(b.identity,bounds.size()); bounds.append(b);
        } catch(const std::exception& e) { partial=true; warnings.append(QStringLiteral("记录文件 %1 无法查询：%2").arg(name,QString::fromUtf8(e.what()))); }
    }
    return bounds;
}
QJsonObject definitionJson(const TelemetryDefinition& d) {
    return {{"id",d.id},{"name",d.name},{"group",d.subsystem},{"unit",d.unit},{"data_type",ProtocolJsonCodec::dataTypeToString(d.dataType)},{"has_enum",!d.enumMapping.isEmpty()},{"is_derived",d.isDerived},{"is_derived_bit_field",d.isDerivedBitField}};
}
void pruneQueryResults(QSqlDatabase& catalog,const QString& root) {
    struct Saved { qint64 id,size; QString file; }; QVector<Saved> saved; qint64 bytes=0;
    auto rows=sql(catalog,"SELECT id,file,size FROM query_result ORDER BY id DESC");
    while(rows.next()) { Saved item{rows.value(0).toLongLong(),rows.value(2).toLongLong(),rows.value(1).toString()};saved.append(item);bytes+=item.size; } rows.finish();
    int count=saved.size();
    for(int i=saved.size()-1;i>=0 && (count>4 || bytes>512LL*1024*1024);--i) {
        const auto& item=saved[i]; const QFileInfo file(item.file);
        // Delete only this catalog's generated SQLite copies inside results/.
        if(HistoryCacheCoordinator::canonicalFile(file.absolutePath())!=HistoryCacheCoordinator::canonicalFile(root) || file.suffix()!="sqlite"
            || QUuid(file.completeBaseName()).isNull()) continue;
        if(!HistoryCacheCoordinator::retire(item.file))continue;
        QSqlQuery remove(catalog);remove.prepare("DELETE FROM query_result WHERE id=?");remove.addBindValue(item.id);exec(remove);
        bytes-=item.size;--count;
    }
}
}
HistoryRawImageResult HistoryQuery::runRawImage(const HistoryQueryRequest& r,const std::atomic_bool& cancel,
    std::function<void(const QJsonObject&)> diagnosticProgress,const QString& requestedResultFile,ImagePlotDataReady imageReady) {
    if(!r.currentProtocol||!r.currentProtocol->isLoaded())fail(QStringLiteral("请先加载遥测协议。"));
    if(r.timeBasis!="receive"||r.fromNs>r.toNs||r.ids.isEmpty()||r.ids.size()>100||r.allTelemetry)
        fail(QStringLiteral("原始报文图像试验仅支持接收时间、1–100个所选遥测；全遥测回放继续使用完整状态路径。"));
    QElapsedTimer total;total.start();ScopedSqlMetrics metrics;
    const auto check=[&]{checkCancel(cancel);r.currentProtocol->ensureCurrent(r.protocolGeneration);};check();
    QJsonObject stages,definitions,names;QVector<TelemetryDefinition> all;QJsonObject protocol;
    auto ids=r.ids;ids.removeDuplicates();ids.sort();const QSet<QString> requestedIds(ids.begin(),ids.end());
    r.currentProtocol->configure(r.protocolGeneration,[&](const auto& defs,const auto& metadata){all=defs;protocol=metadata;for(const auto& d:defs)if(requestedIds.contains(d.id)){definitions.insert(d.id,definitionJson(d));names.insert(d.id,d.name);}});
    for(const auto& id:ids)if(!definitions.contains(id))fail(QStringLiteral("当前协议缺少遥测：")+id);
    QJsonObject selectedDefinitions,selectedNames;for(const auto& id:ids){selectedDefinitions.insert(id,definitions.value(id));selectedNames.insert(id,names.value(id));}
    const auto fingerprint=r.currentProtocol->decodeFingerprint(r.protocolGeneration);
    QJsonObject locationDiagnostics;
    auto frozen=r.useFixedBounds?r.fixedBounds:captureRecordingBounds(r,&locationDiagnostics);
    HistoryPlotMemory::Reservation decodeMemory;decodeMemory.add(qint64(all.size())*(sizeof(TelemetryDefinition)+2048)+QJsonDocument(protocol).toJson(QJsonDocument::Compact).size());
    const QString indexRoot=QDir(r.root).filePath(".history-index");
    const QString cacheRoot=QDir(indexRoot).filePath("raw-image-v1");if(!QDir().mkpath(cacheRoot))fail(QStringLiteral("无法创建原始图像试验缓存目录。"));
    const QJsonObject identity{{"bounds",frozen},{"fingerprint",fingerprint},{"from_ns",QString::number(r.fromNs)},{"to_ns",QString::number(r.toNs)},{"time_basis",r.timeBasis},{"format",3},{"record_gap_policy",1}};
    // This key replaces re-decoding the same physical window and changes which
    // completed variable chunks can be reused; it is not an audit checksum.
    const QString key=QString::fromLatin1(QCryptographicHash::hash(json(identity),QCryptographicHash::Sha256).toHex());
    const QString cacheFile=QDir(cacheRoot).filePath(key+".sqlite");
    HistoryCacheCoordinator::registerRoot(r.root);auto lease=HistoryCacheCoordinator::acquire({cacheFile});
    QLockFile lock(lockFilePath(cacheFile+".lock"));while(!lock.tryLock(25))check();
    QStringList missing=ids,reused;
    QHash<QString,std::shared_ptr<VtmPlot::PlotDataSet>> decodedSeries;
    QHash<QString,std::shared_ptr<HistoryPlotMemory::QueryBatch>> seriesWriters;
    QJsonObject manifest{{"compact_raw_image",true},{"compact_file",cacheFile},{"ids",QJsonArray::fromStringList(ids)},
        {"from_ns",QString::number(r.fromNs)},{"to_ns",QString::number(r.toNs)},{"time_basis",r.timeBasis},
        {"decoder_fingerprint",fingerprint},{"decoder_version","direct-raw-image-2"},{"column_definitions",selectedDefinitions},
        {"fixed_bounds",frozen},{"sources",QJsonArray{}},{"sample_payload_version",samplePayloadVersion},{"state","COMPLETED"},{"protocol_generation",QString::number(r.protocolGeneration)},{"compact_cache_complete",false}};
    auto data=std::make_shared<VtmPlot::PlotDataSet>();data->timeBasis=r.timeBasis;
    const QString resultFile=requestedResultFile.isEmpty()?QDir(cacheRoot).filePath(QUuid::createUuid().toString(QUuid::WithoutBraces)+".sqlite"):requestedResultFile;
    auto handle=HistoryPlotDataReader::openManifest(resultFile,manifest,{},false,r.root);
    data->owner=std::const_pointer_cast<HistoryQueryDataHandle>(handle);data->querySessionIdentity=resultFile;
    for(const auto& id:ids) {const auto d=definitions.value(id).toObject();TelemetryPlotSeriesSpec spec;spec.telemetryId=id;spec.label=d.value("name").toString();spec.unit=d.value("unit").toString();spec.group=d.value("group").toString();data->metadata.insert(id,spec);data->samples.insert(id,{});}
    QElapsedTimer cacheTimer;cacheTimer.start();
    if(QFileInfo::exists(cacheFile)) {
        Connection cache(cacheFile,true);auto table=sql(cache.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_plot_complete_v3'");
        if(table.next()) {
            table.finish();auto proof=sql(cache.db,"SELECT id FROM history_plot_complete_v3");QSet<QString> complete;while(proof.next())complete.insert(proof.value(0).toString());proof.finish();
            for(const auto& id:ids)if(complete.contains(id)) {
                auto one=std::make_shared<HistoryQueryDataHandle>(*handle);one->telemetryIds={id};one->manifest.insert("ids",QJsonArray{id});
                try {
                    auto cached=cachedRawVariable(cacheFile+QLatin1Char('|')+id);
                    if(!cached)cached=HistoryPlotDataReader::read(one,{id},cancel);
                    if(cached)rememberRawVariable(cacheFile+QLatin1Char('|')+id,cached);
                    if(!cached||!cached->samples.contains(id))continue;
                    data->samples[id]=cached->samples.value(id);if(data->gaps.isEmpty())data->gaps=cached->gaps;
                    struct SharedDataOwner {std::shared_ptr<void> prior;std::shared_ptr<const VtmPlot::PlotDataSet> cached;};
                    data->owner=std::make_shared<SharedDataOwner>(SharedDataOwner{data->owner,cached});reused.append(id);missing.removeAll(id);
                }catch(const std::exception&){check();}
            }
        }
    }
    stages.insert("variable_chunk_read",QString::number(cacheTimer.elapsed()));
    for(const auto& id:missing) {auto series=std::make_shared<VtmPlot::PlotDataSet>();series->timeBasis=data->timeBasis;series->owner=std::const_pointer_cast<HistoryQueryDataHandle>(handle);series->metadata.insert(id,data->metadata.value(id));series->samples.insert(id,{});decodedSeries.insert(id,series);seriesWriters.insert(id,std::make_shared<HistoryPlotMemory::QueryBatch>(HistoryPlotMemory::attach(*series)));}
    HistoryDecodePlan plan;QString error;bool rawPlanReady=false,sharedPlanHit=false;
    struct QueryOutput {VtmPlot::PlotDataSet* series=nullptr;HistoryPlotMemory::QueryBatch* writer=nullptr;};
    QVector<QueryOutput> outputs;QVector<quint64> seen;quint64 observationGeneration=0;
    qint64 packets=0,bytesRead=0,warmup=0,fields=0,samples=0,decodeNs=0,readNs=0,prewarmFrom=0,rangePackets=0;
    qint64 queryRouteNs=0,queryExtractNs=0,queryFormulaNs=0,querySampleNs=0,queryLocateNs=0,queryPlanNs=0,queryReadBatches=0;
    qint64 queryConditionNs=0,querySelectionNs=0,queryPreparedNs=0,queryObjectNs=0,queryDecodeCalls=0,queryGapNs=0,queryOrderNs=0;
    QJsonArray gaps;QVector<QPair<qint64,qint64>> recordRanges;bool gapsComplete=true;
    QVector<HistoryPlotGapProof> deferredGapProofs;
    if(!missing.isEmpty())for(const auto& boundValue:frozen) {
        check();const auto b=boundValue.toObject();const auto file=b.value("record_file").toString();HistoryRecordReader reader(file);
        const auto session=b.value("session").toString();if(reader.sessionId()!=session)fail(QStringLiteral("原始记录身份变化；请重新查询。"));
        const qint64 upper=b.value("upper_sequence").toString().toLongLong();QElapsedTimer locateTimer;locateTimer.start();const auto range=reader.packetRange(r.fromNs,r.toNs,upper);queryLocateNs+=locateTimer.nsecsElapsed();if(!range.packetCount)continue;
        if(!rawPlanReady){
            QElapsedTimer planTimer;planTimer.start();const auto shared=r.currentProtocol->queryPlan(r.protocolGeneration,missing,&error,&sharedPlanHit);if(!shared)fail(error);plan=*shared;
            queryPlanNs+=planTimer.nsecsElapsed();rawPlanReady=true;outputs.resize(plan.definitions.size());seen.fill(0,plan.definitions.size());
            for(int i=0;i<plan.definitions.size();++i){const auto& id=plan.definitions[i].id;if(decodedSeries.contains(id))outputs[i]={decodedSeries.value(id).get(),seriesWriters.value(id).get()};}
        }
        rangePackets+=range.packetCount;
        recordRanges.append({b.value("min_receive_ns").toString().toLongLong(),b.value("max_receive_ns").toString().toLongLong()});
        qint64 last=range.firstSequence-1;QJsonObject restored;
        if(plan.requiresPriorState) {
            last=0;QStringList scopeIds;for(const auto& d:plan.definitions)scopeIds.append(d.id);
            const auto scope=QString::fromUtf8(json({{"ids",QJsonArray::fromStringList(scopeIds)}}));
            const auto oldCache=QDir(QDir(indexRoot).filePath("q3-"+fingerprint.left(24))).filePath(session+QString("-s%1.sqlite").arg(b.value("record_schema").toInt()));
            if(QFileInfo::exists(oldCache)) {
                try {Connection prior(oldCache,true);QSqlQuery cp(prior.db);cp.prepare("SELECT seq,json FROM decoder_checkpoint WHERE seq<? AND scope=? ORDER BY seq DESC LIMIT 1");cp.addBindValue(range.firstSequence);cp.addBindValue(scope);exec(cp);
                    if(cp.next()){const auto saved=QJsonDocument::fromJson(cp.value(1).toByteArray()).object();QSet<QString> stored;for(const auto& x:saved.value("scope_ids").toArray())stored.insert(x.toString());bool complete=true;for(const auto& id:plan.warmupIds)if(!stored.contains(id))complete=false;
                        if(complete){last=cp.value(0).toLongLong();restored=saved.value("contexts").toObject();}}}
                catch(const std::exception&){check();}
            }
        }
        prewarmFrom=qMin(prewarmFrom,last);std::map<QString,std::unique_ptr<Decoder>> contexts;
        QVector<HistoryPlotGapObservation> observations;HistoryPlotMemory::Reservation observationMemory;
        HistoryPlotMemory::QueryBatch observationBudget(observationMemory);
        const QString timeSegment=session+QStringLiteral(":0");
        while(last<range.lastSequence) {
            check();HistoryPlotMemory::Reservation batchMemory;batchMemory.add(16*1024*1024);
            QElapsedTimer readTimer;readTimer.start();const auto batch=reader.readQueryBatch(last,range.lastSequence);readNs+=readTimer.nsecsElapsed();++queryReadBatches;if(batch.isEmpty())fail("Raw image cursor did not advance");
            for(const auto& packet:batch) {
                check();last=packet.sequence;++packets;bytesRead+=packet.raw.size();const bool inside=packet.receiveNs>=r.fromNs&&packet.receiveNs<=r.toNs;
                if(!inside&&last<range.firstSequence)++warmup;
                if(last>=range.firstSequence) {observationBudget.add(sizeof(HistoryPlotGapObservation)*2+(packet.source.size()+packet.channel.size())*2);observations.append({packet.sequence,packet.receiveNs,packet.source,packet.channel});}
                const QString contextKey=packet.source+'|'+packet.channel;auto& context=contexts[contextKey];if(!context){decodeMemory.add(qint64(plan.definitions.size())*(sizeof(TelemetryRuntimeValue)+1024)*2);context=std::make_unique<Decoder>(plan,packet.channel,last<range.firstSequence,true);if(restored.contains(contextKey))context->restore(restored.value(contextKey).toObject());}
                if(last>=range.firstSequence)context->finishWarmup(plan);int logical=0;
                routeTelemetryDatagram(packet.raw,HistoryChannelIdentity::isDynamics(packet.channel),context->decoder.datagramFraming(),[&](const QByteArray& raw,bool,bool canonical,bool){
                    check();QElapsedTimer decodeTimer;decodeTimer.start();TelemetryBatch decoded;QString decodeError;
                    if(!context->decoder.decodePacket(raw,packet.receiveNs,&decoded,&decodeError,canonical)){decodeNs+=decodeTimer.nsecsElapsed();return false;}
                    ++logical;decoded.batchSequence=packet.sequence;context->applyRecorded(decoded,packet.receiveNs);fields+=context->effective.updates.size();decodeNs+=decodeTimer.nsecsElapsed();if(!inside)return true;
                    QElapsedTimer sampleTimer;sampleTimer.start();++observationGeneration;QString frameKey;
                    for(const auto& update:context->effective.updates) {
                        const int index=update.telemetryIndex;if(index<0||index>=outputs.size()||!outputs[index].series||seen[index]==observationGeneration)continue;seen[index]=observationGeneration;
                        const auto& d=context->store.definition(index);const auto& v=context->store.runtimeValue(index);
                        if(frameKey.isEmpty())frameKey=session+QLatin1Char(':')+QString::number(packet.sequence)+QLatin1Char(':')+QString::number(logical);
                        auto sample=plotObservation(d,v,file,session,packet.sequence,logical,packet.receiveNs,
                            contextKey,packet.source,packet.channel,frameKey,timeSegment);
                        const auto output=outputs[index];output.writer->sample(sample);output.series->samples[d.id].append(std::move(sample));++samples;if(samples>r.maxSamples)fail(QStringLiteral("查询样本超过明确上限；未返回不完整图像。"));
                    }querySampleNs+=sampleTimer.nsecsElapsed();return true;
                });
            }
            if(diagnosticProgress)diagnosticProgress({{"phase","raw_read_decode"},{"raw_packets_read",QString::number(packets)},{"raw_bytes_read",QString::number(bytesRead)},{"sample_count",QString::number(samples)},{"elapsed_ms",QString::number(total.elapsed())}});
        }
        observationBudget.finish();QElapsedTimer gapTimer;gapTimer.start();bool complete=false;const auto detected=HistoryPlotDataReader::gapsForWindow(file,session,upper,observations,r.fromNs,r.toNs,cancel,&complete,nullptr,nullptr,false,true,&deferredGapProofs);gapsComplete=gapsComplete&&complete;for(const auto& gap:detected)gaps.append(gap);queryGapNs+=gapTimer.nsecsElapsed();
        for(const auto& context:contexts){const auto profile=context.second->workProfile();queryRouteNs+=profile.routingNs;queryExtractNs+=profile.extractionNs;queryFormulaNs+=qRound64(context.second->manager.averageBatchTimeMs()*context.second->manager.appliedBatchCount()*1000000.0);
            queryConditionNs+=profile.conditions.totalNs;querySelectionNs+=profile.routeSelection.totalNs;queryPreparedNs+=profile.preparedRecords.totalNs;queryObjectNs+=profile.temporaryObjects.totalNs;queryDecodeCalls+=profile.calls;}
    }
    if(!missing.isEmpty()) {auto allGaps=recordCoverageGaps(recordRanges);for(const auto& item:gaps)allGaps.append(item);gaps=allGaps;data->gaps.clear();for(const auto& item:gaps){const auto j=item.toObject();VtmPlot::TimeGap gap;gap.fromNs=j.value("from_ns").toString().toLongLong();gap.toNs=j.value("to_ns").toString().toLongLong();gap.recordingSessionId=j.value("session").toString();gap.source=j.value("source").toString();gap.channel=j.value("channel").toString();HistoryPlotMemory::accountGap(*data,gap);data->gaps.append(gap);}}
    for(const auto& writer:std::as_const(seriesWriters))writer->finish();
    for(auto it=decodedSeries.begin();it!=decodedSeries.end();++it){
        const auto& series=it.value();QElapsedTimer orderTimer;orderTimer.start();HistoryPlotDataReader::finalizeSampleOrder(*series,cancel);queryOrderNs+=orderTimer.nsecsElapsed();series->gaps=data->gaps;
        struct GapBudgetOwner {std::shared_ptr<void> prior;std::shared_ptr<HistoryPlotMemory::Reservation> budget;};
        series->owner=std::make_shared<GapBudgetOwner>(GapBudgetOwner{series->owner,HistoryPlotMemory::attach(*data)});
        data->samples[it.key()]=series->samples.value(it.key());
        struct SeriesOwner {std::shared_ptr<void> prior;std::shared_ptr<VtmPlot::PlotDataSet> series;};
        data->owner=std::make_shared<SeriesOwner>(SeriesOwner{data->owner,series});
        rememberRawVariable(cacheFile+QLatin1Char('|')+it.key(),series);
    }
    HistoryPlotDataReader::finalizeSampleOrder(*data,cancel);check();qint64 count=0;QStringList foundIds;QJsonObject sampleCounts;
    for(auto it=data->samples.cbegin();it!=data->samples.cend();++it){count+=it->size();sampleCounts.insert(it.key(),QString::number(it->size()));if(!it->isEmpty())foundIds.append(it.key());}foundIds.sort();
    if(count==0&&missing.isEmpty())for(const auto& value:frozen){check();const auto b=value.toObject();HistoryRecordReader reader(b.value("record_file").toString());rangePackets+=reader.packetRange(r.fromNs,r.toNs,b.value("upper_sequence").toString().toLongLong()).packetCount;}
    const QString state=count>0?QStringLiteral("COMPLETED"):QStringLiteral("NO_DATA");
    const QString reason=count>0?QString{}:rangePackets==0?QStringLiteral("NO_RECORDS_IN_TIME_RANGE"):QStringLiteral("NO_MATCHING_TELEMETRY");
    manifest.insert("query_state",state);manifest.insert("reason",reason);
    manifest.insert("result_view","samples");manifest.insert("samples",QString::number(count));manifest.insert("sample_counts",sampleCounts);
    manifest.insert("plot_gap_evidence_complete",gapsComplete);manifest.insert("plot_gaps",gaps);manifest.insert("sample_count",QString::number(count));
    // Immutable query membership refers to completed compact blocks rather than
    // another JSON/sample copy. The variable chunks are published atomically.
    {Connection result(resultFile);sql(result.db,"CREATE TABLE indexed_manifest(id INTEGER PRIMARY KEY,json TEXT NOT NULL,sampling TEXT NOT NULL)");QSqlQuery save(result.db);save.prepare("INSERT INTO indexed_manifest VALUES(1,?,'raw')");save.addBindValue(QString::fromUtf8(json(manifest)));exec(save);}
    HistoryCacheCoordinator::registerResult(resultFile,manifest,false);
    auto finalHandle=HistoryPlotDataReader::openManifest(resultFile,manifest,{},false,r.root);
    struct FinalOwners {std::shared_ptr<void> prior;std::shared_ptr<const HistoryQueryDataHandle> handle;HistoryCacheCoordinator::Lease lease;};data->owner=std::make_shared<FinalOwners>(FinalOwners{data->owner,finalHandle,lease});
    QJsonObject metadata{{"state",state},{"reason",reason},{"phase",count>0?QString("image_ready"):QString("query_no_data")},{"query_strategy","raw_packets_experimental"},{"image_query_strategy","raw_packets_experimental"},{"result_file_internal",resultFile},{"ids",QJsonArray::fromStringList(ids)},{"column_names",selectedNames},{"column_definitions",selectedDefinitions},{"time_basis",r.timeBasis},{"from_ns",QString::number(r.fromNs)},{"to_ns",QString::number(r.toNs)},{"requested_from_ns",QString::number(r.fromNs)},{"requested_to_ns",QString::number(r.toNs)},
        {"samples",QString::number(count)},{"sample_count",QString::number(count)},{"result_rows","0"},{"result_view","samples"},{"found_ids",QJsonArray::fromStringList(foundIds)},{"sample_counts",sampleCounts},{"rows",QString::number(count)},{"row_count",QString::number(count)},{"raw_packets_read",QString::number(packets)},{"raw_bytes_read",QString::number(bytesRead)},{"warmup_packets",QString::number(warmup)},{"decoded_fields",QString::number(fields)},{"raw_sample_rows_written","0"},{"reused_variable_ids",QJsonArray::fromStringList(reused)},{"decoded_variable_ids",QJsonArray::fromStringList(missing)},
        {"plot_range_complete",count>0},{"decoder_fingerprint",fingerprint},{"decode_plan",plan.diagnostics()},{"fixed_bounds",frozen},{"elapsed_ms",QString::number(total.elapsed())},{"sql_metrics",metrics.snapshot().toJson()},{"memory_budget",HistoryPlotMemory::diagnostics()},
        {"phase_ms",QJsonObject{{"variable_chunk_read",stages.value("variable_chunk_read")},{"raw_read",QString::number(readNs/1000000)},{"decode_formula",QString::number(decodeNs/1000000)},{"complete_image_data",QString::number(total.elapsed())}}}};
    QJsonObject pipeline=metadata;pipeline.insert("plot_source","raw_packets_selected_decode");pipeline.insert("plot_sample_counts",QString::number(count));pipeline.insert("plot_window_gap_evidence_complete",gapsComplete);metadata.insert("image_plot_pipeline",pipeline);
    metadata.insert("decode_work_ms",QJsonObject{{"routing",queryRouteNs/1000000},{"field_extraction",queryExtractNs/1000000},
        {"formula_store_update",queryFormulaNs/1000000},{"plot_sample_construction",querySampleNs/1000000},
        {"packet_range_lookup",queryLocateNs/1000000},{"decode_plan",queryPlanNs/1000000},
        {"route_conditions",queryConditionNs/1000000},{"route_selection",querySelectionNs/1000000},
        {"route_record_preparation",queryPreparedNs/1000000},{"route_temporary_objects",queryObjectNs/1000000},
        {"gap_processing",queryGapNs/1000000},{"sample_ordering",queryOrderNs/1000000}});
    metadata.insert("raw_read_batches",QString::number(queryReadBatches));
    metadata.insert("logical_decode_calls",QString::number(queryDecodeCalls));
    metadata.insert("record_location",locationDiagnostics);metadata.insert("shared_decode_plan_hit",sharedPlanHit);
    // A complete in-memory result is usable for export while optional disk
    // persistence is still pending; this weak entry is not a disk proof.
    HistoryPlotDataReader::rememberPlotData(finalHandle,ids,data,r.protocolGeneration);
    if(imageReady&&count>0)imageReady(data,pipeline);
    QElapsedTimer gapPersistTimer;gapPersistTimer.start();
    try{HistoryPlotDataReader::persistGapProofs(deferredGapProofs,cancel);}
    catch(const std::exception& e){check();metadata.insert("gap_cache_save_error",QString::fromUtf8(e.what()));}
    metadata.insert("gap_cache_save_after_data_ready_ms",gapPersistTimer.elapsed());
    bool persisted=missing.isEmpty();qint64 writeMs=0,writeBytes=0;QString cacheFailureReason;
    if(!missing.isEmpty()&&!cancel.load()) {
        auto cacheHandle=std::make_shared<HistoryQueryDataHandle>(*finalHandle);cacheHandle->resultFile=cacheFile;cacheHandle->telemetryIds=missing;cacheHandle->manifest.remove("compact_file");
        VtmPlot::PlotDataSet pending;pending.timeBasis=data->timeBasis;pending.gaps=data->gaps;for(const auto& id:missing){pending.samples.insert(id,data->samples.value(id));pending.metadata.insert(id,data->metadata.value(id));}
        if(diagnosticProgress)diagnosticProgress({{"phase",count>0?QString("image_cache_persist"):QString("result_cache_persist")},{"image_data_ready",count>0}});
        persisted=HistoryPlotDataReader::persistPlotDataSnapshot(cacheHandle,pending,cancel,&writeMs,&writeBytes,&cacheFailureReason);
    }
    {Connection result(resultFile);manifest.insert("compact_cache_complete",persisted);QSqlQuery update(result.db);update.prepare("UPDATE indexed_manifest SET json=? WHERE id=1");update.addBindValue(QString::fromUtf8(json(manifest)));exec(update);}
    HistoryCacheCoordinator::registerResult(resultFile,manifest,persisted);
    metadata.insert("compact_cache_failure_reason",cacheFailureReason);
    metadata.insert("compact_cache_complete",persisted);metadata.insert("compact_cache_write_ms",QString::number(writeMs));metadata.insert("compact_cache_bytes_written",QString::number(writeBytes));metadata.insert("phase","completed");metadata.insert("elapsed_ms",QString::number(total.elapsed()));check();
    return {data,metadata};
}
void HistoryQuery::forEachRawImageSample(const HistoryRawImageResult& result,const std::function<bool(const QJsonObject&)>& visitor) {
    if(!result.data||!visitor)return;const auto& data=*result.data;
    struct Cursor {const QVector<TelemetryPlotSample>* values;qsizetype index=0;};QVector<Cursor> cursors;
    auto ids=data.samples.keys();ids.sort();for(const auto& id:ids)cursors.append({&data.samples.constFind(id).value(),0});qint64 row=0;
    while(true) {int next=-1;for(int i=0;i<cursors.size();++i){const auto& c=cursors[i];if(c.index>=c.values->size())continue;if(next<0){next=i;continue;}const auto& a=c.values->at(c.index);const auto& b=cursors[next].values->at(cursors[next].index);if(std::tie(a.receiveTimestampNs,a.recordingSessionId,a.physicalSequence,a.logicalFrame,a.telemetryId)<std::tie(b.receiveTimestampNs,b.recordingSessionId,b.physicalSequence,b.logicalFrame,b.telemetryId))next=i;}
        if(next<0)break;auto& c=cursors[next];const auto& sample=c.values->at(c.index++);
        QJsonObject item{{"row_id",QString::number(++row)},{"id",sample.telemetryId},{"receive_ns",QString::number(sample.originalReceiveTimestampNs)},{"time_ns",QString::number(sample.receiveTimestampNs)},{"raw_value",sample.rawExactText},{"engineering_value",sample.exactEngineeringText},{"raw_hex",sample.logicalRawHex},{"source_hex",QString::fromLatin1(sample.sourceRawBytes.toHex().toUpper())},{"enum_text",sample.stateText},{"quality",sample.qualityCode},{"bit_width",sample.bitWidth},{"record_file",sample.recordFile},{"session",sample.recordingSessionId},{"sequence",QString::number(sample.physicalSequence)},{"logical_frame",sample.logicalFrame},{"clock_domain",sample.clockDomain},{"time_segment",sample.timeSegment},{"source",sample.source},{"channel",sample.channel},{"decoder_version","direct-raw-image-2"}};
        const auto definition=result.metadata.value("column_definitions").toObject().value(sample.telemetryId).toObject();
        for(auto it=definition.begin();it!=definition.end();++it)if(!item.contains(it.key()))item.insert(it.key(),it.value());
        if(sample.rawExactText!=sample.logicalRaw)item.insert("runtime_raw_value",sample.logicalRaw);
        item.insert("stable_ref",sample.telemetryId);item.insert("logical_frame_id",sample.frameKey);item.insert("raw_frame_ref",sample.frameKey);
        if(sample.productionTimestampNs)item.insert("production_ns",QString::number(*sample.productionTimestampNs));if(sample.runtimeApplicability)item.insert("runtime_applicability",*sample.runtimeApplicability);if(sample.runtimeRawBitWidth)item.insert("runtime_raw_bit_width",*sample.runtimeRawBitWidth);if(sample.runtimeRawSigned)item.insert("runtime_raw_signed",*sample.runtimeRawSigned);if(!visitor(item))break;
    }
}
QString HistoryQuery::cacheDecoderVersion() { return decoderVersion; }
int HistoryQuery::cacheSamplePayloadVersion() { return samplePayloadVersion; }
QJsonArray HistoryQuery::captureRecordingBounds(const HistoryQueryRequest& request,QJsonObject* locationDiagnostics) {
    const QString indexRoot=QDir(request.root).filePath(".history-index");
    if(!QDir().mkpath(indexRoot))fail(QStringLiteral("无法创建历史旁路索引目录。"));
    Connection catalog(QDir(indexRoot).filePath("catalog.sqlite"));
    sql(catalog.db,"CREATE TABLE IF NOT EXISTS recording(path TEXT PRIMARY KEY,size INTEGER,modified INTEGER,session TEXT,state TEXT,identity TEXT,upper_seq INTEGER,min_ns INTEGER,max_ns INTEGER)");
    QJsonArray warnings,result;bool partial=false;
    LocationStats stats;
    for(const auto& bound:locate(request,catalog.db,warnings,partial,&stats))
        result.append(QJsonObject{{"record_file",bound.file},{"session",bound.session},{"record_schema",bound.recordSchema},
            {"upper_sequence",QString::number(bound.upper)},
            {"min_receive_ns",QString::number(bound.minTime)},{"max_receive_ns",QString::number(bound.maxTime)}});
    if(partial)fail(QStringLiteral("无法完整固定记录文件集合：")+QString::fromUtf8(QJsonDocument(warnings).toJson(QJsonDocument::Compact)));
    if(locationDiagnostics)*locationDiagnostics=stats.json();
    return result;
}
bool HistoryQuery::hasPackets(const QString& root,qint64 fromNs,qint64 toNs) {
    for(const auto& name:QDir(root).entryList({"*.sqlite"},QDir::Files)) {
        try {
            HistoryRecordReader reader(QDir(root).filePath(name));
            if (reader.hasPackets(fromNs, toNs)) return true;
        } catch(const std::exception&) { /* run reports the individual file error. */ }
    }
    return false;
}
QJsonObject HistoryQuery::run(const HistoryQueryRequest& r, const QString& resultFile,
    const std::atomic_bool& cancel, std::function<void(qint64)> progress,
    std::function<void(const QJsonObject&)> firstPage,
    std::function<void(const QJsonObject&)> diagnosticProgress,HistoryQueryPlanCache* reusablePlan,
    std::function<void(const QString&)> resultLeaseReady,ImagePlotDataReady imagePlotDataReady)
{
    if(r.imageQueryStrategy==HistoryImageQueryStrategy::RawPacketsExperimental&&imagePlotDataReady&&r.samplesOnly) {
        const auto result=runRawImage(r,cancel,diagnosticProgress,resultFile,imagePlotDataReady);
        if(resultLeaseReady)resultLeaseReady(result.metadata.value("result_file_internal").toString());
        return result.metadata;
    }
    ScopedSqlMetrics sqlMetrics;
    Q_UNUSED(firstPage); // A result is delivered once, after full completion.
    if ((!r.allTelemetry && (r.ids.isEmpty() || r.ids.size() > 100)) || r.fromNs > r.toNs)
        fail(QStringLiteral("请选择 1–100 个变量和有效时间范围。"));
    if (!r.currentProtocol || !r.currentProtocol->isLoaded()) fail(QStringLiteral("请先加载遥测协议。"));
    if (r.timeBasis != "receive" && r.timeBasis != "production") fail(QStringLiteral("未知查询时间基准。"));
    if (r.timeBasis == "production" && !r.currentProtocol->hasProductionTime())
        fail(QStringLiteral("当前遥测协议未配置生产时间/星时。"));
    const bool stateProjection=r.indexProjection==HistoryIndexProjection::ReplayState;
    const bool rawWindow=r.indexProjection==HistoryIndexProjection::ReplayRawWindow;
    const bool needsRuntime=r.requireRuntimePayload||rawWindow;
    const bool ordinaryQuery=!needsRuntime&&!stateProjection&&!r.prepareOnly;
    const bool directImageQuery=false; // Complete samples publish in bounded blocks before a window plot is built.
    if(stateProjection && (!r.allTelemetry || !r.samplesOnly || r.timeBasis!="receive"))
        fail(QStringLiteral("回放状态索引仅支持内部全遥测接收时间请求。"));
    if(rawWindow&&(!r.allTelemetry||!r.samplesOnly||r.timeBasis!="receive"||!r.useFixedBounds||r.fixedBounds.isEmpty()))
        fail(QStringLiteral("回放原始窗口仅支持冻结记录的内部全遥测接收时间请求。"));
    QElapsedTimer total, phaseClock, watchdog;
    total.start(); phaseClock.start(); watchdog.start();
    QString phase = "file_location";
    QJsonObject live{{"state","RUNNING"},{"started_at",QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)},
        {"requested_from_ns",QString::number(r.fromNs)},{"requested_to_ns",QString::number(r.toNs)}};
    const auto check = [&] {
        r.currentProtocol->ensureCurrent(r.protocolGeneration); checkCancel(cancel);
        if (watchdog.elapsed() > 300000)
            fail(QStringLiteral("Query made no progress in phase %1").arg(phase));
    };
    const auto report = [&](const QString& next, QJsonObject values = {}, bool advances = true) {
        if (phase != next) { phase = next; phaseClock.restart(); advances=true; }
        for (auto it = values.begin(); it != values.end(); ++it) live.insert(it.key(),it.value());
        live.insert("phase",phase); live.insert("phase_elapsed_ms",QString::number(phaseClock.elapsed()));
        live.insert("elapsed_ms",QString::number(total.elapsed()));
        if(advances) {
            live.insert("last_progress_at",QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
            watchdog.restart();
        }
        if (diagnosticProgress) diagnosticProgress(live);
    };
    check();
    QVector<TelemetryDefinition> all;
    QJsonObject protocolMetadata, definitions, columnNames;
    const QSet<QString> requestedDefinitionIds(r.ids.begin(),r.ids.end());
    r.currentProtocol->configure(r.protocolGeneration,[&](const auto& defs,const auto& metadata) {
        all = defs; protocolMetadata = metadata;
        for (const auto& d : defs) {checkCancel(cancel);if(r.allTelemetry||requestedDefinitionIds.contains(d.id))definitions.insert(d.id,rawWindow?QJsonObject{{"id",d.id},{"name",d.name}}:definitionJson(d));}
    });
    QStringList selected = r.allTelemetry ? definitions.keys() : r.ids;
    for (const auto& id : selected) {
        checkCancel(cancel);
        if (!definitions.contains(id)) fail(QStringLiteral("当前遥测协议不存在变量：")+id);
        columnNames.insert(id,definitions.value(id).toObject().value("name"));
    }
    if (!r.prepareOnly && QFileInfo::exists(resultFile)) fail(QStringLiteral("查询结果文件已存在，请使用新会话的缓存文件。"));
    const QString fingerprint = r.currentProtocol->decodeFingerprint(r.protocolGeneration);
    const QString configuration = decoderVersion + '|' + fingerprint + (r.columnarCache ? "|columnar-v3" : "|sqlite-reference");
    const QString indexRoot = QDir(r.root).filePath(".history-index");
    const QString resultsRoot=QDir(indexRoot).filePath("results");
    const bool persistentResultTarget=
        HistoryCacheCoordinator::canonicalFile(QFileInfo(resultFile).absolutePath())
            ==HistoryCacheCoordinator::canonicalFile(resultsRoot)
        &&!QUuid(QFileInfo(resultFile).completeBaseName()).isNull();
    HistoryCacheCoordinator::registerRoot(r.root);
    auto catalogLease=HistoryCacheCoordinator::acquire({QDir(indexRoot).filePath("catalog.sqlite")});
    QVector<HistoryCacheCoordinator::Lease> sourceLeases;
    if (!QDir().mkpath(indexRoot)) fail(QStringLiteral("无法创建历史旁路索引目录。"));
    QLockFile lock(lockFilePath(QDir(indexRoot).filePath("query.lock")));
    while (!lock.tryLock(25)) {
        check(); if (lock.error()!=QLockFile::LockFailedError) fail(QStringLiteral("无法锁定历史旁路索引。"));
        if (total.elapsed()%1000 < 25) report("index_lock",{},false);
    }
    Connection catalog(QDir(indexRoot).filePath("catalog.sqlite"));
    sql(catalog.db,"CREATE TABLE IF NOT EXISTS recording(path TEXT PRIMARY KEY,size INTEGER,modified INTEGER,session TEXT,state TEXT,identity TEXT,upper_seq INTEGER,min_ns INTEGER,max_ns INTEGER)");
    QJsonArray warnings, boundsJson, sources, gaps, fileDiagnostics;
    bool partial = false;
    QElapsedTimer locationTimer;locationTimer.start();
    LocationStats locationStats;
    auto bounds = locate(r,catalog.db,warnings,partial,&locationStats);
    qint64 rangePackets = 0;
    for (auto it = bounds.begin(); it != bounds.end();) {
        HistoryRecordReader reader(it->file);
        if (!reader.hasPackets(r.fromNs,r.toNs)) { it = bounds.erase(it); continue; }
        const auto range = reader.packetRange(r.fromNs,r.toNs,it->upper);
        rangePackets += range.packetCount;
        boundsJson.append(QJsonObject{{"session",it->session},{"record_file",it->file},{"file",it->file},
            {"upper_sequence",QString::number(it->upper)},{"state",it->state},{"record_schema",it->recordSchema},
            {"min_receive_ns",QString::number(it->minTime)},{"max_receive_ns",QString::number(it->maxTime)},
            {"raw_packets_in_requested_range",QString::number(range.packetCount)},
            {"first_requested_sequence",QString::number(range.firstSequence)},
            {"last_requested_sequence",QString::number(range.lastSequence)}});
        ++it;
    }
    const qint64 locateMs = locationTimer.elapsed();
    report("coverage",{{"files",boundsJson},{"raw_packets_in_requested_range",QString::number(rangePackets)},
        {"cache_configuration",configuration},{"decoder_fingerprint",fingerprint}});
    if(!rawWindow)sql(catalog.db,"CREATE TABLE IF NOT EXISTS query_result(id INTEGER PRIMARY KEY AUTOINCREMENT,request TEXT UNIQUE NOT NULL,file TEXT NOT NULL,metadata TEXT NOT NULL,size INTEGER NOT NULL)");
    QJsonObject requestIdentity{{"configuration",configuration},{"bounds",boundsJson},
        {"ids",QJsonArray::fromStringList(selected)},{"from_ns",QString::number(r.fromNs)},
        {"to_ns",QString::number(r.toNs)},{"time_basis",r.timeBasis},{"max_samples",QString::number(r.maxSamples)},
        {"result_view",r.samplesOnly?QString("samples"):QString("frames")},{"result_schema","indexed-typed-membership-2"}};
    requestIdentity.insert("sample_payload_version",samplePayloadVersion);
    // Preserve existing raw-result keys; a sparse replay result must never hit one.
    if(stateProjection)requestIdentity.insert("index_projection","replay_state");
    if(rawWindow)requestIdentity.insert("index_projection","replay_raw_window");
    if(r.requireRuntimePayload)requestIdentity.insert("replay_runtime_payload",1);
    const QString requestKey = rawWindow?QString{}:QString::fromUtf8(json(requestIdentity));
    qint64 resultCacheLookupMs=0,resultCacheIdentityMs=0;
    if (!partial && !r.prepareOnly&&!rawWindow) {
        QElapsedTimer lookupTimer;lookupTimer.start();
        QSqlQuery saved(catalog.db); saved.prepare("SELECT file,metadata FROM query_result WHERE request=?");
        saved.addBindValue(requestKey); exec(saved);
        bool reusable=false;QString savedFile;QJsonObject savedMetadata;
        if(saved.next()&&QFileInfo::exists(saved.value(0).toString())) {
            savedFile=saved.value(0).toString();savedMetadata=QJsonDocument::fromJson(saved.value(1).toByteArray()).object();
            reusable=HistoryCacheCoordinator::canonicalFile(QFileInfo(savedFile).absolutePath())==HistoryCacheCoordinator::canonicalFile(QDir(indexRoot).filePath("results"));
            try {if(reusable) {QElapsedTimer identityTimer;identityTimer.start();const auto savedManifest=HistoryIndexedResult::manifest(savedFile);
                if(needsRuntime&&!HistoryIndexedResult::replayRuntimeCovered(savedManifest,r.fromNs,r.toNs,cancel,stateProjection))reusable=false;
                sourceLeases.append(HistoryCacheCoordinator::acquireResult(savedFile));
                for(const auto& source:savedManifest.value("sources").toArray()) {
                    check();const QString sampleFile=source.toObject().value("file").toString();
                    if(!currentSamplePayload(sampleFile)){reusable=false;break;}
                    if(r.columnarCache){Connection sampleDb(sampleFile);if(!HistorySampleStore::validate(sampleDb.db,sampleFile).isEmpty()){reusable=false;break;}}
                }
                resultCacheIdentityMs=identityTimer.elapsed();
            }}catch(const std::exception&){check();reusable=false;}
        }
        resultCacheLookupMs=lookupTimer.elapsed();
        if (reusable) {
            auto metadata=savedMetadata;saved.finish();check();
            if(persistentResultTarget) {
                if(resultLeaseReady)resultLeaseReady(savedFile);
                metadata.insert("result_file_internal",savedFile);
                metadata.insert("result_file_copy_ms","0");
            } else {
                QElapsedTimer copyTimer;copyTimer.start();
                QString budgetReason;if(!HistoryCacheCoordinator::diskWriteAllowed(QFileInfo(savedFile).size()+65536,resultFile,&budgetReason))fail(budgetReason);
                if (!QFile::copy(savedFile,resultFile)) fail(QStringLiteral("无法复制已完成的查询结果索引。"));
                const auto manifest=HistoryIndexedResult::manifest(savedFile);
                HistoryCacheCoordinator::registerResult(resultFile,manifest);
                metadata.insert("result_file_copy_ms",QString::number(copyTimer.elapsed()));
                if(resultLeaseReady)resultLeaseReady(resultFile);
                metadata.insert("result_file_internal",resultFile);
            }
            metadata.insert("result_cache_hit",true); metadata.insert("raw_packets_read","0");
            metadata.insert("record_location",locationStats.json());
            metadata.insert("scanned_packets","0");metadata.insert("query_range_packets_read","0");
            metadata.insert("after_range_packets","0");metadata.insert("decode_plan",QJsonObject{});
            metadata.insert("started_at",live.value("started_at"));
            metadata.insert("warmup_packets","0"); metadata.insert("decoded_frames","0");
            metadata.insert("materialized_samples","0"); metadata.insert("elapsed_ms",QString::number(total.elapsed()));
            metadata.insert("decode_work_ms",QJsonObject{});
            metadata.insert("state_restore_work_ms",QJsonObject{});metadata.insert("indexed_phase_ms",QJsonObject{});
            for(const auto& metric:QStringList{"state_projection_samples_written","state_projection_updates_buffered",
                "state_projection_flush_ns","state_projection_buffer_ns","state_projection_runtime_copies",
                "state_projection_sample_insert_statements","state_projection_frame_insert_statements",
                "sample_transaction_commit_count","index_schema_setup_ns","coverage_range_summary_hits",
                "raw_sample_insert_statements","raw_sample_rows_written","raw_sample_partial_bind_values_copied",
                "sample_payload_invalidated_id_minutes","sample_payload_upgrade_checks",
                "decode_plan_build_ns","decode_plan_reuse_hits",
                "coverage_write_statements","coverage_minutes_checked","missing_minute_blocks",
                "missing_id_minute_pairs","query_coverage_check_ns"})metadata.insert(metric,"0");
            metadata.insert("empty_logical_frames_skipped","0");
            metadata.insert("phase_ms",QJsonObject{{"index_build","0"},{"decode_formula","0"},
                {"file_location",QString::number(locateMs)},{"complete_query",QString::number(total.elapsed())}});
            metadata.insert("query_stage_ms",QJsonObject{{"record_location",QString::number(locateMs)},
                {"result_cache_lookup",QString::number(resultCacheLookupMs)},
                {"result_cache_identity_validation",QString::number(resultCacheIdentityMs)},
                {"result_cache_copy",persistentResultTarget?QString("0"):metadata.value("result_file_copy_ms").toString()},
                {"result_organization","0"},{"manifest_save","0"},{"cache_manifest_publish","0"}});
            metadata.insert("query_stage_timing_scope","record_location includes per-record metadata lookup and requested-window packet ranges; result_cache_identity_validation verifies current decoded sample payloads; UI diagnostics add first_page_ms and first_screen_render_ms separately");
            if(imagePlotDataReady&&r.samplesOnly&&!stateProjection&&!rawWindow) {
                QElapsedTimer plotTimer;plotTimer.start();HistoryPlotReadTimings plotRead;
                const auto plotHandle=HistoryPlotDataReader::open(savedFile,{},r.protocolGeneration,true,r.root);
                auto plotData=HistoryPlotDataReader::cachedPlotData(plotHandle,selected,r.protocolGeneration);
                const bool plotDatasetCacheHit=bool(plotData);
                if(!plotData)plotData=HistoryPlotDataReader::readWindow(plotHandle,HistoryPlotWindowRequest{.ids=selected,.fromNs=r.fromNs,.toNs=r.toNs,.pixelWidth=r.plotPixelWidth},cancel,&plotRead);
                qint64 plotSamples=0;for(auto it=plotData->samples.cbegin();it!=plotData->samples.cend();++it)plotSamples+=it->size();
                const bool gapComplete=plotDatasetCacheHit||plotRead.gapEvidenceComplete
                    ||HistoryPlotDataReader::queryWindowGapEvidenceMatches(plotHandle->manifest);
                QJsonObject plotDiagnostics{{"plot_data_ready_ms",QString::number(plotTimer.elapsed())},
                    {"plot_gap_scan_ms",QString::number(plotRead.continuityGapScanMs)},
                    {"plot_gap_window_build_ms",QString::number(plotRead.gapWindowBuildMs)},
                    {"plot_gap_prefix_rows",QString::number(plotRead.gapPrefixRows)},
                    {"plot_gap_window_rows",QString::number(plotRead.gapWindowRows)},
                    {"plot_gap_predecessor_rows",QString::number(plotRead.gapPredecessorRows)},
                    {"plot_gap_successor_rows",QString::number(plotRead.gapSuccessorRows)},
                    {"plot_gap_catalog_hits",QString::number(plotRead.gapCatalogHits)},
                    {"plot_window_gap_cache_hit",plotRead.windowGapCacheHit},
                    {"plot_full_gap_cache_hit",plotRead.fullFileGapCacheHit},
                    {"plot_window_gap_evidence_used",plotDatasetCacheHit||plotRead.queryWindowGapEvidenceUsed},
                    {"plot_window_gap_evidence_complete",gapComplete},
                    {"plot_existing_sample_read_convert_ms",QString::number(plotRead.typedSampleReadAndConversionMs)},
                    {"plot_sample_read_convert_ms",QString::number(plotRead.typedSampleReadAndConversionMs)},
                    {"plot_sample_read_worker_wall_ms",QString::number(plotRead.typedSampleWorkerWallMs)},
                    {"plot_sample_read_dispatch_ms",QString::number(plotRead.typedSampleDispatchMs)},
                    {"plot_sample_read_join_wait_ms",QString::number(plotRead.typedSampleJoinWaitMs)},
                    {"plot_typed_connection_open_ms",QString::number(plotRead.typedConnectionOpenMs)},
                    {"plot_typed_sql_statement_exec_ms",QString::number(plotRead.typedSqlStatementExecMs)},
                    {"plot_typed_sql_row_read_visit_ms",QString::number(plotRead.typedSqlRowReadAndVisitMs)},
                    {"plot_typed_read_sources",QString::number(plotRead.typedReadSources)},
                    {"plot_typed_read_rows",QString::number(plotRead.typedReadRows)},
                    {"plot_sample_order_ms",QString::number(plotRead.sampleOrderingMs)},
                    {"plot_sample_order_worker_wall_ms",QString::number(plotRead.sampleOrderWorkerWallMs)},
                    {"plot_sample_order_dispatch_ms",QString::number(plotRead.sampleOrderDispatchMs)},
                    {"plot_sample_order_join_wait_ms",QString::number(plotRead.sampleOrderJoinWaitMs)},
                    {"plot_sample_counts",QString::number(plotSamples)},
                    {"plot_range_complete",plotSamples>0},
                    {"plot_dataset_memory_cache_hit",plotDatasetCacheHit},
                    {"plot_snapshot_cache_hit",plotRead.plotSnapshotCacheHit},
                    {"plot_snapshot_read_ms",QString::number(plotRead.plotSnapshotReadMs)},
                    {"plot_snapshot_sql_read_ms",QString::number(plotRead.plotSnapshotSqlReadMs)},
                    {"plot_snapshot_decompress_ms",QString::number(plotRead.plotSnapshotDecompressMs)},
                    {"plot_snapshot_field_restore_ms",QString::number(plotRead.plotSnapshotRestoreMs)},
                    {"plot_snapshot_timing_scope",QStringLiteral("SQL read includes result SQLite open/query and BLOB copy; decompress covers qUncompress; field restore covers QDataStream decoding and PlotDataSet samples/gaps assembly")},
                    {"plot_snapshot_compressed_bytes",QString::number(plotRead.plotSnapshotBytes)},
                    {"plot_snapshot_persisted",plotRead.plotSnapshotCacheHit},
                    {"plot_snapshot_write_attempted",false},{"plot_snapshot_persist_ms",QStringLiteral("0")},
                    {"plot_sample_cache_persist_ms",QStringLiteral("0")},
                    {"plot_timing_source",QStringLiteral("current_result_cache_read")},
                    {"plot_source",plotDatasetCacheHit?QStringLiteral("complete_plot_dataset_cache"):
                        plotRead.plotSnapshotCacheHit?QStringLiteral("complete_result_plot_snapshot"):QStringLiteral("complete_result_cache")},
                    {"plot_reader_timing_scope",QStringLiteral("sample read/order and dispatch/join are current caller wall milliseconds; reads and stable ordering run serially on the Query worker; SQL row_read_visit includes TypedSample construction and visitor conversion; SQL statement_exec excludes stepping; Dataset memory cache hit reports zero Reader work")}};
                metadata.insert("image_plot_pipeline",plotDiagnostics);
                if(plotData->windowed&&plotData->owner){auto published=std::static_pointer_cast<HistoryQueryDataHandle>(plotData->owner);published->queryLockHeld=false;published->queryLockRoot.clear();}
                imagePlotDataReady(plotData,plotDiagnostics);
                // The image callback above can paint immediately. Populate a
                // missing reusable snapshot afterwards, still on the Query
                // worker, so neither serialization nor SQLite writes delay it.
                if(plotData&&!plotDatasetCacheHit&&!plotRead.plotSnapshotCacheHit&&!cancel.load()) {
                    qint64 snapshotWriteMs=0,snapshotBytes=0;
                    const bool snapshotPersisted=HistoryPlotDataReader::persistPlotDataSnapshot(
                        plotHandle,*plotData,cancel,&snapshotWriteMs,&snapshotBytes);
                    plotDiagnostics.insert("plot_snapshot_write_attempted",true);
                    plotDiagnostics.insert("plot_snapshot_persisted",snapshotPersisted);
                    plotDiagnostics.insert("plot_snapshot_persist_ms",QString::number(snapshotWriteMs));
                    plotDiagnostics.insert("plot_snapshot_compressed_bytes",QString::number(snapshotBytes));
                    if(snapshotPersisted) {
                        QSqlQuery updateSize(catalog.db);updateSize.prepare("UPDATE query_result SET size=? WHERE request=?");
                        updateSize.addBindValue(QFileInfo(savedFile).size());updateSize.addBindValue(requestKey);exec(updateSize);
                        pruneQueryResults(catalog.db,resultsRoot);
                    }
                    metadata.insert("image_plot_pipeline",plotDiagnostics);
                }
            }
            check(); report("completed");metadata.insert("phase","completed");
            metadata.insert("last_progress_at",live.value("last_progress_at"));metadata.insert("sql_metrics",sqlMetrics.snapshot().toJson());return metadata;
        }
    }
    const QString cacheRoot = QDir(indexRoot).filePath("q"+decoderVersion.section('-',-1)+"-"+fingerprint.left(24)+(r.columnarCache?"-columnar":"-sqlite-reference"));
    if (!QDir().mkpath(cacheRoot)) fail(QStringLiteral("无法创建样本索引目录。"));
    qint64 packets=0, warmup=0, inRangeRead=0, afterRange=0, frames=0, materialized=0;
    qint64 rawBytesRead=0,logicalFramesSeen=0,failedLogicalFrames=0,projectedObservations=0,selectedValid=0,selectedInvalid=0,decodedFields=0;
    qint64 hitFiles=0, indexMs=0, decodeNs=0, cacheNs=0, readNs=0, committedBlocks=0,diagnosticMaterializations=0;
    qint64 routingNs=0,extractionNs=0,traceNs=0,formulaNs=0,formatNs=0,insertNs=0,commitNs=0,checkpointNs=0; qint64 emptyLogicalFrames=0;
    qint64 contextSetupNs=0,checkpointLoadNs=0,checkpointRestoreNs=0,warmupProcessingNs=0,coverageWriteStatements=0;
    qint64 coverageMinutesChecked=0,missingMinuteBlocks=0,missingIdMinutePairs=0,coverageCheckNs=0;
    qint64 stateMaterialized=0,stateBufferedUpdates=0,stateFlushNs=0,rangeSummaryHits=0,indexSchemaNs=0;
    qint64 stateBufferNs=0,stateRuntimeCopies=0,stateInsertStatements=0,stateFrameWrites=0,sampleCommits=0;
    qint64 rawSampleInsertStatements=0,rawSampleRowsWritten=0,rawPartialBindValuesCopied=0;
    QVector<TelemetryPlotSample> deferredImageSamples,deferredImageEdgeSamples;
    auto pendingPlotMemory=std::make_shared<HistoryPlotMemory::Reservation>();
    auto edgePlotMemory=std::make_shared<HistoryPlotMemory::Reservation>();
    std::unique_ptr<HistoryPlotMemory::QueryBatch> pendingPlotWriter,edgePlotWriter;
    if(directImageQuery&&ordinaryQuery){pendingPlotWriter=std::make_unique<HistoryPlotMemory::QueryBatch>(pendingPlotMemory);edgePlotWriter=std::make_unique<HistoryPlotMemory::QueryBatch>(edgePlotMemory);}
    QVector<DeferredImageFile> deferredImageFiles;
    QVector<HistoryPlotGapProof> deferredImageGapProofs;
    qint64 samplePayloadInvalidatedPairs=0,samplePayloadUpgradeChecks=0,imageBufferNs=0,imageDeferredPersistNs=0;
    qint64 runtimeRangesReprepared=0,runtimeIdsReprepared=0,imageGapCatalogMs=0,imageGapWindowBuildNs=0,imageGapCatalogHits=0;
    qint64 imageGapFullCacheHits=0,imageGapWindowCacheHits=0;
    qint64 imageGapPrefixRows=0,imageGapWindowRows=0,imageGapPredecessorRows=0,imageGapSuccessorRows=0;
    QJsonArray imagePlotGaps;bool imagePlotGapEvidenceComplete=directImageQuery;
    HistoryDecodePlan plan;
    HistoryPlotMemory::Reservation queryWorkMemory;queryWorkMemory.add(qint64(all.size())*(sizeof(TelemetryDefinition)+2048));
    bool planReady=false;
    qint64 planBuildNs=0,planReuseHits=0;
    if(reusablePlan&&reusablePlan->plan&&reusablePlan->fingerprint==fingerprint
        &&reusablePlan->protocolGeneration==r.protocolGeneration&&reusablePlan->requestedIds==selected) {
        plan=*reusablePlan->plan;planReady=true;++planReuseHits;
    }
    const qint64 minute=60000000000LL;
    bool coldWindowComplete=bool(imagePlotDataReady)&&r.columnarCache&&r.samplesOnly&&!stateProjection&&!rawWindow&&r.timeBasis=="receive";
    std::map<std::tuple<QString,QString,QString>,std::unique_ptr<HistoryTrendSummary::Accumulator>> coldAccumulators;
    QHash<QString,qint64> coldLastTime;
    QJsonArray coldGaps;qint64 coldAggregateNs=0;
    HistorySampleStore::WriterTimings columnarWriteTimings;
    for (const auto& bound : bounds) {
        check(); QElapsedTimer indexTimer; indexTimer.start();
        const QString cacheFile=QDir(cacheRoot).filePath(bound.session+QString("-s%1.sqlite").arg(bound.recordSchema));
        sourceLeases.append(HistoryCacheCoordinator::acquire({cacheFile}));
        if(!QFileInfo::exists(cacheFile)){QString reason;if(!HistoryCacheCoordinator::diskWriteAllowed(65536,cacheFile,&reason))fail(reason);}
        Connection cache(cacheFile);
        sql(cache.db,"PRAGMA journal_mode=WAL");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT)");
        const QString recordConfiguration=configuration+QString("|record_schema=%1").arg(bound.recordSchema);
        auto config=sql(cache.db,"SELECT value FROM metadata WHERE key='configuration'");
        const bool existed=config.next(); const bool valid=!existed || config.value(0).toString()==recordConfiguration;
        config.finish();if(existed)coldWindowComplete=false; if(!valid) fail(QStringLiteral("样本索引配置不一致；原始记录未修改。"));
        QSqlQuery setConfig(cache.db); setConfig.prepare("INSERT OR IGNORE INTO metadata VALUES('configuration',?)");
        setConfig.addBindValue(recordConfiguration); exec(setConfig);
        sql(cache.db,"CREATE TABLE IF NOT EXISTS frame(seq INTEGER,logical INTEGER,receive_ns INTEGER,source TEXT,channel TEXT,PRIMARY KEY(seq,logical))");
        sql(cache.db,"CREATE INDEX IF NOT EXISTS frame_receive ON frame(receive_ns,seq,logical)");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS sample(seq INTEGER,logical INTEGER,id TEXT,receive_ns INTEGER,raw_value TEXT,engineering_value REAL,raw_hex TEXT,source_hex TEXT,PRIMARY KEY(seq,logical,id))");
        sql(cache.db,"CREATE INDEX IF NOT EXISTS sample_id_receive ON sample(id,receive_ns,seq,logical)");
        QElapsedTimer schemaTimer;schemaTimer.start();
        if(!cache.db.transaction())fail(cache.db.lastError().text());
        sql(cache.db,"CREATE TABLE IF NOT EXISTS frame_stream(source TEXT,channel TEXT,PRIMARY KEY(source,channel))");
        sql(cache.db,"CREATE INDEX IF NOT EXISTS frame_stream_receive ON frame(source,channel,receive_ns,seq,logical)");
        // Populate the small directory once for previously built sidecars.
        sql(cache.db,"INSERT OR IGNORE INTO frame_stream SELECT DISTINCT source,channel FROM frame WHERE NOT EXISTS(SELECT 1 FROM frame_stream)");
        if(!cache.db.commit())fail(cache.db.lastError().text());
        sql(cache.db,"CREATE TABLE IF NOT EXISTS replay_state_sample(seq INTEGER,logical INTEGER,id TEXT,receive_ns INTEGER,raw_value TEXT,engineering_value REAL,raw_hex TEXT,source_hex TEXT,quality INTEGER,enum_text TEXT,bit_width INTEGER,runtime_applicability INTEGER,runtime_raw_bit_width INTEGER,runtime_raw_signed INTEGER,PRIMARY KEY(seq,logical,id))");
        sql(cache.db,"CREATE INDEX IF NOT EXISTS replay_state_id_receive ON replay_state_sample(id,receive_ns,seq,logical)");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS replay_state_coverage(start_ns INTEGER PRIMARY KEY,last_seq INTEGER)");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS replay_state_range(from_ns INTEGER,to_ns INTEGER,upper_seq INTEGER,PRIMARY KEY(from_ns,to_ns,upper_seq))");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS sample_scope_range(from_ns INTEGER,to_ns INTEGER,upper_seq INTEGER,PRIMARY KEY(from_ns,to_ns,upper_seq))");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS raw_window_range(from_ns INTEGER,to_ns INTEGER,upper_seq INTEGER,PRIMARY KEY(from_ns,to_ns,upper_seq))");
        indexSchemaNs+=schemaTimer.nsecsElapsed();
        sql(cache.db,"CREATE TABLE IF NOT EXISTS chunk_coverage(start_ns INTEGER,id TEXT,last_seq INTEGER,PRIMARY KEY(start_ns,id))");
        sql(cache.db,"CREATE TABLE IF NOT EXISTS decoder_checkpoint(seq INTEGER,scope TEXT,receive_ns INTEGER,json TEXT NOT NULL,PRIMARY KEY(seq,scope))");
        // The decoder/storage namespace is new. Experimental payloads are
        // invalidated by identity rather than migrated or guessed at read time.
        QSqlQuery payload(cache.db);payload.prepare("INSERT OR REPLACE INTO metadata VALUES('sample_payload_version',?)");
        payload.addBindValue(samplePayloadVersion);exec(payload);
        if(r.columnarCache) {
            HistorySampleStore::initialize(cache.db,cacheFile,bound.session);
            HistorySampleStore::validate(cache.db,cacheFile);
        }
        HistoryRecordReader reader(bound.file);
        struct Block { qint64 start,end,first,last; QSet<QString> missing; bool committed=false; bool sparse=false; QHash<QString,qint64> known; };
        QMap<qint64,Block> blocks;
        qint64 earliest=std::numeric_limits<qint64>::max(), latest=0;
        const qint64 begin=qMax(r.fromNs,bound.minTime),end=qMin(r.toNs,bound.maxTime);
        const auto minuteStart=[&](qint64 value){return (value/minute-(value<0&&value%minute?1:0))*minute;};
        const qint64 targetMinute=minuteStart(end);
        bool rangeCovered=false,stateRangeCovered=false;
        // New-format observations carry runtime fields at write time. No old
        // cache migration or range backfill is part of this namespace.
        const QSet<QString> runtimeMissing;
        if(!runtimeMissing.isEmpty()){++runtimeRangesReprepared;runtimeIdsReprepared+=runtimeMissing.size();}
        if(r.allTelemetry) {
            QSqlQuery complete(cache.db);
            complete.prepare(QString("SELECT 1 FROM %1 WHERE from_ns<=? AND to_ns>=? AND upper_seq=? LIMIT 1")
                .arg(stateProjection?"replay_state_range":"sample_scope_range"));
            complete.addBindValue(minuteStart(begin));complete.addBindValue(targetMinute+minute-1);complete.addBindValue(bound.upper);
            exec(complete);rangeCovered=complete.next();complete.finish();
            if(rawWindow&&!rangeCovered) {
                complete.prepare("SELECT 1 FROM raw_window_range WHERE from_ns<=? AND to_ns>=? AND upper_seq=? LIMIT 1");
                complete.addBindValue(begin);complete.addBindValue(end);complete.addBindValue(bound.upper);exec(complete);rangeCovered=complete.next();complete.finish();
            }
            if(stateProjection&&rangeCovered) {
                stateRangeCovered=true;
                complete.prepare("SELECT 1 FROM sample_scope_range WHERE from_ns<=? AND to_ns>=? AND upper_seq=? LIMIT 1");
                complete.addBindValue(targetMinute);complete.addBindValue(targetMinute+minute-1);complete.addBindValue(bound.upper);
                exec(complete);rangeCovered=complete.next();complete.finish();
            }
            if(rangeCovered)++rangeSummaryHits;
        }
        if(needsRuntime&&!runtimeMissing.isEmpty()){if(rangeCovered)--rangeSummaryHits;rangeCovered=false;if(stateProjection)stateRangeCovered=false;}
        QElapsedTimer coverageTimer;coverageTimer.start();
        for(qint64 t=minuteStart(begin);!rangeCovered&&t<=end;t+=minute) {
            if(stateRangeCovered&&t<targetMinute)continue;
            ++coverageMinutesChecked;
            const qint64 blockFrom=rawWindow?qMax(t,begin):t,blockTo=rawWindow?qMin(t+minute-1,end):t+minute-1;
            check(); const auto range=reader.packetRange(blockFrom,blockTo,bound.upper);
            Block block{blockFrom,blockTo,range.firstSequence,range.lastSequence,{}};
            block.sparse=stateProjection&&t<targetMinute;
            QSqlQuery coverage(cache.db); coverage.prepare("SELECT id,last_seq FROM chunk_coverage WHERE start_ns=?");
            coverage.addBindValue(t); exec(coverage); QHash<QString,qint64> known;
            while(coverage.next()) known.insert(coverage.value(0).toString(),coverage.value(1).toLongLong());
            coverage.finish();block.known=known;
            bool stateCovered=false;
            const QSet<QString> blockRuntimeMissing;
            if(rawWindow) {
                QSqlQuery windowCoverage(cache.db);windowCoverage.prepare("SELECT 1 FROM raw_window_range WHERE from_ns<=? AND to_ns>=? AND upper_seq=? LIMIT 1");
                windowCoverage.addBindValue(blockFrom);windowCoverage.addBindValue(blockTo);windowCoverage.addBindValue(bound.upper);exec(windowCoverage);stateCovered=windowCoverage.next();
            }
            if(block.sparse) {
                QSqlQuery stateCoverage(cache.db);stateCoverage.prepare("SELECT last_seq FROM replay_state_coverage WHERE start_ns=?");
                stateCoverage.addBindValue(t);exec(stateCoverage);
                // An older frozen upper needs its own minute-final state. A newer
                // sparse tail cannot stand in for samples before that upper.
                stateCovered=stateCoverage.next()&&stateCoverage.value(0).toLongLong()==block.last;
            }
            for(const auto& id:selected) if(blockRuntimeMissing.contains(id)||(!stateCovered&&(!known.contains(id)||known.value(id)<block.last))) {
                ++missingIdMinutePairs;
                block.missing.insert(id);
                if(block.first) {
                    earliest=qMin(earliest,block.sparse||blockRuntimeMissing.contains(id)?block.first:qMax(block.first,known.value(id,0)+1));
                    latest=qMax(latest,block.last);
                }
            }
            if(!block.missing.isEmpty())++missingMinuteBlocks;
            blocks.insert(t,block);
        }
        coverageCheckNs+=coverageTimer.nsecsElapsed();
        report("index_prepare",{{"current_file",bound.file},{"upper_sequence",QString::number(bound.upper)},
            {"coverage_hit",latest==0},{"cache_hit",existed},{"cache_invalidation_reason",existed?QString{}:QString("new fingerprint/schema index")}});
        if(latest==0) ++hitFiles;
        else {
            QSet<QString> needed;
            for(const auto& block:blocks)needed.unite(block.missing);
            bool covered=planReady;
            for(const auto& id:needed)if(!plan.materializeIds.contains(id)){covered=false;break;}
            if(!covered) {
                needed.unite(QSet<QString>(plan.materializeIds.begin(),plan.materializeIds.end()));
                QStringList pending=needed.values();pending.sort();
                check();QElapsedTimer buildTimer;buildTimer.start();
                QString error;
                if(ordinaryQuery){bool hit=false;const auto shared=r.currentProtocol->queryPlan(r.protocolGeneration,pending,&error,&hit);if(!shared)fail(error);plan=*shared;if(hit)++planReuseHits;}
                else if(!plan.build(all,protocolMetadata,pending,&error))fail(error);
                planBuildNs+=buildTimer.nsecsElapsed();
                if(reusablePlan) {
                    reusablePlan->plan=std::make_shared<const HistoryDecodePlan>(plan);
                    reusablePlan->fingerprint=fingerprint;reusablePlan->protocolGeneration=r.protocolGeneration;reusablePlan->requestedIds=selected;
                }
                check();
            }
            planReady=true; report("decode_plan",{{"decode_plan",plan.diagnostics()}});
        }
        qint64 last=latest?earliest-1:0, checkpointSequence=0;
        QStringList scopeIds;
        for(const auto& definition:plan.definitions)scopeIds.append(definition.id);
        const QSet<QString> priorStateIds(plan.warmupIds.begin(),plan.warmupIds.end());
        const QString checkpointScope=QString::fromUtf8(json({{"ids",QJsonArray::fromStringList(scopeIds)}}));
        QJsonObject restored;
        if(latest && plan.requiresPriorState) {
            QElapsedTimer checkpointLoadTimer;checkpointLoadTimer.start();
            last=0;
            QSqlQuery checkpoints(cache.db); checkpoints.prepare("SELECT seq,json FROM decoder_checkpoint WHERE seq<? AND scope=? ORDER BY seq DESC");
            checkpoints.addBindValue(earliest);checkpoints.addBindValue(checkpointScope); exec(checkpoints);
            while(checkpoints.next()) {
                auto value=QJsonDocument::fromJson(checkpoints.value(1).toByteArray()).object();
                QSet<QString> scope;
                for(const auto& id:value.value("scope_ids").toArray())scope.insert(id.toString());
                bool complete=true;
                if(value.value("scope_kind").toString()=="prior_state") {
                    for(const auto& id:plan.warmupIds)if(!scope.contains(id)){complete=false;break;}
                } else for(const auto& definition:plan.definitions) if(!scope.contains(definition.id)) { complete=false;break; }
                if(complete) { last=checkpoints.value(0).toLongLong();restored=value.value("contexts").toObject();break; }
            }
            checkpoints.finish(); checkpointSequence=last;
            checkpointLoadNs+=checkpointLoadTimer.nsecsElapsed();
        }
        const qint64 startSequence=last;
        if(startSequence!=0||begin>bound.minTime||end<bound.maxTime)coldWindowComplete=false;
        std::unique_ptr<HistoryPlotGapAccumulator> coldGapAccumulator;
        if(coldWindowComplete)coldGapAccumulator=std::make_unique<HistoryPlotGapAccumulator>(bound.session);
        qint64 requestedFirstSequence=std::numeric_limits<qint64>::max(),requestedLastSequence=0;
        for(auto it=blocks.cbegin();it!=blocks.cend();++it)if(it->first>0) {
            requestedFirstSequence=qMin(requestedFirstSequence,it->first);
            requestedLastSequence=qMax(requestedLastSequence,it->last);
        }
        const bool fullImageGapScan=directImageQuery&&startSequence==0&&latest>=bound.upper;
        std::unique_ptr<HistoryPlotGapAccumulator> imageGapAccumulator;
        if(fullImageGapScan)imageGapAccumulator=std::make_unique<HistoryPlotGapAccumulator>(bound.session);
        QVector<HistoryPlotGapObservation> imageGapObservations;
        if(directImageQuery&&!fullImageGapScan&&latest>startSequence)
            imageGapObservations.reserve(qMin<qint64>(latest-startSequence,1000000));
        std::map<QString,std::unique_ptr<Decoder>> contexts;
        quint32 nextContextOrdinal=0;
        if(!cache.db.transaction()) fail(cache.db.lastError().text());
        QSqlQuery sampleInsert(cache.db),partialSampleInsert(cache.db),stateInsert(cache.db),partialStateInsert(cache.db),streamInsert(cache.db);
        const auto sampleInsertSql=[](const QString& table,int rows) {
            QStringList placeholders;placeholders.reserve(rows);
            const bool state=table=="replay_state_sample";
            for(int i=0;i<rows;++i)placeholders.append(state?"(?,?,?,?,?,?,?,?,?,?,?,?,?,?)":"(?,?,?,?,?,?,?,?)");
            return "INSERT OR REPLACE INTO "+table+"(seq,logical,id,receive_ns,raw_value,engineering_value,raw_hex,source_hex"
                +(state?",quality,enum_text,bit_width,runtime_applicability,runtime_raw_bit_width,runtime_raw_signed) VALUES ":") VALUES ")+placeholders.join(',');
        };
        constexpr int stateBatchSize=128;
        stateInsert.prepare(sampleInsertSql("replay_state_sample",stateBatchSize));int partialStateCount=0;
        sampleInsert.prepare(sampleInsertSql("sample",stateBatchSize));int rawPendingCount=0,rawPartialCount=0;
        streamInsert.prepare("INSERT OR IGNORE INTO frame_stream VALUES(?,?)");
        struct Observation {
            qint64 sequence=0,time=0;int logical=0,index=0;
            QString domain,source,channel;
            TelemetryRuntimeValue value;
        };
        struct FinalObservations { Observation latest;std::optional<Observation> priorValid;bool hasLatest=false; };
        QMap<qint64,QHash<quint64,FinalObservations>> stateBuffer;
        const auto newerIdentity=[](qint64 time,qint64 sequence,int logical,const Observation& b) {
            return time>b.time || (time==b.time&&(sequence>b.sequence || (sequence==b.sequence&&logical>b.logical)));
        };
        QSet<QString> writtenStreams;
        struct PendingFrame { qint64 sequence=0,time=0;int logical=0;QString domain,source,channel; };
        QVector<PendingFrame> pendingFrames;pendingFrames.reserve(stateBatchSize);
        const auto flushFrames=[&] {
            if(pendingFrames.isEmpty())return;
            QElapsedTimer timer;timer.start();
            QStringList placeholders;placeholders.reserve(pendingFrames.size());
            for(qsizetype i=0;i<pendingFrames.size();++i)placeholders.append("(?,?,?,?,?)");
            QSqlQuery batch(cache.db);
            batch.prepare("INSERT OR IGNORE INTO frame VALUES "+placeholders.join(','));
            int column=0;
            for(const PendingFrame& frame:pendingFrames) {
                batch.bindValue(column++,frame.sequence);batch.bindValue(column++,frame.logical);
                batch.bindValue(column++,frame.time);
                batch.bindValue(column++,frame.source);batch.bindValue(column++,frame.channel);
            }
            exec(batch);insertNs+=timer.nsecsElapsed();pendingFrames.clear();
        };
        const auto writeFrame=[&](const Observation& observation) {
            if(!writtenStreams.contains(observation.domain)) {
                streamInsert.bindValue(0,observation.source);streamInsert.bindValue(1,observation.channel);exec(streamInsert);
                writtenStreams.insert(observation.domain);
            }
            pendingFrames.append({observation.sequence,observation.time,observation.logical,observation.domain,observation.source,observation.channel});
            if(pendingFrames.size()>=stateBatchSize)flushFrames();
        };
        const auto bindSample=[&](QSqlQuery& destination,int offset,const Observation& observation,const TelemetryDefinition& d,const TelemetryRuntimeValue& v,bool state=false) {
            QElapsedTimer formatTimer;formatTimer.start();const auto encoded=encodeObservation(d,v);
            destination.bindValue(offset+0,observation.sequence);destination.bindValue(offset+1,observation.logical);destination.bindValue(offset+2,d.id);
            destination.bindValue(offset+3,observation.time);
            destination.bindValue(offset+4,encoded.raw);
            destination.bindValue(offset+5,(d.elementCount<=1&&!encoded.engineering.isEmpty())?QVariant(v.engineeringValue):QVariant(encoded.engineering));
            destination.bindValue(offset+6,encoded.logicalRawHex);
            destination.bindValue(offset+7,QString::fromLatin1(v.sourceRawBytes.toHex().toUpper()));
            if(state){destination.bindValue(offset+8,int(v.quality));destination.bindValue(offset+9,encoded.enumText);
                destination.bindValue(offset+10,encoded.bitWidth);destination.bindValue(offset+11,int(v.applicability));
                destination.bindValue(offset+12,v.logicalRawBitWidth);destination.bindValue(offset+13,v.logicalRawSigned);}
            formatNs+=formatTimer.nsecsElapsed();
        };
        qint64 writeAllowance=0;
        qint64 reservedForQuery=0;
        HistoryCacheCoordinator::DiskLease diskLease;
        const auto requireWriteBudget=[&](qint64 bytes) {
            if(bytes<=writeAllowance){writeAllowance-=bytes;return;}
            // Reserve disk in coarse chunks so the ledger scan runs once per chunk,
            // not once per 8MB flush batch. Each reserve/resize still re-validates
            // the global budget, so the safety guarantee is unchanged.
            constexpr qint64 batchBudget=256*1024*1024;
            const qint64 request=qMax(bytes,batchBudget);
            QString reason;
            if(!diskLease) diskLease=HistoryCacheCoordinator::reserveDisk(request,cacheFile,&reason);
            else if(!HistoryCacheCoordinator::resizeDiskReservation(diskLease,reservedForQuery+request,&reason))fail(reason);
            reservedForQuery+=request;
            writeAllowance=request-bytes;
        };
        const auto flushRawSamples=[&] {
            if(rawPendingCount==0)return;
            requireWriteBudget(rawPendingCount*2048+65536);
            check();QElapsedTimer insertTimer;insertTimer.start();
            if(rawPendingCount==stateBatchSize)exec(sampleInsert);
            else {
                if(rawPartialCount!=rawPendingCount){partialSampleInsert.prepare(sampleInsertSql("sample",rawPendingCount));rawPartialCount=rawPendingCount;}
                const auto values=sampleInsert.boundValues();
                for(int i=0;i<rawPendingCount*8;++i)partialSampleInsert.bindValue(i,values[i]);
                rawPartialBindValuesCopied+=rawPendingCount*8;exec(partialSampleInsert);
            }
            insertNs+=insertTimer.nsecsElapsed();rawSampleRowsWritten+=rawPendingCount;++rawSampleInsertStatements;rawPendingCount=0;
        };
        const QString plotTimeSegment=bound.session+QStringLiteral(":0");
        qint64 plotFrameSequence=-1;int plotFrameLogical=-1;QString plotFrameKey;
        // Columnar sidecar: decoded samples are also appended to a per-telemetry
        // series so the write path can be compared against the SQLite sample
        // table (and later replace it). Keyed by id; empty unless r.columnarCache.
        std::unique_ptr<HistorySampleStore::Writer> columnarWriter;
        if(r.columnarCache)columnarWriter=std::make_unique<HistorySampleStore::Writer>(cache.db,cacheFile,bound.session,&columnarWriteTimings);
        const auto writeSample=[&](const Observation& observation,const TelemetryDefinition& d,const TelemetryRuntimeValue& v) {
            if(v.quality==DataQuality::Valid)++selectedValid;else ++selectedInvalid;
            if(directImageQuery) {
                QElapsedTimer formatTimer;formatTimer.start();
                if(plotFrameSequence!=observation.sequence||plotFrameLogical!=observation.logical){
                    plotFrameSequence=observation.sequence;plotFrameLogical=observation.logical;
                    plotFrameKey=bound.session+QLatin1Char(':')+QString::number(plotFrameSequence)+QLatin1Char(':')+QString::number(plotFrameLogical);
                }
                auto sample=plotObservation(d,v,bound.file,bound.session,observation.sequence,observation.logical,
                    observation.time,observation.domain,observation.source,observation.channel,plotFrameKey,plotTimeSegment);
                formatNs+=formatTimer.nsecsElapsed();
                sample.cacheWritePending=true;
                if(observation.time<r.fromNs||observation.time>r.toNs) {
                    if(edgePlotWriter)edgePlotWriter->sample(sample);else edgePlotMemory->sample(sample);
                    deferredImageEdgeSamples.append(std::move(sample));
                } else {
                    if(pendingPlotWriter)pendingPlotWriter->sample(sample);else pendingPlotMemory->sample(sample);
                    deferredImageSamples.append(std::move(sample));
                }
                ++materialized;
                return;
            }
            if(r.columnarCache) {
                QElapsedTimer formatTimer;formatTimer.start();const auto encoded=encodeObservation(d,v);
                formatNs+=formatTimer.nsecsElapsed();
                HistoryIndexedResult::TypedSample sample;
                sample.telemetryId=d.id;sample.session=bound.session;sample.recordFile=bound.file;
                sample.sequence=observation.sequence;sample.logicalFrame=observation.logical;
                sample.timeNs=sample.receiveNs=observation.time;sample.clockDomain=observation.domain;
                sample.source=observation.source;sample.channel=observation.channel;
                sample.engineeringValue=v.engineeringValue;
                sample.numericValid=d.elementCount<=1&&v.quality==DataQuality::Valid
                    &&!encoded.engineering.isEmpty()&&std::isfinite(v.engineeringValue);
                sample.quality=v.quality;sample.engineeringText=encoded.engineering;
                sample.rawValue=encoded.raw;sample.rawHex=encoded.logicalRawHex;
                sample.enumText=encoded.enumText;sample.bitWidth=encoded.bitWidth;
                sample.runtimeApplicability=int(v.applicability);
                sample.runtimeRawBitWidth=v.logicalRawBitWidth;sample.runtimeRawSigned=v.logicalRawSigned;
                sample.sourceBytes=v.sourceRawBytes;
                if(coldWindowComplete&&sample.timeNs>=r.fromNs&&sample.timeNs<=r.toNs) {
                    QElapsedTimer aggregateTimer;aggregateTimer.start();
                    const auto key=std::make_tuple(d.id,bound.session,observation.domain);
                    auto& accumulator=coldAccumulators[key];
                    if(!accumulator)accumulator=std::make_unique<HistoryTrendSummary::Accumulator>(r.fromNs,r.toNs,r.plotPixelWidth,"decoded",true,
                        !d.enumMapping.isEmpty()||d.dataType==TelemetryDataType::Boolean);
                    accumulator->append(sample);coldAggregateNs+=aggregateTimer.nsecsElapsed();
                }
                columnarWriter->append(std::move(sample));++materialized;
            } else {
                // Bind the real observation once. Full batches execute without a
                // second runtime copy or re-format; only the final partial batch
                // copies already-bound scalar values to its smaller SQL statement.
                bindSample(sampleInsert,rawPendingCount*8,observation,d,v);++rawPendingCount;++materialized;
                if(rawPendingCount==stateBatchSize)flushRawSamples();
            }
        };
        const auto flushState=[&](const Block& block) {
            requireWriteBudget(1024*1024);
            QElapsedTimer timer;timer.start();
            // Retain tails from other frozen uppers. They are real observations,
            // and the reader's sequence bound excludes newer ones. Deleting them
            // would invalidate a still-open earlier replay session.
            auto pending=stateBuffer.take(block.start);
            struct StateRow { const Observation* observation;const TelemetryDefinition* definition; };
            QVector<StateRow> rows;rows.reserve(pending.size()*2);
            QSet<QPair<qint64,int>> writtenFrames;
            for(auto it=pending.cbegin();it!=pending.cend();++it) {
                const auto& final=it.value();
                const auto context=contexts.find(final.latest.domain);
                if(context==contexts.end())fail(QStringLiteral("Missing replay state decoder context"));
                const auto& definition=context->second->store.definition(final.latest.index);
                rows.append({&final.latest,&definition});
                if(final.priorValid)rows.append({&*final.priorValid,&definition});
            }
            for(int begin=0;begin<rows.size();begin+=stateBatchSize) {
                check();const int count=qMin(stateBatchSize,int(rows.size())-begin);
                QSqlQuery& destination=count==stateBatchSize?stateInsert:partialStateInsert;
                if(count!=stateBatchSize&&partialStateCount!=count) {
                    destination.prepare(sampleInsertSql("replay_state_sample",count));partialStateCount=count;
                }
                for(int i=0;i<count;++i) {
                    const auto& row=rows[begin+i];const auto& observation=*row.observation;
                    const QPair<qint64,int> frameKey{observation.sequence,observation.logical};
                    if(!writtenFrames.contains(frameKey)) {
                        writeFrame(observation);writtenFrames.insert(frameKey);++stateFrameWrites;
                    }
                    bindSample(destination,i*14,observation,*row.definition,observation.value,true);
                }
                QElapsedTimer insertTimer;insertTimer.start();exec(destination);insertNs+=insertTimer.nsecsElapsed();
                materialized+=count;stateMaterialized+=count;++stateInsertStatements;
            }
            QSqlQuery save(cache.db);save.prepare("INSERT OR REPLACE INTO replay_state_coverage VALUES(?,?)");
            save.addBindValue(block.start);save.addBindValue(block.last);exec(save);++coverageWriteStatements;
            rows.clear();pending.clear();writtenFrames.clear();
            stateFlushNs+=timer.nsecsElapsed();
        };
        const auto commit = [&](qint64 timestamp,bool reopen) {
            QElapsedTimer timer; timer.start();
            flushRawSamples();
            if(columnarWriter)columnarWriter->flush(); // Files first, then block manifest and scan coverage commit together.
            if(latest && plan.requiresPriorState && !contexts.empty()) {
                QElapsedTimer checkpointTimer;checkpointTimer.start();
                QJsonObject states=restored;
                for(const auto& item:contexts) states.insert(item.first,item.second->checkpoint(priorStateIds));
                QSqlQuery save(cache.db);save.prepare("INSERT OR REPLACE INTO decoder_checkpoint VALUES(?,?,?,?)");
                save.addBindValue(last);save.addBindValue(checkpointScope);save.addBindValue(timestamp);
                save.addBindValue(QString::fromUtf8(json({{"scope_kind","prior_state"},
                    {"scope_ids",QJsonArray::fromStringList(plan.warmupIds)},{"contexts",states}})));exec(save);checkpointNs+=checkpointTimer.nsecsElapsed();
            }
            if(!directImageQuery)for(auto it=blocks.begin();it!=blocks.end();++it) {
                if(it->committed || (it->first && last<it->first)) continue;
                if(it->sparse) {
                    // Partial sparse minutes cannot claim raw or state coverage.
                    if(last<it->last)continue;
                    if(!it->missing.isEmpty())flushState(*it);
                    if(!it->missing.isEmpty())++committedBlocks;
                    it->committed=true;
                    continue;
                }
                if(rawWindow) {
                    if(last>=it->last){it->committed=true;if(!it->missing.isEmpty())++committedBlocks;}
                    continue; // A short window never writes ordinary minute/ID coverage.
                }
                const auto missing=it->missing.values();
                for(int begin=0;begin<missing.size();begin+=256) {
                    const int count=qMin(256,int(missing.size())-begin);
                    QStringList rows;for(int i=0;i<count;++i)rows.append("(?,?,?)");
                    QSqlQuery save(cache.db);save.prepare("INSERT OR REPLACE INTO chunk_coverage VALUES "+rows.join(','));
                    for(int i=0;i<count;++i){save.addBindValue(it->start);save.addBindValue(missing[begin+i]);save.addBindValue(qMin(last,it->last));}
                    exec(save);++coverageWriteStatements;
                }
                if(last>=it->last) {
                    if(!it->missing.isEmpty()) ++committedBlocks;
                    it->committed=true;
                }
            }
            if(!reopen&&r.allTelemetry&&!directImageQuery) {
                // A summary is a completion fact, committed atomically with
                // its samples, coverage and decoder dependency checkpoint.
                QSqlQuery save(cache.db);
                save.prepare(QString("INSERT OR IGNORE INTO %1 VALUES(?,?,?)")
                    .arg(rawWindow?"raw_window_range":stateProjection?"replay_state_range":"sample_scope_range"));
                save.addBindValue(rawWindow?begin:minuteStart(begin));save.addBindValue(rawWindow?end:targetMinute+minute-1);save.addBindValue(bound.upper);exec(save);
                if(stateProjection) {
                    save.prepare("INSERT OR IGNORE INTO sample_scope_range VALUES(?,?,?)");
                    save.addBindValue(targetMinute);save.addBindValue(targetMinute+minute-1);save.addBindValue(bound.upper);exec(save);
                }
            }
            QElapsedTimer commitTimer;commitTimer.start();flushFrames();if(!cache.db.commit()) fail(cache.db.lastError().text());commitNs+=commitTimer.nsecsElapsed();++sampleCommits;
            cacheNs+=timer.nsecsElapsed();
            report("index_commit",{{"committed_chunks",QString::number(committedBlocks)},
                {"last_sequence",QString::number(last)}});
            if(reopen && !cache.db.transaction()) fail(cache.db.lastError().text());
        };
        try {
            qint64 sinceCommit=0,lastTime=begin;bool rawMaterializedSinceCommit=false;int completedSparseSinceCommit=0;
            const auto publishDecodeProgress=[&] {
                report("decode",{{"scanned_packets",QString::number(packets)},{"warmup_packets",QString::number(warmup)},
                    {"query_range_packets_read",QString::number(inRangeRead)},{"last_sequence",QString::number(last)},
                    {"decoded_frames",QString::number(frames)},{"materialized_samples",QString::number(materialized)}});
                if(progress)progress(packets);
                bool commitReady=false; // ordinary path: one transaction, commit once at loop end
                if(stateProjection) {
                    int completedSparseMinutes=0;
                    for(const auto& candidate:blocks)
                        if(candidate.sparse&&!candidate.committed&&!candidate.missing.isEmpty()&&last>=candidate.last)
                            ++completedSparseMinutes;
                    commitReady=(rawMaterializedSinceCommit&&sinceCommit>=2048)
                        ||completedSparseMinutes>=8||(sinceCommit>=8192&&completedSparseMinutes>0);
                }
                if(commitReady) {check();commit(lastTime,true);sinceCommit=0;rawMaterializedSinceCommit=false;completedSparseSinceCommit=0;}
            };
            while(latest && last<latest) {
                check();QElapsedTimer readTimer;readTimer.start();HistoryPlotMemory::Reservation batchMemory;batchMemory.add(16*1024*1024);const auto batch=ordinaryQuery?reader.readQueryBatch(last,latest):reader.readBatch(last,latest);
                readNs+=readTimer.nsecsElapsed();
                if(batch.isEmpty()) fail(QStringLiteral("History query cursor did not advance"));
                const qint64 previous=last;
                qint64 publishedSequence=previous;int processedInBatch=0;
                for(const auto& packet:batch) {
                    QElapsedTimer packetTimer;packetTimer.start();
                    check();last=packet.sequence;++packets;++sinceCommit;rawBytesRead+=packet.raw.size();lastTime=packet.receiveNs;
                    if(coldWindowComplete) {
                        const QString key=packet.source+'|'+packet.channel;
                        if(coldLastTime.contains(key)&&packet.receiveNs<coldLastTime.value(key)){coldWindowComplete=false;coldAccumulators.clear();}
                        coldLastTime.insert(key,packet.receiveNs);
                        if(coldGapAccumulator)coldGapAccumulator->observe(packet.receiveNs,packet.source,packet.channel);
                    }
                    if(imageGapAccumulator)imageGapAccumulator->observe(packet.receiveNs,packet.source,packet.channel);
                    else if(directImageQuery)imageGapObservations.append({packet.sequence,packet.receiveNs,packet.source,packet.channel});
                    if(packet.receiveNs<r.fromNs)++warmup;else if(packet.receiveNs>r.toNs)++afterRange;else ++inRangeRead;
                    const qint64 blockKey=(packet.receiveNs/minute-(packet.receiveNs<0&&packet.receiveNs%minute?1:0))*minute;
                    const auto block=blocks.constFind(blockKey);
                    const bool materialize=block!=blocks.cend()&&!block->missing.isEmpty()&&!block->committed
                        &&(!rawWindow||(packet.receiveNs>=block->start&&packet.receiveNs<=block->end));
                    const QString key=packet.source+'|'+packet.channel;
                    int logical=0;
                    auto context=contexts.find(key);
                    if(context==contexts.end()) {
                        QElapsedTimer setupTimer;setupTimer.start();
                        queryWorkMemory.add(qint64(plan.definitions.size())*(sizeof(TelemetryRuntimeValue)+1024)*2);
                        context=contexts.emplace(key,std::make_unique<Decoder>(plan,packet.channel,last<earliest,ordinaryQuery)).first;
                        context->second->ordinal=++nextContextOrdinal;
                        contextSetupNs+=setupTimer.nsecsElapsed();
                        if(restored.contains(key)){QElapsedTimer restoreTimer;restoreTimer.start();context->second->restore(restored.value(key).toObject());checkpointRestoreNs+=restoreTimer.nsecsElapsed();}
                    }
                    // Cache coverage is a whole chunk: restore full outputs at
                    // its first missing sequence, before any samples are written.
                    if(last>=earliest)context->second->finishWarmup(plan);
                    routeTelemetryDatagram(packet.raw,HistoryChannelIdentity::isDynamics(packet.channel),context->second->decoder.datagramFraming(),[&](const QByteArray& bytes,bool,bool canonical,bool) {
                        check();++logical;++logicalFramesSeen;QElapsedTimer decodeTimer;decodeTimer.start();TelemetryBatch decoded;QString error;
                        if(!context->second->decoder.decodePacket(bytes,packet.receiveNs,&decoded,&error,canonical)) {++failedLogicalFrames;decodeNs+=decodeTimer.nsecsElapsed();return false;}
                        decoded.batchSequence=packet.sequence;context->second->effective={};++frames;
                        if(decoded.updates.isEmpty()){++emptyLogicalFrames;decodeNs+=decodeTimer.nsecsElapsed();return true;}
                        QElapsedTimer formulaTimer;formulaTimer.start();context->second->applyRecorded(decoded,packet.receiveNs);formulaNs+=formulaTimer.nsecsElapsed();decodeNs+=decodeTimer.nsecsElapsed();
                        projectedObservations+=context->second->effective.updates.size();
                        if(!materialize)return true;
                        QSet<int> updated;
                        for(const auto& update:context->second->effective.updates) {
                            const auto& id=context->second->store.definition(update.telemetryIndex).id;
                            if(block->missing.contains(id)&&(block->sparse||rawWindow||packet.sequence>block->known.value(id,0)))updated.insert(update.telemetryIndex);
                        }
                        if(updated.isEmpty())return true;
                        QElapsedTimer writeTimer;writeTimer.start();
                        Observation observation;
                        observation.sequence=packet.sequence;observation.logical=logical;observation.time=packet.receiveNs;
                        observation.domain=key;observation.source=packet.source;observation.channel=packet.channel;
                        if(!block->sparse){if(!directImageQuery)writeFrame(observation);rawMaterializedSinceCommit=true;}
                        auto* minuteBuffer=block->sparse?&stateBuffer[blockKey]:nullptr;
                        const quint64 contextKey=quint64(context->second->ordinal)<<32;
                        for(int index:updated) {
                            observation.index=index;
                            const auto& value=context->second->store.runtimeValue(index);
                            if(block->sparse) {
                                auto& final=(*minuteBuffer)[contextKey|quint32(index)];
                                const auto retain=[&] {
                                    Observation retained=observation;retained.value=value;++stateRuntimeCopies;return retained;
                                };
                                if(!final.hasLatest||newerIdentity(packet.receiveNs,packet.sequence,logical,final.latest)) {
                                    if(value.quality==DataQuality::Valid)final.priorValid.reset();
                                    else if(final.hasLatest&&final.latest.value.quality==DataQuality::Valid)
                                        final.priorValid=std::move(final.latest);
                                    final.latest=retain();final.hasLatest=true;
                                } else if(value.quality==DataQuality::Valid&&final.latest.value.quality!=DataQuality::Valid
                                    &&(!final.priorValid||newerIdentity(packet.receiveNs,packet.sequence,logical,*final.priorValid))) {
                                    // A late valid observation can improve last-valid
                                    // state without replacing a newer invalid one.
                                    final.priorValid=retain();
                                }
                                ++stateBufferedUpdates;
                            } else writeSample(observation,context->second->store.definition(index),value);
                        }
                        const auto writeElapsed=writeTimer.nsecsElapsed();
                        if(directImageQuery)imageBufferNs+=writeElapsed;else cacheNs+=writeElapsed;
                        if(block->sparse)stateBufferNs+=writeElapsed;
                        return true;
                    });
                    if(packet.receiveNs<r.fromNs)warmupProcessingNs+=packetTimer.nsecsElapsed();
                    // Table preparation keeps a durable cancellation prefix.
                    // Image requests publish the complete plot only after their
                    // bounded column blocks and full requested coverage commit.
                    if(!r.samplesOnly&&!stateProjection&&sinceCommit>=2048) {
                        check();commit(lastTime,true);sinceCommit=0;rawMaterializedSinceCommit=false;
                    }
                    if(stateProjection&&block!=blocks.cend()&&block->sparse&&!block->committed&&!block->missing.isEmpty()&&last==block->last) {
                        ++completedSparseSinceCommit;
                        if(completedSparseSinceCommit>=8||sinceCommit>=8192) {
                            check();commit(lastTime,true);sinceCommit=0;rawMaterializedSinceCommit=false;completedSparseSinceCommit=0;
                        }
                    }
                    // I/O batching must not delay cancellation/progress or move
                    // the established 2048-packet durable prefix boundary.
                    if(ordinaryQuery&&++processedInBatch%256==0) {
                        publishDecodeProgress();publishedSequence=last;
                    }
                }
                if(last<=previous)fail(QStringLiteral("History query cursor did not advance"));
                if(publishedSequence!=last)publishDecodeProgress();
            }
            check();commit(lastTime,false);
            if(directImageQuery) {
                bool gapComplete=false;QJsonArray windowGaps,fullFileGaps;HistoryPlotGapTimings gapTimings;
                if(imageGapAccumulator&&startSequence==0&&last>=bound.upper) {
                    fullFileGaps=imageGapAccumulator->finish();
                    for(const auto& value:fullFileGaps) {
                        const auto gap=value.toObject();const qint64 gapFrom=gap.value("from_ns").toString().toLongLong();
                        const qint64 gapTo=gap.value("to_ns").toString().toLongLong();
                        if(gapFrom<r.toNs&&gapTo>r.fromNs)windowGaps.append(gap);
                    }
                    gapComplete=true;
                    if(HistoryCacheCoordinator::canonicalFile(QFileInfo(bound.file).absolutePath())
                        ==HistoryCacheCoordinator::canonicalFile(r.root)) {
                        QElapsedTimer gapPublishTimer;gapPublishTimer.start();
                        if(ordinaryQuery){const QFileInfo info(bound.file);deferredImageGapProofs.append({bound.file,bound.session,bound.upper,r.fromNs,r.toNs,info.size(),info.lastModified().toMSecsSinceEpoch(),fullFileGaps,true});}
                        else HistoryPlotDataReader::publishContinuityGaps(catalog.db,bound.file,bound.session,bound.upper,fullFileGaps);
                        imageGapCatalogMs+=gapPublishTimer.nsecsElapsed();
                    }
                } else {
                    const bool coversWindow=!imageGapObservations.isEmpty()
                        &&requestedFirstSequence<=requestedLastSequence
                        &&startSequence<requestedFirstSequence&&last>=requestedLastSequence;
                    bool helperComplete=false;
                    const bool gapCacheLockHeld=HistoryCacheCoordinator::canonicalFile(QFileInfo(bound.file).absolutePath())
                        ==HistoryCacheCoordinator::canonicalFile(r.root);
                    const QVector<HistoryPlotGapObservation> noWindowObservations;
                    const auto& gapObservations=coversWindow?imageGapObservations:noWindowObservations;
                    windowGaps=HistoryPlotDataReader::gapsForWindow(bound.file,bound.session,bound.upper,
                        gapObservations,r.fromNs,r.toNs,cancel,&helperComplete,&gapTimings,&fullFileGaps,
                        gapCacheLockHeld,coversWindow,ordinaryQuery?&deferredImageGapProofs:nullptr);
                    gapComplete=helperComplete;
                    imageGapWindowBuildNs+=gapTimings.windowProcessMs*1000000LL;
                    if(gapTimings.fullFileCacheHit||gapTimings.windowCacheHit)++imageGapCatalogHits;
                    if(gapTimings.fullFileCacheHit)++imageGapFullCacheHits;
                    if(gapTimings.windowCacheHit)++imageGapWindowCacheHits;
                    imageGapPrefixRows+=gapTimings.prefixRows;imageGapWindowRows+=gapTimings.windowRows;
                    imageGapPredecessorRows+=gapTimings.predecessorRows;imageGapSuccessorRows+=gapTimings.successorRows;
                }
                if(gapComplete) {
                    for(const auto& value:windowGaps)imagePlotGaps.append(value);
                } else imagePlotGapEvidenceComplete=false;
                DeferredImageFile deferred;deferred.cacheFile=cacheFile;deferred.upper=bound.upper;
                deferred.hasRangeSummary=r.allTelemetry;
                deferred.summaryFrom=minuteStart(begin);deferred.summaryTo=targetMinute+minute-1;
                for(auto it=blocks.cbegin();it!=blocks.cend();++it)if(!it->sparse&&!it->missing.isEmpty())
                    deferred.blocks.append({cacheFile,it->start,qMin(last,it->last),bound.upper,it->missing.values()});
                deferredImageFiles.append(std::move(deferred));
            }
        } catch(...) {cache.db.rollback();throw;}
        for(const auto& context:contexts){const auto profile=context.second->workProfile();routingNs+=profile.routingNs;extractionNs+=profile.extractionNs;traceNs+=profile.diagnosticObjectsNs;diagnosticMaterializations+=profile.diagnosticMaterializations;decodedFields+=profile.fieldExtractions;}
        if(coldGapAccumulator&&coldWindowComplete) {
            const auto detected=coldGapAccumulator->finish();
            for(const auto& gap:detected)coldGaps.append(gap);
            // Gap-edge representatives require the ordered window reader's
            // predecessor/successor proof; never merge a run across that gap.
            if(!detected.isEmpty())coldWindowComplete=false;
        }
        coldLastTime.clear();
        indexMs+=indexTimer.elapsed();
        fileDiagnostics.append(QJsonObject{{"file",bound.file},{"cache_file",cacheFile},
            {"first_read_after_sequence",QString::number(startSequence)},{"last_sequence",QString::number(last)},
            {"checkpoint_sequence",QString::number(checkpointSequence)},{"coverage_hit",latest==0},
            {"state_projection",stateProjection}});
        sources.append(QJsonObject{{"file",cacheFile},{"record_file",bound.file},{"session",bound.session},
            {"upper_sequence",QString::number(bound.upper)},{"min_receive_ns",QString::number(bound.minTime)},
            {"max_receive_ns",QString::number(bound.maxTime)},
            {"source_size",QString::number(QFileInfo(bound.file).size())},
            {"source_modified",QString::number(QFileInfo(bound.file).lastModified().toMSecsSinceEpoch())},
            {"state_projection",stateProjection}});
    }
    check();report("indexed_query");
    QVector<QPair<qint64,qint64>> recordRanges;
    for(const auto& bound:bounds)recordRanges.append({bound.minTime,bound.maxTime});
    gaps=recordCoverageGaps(recordRanges);
    QJsonObject requestedDefinitions;if(!rawWindow)for(const auto& id:selected)requestedDefinitions.insert(id,definitions.value(id));
    QJsonObject manifest{{"sources",sources},{"ids",QJsonArray::fromStringList(selected)},
        {"protocol_generation",QString::number(r.protocolGeneration)},
        {"decoder_fingerprint",fingerprint},
        {"from_ns",QString::number(r.fromNs)},{"to_ns",QString::number(r.toNs)},
        {"sample_store",r.columnarCache?QString("columnar-v3"):QString("sqlite-reference")},
        {"time_basis",r.timeBasis},{"column_definitions",stateProjection?QJsonObject{}:requestedDefinitions},{"decoder_version",decoderVersion},
        {"max_samples",QString::number(r.maxSamples)},{"result_view",r.samplesOnly?QString("samples"):QString("frames")},{"gaps",gaps}};
    if(directImageQuery&&imagePlotGapEvidenceComplete&&!sources.isEmpty()
        &&bounds.size()==sources.size()) {
        QJsonArray gapProofSources;
        for(const auto& value:sources) {
            const auto source=value.toObject();
            gapProofSources.append(QJsonObject{{"record_file",HistoryCacheCoordinator::canonicalFile(source.value("record_file").toString())},
                {"session",source.value("session")},{"upper_sequence",source.value("upper_sequence")},
                {"source_size",source.value("source_size")},{"source_modified",source.value("source_modified")}});
        }
        manifest.insert("plot_gaps",imagePlotGaps);
        manifest.insert("plot_gap_evidence",QJsonObject{{"complete",true},{"policy",1},
            {"time_basis",QStringLiteral("receive")},{"from_ns",QString::number(r.fromNs)},
            {"to_ns",QString::number(r.toNs)},{"sources",gapProofSources}});
    }
    if(stateProjection) {
        manifest.insert("index_projection","replay_state");
        manifest.insert("raw_samples_complete",false);
        manifest.insert("decoder_fingerprint",fingerprint);
    }
    if(rawWindow){manifest.insert("index_projection","replay_raw_window");manifest.insert("window_raw_samples_complete",true);}
    if(needsRuntime) {
        if(!HistoryIndexedResult::replayRuntimeCovered(manifest,r.fromNs,r.toNs,cancel,stateProjection))
            fail(QStringLiteral("回放运行态字段尚未完整准备，不能将该范围标记为完成。"));
        manifest.insert("runtime_payload_version",1);
        manifest.insert("runtime_payload_scope","this result range only; not a full-file proof");
    }
    QJsonObject imagePlotDiagnostics;
    std::shared_ptr<VtmPlot::PlotDataSet> directPlotData;
    if(directImageQuery&&!sources.isEmpty()) {
        QElapsedTimer readyTimer;readyTimer.start();HistoryPlotReadTimings plotRead;
        const auto handle=HistoryPlotDataReader::openManifest(resultFile,manifest,{},true,r.root);
        const auto existing=HistoryPlotDataReader::read(handle,selected,cancel,&plotRead);
        directPlotData=std::const_pointer_cast<VtmPlot::PlotDataSet>(existing);
        const qint64 directNewSamples=deferredImageSamples.size();
        pendingPlotWriter.reset();if(edgePlotWriter)edgePlotWriter->finish();
        pendingPlotMemory.reset(); // selected strings transfer to the immutable dataset owner
        HistoryPlotDataReader::appendSamples(*directPlotData,std::move(deferredImageSamples),cancel);
        qint64 orderingMs=0;HistoryPlotDataReader::finalizeSampleOrder(*directPlotData,cancel,&orderingMs);
        qint64 plotSamples=0;for(auto it=directPlotData->samples.cbegin();it!=directPlotData->samples.cend();++it)plotSamples+=it->size();
        if(plotSamples>0&&!partial) {
            HistoryPlotDataReader::rememberPlotData(handle,selected,directPlotData,r.protocolGeneration);
            imagePlotDiagnostics={{"plot_data_ready_ms",QString::number(readyTimer.elapsed())},
                {"plot_gap_scan_ms",QString::number(plotRead.continuityGapScanMs)},
                {"plot_window_gap_evidence_used",plotRead.queryWindowGapEvidenceUsed},
                {"plot_window_gap_evidence_complete",HistoryPlotDataReader::queryWindowGapEvidenceMatches(manifest)},
                {"plot_gap_window_build_ms",QString::number(imageGapWindowBuildNs/1000000)},
                {"plot_gap_prefix_rows",QString::number(imageGapPrefixRows)},
                {"plot_gap_window_rows",QString::number(imageGapWindowRows)},
                {"plot_gap_predecessor_rows",QString::number(imageGapPredecessorRows)},
                {"plot_gap_successor_rows",QString::number(imageGapSuccessorRows)},
                {"plot_gap_catalog_hits",QString::number(imageGapCatalogHits)},
                {"plot_window_gap_cache_hit",imageGapWindowCacheHits>0},
                {"plot_full_gap_cache_hit",imageGapFullCacheHits>0},
                {"plot_existing_sample_read_convert_ms",QString::number(plotRead.typedSampleReadAndConversionMs)},
                {"plot_sample_read_convert_ms",QString::number(plotRead.typedSampleReadAndConversionMs)},
                {"plot_sample_read_worker_wall_ms",QString::number(plotRead.typedSampleWorkerWallMs)},
                {"plot_sample_read_dispatch_ms",QString::number(plotRead.typedSampleDispatchMs)},
                {"plot_sample_read_join_wait_ms",QString::number(plotRead.typedSampleJoinWaitMs)},
                {"plot_typed_connection_open_ms",QString::number(plotRead.typedConnectionOpenMs)},
                {"plot_typed_sql_statement_exec_ms",QString::number(plotRead.typedSqlStatementExecMs)},
                {"plot_typed_sql_row_read_visit_ms",QString::number(plotRead.typedSqlRowReadAndVisitMs)},
                {"plot_typed_read_sources",QString::number(plotRead.typedReadSources)},
                {"plot_typed_read_rows",QString::number(plotRead.typedReadRows)},
                {"plot_sample_order_ms",QString::number(plotRead.sampleOrderingMs+orderingMs)},
                {"plot_sample_order_reader_ms",QString::number(plotRead.sampleOrderingMs)},
                {"plot_sample_order_pending_merge_ms",QString::number(orderingMs)},
                {"plot_sample_order_worker_wall_ms",QString::number(plotRead.sampleOrderWorkerWallMs)},
                {"plot_sample_order_dispatch_ms",QString::number(plotRead.sampleOrderDispatchMs)},
                {"plot_sample_order_join_wait_ms",QString::number(plotRead.sampleOrderJoinWaitMs)},
                {"plot_timing_source",QStringLiteral("current_direct_query_read")},
                {"plot_reader_timing_scope",QStringLiteral("sample read/order and dispatch/join are current caller wall milliseconds; typed reads and stable ordering run serially on the Query worker; SQL row_read_visit includes TypedSample construction and visitor conversion; SQL statement_exec excludes stepping; pending sample merge sort is synchronous and reported separately")},
                {"gap_catalog_persist_during_query_ms",QString::number(imageGapCatalogMs/1000000)},
                {"plot_direct_new_samples",QString::number(directNewSamples)},
                {"plot_deferred_edge_samples",QString::number(deferredImageEdgeSamples.size())},
                {"plot_sample_counts",QString::number(plotSamples)},
                {"plot_source",QStringLiteral("decoded_samples_plus_existing_index")},
                {"plot_range_complete",true}};
            imagePlotDataReady(directPlotData,imagePlotDiagnostics);
        }
    }
    if(directImageQuery) {
        report("image_cache_persist",{{"plot_data_ready",bool(directPlotData)}});
        try{HistoryPlotDataReader::persistGapProofs(deferredImageGapProofs,cancel,&catalog.db);}
        catch(const std::exception& e){check();imagePlotDiagnostics.insert("gap_cache_save_error",QString::fromUtf8(e.what()));}
        QElapsedTimer persistTimer;persistTimer.start();
        QHash<QString,QString> cacheByRecord;
        for(const auto& value:sources) {
            const auto source=value.toObject();const auto record=source.value("record_file").toString();
            const auto file=source.value("file").toString();cacheByRecord.insert(record,file);
        }
        const auto sqlForRows=[](int rows) {
            QStringList placeholders;placeholders.reserve(rows);
            for(int i=0;i<rows;++i)placeholders.append("(?,?,?,?,?,?,?,?)");
            return QStringLiteral("INSERT OR REPLACE INTO sample(seq,logical,id,receive_ns,raw_value,engineering_value,raw_hex,source_hex) VALUES ")+placeholders.join(',');
        };
        for(const auto& deferred:deferredImageFiles) {
            check();Connection cache(deferred.cacheFile);
            if(!cache.db.transaction())fail(cache.db.lastError().text());
            QSqlQuery stream(cache.db),full(cache.db);
            stream.prepare("INSERT OR IGNORE INTO frame_stream VALUES(?,?)");
            full.prepare(sqlForRows(128));
            QVector<const TelemetryPlotSample*> batch;batch.reserve(128);
            QSet<QPair<qint64,int>> writtenFrames;QSet<QString> writtenStreams;
            struct DeferredFrame{qint64 seq=0,time=0;int logical=0;QString domain,source,channel;};
            QVector<DeferredFrame> pendingFrames;pendingFrames.reserve(128);
            const auto flushFramesDeferred=[&]{
                if(pendingFrames.isEmpty())return;
                QStringList rows;rows.reserve(pendingFrames.size());
                for(int i=0;i<pendingFrames.size();++i)rows.append("(?,?,?,?,?)");
                QSqlQuery frame(cache.db);frame.prepare("INSERT OR IGNORE INTO frame VALUES "+rows.join(','));
                for(int i=0;i<pendingFrames.size();++i){const auto& f=pendingFrames[i];const int o=i*5;
                    frame.bindValue(o+0,f.seq);frame.bindValue(o+1,f.logical);frame.bindValue(o+2,f.time);
                    frame.bindValue(o+3,f.source);frame.bindValue(o+4,f.channel);}
                QElapsedTimer frameTimer;frameTimer.start();exec(frame);insertNs+=frameTimer.nsecsElapsed();
                pendingFrames.clear();
            };
            const auto writeFrameFor=[&](const TelemetryPlotSample& sample) {
                const QPair<qint64,int> identity{sample.physicalSequence,sample.logicalFrame};
                if(writtenFrames.contains(identity))return;writtenFrames.insert(identity);
                pendingFrames.append({sample.physicalSequence,sample.originalReceiveTimestampNs,sample.logicalFrame,sample.clockDomain,sample.source,sample.channel});
                if(pendingFrames.size()>=128)flushFramesDeferred();
                const QString streamKey=sample.source+QChar(0x1f)+sample.channel;
                if(!writtenStreams.contains(streamKey)) {
                    stream.bindValue(0,sample.source);stream.bindValue(1,sample.channel);exec(stream);writtenStreams.insert(streamKey);
                }
            };
            qint64 writeAllowance=0;
            qint64 reservedForQuery=0;
            HistoryCacheCoordinator::DiskLease diskLease;
            const auto flush=[&](bool final) {
                if(batch.isEmpty())return;
                const qint64 estimated=batch.size()*2048+65536;
                if(estimated>writeAllowance) {
                    constexpr qint64 quotaBatch=256*1024*1024;
                    const qint64 request=qMax(estimated,quotaBatch);
                    QString reason;
                    if(!diskLease) diskLease=HistoryCacheCoordinator::reserveDisk(request,deferred.cacheFile,&reason);
                    else if(!HistoryCacheCoordinator::resizeDiskReservation(diskLease,reservedForQuery+request,&reason))fail(reason);
                    reservedForQuery+=request;
                    writeAllowance=request;
                }
                writeAllowance-=estimated;
                check();QSqlQuery partial(cache.db);QSqlQuery* destination=&full;
                if(batch.size()!=128) {partial.prepare(sqlForRows(batch.size()));destination=&partial;}
                for(int row=0;row<batch.size();++row) {
                    const auto& sample=*batch[row];const int offset=row*8;
                    destination->bindValue(offset+0,sample.physicalSequence);destination->bindValue(offset+1,sample.logicalFrame);
                    destination->bindValue(offset+2,sample.telemetryId);destination->bindValue(offset+3,sample.originalReceiveTimestampNs);
                    destination->bindValue(offset+4,sample.logicalRaw);
                    destination->bindValue(offset+5,(!sample.exactEngineeringText.isEmpty()&&!sample.exactEngineeringText.startsWith('['))?QVariant(sample.engineeringValue):QVariant(sample.exactEngineeringText));
                    destination->bindValue(offset+6,sample.logicalRawHex);destination->bindValue(offset+7,QString::fromLatin1(sample.sourceRawBytes.toHex().toUpper()));
                }
                QElapsedTimer insertTimer;insertTimer.start();exec(*destination);insertNs+=insertTimer.nsecsElapsed();
                rawSampleRowsWritten+=batch.size();++rawSampleInsertStatements;batch.clear();
                Q_UNUSED(final);
            };
            const auto enqueueForPersistence=[&](const TelemetryPlotSample& sample) {
                if(!sample.cacheWritePending||cacheByRecord.value(sample.recordFile)!=deferred.cacheFile)return;
                writeFrameFor(sample);batch.append(&sample);if(batch.size()==128)flush(false);
            };
            if(directPlotData)for(auto it=directPlotData->samples.cbegin();it!=directPlotData->samples.cend();++it)
                for(const auto& sample:*it)enqueueForPersistence(sample);
            for(const auto& sample:deferredImageEdgeSamples)enqueueForPersistence(sample);
            flush(true);
            for(const auto& block:deferred.blocks) {
                const auto ids=block.ids;
                for(int offset=0;offset<ids.size();offset+=256) {
                    check();const int count=qMin(256,ids.size()-offset);QStringList rows;
                    for(int i=0;i<count;++i)rows.append("(?,?,?)");
                    QSqlQuery coverage(cache.db);coverage.prepare("INSERT OR REPLACE INTO chunk_coverage VALUES "+rows.join(','));
                    for(int i=0;i<count;++i){coverage.addBindValue(block.start);coverage.addBindValue(ids[offset+i]);coverage.addBindValue(block.last);}
                    exec(coverage);++coverageWriteStatements;
                }
                if(!ids.isEmpty())++committedBlocks;
            }
            if(deferred.hasRangeSummary) {
                QSqlQuery summary(cache.db);summary.prepare("INSERT OR IGNORE INTO sample_scope_range VALUES(?,?,?)");
                summary.addBindValue(deferred.summaryFrom);summary.addBindValue(deferred.summaryTo);summary.addBindValue(deferred.upper);exec(summary);
            }
            flushFramesDeferred();
            QElapsedTimer commitTimer;commitTimer.start();if(!cache.db.commit())fail(cache.db.lastError().text());commitNs+=commitTimer.nsecsElapsed();++sampleCommits;
            cacheNs+=commitTimer.nsecsElapsed();
        }
        imageDeferredPersistNs=persistTimer.nsecsElapsed();
        imagePlotDiagnostics.insert("plot_sample_persist_deferred_ms",QString::number(imageDeferredPersistNs/1000000));
    }
    QElapsedTimer resultTimer;resultTimer.start();
    auto result=rawWindow?QJsonObject{}:r.prepareOnly?QJsonObject{{"samples","0"},{"result_rows","0"}}
        :HistoryResult::createIndexed(resultFile,manifest,cancel);
    if(!rawWindow&&!r.prepareOnly)qWarning("indexed result rows=%s samples=%s view=%s store=%s",qPrintable(result.value("result_rows").toString()),qPrintable(result.value("samples").toString()),qPrintable(result.value("result_view").toString()),qPrintable(manifest.value("sample_store").toString()));
    const qint64 resultMs=resultTimer.elapsed();check();
    if(resultLeaseReady&&!rawWindow&&!r.prepareOnly&&!resultFile.isEmpty()
        &&HistoryIndexedResult::exists(resultFile))
        resultLeaseReady(resultFile);
    const qint64 samples=result.value("samples").toString().toLongLong();
    const QString reason=rangePackets==0?QString("NO_RECORDS_IN_TIME_RANGE")
        :samples==0&&!r.prepareOnly?QString("NO_MATCHING_TELEMETRY"):QString{};
    auto metadata=live;
    if(stateProjection) {
        metadata.insert("index_projection","replay_state");
        metadata.insert("raw_samples_complete",false);
    }
    if(rawWindow){metadata.insert("index_projection","replay_raw_window");metadata.insert("window_raw_samples_complete",true);metadata.insert("ordinary_minute_coverage_written",false);}
    metadata.insert("schema_version",3);metadata.insert("state",partial?"PARTIAL":stateProjection||r.prepareOnly||rawWindow?"COMPLETED":samples?"COMPLETED":"NO_DATA");
    metadata.insert("reason",rawWindow?QString("REPLAY_RAW_WINDOW_PREPARED"):stateProjection?QString("REPLAY_STATE_PREPARED"):r.prepareOnly?QString("INDEX_PREPARED"):reason);
    metadata.insert("samples",result.value("samples"));metadata.insert("result_rows",result.value("result_rows"));
    const auto resultIds=r.allTelemetry&&!r.prepareOnly&&!stateProjection&&!rawWindow?result.value("found_ids").toArray():QJsonArray::fromStringList(selected);
    metadata.insert("ids",resultIds);metadata.insert("column_names",columnNames);
    metadata.insert("time_basis",r.timeBasis);metadata.insert("sampling","raw");metadata.insert("result_view",r.samplesOnly?QString("samples"):QString("frames"));
    metadata.insert("from_ns",QString::number(r.fromNs));metadata.insert("to_ns",QString::number(r.toNs));
    metadata.insert("bounds",boundsJson);metadata.insert("warnings",warnings);metadata.insert("files",fileDiagnostics);
    if(rawWindow) {
        metadata.insert("prepared_window_sources",sources);
        metadata.insert("decoder_fingerprint",fingerprint);
        metadata.insert("decoder_version",decoderVersion);
        metadata.insert("result_counts_materialized",false);
        metadata.insert("runtime_payload_version",1);
        metadata.insert("runtime_payload_scope","only this requested raw window; no full-file completeness claim");
    }
    metadata.insert("runtime_payload_ranges_reprepared",QString::number(runtimeRangesReprepared));
    metadata.insert("runtime_payload_id_ranges_reprepared",QString::number(runtimeIdsReprepared));
    if(r.requireRuntimePayload){metadata.insert("runtime_payload_version",1);metadata.insert("runtime_payload_scope",rawWindow?"requested raw window only":"decoded minute blocks intersecting replay request only; not a full-file proof");}
    metadata.insert("raw_packets_read",QString::number(packets));metadata.insert("warmup_packets",QString::number(warmup));
    metadata.insert("query_range_packets_read",QString::number(inRangeRead));metadata.insert("after_range_packets",QString::number(afterRange));
    metadata.insert("decoded_frames",QString::number(frames));metadata.insert("materialized_samples",QString::number(materialized));
    metadata.insert("raw_bytes_read",QString::number(rawBytesRead));metadata.insert("logical_frames_seen",QString::number(logicalFramesSeen));
    metadata.insert("failed_logical_frames",QString::number(failedLogicalFrames));metadata.insert("decoded_fields",QString::number(decodedFields));
    metadata.insert("projected_observations",QString::number(projectedObservations));metadata.insert("selected_valid_observations",QString::number(selectedValid));
    metadata.insert("selected_invalid_observations",QString::number(selectedInvalid));
    metadata.insert("cache_hit_files",QString::number(hitFiles));metadata.insert("result_cache_hit",false);
    metadata.insert("decode_plan",planReady?plan.diagnostics():QJsonObject{});
    metadata.insert("sql_plans",result.value("sql_plans"));metadata.insert("gaps",gaps);metadata.insert("indexed_phase_ms",result.value("indexed_phase_ms"));
    metadata.insert("decode_work_ms",QJsonObject{{"routing",QString::number(qMax<qint64>(0,routingNs-traceNs)/1000000)},{"field_extraction",QString::number(extractionNs/1000000)},{"route_diagnostic_objects",QString::number(traceNs/1000000)},{"formula_store_update",QString::number(formulaNs/1000000)},{"sample_format_and_bind",QString::number(formatNs/1000000)},{"cache_insert",QString::number(insertNs/1000000)},{"transaction_commit",QString::number(commitNs/1000000)},{"checkpoint_serialization",QString::number(checkpointNs/1000000)}});
    metadata.insert("empty_logical_frames_skipped",QString::number(emptyLogicalFrames));
    metadata.insert("coverage_write_statements",QString::number(coverageWriteStatements));
    metadata.insert("state_projection_samples_written",QString::number(stateMaterialized));
    metadata.insert("state_projection_updates_buffered",QString::number(stateBufferedUpdates));
    metadata.insert("state_projection_flush_ns",QString::number(stateFlushNs));
    metadata.insert("state_projection_buffer_ns",QString::number(stateBufferNs));
    metadata.insert("state_projection_runtime_copies",QString::number(stateRuntimeCopies));
    metadata.insert("state_projection_sample_insert_statements",QString::number(stateInsertStatements));
    metadata.insert("state_projection_frame_insert_statements",QString::number(stateFrameWrites));
    metadata.insert("sample_transaction_commit_count",QString::number(sampleCommits));
    metadata.insert("raw_sample_insert_statements",QString::number(rawSampleInsertStatements));
    metadata.insert("raw_sample_rows_written",QString::number(rawSampleRowsWritten));
    metadata.insert("raw_sample_partial_bind_values_copied",QString::number(rawPartialBindValuesCopied));
    metadata.insert("sample_store",r.columnarCache?"columnar-v3":"sqlite-reference");
    metadata.insert("columnar_write_profile",QJsonObject{
        {"sort_ns",QString::number(columnarWriteTimings.sortNs)},
        {"serialize_ns",QString::number(columnarWriteTimings.serializeNs)},
        {"file_write_flush_ns",QString::number(columnarWriteTimings.fileWriteFlushNs)},
        {"validate_ns",QString::number(columnarWriteTimings.validateNs)},
        {"validate_open_ns",QString::number(columnarWriteTimings.validateOpenNs)},
        {"validate_map_ns",QString::number(columnarWriteTimings.validateMapNs)},
        {"validate_header_ns",QString::number(columnarWriteTimings.validateHeaderNs)},
        {"validate_columns_ns",QString::number(columnarWriteTimings.validateColumnsNs)},
        {"validate_constants_ns",QString::number(columnarWriteTimings.validateConstantsNs)},
        {"validate_close_ns",QString::number(columnarWriteTimings.validateCloseNs)},
        {"publish_ns",QString::number(columnarWriteTimings.publishNs)},
        {"manifest_ns",QString::number(columnarWriteTimings.manifestNs)},
        {"quota_ns",QString::number(columnarWriteTimings.quotaNs)},
        {"blocks",QString::number(columnarWriteTimings.blocks)},
        {"samples",QString::number(columnarWriteTimings.samples)},
        {"bytes",QString::number(columnarWriteTimings.bytes)},
        {"already_sorted_blocks",QString::number(columnarWriteTimings.alreadySortedBlocks)}});

    metadata.insert("raw_sample_batch_policy",r.columnarCache?"bounded immutable column blocks; block publication precedes transactional scan coverage":"isolated SQLite reference; 128 rows per statement");
    metadata.insert("sample_payload_version",samplePayloadVersion);
    metadata.insert("sample_payload_invalidated_id_minutes",QString::number(samplePayloadInvalidatedPairs));
    metadata.insert("sample_payload_upgrade_checks",QString::number(samplePayloadUpgradeChecks));
    metadata.insert("decode_plan_build_ns",QString::number(planBuildNs));
    metadata.insert("decode_plan_reuse_hits",QString::number(planReuseHits));
    metadata.insert("record_location",locationStats.json());
    metadata.insert("state_projection_buffer_timing_scope","eligible sparse observations: query-local integer lookup, timestamp/sequence comparison, retained runtime copy/move and last-valid maintenance; included in sample_cache_write, excludes flush/SQL/checkpoint commit");
    metadata.insert("coverage_range_summary_hits",QString::number(rangeSummaryHits));
    metadata.insert("index_schema_setup_ns",QString::number(indexSchemaNs));
    metadata.insert("coverage_minutes_checked",QString::number(coverageMinutesChecked));
    metadata.insert("missing_minute_blocks",QString::number(missingMinuteBlocks));
    metadata.insert("missing_id_minute_pairs",QString::number(missingIdMinutePairs));
    metadata.insert("query_coverage_check_ns",QString::number(coverageCheckNs));
    metadata.insert("query_coverage_timing_scope","complete per-file minute coverage traversal; included in index_build; missing blocks counts include empty physical minutes and all selected IDs, not raw decode count");
    metadata.insert("route_diagnostic_materializations",QString::number(diagnosticMaterializations));
    metadata.insert("state_restore_work_ms",QJsonObject{{"context_setup",QString::number(contextSetupNs/1000000)},
        {"checkpoint_lookup_parse",QString::number(checkpointLoadNs/1000000)},
        {"checkpoint_restore",QString::number(checkpointRestoreNs/1000000)},
        {"warmup_processing",QString::number(warmupProcessingNs/1000000)}});
    if(directImageQuery) {
        imagePlotDiagnostics.insert("sample_buffer_ms",QString::number(imageBufferNs/1000000));
        imagePlotDiagnostics.insert("deferred_sample_cache_persist_ms",QString::number(imageDeferredPersistNs/1000000));
        imagePlotDiagnostics.insert("plot_data_ready_before_cache_persist",bool(directPlotData));
        metadata.insert("image_plot_pipeline",imagePlotDiagnostics);
    }
    QJsonObject phaseTimings{{"file_location",QString::number(locateMs)},
        {"index_build",QString::number(indexMs)},{"sql_read",QString::number(readNs/1000000)},
        {"decode_formula",QString::number(decodeNs/1000000)},{"sample_cache_write",QString::number(cacheNs/1000000)},
        {"result_cache_write",QString::number(resultMs)},{"wide_table","0"},{"complete_query",QString::number(total.elapsed())}};
    if(directImageQuery)phaseTimings.insert("image_deferred_sample_cache_write",QString::number(imageDeferredPersistNs/1000000));
    metadata.insert("phase_ms",phaseTimings);
    QElapsedTimer publishTimer;publishTimer.start();qint64 resultCopyMs=0,manifestPublishMs=0;
    if(!partial && !r.prepareOnly&&!rawWindow) {
        QDir().mkpath(resultsRoot);
        const bool alreadyInResults=HistoryCacheCoordinator::canonicalFile(QFileInfo(resultFile).absolutePath())
            ==HistoryCacheCoordinator::canonicalFile(resultsRoot)
            &&!QUuid(QFileInfo(resultFile).completeBaseName()).isNull();
        QString savedFile;
        if(alreadyInResults) savedFile=resultFile;
        else {
            savedFile=QDir(resultsRoot).filePath(QUuid::createUuid().toString(QUuid::WithoutBraces)+".sqlite");
            QElapsedTimer copyTimer;copyTimer.start();
            QString budgetReason;
            if(!HistoryCacheCoordinator::diskWriteAllowed(QFileInfo(resultFile).size()+65536,savedFile,&budgetReason)){
                savedFile.clear();metadata.insert("result_cache_copy_skipped",budgetReason);
            } else if(!QFile::copy(resultFile,savedFile))savedFile.clear();
            resultCopyMs=copyTimer.elapsed();
        }
        if(!savedFile.isEmpty()) {
            if(!alreadyInResults)HistoryCacheCoordinator::registerResult(savedFile,manifest);
            if(directPlotData&&!partial) {
                qint64 snapshotWriteMs=0,snapshotBytes=0;bool snapshotPersisted=false;
                try {
                    const auto snapshotHandle=HistoryPlotDataReader::open(savedFile,{},r.protocolGeneration);
                    snapshotPersisted=HistoryPlotDataReader::persistPlotDataSnapshot(
                        snapshotHandle,*directPlotData,cancel,&snapshotWriteMs,&snapshotBytes);
                } catch(const std::exception&) {
                    // Plot snapshots are rebuildable cache data; preserve the
                    // completed query even if this optional write is unavailable.
                    if(cancel.load())fail(QStringLiteral("CANCELLED"));
                    snapshotWriteMs=0;snapshotBytes=0;
                }
                imagePlotDiagnostics.insert("plot_snapshot_cache_hit",false);
                imagePlotDiagnostics.insert("plot_snapshot_persisted",snapshotPersisted);
                imagePlotDiagnostics.insert("plot_snapshot_write_attempted",true);
                imagePlotDiagnostics.insert("plot_snapshot_persist_ms",QString::number(snapshotWriteMs));
                imagePlotDiagnostics.insert("plot_snapshot_compressed_bytes",QString::number(snapshotBytes));
                metadata.insert("image_plot_pipeline",imagePlotDiagnostics);
                check();
            }
            QElapsedTimer manifestTimer;manifestTimer.start();
            QSqlQuery save(catalog.db);save.prepare("INSERT OR REPLACE INTO query_result(request,file,metadata,size) VALUES(?,?,?,?)");
            save.addBindValue(requestKey);save.addBindValue(savedFile);save.addBindValue(QString::fromUtf8(json(metadata)));
            save.addBindValue(QFileInfo(savedFile).size());exec(save);pruneQueryResults(catalog.db,resultsRoot);
            manifestPublishMs=manifestTimer.elapsed();
            metadata.insert("result_file_internal",savedFile);
            if(resultLeaseReady&&savedFile!=resultFile)resultLeaseReady(savedFile);
        }
    }
    metadata.insert("result_file_copy_ms",QString::number(resultCopyMs));
    QJsonObject queryStages{{"record_location",QString::number(locateMs)},
        {"result_cache_lookup",QString::number(resultCacheLookupMs)},
        {"result_cache_identity_validation",QString::number(resultCacheIdentityMs)},
        {"index_and_coverage",QString::number(indexMs)},{"result_organization",QString::number(resultMs)},
        {"manifest_save",result.value("manifest_save_ms").toString("0")},
        {"result_cache_copy",QString::number(resultCopyMs)},
        {"cache_manifest_publish",QString::number(manifestPublishMs)},
        {"total_before_ui_first_page",QString::number(total.elapsed())}};
    if(directImageQuery) {
        queryStages.insert("image_plot_data_ready_ms",imagePlotDiagnostics.value("plot_data_ready_ms"));
        queryStages.insert("image_deferred_sample_cache_write_ms",QString::number(imageDeferredPersistNs/1000000));
    }
    metadata.insert("query_stage_ms",queryStages);
    metadata.insert("query_stage_timing_scope","record_location includes per-record metadata lookup and requested-window packet ranges; index_and_coverage includes sample-index coverage checks; manifest_save is included in result_organization; cache_manifest_publish covers query_result catalog write and pruning; UI diagnostics add first_page_ms and first_screen_render_ms separately");
    metadata.insert("result_cache_write_scope",persistentResultTarget?QStringLiteral("result generated in persistent result cache; no full-file copy"):QStringLiteral("temporary result copied to persistent result cache"));
    if(persistentResultTarget&&metadata.value("result_file_internal").isNull()&&QFileInfo::exists(resultFile))
        metadata.insert("result_file_internal",resultFile);
    if(imagePlotDataReady&&r.samplesOnly&&!stateProjection&&!rawWindow) {
        check();const auto handle=HistoryPlotDataReader::openManifest(resultFile,manifest,{},true,r.root);
        HistoryPlotWindowRequest window;window.ids=selected;window.fromNs=r.fromNs;window.toNs=r.toNs;
        window.pixelWidth=r.plotPixelWidth;window.requestGeneration=r.protocolGeneration;
        HistoryPlotReadTimings readTimings;
        std::shared_ptr<const VtmPlot::PlotDataSet> data;
        if(coldWindowComplete) {
            QElapsedTimer finishTimer;finishTimer.start();
            QHash<QString,QVector<HistoryIndexedResult::TypedSample>> representatives;
            for(auto& entry:coldAccumulators)representatives[std::get<0>(entry.first)]+=entry.second->finish();
            QVector<VtmPlot::TimeGap> plotGaps;
            for(const auto& value:coldGaps){const auto gap=value.toObject();VtmPlot::TimeGap g;
                g.fromNs=gap.value("from_ns").toString().toLongLong();g.toNs=gap.value("to_ns").toString().toLongLong();
                g.recordingSessionId=gap.value("session").toString();g.source=gap.value("source").toString();g.channel=gap.value("channel").toString();plotGaps.append(g);}
            data=HistoryPlotDataReader::fromWindowSamples(handle,window,std::move(representatives),plotGaps,cancel,&readTimings);
            metadata.insert("plot_cold_stream_aggregated",true);
            readTimings.windowInputSamples=selectedValid+selectedInvalid;
            readTimings.windowAggregateMs+=coldAggregateNs/1000000+finishTimer.elapsed();
        } else data=HistoryPlotDataReader::readWindow(handle,window,cancel,&readTimings);
        qint64 points=0;for(const auto& series:data->samples)points+=series.size();
        metadata.insert("plot_points",QString::number(points));metadata.insert("plot_samples_constructed",QString::number(readTimings.windowOutputSamples));
        metadata.insert("plot_window_input_samples",QString::number(readTimings.windowInputSamples));
        metadata.insert("plot_window_ms",QString::number(readTimings.windowAggregateMs));
        metadata.insert("plot_range_complete",true);metadata.insert("plot_data_ready_ms",QString::number(total.elapsed()));
        metadata.insert("complete_sample_cache_published",true);metadata.insert("plot_source","columnar_window");
        metadata.insert("image_plot_pipeline",QJsonObject{{"plot_data_ready_ms",QString::number(total.elapsed())},
            {"plot_window_input_samples",QString::number(readTimings.windowInputSamples)},
            {"plot_output_samples",QString::number(points)},{"plot_aggregate_ms",QString::number(readTimings.windowAggregateMs)},
            {"plot_range_complete",true},{"complete_sample_cache_published",true}});
        // Only this worker owned the handle until publication. Subsequent UI
        // window/hover jobs must acquire their own query gate when needed.
        auto publishedHandle=std::const_pointer_cast<HistoryQueryDataHandle>(handle);
        publishedHandle->queryLockHeld=false;publishedHandle->queryLockRoot.clear();
        check();imagePlotDataReady(data,metadata);
    }
    report("completed");metadata.insert("phase","completed");metadata.insert("last_progress_at",live.value("last_progress_at"));
    metadata.insert("elapsed_ms",QString::number(total.elapsed()));
    metadata.insert("first_screen_elapsed_ms",QString::number(total.elapsed()));
    metadata.insert("sql_metrics",sqlMetrics.snapshot().toJson());
    return metadata;
}

QJsonArray HistoryQuery::page(const QString& resultFile,qint64 afterRow,int limit) {
    if(HistoryResult::isIndexed(resultFile))return HistoryResult::samplePage(resultFile,afterRow,limit);
    Connection c(resultFile,true); QSqlQuery q(c.db); q.prepare("SELECT row_id,json FROM result WHERE row_id>? ORDER BY row_id LIMIT ?");
    q.addBindValue(afterRow); q.addBindValue(qBound(1,limit,1000)); exec(q); QJsonArray rows;
    while(q.next()) { auto row=QJsonDocument::fromJson(q.value(1).toByteArray()).object(); row.insert("row_id",QString::number(q.value(0).toLongLong())); rows.append(row); }
    return rows;
}
void HistoryQuery::forEachResultRow(
    const QString& resultFile, const std::function<bool(const QJsonObject&)>& visitor)
{
    if (!visitor) return;
    if(HistoryResult::isIndexed(resultFile)){HistoryResult::forEachSample(resultFile,visitor);return;}
    Connection connection(resultFile, true);
    QSqlQuery query(connection.db);
    query.prepare(QStringLiteral("SELECT json FROM result ORDER BY row_id"));
    exec(query);
    while (query.next()) {
        const QJsonObject row = QJsonDocument::fromJson(query.value(0).toByteArray()).object();
        if (!visitor(row)) break;
    }
}
QJsonObject HistoryQuery::rawPacket(const QString& root,const QString& session,qint64 sequence,const QString& recordFile) {
    if(QUuid(session).isNull() || sequence<=0) fail(QStringLiteral("无效的历史报文引用。"));
    HistoryRecordReader reader(recordFile.isEmpty()
        ? QDir(root).filePath(session + QStringLiteral(".sqlite")) : recordFile);
    if (reader.sessionId() != session) fail(QStringLiteral("原始会话或报文不可用。"));
    const auto packet = reader.rawPacket(sequence);
    return {{"session",session},{"sequence",QString::number(sequence)},
        {"receive_ns",QString::number(packet.receiveNs)},
        {"monotonic_ns",QString::number(packet.monotonicNs)},
        {"source",packet.source},{"channel",packet.channel},
        {"byteCount",qint64(packet.raw.size())},{"datagram_hex",QString::fromLatin1(packet.raw.toHex(' '))}};
}
void HistoryQuery::exportCsv(const QString& resultFile,const QString& directory,
    const QJsonObject& metadata,const std::atomic_bool& cancel) {
    if(QFileInfo::exists(directory)) fail(QStringLiteral("输出目录已存在；请使用新的本次文件夹名称。"));
    if(!QDir().mkpath(directory)) fail(QStringLiteral("无法创建导出目录。"));
    QStringList ids; for(const auto& id:metadata.value("ids").toArray()) ids.append(id.toString());
    HistoryResult::exportFile(resultFile,QDir(directory).filePath("samples.csv"),ids,"both",false,cancel,
        metadata.value("time_basis").toString()=="production",true,metadata.value("column_names").toObject());
    QSaveFile meta(QDir(directory).filePath("metadata.json")); if(!meta.open(QIODevice::WriteOnly)) fail(meta.errorString());
    const auto bytes=QJsonDocument(metadata).toJson(); if(meta.write(bytes)!=bytes.size() || !meta.commit()) fail(meta.errorString());
}
