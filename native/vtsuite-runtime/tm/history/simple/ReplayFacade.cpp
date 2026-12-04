#include "history/HistoryDecodePlan.h"
#include "history/HistoryChannelIdentity.h"
#include "core/TelemetryProtocolAccess.h"
#include "history/HistoryReplay.h"

#include "history/HistoryIndexedResult.h"
#include "history/HistoryRecordReader.h"
#include "history/HistorySql.h"
#include "history/simple/SimpleHistory.h"
#include "BitFieldCodec.h"
#include "core/TelemetryRawFormatter.h"
#include "LegacyFrameDecoder.h"
#include "DatagramRouting.h"

#include <QFileInfo>
#include <QTemporaryFile>
#include <QJsonDocument>
#include <QSqlQuery>

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <stdexcept>

namespace {
using namespace VtmHistory;
constexpr qint64 staleWindowNs=5000000000LL;
constexpr qint64 defaultReplayMemoryBytes=64*1024*1024;

[[noreturn]] void fail(const QString& message) { throw std::runtime_error(message.toUtf8().constData()); }
void cancelled(const std::atomic_bool& cancel) { if(cancel.load(std::memory_order_relaxed))fail(QStringLiteral("CANCELLED")); }

QJsonObject replayManifest(const QString& path)
{
    if(!QFileInfo::exists(path))fail(QStringLiteral("回放描述不存在：%1").arg(path));
    const QJsonObject manifest=HistoryIndexedResult::manifest(path);
    if(manifest.value("replay_store").toString()!=QStringLiteral("observation-replay-v1"))
        fail(QStringLiteral("回放描述格式不匹配。"));
    return manifest;
}

QString streamKey(const QString& source,const QString& channel)
{ return source+QChar(31)+channel; }
QString streamKey(const QString& record,const QString& session,const QString& source,const QString& channel)
{ return record+QChar(31)+session+QChar(31)+source+QChar(31)+channel; }
QString streamKey(const QJsonObject& sample)
{ return streamKey(sample.value("record_file").toString(),sample.value("session").toString(),
    sample.value("source").toString(),sample.value("channel").toString()); }
QString sampleKey(const QJsonObject& sample)
{ return streamKey(sample)+QChar(31)+sample.value("id").toString(); }
QString sampleIdentity(const QJsonObject& sample)
{
    return sample.value("record_file").toString()+QChar(31)+sample.value("session").toString()+QChar(31)
        +sample.value("sequence").toString()+QChar(31)+QString::number(sample.value("logical_frame").toInt())+QChar(31)
        +QString::number(sample.value("observation_ordinal").toInt())+QChar(31)+sample.value("id").toString();
}
QString boundaryValue(const QString& session,quint64 segment)
{ return session+QChar(31)+QString::number(segment); }
QString sampleBoundary(const QJsonObject& sample)
{ return boundaryValue(sample.value("session").toString(),sample.value("time_segment").toString().toULongLong()); }
qint64 sampleTime(const QJsonObject& sample)
{ return sample.value("_replay_time_ns").toString().toLongLong(); }
qint64 sampleSequence(const QJsonObject& sample)
{ return sample.value("sequence").toString().toLongLong(); }

bool earlier(const QJsonObject& left,const QJsonObject& right)
{
    if(sampleTime(left)!=sampleTime(right))return sampleTime(left)<sampleTime(right);
    const QString leftSession=left.value("session").toString(),rightSession=right.value("session").toString();
    if(leftSession!=rightSession)return leftSession<rightSession;
    if(sampleSequence(left)!=sampleSequence(right))return sampleSequence(left)<sampleSequence(right);
    if(left.value("logical_frame").toInt()!=right.value("logical_frame").toInt())
        return left.value("logical_frame").toInt()<right.value("logical_frame").toInt();
    if(left.value("observation_ordinal").toInt()!=right.value("observation_ordinal").toInt())
        return left.value("observation_ordinal").toInt()<right.value("observation_ordinal").toInt();
    return left.value("id").toString()<right.value("id").toString();
}

QJsonObject replaySample(const HistoryIndexedResult::TypedSample& sample,int ordinal)
{
    QJsonObject value{{QStringLiteral("id"),sample.telemetryId},
        {QStringLiteral("stable_ref"),sample.telemetryId},
        {QStringLiteral("receive_ns"),QString::number(sample.receiveNs)},
        {QStringLiteral("_replay_time_ns"),QString::number(sample.timeNs)},
        {QStringLiteral("_replay_ordinal"),QString::number(sample.sequence)},
        {QStringLiteral("sequence"),QString::number(sample.sequence)},
        {QStringLiteral("logical_frame"),sample.logicalFrame},
        {QStringLiteral("observation_ordinal"),ordinal},
        {QStringLiteral("session"),sample.session},
        {QStringLiteral("time_segment"),QString::number(sample.segment)},
        {QStringLiteral("clock_domain"),sample.clockDomain},
        {QStringLiteral("record_file"),sample.recordFile},
        {QStringLiteral("source"),sample.source},
        {QStringLiteral("channel"),sample.channel},
        {QStringLiteral("raw_value"),sample.rawValue},
        {QStringLiteral("engineering_value"),sample.engineeringText},
        {QStringLiteral("bit_width"),sample.bitWidth},
        {QStringLiteral("raw_hex"),sample.rawHex},
        {QStringLiteral("source_hex"),QString::fromLatin1(sample.sourceBytes.toHex())},
        {QStringLiteral("enum_text"),sample.enumText},
        {QStringLiteral("quality"),int(sample.quality)},
        {QStringLiteral("numeric_valid"),sample.numericValid}};
    if(sample.productionNs)value.insert(QStringLiteral("production_ns"),QString::number(*sample.productionNs));
    if(sample.runtimeApplicability)value.insert(QStringLiteral("runtime_applicability"),*sample.runtimeApplicability);
    if(sample.runtimeRawBitWidth)value.insert(QStringLiteral("runtime_raw_bit_width"),*sample.runtimeRawBitWidth);
    if(sample.runtimeRawSigned)value.insert(QStringLiteral("runtime_raw_signed"),*sample.runtimeRawSigned);
    return value;
}

QStringList manifestIds(const QJsonObject& manifest)
{
    QStringList ids;
    for(const auto& value:manifest.value(QStringLiteral("ids")).toArray())
        if(value.isString())ids.append(value.toString());
    ids.removeDuplicates();
    return ids;
}

void validateStoreManifest(const QJsonObject& manifest)
{
    if(manifest.value(QStringLiteral("state")).toString()!=QStringLiteral("COMPLETED")
        ||manifest.value(QStringLiteral("sample_store")).toString()!=QStringLiteral("persistent-observations-v1"))
        fail(QStringLiteral("回放需要完整的持久观测描述；请先准备原始记录样本。"));
    const auto ids=manifestIds(manifest);
    if(ids.isEmpty())fail(QStringLiteral("回放描述没有遥测变量。"));
    const auto definitions=manifest.value(QStringLiteral("definitions")).toObject();
    if(!definitions.isEmpty()&&definitions.size()!=ids.size())
        fail(QStringLiteral("回放样本描述未覆盖当前协议的全部遥测变量。"));
}

void validateRequestProtocol(const HistoryQueryRequest& request,const QJsonObject* replay=nullptr)
{
    if(!request.currentProtocol||!request.currentProtocol->isLoaded())
        fail(QStringLiteral("请先加载当前遥测协议。"));
    request.currentProtocol->ensureCurrent(request.protocolGeneration);
    if(request.timeBasis!=QStringLiteral("receive"))
        fail(QStringLiteral("当前协议没有星时时钟契约；历史回放只支持接收时间。"));
    if(replay) {
        const QString identity=replay->value(QStringLiteral("protocol_identity")).toString();
        const QString fingerprint=request.currentProtocol->decodeFingerprint(request.protocolGeneration);
        if(identity!=request.currentProtocol->identity()
            ||replay->value(QStringLiteral("protocol_generation")).toString()!=QString::number(request.protocolGeneration)
            ||replay->value(QStringLiteral("decode_fingerprint")).toString()!=fingerprint)
            fail(QStringLiteral("回放描述属于另一个当前协议代次，请重新准备回放。"));
    }
}

void validateSampleProtocol(const HistoryQueryRequest& request,const QJsonObject& samples)
{
    if(!request.currentProtocol)return;
    request.currentProtocol->ensureCurrent(request.protocolGeneration);
    const QString fingerprint=request.currentProtocol->decodeFingerprint(request.protocolGeneration);
    if(samples.value(QStringLiteral("protocol_identity")).toString()!=request.currentProtocol->identity()
        ||samples.value(QStringLiteral("protocol_generation")).toString()!=QString::number(request.protocolGeneration)
        ||samples.value(QStringLiteral("decoder_fingerprint")).toString()!=fingerprint)
        fail(QStringLiteral("持久观测描述属于另一个当前协议代次，不能继续回放。"));
}

QJsonArray normalizedBounds(const QJsonObject& sampleManifest,const QJsonArray& supplied)
{
    if(!supplied.isEmpty())return supplied;
    const QJsonArray stored=sampleManifest.value(QStringLiteral("bounds")).toArray();
    if(!stored.isEmpty())return stored;
    QJsonArray result;
    for(const auto& value:sampleManifest.value(QStringLiteral("sources")).toArray()) {
        const auto source=value.toObject();
        const QString record=source.value(QStringLiteral("record_file")).toString();
        if(record.isEmpty())continue;
        result.append(QJsonObject{{QStringLiteral("file"),record},{QStringLiteral("record_file"),record},
            {QStringLiteral("session"),source.value(QStringLiteral("session"))},
            {QStringLiteral("upper_sequence"),source.value(QStringLiteral("upper_sequence"))},
            {QStringLiteral("min_receive_ns"),source.value(QStringLiteral("min_receive_ns"))},
            {QStringLiteral("max_receive_ns"),source.value(QStringLiteral("max_receive_ns"))}});
    }
    return result;
}

qint64 boundsLower(const QJsonArray& bounds,qint64 fallback)
{
    qint64 lower=fallback;
    bool found=false;
    for(const auto& value:bounds) {
        const auto bound=value.toObject();
        if(!bound.contains(QStringLiteral("min_receive_ns")))continue;
        const qint64 candidate=bound.value(QStringLiteral("min_receive_ns")).toString().toLongLong();
        lower=found?qMin(lower,candidate):candidate;found=true;
    }
    return found?lower:fallback;
}

QJsonArray selectReceiveGaps(const QJsonArray& gaps)
{
    QJsonArray result;
    for(const auto& value:gaps) {
        auto gap=value.toObject();
        if(gap.value(QStringLiteral("time_basis")).toString(QStringLiteral("receive"))!=QStringLiteral("receive"))continue;
        const qint64 from=gap.value(QStringLiteral("from_ns")).toString().toLongLong();
        const qint64 to=gap.value(QStringLiteral("to_ns")).toString().toLongLong();
        if(to<=from)continue;
        if(gap.value(QStringLiteral("kind")).toString().isEmpty())gap.insert(QStringLiteral("kind"),QStringLiteral("record_gap"));
        result.append(gap);
    }
    return result;
}

bool insideGap(const QJsonArray& gaps,qint64 time)
{
    for(const auto& value:gaps) {
        const auto gap=value.toObject();
        if(gap.value(QStringLiteral("from_ns")).toString().toLongLong()<time
            &&gap.value(QStringLiteral("to_ns")).toString().toLongLong()>time)return true;
    }
    return false;
}

struct PhysicalFrame {
    QString recordFile,session,source,channel;
    qint64 timeNs=0,sequence=0;
    quint64 segment=0;
};
struct PhysicalClock {
    QString epoch;
    QVector<qint64> cadence;
    qint64 lastTimeNs=0,thresholdNs=2000000000LL;
    quint64 segment=0;
    bool hasPacket=false;
};

struct PhysicalFrameCursor {
    qint64 throughNs=std::numeric_limits<qint64>::min(),lastSequence=0;
    bool scannedFuture=false;
    QHash<QString,PhysicalClock> clocks;
    QHash<QString,PhysicalFrame> latest;
};
using PhysicalFrameCursors = QHash<QString,PhysicalFrameCursor>;

bool physicalFrameEarlier(const PhysicalFrame& a,const PhysicalFrame& b)
{
    if(a.timeNs!=b.timeNs)return a.timeNs<b.timeNs;
    if(a.recordFile!=b.recordFile)return a.recordFile<b.recordFile;
    if(a.session!=b.session)return a.session<b.session;
    return a.sequence<b.sequence;
}

void reuseHydratedSourceBytes(const QJsonArray& previous,QJsonArray* current)
{
    if(!current||previous.isEmpty()||current->isEmpty())return;
    QHash<QString,QJsonObject> hydrated;
    for(const auto& value:previous) {
        const auto sample=value.toObject();
        if(sample.value(QStringLiteral("source_bytes_hydrated")).toBool())
            hydrated.insert(sampleIdentity(sample),sample);
    }
    for(qsizetype index=0;index<current->size();++index) {
        auto sample=current->at(index).toObject();
        const auto prior=hydrated.constFind(sampleIdentity(sample));
        if(prior==hydrated.cend())continue;
        sample.insert(QStringLiteral("source_hex"),prior->value(QStringLiteral("source_hex")));
        sample.insert(QStringLiteral("source_bytes_hydrated"),true);
        (*current)[index]=sample;
    }
}

bool rawBoundaryTableExists(QSqlDatabase& db)
{
    QSqlQuery query(db);
    query.prepare(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_boundary'"));
    if(!query.exec())HistorySql::fail(query.lastError().text());
    return query.next();
}

QHash<QString,PhysicalFrame> readPhysicalFrames(const QJsonArray& bounds,qint64 throughNs,
    const std::atomic_bool& cancel,qint64* packetsRead,PhysicalFrameCursors* cursors)
{
    QHash<QString,PhysicalFrame> latest;
    if(packetsRead)*packetsRead=0;
    for(const auto& value:bounds) {
        cancelled(cancel);
        const auto bound=value.toObject();
        const QString record=bound.value(QStringLiteral("record_file")).toString(
            bound.value(QStringLiteral("file")).toString());
        if(record.isEmpty())continue;
        const QString session=bound.value(QStringLiteral("session")).toString();
        const qint64 upper=bound.value(QStringLiteral("upper_sequence")).toString().toLongLong();
        HistoryRecordReader reader(record);
        const auto recording=reader.recordingMetadata();
        if(recording.sessionId!=session||recording.upperSequence<upper)
            fail(QStringLiteral("固定回放记录身份或读取上界已变化，请重新开始回放。"));
        auto cursor=cursors?cursors->value(record):PhysicalFrameCursor{};
        // A forward seek only introduces packets in the new time slice. A rollback
        // can leave later timestamps inside a scanned sequence prefix, so rebuild
        // that prefix when its future packets become eligible.
        if(throughNs<cursor.throughNs||cursor.scannedFuture)cursor=PhysicalFrameCursor{};
        const qint64 start=cursor.lastSequence?cursor.throughNs:recording.minReceiveNs;
        const auto range=reader.packetRange(start,throughNs,upper);
        const qint64 last=qMax(cursor.lastSequence,range.lastSequence);
        HistorySql::Connection database(record,true);
        const bool hasEpoch=rawBoundaryTableExists(database.db);
        QSqlQuery query(database.db);
        if(hasEpoch)
            query.prepare(QStringLiteral("SELECT p.seq,p.receive_ns,p.source,p.channel,b.epoch FROM packet p "
                "LEFT JOIN record_boundary b ON b.seq=p.seq WHERE p.seq>? AND p.seq<=? ORDER BY p.seq"));
        else
            query.prepare(QStringLiteral("SELECT seq,receive_ns,source,channel,NULL FROM packet WHERE seq>? AND seq<=? ORDER BY seq"));
        query.addBindValue(cursor.lastSequence);
        query.addBindValue(last);
        if(!query.exec())HistorySql::fail(query.lastError().text());
        while(query.next()) {
            cancelled(cancel);
            const qint64 sequence=query.value(0).toLongLong();
            const qint64 receiveNs=query.value(1).toLongLong();
            const QString source=query.value(2).toString(),channel=query.value(3).toString();
            const QString clockKey=streamKey(source,channel);
            const QString identity=streamKey(record,session,source,channel);
            auto& clock=cursor.clocks[clockKey];
            const bool epochEvent=!query.value(4).isNull();
            const QString epoch=epochEvent?query.value(4).toString():clock.epoch;
            bool split=clock.hasPacket&&epochEvent&&clock.epoch!=epoch;
            bool timeBreak=false;
            if(clock.hasPacket) {
                const qint64 delta=receiveNs-clock.lastTimeNs;
                timeBreak=delta<0||delta>clock.thresholdNs;
                split=split||timeBreak;
                if(!timeBreak&&delta>0&&clock.cadence.size()<64) {
                    clock.cadence.append(delta);
                    if(clock.cadence.size()==64) {
                        auto ordered=clock.cadence;std::sort(ordered.begin(),ordered.end());
                        clock.thresholdNs=qMax<qint64>(2000000000LL,ordered[32]*10);
                    }
                }
            }
            if(split)++clock.segment;
            if(epochEvent)clock.epoch=epoch;
            clock.lastTimeNs=receiveNs;clock.hasPacket=true;
            if(packetsRead)++*packetsRead;
            if(receiveNs>throughNs){cursor.scannedFuture=true;continue;}
            PhysicalFrame frame{record,session,source,channel,receiveNs,sequence,clock.segment};
            auto existing=cursor.latest.constFind(identity);
            if(existing==cursor.latest.cend()||physicalFrameEarlier(existing.value(),frame))cursor.latest.insert(identity,std::move(frame));
        }
        cursor.throughNs=throughNs;cursor.lastSequence=last;
        for(auto it=cursor.latest.cbegin();it!=cursor.latest.cend();++it)latest.insert(it.key(),it.value());
        if(cursors)cursors->insert(record,std::move(cursor));
    }
    return latest;
}

qint64 conservativePositionBytes(const HistoryReplayPosition& position)
{
    qint64 bytes=sizeof(position);
    const auto account=[&](const QJsonArray& values) {
        for(const auto& item:values)bytes+=qMax<qsizetype>(64,QJsonDocument(item.toObject()).toJson(QJsonDocument::Compact).size());
    };
    account(position.samples);account(position.traversedSamples);account(position.traversedGaps);
    bytes+=QJsonDocument(position.streamBoundaries).toJson(QJsonDocument::Compact).size();
    bytes+=QJsonDocument(position.lastFrameTimes).toJson(QJsonDocument::Compact).size();
    return bytes;
}

HistoryReplayPosition readPosition(const QString& replayFile,const QString& timeline,qint64 timeNs,
    const std::atomic_bool& cancel,std::optional<qint64> crossedFrom={},
    const ReplayDecodeState* replayState=nullptr,PhysicalFrameCursors* physicalCursors=nullptr)
{
    cancelled(cancel);
    const QJsonObject replay=replayManifest(replayFile);
    if(timeline!=QStringLiteral("接收时间")||replay.value(QStringLiteral("time_basis")).toString()!=QStringLiteral("receive"))
        fail(QStringLiteral("当前简化回放只支持接收时间时间线。"));
    const qint64 selectedFrom=replay.value(QStringLiteral("selected_from_ns")).toString().toLongLong();
    const qint64 selectedTo=replay.value(QStringLiteral("selected_to_ns")).toString().toLongLong();
    if(timeNs<selectedFrom||timeNs>selectedTo)fail(QStringLiteral("定位时间超出所选回放范围。"));
    const QString samplesFile=replay.value(QStringLiteral("samples_file")).toString();
    const QJsonObject sampleManifest=HistoryIndexedResult::manifest(samplesFile);
    validateStoreManifest(sampleManifest);
    if(sampleManifest.value(QStringLiteral("protocol_identity"))!=replay.value(QStringLiteral("protocol_identity"))
        ||sampleManifest.value(QStringLiteral("protocol_generation"))!=replay.value(QStringLiteral("protocol_generation"))
        ||sampleManifest.value(QStringLiteral("decoder_fingerprint"))!=replay.value(QStringLiteral("decode_fingerprint")))
        fail(QStringLiteral("回放描述与持久观测的协议身份不匹配。"));
    const qint64 manifestTo=sampleManifest.value(QStringLiteral("to_ns")).toString().toLongLong();
    if(timeNs>manifestTo)fail(QStringLiteral("当前回放样本范围尚未准备到定位时间；请先调用 ensureState。"));
    const qint64 stateLower=replay.value(QStringLiteral("state_lower_ns")).toString().toLongLong();
    const QStringList ids=manifestIds(sampleManifest);
    const QJsonArray bounds=replay.value(QStringLiteral("fixed_bounds")).toArray();
    QHash<QString,QJsonObject> latestSamples;
    QHash<QString,QJsonObject> latestValidSamples;
    QVector<QJsonObject> crossed;
    HistoryReplayPosition position;position.timeNs=timeNs;
    qint64 rowsRead=0,sampleSources=0;
    if(!sampleManifest.value(QStringLiteral("state_only")).toBool())
        SimpleHistory::visit(sampleManifest,ids,cancel,[&](const Observation& observation,const Variable& variable,
            const Domain& domain,const QJsonObject& source) {
            cancelled(cancel);++rowsRead;
            const auto typed=SimpleHistory::typedSample(observation,variable,domain,source);
            QJsonObject sample=replaySample(typed,observation.ordinal);
            const QString key=sampleKey(sample);
            auto prior=latestSamples.constFind(key);
            if(prior==latestSamples.cend()||earlier(prior.value(),sample))latestSamples.insert(key,sample);
            if(observation.quality==DataQuality::Valid) {
                auto valid=latestValidSamples.constFind(key);
                if(valid==latestValidSamples.cend()||earlier(valid.value(),sample))latestValidSamples.insert(key,sample);
            }
            if(crossedFrom&&sampleTime(sample)>*crossedFrom&&sampleTime(sample)<=timeNs)crossed.append(sample);
            return true;
        },stateLower,timeNs);

    qint64 rawPackets=0;
    const bool useReplayState=replayState
        &&replayState->protocolIdentity==replay.value(QStringLiteral("protocol_identity")).toString()
        &&replayState->protocolGeneration==replay.value(QStringLiteral("protocol_generation")).toString().toULongLong()
        &&replayState->decodeFingerprint==replay.value(QStringLiteral("decode_fingerprint")).toString()
        &&replayState->targetNs<=timeNs;
    if(useReplayState) {
        position.streamBoundaries=replayState->streamBoundaries;
        position.lastFrameTimes=replayState->lastFrameTimes;
        const auto mergeState=[&](const QVector<ReplayStateSample>& saved,bool validOnly) {
            for(const auto& item:saved) {
                if(item.observation.timeNs>timeNs)continue;
                const QJsonObject source{{QStringLiteral("record_file"),item.recordFile},
                    {QStringLiteral("session"),item.session},{QStringLiteral("source"),item.domain.source},
                    {QStringLiteral("channel"),item.domain.channel}};
                const auto sample=replaySample(SimpleHistory::typedSample(item.observation,item.variable,item.domain,source),item.observation.ordinal);
                const QString key=sampleKey(sample);
                auto& samples=validOnly?latestValidSamples:latestSamples;
                auto prior=samples.constFind(key);
                if(prior==samples.cend()||earlier(prior.value(),sample))samples.insert(key,sample);
            }
        };
        mergeState(replayState->latestSamples,false);
        mergeState(replayState->latestValidSamples,true);
    }
    // An observation-only window may reuse an older decoder seed. It supplies
    // previous values, while stream boundaries must describe the requested time.
    // Only a full state-only restore captured every physical stream. Ordinary
    // windows can combine a compact sidecar with another recording's raw repair.
    const bool completePhysicalSeed=useReplayState&&replayState->targetNs==timeNs
        &&sampleManifest.value(QStringLiteral("state_only")).toBool();
    if(!completePhysicalSeed) {
        position.streamBoundaries={};
        position.lastFrameTimes={};
        const auto physical=readPhysicalFrames(bounds,timeNs,cancel,&rawPackets,physicalCursors);
        for(auto it=physical.cbegin();it!=physical.cend();++it) {
            const auto& frame=it.value();
            position.streamBoundaries.insert(it.key(),boundaryValue(frame.session,frame.segment));
            position.lastFrameTimes.insert(it.key(),QString::number(frame.timeNs));
        }
    }

    for(auto it=latestSamples.begin();it!=latestSamples.end();) {
        const QString stream=streamKey(it.value());
        if(position.streamBoundaries.contains(stream)
            &&position.streamBoundaries.value(stream).toString()!=sampleBoundary(it.value())) {
            it=latestSamples.erase(it);continue;
        }
        const auto valid=latestValidSamples.constFind(it.key());
        const bool validMatches=valid!=latestValidSamples.cend()
            &&sampleBoundary(valid.value())==sampleBoundary(it.value())
            &&!earlier(it.value(),valid.value());
        it->insert(QStringLiteral("has_prior_valid_sample"),
            DataQuality(it->value(QStringLiteral("quality")).toInt())==DataQuality::Valid||validMatches);
        it->insert(QStringLiteral("last_valid_sample_ns"),QString::number(
            DataQuality(it->value(QStringLiteral("quality")).toInt())==DataQuality::Valid
                ?it->value(QStringLiteral("receive_ns")).toString().toLongLong()
                :validMatches?valid.value().value(QStringLiteral("receive_ns")).toString().toLongLong():0));
        ++it;
    }

    if(position.streamBoundaries.isEmpty()) {
        for(const auto& sample:latestSamples) {
            const QString stream=streamKey(sample);
            position.streamBoundaries.insert(stream,sampleBoundary(sample));
            const auto current=position.lastFrameTimes.value(stream).toString().toLongLong();
            const qint64 sampleReceive=sample.value(QStringLiteral("receive_ns")).toString().toLongLong();
            if(current==0||sampleReceive>current)position.lastFrameTimes.insert(stream,QString::number(sampleReceive));
        }
    }

    QVector<QJsonObject> orderedState;orderedState.reserve(latestSamples.size());
    for(const auto& sample:latestSamples)orderedState.append(sample);
    std::sort(orderedState.begin(),orderedState.end(),[](const auto& a,const auto& b){return earlier(a,b);});
    for(const auto& sample:orderedState)position.samples.append(sample);
    std::sort(crossed.begin(),crossed.end(),[](const auto& a,const auto& b){return earlier(a,b);});
    for(const auto& sample:crossed)position.traversedSamples.append(sample);

    bool recentPhysical=false;
    for(auto it=position.lastFrameTimes.begin();it!=position.lastFrameTimes.end();++it) {
        const qint64 frameTime=it.value().toString().toLongLong();
        if(frameTime<=timeNs&&timeNs-frameTime<=staleWindowNs)recentPhysical=true;
    }
    position.gap=!recentPhysical||insideGap(replay.value(QStringLiteral("gaps")).toArray(),timeNs);
    if(crossedFrom) {
        for(const auto& value:replay.value(QStringLiteral("gaps")).toArray()) {
            const auto gap=value.toObject();const qint64 from=gap.value(QStringLiteral("from_ns")).toString().toLongLong();
            const qint64 to=gap.value(QStringLiteral("to_ns")).toString().toLongLong();
            if(from>=timeNs||to<=*crossedFrom)continue;
            auto clipped=gap;clipped.insert(QStringLiteral("from_ns"),QString::number(qMax(from,*crossedFrom)));
            clipped.insert(QStringLiteral("to_ns"),QString::number(qMin(to,timeNs)));position.traversedGaps.append(clipped);
        }
    }
    position.samplesRead=rowsRead;
    position.diagnostics={{QStringLiteral("replay_scan_mode"),crossedFrom?QStringLiteral("forward_observation_range")
            :useReplayState?QStringLiteral("in_memory_state_and_window"):QStringLiteral("bounded_state_restore")},
        {QStringLiteral("observation_rows_scanned"),QString::number(rowsRead)},
        {QStringLiteral("raw_physical_packets_scanned"),QString::number(rawPackets)},
        {QStringLiteral("state_samples_merged"),useReplayState?replayState->latestSamples.size():0},
        {QStringLiteral("retained_state_samples"),position.samples.size()},
        {QStringLiteral("plot_observations_traversed"),position.traversedSamples.size()},
        {QStringLiteral("source_count"),sampleManifest.value(QStringLiteral("sources")).toArray().size()},
        {QStringLiteral("complete_sample_copy_cache"),false}};
    return position;
}

HistoryQueryRequest fullReplayQuery(const HistoryQueryRequest& source,qint64 from,qint64 to)
{
    HistoryQueryRequest request=source;
    request.fromNs=from;request.toNs=to;request.timeBasis=QStringLiteral("receive");
    request.ids.clear();request.allTelemetry=true;request.samplesOnly=true;request.prepareOnly=false;
    request.requireRuntimePayload=true;request.maxSamples=std::numeric_limits<qint64>::max();
    request.indexProjection=HistoryIndexProjection::RawSamples;
    request.imageQueryStrategy=HistoryImageQueryStrategy::Stable;
    request.useFixedBounds=true;
    return request;
}

QJsonObject updateReplayDescriptor(const QString& replayFile,const QString& samplesFile,
    const QJsonObject& previous,const QJsonObject& sampleManifest)
{
    QJsonObject updated=previous;
    updated.remove(QStringLiteral("state_only"));
    updated.insert(QStringLiteral("state_only"),false);
    updated.insert(QStringLiteral("samples_file"),samplesFile);
    updated.insert(QStringLiteral("sample_store"),sampleManifest.value(QStringLiteral("sample_store")));
    updated.insert(QStringLiteral("sample_from_ns"),sampleManifest.value(QStringLiteral("from_ns")));
    updated.insert(QStringLiteral("sample_to_ns"),sampleManifest.value(QStringLiteral("to_ns")));
    updated.insert(QStringLiteral("sources"),sampleManifest.value(QStringLiteral("sources")));
    updated.insert(QStringLiteral("bounds"),sampleManifest.value(QStringLiteral("bounds")));
    SimpleHistory::writeDescriptor(replayFile,updated);
    return updated;
}

void hydratePhysicalSourceBytes(QJsonArray& samples,
    const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation,
    const std::atomic_bool& cancel,const QSet<QString>* wantedIds=nullptr)
{
    if(samples.isEmpty())return;
    if(!protocol)fail(QStringLiteral("恢复遥测源字节需要当前协议。"));
    protocol->ensureCurrent(generation);

    struct Wanted {int row=0,logical=0;QString id,session,source,channel;};
    struct PacketGroup {QString file,session; qint64 sequence=0; QVector<Wanted> wanted;};
    QVector<PacketGroup> groups;
    QHash<QString,int> groupByIdentity;
    for(int row=0;row<samples.size();++row) {
        auto sample=samples.at(row).toObject();
        if(sample.value(QStringLiteral("source_bytes_hydrated")).toBool())continue;
        if(sample.value(QStringLiteral("source_hex")).toString().size()>0) {
            sample.insert(QStringLiteral("source_bytes_hydrated"),true);samples[row]=sample;continue;
        }
        if(wantedIds&&!wantedIds->isEmpty()&&!wantedIds->contains(sample.value(QStringLiteral("id")).toString())) {
            sample.insert(QStringLiteral("source_bytes_hydrated"),true);samples[row]=sample;continue;
        }
        const QString rawValue=sample.value(QStringLiteral("raw_value")).toString();
        if(rawValue.isEmpty()) {
            sample.insert(QStringLiteral("source_bytes_hydrated"),true);samples[row]=sample;continue;
        }
        const QString requestedFile=sample.value(QStringLiteral("record_file")).toString();
        if(requestedFile.isEmpty())fail(QStringLiteral("回放样本缺少原始记录路径，不能恢复物理源字节。"));
        const QString file=requestedFile;
        const qint64 sequence=sample.value(QStringLiteral("sequence")).toString().toLongLong();
        const QString session=sample.value(QStringLiteral("session")).toString();
        const QString groupKey=file+QChar(31)+QString::number(sequence);
        int groupIndex=groupByIdentity.value(groupKey,-1);
        if(groupIndex<0) {
            groupIndex=groups.size();groupByIdentity.insert(groupKey,groupIndex);
            groups.append(PacketGroup{file,session,sequence,{}});
        }
        if(groups[groupIndex].session!=session)
            fail(QStringLiteral("同一原始文件/序号对应了不同session，拒绝恢复源字节。"));
        groups[groupIndex].wanted.append({row,sample.value(QStringLiteral("logical_frame")).toInt(),
            sample.value(QStringLiteral("id")).toString(),session,
            sample.value(QStringLiteral("source")).toString(),sample.value(QStringLiteral("channel")).toString()});
    }
    if(groups.isEmpty())return;

    QVector<TelemetryDefinition> definitions;QJsonObject metadata;
    protocol->configure(generation,[&](const auto& current,const auto& currentMetadata) {
        definitions=current;metadata=currentMetadata;
    });
    QVector<int> indices;indices.reserve(definitions.size());
    QHash<QString,int> indexById;
    for(int index=0;index<definitions.size();++index) {
        indices.append(index);indexById.insert(definitions.at(index).id,index);
    }
    LegacyFrameDecoder mainDecoder,dynamicsDecoder;
    QHash<QString, LegacyFrameDecoder> channelDecoders;
    QString mainError,dynamicsError;
    const bool mainConfigured=mainDecoder.configure(definitions,indices,
        metadata.value(QStringLiteral("telemetryModel")).toObject(),&mainError);
    const bool dynamicsConfigured=dynamicsDecoder.configure(definitions,indices,
        metadata.value(QStringLiteral("telemetryModel")).toObject(),&dynamicsError);
    if(!mainConfigured&&mainError!=QStringLiteral("协议中没有可解码的物理遥测定义。"))fail(mainError);
    if(!dynamicsConfigured&&dynamicsError!=QStringLiteral("协议中没有可解码的物理遥测定义。"))fail(dynamicsError);

    std::map<QString,std::unique_ptr<HistoryRecordReader>> readers;
    for(const auto& group:groups) {
        cancelled(cancel);
        auto reader=readers.find(group.file);
        if(reader==readers.end())reader=readers.emplace(group.file,
            std::make_unique<HistoryRecordReader>(group.file)).first;
        if(reader->second->sessionId()!=group.session)
            fail(QStringLiteral("回放原始记录session不匹配。"));
        const RawHistoryPacket packet=reader->second->rawPacket(group.sequence);
        QSet<int> wantedLogical;QHash<int,QSet<QString>> wantedIds;
        for(const auto& item:group.wanted) {
            if(packet.source!=item.source||packet.channel!=item.channel)
                fail(QStringLiteral("回放样本source/channel与对应原始报文不匹配。"));
            wantedLogical.insert(item.logical);wantedIds[item.logical].insert(item.id);
        }
        QHash<int,QHash<QString,QByteArray>> physicalBytes;
        QHash<int,QSet<QString>> foundIds;
        const bool physicalDynamics = HistoryChannelIdentity::isDynamics(packet.channel);
        QString physicalChannelId;
        QStringList physicalSources;
        const bool sourceBound = HistoryChannelIdentity::parse(
            packet.channel, &physicalChannelId, &physicalSources)
            && !physicalSources.isEmpty();
        const LegacyFrameDecoder* physicalDecoder = physicalDynamics
            ? (dynamicsConfigured ? &dynamicsDecoder : nullptr)
            : (mainConfigured ? &mainDecoder : nullptr);
        if (sourceBound) {
            auto scoped = channelDecoders.find(packet.channel);
            if (scoped == channelDecoders.end()) {
                scoped = channelDecoders.insert(packet.channel, LegacyFrameDecoder{});
                QString error;
                if (!HistoryDecodePlan::configureChannelDecoder(
                        &scoped.value(), definitions, metadata, packet.channel, &error))
                    fail(error);
            }
            physicalDecoder = &scoped.value();
        }
        int logicalOrdinal=0;
        routeTelemetryDatagram(packet.raw,physicalDynamics,physicalDecoder ? physicalDecoder->datagramFraming() : ProtocolDatagramFraming{},
            [&](const QByteArray& frame,bool logicalDynamics,bool canonical,bool report) {
                Q_UNUSED(report);
                const int ordinal=++logicalOrdinal;
                const LegacyFrameDecoder* decoder=!sourceBound&&logicalDynamics&&dynamicsConfigured
                    ?&dynamicsDecoder:physicalDecoder;
                if(!decoder)return false;
                TelemetryBatch decoded;QString error;
                const bool accepted=decoder->decodePacket(frame,packet.receiveNs,&decoded,&error,canonical);
                if(!accepted)return false;
                if(!wantedLogical.contains(ordinal))return true;
                const auto idsForFrame=wantedIds.value(ordinal);
                for(const auto& update:decoded.updates) {
                    if(update.telemetryIndex<0||update.telemetryIndex>=definitions.size())continue;
                    const QString id=definitions.at(update.telemetryIndex).id;
                    if(!idsForFrame.contains(id))continue;
                    physicalBytes[ordinal].insert(id,update.sourceRawBytes);
                    foundIds[ordinal].insert(id);
                }
                return true;
            });

        for(const auto& item:group.wanted) {
            if(!foundIds.value(item.logical).contains(item.id))
                fail(QStringLiteral("当前协议在原始逻辑帧 %1 中没有恢复出遥测 %2 的物理源字节。")
                    .arg(item.logical).arg(item.id));
            auto sample=samples.at(item.row).toObject();
            sample.insert(QStringLiteral("source_hex"),QString::fromLatin1(
                physicalBytes.value(item.logical).value(item.id).toHex()));
            sample.insert(QStringLiteral("source_bytes_hydrated"),true);
            samples[item.row]=sample;
        }
    }
    protocol->ensureCurrent(generation);
}
} // namespace

qint64 HistoryReplay::baselineStart(qint64 timeNs)
{
    return timeNs<std::numeric_limits<qint64>::min()+staleWindowNs
        ?std::numeric_limits<qint64>::min():timeNs-staleWindowNs;
}

HistoryQueryRequest HistoryReplay::initialRequest(const HistoryQueryRequest& fixedRequest)
{
    validateRequestProtocol(fixedRequest);
    HistoryQueryRequest base=fixedRequest;
    if(base.fixedBounds.isEmpty()) {
        base.useFixedBounds=false;
        base.fixedBounds=HistoryQuery::captureRecordingBounds(base);
    }
    if(base.fixedBounds.isEmpty())fail(QStringLiteral("所选回放范围没有可读取的原始记录。"));
    base.useFixedBounds=true;
    HistoryQueryRequest request=fullReplayQuery(base,base.fromNs,base.fromNs);
    request.fixedBounds=base.fixedBounds;
    return request;
}

QJsonObject HistoryReplay::prepareInitial(const HistoryQueryRequest& fixedRequest,
    const QString& samplesFile,const std::atomic_bool& cancel,
    std::shared_ptr<VtmHistory::ReplayDecodeState>* initialState,
    const std::function<void(const QJsonObject&)>& progress)
{
    validateRequestProtocol(fixedRequest);cancelled(cancel);
    HistoryQueryRequest request=initialRequest(fixedRequest);
    if(request.fixedBounds.isEmpty())fail(QStringLiteral("所选回放范围没有可读取的原始记录。"));
    request.useFixedBounds=true;
    QJsonObject result=SimpleHistory::restoreReplayState(request,samplesFile,cancel,initialState,progress);
    cancelled(cancel);fixedRequest.currentProtocol->ensureCurrent(fixedRequest.protocolGeneration);
    if(result.value(QStringLiteral("state")).toString()!=QStringLiteral("COMPLETED"))
        fail(QStringLiteral("回放起点状态恢复未完成。"));
    result.insert(QStringLiteral("initial_state_recovery_ms"),result.value(QStringLiteral("observation_prepare_ms")));
    result.insert(QStringLiteral("replay_state_source"),QStringLiteral("bounded_state_restore"));
    result.insert(QStringLiteral("persistent_checkpoint_written"),false);
    result.insert(QStringLiteral("_fixed_bounds"),request.fixedBounds);
    return result;
}

QJsonObject HistoryReplay::build(const QString& samplesFile,const QString& replayFile,
    const QString& timeBasis,const std::atomic_bool& cancel,const QJsonArray& recordedGaps,
    std::optional<qint64> selectedFrom,std::optional<qint64> selectedTo,const QJsonArray& fixedBounds)
{
    cancelled(cancel);
    if(timeBasis!=QStringLiteral("receive"))fail(QStringLiteral("当前简化回放只支持接收时间。"));
    const QJsonObject samples=HistoryIndexedResult::manifest(samplesFile);validateStoreManifest(samples);
    const qint64 first=selectedFrom.value_or(samples.value(QStringLiteral("from_ns")).toString().toLongLong());
    const qint64 last=selectedTo.value_or(samples.value(QStringLiteral("to_ns")).toString().toLongLong());
    if(first>last)fail(QStringLiteral("回放时间范围无效。"));
    const QJsonArray bounds=normalizedBounds(samples,fixedBounds);
    const qint64 lower=qMin(samples.value(QStringLiteral("from_ns")).toString().toLongLong(),first);
    const QJsonArray gaps=selectReceiveGaps(recordedGaps);
    QJsonArray timelines{QJsonObject{{QStringLiteral("id"),QStringLiteral("接收时间")},
        {QStringLiteral("first_ns"),QString::number(first)},{QStringLiteral("last_ns"),QString::number(last)},
        {QStringLiteral("gaps"),gaps}}};
    QJsonObject replay{{QStringLiteral("replay_store"),QStringLiteral("observation-replay-v1")},
        {QStringLiteral("samples_file"),QFileInfo(samplesFile).absoluteFilePath()},
        {QStringLiteral("sample_store"),samples.value(QStringLiteral("sample_store"))},
        {QStringLiteral("time_basis"),timeBasis},
        {QStringLiteral("selected_from_ns"),QString::number(first)},
        {QStringLiteral("selected_to_ns"),QString::number(last)},
        {QStringLiteral("state_lower_ns"),QString::number(lower)},
        {QStringLiteral("protocol_identity"),samples.value(QStringLiteral("protocol_identity"))},
        {QStringLiteral("protocol_generation"),samples.value(QStringLiteral("protocol_generation"))},
        {QStringLiteral("decode_fingerprint"),samples.value(QStringLiteral("decoder_fingerprint"))},
        {QStringLiteral("ids"),samples.value(QStringLiteral("ids"))},
        {QStringLiteral("definitions"),samples.value(QStringLiteral("definitions"))},
        {QStringLiteral("sources"),samples.value(QStringLiteral("sources"))},
        {QStringLiteral("bounds"),bounds},{QStringLiteral("fixed_bounds"),bounds},
        {QStringLiteral("gaps"),gaps},{QStringLiteral("timelines"),timelines},
        {QStringLiteral("persistent_checkpoint_store"),false}};
    SimpleHistory::writeDescriptor(replayFile,replay);
    return {{QStringLiteral("state"),QStringLiteral("COMPLETED")},
        {QStringLiteral("timelines"),timelines},
        {QStringLiteral("samples"),QStringLiteral("按需从持久观测层读取")},
        {QStringLiteral("missing_time"),QStringLiteral("0")},
        {QStringLiteral("gap_threshold_ns"),QString::number(staleWindowNs)},
        {QStringLiteral("sample_json_copies"),QStringLiteral("0")},
        {QStringLiteral("persistent_sample_copy"),false},
        {QStringLiteral("persistent_checkpoint_count"),0},
        {QStringLiteral("state_lower_ns"),QString::number(lower)}};
}

QJsonObject HistoryReplay::ensureWindow(const HistoryQueryRequest& fixedRequest,
    const QString& samplesFile,const QString& replayFile,qint64 fromNs,qint64 toNs,
    const std::atomic_bool& cancel,bool allowPreparation,HistoryQueryPlanCache* reusablePlan,
    const std::function<void(const QJsonObject&)>& diagnosticProgress,
    VtmHistory::ReplayDecodeState* replayState)
{
    cancelled(cancel);validateRequestProtocol(fixedRequest);
    if(fromNs>toNs)fail(QStringLiteral("回放样本时间窗无效。"));
    QJsonObject replay=replayManifest(replayFile);
    validateRequestProtocol(fixedRequest,&replay);
    if(fromNs<replay.value(QStringLiteral("state_lower_ns")).toString().toLongLong())
        fail(QStringLiteral("回放窗口早于已固定的原始历史范围。"));
    const qint64 requestedFromNs=fromNs;
    if(replayState&&replayState->targetNs>=fromNs&&replayState->targetNs<toNs
        &&replayState->targetNs<std::numeric_limits<qint64>::max())
        fromNs=replayState->targetNs+1; // Seed state is separate from complete sample coverage.
    const QJsonObject currentSamples=HistoryIndexedResult::manifest(samplesFile);
    validateStoreManifest(currentSamples);
    validateSampleProtocol(fixedRequest,currentSamples);
    const qint64 preparedTo=currentSamples.value(QStringLiteral("to_ns")).toString().toLongLong();
    const qint64 preparedFrom=currentSamples.value(QStringLiteral("from_ns")).toString().toLongLong();
    const bool stateOnly=currentSamples.value(QStringLiteral("state_only")).toBool();
    if(stateOnly&&requestedFromNs==preparedFrom&&toNs==preparedTo)
        return {{QStringLiteral("state"),QStringLiteral("COMPLETED")},
            {QStringLiteral("coverage_hit"),false},{QStringLiteral("state_only_seed_hit"),true},
            {QStringLiteral("sample_store"),currentSamples.value(QStringLiteral("sample_store"))},
            {QStringLiteral("from_ns"),QString::number(fromNs)},{QStringLiteral("to_ns"),QString::number(toNs)},
            {QStringLiteral("raw_packets_read"),QStringLiteral("0")},{QStringLiteral("query_preparations"),0}};
    const bool ready=!stateOnly&&preparedFrom<=fromNs&&preparedTo>=toNs;
    if(ready) {
        updateReplayDescriptor(replayFile,samplesFile,replay,currentSamples);
        return {{QStringLiteral("state"),QStringLiteral("COMPLETED")},
            {QStringLiteral("coverage_hit"),true},{QStringLiteral("sample_store"),currentSamples.value(QStringLiteral("sample_store"))},
            {QStringLiteral("from_ns"),QString::number(fromNs)},{QStringLiteral("to_ns"),QString::number(toNs)},
            {QStringLiteral("raw_packets_read"),QStringLiteral("0")},{QStringLiteral("query_preparations"),0}};
    }
    if(!allowPreparation)return {{QStringLiteral("state"),QStringLiteral("INCOMPLETE")},
        {QStringLiteral("coverage_hit"),false},{QStringLiteral("reason"),QStringLiteral("requested_window_not_prepared")},
        {QStringLiteral("from_ns"),QString::number(fromNs)},{QStringLiteral("to_ns"),QString::number(toNs)}};
    const qint64 lower=fromNs;
    HistoryQueryRequest request=fullReplayQuery(fixedRequest,fromNs,toNs);
    request.fixedBounds=replay.value(QStringLiteral("fixed_bounds")).toArray();request.useFixedBounds=true;
    request.replayPlanCache=fixedRequest.replayPlanCache;
    if(diagnosticProgress)diagnosticProgress({{QStringLiteral("phase"),QStringLiteral("prepare_observations")},
        {QStringLiteral("from_ns"),QString::number(lower)},{QStringLiteral("to_ns"),QString::number(request.toNs)}});
    Q_UNUSED(reusablePlan);
    QJsonObject prepared=SimpleHistory::run(request,samplesFile,cancel,{},diagnosticProgress,{}, {},replayState);
    cancelled(cancel);fixedRequest.currentProtocol->ensureCurrent(fixedRequest.protocolGeneration);
    if(prepared.value(QStringLiteral("state")).toString()!=QStringLiteral("COMPLETED"))
        fail(QStringLiteral("回放窗口的完整观测准备未完成。"));
    const QJsonObject refreshed=HistoryIndexedResult::manifest(samplesFile);
    validateStoreManifest(refreshed);
    validateSampleProtocol(fixedRequest,refreshed);
    updateReplayDescriptor(replayFile,samplesFile,replay,refreshed);
    return {{QStringLiteral("state"),QStringLiteral("COMPLETED")},
        {QStringLiteral("coverage_hit"),false},{QStringLiteral("sample_store"),refreshed.value(QStringLiteral("sample_store"))},
        {QStringLiteral("from_ns"),QString::number(fromNs)},{QStringLiteral("to_ns"),QString::number(toNs)},
        {QStringLiteral("query_preparations"),1},{QStringLiteral("raw_packets_read"),prepared.value(QStringLiteral("raw_packets_read"))},
        {QStringLiteral("observation_prepare_ms"),prepared.value(QStringLiteral("observation_prepare_ms"))}};
}

QJsonObject HistoryReplay::ensureState(const HistoryQueryRequest& fixedRequest,
    const QString& samplesFile,const QString& replayFile,qint64 targetNs,
    const std::atomic_bool& cancel,const std::function<void(const QString&)>& stageObserver,
    VtmHistory::ReplayDecodeState* replayState)
{
    cancelled(cancel);validateRequestProtocol(fixedRequest);
    if(targetNs<fixedRequest.fromNs||targetNs>fixedRequest.toNs)
        fail(QStringLiteral("回放目标时间超出所选窗口。"));
    if(stageObserver)stageObserver(QStringLiteral("ensure_observation_coverage"));
    const bool stateScopeCovered=[&](){
        if(fixedRequest.stateIds.isEmpty()||!replayState)return true;
        for(const auto& id:fixedRequest.stateIds)
            if(!replayState->variableIds.contains(id))return false;
        return true;
    }();
    const bool replayStateCompatible=replayState
        &&replayState->protocolIdentity==fixedRequest.currentProtocol->identity()
        &&replayState->protocolGeneration==fixedRequest.protocolGeneration
        &&replayState->decodeFingerprint==fixedRequest.currentProtocol->decodeFingerprint(fixedRequest.protocolGeneration)
        &&stateScopeCovered;
    QJsonObject result;
    if(replayStateCompatible&&replayState->targetNs==targetNs) {
        result={{QStringLiteral("state"),QStringLiteral("COMPLETED")},
            {QStringLiteral("state_only_seed_hit"),true},{QStringLiteral("coverage_hit"),false},
            {QStringLiteral("raw_packets_read"),QStringLiteral("0")}};
    } else if(replayStateCompatible&&replayState->targetNs>targetNs) {
        // Backward seeks need state at the earlier target. Recover it into a
        // disposable descriptor; never replace the complete-window manifest.
        QTemporaryFile temporary(QFileInfo(samplesFile).dir().filePath(QStringLiteral("replay-state-XXXXXX.sqlite")));
        if(!temporary.open())fail(QStringLiteral("无法创建临时回放状态描述。"));
        const QString temporaryDescriptor=temporary.fileName();temporary.close();
        auto request=fullReplayQuery(fixedRequest,targetNs,targetNs);
        request.fixedBounds=replayManifest(replayFile).value(QStringLiteral("fixed_bounds")).toArray();request.useFixedBounds=true;
        std::shared_ptr<VtmHistory::ReplayDecodeState> restored;
        try {
            result=SimpleHistory::restoreReplayState(request,temporaryDescriptor,cancel,&restored,
                [&](const QJsonObject& progress){if(stageObserver)stageObserver(progress.value(QStringLiteral("phase")).toString());});
        } catch(...) {QFile::remove(temporaryDescriptor);throw;}
        QFile::remove(temporaryDescriptor);
        if(!restored)fail(QStringLiteral("未恢复较早的回放状态。"));
        *replayState=std::move(*restored);
        result.insert(QStringLiteral("backward_state_restore"),true);
    } else {
        const qint64 lower=replayStateCompatible?replayState->targetNs:
            replayManifest(replayFile).value(QStringLiteral("state_lower_ns")).toString().toLongLong();
        result=ensureWindow(fixedRequest,samplesFile,replayFile,lower,targetNs,cancel,true,
            fixedRequest.replayPlanCache.get(),
            [&](const QJsonObject& status){if(stageObserver)stageObserver(status.value(QStringLiteral("phase")).toString());},
            replayState);
    }
    fixedRequest.currentProtocol->ensureCurrent(fixedRequest.protocolGeneration);
    if(result.value(QStringLiteral("state")).toString()!=QStringLiteral("COMPLETED"))
        fail(QStringLiteral("回放目标状态准备未完成。"));
    QJsonObject output=result;output.insert(QStringLiteral("target_state_restored_from_observations"),true);
    output.insert(QStringLiteral("persistent_checkpoint_written"),false);return output;
}

QJsonObject HistoryReplay::prepareInterval(const HistoryQueryRequest& fixedRequest,
    const QString& samplesFile,const QString& replayFile,const std::atomic_bool& cancel,
    const std::function<void(const QJsonObject&)>& diagnosticProgress,HistoryQueryPlanCache* reusablePlan)
{
    validateRequestProtocol(fixedRequest);
    if(fixedRequest.fromNs>fixedRequest.toNs)fail(QStringLiteral("回放区间无效。"));
    auto request=fixedRequest;if(reusablePlan)request.replayPlanCache=std::make_shared<HistoryQueryPlanCache>(*reusablePlan);
    const auto replay=replayManifest(replayFile);
    const auto output=ensureWindow(request,samplesFile,replayFile,
        replay.value(QStringLiteral("state_lower_ns")).toString().toLongLong(),fixedRequest.toNs,
        cancel,true,reusablePlan,diagnosticProgress);
    fixedRequest.currentProtocol->ensureCurrent(fixedRequest.protocolGeneration);
    if(output.value(QStringLiteral("state")).toString()!=QStringLiteral("COMPLETED"))
        fail(QStringLiteral("回放区间样本尚未完整准备。"));
    QJsonObject result=output;result.insert(QStringLiteral("interval_state_ready"),true);
    result.insert(QStringLiteral("interval_from_ns"),QString::number(fixedRequest.fromNs));
    result.insert(QStringLiteral("interval_to_ns"),QString::number(fixedRequest.toNs));
    result.insert(QStringLiteral("runtime_payload_verified"),true);
    result.insert(QStringLiteral("persistent_checkpoint_written"),false);
    if(diagnosticProgress)diagnosticProgress({{QStringLiteral("phase"),QStringLiteral("complete")},
        {QStringLiteral("interval_state_ready"),true},{QStringLiteral("from_ns"),QString::number(fixedRequest.fromNs)},
        {QStringLiteral("to_ns"),QString::number(fixedRequest.toNs)}});
    return result;
}

QJsonObject HistoryReplay::prepareCheckpoint(const HistoryQueryRequest& fixedRequest,qint64 targetNs,
    const std::atomic_bool& cancel,const std::function<void(const QString&)>& stageObserver)
{
    cancelled(cancel);validateRequestProtocol(fixedRequest);
    if(targetNs<fixedRequest.fromNs||targetNs>fixedRequest.toNs)
        fail(QStringLiteral("回放检查点目标超出所选窗口。"));
    if(stageObserver)stageObserver(QStringLiteral("persistent_checkpoints_disabled"));
    return {{QStringLiteral("state"),QStringLiteral("NOT_REQUIRED")},
        {QStringLiteral("checkpoint_eligible"),false},{QStringLiteral("checkpoint_target_ns"),QString::number(targetNs)},
        {QStringLiteral("reason"),QStringLiteral("state is reconstructed from complete persistent observations; no checkpoint copy is written")},
        {QStringLiteral("persistent_checkpoint_written"),false}};
}

HistoryReplayPosition HistoryReplay::seek(const QString& replayFile,const QString& timeline,
    qint64 timeNs,const std::atomic_bool& cancel,const VtmHistory::ReplayDecodeState* initialState)
{
    return readPosition(replayFile,timeline,timeNs,cancel,{},initialState);
}

HistoryReplayPosition HistoryReplay::advance(const QString& replayFile,const QString& timeline,
    qint64 currentNs,qint64 nextNs,const std::atomic_bool& cancel,
    const VtmHistory::ReplayDecodeState* initialState)
{
    if(nextNs<currentNs) {
        auto result=seek(replayFile,timeline,nextNs,cancel,initialState);result.moveIntent=QStringLiteral("StepBackward");return result;
    }
    auto result=readPosition(replayFile,timeline,nextNs,cancel,currentNs,initialState);
    result.incremental=true;result.moveIntent=QStringLiteral("Playback");return result;
}

struct HistoryReplayCursor::State {
    HistoryQueryRequest request;
    QString samplesFile,replayFile,timeline;
    HistoryReplayPosition current;
    std::shared_ptr<VtmHistory::ReplayDecodeState> replayState;
    PhysicalFrameCursors physicalCursors;
    bool positioned=false;
    qint64 currentNs=0,budget=defaultReplayMemoryBytes,moveCount=0,seekCount=0,advanceCount=0;
    qint64 peakBytes=0,rowsRead=0,traversed=0;
    QSet<QString> plotTelemetryIds;
    std::function<void(const QString&)> stageObserver;
    QString lastPrefetchReason=QStringLiteral("disabled_without_snapshot_cache");
};

HistoryReplayCursor::HistoryReplayCursor(HistoryQueryRequest request,QString samplesFile,QString replayFile,
    std::shared_ptr<VtmHistory::ReplayDecodeState> initialState)
    :state_(std::make_unique<State>())
{
    state_->request=std::move(request);state_->samplesFile=std::move(samplesFile);state_->replayFile=std::move(replayFile);
    // The caller's capture selection is the state scope until a narrower plot
    // selection arrives through setPlotTelemetryIds().
    if(state_->request.stateIds.isEmpty())state_->request.stateIds=state_->request.ids;
    state_->replayState=std::move(initialState);
}
HistoryReplayCursor::~HistoryReplayCursor()=default;

void HistoryReplayCursor::setPlotTelemetryIds(const QSet<QString>& ids)
{ state_->plotTelemetryIds=ids;state_->request.stateIds=QStringList(ids.cbegin(),ids.cend()); }

void HistoryReplayCursor::setStageObserver(std::function<void(const QString&)> observer)
{ state_->stageObserver=std::move(observer); }

void HistoryReplayCursor::setWorkingSetBudget(qint64 bytes)
{
    if(bytes<4096)fail(QStringLiteral("回放内存额度必须至少为 4096 字节。"));
    if(state_->positioned&&conservativePositionBytes(state_->current)>bytes)
        fail(QStringLiteral("现有回放状态超过指定内存额度。"));
    state_->budget=bytes;
}

HistoryReplayPosition HistoryReplayCursor::seek(const QString& timeline,qint64 timeNs,
    const std::atomic_bool& cancel)
{
    auto& state=*state_;cancelled(cancel);validateRequestProtocol(state.request);
    if(timeNs<state.request.fromNs||timeNs>state.request.toNs)
        fail(QStringLiteral("定位时间超出所选回放范围。"));
    const QJsonObject replay=replayManifest(state.replayFile);
    validateRequestProtocol(state.request,&replay);
    const qint64 lower=replay.value(QStringLiteral("state_lower_ns")).toString().toLongLong();
    HistoryReplay::ensureState(state.request,state.samplesFile,state.replayFile,timeNs,cancel,state.stageObserver,state.replayState.get());
    auto result=readPosition(state.replayFile,timeline,timeNs,cancel,{},state.replayState.get(),&state.physicalCursors);
    state.request.currentProtocol->ensureCurrent(state.request.protocolGeneration);
    reuseHydratedSourceBytes(state.current.samples,&result.samples);
    hydratePhysicalSourceBytes(result.samples,state.request.currentProtocol,state.request.protocolGeneration,cancel,&state.plotTelemetryIds);
    result.incremental=false;result.moveIntent=QStringLiteral("Jump");
    const qint64 bytes=conservativePositionBytes(result);
    if(bytes>state.budget)fail(QStringLiteral("回放当前状态超过内存额度；未提交定位结果。"));
    result.diagnostics.insert(QStringLiteral("cursor_state_bytes"),QString::number(bytes));
    result.diagnostics.insert(QStringLiteral("state_lower_ns"),QString::number(lower));
    state.current=result;state.current.traversedSamples={};state.current.traversedGaps={};
    state.current.diagnostics={};state.currentNs=timeNs;state.timeline=timeline;state.positioned=true;
    state.peakBytes=qMax(state.peakBytes,bytes);state.rowsRead+=result.samplesRead;++state.seekCount;
    return result;
}

HistoryReplayPosition HistoryReplayCursor::advance(qint64 timeNs,const std::atomic_bool& cancel)
{
    auto& state=*state_;cancelled(cancel);
    if(!state.positioned)return seek(QStringLiteral("接收时间"),timeNs,cancel);
    return move(state.timeline,timeNs,timeNs<state.currentNs?HistoryReplayMoveIntent::StepBackward:
        HistoryReplayMoveIntent::Playback,cancel);
}

HistoryReplayPosition HistoryReplayCursor::move(const QString& timeline,qint64 timeNs,
    HistoryReplayMoveIntent intent,const std::atomic_bool& cancel)
{
    auto& state=*state_;cancelled(cancel);validateRequestProtocol(state.request);
    if(!state.positioned||timeline!=state.timeline||timeNs<state.currentNs
        ||intent==HistoryReplayMoveIntent::Jump||intent==HistoryReplayMoveIntent::StepBackward)
        return seek(timeline,timeNs,cancel);
    HistoryReplay::ensureWindow(state.request,state.samplesFile,state.replayFile,state.currentNs,timeNs,cancel,true,
        state.request.replayPlanCache.get(),{},state.replayState.get());
    auto result=readPosition(state.replayFile,timeline,timeNs,cancel,state.currentNs,state.replayState.get(),&state.physicalCursors);
    state.request.currentProtocol->ensureCurrent(state.request.protocolGeneration);
    reuseHydratedSourceBytes(state.current.samples,&result.samples);
    hydratePhysicalSourceBytes(result.samples,state.request.currentProtocol,state.request.protocolGeneration,cancel,&state.plotTelemetryIds);
    for(auto it=result.streamBoundaries.begin();it!=result.streamBoundaries.end();++it)
        if(state.current.streamBoundaries.contains(it.key())
            &&state.current.streamBoundaries.value(it.key())!=it.value())result.resetStreams.insert(it.key());
    result.incremental=true;
    result.moveIntent=intent==HistoryReplayMoveIntent::StepForward?QStringLiteral("StepForward"):QStringLiteral("Playback");
    if(!state.plotTelemetryIds.isEmpty()) {
        QJsonArray filtered;
        for(const auto& value:result.traversedSamples)
            if(state.plotTelemetryIds.contains(value.toObject().value(QStringLiteral("id")).toString()))filtered.append(value);
        result.traversedSamples=filtered;
    }
    const qint64 bytes=conservativePositionBytes(result);
    if(bytes>state.budget)fail(QStringLiteral("回放推进的状态和真实观测超过内存额度；当前位置保持不变。"));
    result.diagnostics.insert(QStringLiteral("cursor_state_bytes"),QString::number(bytes));
    result.diagnostics.insert(QStringLiteral("cursor_forward_incremental"),true);
    state.current=result;state.current.traversedSamples={};state.current.traversedGaps={};state.current.diagnostics={};
    state.currentNs=timeNs;state.peakBytes=qMax(state.peakBytes,bytes);state.rowsRead+=result.samplesRead;
    state.traversed+=result.traversedSamples.size();++state.advanceCount;++state.moveCount;
    return result;
}

HistoryReplayPosition HistoryReplayCursor::moveBlock(const QString& timeline,qint64 timeNs,
    HistoryReplayMoveIntent intent,const std::atomic_bool& cancel)
{ return move(timeline,timeNs,intent,cancel); }

void HistoryReplayCursor::prefetch(const std::atomic_bool& cancel,bool coveredOnly,
    const std::function<void(qint64,qint64)>& rangeReady)
{
    cancelled(cancel);Q_UNUSED(coveredOnly);Q_UNUSED(rangeReady);
    state_->lastPrefetchReason=QStringLiteral("disabled_no_persistent_snapshot_or_window_cache");
}

QJsonObject HistoryReplayCursor::diagnostics() const
{
    const auto& state=*state_;
    return {{QStringLiteral("current_time_ns"),QString::number(state.currentNs)},
        {QStringLiteral("positioned"),state.positioned},{QStringLiteral("working_set_budget_bytes"),QString::number(state.budget)},
        {QStringLiteral("current_state_bytes"),QString::number(state.positioned?conservativePositionBytes(state.current):0)},
        {QStringLiteral("working_set_peak_bytes"),QString::number(state.peakBytes)},
        {QStringLiteral("observation_rows_read"),QString::number(state.rowsRead)},
        {QStringLiteral("traversed_observations"),QString::number(state.traversed)},
        {QStringLiteral("seek_count"),QString::number(state.seekCount)},
        {QStringLiteral("forward_advance_count"),QString::number(state.advanceCount)},
        {QStringLiteral("move_count"),QString::number(state.moveCount)},
        {QStringLiteral("cached_window_count"),0},
        {QStringLiteral("persistent_sample_copy"),false},
        {QStringLiteral("persistent_checkpoint_count"),0},
        {QStringLiteral("prefetch_status"),state.lastPrefetchReason}};
}

QString ReplayTelemetryStore::referenceForSample(const QJsonObject& sample)
{ return sample.value(QStringLiteral("id")).toString(); }

void ReplayTelemetryStore::setProtocol(const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation)
{
    if(!protocol)fail(QStringLiteral("请先加载遥测协议。"));
    protocol->configure(generation,[this](const auto& definitions,const QJsonObject& metadata) {
        canonicalRawIndices_.clear();
        const auto model=metadata.value(QStringLiteral("telemetryModel")).toObject();QSet<QString> templates;
        for(const auto& value:model.value(QStringLiteral("templates")).toArray())
            templates.insert(value.toObject().value(QStringLiteral("id")).toString());
        for(const auto& value:model.value(QStringLiteral("packets")).toArray()) {
            const auto packet=value.toObject();
            if(!templates.contains(packet.value(QStringLiteral("templateId")).toString()))continue;
            const auto owners=packet.value(QStringLiteral("protocolSetSourceIds")).toArray();
            for(int index=0;index<definitions.size();++index) {
                const auto& definition=definitions[index];
                if(TelemetryProtocolAccess::belongsToPacket(definition,
                       packet.value(QStringLiteral("id")).toString(),
                       packet.value(QStringLiteral("name")).toString(), owners)
                    &&!definition.isDerived&&definition.streamPosition>=0&&definition.declaredLength>0)
                    canonicalRawIndices_.insert(index);
            }
        }
        auto copies=definitions;for(auto& definition:copies)definition.replayContext=true;
        QString error;if(!store_.initialize(copies,&error))fail(error);
        catalogSamples_={};
        for(const auto& definition:definitions)
            catalogSamples_.append(QJsonObject{{QStringLiteral("id"),definition.id},
                {QStringLiteral("has_sample"),false},{QStringLiteral("quality"),int(DataQuality::Invalid)}});
    });
    protocol_=protocol;protocolGeneration_=generation;clear();
}

void ReplayTelemetryStore::clear()
{
    store_.resetRuntimeValues();samples_=catalogSamples_;streamSamples_.clear();streamBoundaries_.clear();
    streamKeys_.clear();indexKeys_.clear();expiry_.clear();expiryByIndex_.clear();validIndices_.clear();changedIndices_.clear();
}

void ReplayTelemetryStore::restore(const HistoryReplayPosition& position)
{
    QSet<int> previouslySampled;
    for(auto it=indexKeys_.begin();it!=indexKeys_.end();++it)previouslySampled.insert(it.key());
    clear();apply(position);changedIndices_.unite(previouslySampled);
}

void ReplayTelemetryStore::apply(const HistoryReplayPosition& position)
{
    if(!protocol_)fail(QStringLiteral("请先加载遥测协议。"));protocol_->ensureCurrent(protocolGeneration_);
    QJsonArray preparedSamples=position.samples;
    QJsonArray previousSamples;for(const auto& sample:streamSamples_)previousSamples.append(sample);
    reuseHydratedSourceBytes(previousSamples,&preparedSamples);
    std::atomic_bool noCancellation=false;
    hydratePhysicalSourceBytes(preparedSamples,protocol_,protocolGeneration_,noCancellation);
    QSet<int> changed;
    const auto clearStream=[&](const QString& source) {
        const auto keys=streamKeys_.take(source);
        for(const auto& key:keys) {
            const int index=store_.indexForId(referenceForSample(streamSamples_.value(key)));
            changed.insert(index);indexKeys_[index].remove(key);streamSamples_.remove(key);
        }
    };
    for(const auto& source:position.resetStreams)clearStream(source);
    for(const auto& value:preparedSamples) {
        const auto sample=value.toObject();if(sample.value(QStringLiteral("_replay_time_ns")).toString().toLongLong()>position.timeNs)continue;
        const QString source=streamKey(sample),segment=sampleBoundary(sample);
        if(streamBoundaries_.contains(source)&&streamBoundaries_.value(source)!=segment)clearStream(source);
        streamBoundaries_.insert(source,segment);
        const int index=store_.indexForId(referenceForSample(sample));
        if(index<0)fail(QStringLiteral("回放样本不在当前遥测协议中：%1").arg(referenceForSample(sample)));
        const QString key=source+QChar(31)+sample.value(QStringLiteral("id")).toString();
        if(streamSamples_.contains(key)&&(earlier(sample,streamSamples_.value(key))||sample==streamSamples_.value(key)))continue;
        streamSamples_.insert(key,sample);streamKeys_[source].insert(key);indexKeys_[index].insert(key);changed.insert(index);
    }
    for(auto it=position.streamBoundaries.begin();it!=position.streamBoundaries.end();++it) {
        const QString segment=it.value().toString();
        if(streamBoundaries_.contains(it.key())&&streamBoundaries_.value(it.key())!=segment)clearStream(it.key());
        streamBoundaries_.insert(it.key(),segment);
    }
    while(!expiry_.isEmpty()&&expiry_.firstKey()<position.timeNs) {
        const auto indices=expiry_.take(expiry_.firstKey());
        for(int index:indices)if(validIndices_.contains(index))changed.insert(index);
    }
    if(position.gap)changed.unite(validIndices_);
    QHash<int,QJsonObject> latestByIndex;
    for(int index:changed)for(const auto& key:indexKeys_.value(index)) {
        const auto& candidate=streamSamples_[key];
        if(!latestByIndex.contains(index)||earlier(latestByIndex.value(index),candidate))latestByIndex.insert(index,candidate);
    }
    changedIndices_=changed;
    for(int index:changed) {
        if(index<0)continue;
        if(expiryByIndex_.contains(index)) {
            const qint64 deadline=expiryByIndex_.take(index);auto it=expiry_.find(deadline);
            if(it!=expiry_.end()){it->remove(index);if(it->isEmpty())expiry_.erase(it);}
        }
        validIndices_.remove(index);QJsonObject sample=latestByIndex.value(index);
        if(sample.isEmpty()){store_.restoreRuntimeValue(index,TelemetryRuntimeValue{});samples_[index]=catalogSamples_[index];continue;}
        sample.insert(QStringLiteral("has_sample"),true);
        const auto previous=samples_[index].toObject();
        const int runtimeRawWidth=sample.contains(QStringLiteral("runtime_raw_bit_width"))
            ?sample.value(QStringLiteral("runtime_raw_bit_width")).toInt():sample.value(QStringLiteral("bit_width")).toInt();
        auto displayed=sample;
        displayed.remove(QStringLiteral("source_bytes_hydrated"));
        if(store_.definition(index).isDerived&&runtimeRawWidth==0) {
            displayed.insert(QStringLiteral("raw_value"),QString{});displayed.insert(QStringLiteral("raw_hex"),QString{});
        }
        samples_[index]=displayed;
        const bool signedRuntime=sample.contains(QStringLiteral("runtime_raw_signed"))
            ?sample.value(QStringLiteral("runtime_raw_signed")).toBool()
            :TelemetryRawFormatterDetail::isSignedInteger(store_.definition(index).dataType);
        TelemetryUpdate update;update.telemetryIndex=index;
        const QString raw=sample.value(QStringLiteral("raw_value")).toString();
        bool integerType=false;switch(store_.definition(index).dataType) {
        case TelemetryDataType::UInt8:case TelemetryDataType::UInt16:case TelemetryDataType::UInt32:case TelemetryDataType::UInt64:
        case TelemetryDataType::Int8:case TelemetryDataType::Int16:case TelemetryDataType::Int32:case TelemetryDataType::Int64:
        case TelemetryDataType::Boolean:case TelemetryDataType::Enum:case TelemetryDataType::BitField:
        case TelemetryDataType::UInt8Array:case TelemetryDataType::UInt16Array:case TelemetryDataType::UInt32Array:
        case TelemetryDataType::Int8Array:case TelemetryDataType::Int16Array:case TelemetryDataType::Int32Array:
            integerType=!store_.definition(index).isDerived||(runtimeRawWidth>0&&!sample.value(QStringLiteral("source_hex")).toString().isEmpty());break;
        default:break;
        }
        bool exact=false;raw.toLongLong(&exact);if(!exact)raw.toULongLong(&exact);if(exact&&integerType)update.rawInteger=raw;
        update.rawValue=raw.toDouble();update.logicalRawHex=sample.value(QStringLiteral("raw_hex")).toString();
        update.sourceRawBytes=QByteArray::fromHex(sample.value(QStringLiteral("source_hex")).toString().toLatin1());
        const auto logicalHex=[](QString value){while(value.size()>1&&value.startsWith(QLatin1Char('0')))value.remove(0,1);return value;};
        update.logicalRawHex=logicalHex(update.logicalRawHex);
        if(store_.definition(index).isDerived&&runtimeRawWidth==0)update.logicalRawHex.clear();
        update.logicalRawSigned=signedRuntime;update.rawBytes=update.sourceRawBytes;
        const auto& definition=store_.definition(index);
        const bool logicalBits=!canonicalRawIndices_.contains(index)&&definition.elementCount<=1
            &&(definition.isDerivedBitField||definition.bitWidth>0
                ||definition.semanticType==TelemetrySemanticType::BitField);
        if(logicalBits&&!update.logicalRawHex.isEmpty()) {
            bool ok=false;const quint64 bits=update.logicalRawHex.toULongLong(&ok,16);
            if(ok)update.rawBytes=BitFieldCodec::valueBytes(bits,sample.value(QStringLiteral("bit_width")).toInt());
        }
        update.logicalRawBitWidth=runtimeRawWidth;update.timestampNs=sample.value(QStringLiteral("receive_ns")).toString().toLongLong();
        update.quality=DataQuality(sample.value(QStringLiteral("quality")).toInt());
        const QJsonArray rawArray=raw.startsWith(QLatin1Char('['))?QJsonDocument::fromJson(raw.toUtf8()).array():QJsonArray{};
        for(const auto& item:rawArray) {
            const QString exactValue=item.isString()?item.toString():item.toVariant().toString();
            update.rawArray.append(exactValue.toDouble());if(integerType)update.rawIntegerArray.append(exactValue);
        }
        if(!rawArray.isEmpty()) {
            update.logicalRawHexArray=sample.value(QStringLiteral("raw_hex")).toString().split(QLatin1Char(','),Qt::SkipEmptyParts);
            for(auto& item:update.logicalRawHexArray)item=logicalHex(item);
            if(!update.logicalRawHexArray.isEmpty())update.logicalRawHex=update.logicalRawHexArray.first();
        }
        if(update.quality==DataQuality::Valid&&(position.gap
            ||position.timeNs-sample.value(QStringLiteral("_replay_time_ns")).toString().toLongLong()>staleWindowNs))
            update.quality=DataQuality::Stale;
        if(update.quality==DataQuality::Valid) {
            const qint64 time=sample.value(QStringLiteral("_replay_time_ns")).toString().toLongLong();
            const qint64 deadline=time>std::numeric_limits<qint64>::max()-staleWindowNs
                ?std::numeric_limits<qint64>::max():time+staleWindowNs;
            validIndices_.insert(index);expiryByIndex_.insert(index,deadline);expiry_[deadline].insert(index);
        }
        if(previous==displayed) {
            auto runtime=store_.runtimeValue(index);runtime.quality=update.quality;store_.restoreRuntimeValue(index,runtime);continue;
        }
        TelemetryBatch batch;batch.timestampNs=update.timestampNs;batch.updates={update};store_.applyBatch(batch);
        const QString engineering=sample.value(QStringLiteral("engineering_value")).toString();
        const QJsonArray engineeringArray=engineering.startsWith(QLatin1Char('['))
            ?QJsonDocument::fromJson(engineering.toUtf8()).array():QJsonArray{};
        store_.setCalculatedValue(index,engineeringArray.isEmpty()?engineering.toDouble():engineeringArray.first().toVariant().toDouble(),
            update.quality,update.timestampNs,false);
        if(sample.contains(QStringLiteral("has_prior_valid_sample"))
            ||DataQuality(sample.value(QStringLiteral("quality")).toInt())==DataQuality::Valid) {
            auto runtime=store_.runtimeValue(index);
            runtime.hasValidSample=sample.value(QStringLiteral("has_prior_valid_sample")).toBool(
                DataQuality(sample.value(QStringLiteral("quality")).toInt())==DataQuality::Valid);
            if(runtime.hasValidSample&&runtime.applicability==TelemetryApplicability::Unknown)
                runtime.applicability=TelemetryApplicability::Applicable;
            if(runtime.hasValidSample)runtime.lastValidSampleTimestampNs=
                sample.value(QStringLiteral("last_valid_sample_ns")).toString().toLongLong();
            else runtime.lastValidSampleTimestampNs=0;
            store_.restoreRuntimeValue(index,runtime);
        }
        if(sample.contains(QStringLiteral("runtime_applicability"))) {
            auto runtime=store_.runtimeValue(index);
            runtime.applicability=TelemetryApplicability(sample.value(QStringLiteral("runtime_applicability")).toInt());
            store_.restoreRuntimeValue(index,runtime);
        }
        if(!engineeringArray.isEmpty()) {
            auto runtime=store_.runtimeValue(index);runtime.engineeringArray.clear();
            for(const auto& item:engineeringArray)runtime.engineeringArray.append(item.toVariant().toDouble());
            store_.restoreRuntimeValue(index,runtime);
        }
    }
}
