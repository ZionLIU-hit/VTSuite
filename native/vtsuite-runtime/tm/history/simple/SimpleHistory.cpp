#include "history/HistoryChannelIdentity.h"
#include "SimpleHistory.h"
#include "ObservationReducer.h"
#include "ObservationLodStore.h"
#include "StateTransitionCore.h"
#include "history/HistoryRecordReader.h"
#include "history/HistoryDecodePlan.h"
#include "history/HistorySql.h"
#include "history/HistoryPlotMemory.h"
#include "history/HistoryResult.h"
#include "core/TelemetryManager.h"
#include "protocol/DatagramRouting.h"
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QJsonDocument>
#include <QLockFile>
#include <QSaveFile>
#include <QSet>
#include <QDateTime>
#include <QThread>
#include <map>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <limits>
#include <mutex>
#include <queue>
#include <set>
#include <thread>
#include <vector>

namespace VtmHistory::SimpleHistory {
namespace {
std::atomic<Candidate> selectedCandidate{Candidate::Production};
QMutex protocolMutex;
QHash<QString,std::weak_ptr<HistoryCurrentProtocol>> protocols;
// Gap repairs in this process hold the recording-file lock for their whole
// decode+append scope. That must not be mistaken for the live recorder, or a
// second query would serve an empty partial result instead of waiting.
QMutex repairGuardMutex;
QSet<QString> repairGuards;
bool inProcessRepairActive(const QString& path){QMutexLocker lock(&repairGuardMutex);return repairGuards.contains(path);}
struct RepairGuard{
    QString path;
    explicit RepairGuard(QString value):path(std::move(value)){QMutexLocker lock(&repairGuardMutex);repairGuards.insert(path);}
    ~RepairGuard(){QMutexLocker lock(&repairGuardMutex);repairGuards.remove(path);}
};
void check(const std::atomic_bool& cancel){if(cancel.load())HistorySql::fail("CANCELLED");}
qint64 integer(const QJsonObject& x,const char* key){return x.value(QLatin1String(key)).toVariant().toLongLong();}
const QString rowObservationDirectory = QStringLiteral(".observations-v2");

bool hasRowRecordingMarker(const QString& raw)
{
    HistorySql::Connection connection(raw, true);
    auto query = HistorySql::sql(connection.db,
        QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation_sidecar_v2'"));
    return query.next();
}

QString legacyRepairFile(const QString& root, const QString& session, const QString& fingerprint)
{
    return QDir(root).filePath(QStringLiteral(".legacy-observations/") + fingerprint
                              + QLatin1Char('/') + session + QStringLiteral(".sqlite"));
}

QString legacyReadableFile(const QString& root, const QString& session, const QString& fingerprint)
{
    const auto prepared = legacyRepairFile(root, session, fingerprint);
    return QFileInfo::exists(prepared) ? prepared : observationFile(root, session, fingerprint);
}

QString readableObservationFile(const QString& rawFile,const QString& cacheRoot,
                                const QString& session,const QString& fingerprint)
{
    const auto cached=legacyRepairFile(cacheRoot,session,fingerprint);
    if(QFileInfo::exists(cached))return cached;
    return legacyReadableFile(QFileInfo(rawFile).absolutePath(),session,fingerprint);
}

QString rowFileForRecording(const QString& raw, const QString& session, const QString& fingerprint)
{
    return rowObservationFile(QFileInfo(raw).absolutePath(), session, fingerprint);
}

std::unique_ptr<ObservationStore> open(const QString& file, bool write)
{
    return openObservationFile(file, write);
}
QStringList selectedIds(const QJsonObject& m,const QStringList& supplied={}){if(!supplied.isEmpty())return supplied;QStringList ids;for(const auto& x:m.value("ids").toArray())ids.append(x.toString());return ids;}
std::shared_ptr<HistoryCurrentProtocol> protocolFor(const QJsonObject& m){QMutexLocker lock(&protocolMutex);auto p=protocols.value(m.value("protocol_identity").toString()).lock();if(!p)HistorySql::fail("当前协议上下文已失效。");p->ensureCurrent(integer(m,"protocol_generation"));return p;}
QVector<qint64> keysFor(const QVector<Variable>& vars,const QStringList& ids){QVector<qint64> keys;for(const auto& v:vars)if(ids.contains(v.id))keys.append(v.key);return keys;}
QString domainIdentity(const Domain& d){return d.source+QChar(0x1f)+d.channel+QChar(0x1f)+d.clock+QChar(0x1f)+QString::number(d.segment);}
QString replayStreamIdentity(const QString& record,const QString& session,const QString& source,const QString& channel)
{ return record+QChar(0x1f)+session+QChar(0x1f)+source+QChar(0x1f)+channel; }
std::optional<Range> missingSpan(const QVector<Range>& covered,Range wanted){
    qint64 cursor=wanted.first;std::optional<Range> missing;
    const auto add=[&](qint64 first,qint64 last){if(first>last)return;if(!missing)missing=Range{first,last};else missing->last=last;};
    for(const auto& range:covered){if(range.last<cursor)continue;if(range.first>wanted.last)break;
        if(range.first>cursor)add(cursor,qMin(wanted.last,range.first-1));
        if(range.last>=wanted.last){cursor=wanted.last+1;break;}cursor=qMax(cursor,range.last+1);}
    add(cursor,wanted.last);return missing;
}
bool sequenceCovered(const QVector<Range>& ranges,qint64 sequence){
    auto next=std::upper_bound(ranges.cbegin(),ranges.cend(),sequence,[](qint64 value,const Range& range){return value<range.first;});
    return next!=ranges.cbegin()&&sequence<=(--next)->last;
}

// A rejection closes the packet for reading: successful sibling frames have
// already been published. It never counts as complete decode coverage.
qint64 readablePrefix(const QVector<Range>& covered, const QVector<qint64>& rejected)
{
    qint64 through = 0;
    auto failure = rejected.cbegin();
    for (const Range range : covered) {
        while (failure != rejected.cend() && *failure <= through + 1) {
            through = qMax(through, *failure++);
        }
        if (range.first > through + 1) return through;
        through = qMax(through, range.last);
    }
    while (failure != rejected.cend() && *failure <= through + 1) {
        through = qMax(through, *failure++);
    }
    return through;
}
std::optional<double> computedStateNumericValue(const Observation& observation,const Variable& variable){
    if(!variable.state||observation.raw.kind!=ValueKind::Null
        ||observation.quality!=DataQuality::Valid||observation.engineering.kind!=ValueKind::Real)return {};
    const double value=observation.engineering.number();
    constexpr double largestExactlyRepresentableInteger=9007199254740992.0; // 2^53
    if(!std::isfinite(value)||std::trunc(value)!=value
        ||std::abs(value)>largestExactlyRepresentableInteger)return {};
    return value;
}
double plotEngineeringValue(const Observation& observation,const Variable& variable){
    if(variable.state&&observation.raw.kind!=ValueKind::Null&&observation.raw.kind!=ValueKind::Array)
        return observation.raw.number();
    return observation.engineering.number();
}
QString variableStateText(const Value& selected,const Variable& variable){
    qint64 code=0;bool ok=false;
    if(selected.kind==ValueKind::Signed){std::memcpy(&code,&selected.bits,sizeof(code));ok=true;}
    else if(selected.kind==ValueKind::Unsigned&&selected.bits<=quint64(std::numeric_limits<qint64>::max())) {
        code=qint64(selected.bits);ok=true;
    } else if(selected.kind==ValueKind::Real) {
        const double value=selected.number();
        if(std::isfinite(value)&&std::trunc(value)==value
            &&value>=double(std::numeric_limits<qint64>::min())
            &&value<double(std::numeric_limits<qint64>::max())){code=qint64(value);ok=true;}
    }
    return ok?variable.enums.value(code):QString{};
}
QString variableStateText(const Observation& observation,const Variable& variable){
    const Value& selected=variable.state&&observation.raw.kind!=ValueKind::Null
        ?observation.raw:observation.engineering;
    return variableStateText(selected,variable);
}
bool replaySampleNewer(const ReplayStateSample& candidate,const ReplayStateSample& previous)
{
    if(candidate.domain.segment!=previous.domain.segment)return candidate.domain.segment>previous.domain.segment;
    const auto& next=candidate.observation;const auto& old=previous.observation;
    if(next.timeNs!=old.timeNs)return next.timeNs>old.timeNs;
    if(next.sequence!=old.sequence)return next.sequence>old.sequence;
    if(next.logical!=old.logical)return next.logical>old.logical;
    return next.ordinal>old.ordinal;
}
void rememberReplaySample(ReplayDecodeState* state,const QString& record,const QString& session,
    const Observation& observation,const Variable& variable,const Domain& domain,
    QHash<qint64,int>* latestIndices=nullptr,QHash<qint64,int>* validIndices=nullptr)
{
    if(!state)return;
    const ReplayStateSample value{record,session,observation,variable,domain};
    const auto remember=[&](QVector<ReplayStateSample>& samples,QHash<qint64,int>* indices) {
        if(indices) {
            const auto found=indices->constFind(variable.key);
            if(found!=indices->cend()) {
                auto& previous=samples[found.value()];
                if(replaySampleNewer(value,previous))previous=value;
            } else {
                indices->insert(variable.key,int(samples.size()));samples.append(value);
            }
            return;
        }
        for(auto& previous:samples)if(previous.recordFile==record&&previous.session==session
            &&previous.variable.id==variable.id&&previous.domain.source==domain.source
            &&previous.domain.channel==domain.channel) {
            if(replaySampleNewer(value,previous))previous=value;
            return;
        }
        samples.append(value);
    };
    remember(state->latestSamples,latestIndices);
    if(observation.quality==DataQuality::Valid)remember(state->latestValidSamples,validIndices);
}
DecodeStats scanReplayMetadata(const QString& record,const QString& session,qint64 upper,qint64 throughNs,
    const std::atomic_bool& cancel,ReplayDecodeState* replayState,const ReplayProgress& progress)
{
    QElapsedTimer timer;timer.start();DecodeStats stats;HistoryRecordReader reader(record);
    const auto recording=reader.recordingMetadata();
    if(recording.sessionId!=session||recording.upperSequence<upper)
        HistorySql::fail(QStringLiteral("回放原始记录身份或提交上界已变化。"));
    const auto range=reader.packetRange(recording.minReceiveNs,throughNs,upper);
    ReplaySourceState source;source.recordFile=record;source.session=session;source.upperSequence=upper;
    if(!range.packetCount) {
        if(replayState)replayState->sources.append(source);
        stats.totalNs=timer.nsecsElapsed();return stats;
    }
    QHash<QString,QMap<qint64,QString>> boundaries;
    {HistorySql::Connection raw(record,true);auto exists=HistorySql::sql(raw.db,
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_boundary'");
        const bool present=exists.next();exists.finish();
        if(present){QSqlQuery events(raw.db);events.prepare("SELECT seq,source,channel,epoch FROM record_boundary WHERE seq<=? ORDER BY seq");
            events.addBindValue(upper);HistorySql::exec(events);
            while(events.next())boundaries[events.value(1).toString()+QChar(0x1f)+events.value(2).toString()]
                .insert(events.value(0).toLongLong(),events.value(3).toString());}}
    QHash<QString,ReplayStreamState> streams;qint64 nextDomain=0,cursor=0;
    bool monotonic=true;
    while(cursor<range.lastSequence) {
        if(cancel.load(std::memory_order_relaxed))HistorySql::fail(QStringLiteral("CANCELLED"));
        QElapsedTimer readTimer;readTimer.start();const auto packets=reader.readMetadataBatch(cursor,range.lastSequence);
        stats.readNs+=readTimer.nsecsElapsed();if(packets.isEmpty())break;
        for(const auto& packet:packets) {
            if(cancel.load(std::memory_order_relaxed))HistorySql::fail(QStringLiteral("CANCELLED"));
            cursor=packet.sequence;++stats.metadataPackets;
            const QString key=packet.source+QChar(0x1f)+packet.channel;
            auto it=streams.find(key);
            if(it==streams.end()) {
                ReplayStreamState stream;stream.recordFile=record;stream.session=session;stream.source=packet.source;
                stream.channel=packet.channel;stream.domain={++nextDomain,packet.source,packet.channel,key,0};
                stream.segmentStartSequence=packet.sequence;
                const auto events=boundaries.value(key);auto epoch=events.upperBound(packet.sequence);
                if(epoch!=events.begin()){--epoch;stream.epoch=epoch.value();}
                it=streams.insert(key,std::move(stream));
            }
            auto& stream=it.value();bool epochChanged=false;const auto domainEvents=boundaries.constFind(key);
            if(domainEvents!=boundaries.cend()) {
                const auto event=domainEvents.value().constFind(packet.sequence);
                if(event!=domainEvents.value().cend()&&event.value()!=stream.epoch) {
                    stream.epoch=event.value();epochChanged=true;
                }
            }
            if(stream.lastTimeNs!=std::numeric_limits<qint64>::min()) {
                const qint64 delta=packet.receiveNs-stream.lastTimeNs;
                if(delta<0)monotonic=false;
                if(epochChanged||delta<0||delta>stream.gapThresholdNs) {
                    stream.domain.key=++nextDomain;++stream.domain.segment;stream.segmentStartSequence=packet.sequence;
                    stream.cadenceNs.clear();
                } else if(delta>0&&stream.cadenceNs.size()<64) {
                    stream.cadenceNs.append(delta);
                    if(stream.cadenceNs.size()==64) {auto values=stream.cadenceNs;std::sort(values.begin(),values.end());
                        stream.gapThresholdNs=qMax<qint64>(2000000000LL,values[32]*10);}
                }
            }
            stream.lastTimeNs=packet.receiveNs;stream.lastSequence=packet.sequence;
            if(packet.receiveNs<=throughNs) {
                const QString identity=replayStreamIdentity(record,session,packet.source,packet.channel);
                const qint64 prior=replayState?replayState->lastFrameTimes.value(identity).toString().toLongLong():0;
                if(prior==0||packet.receiveNs>prior) {
                    if(replayState)replayState->lastFrameTimes.insert(identity,QString::number(packet.receiveNs));
                }
            }
            if(progress&&(stats.metadataPackets%2048==0))progress({
                {QStringLiteral("phase"),QStringLiteral("scan_stream_metadata")},
                {QStringLiteral("scanned_packets"),QString::number(stats.metadataPackets)},
                {QStringLiteral("estimated_total_packets"),QString::number(range.lastSequence)},
                {QStringLiteral("raw_packets_read"),QString::number(stats.packets)},
                {QStringLiteral("raw_payload_bytes"),QString::number(stats.rawPayloadBytes)},
                {QStringLiteral("elapsed_ms"),double(timer.nsecsElapsed())/1000000.0}});
        }
    }
    if(replayState) {
        for(auto it=streams.cbegin();it!=streams.cend();++it) {
            replayState->streams.append(it.value());
            replayState->streamBoundaries.insert(replayStreamIdentity(record,session,it->source,it->channel),
                session+QChar(31)+QString::number(it->domain.segment));
        }
        replayState->receiveMonotonic=replayState->receiveMonotonic&&monotonic;
        source.throughSequence=cursor;source.receiveMonotonic=monotonic;
        replayState->sources.append(std::move(source));
    }
    stats.totalNs=timer.nsecsElapsed();return stats;
}

DecodeStats restoreStatelessReverse(const QString& record,const QString& session,qint64 fromNs,qint64 toNs,
    const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation,
    const QVector<TelemetryDefinition>& allDefinitions,const QStringList& ids,
    const QHash<QString,QVector<Range>>& coverage,const std::atomic_bool& cancel,
    ReplayDecodeState* state,const ReplayProgress& progress)
{
    QElapsedTimer timer;timer.start();DecodeStats stats;
    if(ids.isEmpty()||!state)return stats;
    QString error;
    const auto planOwner=protocol->queryPlan(generation,ids,&error);
    if(!planOwner)HistorySql::fail(error);
    const auto& plan=*planOwner;
    if(plan.requiresPriorState)
        HistorySql::fail(QStringLiteral("有状态公式不能使用逆序补状态，必须完整恢复公式前缀。"));
    QVector<Variable> allVariables=variables(allDefinitions);QHash<QString,Variable> variableById;
    for(const auto& variable:allVariables)variableById.insert(variable.id,variable);
    HistoryRecordReader reader(record);const auto recording=reader.recordingMetadata();
    for(const auto& stream:state->streams) {
        if(stream.recordFile!=record||stream.session!=session||stream.lastSequence<stream.segmentStartSequence)continue;
        QHash<QString,Observation> baseLatest,baseValid;
        for(const auto& sample:state->latestSamples)
            if(sample.recordFile==record&&sample.session==session&&sample.domain.source==stream.source
                &&sample.domain.channel==stream.channel&&sample.domain.segment==stream.domain.segment
                &&ids.contains(sample.variable.id))
                baseLatest.insert(sample.variable.id,sample.observation);
        for(const auto& sample:state->latestValidSamples)
            if(sample.recordFile==record&&sample.session==session&&sample.domain.source==stream.source
                &&sample.domain.channel==stream.channel&&sample.domain.segment==stream.domain.segment
                &&ids.contains(sample.variable.id))
                baseValid.insert(sample.variable.id,sample.observation);
        QSet<QString> baseCandidates;
        for(auto it=baseLatest.cbegin();it!=baseLatest.cend();++it)baseCandidates.insert(it.key());
        for(auto it=baseValid.cbegin();it!=baseValid.cend();++it)baseCandidates.insert(it.key());
        QSet<QString> latestResolved,validResolved;
        TelemetryStore store;TelemetryManager manager(&store);LegacyFrameDecoder decoder;
        if(!store.initialize(plan.definitions,&error)||!plan.configureDecoder(&decoder,&error,stream.channel))HistorySql::fail(error);
        if(!manager.configureFormulas())HistorySql::fail(QStringLiteral("无法配置逆序回放解码公式。"));
        TelemetryBatch effective;
        QObject::connect(&manager,&TelemetryManager::batchAppliedDetailed,&manager,
            [&effective](const TelemetryBatch& batch,qint64){effective=batch;},Qt::DirectConnection);
        decoder.prepareHistoryQueryExecution();
        // The plan above rejects cross-frame state dependencies. Keep one
        // manager and decode only unresolved outputs; resetting every
        // projected value would turn a sparse route into a full-store sweep.
        QSet<int> unresolvedOutputs;QHash<QString,int> localIndexById;
        for(int index=0;index<plan.definitions.size();++index) {
            const QString& id=plan.definitions.at(index).id;
            localIndexById.insert(id,index);
            if(ids.contains(id))unresolvedOutputs.insert(index);
        }
        int projectedOutputCount=unresolvedOutputs.size();
        bool hasCursor=false,allResolved=false;qint64 cursorTime=toNs,cursorSequence=std::numeric_limits<qint64>::max();
        while(!allResolved) {
            if(cancel.load(std::memory_order_relaxed))HistorySql::fail(QStringLiteral("CANCELLED"));
            QElapsedTimer readTimer;readTimer.start();
            const auto packets=reader.readReceiveDescending(fromNs,toNs,stream.segmentStartSequence,
                stream.lastSequence,stream.source,stream.channel,hasCursor,cursorTime,cursorSequence,256);
            stats.readNs+=readTimer.nsecsElapsed();
            if(packets.isEmpty())break;
            for(const auto& packet:packets) {
                if(cancel.load(std::memory_order_relaxed))HistorySql::fail(QStringLiteral("CANCELLED"));
                if(projectedOutputCount!=unresolvedOutputs.size()&&!unresolvedOutputs.isEmpty()) {
                    QStringList remainingIds;
                    for(const int index:unresolvedOutputs)remainingIds.append(plan.definitions.at(index).id);
                    remainingIds.sort();
                    const auto remaining=protocol->queryPlan(generation,remainingIds,&error);
                    if(!remaining)HistorySql::fail(error);
                    QHash<int,int> retained;
                    for(const auto& dependency:remaining->definitions) {
                        const int index=localIndexById.value(dependency.id,-1);
                        if(index>=0)retained.insert(index,index);
                    }
                    // Preserve routing and necessary dependencies while removing
                    // resolved records from per-packet applicability work.
                    decoder.projectHistoryOutputs(retained);
                    decoder.prepareHistoryQueryExecution();
                    projectedOutputCount=unresolvedOutputs.size();
                }
                ++stats.packets;stats.rawPayloadBytes+=packet.raw.size();cursorTime=packet.receiveNs;cursorSequence=packet.sequence;hasCursor=true;
                struct Frame {TelemetryBatch decoded;int logical=0;};
                QVector<Frame> frames;int logical=0;
                routeTelemetryDatagram(packet.raw,HistoryChannelIdentity::isDynamics(packet.channel),decoder.datagramFraming(),
                    [&](const QByteArray& bytes,bool,bool canonical,bool){
                        const int logicalIndex=++logical;++stats.logicalFrames;
                        LegacyFrameDecoder::HistoryPreparedPacket prepared;QString failure;
                        QElapsedTimer routeTimer;routeTimer.start();
                        if(!decoder.prepareHistoryPacket(bytes,packet.receiveNs,&prepared,&failure,canonical,false)) {
                            ++stats.failedFrames;stats.decodeNs+=routeTimer.nsecsElapsed();return false;
                        }
                        QSet<int> selected;
                        for(const int index:prepared.observationIndices)
                            if(unresolvedOutputs.contains(index))selected.insert(index);
                        if(selected.isEmpty())return true;
                        TelemetryBatch decoded;
                        if(!decoder.decodeHistoryPrepared(prepared,selected,&decoded,&failure)) {
                            ++stats.failedFrames;stats.decodeNs+=routeTimer.nsecsElapsed();return false;
                        }
                        decoded.batchSequence=packet.sequence;decoded.timestampNs=packet.receiveNs;
                        stats.decodeNs+=routeTimer.nsecsElapsed();frames.append({std::move(decoded),logicalIndex});return true;
                    });
                for(auto frame=frames.crbegin();frame!=frames.crend();++frame) {
                    if(cancel.load(std::memory_order_relaxed))HistorySql::fail(QStringLiteral("CANCELLED"));
                    TelemetryBatch decoded=frame->decoded;decoded.updates.clear();
                    for(const auto& update:frame->decoded.updates)
                        if(unresolvedOutputs.contains(update.telemetryIndex))decoded.updates.append(update);
                    if(decoded.updates.isEmpty())continue;
                    effective={};QElapsedTimer applyTimer;applyTimer.start();manager.applyBatch(decoded);
                    stats.decodeNs+=applyTimer.nsecsElapsed();
                    QSet<int> seen;
                    for(const auto& update:effective.updates) {
                        const int index=update.telemetryIndex;
                        if(index<0||index>=store.size()||seen.contains(index))continue;seen.insert(index);
                        const auto& definition=store.definition(index);
                        if(!ids.contains(definition.id))continue;
                        const auto applicability=effective.conditionApplicability.value(index,TelemetryApplicability::Applicable);
                        if(applicability==TelemetryApplicability::NotApplicable)continue;
                        const auto variable=variableById.constFind(definition.id);if(variable==variableById.cend())continue;
                        const auto previous=coverage.constFind(definition.id);
                        if(previous!=coverage.cend()&&sequenceCovered(previous.value(),packet.sequence))continue;
                        auto observation=observationFromRuntime(definition,store.runtimeValue(index),variable->key,
                            packet.sequence,frame->logical,0,packet.receiveNs,stream.domain.key);
                        ++stats.observationsMaterialized;
                        observation.applicability=applicability;
                        if(!latestResolved.contains(definition.id)) {
                            rememberReplaySample(state,record,session,observation,variable.value(),stream.domain);
                            latestResolved.insert(definition.id);++stats.observations;
                        }
                        if(observation.quality==DataQuality::Valid&&!validResolved.contains(definition.id)) {
                            rememberReplaySample(state,record,session,observation,variable.value(),stream.domain);
                            validResolved.insert(definition.id);
                        }
                        if(latestResolved.contains(definition.id)&&validResolved.contains(definition.id))
                            unresolvedOutputs.remove(index);
                    }
                }
                for(const auto& id:baseCandidates) {
                    const auto latest=baseLatest.constFind(id);
                    const auto notOlderThanPacket=[&](const Observation& observation) {
                        return observation.timeNs>packet.receiveNs
                            ||(observation.timeNs==packet.receiveNs&&observation.sequence>packet.sequence)
                            ||(observation.timeNs==packet.receiveNs&&observation.sequence==packet.sequence);
                    };
                    if(latest!=baseLatest.cend()&&notOlderThanPacket(latest.value()))latestResolved.insert(id);
                    const auto valid=baseValid.constFind(id);
                    if(valid!=baseValid.cend()&&notOlderThanPacket(valid.value()))validResolved.insert(id);
                    if(latestResolved.contains(id)&&validResolved.contains(id)) {
                        const int index=localIndexById.value(id,-1);
                        if(index>=0)unresolvedOutputs.remove(index);
                    }
                }
                const bool complete=latestResolved.size()>=ids.size()&&validResolved.size()>=ids.size();
                if(progress&&(stats.packets%256==0))progress({
                    {QStringLiteral("phase"),QStringLiteral("reverse_stateless_state")},
                    {QStringLiteral("record_file"),QFileInfo(record).fileName()},
                    {QStringLiteral("stream_source"),stream.source},{QStringLiteral("stream_channel"),stream.channel},
                    {QStringLiteral("stream_segment"),QString::number(stream.domain.segment)},
                    {QStringLiteral("scanned_packets"),QString::number(stats.packets)},
                    {QStringLiteral("elapsed_ms"),double(timer.nsecsElapsed())/1000000.0},
                    {QStringLiteral("state_ids_resolved"),latestResolved.size()},
                    {QStringLiteral("valid_ids_resolved"),validResolved.size()},
                    {QStringLiteral("state_ids_total"),ids.size()},
                    {QStringLiteral("field_extractions"),QString::number(decoder.workProfile().fieldExtractions)},
                    {QStringLiteral("payload_bytes_read"),QString::number(stats.rawPayloadBytes)}});
                if(complete){allResolved=true;break;}
            }
            if(allResolved||packets.size()<256)break;
        }
        stats.fieldExtractions+=qint64(decoder.workProfile().fieldExtractions);
    }
    stats.totalNs=timer.nsecsElapsed();return stats;
}
}
void setDiagnosticCandidate(Candidate c){selectedCandidate.store(c);}
Candidate candidate(){return selectedCandidate.load();}
void bindProtocolContext(const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation){
    if(!protocol)HistorySql::fail("请先加载当前遥测协议。");protocol->ensureCurrent(generation);
    QMutexLocker lock(&protocolMutex);protocols.insert(protocol->identity(),protocol);
}
QString observationFile(const QString& root,const QString& session,const QString& fingerprint){
    // Legacy recordings embedded compressed observations in the raw file.
    return QDir(root).filePath(session+QStringLiteral(".sqlite"));
}
QString rowObservationFile(const QString& root, const QString& session, const QString&)
{
    return QDir(root).filePath(rowObservationDirectory + QLatin1Char('/') + session + QStringLiteral(".sqlite"));
}
std::unique_ptr<ObservationStore> openObservationFile(const QString& path, bool writable)
{
    // A deployment junction may change the spelling of the .observations-v2
    // parent. Select the store backend from the physical path so the compact
    // database cannot be opened through the legacy row backend by an alias.
    const QString canonicalPath=HistoryCacheCoordinator::canonicalFile(path);
    if (QFileInfo(canonicalPath).dir().dirName() == rowObservationDirectory)
        return openRowSQLite(path, writable);
    return openSQLite(path, writable);
}
QVector<Variable> variables(const QVector<TelemetryDefinition>& definitions){
    QVector<TelemetryDefinition> ordered=definitions;
    std::sort(ordered.begin(),ordered.end(),[](const auto& a,const auto& b){return a.id<b.id;});
    QVector<Variable> result;result.reserve(ordered.size());qint64 key=0;
    for(const auto& d:ordered)result.append(variableFromDefinition(d,++key));return result;
}

TelemetryBatch recordableWireBatch(const TelemetryBatch& batch,const QVector<TelemetryDefinition>& definitions,
    const QHash<QString,qint64>& variableKeys)
{
    TelemetryBatch wire=batch;
    wire.updates.clear();
    wire.updates.reserve(batch.updates.size());
    QSet<int> seen;
    for(const auto& update:batch.updates) {
        const int index=update.telemetryIndex;
        if(index<0||index>=definitions.size()||seen.contains(index))continue;
        const auto& definition=definitions.at(index);
        if((definition.isDerived&&!definition.isDerivedBitField)||!variableKeys.contains(definition.id))continue;
        if(batch.conditionApplicability.value(index,TelemetryApplicability::Applicable)
           ==TelemetryApplicability::NotApplicable)continue;
        seen.insert(index);
        wire.updates.append(update);
    }
    return wire;
}

struct RawWireRecoveryContext {
    QString recordFile,session,decodeFingerprint,protocolIdentity;
    quint64 protocolGeneration=0;
    QVector<TelemetryDefinition> globalDefinitions;
    QHash<QString,qint64> variableKeys;
    std::shared_ptr<const HistoryDecodePlan> plan;
    QHash<QString,std::shared_ptr<LegacyFrameDecoder>> decodersByChannel;
};

RawWireReplayStats visitRawWireRange(const QString& record,const QString& session,
    const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation,
    const QString& expectedFingerprint,qint64 firstSequence,qint64 outputFromSequence,
    qint64 rawCommittedUpper,const std::atomic_bool& cancel,
    const RawWirePacketVisitor& visitor,const RawWireRecoveryProgress& progress,
    RawWireReplayState* continuation)
{
    RawWireReplayStats stats;stats.upperSequence=rawCommittedUpper;
    const auto fail=[&](const QString& message) {
        stats.error=message;stats.complete=false;
    };
    if(record.trimmed().isEmpty()||session.trimmed().isEmpty()||!protocol
        ||!visitor||firstSequence<1||outputFromSequence<1||rawCommittedUpper<0) {
        fail(QStringLiteral("恢复原始遥测参数无效。"));return stats;
    }
    if(rawCommittedUpper==0) {
        stats.cursor=firstSequence-1;stats.complete=true;return stats;
    }

    RawWireReplayState localState;
    RawWireReplayState& state=continuation?*continuation:localState;
    const QString absoluteRecord=QFileInfo(record).absoluteFilePath();
    QString protocolFingerprint;
    try {
        protocol->ensureCurrent(generation);
        protocolFingerprint=protocol->decodeFingerprint(generation);
    } catch(const std::exception& exception) {
        fail(QStringLiteral("恢复协议已失效：%1").arg(QString::fromUtf8(exception.what())));
        return stats;
    }
    if(expectedFingerprint.isEmpty()||protocolFingerprint!=expectedFingerprint) {
        fail(QStringLiteral("当前协议指纹与观测 sidecar 不匹配，拒绝原始追赶。"));return stats;
    }

    const bool newState=state.recordFile.isEmpty();
    if(newState) {
        if(firstSequence!=1) {
            fail(QStringLiteral("原始追赶从序号 %1 开始但没有恢复游标，必须从序号 1 重建流状态。")
                .arg(firstSequence));return stats;
        }
        state.recordFile=absoluteRecord;state.session=session;
        state.decodeFingerprint=protocolFingerprint;state.protocolIdentity=protocol->identity();
        state.protocolGeneration=generation;state.cursor=0;state.upperSequence=0;
        state.batchSequence=0;state.receiveMonotonic=true;state.complete=false;
    } else if(state.recordFile!=absoluteRecord||state.session!=session
        ||state.decodeFingerprint!=protocolFingerprint||state.protocolIdentity!=protocol->identity()
        ||state.protocolGeneration!=generation||state.cursor!=firstSequence-1) {
        fail(QStringLiteral("原始追赶游标与录制会话、协议代次或起始序号不匹配。"));return stats;
    }

    std::unique_ptr<HistoryRecordReader> reader;
    try {
        reader=HistorySql::retryTransientLocks([&] {
            auto candidate=std::make_unique<HistoryRecordReader>(absoluteRecord,
                QStringLiteral("catchup_raw_reader"));
            if(candidate->sessionId()!=session)
                HistorySql::fail(QStringLiteral("原始数据库 session 与追赶任务不匹配。"));
            // Primary-key lookup of the caller's committed fence.
            if(candidate->rawPacket(rawCommittedUpper).sequence!=rawCommittedUpper)
                HistorySql::fail(QStringLiteral("原始追赶上界尚未提交到 SQLite。"));
            // The continuing decoder already verified this sidecar for the
            // same session and fingerprint. Reopen only the raw batch readers.
            if(!state.recoveryContext) {
                const QString observationPath=rowObservationFile(QFileInfo(absoluteRecord).absolutePath(),
                    session,expectedFingerprint);
                if(!openExistingRowSQLite(observationPath,session,expectedFingerprint))
                    HistorySql::fail(QStringLiteral("找不到与当前 session/协议指纹配对的可读观测 sidecar。"));
            }
            return candidate;
        });
    } catch(const std::exception& exception) {
        fail(QStringLiteral("验证原始追赶来源失败：%1").arg(QString::fromUtf8(exception.what())));
        return stats;
    }

    QString error;
    if(!state.recoveryContext) {
        auto context=std::make_shared<RawWireRecoveryContext>();
        context->recordFile=absoluteRecord;context->session=session;
        context->decodeFingerprint=protocolFingerprint;context->protocolIdentity=protocol->identity();
        context->protocolGeneration=generation;
        try {
            protocol->configure(generation,[&](const auto& definitions,const auto&) {
                context->globalDefinitions=definitions;
            });
        } catch(const std::exception& exception) {
            fail(QStringLiteral("恢复协议配置读取失败：%1").arg(QString::fromUtf8(exception.what())));
            return stats;
        }
        QStringList allIds;allIds.reserve(context->globalDefinitions.size());
        for(const auto& definition:context->globalDefinitions)allIds.append(definition.id);
        for(const auto& variable:variables(context->globalDefinitions))
            context->variableKeys.insert(variable.id,variable.key);
        context->plan=protocol->queryPlan(generation,allIds,&error);
        if(!context->plan) {fail(QStringLiteral("恢复协议路由计划失败：%1").arg(error));return stats;}
        state.recoveryContext=std::move(context);
    } else if(state.recoveryContext->recordFile!=absoluteRecord
        ||state.recoveryContext->session!=session
        ||state.recoveryContext->decodeFingerprint!=protocolFingerprint
        ||state.recoveryContext->protocolIdentity!=protocol->identity()
        ||state.recoveryContext->protocolGeneration!=generation) {
        fail(QStringLiteral("原始追赶解码上下文与会话或协议不匹配。"));return stats;
    }
    auto& recoveryContext=*state.recoveryContext;
    const auto& plan=recoveryContext.plan;

    // The raw log records epoch changes sparsely. Require this metadata instead
    // of guessing a device epoch or merging streams when it is absent.
    std::unique_ptr<HistorySql::Connection> boundaryConnection;
    struct EpochBoundary {
        qint64 sequence;
        QString source,channel,epoch;
    };
    QHash<QString,int> streamIndices;
    QHash<QString,QString> epochByStream;
    QHash<QString,int> channelClockIndices;
    for(int index=0;index<state.streams.size();++index) {
        const auto& stream=state.streams.at(index);
        const QString key=stream.source+QChar(0x1f)+stream.channel;
        streamIndices.insert(key,index);epochByStream.insert(key,stream.epoch);
    }
    for(int index=0;index<state.channelClocks.size();++index)
        channelClockIndices.insert(state.channelClocks.at(index).channel,index);
    try {
        boundaryConnection=HistorySql::retryTransientLocks([&] {
            auto connection=std::make_unique<HistorySql::Connection>(absoluteRecord,true,
                QStringLiteral("catchup_epoch_reader"));
            auto table=HistorySql::sql(connection->db,
                QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_boundary'"));
            if(!table.next()) {
                if(table.lastError().isValid())HistorySql::fail(table.lastError(),table,"step");
                HistorySql::fail(QStringLiteral("原始记录没有 record_boundary，无法安全恢复来源 epoch。"));
            }
            return connection;
        });
    } catch(const std::exception& exception) {
        fail(QStringLiteral("读取原始 epoch 元数据失败：%1").arg(QString::fromUtf8(exception.what())));
        return stats;
    }

    auto& decoders=recoveryContext.decodersByChannel;
    qint64 nextSequence=firstSequence;
    qint64 packetBatchCount=0;
    while(nextSequence<=rawCommittedUpper) {
        if(cancel.load(std::memory_order_relaxed)) {
            stats.error=QStringLiteral("CANCELLED");return stats;
        }
        QVector<RawHistoryPacket> packets;
        QVector<EpochBoundary> boundaries;
        try {
            packets=HistorySql::retryTransientLocks([&] {
                return reader->readBatch(state.cursor,rawCommittedUpper,256);
            });
            if(!packets.isEmpty()) {
                // Raw packets and boundaries below this fence are immutable.
                // Finish both reads before altering replay state or invoking a
                // consumer. A retry starts a fresh statement for the same page.
                boundaries=HistorySql::retryTransientLocks([&] {
                    QSqlQuery rows(boundaryConnection->db);
                    rows.setForwardOnly(true);
                    if(!rows.prepare(QStringLiteral("SELECT seq,source,channel,epoch FROM record_boundary "
                        "WHERE seq>? AND seq<=? ORDER BY seq")))
                        HistorySql::fail(rows.lastError(),rows,"prepare");
                    rows.addBindValue(state.cursor);
                    rows.addBindValue(packets.last().sequence);
                    HistorySql::exec(rows);
                    QVector<EpochBoundary> result;
                    while(rows.next())
                        result.append({rows.value(0).toLongLong(),rows.value(1).toString(),
                            rows.value(2).toString(),rows.value(3).toString()});
                    if(rows.lastError().isValid())HistorySql::fail(rows.lastError(),rows,"step");
                    return result;
                });
            }
        } catch(const std::exception& exception) {
            fail(QStringLiteral("读取已提交原始包失败：%1").arg(QString::fromUtf8(exception.what())));
            return stats;
        }
        if(packets.isEmpty()) {
            fail(QStringLiteral("原始记录序号 %1 至 %2 不完整，不能宣告追赶完成。")
                .arg(nextSequence).arg(rawCommittedUpper));return stats;
        }
        qsizetype nextBoundary=0;
        for(const auto& packet:packets) {
            if(cancel.load(std::memory_order_relaxed)) {
                stats.error=QStringLiteral("CANCELLED");return stats;
            }
            if(packet.sequence!=nextSequence) {
                fail(QStringLiteral("原始包序号不连续：期望 %1，实际 %2。")
                    .arg(nextSequence).arg(packet.sequence));return stats;
            }
            while(nextBoundary<boundaries.size()&&boundaries.at(nextBoundary).sequence<=packet.sequence) {
                const auto& boundary=boundaries.at(nextBoundary++);
                const QString key=boundary.source+QChar(0x1f)+boundary.channel;
                epochByStream.insert(key,boundary.epoch);
                const int streamIndex=streamIndices.value(key,-1);
                if(streamIndex>=0)state.streams[streamIndex].epoch=boundary.epoch;
            }

            const QString streamKey=packet.source+QChar(0x1f)+packet.channel;
            int streamIndex=streamIndices.value(streamKey,-1);
            if(streamIndex<0) {
                RawWireStreamState stream;stream.source=packet.source;stream.channel=packet.channel;
                stream.epoch=epochByStream.value(streamKey);
                streamIndex=state.streams.size();state.streams.append(stream);streamIndices.insert(streamKey,streamIndex);
            }
            auto& stream=state.streams[streamIndex];
            if(stream.epoch.isEmpty()) {
                fail(QStringLiteral("原始包序号 %1 的 source/channel 没有 epoch 边界记录。")
                    .arg(packet.sequence));return stats;
            }
            const QString packetEpoch=stream.epoch;
            if(stream.hasPacket&&packet.receiveNs<stream.lastTimeNs)state.receiveMonotonic=false;
            stream.epoch=packetEpoch;stream.lastTimeNs=packet.receiveNs;stream.lastSequence=packet.sequence;
            stream.hasPacket=true;

            int channelClockIndex=channelClockIndices.value(packet.channel,-1);
            if(channelClockIndex<0) {
                RawWireChannelClockState channelClock;channelClock.channel=packet.channel;
                channelClockIndex=state.channelClocks.size();state.channelClocks.append(channelClock);
                channelClockIndices.insert(packet.channel,channelClockIndex);
            }
            auto& channelClock=state.channelClocks[channelClockIndex];
            if(channelClock.hasPacket&&channelClock.lastTimeNs>packet.receiveNs)++channelClock.timeSegment;
            channelClock.lastTimeNs=packet.receiveNs;channelClock.hasPacket=true;

            QString physicalChannel;QStringList physicalSources;bool dynamics=false;
            if(!HistoryChannelIdentity::parse(packet.channel,&physicalChannel,&physicalSources,&dynamics)) {
                fail(QStringLiteral("原始包序号 %1 的录制通道身份无法解码。").arg(packet.sequence));return stats;
            }
            const QString channelKey=packet.channel;
            auto decoderIt=decoders.find(channelKey);
            if(decoderIt==decoders.end()) {
                auto decoder=std::make_shared<LegacyFrameDecoder>();
                if(!plan->configureDecoder(decoder.get(),&error,packet.channel)) {
                    fail(QStringLiteral("通道 %1 没有可恢复的协议来源：%2").arg(packet.channel,error));return stats;
                }
                decoderIt=decoders.insert(channelKey,std::move(decoder));
            }
            RawWirePacketReplay event;event.packet=packet;
            event.token={session,packet.sequence};event.epoch=packetEpoch;event.physicalChannel=physicalChannel;
            event.udpTimeSegment=channelClock.timeSegment;
            event.warmupOnly=packet.sequence<outputFromSequence;
            DatagramRoutingSlice activeSlice;DatagramRoutingSummary routingSummary;int logicalOrdinal=0;
            routeTelemetryDatagram(packet.raw,dynamics,
                decoderIt.value()->datagramFraming(),[&](const QByteArray& frame,bool,bool canonical,bool) {
                    ++logicalOrdinal;++stats.logicalFrames;
                    TelemetryBatch batch;QString decodeError;
                    if(!decoderIt.value()->decodePacket(frame,packet.receiveNs,&batch,&decodeError,canonical)) {
                        event.failures.append({physicalChannel,logicalOrdinal,activeSlice.offset,
                            activeSlice.length,decodeError});++stats.rejectedFrames;return true;
                    }
                    for(auto update=batch.updates.begin();update!=batch.updates.end();++update) {
                        if(update->telemetryIndex<0||update->telemetryIndex>=plan->decodeIndices.size()) {
                            decodeError=QStringLiteral("恢复解码输出的 telemetryIndex 越界。");break;
                        }
                        update->telemetryIndex=plan->decodeIndices.at(update->telemetryIndex);
                    }
                    if(!decodeError.isEmpty()) {
                        fail(decodeError);return false;
                    }
                    QHash<int,TelemetryApplicability> applicability;
                    for(auto it=batch.conditionApplicability.cbegin();it!=batch.conditionApplicability.cend();++it) {
                        if(it.key()<0||it.key()>=plan->decodeIndices.size()) {
                            fail(QStringLiteral("恢复条件索引与会话协议不匹配。"));return false;
                        }
                        applicability.insert(plan->decodeIndices.at(it.key()),it.value());
                    }
                    batch.conditionApplicability=std::move(applicability);
                    batch.batchSequence=++state.batchSequence;batch.timestampNs=packet.receiveNs;
                    batch.rawRecord=event.token;batch.logicalFrameOrdinal=logicalOrdinal;
                    batch.decodeGeneration=generation;batch.sourceChannel=packet.channel;
                    batch.observation={QStringLiteral("udp://")+packet.source,packetEpoch,
                        QStringLiteral("GROUND_RECEIVE_UTC"),channelClock.timeSegment};
                    event.frames.append(recordableWireBatch(batch,recoveryContext.globalDefinitions,recoveryContext.variableKeys));
                    ++stats.decodedFrames;
                    return true;
                },nullptr,&activeSlice,&routingSummary);
            if(!stats.error.isEmpty())return stats;
            if(routingSummary.malformedEnvelope) {
                event.malformedEnvelope=true;
                const int failureOffset=qMax(0,routingSummary.failureOffset);
                event.failures.append({physicalChannel,0,failureOffset,
                    qMax(0,int(packet.raw.size())-failureOffset),routingSummary.failure});
                ++stats.rejectedFrames;
            }
            if(cancel.load(std::memory_order_relaxed)) {
                stats.error=QStringLiteral("CANCELLED");return stats;
            }
            if(visitor&&!visitor(event)) {
                fail(QStringLiteral("原始追赶消费者在完整 packet 边界停止。"));return stats;
            }
            state.cursor=packet.sequence;state.upperSequence=rawCommittedUpper;
            ++stats.packets;stats.rawPayloadBytes+=packet.raw.size();
            ++packetBatchCount;nextSequence=packet.sequence+1;
            if(progress&&packetBatchCount%256==0)progress(state.cursor,rawCommittedUpper);
        }
    }
    stats.cursor=state.cursor;stats.complete=state.cursor==rawCommittedUpper;
    state.complete=stats.complete;state.protocolIdentity=protocol->identity();
    state.protocolGeneration=generation;state.decodeFingerprint=protocolFingerprint;
    if(stats.complete&&progress)progress(stats.cursor,rawCommittedUpper);
    return stats;
}

DecodeStats decodeRaw(const QString& record,const QString& session,const std::shared_ptr<HistoryCurrentProtocol>& protocol,
    quint64 generation,const QStringList& ids,qint64 from,qint64 to,qint64 upper,const std::atomic_bool& cancel,
    const std::function<bool(const Observation&,const Variable&,const Domain&)>& visitor,
    const std::function<void(qint64)>& progress,qint64 afterSequence,
    const ReplayDecodeState* replaySeed,ReplayDecodeState* replayStateOut,
    std::optional<Range> outputRange)
{
    QElapsedTimer complete;complete.start();DecodeStats stats;bool keepReading=true;
    protocol->ensureCurrent(generation);QString error;
    const auto plan=protocol->queryPlan(generation,ids,&error);if(!plan)HistorySql::fail(error);
    const QSet<QString> requestedIds(ids.cbegin(),ids.cend());
    QVector<TelemetryDefinition> all;protocol->configure(generation,[&](const auto& d,const auto&){all=d;});
    QHash<QString,Variable> vars;for(const auto& v:variables(all))vars.insert(v.id,v);
    stats.definitionCount=all.size();stats.decodeDefinitionCount=plan->definitions.size();stats.requestedCount=ids.size();
    struct RuntimeStateSample {TelemetryRuntimeValue runtime;Domain domain;qint64 sequence=0,receiveNs=0;int logical=0;
        TelemetryApplicability applicability=TelemetryApplicability::Applicable;};
    struct Context {TelemetryStore store;TelemetryManager manager{&store};LegacyFrameDecoder decoder;TelemetryBatch effective;
        QHash<qint64,int> latestIndices,validIndices;
        QVector<std::optional<RuntimeStateSample>> latestRuntime,validRuntime;
        Domain domain;QString epoch;qint64 lastTime=std::numeric_limits<qint64>::min(),lastSequence=0,segmentStartSequence=0;
        qint64 gapThreshold=2000000000LL;QVector<qint64> cadence;};
    std::map<QString,std::unique_ptr<Context>> contexts;qint64 nextDomain=0;
    HistoryRecordReader reader(record);auto metadata=reader.recordingMetadata();upper=qMin(upper,metadata.upperSequence);
    QHash<QString,QMap<qint64,QString>> boundaries;
    {HistorySql::Connection raw(record,true);auto exists=HistorySql::sql(raw.db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_boundary'");const bool present=exists.next();exists.finish();
        if(present){QSqlQuery events(raw.db);events.prepare("SELECT seq,source,channel,epoch FROM record_boundary WHERE seq<=? ORDER BY seq");events.addBindValue(upper);HistorySql::exec(events);while(events.next())boundaries[events.value(1).toString()+QChar(0x1f)+events.value(2).toString()].insert(events.value(0).toLongLong(),events.value(3).toString());}}
    const qint64 outputFrom=outputRange?outputRange->first:from;
    const qint64 outputTo=outputRange?outputRange->last:to;
    const auto protocolFingerprint=protocol->decodeFingerprint(generation);
    ReplayDecodeState seedCopy;
    const ReplayDecodeState* seed=replaySeed;
    if(replaySeed){seedCopy=*replaySeed;seed=&seedCopy;}
    if(replayStateOut) {
        if(seed)*replayStateOut=*seed;
        else *replayStateOut=ReplayDecodeState{};
        replayStateOut->protocolIdentity=protocol->identity();replayStateOut->protocolGeneration=generation;
        replayStateOut->decodeFingerprint=protocolFingerprint;replayStateOut->targetNs=to;
        replayStateOut->upperSequence=upper;replayStateOut->variableIds=ids;
        replayStateOut->decoderIds.clear();for(const auto& definition:plan->definitions)replayStateOut->decoderIds.append(definition.id);
        replayStateOut->complete=false;
    }
    QHash<QString,const ReplayStreamState*> seedStreams;
    if(seed)for(const auto& stream:seed->streams)
        if(stream.recordFile==record&&stream.session==session)
            seedStreams.insert(stream.source+QChar(0x1f)+stream.channel,&stream);
    for(auto it=seedStreams.cbegin();it!=seedStreams.cend();++it)nextDomain=qMax(nextDomain,it.value()->domain.key);
    bool seedStreamsCoverPlan=true;
    for(auto it=seedStreams.cbegin();it!=seedStreams.cend();++it) {
        const auto* stream=it.value();QSet<QString> streamIds;
        for(const auto& id:stream->variableIds)streamIds.insert(id);
        if(streamIds.size()!=stream->runtimeValues.size()){seedStreamsCoverPlan=false;break;}
        if(plan->requiresPriorState)
            for(const auto& id:plan->warmupIds)if(!streamIds.contains(id)){seedStreamsCoverPlan=false;break;}
        if(!seedStreamsCoverPlan)break;
    }
    const ReplaySourceState* seedSource=nullptr;
    if(seed)for(const auto& source:seed->sources)
        if(source.recordFile==record&&source.session==session){seedSource=&source;break;}
    QSet<QString> sourceSeedIds;
    if(seedSource)for(const auto& id:seedSource->decoderIds)sourceSeedIds.insert(id);
    bool seedCoversPlan=seedSource!=nullptr;
    if(plan->requiresPriorState&&seedCoversPlan)
        for(const auto& id:plan->warmupIds)if(!sourceSeedIds.contains(id)){seedCoversPlan=false;break;}
    const bool compatibleSeed=seed&&seed->protocolIdentity==protocol->identity()
        &&seed->protocolGeneration==generation&&seed->decodeFingerprint==protocolFingerprint
        &&seedCoversPlan&&seedStreamsCoverPlan&&seedSource->receiveMonotonic&&seed->targetNs<=outputFrom;
    const qint64 scanFrom=plan->requiresPriorState&&!compatibleSeed?from:outputFrom;
    const auto range=reader.packetRange(scanFrom,to,upper);
    if(!range.packetCount) {
        stats.configurationNs=stats.totalNs=complete.nsecsElapsed();
        if(replayStateOut)replayStateOut->complete=true;
        return stats;
    }
    const auto ensureContext=[&](const RawHistoryPacket& packet)->Context& {
        const QString key=packet.source+QChar(0x1f)+packet.channel;
        auto& context=contexts[key];
        if(context)return *context;
        QElapsedTimer configure;configure.start();context=std::make_unique<Context>();
        if(!context->store.initialize(plan->definitions,&error)||!plan->configureDecoder(&context->decoder,&error,packet.channel))HistorySql::fail(error);
        if(replayStateOut) {
            if(!visitor){context->latestRuntime.resize(plan->definitions.size());context->validRuntime.resize(plan->definitions.size());}
            const auto indexSamples=[&](const QVector<ReplayStateSample>& samples,QHash<qint64,int>& indices) {
                for(int index=0;index<samples.size();++index) {
                    const auto& sample=samples.at(index);
                    if(sample.recordFile==record&&sample.session==session
                        &&sample.domain.source==packet.source&&sample.domain.channel==packet.channel)
                        indices.insert(sample.variable.key,index);
                }
            };
            indexSamples(replayStateOut->latestSamples,context->latestIndices);
            indexSamples(replayStateOut->latestValidSamples,context->validIndices);
        }
        if(const auto seedFound=seedStreams.constFind(key);seedFound!=seedStreams.cend()) {
            const auto* saved=seedFound.value();
            if(saved->variableIds.size()!=saved->runtimeValues.size())
                HistorySql::fail(QStringLiteral("回放运行时状态结构不完整。"));
            QHash<QString,int> savedIndices;for(int index=0;index<saved->variableIds.size();++index)savedIndices.insert(saved->variableIds.at(index),index);
            bool completeSeed=true;
            for(int index=0;index<plan->definitions.size();++index) {
                const auto found=savedIndices.constFind(plan->definitions.at(index).id);
                if(found==savedIndices.cend()) {
                    if(plan->requiresPriorState&&plan->warmupIds.contains(plan->definitions.at(index).id))completeSeed=false;
                    continue;
                }
                context->store.restoreRuntimeValue(index,saved->runtimeValues.at(found.value()));
            }
            if(completeSeed) {
                context->domain=saved->domain;context->epoch=saved->epoch;context->lastTime=saved->lastTimeNs;
                context->lastSequence=saved->lastSequence;context->segmentStartSequence=saved->segmentStartSequence;
                context->gapThreshold=saved->gapThresholdNs;context->cadence=saved->cadenceNs;
            } else {
                context->store.resetRuntimeValues();context->domain={++nextDomain,packet.source,packet.channel,key,0};
                context->segmentStartSequence=packet.sequence;
                const auto events=boundaries.value(key);auto epoch=events.upperBound(packet.sequence);if(epoch!=events.begin()){--epoch;context->epoch=epoch.value();}
                if(replayStateOut)replayStateOut->diagnostics.insert(QStringLiteral("seed_fallback_missing_definitions"),true);
            }
        } else {
            context->domain={++nextDomain,packet.source,packet.channel,key,0};
            context->segmentStartSequence=packet.sequence;
            const auto events=boundaries.value(key);auto epoch=events.upperBound(packet.sequence);if(epoch!=events.begin()){--epoch;context->epoch=epoch.value();}
        }
        if(!context->manager.configureFormulas())HistorySql::fail(QStringLiteral("无法配置回放公式状态。"));
        context->decoder.prepareHistoryQueryExecution();
        QObject::connect(&context->manager,&TelemetryManager::batchAppliedDetailed,&context->manager,
            [c=context.get()](const auto& batch,qint64){c->effective=batch;},Qt::DirectConnection);
        stats.configurationNs+=configure.nsecsElapsed();return *context;
    };
    bool sourceReceiveMonotonic=true;
    const auto updateBoundary=[&](Context& context,const RawHistoryPacket& packet) {
        const QString key=packet.source+QChar(0x1f)+packet.channel;
        bool epochChanged=false;const auto domainEvents=boundaries.constFind(key);
        if(domainEvents!=boundaries.cend()) {
            const auto event=domainEvents.value().constFind(packet.sequence);
            if(event!=domainEvents.value().cend()&&event.value()!=context.epoch) {
                context.epoch=event.value();epochChanged=true;
            }
        }
        if(context.lastTime!=std::numeric_limits<qint64>::min()) {
            const qint64 delta=packet.receiveNs-context.lastTime;
            if(epochChanged||delta<0||delta>context.gapThreshold) {
                context.domain.key=++nextDomain;++context.domain.segment;
                context.segmentStartSequence=packet.sequence;
                context.store.resetRuntimeValues();context.manager.configureFormulas();context.cadence.clear();
                if(delta<0){sourceReceiveMonotonic=false;if(replayStateOut)replayStateOut->receiveMonotonic=false;}
            } else if(delta>0&&context.cadence.size()<64) {
                context.cadence.append(delta);
                if(context.cadence.size()==64) {auto times=context.cadence;std::sort(times.begin(),times.end());
                    context.gapThreshold=qMax<qint64>(2000000000LL,times[32]*10);}
            }
            if(delta<0){sourceReceiveMonotonic=false;if(replayStateOut)replayStateOut->receiveMonotonic=false;}
        }
        context.lastTime=packet.receiveNs;context.lastSequence=packet.sequence;
    };
    // A stateless repair needs only the gap/segment state that is in force at
    // the window start. Stored domain identities are interned from
    // (source,channel,clock,segment), so walking the whole prefix re-derives the
    // same numbering one row at a time. Prime that state from a bounded indexed
    // tail instead of visiting every prefix packet.
    // ponytail: 256 packets is ~10s of a 40ms stream, far above the 64-sample
    // cadence window; a segment that began earlier merely starts one domain
    // identity later, which costs one dictionary row and no data.
    stats.configurationNs=complete.nsecsElapsed();
    qint64 cursor=0;
    if(compatibleSeed) {
        qint64 seededThrough=0;
        for(const auto& source:seed->sources)
            if(source.recordFile==record&&source.session==session)
                seededThrough=qMax(seededThrough,source.throughSequence);
        cursor=qMax(seededThrough,afterSequence);
    } else if(!plan->requiresPriorState) {
        const qint64 metadataThrough=qMin(qMax(afterSequence,range.firstSequence-1),range.lastSequence);
        if(metadataThrough>0) {
            constexpr qint64 probeLimit=256;
            const qint64 probeAfter=qMax<qint64>(0,metadataThrough-probeLimit);
            QElapsedTimer readTimer;readTimer.start();
            const auto packets=reader.readMetadataTail(probeAfter,metadataThrough,int(probeLimit));
            stats.readNs+=readTimer.nsecsElapsed();
            for(const auto& packet:packets) {
                check(cancel);cursor=packet.sequence;++stats.metadataPackets;++stats.warmupPackets;
                auto& context=ensureContext(packet);updateBoundary(context,packet);
            }
            stats.metadataPrefixSkipped=qMax<qint64>(0,metadataThrough-probeAfter-qint64(packets.size()));
            cursor=qMax(cursor,metadataThrough);
            if(progress)progress(stats.metadataPackets);
        }
    }
    while(keepReading&&cursor<range.lastSequence) {
        check(cancel);protocol->ensureCurrent(generation);QElapsedTimer readTimer;readTimer.start();
        const auto packets=reader.readQueryBatch(cursor,range.lastSequence);stats.readNs+=readTimer.nsecsElapsed();
        if(packets.isEmpty())break;
        for(const auto& packet:packets) {
            if(!keepReading)break;check(cancel);cursor=packet.sequence;++stats.packets;
            stats.rawPayloadBytes+=packet.raw.size();if(packet.receiveNs<outputFrom||packet.sequence<=afterSequence)++stats.warmupPackets;
            auto& context=ensureContext(packet);updateBoundary(context,packet);int logical=0;
            // A seeded stateful stream can start at the first uncovered packet.
            // Without a seed, stateful formulas must still warm from sequence 1.
            if((!plan->requiresPriorState||compatibleSeed)
                &&(packet.sequence<=afterSequence||packet.receiveNs<outputFrom||packet.receiveNs>outputTo))continue;
            routeTelemetryDatagram(packet.raw,HistoryChannelIdentity::isDynamics(packet.channel),context.decoder.datagramFraming(),[&](const QByteArray& frame,bool,bool canonical,bool){
                if(!keepReading)return true;++logical;++stats.logicalFrames;TelemetryBatch decoded;QString failure;
                QElapsedTimer timer;timer.start();
                if(!context.decoder.decodePacket(frame,packet.receiveNs,&decoded,&failure,canonical)) {
                    ++stats.failedFrames;stats.decodeNs+=timer.nsecsElapsed();return false;
                }
                decoded.batchSequence=packet.sequence;decoded.timestampNs=packet.receiveNs;
                context.effective={};context.manager.applyBatch(decoded);stats.decodeNs+=timer.nsecsElapsed();
                if(packet.receiveNs<outputFrom||packet.receiveNs>outputTo||packet.sequence<=afterSequence)return true;
                QSet<int> seen;
                for(const auto& update:context.effective.updates) {
                    const int index=update.telemetryIndex;
                    if(index<0||index>=context.store.size()||seen.contains(index))continue;seen.insert(index);
                    const auto& definition=context.store.definition(index);
                    if(!requestedIds.contains(definition.id))continue;
                    const auto applicability=context.effective.conditionApplicability.value(index,TelemetryApplicability::Applicable);
                    if(applicability==TelemetryApplicability::NotApplicable)continue;
                    const auto& runtime=context.store.runtimeValue(index);
                    ++stats.observations;
                    if(replayStateOut&&!visitor) {
                        // State recovery needs only the last real update and last
                        // valid update; retain typed runtime values without creating
                        // and formatting every historical Observation.
                        RuntimeStateSample pending{runtime,context.domain,packet.sequence,packet.receiveNs,logical,applicability};
                        auto& latest=context.latestRuntime[index];
                        const auto newer=[&](const std::optional<RuntimeStateSample>& previous) {
                            return !previous||pending.domain.segment>previous->domain.segment
                                ||(pending.domain.segment==previous->domain.segment
                                    &&std::tie(pending.receiveNs,pending.sequence,pending.logical)
                                        >std::tie(previous->receiveNs,previous->sequence,previous->logical));
                        };
                        if(newer(latest))latest=pending;
                        auto& valid=context.validRuntime[index];
                        if(runtime.quality==DataQuality::Valid&&newer(valid))valid=std::move(pending);
                        continue;
                    }
                    const auto variable=vars.constFind(definition.id);
                    if(variable==vars.cend())HistorySql::fail("解码输出没有稳定变量键。");
                    auto observation=observationFromRuntime(definition,runtime,variable->key,packet.sequence,logical,0,packet.receiveNs,context.domain.key);
                    observation.applicability=applicability;++stats.observationsMaterialized;
                    rememberReplaySample(replayStateOut,record,session,observation,variable.value(),context.domain,
                        &context.latestIndices,&context.validIndices);
                    if(visitor&&!visitor(observation,variable.value(),context.domain)){keepReading=false;return true;}
                }
                return true;
            });
            if(progress&&((stats.packets+stats.metadataPackets)%2048==0))progress(stats.packets+stats.metadataPackets);
        }
    }
    for(const auto& [key,context]:contexts) {
        stats.fieldExtractions+=context->decoder.workProfile().fieldExtractions;
        if(replayStateOut) {
            if(!visitor)for(int index=0;index<context->latestRuntime.size();++index) {
                const auto& latest=context->latestRuntime.at(index);
                const auto& valid=context->validRuntime.at(index);
                const auto materialize=[&](const std::optional<RuntimeStateSample>& pending) {
                    if(!pending)return;
                    const auto& definition=context->store.definition(index);
                    const auto variable=vars.constFind(definition.id);
                    if(variable==vars.cend())HistorySql::fail("回放状态缺少稳定变量键。");
                    auto observation=observationFromRuntime(definition,pending->runtime,variable->key,
                        pending->sequence,pending->logical,0,pending->receiveNs,pending->domain.key);
                    observation.applicability=pending->applicability;++stats.observationsMaterialized;
                    rememberReplaySample(replayStateOut,record,session,observation,variable.value(),pending->domain,
                        &context->latestIndices,&context->validIndices);
                };
                materialize(latest);
                if(valid&&(!latest||latest->runtime.quality!=DataQuality::Valid
                    ||valid->sequence!=latest->sequence||valid->logical!=latest->logical
                    ||valid->domain.segment!=latest->domain.segment))materialize(valid);
            }
            ReplayStreamState stream;stream.recordFile=record;stream.session=session;stream.source=context->domain.source;
            stream.channel=context->domain.channel;stream.epoch=context->epoch;stream.domain=context->domain;
            stream.lastTimeNs=context->lastTime;stream.lastSequence=context->lastSequence;
            stream.segmentStartSequence=context->segmentStartSequence;
            stream.gapThresholdNs=context->gapThreshold;stream.cadenceNs=context->cadence;
            stream.variableIds.reserve(plan->definitions.size());stream.runtimeValues.reserve(plan->definitions.size());
            for(int index=0;index<plan->definitions.size();++index) {
                stream.variableIds.append(plan->definitions.at(index).id);stream.runtimeValues.append(context->store.runtimeValue(index));
            }
            bool replaced=false;
            for(auto& existing:replayStateOut->streams)
                if(existing.recordFile==record&&existing.session==session&&existing.source==stream.source&&existing.channel==stream.channel) {
                    existing=std::move(stream);replaced=true;break;
                }
            if(!replaced)replayStateOut->streams.append(std::move(stream));
            const QString identity=replayStreamIdentity(record,session,context->domain.source,context->domain.channel);
            replayStateOut->streamBoundaries.insert(identity,
                session+QChar(31)+QString::number(context->domain.segment));
            replayStateOut->lastFrameTimes.insert(identity,
                QString::number(context->lastTime));
        }
    }
    if(replayStateOut) {
        replayStateOut->complete=keepReading&&!cancel.load();replayStateOut->targetNs=to;
        replayStateOut->decoderIds.clear();for(const auto& definition:plan->definitions)replayStateOut->decoderIds.append(definition.id);
        bool sourceFound=false;
        for(auto& source:replayStateOut->sources)if(source.recordFile==record&&source.session==session) {
            source.upperSequence=upper;source.throughSequence=qMax(source.throughSequence,cursor);
            source.receiveMonotonic=source.receiveMonotonic&&sourceReceiveMonotonic;
            source.decoderIds.clear();for(const auto& definition:plan->definitions)source.decoderIds.append(definition.id);
            sourceFound=true;
        }
        if(!sourceFound) {
            ReplaySourceState source;source.recordFile=record;source.session=session;source.upperSequence=upper;
            source.throughSequence=cursor;source.receiveMonotonic=sourceReceiveMonotonic;
            for(const auto& definition:plan->definitions)source.decoderIds.append(definition.id);
            replayStateOut->sources.append(std::move(source));
        }
        replayStateOut->diagnostics.insert(QStringLiteral("raw_physical_packets"),
            replayStateOut->diagnostics.value(QStringLiteral("raw_physical_packets")).toInteger()+stats.packets);
        replayStateOut->diagnostics.insert(QStringLiteral("metadata_packets"),
            replayStateOut->diagnostics.value(QStringLiteral("metadata_packets")).toInteger()+stats.metadataPackets);
        replayStateOut->diagnostics.insert(QStringLiteral("raw_payload_bytes"),
            replayStateOut->diagnostics.value(QStringLiteral("raw_payload_bytes")).toInteger()+stats.rawPayloadBytes);
    }
    stats.totalNs=complete.nsecsElapsed();return stats;
}
QJsonArray recordingBounds(const HistoryQueryRequest& request){
    if(request.useFixedBounds)return request.fixedBounds;
    QStringList files;if(!request.recordFile.isEmpty())files.append(request.recordFile);
    else for(const auto& name:QDir(request.root).entryList({"*.sqlite"},QDir::Files,QDir::Name))files.append(QDir(request.root).filePath(name));
    QJsonArray bounds;for(const auto& file:files){try{HistoryRecordReader reader(file);const auto m=reader.recordingMetadata();
        if(m.upperSequence&&m.maxReceiveNs>=request.fromNs&&m.minReceiveNs<=request.toNs)bounds.append(QJsonObject{{"file",file},{"record_file",file},{"session",m.sessionId},{"upper_sequence",QString::number(m.upperSequence)},{"min_receive_ns",QString::number(m.minReceiveNs)},{"max_receive_ns",QString::number(m.maxReceiveNs)}});
    }catch(const std::exception& error){
        HistorySql::fail(QStringLiteral("无法读取历史记录 %1：%2")
            .arg(QFileInfo(file).fileName(),QString::fromUtf8(error.what())));
    }}
    return bounds;
}
bool isSimple(const QJsonObject& m){return m.value("sample_store").toString()=="persistent-observations-v1";}
QJsonObject manifest(const QString& file){HistorySql::Connection db(file,true);auto q=HistorySql::sql(db.db,"SELECT json FROM indexed_manifest WHERE id=1");if(!q.next())HistorySql::fail("历史查询描述不存在。");return QJsonDocument::fromJson(q.value(0).toByteArray()).object();}
QJsonObject writeDescriptor(const QString& file,const QJsonObject& definition){
    QDir().mkpath(QFileInfo(file).absolutePath());HistorySql::Connection db(file);
    HistorySql::sql(db.db,"CREATE TABLE IF NOT EXISTS indexed_manifest(id INTEGER PRIMARY KEY,json TEXT NOT NULL,sampling TEXT NOT NULL)");
    QSqlQuery q(db.db);q.prepare("INSERT OR REPLACE INTO indexed_manifest VALUES(1,?,?)");
    q.addBindValue(QString::fromUtf8(QJsonDocument(definition).toJson(QJsonDocument::Compact)));q.addBindValue(definition.value("sampling").toString("raw"));HistorySql::exec(q);return definition;
}
QJsonObject restoreReplayState(const HistoryQueryRequest& input,const QString& descriptor,
    const std::atomic_bool& cancel,std::shared_ptr<ReplayDecodeState>* stateOut,const ReplayProgress& progress)
{
    QElapsedTimer totalTimer;totalTimer.start();check(cancel);
    if(!input.currentProtocol||!input.currentProtocol->isLoaded())HistorySql::fail(QStringLiteral("请先加载当前遥测协议。"));
    input.currentProtocol->ensureCurrent(input.protocolGeneration);
    if(input.timeBasis==QStringLiteral("production"))HistorySql::fail(QStringLiteral("当前协议没有星时时钟契约。"));
    QVector<TelemetryDefinition> definitions;QJsonObject protocolMetadata;
    input.currentProtocol->configure(input.protocolGeneration,[&](const auto& defs,const auto& metadata){definitions=defs;protocolMetadata=metadata;});
    const auto allVariables=variables(definitions);QHash<QString,Variable> variableById;
    for(const auto& variable:allVariables)variableById.insert(variable.id,variable);
    QStringList ids=input.ids;
    if(input.allTelemetry){ids.clear();for(const auto& variable:allVariables)ids.append(variable.id);}
    // Replay used to re-derive formula state for every telemetry in the
    // protocol even though the cursor only ever displays a handful. Narrow the
    // recovery scope to the displayed selection; the query plan still pulls in
    // whatever prior state those variables depend on.
    // ponytail: an empty selection keeps the previous all-telemetry behaviour.
    if(!input.stateIds.isEmpty()) {
        QStringList narrowed;
        for(const auto& id:ids)if(input.stateIds.contains(id))narrowed.append(id);
        if(!narrowed.isEmpty())ids=narrowed;
    }
    ids.removeDuplicates();if(ids.isEmpty())HistorySql::fail(QStringLiteral("回放没有可恢复的遥测变量。"));
    const QString fingerprint=input.currentProtocol->decodeFingerprint(input.protocolGeneration);
    const auto selected=candidate();
    const QString numericRoot=input.observationRoot.isEmpty()?input.root:input.observationRoot;
    const QJsonArray bounds=recordingBounds(input);if(bounds.isEmpty())HistorySql::fail(QStringLiteral("所选回放范围没有可读取的原始记录。"));
    auto state=std::make_shared<ReplayDecodeState>();state->protocolIdentity=input.currentProtocol->identity();
    state->protocolGeneration=input.protocolGeneration;state->decodeFingerprint=fingerprint;
    state->targetNs=input.fromNs;state->variableIds=ids;state->receiveMonotonic=true;
    QString planError;
    const auto statePlanOwner=input.currentProtocol->queryPlan(input.protocolGeneration,ids,&planError);
    if(!statePlanOwner)HistorySql::fail(planError);
    const auto& statePlan=*statePlanOwner;
    QStringList statefulIds=statePlan.warmupIds;
    statefulIds.removeDuplicates();
    if(statePlan.requiresPriorState&&statefulIds.isEmpty())statefulIds=ids;

    QJsonObject variableMetadata;
    for(const auto& variable:allVariables)if(ids.contains(variable.id)) {
        QJsonObject enums;for(auto it=variable.enums.cbegin();it!=variable.enums.cend();++it)
            enums.insert(QString::number(it.key()),it.value());
        variableMetadata.insert(variable.id,QJsonObject{{QStringLiteral("name"),variable.name},
            {QStringLiteral("unit"),variable.unit},{QStringLiteral("data_type"),int(variable.type)},
            {QStringLiteral("has_enum"),variable.state},{QStringLiteral("enum"),enums},
            {QStringLiteral("key"),QString::number(variable.key)},{QStringLiteral("bit_width"),variable.bitWidth}});
    }
    QJsonArray sourceManifests;QJsonObject perSourceStats;
    qint64 aggregateRawPackets=0,aggregateMetadataPackets=0,aggregateRawBytes=0,aggregateFieldExtractions=0;
    int sourceIndex=0;
    for(const auto& boundValue:bounds) {
        check(cancel);input.currentProtocol->ensureCurrent(input.protocolGeneration);
        auto source=boundValue.toObject();
        const QString record=source.value(QStringLiteral("record_file")).toString(
            source.value(QStringLiteral("file")).toString());
        const QString session=source.value(QStringLiteral("session")).toString();
        const qint64 upper=integer(source,"upper_sequence");
        if(record.isEmpty()||session.isEmpty())HistorySql::fail(QStringLiteral("回放来源缺少原始文件或session。"));
        state->upperSequence=qMax(state->upperSequence,upper);
        HistoryRecordReader reader(record);const auto recording=reader.recordingMetadata();
        if(recording.sessionId!=session||recording.upperSequence<upper)
            HistorySql::fail(QStringLiteral("回放原始记录session或已提交上界发生变化。"));
        const auto prefix=reader.packetRange(recording.minReceiveNs,input.fromNs,upper);
        const qint64 prefixUpper=prefix.packetCount?prefix.lastSequence:0;
        source.insert(QStringLiteral("record_file"),record);source.insert(QStringLiteral("session"),session);
        source.insert(QStringLiteral("upper_sequence"),QString::number(upper));
        source.insert(QStringLiteral("raw_candidate"),selected==Candidate::Raw);
        source.insert(QStringLiteral("backend"),selected==Candidate::Raw?QStringLiteral("raw"):QStringLiteral("sqlite"));
        qint64 storedVariables=0,storedLatestRows=0;
        QStringList completeIds;
        QHash<QString,QVector<Range>> coverageById;
        QStringList storedIds;
        QHash<QString,Variable> storedById;QHash<qint64,Variable> storedByKey;
        QHash<qint64,Domain> storedDomains;
        std::unique_ptr<ObservationStore> store;
        const QString rowFile = rowFileForRecording(record, session, fingerprint);
        const QString sampleFile = QFileInfo::exists(rowFile)
            ? rowFile : readableObservationFile(record,numericRoot,session,fingerprint);
        if(selected!=Candidate::Raw) {
            // Replay state recovery only reads coverage, variables, domains and
            // latest rows. Never open the recording writable here: a live
            // recorder owns that file, and a second writable connection would
            // surface SQLITE_BUSY as a recording failure that stops decoding.
            store = sampleFile == rowFile
                ? openExistingRowSQLite(sampleFile, session, fingerprint)
                : openExistingSQLite(sampleFile, session, fingerprint);
            if(store) {
                for(const auto& variable:store->variables()) {
                    storedById.insert(variable.id,variable);storedByKey.insert(variable.key,variable);
                }
                for(const auto& domain:store->domains())storedDomains.insert(domain.key,domain);
                QStringList reuseIds=ids;
                for(const auto& id:statefulIds)if(!reuseIds.contains(id))reuseIds.append(id);
                for(const auto& id:reuseIds) {
                    const auto current=variableById.constFind(id),saved=storedById.constFind(id);
                    if(prefixUpper<=0||current==variableById.cend()||saved==storedById.cend())continue;
                    const auto coverage=store->coverage(saved->key,upper);
                    coverageById.insert(id,coverage);
                    const bool hasCoverage=std::any_of(coverage.cbegin(),coverage.cend(),[&](const Range& range){
                        return range.first<=prefixUpper&&range.last>=1;
                    });
                    if(!hasCoverage)continue;
                    storedIds.append(id);
                    if(!missingSpan(coverage,{1,prefixUpper}))completeIds.append(id);
                }
            }
        }
        DecodeStats sourceStats;QElapsedTimer sourceTimer;sourceTimer.start();
        QStringList prefetchIds;
        for(const auto& id:statefulIds)if(!completeIds.contains(id))prefetchIds.append(id);
        if(prefix.packetCount>0&&!prefetchIds.isEmpty()) {
            if(progress)progress({{QStringLiteral("phase"),prefetchIds.isEmpty()
                    ?QStringLiteral("restore_latest_state"):QStringLiteral("restore_formula_state")},
                {QStringLiteral("source"),QFileInfo(record).fileName()},
                {QStringLiteral("source_index"),sourceIndex},{QStringLiteral("source_count"),bounds.size()},
                {QStringLiteral("scanned_packets"),0},{QStringLiteral("estimated_total_packets"),QString::number(prefixUpper)},
                {QStringLiteral("requested_state_ids"),prefetchIds.size()},
                {QStringLiteral("reused_complete_ids"),completeIds.size()},
                {QStringLiteral("raw_packets_read"),QString::number(aggregateRawPackets)},
                {QStringLiteral("metadata_packets"),QString::number(aggregateMetadataPackets)},
                {QStringLiteral("elapsed_ms"),double(sourceTimer.nsecsElapsed())/1000000.0}});
            sourceStats=decodeRaw(record,session,input.currentProtocol,input.protocolGeneration,prefetchIds,
                recording.minReceiveNs,input.fromNs,upper,cancel,
                {},
                [&](qint64 packets){if(!progress)return;progress({
                    {QStringLiteral("phase"),QStringLiteral("restore_formula_state")},
                    {QStringLiteral("source"),QFileInfo(record).fileName()},
                    {QStringLiteral("source_index"),sourceIndex},{QStringLiteral("source_count"),bounds.size()},
                    {QStringLiteral("scanned_packets"),QString::number(packets)},
                    {QStringLiteral("estimated_total_packets"),QString::number(prefixUpper)},
                    {QStringLiteral("requested_state_ids"),prefetchIds.size()},
                    {QStringLiteral("reused_complete_ids"),completeIds.size()},
                    {QStringLiteral("raw_packets_read"),QString::number(aggregateRawPackets+packets)},
                    {QStringLiteral("metadata_packets"),QString::number(aggregateMetadataPackets)},
                    {QStringLiteral("elapsed_ms"),double(sourceTimer.nsecsElapsed())/1000000.0}});},
                0,state.get(),state.get(),Range{recording.minReceiveNs,input.fromNs});
        } else if(prefix.packetCount>0) {
            if(progress)progress({{QStringLiteral("phase"),QStringLiteral("scan_stream_metadata")},
                {QStringLiteral("source"),QFileInfo(record).fileName()},
                {QStringLiteral("source_index"),sourceIndex},{QStringLiteral("source_count"),bounds.size()},
                {QStringLiteral("scanned_packets"),0},
                {QStringLiteral("estimated_total_packets"),QString::number(prefixUpper)},
                {QStringLiteral("raw_packets_read"),QString::number(aggregateRawPackets)},
                {QStringLiteral("metadata_packets"),QString::number(aggregateMetadataPackets)},
                {QStringLiteral("elapsed_ms"),double(sourceTimer.nsecsElapsed())/1000000.0}});
            sourceStats=scanReplayMetadata(record,session,upper,input.fromNs,cancel,state.get(),
                [&](const QJsonObject& value){if(progress)progress(value);});
        }
        // Reuse only observations from the current physical domain(s). The
        // domain-indexed LIMIT 1 lookup avoids ranking every historical row.
        if(store&&!storedIds.isEmpty()&&!state->streams.isEmpty()) {
            QVector<qint64> currentDomains;
            for(auto domain=storedDomains.cbegin();domain!=storedDomains.cend();++domain) {
                const bool active=std::any_of(state->streams.cbegin(),state->streams.cend(),[&](const ReplayStreamState& stream){
                    return stream.recordFile==record&&stream.session==session
                        &&stream.source==domain->source&&stream.channel==domain->channel
                        &&stream.domain.segment==domain->segment&&stream.domain.clock==domain->clock;
                });
                if(active)currentDomains.append(domain.key());
            }
            QVector<qint64> keys;for(const auto& id:storedIds)keys.append(storedById.value(id).key);
            if(!keys.isEmpty()&&!currentDomains.isEmpty()) {
                const ReadRequest stateRequest{keys,recording.minReceiveNs,input.fromNs,upper,false,0,currentDomains};
                for(const bool validOnly:{false,true})for(const auto& observation:store->latestByDomain(stateRequest,validOnly)) {
                    const auto foundVariable=storedByKey.constFind(observation.variable);
                    const auto domain=storedDomains.constFind(observation.domain);
                    if(foundVariable==storedByKey.cend()||domain==storedDomains.cend())continue;
                    const auto current=variableById.constFind(foundVariable->id);
                    if(current==variableById.cend())continue;
                    rememberReplaySample(state.get(),record,session,observation,current.value(),domain.value());
                    ++storedLatestRows;
                }
                storedVariables=completeIds.size();
            }
        }
        const QStringList missingIds=[&](){QStringList missing;for(const auto& id:ids)
            if(!completeIds.contains(id)&&!prefetchIds.contains(id))missing.append(id);return missing;}();
        if(prefix.packetCount>0&&!missingIds.isEmpty()) {
            const auto reverseStats=restoreStatelessReverse(record,session,recording.minReceiveNs,input.fromNs,
                input.currentProtocol,input.protocolGeneration,definitions,missingIds,coverageById,
                cancel,state.get(),[&](const QJsonObject& value){
                    if(!progress)return;QJsonObject update=value;
                    update.insert(QStringLiteral("source_index"),sourceIndex);
                    update.insert(QStringLiteral("source_count"),bounds.size());
                    update.insert(QStringLiteral("reused_complete_ids"),completeIds.size());
                    update.insert(QStringLiteral("elapsed_ms"),double(sourceTimer.nsecsElapsed())/1000000.0);
                    progress(update);
                });
            sourceStats.packets+=reverseStats.packets;sourceStats.rawPayloadBytes+=reverseStats.rawPayloadBytes;
            sourceStats.logicalFrames+=reverseStats.logicalFrames;sourceStats.failedFrames+=reverseStats.failedFrames;
            sourceStats.observations+=reverseStats.observations;sourceStats.readNs+=reverseStats.readNs;
            sourceStats.observationsMaterialized+=reverseStats.observationsMaterialized;
            sourceStats.decodeNs+=reverseStats.decodeNs;sourceStats.totalNs+=reverseStats.totalNs;
            sourceStats.fieldExtractions+=reverseStats.fieldExtractions;
        }
        aggregateRawPackets+=sourceStats.packets;aggregateMetadataPackets+=sourceStats.metadataPackets;
        aggregateRawBytes+=sourceStats.rawPayloadBytes;aggregateFieldExtractions+=sourceStats.fieldExtractions;sourceIndex++;
        source.insert(QStringLiteral("file"), selected == Candidate::Raw ? record : sampleFile);
        source.insert(QStringLiteral("sample_store"),QStringLiteral("persistent-observations-v1"));
        source.insert(QStringLiteral("samples"),QJsonValue(QJsonValue::Null));
        source.insert(QStringLiteral("state_recovery"),QJsonObject{
            {QStringLiteral("physical_packets_read"),QString::number(sourceStats.packets)},
            {QStringLiteral("metadata_packets_scanned"),QString::number(sourceStats.metadataPackets)},
            {QStringLiteral("raw_payload_bytes"),QString::number(sourceStats.rawPayloadBytes)},
            {QStringLiteral("logical_frames"),QString::number(sourceStats.logicalFrames)},
            {QStringLiteral("field_extractions"),QString::number(sourceStats.fieldExtractions)},
            {QStringLiteral("observations_processed"),QString::number(sourceStats.observations)},
            {QStringLiteral("observations_materialized"),QString::number(sourceStats.observationsMaterialized)},
            {QStringLiteral("latest_states_retained"),qint64(std::count_if(state->latestSamples.cbegin(),state->latestSamples.cend(),
                [&](const ReplayStateSample& sample){return sample.recordFile==record&&sample.session==session;}))},
            {QStringLiteral("valid_states_retained"),qint64(std::count_if(state->latestValidSamples.cbegin(),state->latestValidSamples.cend(),
                [&](const ReplayStateSample& sample){return sample.recordFile==record&&sample.session==session;}))},
            {QStringLiteral("reused_complete_variables"),storedVariables},
            {QStringLiteral("reused_state_rows"),storedLatestRows},
            {QStringLiteral("stateful_variable_count"),statefulIds.size()},
            {QStringLiteral("stateless_variable_count"),missingIds.size()},
            {QStringLiteral("state_scope_requested"),input.stateIds.size()},
            {QStringLiteral("state_scope_recovered"),ids.size()},
            {QStringLiteral("read_ns"),QString::number(sourceStats.readNs)},
            {QStringLiteral("decode_ns"),QString::number(sourceStats.decodeNs)},
            {QStringLiteral("configuration_ns"),QString::number(sourceStats.configurationNs)},
            {QStringLiteral("elapsed_ns"),QString::number(sourceStats.totalNs)}});
        perSourceStats.insert(session,QJsonObject{{QStringLiteral("raw_packets"),QString::number(sourceStats.packets)},
            {QStringLiteral("metadata_packets"),QString::number(sourceStats.metadataPackets)},
            {QStringLiteral("raw_payload_bytes"),QString::number(sourceStats.rawPayloadBytes)},
            {QStringLiteral("field_extractions"),QString::number(sourceStats.fieldExtractions)},
            {QStringLiteral("reused_variables"),storedVariables},{QStringLiteral("reused_state_rows"),storedLatestRows}});
        sourceManifests.append(source);
    }
    if(cancel.load())HistorySql::fail(QStringLiteral("CANCELLED"));
    input.currentProtocol->ensureCurrent(input.protocolGeneration);
    state->complete=true;state->targetNs=input.fromNs;state->diagnostics.insert(QStringLiteral("sources"),perSourceStats);
    state->diagnostics.insert(QStringLiteral("raw_packets_read"),QString::number(aggregateRawPackets));
    state->diagnostics.insert(QStringLiteral("metadata_packets_scanned"),QString::number(aggregateMetadataPackets));
    state->diagnostics.insert(QStringLiteral("raw_payload_bytes"),QString::number(aggregateRawBytes));
    state->diagnostics.insert(QStringLiteral("field_extractions"),QString::number(aggregateFieldExtractions));
    state->diagnostics.insert(QStringLiteral("prefix_samples_written"),0);
    state->diagnostics.insert(QStringLiteral("prefix_sample_coverage_written"),false);
    QJsonObject result{{QStringLiteral("sample_store"),QStringLiteral("persistent-observations-v1")},
        {QStringLiteral("state"),QStringLiteral("COMPLETED")},{QStringLiteral("state_only"),true},
        {QStringLiteral("prefix_sample_coverage_written"),false},{QStringLiteral("prefix_samples_written"),0},
        {QStringLiteral("ids"),QJsonArray::fromStringList(ids)},{QStringLiteral("definitions"),variableMetadata},
        {QStringLiteral("sources"),sourceManifests},{QStringLiteral("bounds"),bounds},
        {QStringLiteral("from_ns"),QString::number(input.fromNs)},{QStringLiteral("to_ns"),QString::number(input.fromNs)},
        {QStringLiteral("time_basis"),QStringLiteral("receive")},{QStringLiteral("result_view"),QStringLiteral("replay_state")},
        {QStringLiteral("sampling"),QStringLiteral("raw")},{QStringLiteral("protocol_identity"),state->protocolIdentity},
        {QStringLiteral("protocol_generation"),QString::number(state->protocolGeneration)},
        {QStringLiteral("decoder_fingerprint"),fingerprint},{QStringLiteral("samples"),QStringLiteral("0")},
        {QStringLiteral("rows"),QStringLiteral("0")},{QStringLiteral("raw_packets_read"),QString::number(aggregateRawPackets)},
        {QStringLiteral("metadata_packets_scanned"),QString::number(aggregateMetadataPackets)},
        {QStringLiteral("raw_payload_bytes"),QString::number(aggregateRawBytes)},
        {QStringLiteral("field_extractions"),QString::number(aggregateFieldExtractions)},
        {QStringLiteral("observation_prepare_ms"),double(totalTimer.nsecsElapsed())/1000000.0},
        {QStringLiteral("initial_state_recovery_ms"),double(totalTimer.nsecsElapsed())/1000000.0},
        {QStringLiteral("initial_state_source"),QStringLiteral("reused_complete_observations_and_streamed_raw_state")},
        {QStringLiteral("persistent_checkpoint_written"),false}};
    if(bounds.isEmpty())result.insert(QStringLiteral("reason"),QStringLiteral("NO_RECORDS_IN_TIME_RANGE"));
    writeDescriptor(descriptor,result);if(stateOut)*stateOut=std::move(state);
    if(progress)progress({{QStringLiteral("phase"),QStringLiteral("complete")},
        {QStringLiteral("source_count"),bounds.size()},
        {QStringLiteral("state_samples"),stateOut&&*stateOut?(*stateOut)->latestSamples.size():0},
        {QStringLiteral("raw_packets_read"),QString::number(aggregateRawPackets)},
        {QStringLiteral("metadata_packets"),QString::number(aggregateMetadataPackets)},
        {QStringLiteral("raw_payload_bytes"),QString::number(aggregateRawBytes)},
        {QStringLiteral("elapsed_ms"),double(totalTimer.nsecsElapsed())/1000000.0}});
    return result;
}
// ponytail: frameCount inflated every selected variable's blocks on one thread: ~1 s for
// 30 variables over a day even though page 1 only needs the number. The work is per
// variable, so spread it over cores and OR the per-worker frame bitsets. Returns -1
// when it cannot run (single variable / one core), leaving the row-level path in place.
QJsonObject run(const HistoryQueryRequest& request,const QString& descriptor,const std::atomic_bool& cancel,
    const std::function<void(qint64)>& progress,const std::function<void(const QJsonObject&)>& diagnostics,
    const std::function<void(const QString&)>& resultReady,const HistoryQuery::ImagePlotDataReady& imageReady,
    ReplayDecodeState* replayState,const std::function<void(const QJsonObject&)>& firstPageReady){
    QElapsedTimer timer;timer.start();if(!request.currentProtocol||!request.currentProtocol->isLoaded())HistorySql::fail("请先加载当前遥测协议。");
    request.currentProtocol->ensureCurrent(request.protocolGeneration);if(request.timeBasis=="production")HistorySql::fail("当前协议没有星时时钟契约。");
    QVector<TelemetryDefinition> definitions;request.currentProtocol->configure(request.protocolGeneration,[&](const auto& d,const auto&){definitions=d;});
    const auto vars=variables(definitions);QStringList ids=request.ids;if(request.allTelemetry){ids.clear();for(const auto& v:vars)ids.append(v.id);}ids.removeDuplicates();if(ids.isEmpty())HistorySql::fail("请选择遥测变量。");
    const QString fingerprint=request.currentProtocol->decodeFingerprint(request.protocolGeneration);
    const auto selected=candidate();
    const QString numericalRoot=request.observationRoot.isEmpty()?request.root:request.observationRoot;
    {QMutexLocker lock(&protocolMutex);protocols.insert(request.currentProtocol->identity(),request.currentProtocol);}
    const auto bounds=recordingBounds(request);QJsonArray sources;QJsonObject counts,variableMetadata;
    QHash<QString,QPair<bool,bool>> definitionFlags;
    for(const auto& definition:definitions)
        definitionFlags.insert(definition.id,{definition.isDerived,definition.isDerivedBitField});
    ReplayDecodeState workingReplayState;
    ReplayDecodeState* workingReplayStateOut=nullptr;
    if(replayState){workingReplayState=*replayState;workingReplayStateOut=&workingReplayState;}
    const qint64 replaySeedTargetNs=workingReplayStateOut?workingReplayStateOut->targetNs:0;
    for(const auto& v:vars){if(!ids.contains(v.id))continue;QJsonObject enums;for(auto i=v.enums.cbegin();i!=v.enums.cend();++i)enums.insert(QString::number(i.key()),i.value());const auto flags=definitionFlags.value(v.id);variableMetadata.insert(v.id,QJsonObject{{"name",v.name},{"unit",v.unit},{"data_type",int(v.type)},{"has_enum",v.state},{"enum",enums},{"key",QString::number(v.key)},{"bit_width",v.bitWidth},{"is_derived",flags.first},{"is_derived_bit_field",flags.second}});}
    const double initializationMs=double(timer.nsecsElapsed())/1.0e6;
    qint64 storeOpenNs=0,coverageCheckNs=0,rawReadNs=0,planConfigurationNs=0;
    qint64 repairNs=0,derivedWriteNs=0,storedReadNs=0;
    qint64 summaryBuildNs=0,summaryWriteNs=0,stateIndexBuildNs=0;
    int readOnlySources=0;
    bool anyLivePartial=false;qint64 liveCoveredMin=-1;
    const bool countDuringPlot=request.samplesOnly&&bool(imageReady);
    const bool presenceOnly=request.samplesOnly && !request.requireSampleCount && !imageReady;
    bool hasSamples=false;
    const bool previewTable=!request.samplesOnly&&bool(firstPageReady);
    QVector<qsizetype> sourcesAwaitingCount;
    qint64 total=0,rawPackets=0;QElapsedTimer preparation;preparation.start();
    for(const auto& value:bounds){check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);auto source=value.toObject();
        const QString raw=source.value("file").toString(source.value("record_file").toString()),session=source.value("session").toString();const qint64 upper=integer(source,"upper_sequence");source.insert("record_file",raw);
        if(selected==Candidate::Raw){source.insert("raw_candidate",true);source.insert("backend","raw");sources.append(source);continue;}
        const QString rowFile = rowFileForRecording(raw, session, fingerprint);
        const bool rowRecording = QFileInfo::exists(rowFile);
        if (rowRecording) {
            // Freeze one publication fence for paging, plotting and export.
            // This includes durable good frames inside a rejected datagram,
            // but excludes staged rows in a packet the writer has not finished.
            QElapsedTimer phase;
            phase.start();
            const auto store = openExistingRowSQLite(rowFile, session, fingerprint);
            if (!store)
                HistorySql::fail(QStringLiteral("无法读取此录制的观测文件，或当前协议与录制指纹不匹配：%1").arg(rowFile));
            const auto selectedKeys = keysFor(vars, ids);
            const auto global = store->globalCoverage(upper);
            const auto completePrefix = [](const QVector<Range>& ranges) -> qint64 {
                return !ranges.isEmpty() && ranges.first().first == 1 ? ranges.first().last : 0;
            };
            qint64 coveredUpper = completePrefix(global);
            const auto rejected = coveredUpper < upper
                ? store->rejectedSequences(coveredUpper + 1, upper) : QVector<qint64>{};
            qint64 readableUpper = readablePrefix(global, rejected);
            if (readableUpper < upper && !selectedKeys.isEmpty()) {
                // Some sidecars also have per-variable coverage.
                coveredUpper = readableUpper = upper;
                for (const qint64 key : selectedKeys) {
                    check(cancel);
                    const auto ranges = store->coverage(key, upper);
                    coveredUpper = qMin(coveredUpper, completePrefix(ranges));
                    readableUpper = qMin(readableUpper, readablePrefix(ranges, rejected));
                }
            }
            source.insert("complete_through_sequence", QString::number(coveredUpper));
            source.insert("rejected_packets_through_fence", QString::number(
                std::upper_bound(rejected.cbegin(), rejected.cend(), readableUpper) - rejected.cbegin()));
            storeOpenNs += phase.nsecsElapsed();
            if (readableUpper < upper) {
                QLockFile probe(HistorySql::recordingFileLockPath(raw));
                probe.setStaleLockTime(0);
                const bool live = session == request.liveRecordingSession || !probe.tryLock(0);
                if (!live) {
                    HistoryRecordReader reader(raw);
                    const auto requestedRange = reader.packetRange(request.fromNs, request.toNs, upper);
                    if (requestedRange.lastSequence > readableUpper)
                        HistorySql::fail(QStringLiteral("观测覆盖不完整：已处理至第 %1 包，请缩小查询时间范围。")
                            .arg(readableUpper));
                } else {
                    anyLivePartial = true;
                    liveCoveredMin = liveCoveredMin < 0 ? coveredUpper : qMin(liveCoveredMin, coveredUpper);
                    source.insert("live_partial", true);
                    source.insert("live_covered_through_sequence", QString::number(coveredUpper));
                }
            }
            phase.restart();
            const ReadRequest read{selectedKeys, request.fromNs, request.toNs, readableUpper, false};
            qint64 count=0;
            if(previewTable){
                sourcesAwaitingCount.append(sources.size());
            }else if(!request.samplesOnly){
                const auto [samples,frames]=store->sampleAndFrameCounts(read,cancel);
                count=samples;
                source.insert("frame_count",QString::number(frames));
            }else if(presenceOnly){
                hasSamples=hasSamples || store->hasSamples(read,cancel);
            }else if(!countDuringPlot){
                count=store->count(read,cancel);
            }
            check(cancel);
            total += count;
            storedReadNs += phase.nsecsElapsed();
            ++readOnlySources;
            source.insert("upper_sequence", QString::number(readableUpper));
            source.insert("file", rowFile);
            source.insert("backend", QStringLiteral("sqlite"));
            source.insert("sample_store", QStringLiteral("persistent-observations-v1"));
            source.insert("compact_observations", store->usesCompactBlocks());
            source.insert("samples", countDuringPlot||previewTable||presenceOnly ? QJsonValue(QJsonValue::Null) : QJsonValue(QString::number(count)));
            sources.append(source);
            continue;
        }
        const bool missingSeparateSidecar = hasRowRecordingMarker(raw) && !QFileInfo::exists(rowFile);
        QString file = missingSeparateSidecar
            ? legacyRepairFile(numericalRoot, session, fingerprint)
            : readableObservationFile(raw,numericalRoot,session,fingerprint);
        QElapsedTimer phase;phase.start();
        std::unique_ptr<QLockFile> writerGuard;
        std::unique_ptr<RepairGuard> repairGuard;
        auto store=openExistingSQLite(file,session,fingerprint);
        bool readOnly=bool(store);
        // A recording is live when the caller marked the session as such, OR the
        // raw recorder still holds the recording-file lock. The lock probe is
        // process-agnostic, so this also guards replay/plot/report paths that
        // never populate liveRecordingSession: they must not open the live file
        // writable to "rebuild" a gap the recorder is still filling.
        const bool rawRecordingActive=[&]{
            // A gap repair in this process holds the same file lock. That is a
            // short-lived query-side rebuild, not the live recorder: the second
            // query must wait for it and then read the repaired store.
            if(inProcessRepairActive(HistorySql::recordingFileLockPath(file)))return false;
            QLockFile probe(HistorySql::recordingFileLockPath(raw));
            probe.setStaleLockTime(0);
            if(!probe.tryLock(0)) return true;
            probe.unlock();
            return false;
        }();
        const bool liveRecording = rawRecordingActive || session == request.liveRecordingSession;
        const auto openWriter=[&] {
            // A live recording is owned by the recorder. Never race its writer:
            // serve the committed observations read-only and let the tail fill in.
            if(liveRecording)
                HistorySql::fail(QStringLiteral("本次查询包含仍在录制的观测缺口。请查询已保存的时间段，或停止接收后补建。"));
            // Old recording files remain read-only even when the current
            // protocol needs legacy on-demand repair. Its derived output
            // belongs to a separate cache keyed by the decode fingerprint.
            file = legacyRepairFile(numericalRoot, session, fingerprint);
            if(!QDir().mkpath(QFileInfo(file).absolutePath()))
                HistorySql::fail(QStringLiteral("无法创建历史观测目录：%1").arg(QFileInfo(file).absolutePath()));
            writerGuard=std::make_unique<QLockFile>(HistorySql::recordingFileLockPath(file));
            writerGuard->setStaleLockTime(0);
            QElapsedTimer wait;wait.start();
            while(!writerGuard->tryLock(0)) {
                check(cancel);
                if(writerGuard->error()!=QLockFile::LockFailedError||wait.elapsed()>=1200)
                    HistorySql::fail(QStringLiteral("无法取得历史数据库的补建写锁：%1。请等待录制排空或当前补建完成后重试。").arg(file));
                QThread::msleep(25);
            }
            check(cancel);
            repairGuard=std::make_unique<RepairGuard>(HistorySql::recordingFileLockPath(file));
            phase.restart();
            store.reset();
            store=open(file,true);
            store->initialize(session,fingerprint,vars,{});
            storeOpenNs+=phase.nsecsElapsed();
            readOnly=false;
        };
        storeOpenNs+=phase.nsecsElapsed();
        if(!store) {
            if(liveRecording)
                HistorySql::fail(QStringLiteral("录制数据库尚未创建完成，请稍后重试。"));
            openWriter();
        }
        const auto selectedKeys=keysFor(vars,ids);
        QStringList missing;
        QHash<QString,QVector<Range>> coveredById;
        qint64 firstMissing=upper+1,lastMissing=0;
        const auto findMissing=[&] {
            phase.restart();
            missing.clear();coveredById.clear();firstMissing=upper+1;lastMissing=0;
            QStringList incomplete;
            for(const auto& v:vars)if(ids.contains(v.id)){
                auto covered=store->coverage(v.key,upper);
                if(missingSpan(covered,{1,upper}))incomplete.append(v.id);
                coveredById.insert(v.id,std::move(covered));
            }
            if(!incomplete.isEmpty()){
                std::optional<Range> wantedSpan;
                if(request.fromNs<=integer(source,"min_receive_ns")
                    &&request.toNs>=integer(source,"max_receive_ns"))wantedSpan=Range{1,upper};
                else {
                    QElapsedTimer rangeTimer;rangeTimer.start();
                    HistoryRecordReader rawReader(raw);
                    const auto wanted=rawReader.packetRange(request.fromNs,request.toNs,upper);
                    rawReadNs+=rangeTimer.nsecsElapsed();
                    if(wanted.packetCount)wantedSpan=Range{wanted.firstSequence,wanted.lastSequence};
                }
                if(wantedSpan)for(const auto& id:incomplete){
                    const auto gap=missingSpan(coveredById.value(id),*wantedSpan);
                    if(gap){missing.append(id);firstMissing=qMin(firstMissing,gap->first);lastMissing=qMax(lastMissing,gap->last);}
                }
            }
            coverageCheckNs+=phase.nsecsElapsed();
        };
        findMissing();
        bool livePartial=false;
        qint64 liveCoveredThrough=0;
        if(readOnly&&!missing.isEmpty()){
            if(liveRecording) {
                // The recorder commits observations in the background. A query
                // during recording must not stop or rebuild it: return the
                // already committed prefix and mark the result as live-partial.
                livePartial=true;
                liveCoveredThrough=qMax<qint64>(0,firstMissing-1);
            } else {
                openWriter();
                // The live recorder may have closed the gap since the read-only probe.
                findMissing();
            }
        }
        if(readOnly)++readOnlySources;
        if(!missing.isEmpty()&&!livePartial){
            QElapsedTimer repairTimer;repairTimer.start();
            if(diagnostics)diagnostics({{"state","REBUILDING_OBSERVATIONS"},{"session",session},{"variables",missing.size()}});
            // Thousands of interleaved variable keys need several rows per
            // active B-tree leaf, rather than rewriting it for every few rows.
            // Ordinary selected-ID repair keeps the small 4 MiB budget.
            const qint64 batchBudgetBytes=qBound(qint64(4)*1024*1024,qint64(missing.size())*8192,qint64(64)*1024*1024);
            const qsizetype maximumBatchRows=qsizetype(batchBudgetBytes/sizeof(Observation));
            QVector<Observation> batch;batch.reserve(maximumBatchRows);qint64 batchBytes=0;QHash<QString,qint64> domainKeys;
            const auto flush=[&](){if(batch.isEmpty())return;check(cancel);store->append(batch,upper);batch.clear();batchBytes=0;};
            for(const auto& d:store->domains())domainKeys.insert(domainIdentity(d),d.key);
            // Decode the whole physical span, including out-of-window times
            // caused by clock rollback. Only that fully scanned span earns
            // coverage. Stateful formulas still restore the necessary prefix.
            // Every source starts from the same accepted replay target. decodeRaw
            // merges only that source's updated runtime into replayState; letting
            // an earlier source advance the shared target would invalidate the
            // untouched sessions' seed and trigger a second full formula prefix.
            if(workingReplayStateOut)workingReplayStateOut->targetNs=replaySeedTargetNs;
            // Keep the raw cursor bounded by the committed physical packets
            // that can contribute through this window. A stateful cold query
            // still starts at the recording minimum inside decodeRaw; a seeded
            // replay starts at outputFrom and never reads the future tail.
            const auto decoded=decodeRaw(raw,session,request.currentProtocol,request.protocolGeneration,missing,
                integer(source,"min_receive_ns"),request.toNs,lastMissing,cancel,
                [&](const auto& original,const auto& variable,const auto& domain){check(cancel);const auto previous=coveredById.constFind(variable.id);if(previous!=coveredById.cend()&&sequenceCovered(previous.value(),original.sequence))return true;auto observation=original;const auto identity=domainIdentity(domain);auto existing=domainKeys.constFind(identity);
                    if(existing==domainKeys.cend()){observation.domain=store->internDomain(domain);domainKeys.insert(identity,observation.domain);}else observation.domain=existing.value();
                    const qint64 bytes=sizeof(Observation)+observation.raw.array.size()+observation.engineering.array.size();
                    if(batch.size()>=maximumBatchRows||batchBytes+bytes>batchBudgetBytes)flush();
                    batchBytes+=bytes;batch.append(std::move(observation));return true;},progress,firstMissing-1,
                workingReplayStateOut,workingReplayStateOut,Range{request.fromNs,request.toNs});
            flush();check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);
            const Range repaired{firstMissing,lastMissing};
            if(missing.size()==vars.size())store->markAllCoverage(repaired,upper);
            else store->markCoverage(keysFor(vars,missing),repaired,upper);
            store->checkpoint();rawPackets+=decoded.packets;
            const auto writes=store->statistics();
            repairNs+=repairTimer.nsecsElapsed();
            rawReadNs+=decoded.readNs;
            planConfigurationNs+=decoded.configurationNs;
            derivedWriteNs+=writes.writeNs;
            summaryBuildNs+=writes.summaryBuildNs;
            summaryWriteNs+=writes.summaryWriteNs;
            stateIndexBuildNs+=store->stateIndexStatistics().buildNs;
            source.insert("observation_repair",QJsonObject{{"physical_packets_read",QString::number(decoded.packets)},
                {"logical_decode_attempts",QString::number(decoded.logicalFrames)},{"failed_attempts",QString::number(decoded.failedFrames)},
                {"observations_decoded",QString::number(decoded.observations)},{"warmup_packets",QString::number(decoded.warmupPackets)},
                {"metadata_packets_scanned",QString::number(decoded.metadataPackets)},
                {"metadata_prefix_skipped",QString::number(decoded.metadataPrefixSkipped)},
                {"metadata_scan_mode",decoded.metadataPrefixSkipped>0?QStringLiteral("bounded_tail_probe"):QStringLiteral("full_prefix")},
                {"raw_payload_warmup_packets",QString::number(qMax<qint64>(0,decoded.warmupPackets-decoded.metadataPackets))},
                {"read_timing_scope",QStringLiteral("raw_read_ns includes metadata batches and raw-payload batches; configuration_ns excludes the metadata scan")},
                {"definition_count",decoded.definitionCount},{"requested_count",decoded.requestedCount},{"decode_definition_count",decoded.decodeDefinitionCount},
                {"field_extractions",QString::number(decoded.fieldExtractions)},{"raw_read_ns",QString::number(decoded.readNs)},
                {"configuration_ns",QString::number(decoded.configurationNs)},{"decoder_and_formula_ns",QString::number(decoded.decodeNs)},
                {"observation_write_ns",QString::number(writes.writeNs)},{"observation_write_batches",QString::number(writes.batches)},
                {"repair_total_ns",QString::number(decoded.totalNs)},{"first_missing_sequence",QString::number(firstMissing)},{"last_missing_sequence",QString::number(lastMissing)},
                {"timing_scope","repair total includes raw read, configuration, decoder/formulas, conversion, visitor, and numerical writes; listed phase timers are inclusive where noted, not a sum"}});
        }
        if(writerGuard) {
            store.reset();
            writerGuard.reset();
            store=openExistingSQLite(file,session,fingerprint);
            if(!store)HistorySql::fail(QStringLiteral("补建结束后无法重新打开历史观测库。"));
        }
        phase.restart();
        ReadRequest query{selectedKeys,request.fromNs,request.toNs,upper,false};const qint64 count=countDuringPlot||presenceOnly?0:store->count(query);total+=count;
        if(presenceOnly && !hasSamples)hasSamples=store->hasSamples(query,cancel);
        if(!request.samplesOnly){QElapsedTimer frameTimer;frameTimer.start();const qint64 frames=store->frameCount(query);source.insert("frame_count",QString::number(frames));source.insert("frame_count_ms",QString::number(frameTimer.elapsed()));}
        storedReadNs+=phase.nsecsElapsed();
        source.insert("file",file);source.insert("backend",QStringLiteral("sqlite"));source.insert("sample_store","persistent-observations-v1");source.insert("samples",countDuringPlot||presenceOnly?QJsonValue(QJsonValue::Null):QJsonValue(QString::number(count)));
        if(livePartial){source.insert("live_partial",true);source.insert("live_covered_through_sequence",QString::number(liveCoveredThrough));anyLivePartial=true;liveCoveredMin=liveCoveredMin<0?liveCoveredThrough:qMin(liveCoveredMin,liveCoveredThrough);}
        sources.append(source);
    }
    QJsonObject result{{"sample_store","persistent-observations-v1"},{"state","COMPLETED"},{"ids",QJsonArray::fromStringList(ids)},{"definitions",variableMetadata},
        {"sources",sources},{"bounds",bounds},{"from_ns",QString::number(request.fromNs)},{"to_ns",QString::number(request.toNs)},{"time_basis",request.timeBasis},
        {"result_view",request.samplesOnly?"samples":"frames"},{"sampling","raw"},{"protocol_identity",request.currentProtocol->identity()},
        {"protocol_generation",QString::number(request.protocolGeneration)},{"decoder_fingerprint",fingerprint},{"samples",QString::number(total)},
        {"raw_packets_read",QString::number(rawPackets)},{"observation_prepare_ms",QString::number(preparation.elapsed())},{"rows",QString::number(total)}};
    if(anyLivePartial){result.insert("live_partial",true);result.insert("live_covered_through_sequence",QString::number(liveCoveredMin));}
    if(!request.samplesOnly){qint64 rows=0;for(const auto& s:sources)rows+=integer(s.toObject(),"frame_count");result.insert("rows",QString::number(rows));}
    if(!sourcesAwaitingCount.isEmpty()){
        // The frozen source fences are sufficient to read real rows. Exact
        // totals are computed from those same fences after publishing the page.
        auto preview=result;
        preview.insert("state","COUNTING");
        for(const auto& field:{"samples","rows","result_rows"})preview.remove(field);
        writeDescriptor(descriptor,preview);
        QElapsedTimer countTimer;
        try {
            QElapsedTimer pageTimer;pageTimer.start();
            bool hasMore=false;
            const auto firstRows=HistoryResult::pageBeforeCount(descriptor,0,request.firstPageSize,hasMore);
            const auto pageMs=QString::number(pageTimer.elapsed());
            check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);
            firstPageReady({{"first_page",firstRows},{"first_page_ms",pageMs},{"has_more",hasMore}});
            result.insert("first_page_ms",pageMs);
            countTimer.start();
            for(const qsizetype i:sourcesAwaitingCount){
                check(cancel);
                auto source=sources.at(i).toObject();
                auto store=openExistingRowSQLite(source.value("file").toString(),source.value("session").toString(),fingerprint);
                if(!store)HistorySql::fail(QStringLiteral("计数时观测文件或协议指纹已变化。"));
                const ReadRequest read{keysFor(vars,ids),request.fromNs,request.toNs,integer(source,"upper_sequence"),false};
                const auto [samples,frames]=store->sampleAndFrameCounts(read,cancel);
                source.insert("samples",QString::number(samples));
                source.insert("frame_count",QString::number(frames));
                sources[i]=source;total+=samples;
            }
            check(cancel);request.currentProtocol->ensureCurrent(request.protocolGeneration);
        } catch(const std::exception& failure) {
            preview.insert("state",cancel.load()?"CANCELLED":"FAILED");
            preview.insert("error",QString::fromUtf8(failure.what()));
            writeDescriptor(descriptor,preview);throw;
        }
        storedReadNs+=countTimer.nsecsElapsed();
        result.insert("table_count_ms",QString::number(countTimer.elapsed()));
        qint64 frames=0;
        for(const auto& value:sources)frames+=integer(value.toObject(),"frame_count");
        result.insert("sources",sources);
        result.insert("rows",QString::number(frames));
        result.insert("samples",QString::number(total));
    }
    if(presenceOnly){
        result.insert("samples",QJsonValue::Null);
        result.insert("rows",QJsonValue::Null);
        result.insert("has_samples",hasSamples);
    }
    result.insert("result_rows",result.value("rows"));
    if(bounds.isEmpty())result.insert("reason","NO_RECORDS_IN_TIME_RANGE");
    else if(!countDuringPlot&&selected!=Candidate::Raw&&total==0&&!hasSamples)result.insert("reason","NO_MATCHING_TELEMETRY");
    auto initialDescriptor=result;
    if(request.samplesOnly&&imageReady)initialDescriptor.insert("state","RUNNING");
    writeDescriptor(descriptor,initialDescriptor);if(resultReady)resultReady(descriptor);
    HistoryPlotReadTimings initialPlotTimings;bool hasInitialPlotTimings=false;
    if(request.samplesOnly&&imageReady){QElapsedTimer plotTimer;plotTimer.start();auto handle=HistoryPlotDataReader::openManifest(descriptor,result,request.resultOwner,false,request.root);auto& timings=initialPlotTimings;hasInitialPlotTimings=true;
        std::shared_ptr<const VtmPlot::PlotDataSet> data;
        try {
            const HistoryPlotWindowRequest window{
                .ids=ids,.fromNs=request.fromNs,.toNs=request.toNs,.pixelWidth=request.plotPixelWidth};
            data=plot(handle,window,cancel,&timings,progress);
        } catch(const std::exception& failure) {
            initialDescriptor.insert("state",cancel.load()?"CANCELLED":"FAILED");
            initialDescriptor.insert("error",QString::fromUtf8(failure.what()));
            writeDescriptor(descriptor,initialDescriptor);throw;
        }
        if(!timings.rawPacketsRead)storedReadNs+=plotTimer.nsecsElapsed();
        rawReadNs+=timings.rawReadNs;
        planConfigurationNs+=timings.rawConfigurationNs;
        result.insert("samples",QString::number(timings.windowInputSamples));result.insert("rows",QString::number(timings.windowInputSamples));result.insert("result_rows",result.value("rows"));
        result.insert("raw_packets_read",QString::number(rawPackets+timings.rawPacketsRead));
        result.insert("plot_input_valid",QString::number(timings.validInputSamples));
        result.insert("plot_input_invalid",QString::number(timings.invalidInputSamples));
        result.insert("plot_numeric_summary_rows",QString::number(timings.windowSummaryHits));
        result.insert("plot_typed_rows_read",QString::number(timings.typedReadRows));
        result.insert("plot_output_samples",QString::number(timings.windowOutputSamples));
        result.insert("plot_window_read_and_reduce_ms",QString::number(timings.windowAggregateMs));
        result.insert("plot_window_store_open_ms",QString::number(double(timings.windowStoreOpenNs)/1.0e6,'f',3));
        result.insert("plot_window_store_visit_ms",QString::number(double(timings.windowStoreVisitNs)/1.0e6,'f',3));
        result.insert("plot_window_sqlite_driver_residual_ms",QString::number(double(timings.windowSqlDriverResidualNs)/1.0e6,'f',3));
        result.insert("plot_window_typed_row_decode_sampled_ms",QString::number(double(timings.windowTypedRowDecodeSampledNs)/1.0e6,'f',3));
        result.insert("plot_window_m4_visitor_sampled_ms",QString::number(double(timings.windowPlotVisitorSampledNs)/1.0e6,'f',3));
        result.insert("plot_window_reducer_finish_ms",QString::number(double(timings.windowReducerFinishNs)/1.0e6,'f',3));
        result.insert("plot_window_output_order_ms",QString::number(double(timings.windowOutputOrderNs)/1.0e6,'f',3));
        result.insert("plot_window_lod_read_ms",QString::number(double(timings.windowLodReadNs)/1.0e6,'f',3));
        result.insert("plot_window_lod_rows",QString::number(timings.windowLodRows));
        result.insert("plot_window_lod_fallback_rows",QString::number(timings.windowLodFallbackRows));
        result.insert("plot_window_lod_tail_rows",QString::number(timings.windowLodTailRows));
        result.insert("plot_window_lod_candidate_consume_ms",QString::number(double(timings.windowLodCandidateConsumeNs)/1.0e6,'f',3));
        result.insert("state_event_blocks_read",QString::number(timings.stateEventBlocksRead));
        result.insert("state_events_read",QString::number(timings.stateEventsRead));
        result.insert("state_fine_rollups_read",QString::number(timings.stateFineRollupsRead));
        result.insert("state_coarse_rollups_read",QString::number(timings.stateCoarseRollupsRead));
        result.insert("state_exact_observation_blocks_read",QString::number(timings.stateExactObservationBlocksRead));
        result.insert("state_exact_observation_bytes_read",QString::number(timings.stateExactObservationBytesRead));
        result.insert("state_index_sql_read_ns",QString::number(timings.stateIndexSqlReadNs));
        result.insert("state_index_reader_elapsed_ns",QString::number(timings.stateIndexReaderElapsedNs));
        result.insert("state_fine_rollup_metadata_rows_read",QString::number(timings.stateFineRollupMetadataRowsRead));
        result.insert("state_coarse_rollup_sql_ns",QString::number(timings.stateCoarseRollupSqlNs));
        result.insert("state_fine_rollup_sql_ns",QString::number(timings.stateFineRollupSqlNs));
        result.insert("state_fine_rollup_metadata_sql_ns",QString::number(timings.stateFineRollupMetadataSqlNs));
        result.insert("state_fine_rollup_payload_sql_ns",QString::number(timings.stateFineRollupPayloadSqlNs));
        result.insert("state_boundary_scan_sql_ns",QString::number(timings.stateBoundaryScanSqlNs));
        result.insert("state_event_directory_sql_ns",QString::number(timings.stateEventDirectorySqlNs));
        result.insert("state_event_payload_sql_ns",QString::number(timings.stateEventPayloadSqlNs));
        result.insert("state_validation_sql_ns",QString::number(timings.stateValidationSqlNs));
        result.insert("state_coverage_sql_ns",QString::number(timings.stateCoverageSqlNs));
        result.insert("state_domain_hydration_sql_ns",QString::number(timings.stateDomainHydrationSqlNs));
        result.insert("state_snapshot_sql_ns",QString::number(timings.stateSnapshotSqlNs));
        result.insert("plotted_state_change_events",QString::number(timings.plottedStateEvents));
        result.insert("plotted_state_activity_samples",QString::number(timings.plottedStateActivitySamples));
        result.insert("state_index_complete_groups",QString::number(timings.stateIndexCompleteGroups));
        result.insert("state_index_fallback_groups",QString::number(timings.stateIndexFallbackGroups));
        if(timings.rawPacketsRead)result.insert("raw_decode",QJsonObject{
            {"physical_packets",QString::number(timings.rawPacketsRead)},
            {"logical_decode_attempts",QString::number(timings.rawLogicalFrames)},
            {"failed_attempts",QString::number(timings.rawFailedFrames)},
            {"warmup_packets",QString::number(timings.rawWarmupPackets)},
            {"field_extractions",QString::number(timings.rawFieldExtractions)},
            {"read_ns",QString::number(timings.rawReadNs)},
            {"decoder_and_formula_ns",QString::number(timings.rawDecodeNs)},
            {"configuration_ns",QString::number(timings.rawConfigurationNs)}});
        for(int i=0;i<sources.size();++i){auto source=sources[i].toObject();source.insert("samples",QString::number(timings.sourceInputSamples.value(source.value("session").toString())));sources[i]=source;}result.insert("sources",sources);
        if(!timings.windowInputSamples&&!bounds.isEmpty())result.insert("reason","NO_MATCHING_TELEMETRY");writeDescriptor(descriptor,result);
        // This handle has not been published yet. Freeze the observed counts
        // together with the already fixed raw upper before exposing the view.
        std::const_pointer_cast<HistoryQueryDataHandle>(handle)->manifest=result;
        if(!data->samples.isEmpty())imageReady(data,{{"plot_range_complete",true},{"plot_data_ready_ms",QString::number(timer.elapsed())},{"plot_read_and_reduce_ms",QString::number(timings.windowAggregateMs)},{"store_open_ms",QString::number(double(timings.windowStoreOpenNs)/1.0e6,'f',3)},{"store_visit_ms",QString::number(double(timings.windowStoreVisitNs)/1.0e6,'f',3)},{"sqlite_driver_residual_ms",QString::number(double(timings.windowSqlDriverResidualNs)/1.0e6,'f',3)},{"typed_row_decode_sampled_ms",QString::number(double(timings.windowTypedRowDecodeSampledNs)/1.0e6,'f',3)},{"m4_visitor_sampled_ms",QString::number(double(timings.windowPlotVisitorSampledNs)/1.0e6,'f',3)},{"reducer_finish_ms",QString::number(double(timings.windowReducerFinishNs)/1.0e6,'f',3)},{"output_order_ms",QString::number(double(timings.windowOutputOrderNs)/1.0e6,'f',3)},{"lod_read_ms",QString::number(double(timings.windowLodReadNs)/1.0e6,'f',3)},{"lod_rows",QString::number(timings.windowLodRows)},{"lod_fallback_rows",QString::number(timings.windowLodFallbackRows)},{"lod_tail_rows",QString::number(timings.windowLodTailRows)},{"observation_read_complete",true},{"plot_input_samples",QString::number(timings.windowInputSamples)},{"plot_output_samples",QString::number(timings.windowOutputSamples)}});
    }
    QJsonObject queryPhases{
        {"initialization",initializationMs},{"observation_open",double(storeOpenNs)/1.0e6},
        {"coverage_check",double(coverageCheckNs)/1.0e6},{"protocol_decode_plan",double(planConfigurationNs)/1.0e6},
        {"sqlite_raw_read",double(rawReadNs)/1.0e6},{"stored_observations_read_and_reduce",double(storedReadNs)/1.0e6},
        {"observation_repair_total",double(repairNs)/1.0e6},
        {"observation_write_including_summary_and_indexes",double(derivedWriteNs)/1.0e6},
        {"summary_build",double(summaryBuildNs)/1.0e6},{"summary_write",double(summaryWriteNs)/1.0e6},
        {"state_index_build",double(stateIndexBuildNs)/1.0e6},
        {"read_only_sources",readOnlySources}};
    if(hasInitialPlotTimings) {
        queryPhases.insert(QStringLiteral("image_plot_read_and_reduce"),initialPlotTimings.windowAggregateMs);
        queryPhases.insert(QStringLiteral("image_plot_store_open"),double(initialPlotTimings.windowStoreOpenNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_store_visit"),double(initialPlotTimings.windowStoreVisitNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_sqlite_driver_residual_estimate"),double(initialPlotTimings.windowSqlDriverResidualNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_typed_row_decode_sampled_estimate"),double(initialPlotTimings.windowTypedRowDecodeSampledNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_m4_visitor_sampled_estimate"),double(initialPlotTimings.windowPlotVisitorSampledNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_reducer_finish"),double(initialPlotTimings.windowReducerFinishNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_output_order"),double(initialPlotTimings.windowOutputOrderNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_lod_read"),double(initialPlotTimings.windowLodReadNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_lod_rows"),initialPlotTimings.windowLodRows);
        queryPhases.insert(QStringLiteral("image_plot_lod_fallback_rows"),initialPlotTimings.windowLodFallbackRows);
        queryPhases.insert(QStringLiteral("image_plot_lod_tail_rows"),initialPlotTimings.windowLodTailRows);
        queryPhases.insert(QStringLiteral("image_plot_lod_candidate_consume_ms"),double(initialPlotTimings.windowLodCandidateConsumeNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_state_event_blocks_read"),initialPlotTimings.stateEventBlocksRead);
        queryPhases.insert(QStringLiteral("image_plot_state_events_read"),initialPlotTimings.stateEventsRead);
        queryPhases.insert(QStringLiteral("image_plot_state_tail_rows_read"),initialPlotTimings.stateTailRowsRead);
        queryPhases.insert(QStringLiteral("image_plot_state_tail_read_ms"),double(initialPlotTimings.stateTailReadNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_state_fine_rollups_read"),initialPlotTimings.stateFineRollupsRead);
        queryPhases.insert(QStringLiteral("image_plot_state_coarse_rollups_read"),initialPlotTimings.stateCoarseRollupsRead);
        queryPhases.insert(QStringLiteral("image_plot_state_index_sql_read_ms"),double(initialPlotTimings.stateIndexSqlReadNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_state_index_reader_elapsed_ms"),double(initialPlotTimings.stateIndexReaderElapsedNs)/1.0e6);
        queryPhases.insert(QStringLiteral("image_plot_state_exact_observation_blocks_read"),initialPlotTimings.stateExactObservationBlocksRead);
        queryPhases.insert(QStringLiteral("image_plot_state_exact_observation_bytes_read"),initialPlotTimings.stateExactObservationBytesRead);
        queryPhases.insert(QStringLiteral("image_plot_state_index_complete_groups"),initialPlotTimings.stateIndexCompleteGroups);
        queryPhases.insert(QStringLiteral("image_plot_state_index_fallback_groups"),initialPlotTimings.stateIndexFallbackGroups);
        queryPhases.insert(QStringLiteral("image_plot_input_samples"),initialPlotTimings.windowInputSamples);
        queryPhases.insert(QStringLiteral("state_count_summary_parts"),initialPlotTimings.stateCountSummaryParts);
        queryPhases.insert(QStringLiteral("state_count_edge_windows"),initialPlotTimings.stateCountEdgeWindows);
        queryPhases.insert(QStringLiteral("state_count_tail_sequences"),initialPlotTimings.stateCountTailSequences);
        queryPhases.insert(QStringLiteral("image_plot_typed_read_rows"),initialPlotTimings.typedReadRows);
        queryPhases.insert(QStringLiteral("image_plot_summary_hits"),initialPlotTimings.windowSummaryHits);
        queryPhases.insert(QStringLiteral("image_plot_output_samples"),initialPlotTimings.windowOutputSamples);
    }
    result.insert("query_phases_ms",queryPhases);
    result.insert("elapsed_ms",QString::number(timer.elapsed()));result.insert("result_file_internal",descriptor);check(cancel);
    if(replayState&&workingReplayStateOut)*replayState=std::move(workingReplayState);
    return result;
}
void visit(const QJsonObject& definition,const QStringList& supplied,const std::atomic_bool& cancel,
    const std::function<bool(const Observation&,const Variable&,const Domain&,const QJsonObject&)>& visitor,
    std::optional<qint64> begin,std::optional<qint64> end,
    const std::function<void(qint64)>& progress,DecodeStats* rawStats,
    HistoryPlotReadTimings* plotTimings){
    const auto current=protocolFor(definition);const auto generation=integer(definition,"protocol_generation");
    const auto ids=selectedIds(definition,supplied);const qint64 from=begin.value_or(integer(definition,"from_ns")),to=end.value_or(integer(definition,"to_ns"));
    bool keepGoing=true;
    for(const auto& value:definition.value("sources").toArray()){if(!keepGoing)break;check(cancel);const auto source=value.toObject();
        if(source.value("raw_candidate").toBool()){auto p=protocolFor(definition);const auto decoded=decodeRaw(source.value("record_file").toString(),source.value("session").toString(),p,integer(definition,"protocol_generation"),ids,from,to,integer(source,"upper_sequence"),cancel,
            [&](const auto& o,const auto& v,const auto& d){return keepGoing=visitor(o,v,d,source);},progress);
            if(rawStats){rawStats->packets+=decoded.packets;rawStats->logicalFrames+=decoded.logicalFrames;rawStats->failedFrames+=decoded.failedFrames;rawStats->observations+=decoded.observations;rawStats->warmupPackets+=decoded.warmupPackets;rawStats->readNs+=decoded.readNs;rawStats->decodeNs+=decoded.decodeNs;rawStats->configurationNs+=decoded.configurationNs;rawStats->fieldExtractions+=decoded.fieldExtractions;rawStats->totalNs+=decoded.totalNs;}
            continue;}
        QElapsedTimer storeOpenTimer;storeOpenTimer.start();
        auto store=open(source.value("file").toString(),false);store->initialize(source.value("session").toString(),definition.value("decoder_fingerprint").toString(),{},{});QHash<qint64,Variable> vars;QHash<qint64,Domain> domains;
        const auto all=store->variables();for(const auto& v:all)vars.insert(v.key,v);for(const auto& d:store->domains())domains.insert(d.key,d);
        if(plotTimings)plotTimings->windowStoreOpenNs+=storeOpenTimer.nsecsElapsed();
        QElapsedTimer storeVisitTimer;storeVisitTimer.start();
        store->visit({keysFor(all,ids),from,to,integer(source,"upper_sequence"),false},cancel,[&](const auto& o){
            const auto variable=vars.constFind(o.variable);const auto domain=domains.constFind(o.domain);
            if(variable==vars.cend()||domain==domains.cend())HistorySql::fail("持久观测缺少变量或来源字典。");
            return keepGoing=visitor(o,variable.value(),domain.value(),source);
        });
        if(plotTimings){
            const auto readStats=store->observationReadStatistics();
            plotTimings->windowStoreVisitNs+=storeVisitTimer.nsecsElapsed();
            plotTimings->windowStoreRows+=readStats.rowsVisited;
            plotTimings->windowSqlDriverResidualNs+=readStats.sqliteDriverResidualNs;
            plotTimings->windowTypedRowDecodeSampledNs+=readStats.typedRowDecodeEstimatedNs;
            plotTimings->windowPlotVisitorSampledNs+=readStats.visitorEstimatedNs;
            plotTimings->windowVisitorTimingSamples+=readStats.timingSamples;
        }
    }
    check(cancel);current->ensureCurrent(generation);
}
HistoryIndexedResult::TypedSample typedSample(const Observation& o,const Variable& v,const Domain& d,const QJsonObject& source){
    HistoryIndexedResult::TypedSample s;s.telemetryId=v.id;s.sequence=o.sequence;s.logicalFrame=o.logical;s.timeNs=o.timeNs;s.receiveNs=o.receiveNs;s.productionNs=o.productionNs;s.segment=d.segment;
    s.rawValue=o.raw.exactText();s.engineeringText=o.engineering.exactText();s.engineeringValue=o.engineering.number();s.numericValid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;
    s.quality=o.quality;s.bitWidth=v.bitWidth;s.runtimeApplicability=int(o.applicability);s.runtimeRawBitWidth=o.raw.kind==ValueKind::Null?0:v.bitWidth;
    s.runtimeRawSigned=o.raw.kind==ValueKind::Signed;s.session=source.value("session").toString();s.recordFile=source.value("record_file").toString();s.clockDomain=d.clock;s.source=d.source;s.channel=d.channel;
    if(o.raw.kind==ValueKind::Signed||o.raw.kind==ValueKind::Unsigned){s.rawHex=QString::number(o.raw.bits,16).toUpper();if(v.bitWidth>0&&v.bitWidth<64)s.rawHex=QString::number(o.raw.bits&((quint64(1)<<v.bitWidth)-1),16).toUpper();s.rawHex=s.rawHex.rightJustified(qMax(1,(v.bitWidth+3)/4),'0');s.enumText=v.enums.value(qint64(o.raw.bits));}
    else if(const auto stateCode=computedStateNumericValue(o,v))s.enumText=v.enums.value(qint64(*stateCode));
    return s;
}
QJsonObject sampleJson(const Observation& o,const Variable& v,const Domain& d,const QJsonObject& source){const auto s=typedSample(o,v,d,source);
    return {{"id",v.id},{"time_ns",QString::number(o.timeNs)},{"receive_ns",QString::number(o.receiveNs)},{"raw_value",s.rawValue},{"raw_hex",s.rawHex},{"engineering_value",s.engineeringText},{"enum_text",s.enumText},{"has_enum",!v.enums.isEmpty()},
        {"quality",int(o.quality)},{"sequence",QString::number(o.sequence)},{"logical_frame",o.logical},{"observation_ordinal",o.ordinal},{"session",s.session},{"record_file",s.recordFile},{"source",d.source},{"channel",d.channel},{"clock_domain",d.clock},{"time_segment",QString::number(d.segment)},{"bit_width",v.bitWidth},{"runtime_raw_bit_width",s.runtimeRawBitWidth.value_or(0)}};
}
QJsonArray samplePage(const QString& file,qint64 after,int limit){QJsonArray rows;std::atomic_bool cancel=false;qint64 index=0;visit(manifest(file),{},cancel,[&](const auto& o,const auto& v,const auto& d,const auto& source){if(++index>after){auto row=sampleJson(o,v,d,source);row.insert("row_id",QString::number(index));rows.append(row);}return rows.size()<qBound(1,limit,1000);});return rows;}
namespace {
using FrameKey=std::tuple<qint64,QString,qint64,int>;
FrameKey frameKey(const Observation& o,const QJsonObject& source){return {o.timeNs,source.value("session").toString(),o.sequence,o.logical};}
// At most 512 rows per stream/source. A multi-variable export keeps one
// indexed cursor per selected variable.
void orderedRows(const QJsonObject& m,const std::optional<FrameKey>& after,
    const std::function<bool(const Observation&,const Variable&,const Domain&,const QJsonObject&)>& visitor){
    struct Stream{std::shared_ptr<ObservationStore> store;std::unique_ptr<ObservationCursor> forward;QHash<qint64,Variable> variables;QHash<qint64,Domain> domains;QJsonObject source;ReadRequest request;QVector<Observation> batch;int index=0;std::optional<Observation> cursor;};
    std::vector<Stream> streams;const auto ids=selectedIds(m);
    for(const auto& sourceValue:m.value("sources").toArray()){
        const auto source=sourceValue.toObject();if(source.value("raw_candidate").toBool())HistorySql::fail("原始反解候选用于绘图对照；完整导出请使用持久观测候选。");

        Stream sourceStream;
        sourceStream.store=open(source.value("file").toString(),false);
        sourceStream.source=source;
        const auto session=source.value("session").toString();
        sourceStream.store->initialize(session,m.value("decoder_fingerprint").toString(),{},{});
        for(const auto& domain:sourceStream.store->domains())sourceStream.domains.insert(domain.key,domain);
        sourceStream.request={{},integer(m,"from_ns"),integer(m,"to_ns"),integer(source,"upper_sequence"),false};
        // A table may display just a few IDs from a protocol of thousands.
        // Use the dictionary's unique id index instead of parsing every enum.
        const auto selectVariable=[&](const Variable& variable) {
            sourceStream.variables.insert(variable.key,variable);
            sourceStream.request.variables.append(variable.key);
        };
        if(ids.size()<=100) {
            for(const auto& id:ids)
                if(const auto variable=sourceStream.store->variable(id)) selectVariable(*variable);
            std::sort(sourceStream.request.variables.begin(),sourceStream.request.variables.end());
        } else {
            const QSet<QString> wanted(ids.cbegin(),ids.cend());
            for(const auto& variable:sourceStream.store->variables())
                if(wanted.contains(variable.id)) selectVariable(variable);
        }
        if(sourceStream.request.variables.isEmpty())continue;
        if(after){
            Observation cursor;cursor.timeNs=std::get<0>(*after);cursor.sequence=std::get<2>(*after);
            cursor.logical=std::get<3>(*after);cursor.ordinal=std::numeric_limits<int>::max();
            const int order=session.compare(std::get<1>(*after));
            if(order<0)cursor.sequence=std::numeric_limits<qint64>::max();
            if(order>0)cursor.sequence=std::numeric_limits<qint64>::min();
            sourceStream.cursor=cursor;
        }
        const auto prime=[&](Stream stream){
            stream.batch=stream.forward?stream.forward->next(512):stream.store->readPage(stream.request,stream.cursor,512);
            if(!stream.batch.isEmpty())streams.push_back(std::move(stream));
        };
        sourceStream.forward=sourceStream.store->timeOrderedCursor(sourceStream.request,sourceStream.cursor);
        if(sourceStream.forward){
            prime(std::move(sourceStream));
            continue;
        }
        for(const auto key:sourceStream.request.variables){
            Stream stream;stream.store=sourceStream.store;stream.variables=sourceStream.variables;
            stream.source=source;stream.domains=sourceStream.domains;stream.request=sourceStream.request;
            stream.request.variables={key};stream.cursor=sourceStream.cursor;
            if(stream.cursor)stream.cursor->variable=key;
            else stream.forward=stream.store->cursor(stream.request);
            prime(std::move(stream));
        }
    }
    const auto greater=[&](int a,int b){const auto& x=streams[size_t(a)],&y=streams[size_t(b)];const auto& u=x.batch[x.index],&v=y.batch[y.index];const auto ku=frameKey(u,x.source),kv=frameKey(v,y.source);return ku==kv?std::tie(u.ordinal,u.variable)>std::tie(v.ordinal,v.variable):ku>kv;};
    std::priority_queue<int,std::vector<int>,decltype(greater)> heap(greater);for(int i=0;i<int(streams.size());++i)heap.push(i);
    while(!heap.empty()){const int i=heap.top();heap.pop();auto& stream=streams[size_t(i)];const auto value=stream.batch[stream.index];
        const auto variable=stream.variables.constFind(value.variable);if(variable==stream.variables.cend())HistorySql::fail("观测游标返回了未选中的变量。");
        if(!visitor(value,*variable,stream.domains.value(value.domain),stream.source))return;
        if(++stream.index>=stream.batch.size()){stream.cursor=value;stream.batch=stream.forward?stream.forward->next(512):stream.store->readPage(stream.request,stream.cursor,512);stream.index=0;}if(!stream.batch.isEmpty())heap.push(i);
    }
}
void wideRows(const QJsonObject& m,const std::optional<FrameKey>& after,qint64 row,
    const std::function<bool(const QJsonObject&,const FrameKey&)>& visitor,const std::atomic_bool* cancel=nullptr){
    if(m.value("sampling").toString()!="raw"){
        QMap<FrameKey,QJsonObject> buckets;std::optional<qint64> second;bool keep=true;
        const auto flushBuckets=[&](){for(auto i=buckets.cbegin();i!=buckets.cend();++i){if(after&&i.key()<=*after)continue;auto result=i.value();result.insert("row_id",QString::number(++row));if(!visitor(result,i.key())){keep=false;break;}}buckets.clear();return keep;};
        std::optional<FrameKey> rawAfter;if(after)rawAfter=FrameKey{std::get<0>(*after)-1,QString{},std::numeric_limits<qint64>::max(),std::numeric_limits<int>::max()};
        orderedRows(m,rawAfter,[&](const auto& o,const auto& v,const auto& d,const auto& source){if(cancel)check(*cancel);const qint64 q=o.timeNs/1000000000LL,tick=(q-(o.timeNs<0&&o.timeNs%1000000000LL?1:0))*1000000000LL;
            if(second&&tick!=*second&&!flushBuckets())return false;second=tick;const FrameKey key{tick,source.value("session").toString(),o.domain,0};auto result=buckets.value(key);auto cells=result.value("cells").toObject();const auto sample=sampleJson(o,v,d,source);cells.insert(v.id,sample);result={{"time_ns",QString::number(tick)},{"frame_context",sample},{"clock_domain",d.clock},{"time_segment",QString::number(d.segment)},{"cells",cells}};buckets.insert(key,result);return true;});if(keep)flushBuckets();return;
    }
    QJsonObject cells,context;std::optional<FrameKey> previous;
    const auto flush=[&](){if(cells.isEmpty())return true;auto result=context;result.insert("row_id",QString::number(++row));result.insert("cells",cells);cells={};return visitor(result,*previous);};
    bool keep=true;orderedRows(m,after,[&](const auto& o,const auto& v,const auto& d,const auto& source){const auto key=frameKey(o,source);if(previous&&key!=*previous&&!flush()){keep=false;return false;}previous=key;const auto sample=sampleJson(o,v,d,source);context={{"time_ns",QString::number(o.timeNs)},{"frame_context",sample},{"clock_domain",d.clock},{"time_segment",QString::number(d.segment)}};cells.insert(v.id,sample);return true;});if(keep)flush();
}
}
SecondWindowPage secondWindowPage(const QJsonObject& frozenManifest, const QStringList& ids,
    qint64 fromNs, qint64 toNs, const QString& afterCursor, int limit, const std::atomic_bool& cancel) {
    check(cancel);
    QJsonObject window = frozenManifest;
    window.insert("ids", QJsonArray::fromStringList(ids));
    window.insert("from_ns", QString::number(fromNs));
    window.insert("to_ns", QString::number(toNs));
    window.insert("sampling", "second");
    std::optional<FrameKey> after;
    qint64 rowNumber = 0;
    if (!afterCursor.isEmpty()) {
        const auto bytes = QByteArray::fromBase64(afterCursor.mid(2).toLatin1(), QByteArray::Base64UrlEncoding);
        const auto fields = QJsonDocument::fromJson(bytes).array();
        bool timeOk=false, domainOk=false, rowOk=false;
        if (!afterCursor.startsWith("s:") || fields.size()!=4)
            HistorySql::fail(QStringLiteral("每秒末次的视窗分页游标无效。"));
        const auto time = fields.at(0).toString().toLongLong(&timeOk);
        const auto domain = fields.at(2).toString().toLongLong(&domainOk);
        rowNumber = fields.at(3).toString().toLongLong(&rowOk);
        if (!timeOk || !domainOk || !rowOk || fields.at(1).toString().isEmpty() || rowNumber<=0)
            HistorySql::fail(QStringLiteral("每秒末次的视窗分页游标无效。"));
        after = FrameKey{time,fields.at(1).toString(),domain,0};
    }
    SecondWindowPage result;
    FrameKey last;
    const auto protocol = protocolFor(window);
    wideRows(window,after,rowNumber,[&](const QJsonObject& row,const FrameKey& key) {
        if (result.rows.size() == limit) {
            const QJsonArray fields{QString::number(std::get<0>(last)),std::get<1>(last),
                QString::number(std::get<2>(last)),result.rows.last().toObject().value("row_id")};
            result.nextCursor = "s:" + QString::fromLatin1(QJsonDocument(fields).toJson(QJsonDocument::Compact)
                .toBase64(QByteArray::Base64UrlEncoding | QByteArray::OmitTrailingEquals));
            return false;
        }
        result.rows.append(row);
        last=key;
        return true;
    },&cancel);
    protocol->ensureCurrent(integer(window,"protocol_generation"));
    return result;
}
HistoryIndexedResult::ViewportPage viewportPage(const QJsonObject& definition,std::shared_ptr<void> sourceOwner,
    const QStringList& requested,qint64 fromNs,qint64 toNs,const HistoryIndexedResult::ViewportFrameCursor& after,
    int pageSize,const std::atomic_bool& cancel) {
    Q_UNUSED(sourceOwner);check(cancel);HistoryIndexedResult::ViewportPage result;pageSize=qBound(1,pageSize,500);
    const qint64 from=qMax(fromNs,integer(definition,"from_ns")),to=qMin(toNs,integer(definition,"to_ns"));
    if(from>to||requested.isEmpty()||definition.value("state").toString()!=QStringLiteral("COMPLETED"))return result;
    const auto permitted=selectedIds(definition);QStringList ids=requested;ids.removeDuplicates();
    for(const auto& id:ids)if(!permitted.contains(id))HistorySql::fail(QStringLiteral("变量不属于本次已完成查询：")+id);
    auto scoped=definition;scoped.insert(QStringLiteral("ids"),QJsonArray::fromStringList(ids));
    scoped.insert(QStringLiteral("from_ns"),QString::number(from));scoped.insert(QStringLiteral("to_ns"),QString::number(to));
    std::optional<FrameKey> cursor;
    if(after.valid)cursor=FrameKey{after.timeNs,after.session,after.sequence,after.logicalFrame};
    std::optional<FrameKey> activeKey;HistoryIndexedResult::ViewportFrame activeFrame;
    const auto protocol=protocolFor(definition);const qint64 generation=integer(definition,"protocol_generation");
    orderedRows(scoped,cursor,[&](const Observation& observation,const Variable& variable,const Domain& domain,const QJsonObject& source) {
        check(cancel);++result.samplesRead;const auto key=frameKey(observation,source);
        if(activeKey&&key!=*activeKey) {
            result.frames.append(std::move(activeFrame));activeFrame={};activeKey.reset();
            if(result.frames.size()>=pageSize){result.hasMore=true;return false;}
        }
        if(!activeKey) {
            activeKey=key;const auto sample=typedSample(observation,variable,domain,source);
            activeFrame.cursor={sample.timeNs,sample.recordFile,sample.session,sample.sequence,sample.logicalFrame,
                sample.source,sample.channel,sample.clockDomain,sample.segment,true};
            activeFrame.samples.append(sample);
        } else activeFrame.samples.append(typedSample(observation,variable,domain,source));
        return true;
    });
    if(!result.hasMore&&activeKey)result.frames.append(std::move(activeFrame));
    if(!result.frames.isEmpty())result.nextCursor=result.frames.back().cursor;
    check(cancel);protocol->ensureCurrent(generation);return result;
}
void forEachRow(const QString& file,const std::function<bool(const QJsonObject&)>& visitor,const std::atomic_bool* cancellation){
    auto m=manifest(file);const auto current=protocolFor(m);const auto generation=integer(m,"protocol_generation");m.insert("sampling","raw");
    bool raw=false;for(const auto& value:m.value("sources").toArray())raw|=value.toObject().value("raw_candidate").toBool();
    if(!raw){wideRows(m,{},0,[&](const auto& row,const auto&){if(cancellation)check(*cancellation);current->ensureCurrent(generation);return visitor(row);});current->ensureCurrent(generation);return;}
    // A exports in physical recording order, including a clock rollback. Only
    // the current logical frame is assembled; no temporary observation database.
    QJsonObject cells,context;std::optional<FrameKey> frame;qint64 row=0;bool keep=true;
    const auto flush=[&](){if(cells.isEmpty())return true;auto result=context;result.insert("row_id",QString::number(++row));result.insert("cells",cells);cells={};return visitor(result);};
    std::atomic_bool neverCancelled=false;
    visit(m,{},cancellation?*cancellation:neverCancelled,[&](const auto& o,const auto& v,const auto& d,const auto& source){const auto key=frameKey(o,source);
        if(frame&&key!=*frame&&!flush()){keep=false;return false;}frame=key;const auto sample=sampleJson(o,v,d,source);
        context={{"time_ns",QString::number(o.timeNs)},{"frame_context",sample},{"clock_domain",d.clock},{"time_segment",QString::number(d.segment)}};
        cells.insert(v.id,sample);return true;
    });
    if(keep)flush();
}
QJsonArray page(const QString& file,qint64 after,int limit){
    QElapsedTimer pageTimer;pageTimer.start();QElapsedTimer wideTimer;
    const auto definition=manifest(file);const auto current=protocolFor(definition);const auto generation=integer(definition,"protocol_generation");const qint64 manifestMs=pageTimer.elapsed();
    QJsonArray rows;HistorySql::Connection db(file);HistorySql::sql(db.db,"CREATE TABLE IF NOT EXISTS page_cursor(row_start INTEGER PRIMARY KEY,time_ns INTEGER,session TEXT,seq INTEGER,logical INTEGER)");
    QSqlQuery find(db.db);find.prepare("SELECT row_start,time_ns,session,seq,logical FROM page_cursor WHERE row_start<=? ORDER BY row_start DESC LIMIT 1");find.addBindValue(after);HistorySql::exec(find);qint64 start=0;std::optional<FrameKey> cursor;
    if(find.next()){start=find.value(0).toLongLong();cursor=FrameKey{find.value(1).toLongLong(),find.value(2).toString(),find.value(3).toLongLong(),find.value(4).toInt()};}find.finish();std::optional<FrameKey> last;qint64 lastRow=after;
    wideTimer.start();
    wideRows(definition,cursor,start,[&](const auto& row,const auto& key){if(integer(row,"row_id")>after){rows.append(row);last=key;lastRow=integer(row,"row_id");}return rows.size()<qBound(1,limit,1000);});
    const qint64 wideMs=wideTimer.elapsed();
    current->ensureCurrent(generation);
    if(last){QSqlQuery save(db.db);save.prepare("INSERT OR REPLACE INTO page_cursor VALUES(?,?,?,?,?)");save.addBindValue(lastRow);save.addBindValue(std::get<0>(*last));save.addBindValue(std::get<1>(*last));save.addBindValue(std::get<2>(*last));save.addBindValue(std::get<3>(*last));HistorySql::exec(save);}return rows;
}
qint64 setSampling(const QString& file,const QString& sampling,const std::atomic_bool& cancel){check(cancel);auto m=manifest(file);m.insert("sampling",sampling);qint64 count=0;const auto ids=selectedIds(m);for(const auto& value:m.value("sources").toArray()){const auto source=value.toObject();if(source.value("raw_candidate").toBool())continue;auto store=open(source.value("file").toString(),false);store->initialize(source.value("session").toString(),m.value("decoder_fingerprint").toString(),{},{});ReadRequest request{keysFor(store->variables(),ids),integer(m,"from_ns"),integer(m,"to_ns"),integer(source,"upper_sequence"),false};request.bucketNs=sampling=="raw"?0:1000000000LL;count+=store->frameCount(request,cancel);}m.insert("rows",QString::number(count));writeDescriptor(file,m);HistorySql::Connection db(file);auto q=HistorySql::sql(db.db,"SELECT 1 FROM sqlite_master WHERE name='page_cursor'");const bool present=q.next();q.finish();if(present)HistorySql::sql(db.db,"DELETE FROM page_cursor");return count;}

std::shared_ptr<const VtmPlot::PlotDataSet> plot(const std::shared_ptr<const HistoryQueryDataHandle>& handle,
    const HistoryPlotWindowRequest& request,const std::atomic_bool& cancel,HistoryPlotReadTimings* timings,const std::function<void(qint64)>& progress){
    check(cancel);const auto current=protocolFor(handle->manifest);const auto generation=integer(handle->manifest,"protocol_generation");QElapsedTimer timer;timer.start();auto data=std::make_shared<VtmPlot::PlotDataSet>();data->owner=std::const_pointer_cast<HistoryQueryDataHandle>(handle);data->querySessionIdentity=handle->resultFile;
    data->timeBasis=handle->timeBasis;data->windowed=true;data->windowFromNs=request.fromNs;data->windowToNs=request.toNs;data->windowPixelWidth=request.pixelWidth;data->windowGeneration=request.requestGeneration;data->windowRequestKey=HistoryPlotDataReader::windowRequestKey(request);
    QJsonArray plotGapJson=handle->manifest.value(QStringLiteral("plot_gaps")).toArray();
    if(plotGapJson.isEmpty())plotGapJson=handle->manifest.value(QStringLiteral("gaps")).toArray();
    const auto gapTime=[](const QJsonObject& gap,const QString& key) {
        const auto value=gap.value(key);return value.isString()?value.toString().toLongLong():value.toVariant().toLongLong();
    };
    for(const auto& value:plotGapJson) {
        const auto gap=value.toObject();VtmPlot::TimeGap item;
        item.fromNs=gapTime(gap,QStringLiteral("from_ns"));item.toNs=gapTime(gap,QStringLiteral("to_ns"));
        item.recordingSessionId=gap.value(QStringLiteral("session")).toString(gap.value(QStringLiteral("recording_session_id")).toString());
        item.source=gap.value(QStringLiteral("source")).toString();item.channel=gap.value(QStringLiteral("channel")).toString();
        item.clockDomain=gap.value(QStringLiteral("clock_domain")).toString();
        if(item.fromNs<item.toNs){HistoryPlotMemory::accountGap(*data,item);data->gaps.append(std::move(item));}
    }
    const auto continuityGapsFor=[&](const QString& session,const QVector<Domain>& domains) {
        QVector<SimplePlot::ContinuityGap> result;
        for(const auto& gap:data->gaps) {
            if(!gap.recordingSessionId.isEmpty()&&gap.recordingSessionId!=session)continue;
            bool matched=false;
            for(const auto& domain:domains) {
                if(!gap.source.isEmpty()&&gap.source!=domain.source)continue;
                if(!gap.channel.isEmpty()&&gap.channel!=domain.channel)continue;
                if(!gap.clockDomain.isEmpty()&&gap.clockDomain!=domain.clock)continue;
                result.append({gap.fromNs,gap.toNs,domain.key});matched=true;
            }
            if(!matched&&domains.isEmpty()&&gap.source.isEmpty()&&gap.channel.isEmpty()&&gap.clockDomain.isEmpty())
                result.append({gap.fromNs,gap.toNs,{}});
        }
        return result;
    };
    auto panels=request.panels;if(panels.isEmpty()){HistoryPlotPanelWindowRequest p;p.ids=request.ids.isEmpty()?handle->telemetryIds:request.ids;p.fromNs=request.fromNs;p.toNs=request.toNs;p.hasTimeRange=true;p.pixelWidth=request.pixelWidth;p.plotType=request.plotType;p.preserveContinuity=request.preserveContinuity;p.preserveTransitions=request.preserveTransitions;panels.append(p);}
    QStringList ids;for(const auto& p:panels)for(const auto& id:p.ids)if(!ids.contains(id))ids.append(id);
    using Key=std::tuple<QString,QString,qint64,qint64,int>;
    struct Reduction{std::unique_ptr<SimplePlot::ObservationReducer> reducer;Variable variable;Domain domain;QJsonObject source;QString session,record;};
    std::map<Key,Reduction> reducers;QHash<QString,int> emitted;DecodeStats rawStats;
    QHash<QString,bool> lodPointIsExact;
    const auto pointIdentity=[](const Observation& o,const QString& variableId,const QString& session,const QString& record) {
        return session+QChar(0x1f)+record+QChar(0x1f)+variableId+QChar(0x1f)
            +QString::number(o.domain)+':'+QString::number(o.sequence)+':'+QString::number(o.logical)+':'+QString::number(o.ordinal);
    };
    const auto emitSample=[&](const Observation& o,const Variable& v,const Domain& d,const QJsonObject& source,const SimplePlot::ReducedPoint* point,const QString& panelId,const QString& session,const QString& record,bool compactProjection=false){
        const QString identity=pointIdentity(o,v.id,session,record);
        TelemetryPlotReductionMark mark;
        if(point){mark.breakBefore=point->breakBefore;mark.denseStateActivity=point->denseStateActivity;mark.stateTransitionCount=point->transitionCount;mark.stateActivityMinimum=point->activityMinimumCode.number();mark.stateActivityMaximum=point->activityMaximumCode.number();mark.stateActivityFromNs=point->activityFromNs;mark.stateActivityToNs=point->activityToNs;mark.stateActivityMinimumExactText=point->activityMinimumCode.exactText();mark.stateActivityMaximumExactText=point->activityMaximumCode.exactText();}
        const auto found=emitted.constFind(identity);
        if(found!=emitted.cend()){auto& existing=data->samples[v.id][found.value()];if(!existing.panelMarks.contains(panelId))HistoryPlotMemory::attach(*data)->add(sizeof(mark)+sizeof(QString)+96);existing.panelMarks.insert(panelId,mark);return;}
        emitted.insert(identity,data->samples[v.id].size());TelemetryPlotSample s;s.telemetryId=v.id;s.receiveTimestampNs=o.timeNs;s.originalReceiveTimestampNs=o.receiveNs;s.productionTimestampNs=o.productionNs;s.panelMarks.insert(panelId,mark);
        s.bucketProjection=compactProjection||!lodPointIsExact.value(identity,true);s.physicalSequence=o.sequence;s.logicalFrame=o.logical;s.observationOrdinal=o.ordinal;s.batchKey=o.sequence;s.engineeringValue=plotEngineeringValue(o,v);
        s.valid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;s.rawNumericValue=o.raw.kind==ValueKind::Null||o.raw.kind==ValueKind::Array?std::optional<double>{}:o.raw.number();
        s.stateNumericValue=computedStateNumericValue(o,v);
        s.rawExactText=o.raw.exactText();s.logicalRaw=s.rawExactText;s.exactEngineeringText=o.engineering.exactText();s.stateText=variableStateText(o,v);s.qualityCode=int(o.quality);s.quality=QString::number(int(o.quality));s.bitWidth=v.bitWidth;
        s.recordingSessionId=session;s.recordFile=record;s.source=d.source;s.channel=d.channel;s.clockDomain=d.clock;s.timeSegment=s.recordingSessionId+':'+QString::number(d.segment);s.frameKey=s.recordingSessionId+':'+QString::number(o.sequence)+':'+QString::number(o.logical);
        s.runtimeApplicability=int(o.applicability);s.runtimeRawBitWidth=o.raw.kind==ValueKind::Null?0:v.bitWidth;s.runtimeRawSigned=o.raw.kind==ValueKind::Signed;
        if(point){s.breakBefore=point->breakBefore;s.denseStateActivity=point->denseStateActivity;s.stateTransitionCount=point->transitionCount;s.stateActivityMinimum=point->activityMinimumCode.number();s.stateActivityMaximum=point->activityMaximumCode.number();s.stateActivityFromNs=point->activityFromNs;s.stateActivityToNs=point->activityToNs;s.stateActivityMinimumExactText=point->activityMinimumCode.exactText();s.stateActivityMaximumExactText=point->activityMaximumCode.exactText();}
        HistoryPlotMemory::account(*data,s);HistoryPlotMemory::attach(*data)->add(sizeof(mark)+sizeof(QString)+96);data->samples[v.id].append(std::move(s));TelemetryPlotSeriesSpec meta;meta.telemetryId=v.id;meta.label=v.name;meta.unit=v.unit;meta.state=v.state;data->metadata.insert(v.id,meta);
    };
    // Assign a compact (recording, variable) exactly once before the legacy
    // numeric and state planners can claim it. Its stored transition summaries
    // feed the same state reducer as exact typed observations.
    QJsonArray compactDiagnostics;
    QJsonArray legacySources;
    const bool diagnoseCompact=qEnvironmentVariableIntValue("VTMONITOR_COMPACT_PLOT_DIAGNOSTICS")>0;
    const auto observationSources=handle->manifest.value(QStringLiteral("sources")).toArray();
    for(const auto& item:observationSources) {
        check(cancel);
        const auto source=item.toObject();
        const QString file=source.value(QStringLiteral("file")).toString();
        const auto compactMarker=source.value(QStringLiteral("compact_observations"));
        const bool possibleCompact=!source.value(QStringLiteral("raw_candidate")).toBool() &&
            (compactMarker.toBool() || (compactMarker.isUndefined() && QFileInfo(file).dir().dirName()==rowObservationDirectory));
        if(!possibleCompact) {
            legacySources.append(source);
            continue;
        }
        QElapsedTimer openTimer;
        openTimer.start();
        const auto session=source.value(QStringLiteral("session")).toString();
        const auto record=source.value(QStringLiteral("record_file")).toString();
        auto store=open(file,false);
        store->initialize(session,handle->manifest.value(QStringLiteral("decoder_fingerprint")).toString(),{},{});
        if(timings) timings->windowStoreOpenNs+=openTimer.nsecsElapsed();
        if(!store->usesCompactBlocks()) {
            legacySources.append(source);
            continue;
        }

        const auto sourceDomains=store->domains();
        QHash<qint64,Domain> domains;
        for(const auto& domain:sourceDomains) domains.insert(domain.key,domain);
        const auto gaps=continuityGapsFor(session,sourceDomains);
        for(const auto& id:ids) {
            check(cancel);
            const auto definition=store->variable(id);
            if(!definition) continue;
            const auto& variable=*definition;
            struct PanelRead {
                const HistoryPlotPanelWindowRequest* panel;
                SimplePlot::Window window;
                bool exactCoordinates;
                std::map<qint64,std::unique_ptr<SimplePlot::ObservationReducer>> reducers;
                qint64 lastDomain=0;
                SimplePlot::ObservationReducer* lastReducer=nullptr;
            };
            std::vector<PanelRead> reads;
            for(const auto& panel:panels) {
                if(!panel.ids.contains(id)) continue;
                SimplePlot::Window window;
                window.recordingSessionId=session;
                window.fromNs=panel.hasTimeRange?panel.fromNs:request.fromNs;
                window.toNs=panel.hasTimeRange?panel.toNs:request.toNs;
                window.pixelWidth=qMax(1,panel.pixelWidth);
                window.state=variable.state||panel.plotType==VtmPlot::Type::State;
                window.preserveContinuity=panel.preserveContinuity;
                window.preserveTransitions=panel.transitionModes.isEmpty()?panel.preserveTransitions:panel.transitionModes.value(id,false);
                window.valueMode=panel.valueModes.value(id,request.valueMode)==QStringLiteral("raw")
                    ?SimplePlot::ValueMode::Raw:SimplePlot::ValueMode::Engineering;
                window.gaps=gaps;
                const bool exact=panel.plotType==VtmPlot::Type::XY||panel.plotType==VtmPlot::Type::XYZ;
                reads.push_back({&panel,std::move(window),exact,{}});
            }
            if(reads.empty()) continue;
            const auto& lead=reads.front().window;
            ReadRequest read{{variable.key},lead.fromNs,lead.toNs,integer(source,"upper_sequence"),false};
            bool commonSummary=true;
            bool exactCoordinates=false;
            for(const auto& target:reads) {
                const auto& w=target.window;
                read.fromNs=qMin(read.fromNs,w.fromNs);
                read.toNs=qMax(read.toNs,w.toNs);
                exactCoordinates|=target.exactCoordinates;
                commonSummary &= !target.exactCoordinates && w.fromNs==lead.fromNs && w.toNs==lead.toNs &&
                    w.pixelWidth==lead.pixelWidth && w.state==lead.state &&
                    w.preserveContinuity==lead.preserveContinuity && w.preserveTransitions==lead.preserveTransitions;
            }
            if(exactCoordinates) {
                read.fromNs=qMin(read.fromNs,request.fromNs);
                read.toNs=qMax(read.toNs,request.toNs);
            }
            const auto key=[](const Observation& row) {
                return qMakePair(row.sequence,(quint64(quint32(row.logical))<<32)|quint32(row.ordinal));
            };
            QSet<QPair<qint64,quint64>> projected;
            const auto consume=[&](const Observation& row,bool projection) {
                if(projection) projected.insert(key(row));
                for(auto& target:reads) {
                    if(target.exactCoordinates) {
                        emitSample(row,variable,domains.value(row.domain),source,nullptr,target.panel->panelId,session,record);
                        continue;
                    }
                    if(row.timeNs<target.window.fromNs || row.timeNs>target.window.toNs) continue;
                    // A compact block normally stays within a single domain.
                    if(!target.lastReducer || target.lastDomain!=row.domain) {
                        auto& reducer=target.reducers[row.domain];
                        if(!reducer) reducer=std::make_unique<SimplePlot::ObservationReducer>(variable.key,target.window);
                        target.lastReducer=reducer.get();
                        target.lastDomain=row.domain;
                    }
                    if(target.lastReducer->append(row)==SimplePlot::AppendResult::OutOfOrder)
                        HistorySql::fail(QStringLiteral("历史观测读取顺序违反时间/序号契约。"));
                }
                return !cancel.load(std::memory_order_relaxed);
            };
            PlotObservationScan scan;
            scan.collectDetails=diagnoseCompact;
            QElapsedTimer visitTimer;
            visitTimer.start();
            const bool usedBlocks=commonSummary && store->visitPlot(read,lead,cancel,scan,consume);
            if(!usedBlocks) {
                store->visit(read,cancel,[&](const Observation& row) {
                    ++scan.observations;
                    ++scan.typedRows;
                    ++scan.decodedTypedRows;
                    if(row.quality==DataQuality::Valid) ++scan.valid; else ++scan.invalid;
                    return consume(row,false);
                });
            }
            check(cancel);
            const auto visitNs=visitTimer.nsecsElapsed();
            QElapsedTimer finishTimer;
            finishTimer.start();
            for(auto& target:reads) for(auto& [domain,reducer]:target.reducers) {
                for(const auto& point:reducer->finish()) {
                    emitSample(point.observation,variable,domains.value(domain),source,&point,
                        target.panel->panelId,session,record,projected.contains(key(point.observation)));
                }
            }
            const auto finishNs=finishTimer.nsecsElapsed();
            if(timings) {
                timings->windowInputSamples+=scan.observations;
                timings->sourceInputSamples[session]+=scan.observations;
                timings->typedReadRows+=scan.typedRows;
                timings->validInputSamples+=scan.valid;
                timings->invalidInputSamples+=scan.invalid;
                timings->windowSummaryHits+=scan.summaries;
                timings->windowSummaryBlocksRead+=scan.summaries;
                timings->windowStoreRows+=scan.typedRows;
                timings->windowStoreVisitNs+=visitNs;
                timings->windowReducerFinishNs+=finishNs;
            }
            if(diagnoseCompact) {
                QJsonObject fallbacks;
                for(auto it=scan.fallbacks.cbegin();it!=scan.fallbacks.cend();++it) {
                    const auto& f=it.value();
                    QJsonArray examples;
                    for(const auto& range:f.examples)
                        examples.append(QJsonArray{QString::number(range.fromNs),QString::number(range.toNs)});
                    fallbacks.insert(it.key(),QJsonObject{{"blocks",f.blocks},{"decoded_rows",f.rows},{"invalid_rows",f.invalidRows},
                        {"first_ns",QString::number(f.fromNs)},{"last_ns",QString::number(f.toNs)},
                        {"first_sequence",f.firstSequence},{"last_sequence",f.lastSequence},{"merged_ranges",f.ranges},{"range_examples",examples}});
                }
                if(!usedBlocks) fallbacks.insert(QStringLiteral("exact_panel_contract"),QJsonObject{
                    {"decoded_rows",scan.decodedTypedRows},
                    {"ranges",QJsonArray{QJsonArray{QString::number(read.fromNs),QString::number(read.toNs)}}}});
                compactDiagnostics.append(QJsonObject{{"id",id},{"session",session},
                    {"path",usedBlocks?(lead.state?"compact_state":"compact_numeric"):"compact_exact"},
                    {"observations",scan.observations},{"selected_blocks",scan.blocks},{"summary_blocks",scan.summaries},
                    {"state_summary_blocks",scan.stateSummaries},{"summary_rows",scan.summaryRows},
                    {"summary_bytes",scan.summaryBytes},{"detail_bytes",scan.payloadBytes},
                    {"detail_rows",scan.typedRows},{"decoded_detail_rows",scan.decodedTypedRows},
                    {"upper_sequence",read.upperSequence},{"pixel_width",lead.pixelWidth},
                    {"metadata_ms",double(scan.metadataNs)/1.0e6},{"blob_read_ms",double(scan.blobReadNs)/1.0e6},
                    {"decode_ms",double(scan.decodeNs)/1.0e6},{"visit_ms",double(visitNs)/1.0e6},
                    {"finish_ms",double(finishNs)/1.0e6},{"fallbacks",fallbacks}});
            }
        }
    }
    if(diagnoseCompact && !compactDiagnostics.isEmpty())
        qInfo().noquote()<<"VTM_COMPACT_PLOT"<<QJsonDocument(QJsonObject{
            {"generation",QString::number(request.requestGeneration)},{"width",request.pixelWidth},
            {"from_ns",QString::number(request.fromNs)},{"to_ns",QString::number(request.toNs)},
            {"variables",compactDiagnostics}}).toJson(QJsonDocument::Compact);
    const auto emitStateIndexSample=[&](const StateEventKey& key,const Value& value,bool hasValue,
        const Domain& domain,const Variable& variable,const QVector<QString>& panelIds,
        bool breakBefore,bool stateIndexEvent,bool denseStateActivity,quint64 transitionCount,
        const Value& activityMinimum,const Value& activityMaximum,qint64 activityFromNs,qint64 activityToNs,
        const QString& session,const QString& record){
        const QString identity=session+QChar(0x1f)+record+QChar(0x1f)+variable.id+QChar(0x1f)
            +QString::number(key.domainKey)+':'+QString::number(key.sequence)+':'+QString::number(key.logical)+':'+QString::number(key.ordinal);
        TelemetryPlotReductionMark mark;mark.breakBefore=breakBefore;mark.denseStateActivity=denseStateActivity;
        mark.stateTransitionCount=transitionCount;
        mark.stateActivityMinimum=activityMinimum.kind==ValueKind::Null?0:activityMinimum.number();
        mark.stateActivityMaximum=activityMaximum.kind==ValueKind::Null?0:activityMaximum.number();
        mark.stateActivityMinimumExactText=activityMinimum.kind==ValueKind::Null?QString{}:activityMinimum.exactText();
        mark.stateActivityMaximumExactText=activityMaximum.kind==ValueKind::Null?QString{}:activityMaximum.exactText();
        mark.stateActivityFromNs=activityFromNs;mark.stateActivityToNs=activityToNs;
        const auto found=emitted.constFind(identity);
        if(found!=emitted.cend()) {
            auto& existing=data->samples[variable.id][found.value()];
            for(const auto& panelId:panelIds) {
                const auto prior=existing.panelMarks.value(panelId);
                TelemetryPlotReductionMark merged=prior;
                merged.breakBefore|=mark.breakBefore;
                if(mark.denseStateActivity)merged=mark;
                if(mark.denseStateActivity) {
                    existing.breakBefore|=mark.breakBefore;
                    existing.denseStateActivity=true;
                    existing.stateTransitionCount=mark.stateTransitionCount;
                    existing.stateActivityMinimum=mark.stateActivityMinimum;
                    existing.stateActivityMaximum=mark.stateActivityMaximum;
                    existing.stateActivityFromNs=mark.stateActivityFromNs;
                    existing.stateActivityToNs=mark.stateActivityToNs;
                    if(existing.stateActivityMinimumExactText.isEmpty()&&!mark.stateActivityMinimumExactText.isEmpty())
                        existing.stateActivityMinimumExactText=mark.stateActivityMinimumExactText;
                    if(existing.stateActivityMaximumExactText.isEmpty()&&!mark.stateActivityMaximumExactText.isEmpty())
                        existing.stateActivityMaximumExactText=mark.stateActivityMaximumExactText;
                    existing.stateIndexActivity|=existing.stateIndexEvent;
                }
                const qint64 exactTextBytes=(mark.stateActivityMinimumExactText.size()+mark.stateActivityMaximumExactText.size())*2;
                if(!existing.panelMarks.contains(panelId))HistoryPlotMemory::attach(*data)->add(sizeof(mark)+sizeof(QString)+96+exactTextBytes);
                else if(mark.denseStateActivity)HistoryPlotMemory::attach(*data)->add(exactTextBytes);
                existing.panelMarks.insert(panelId,merged);
            }
            return;
        }
        emitted.insert(identity,data->samples[variable.id].size());
        TelemetryPlotSample sample;sample.telemetryId=variable.id;
        sample.receiveTimestampNs=key.timeNs;sample.originalReceiveTimestampNs=key.timeNs;
        sample.physicalSequence=key.sequence;sample.logicalFrame=key.logical;sample.observationOrdinal=key.ordinal;sample.batchKey=quint64(key.sequence);
        sample.recordingSessionId=session;sample.recordFile=record;sample.source=domain.source;
        sample.channel=domain.channel;sample.clockDomain=domain.clock;
        sample.timeSegment=session+QLatin1Char(':')+QString::number(domain.segment);
        sample.frameKey=session+QLatin1Char(':')+QString::number(key.sequence)+QLatin1Char(':')+QString::number(key.logical);
        const bool valid=hasValue&&VtmHistory::StateTransitionCore::isComparableValue(value);
        sample.valid=valid;sample.qualityCode=int(valid?DataQuality::Valid:DataQuality::Invalid);
        sample.quality=QString::number(sample.qualityCode);sample.rawExactText=valid?value.exactText():QString{};
        sample.logicalRaw=sample.rawExactText;sample.stateText=valid?variableStateText(value,variable):QString{};
        // This is a typed state-index projection, not a complete Observation:
        // keep exact Raw text/value identity and leave engineering fields empty.
        sample.stateIndexEvent=stateIndexEvent;
        if(valid)sample.rawNumericValue=value.number();
        sample.bitWidth=variable.bitWidth;sample.runtimeRawBitWidth=valid?variable.bitWidth:0;
        if(valid)sample.runtimeRawSigned=value.kind==ValueKind::Signed;
        sample.runtimeApplicability=valid?int(TelemetryApplicability::Applicable):int(TelemetryApplicability::Unknown);
        sample.breakBefore=breakBefore;sample.denseStateActivity=denseStateActivity;
        sample.stateTransitionCount=transitionCount;sample.stateActivityMinimum=mark.stateActivityMinimum;
        sample.stateActivityMaximum=mark.stateActivityMaximum;
        sample.stateActivityFromNs=activityFromNs;sample.stateActivityToNs=activityToNs;
        sample.stateActivityMinimumExactText=mark.stateActivityMinimumExactText;
        sample.stateActivityMaximumExactText=mark.stateActivityMaximumExactText;
        sample.stateIndexActivity=denseStateActivity&&!stateIndexEvent;
        for(const auto& panelId:panelIds)sample.panelMarks.insert(panelId,mark);
        HistoryPlotMemory::account(*data,sample);
        HistoryPlotMemory::attach(*data)->add(qint64(panelIds.size())*(sizeof(mark)+sizeof(QString)+96));
        data->samples[variable.id].append(std::move(sample));
        TelemetryPlotSeriesSpec metadata;metadata.telemetryId=variable.id;metadata.label=variable.name;
        metadata.unit=variable.unit;metadata.state=variable.state;data->metadata.insert(variable.id,metadata);
    };
    QHash<QString,Variable> metaVars;
    // Same sample shape as emitSample, without the cross-panel identity table.
    // Bucket points never repeat, so dedup is unnecessary here; the synthetic
    // observation always carries the summary values themselves.
    const auto makeSample=[&](const Observation& o,const Variable& v,const Domain& d,const QVector<QString>& panelIds,const QString& session,const QString& record){
        TelemetryPlotSample s;s.telemetryId=v.id;s.receiveTimestampNs=o.timeNs;s.originalReceiveTimestampNs=o.receiveNs;s.productionTimestampNs=o.productionNs;
        s.physicalSequence=o.sequence;s.logicalFrame=o.logical;s.observationOrdinal=o.ordinal;s.batchKey=o.sequence;s.engineeringValue=plotEngineeringValue(o,v);
        s.valid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;
        s.rawNumericValue=o.raw.kind==ValueKind::Null||o.raw.kind==ValueKind::Array?std::optional<double>{}:o.raw.number();
        s.stateNumericValue=computedStateNumericValue(o,v);
        s.qualityCode=int(o.quality);s.quality=QString::number(int(o.quality));s.bitWidth=v.bitWidth;
        s.recordingSessionId=session;s.recordFile=record;s.source=d.source;s.channel=d.channel;s.clockDomain=d.clock;s.timeSegment=session+':'+QString::number(d.segment);s.frameKey=session+':'+QString::number(o.sequence)+':'+QString::number(o.logical);
        s.runtimeApplicability=int(o.applicability);s.runtimeRawBitWidth=o.raw.kind==ValueKind::Null?0:v.bitWidth;s.runtimeRawSigned=o.raw.kind==ValueKind::Signed;
        // One shared, empty mark map per panel set: samples in a bucket plot all
        // carry the same (empty) mark, and QHash assignment is a shared copy.
        static thread_local QHash<QString,QMap<QString,TelemetryPlotReductionMark>> markTemplates;
        const QString markKey=panelIds.join(QChar(0x1f));
        auto markIt=markTemplates.find(markKey);
        if(markIt==markTemplates.end()){QMap<QString,TelemetryPlotReductionMark> marks;for(const auto& panelId:panelIds)marks.insert(panelId,TelemetryPlotReductionMark{});markIt=markTemplates.insert(markKey,marks);}
        s.panelMarks=markIt.value();
        HistoryPlotMemory::account(*data,s);
        return s;
    };
    // A long window can be summarized from the per-minute bucket table. Keep
    // completion per selected numeric variable; a bucket for one variable must
    // not make the unbucketed state IDs skip their exact reduction below.
    QJsonObject queryDefinitions=handle->manifest.value("definitions").toObject();
    if(queryDefinitions.isEmpty())queryDefinitions=handle->manifest.value("column_definitions").toObject();
    const auto stateDefinition=[](const QJsonObject& definition) {
        if(definition.value("has_enum").toBool()
            ||definition.value("is_derived_bit_field").toBool())return true;
        const auto type=definition.value("data_type");
        if(type.isDouble())return type.toInt(-1)==int(TelemetryDataType::Boolean)
            ||type.toInt(-1)==int(TelemetryDataType::Enum)
            ||type.toInt(-1)==int(TelemetryDataType::BitField);
        const QString name=type.toString().toUpper();
        return name==QStringLiteral("BOOLEAN")||name==QStringLiteral("ENUM")
            ||name==QStringLiteral("BITFIELD")||name==QStringLiteral("BIT_FIELD");
    };
    const auto scalarDefinition=[](const QJsonObject& definition) {
        const auto type=definition.value(QStringLiteral("data_type"));
        if(type.isDouble()) {
            const int value=type.toInt(-1);
            return value>=int(TelemetryDataType::UInt8)&&value<=int(TelemetryDataType::Float64);
        }
        const QString value=type.toString().toUpper();
        return QStringList{QStringLiteral("UINT8"),QStringLiteral("INT8"),QStringLiteral("UINT16"),
            QStringLiteral("INT16"),QStringLiteral("UINT32"),QStringLiteral("INT32"),
            QStringLiteral("UINT64"),QStringLiteral("INT64"),QStringLiteral("FLOAT32"),
            QStringLiteral("FLOAT64")}.contains(value);
    };
    const qint64 windowNs=request.toNs-request.fromNs;
    const bool bucketWindow=windowNs>=30LL*60*1000000000LL;
    const qint64 bucketResolutionNs=windowNs<=2LL*3600*1000000000LL?5000000000LL:60000000000LL;
    QSet<QString> bucketIds;
    QHash<QString,HistoryPlotPanelWindowRequest> bucketPanelSpecs;
    if(bucketWindow&&request.valueMode==QStringLiteral("decoded")
        &&handle->timeBasis==QStringLiteral("receive")) {
        for(const auto& id:ids) {
            const auto definition=queryDefinitions.value(id).toObject();
            if(definition.isEmpty()||stateDefinition(definition)||!scalarDefinition(definition))continue;
            QString signature;bool compatible=true,used=false,planSet=false;
            HistoryPlotPanelWindowRequest plotPlan;
            for(const auto& panel:panels) {
                if(!panel.ids.contains(id))continue;
                const QString mode=panel.valueModes.value(id,request.valueMode);
                if(panel.plotType!=VtmPlot::Type::Time||mode!=QStringLiteral("decoded")
                    ||panel.preserveTransitions||panel.transitionModes.value(id,false)) {
                    compatible=false;break;
                }
                const qint64 from=panel.hasTimeRange?panel.fromNs:request.fromNs;
                const qint64 to=panel.hasTimeRange?panel.toNs:request.toNs;
                const int width=qBound(1,panel.pixelWidth>0?panel.pixelWidth:request.pixelWidth,32768);
                const QString current=QStringList{QString::number(from),QString::number(to),
                    QString::number(width),mode,QString::number(panel.preserveContinuity)}.join(QChar(0x1f));
                if(!used){signature=current;used=true;}else if(signature!=current){compatible=false;break;}
                if(!planSet){plotPlan=panel;plotPlan.fromNs=from;plotPlan.toNs=to;plotPlan.hasTimeRange=true;plotPlan.pixelWidth=width;planSet=true;}
            }
            if(used&&compatible){bucketIds.insert(id);bucketPanelSpecs.insert(id,plotPlan);}
        }
    }
    struct LodPlotPlan {qint64 coarseWidthNs=0,fineWidthNs=0;HistoryPlotPanelWindowRequest panel;};
    QHash<QString,LodPlotPlan> lodPlans;QSet<QString> lodIds;
    for(const auto& id:bucketIds) {
        const auto panel=bucketPanelSpecs.value(id);
        const qint64 span=qMax<qint64>(1,panel.toNs-panel.fromNs);
        const qint64 pixelNs=qMax<qint64>(1,span/qMax(1,panel.pixelWidth));
        qint64 coarse=0,fine=0;
        for(const qint64 width:observationLodWidthsNs) {
            if(width<=pixelNs){fine=coarse;coarse=width;}else break;
        }
        if(coarse<=0)continue;
        LodPlotPlan plan;plan.coarseWidthNs=coarse;plan.fineWidthNs=fine;plan.panel=panel;
        lodPlans.insert(id,plan);lodIds.insert(id);
    }
    struct StatePlotPlan {
        qint64 fromNs=0,toNs=0;
        int pixelWidth=1200;
        StateValueMode valueMode=StateValueMode::Raw;
        bool preserveContinuity=true;
        QVector<QString> panelIds;
    };
    QHash<QString,StatePlotPlan> statePlans;
    QSet<QString> stateIndexIds;
    const auto physicalIntegerStateDefinition=[](const QJsonObject& definition) {
        if(definition.value(QStringLiteral("is_derived")).toBool()
            ||definition.value(QStringLiteral("is_derived_bit_field")).toBool())return false;
        const auto type=definition.value(QStringLiteral("data_type"));
        if(type.isDouble()) {
            const int value=type.toInt(-1);
            return (value>=int(TelemetryDataType::UInt8)&&value<=int(TelemetryDataType::Int64))
                ||value==int(TelemetryDataType::Boolean)||value==int(TelemetryDataType::Enum)
                ||value==int(TelemetryDataType::BitField);
        }
        const QString value=type.toString().toUpper();
        return QStringList{QStringLiteral("UINT8"),QStringLiteral("INT8"),QStringLiteral("UINT16"),
            QStringLiteral("INT16"),QStringLiteral("UINT32"),QStringLiteral("INT32"),
            QStringLiteral("UINT64"),QStringLiteral("INT64"),QStringLiteral("BOOLEAN"),
            QStringLiteral("ENUM"),QStringLiteral("BITFIELD"),QStringLiteral("BIT_FIELD")}.contains(value);
    };
    if(bucketWindow&&handle->timeBasis==QStringLiteral("receive")) {
        for(const auto& id:ids) {
            const auto definition=queryDefinitions.value(id).toObject();
            if(definition.isEmpty()||!stateDefinition(definition)
                ||!physicalIntegerStateDefinition(definition))continue;
            StatePlotPlan plan;QString signature;bool compatible=true,used=false;
            for(const auto& panel:panels) {
                if(!panel.ids.contains(id))continue;
                if(panel.plotType!=VtmPlot::Type::Time&&panel.plotType!=VtmPlot::Type::State) {
                    compatible=false;break;
                }
                if(panel.transitionModes.value(id,false)
                    ||(panel.plotType==VtmPlot::Type::Time&&panel.preserveTransitions)) {compatible=false;break;}
                const qint64 from=panel.hasTimeRange?panel.fromNs:request.fromNs;
                const qint64 to=panel.hasTimeRange?panel.toNs:request.toNs;
                const int width=qBound(1,panel.pixelWidth>0?panel.pixelWidth:request.pixelWidth,32768);
                const QString current=QStringList{QString::number(from),QString::number(to),
                    QString::number(width),QStringLiteral("raw"),QString::number(int(panel.plotType)),
                    QString::number(panel.preserveContinuity)}.join(QChar(0x1f));
                if(!used) {
                    plan.fromNs=from;plan.toNs=to;plan.pixelWidth=width;
                    plan.preserveContinuity=panel.preserveContinuity;signature=current;used=true;
                } else if(signature!=current) {compatible=false;break;}
                plan.panelIds.append(panel.panelId);
            }
            if(used&&compatible) {statePlans.insert(id,plan);stateIndexIds.insert(id);}
        }
    }
    struct ExactSourceRead {QJsonObject source;QStringList ids;};
    QVector<ExactSourceRead> exactSourceReads;
    struct LodPlotCandidate {Observation observation;bool exactObservation=true;};
    struct LodCandidateContext {Variable variable;Domain domain;QJsonObject source;};
    using LodCandidateKey=std::tuple<QString,QString,qint64,qint64>;
    std::map<LodCandidateKey,QVector<LodPlotCandidate>> lodCandidates;
    std::map<LodCandidateKey,LodCandidateContext> lodCandidateContexts;
    QHash<QString,QSet<QString>> lodHandledIdsBySource;
    QHash<QString,QVector<SimplePlot::ContinuityGap>> lodContinuityGapsById;
    const auto sourceIdentity=[](const QJsonObject& source) {
        return source.value("session").toString()+QChar(0x1f)+source.value("record_file").toString();
    };
    const auto lodObservationFileForSource=[&](const QJsonObject& source) {
        const QString session=source.value("session").toString();
        const QString fingerprint=handle->manifest.value("decoder_fingerprint").toString();
        const QString record=source.value("record_file").toString();
        if(!record.isEmpty()) {
            const QString rowFile=rowFileForRecording(record,session,fingerprint);
            if(QFileInfo::exists(rowFile)&&QFileInfo::exists(observationLodSidecarPath(rowFile)))return rowFile;
        }
        const QString manifestFile=source.value("file").toString();
        if(QFileInfo::exists(manifestFile)&&QFileInfo::exists(observationLodSidecarPath(manifestFile)))return manifestFile;
        return QString{};
    };
    const auto addLodCandidate=[&](const QJsonObject& source,Observation&& observation,
                                   const Variable& variable,const Domain& domain,bool exact) {
        const QString session=source.value("session").toString();
        const QString record=source.value("record_file").toString();
        const LodCandidateKey key{session,record,observation.variable,observation.domain};
        if(!lodCandidateContexts.contains(key))lodCandidateContexts.emplace(key,LodCandidateContext{variable,domain,source});
        lodCandidates[key].append({std::move(observation),exact});
    };
    const auto mergeTimeRanges=[](QVector<ObservationTimeRange> ranges) {
        std::sort(ranges.begin(),ranges.end(),[](const auto& a,const auto& b){
            return a.fromNs!=b.fromNs?a.fromNs<b.fromNs:a.toNs<b.toNs;
        });
        QVector<ObservationTimeRange> merged;
        for(const auto& range:ranges) {
            if(range.fromNs>range.toNs)continue;
            if(merged.isEmpty()||range.fromNs>merged.last().toNs+qint64(1))merged.append(range);
            else merged.last().toNs=qMax(merged.last().toNs,range.toNs);
        }
        return merged;
    };
    const auto floorBucketStart=[](qint64 timeNs,qint64 widthNs) {
        qint64 quotient=timeNs/widthNs;
        if(timeNs%widthNs<0)--quotient;
        return quotient*widthNs;
    };
    const auto addExactRead=[&](const QJsonObject& source,const QStringList& requested) {
        const QString key=sourceIdentity(source);QStringList missing;
        for(const auto& id:requested)if(!id.isEmpty())missing.append(id);
        for(auto& entry:exactSourceReads)if(sourceIdentity(entry.source)==key) {
            for(const auto& id:missing)if(!entry.ids.contains(id))entry.ids.append(id);
            return;
        }
        if(!missing.isEmpty())exactSourceReads.append({source,std::move(missing)});
    };
    const auto addNonBucketRead=[&](const QJsonObject& source) {
        QStringList missing;for(const auto& id:ids)if(!bucketIds.contains(id)&&!stateIndexIds.contains(id))missing.append(id);
        addExactRead(source,missing);
    };
    QHash<QString,QStringList> lodGroups;QHash<QString,LodPlotPlan> lodGroupPlans;
    for(const auto& id:lodIds) {
        const auto plan=lodPlans.value(id);
        const QString signature=QStringList{QString::number(plan.panel.fromNs),QString::number(plan.panel.toNs),
            QString::number(plan.panel.pixelWidth),QString::number(plan.coarseWidthNs),QString::number(plan.fineWidthNs),
            QString::number(plan.panel.preserveContinuity)}.join(QChar(0x1f));
        lodGroups[signature].append(id);lodGroupPlans.insert(signature,plan);
    }
    const auto intersects=[](const ObservationTimeRange& left,const ObservationTimeRange& right) {
        return left.fromNs<=right.toNs&&right.fromNs<=left.toNs;
    };
    const auto bucketInsidePixel=[](qint64 bucketStart,qint64 bucketEnd,qint64 fromNs,qint64 toNs,int pixelWidth) {
        const qint64 endExclusive=toNs==std::numeric_limits<qint64>::max()?toNs:toNs+1;
        if(bucketStart<fromNs||bucketEnd>endExclusive||bucketEnd<=bucketStart)return false;
        const qint64 span=qMax<qint64>(1,toNs-fromNs);
        const auto pixelFor=[&](qint64 timeNs) {
            const long double fraction=(static_cast<long double>(timeNs)-fromNs)
                *qMax(1,pixelWidth)/static_cast<long double>(span);
            return qBound<qint64>(qint64(0),qint64(std::floor(fraction)),qint64(qMax(0,pixelWidth-1)));
        };
        return pixelFor(bucketStart)==pixelFor(bucketEnd-1);
    };
    const auto clippedBucketRange=[](qint64 bucketStart,qint64 bucketEnd,qint64 fromNs,qint64 toNs) {
        const qint64 endInclusive=toNs==std::numeric_limits<qint64>::max()?toNs:toNs+1;
        return ObservationTimeRange{qMax(bucketStart,fromNs),qMin(bucketEnd-1,endInclusive-1)};
    };
    const auto appendUnsealedRanges=[&](QVector<ObservationTimeRange>& target,
        const QVector<ObservationTimeRange>& requested,qint64 sealedFrom,qint64 sealedThrough) {
        for(const auto& range:requested) {
            if(sealedThrough<=sealedFrom) {target.append(range);continue;}
            if(range.fromNs<sealedFrom) {
                const qint64 end=qMin(range.toNs,sealedFrom-1);
                if(range.fromNs<=end)target.append({range.fromNs,end});
            }
            if(range.toNs>=sealedThrough) {
                const qint64 begin=qMax(range.fromNs,sealedThrough);
                if(begin<=range.toNs)target.append({begin,range.toNs});
            }
        }
    };
    const auto pixelBoundaryRanges=[&](const LodPlotPlan& plan) {
        QVector<ObservationTimeRange> ranges;
        const qint64 width=plan.coarseWidthNs,from=plan.panel.fromNs,to=plan.panel.toNs;
        const qint64 endExclusive=to==std::numeric_limits<qint64>::max()?to:to+1;
        const auto addBucket=[&](qint64 timeNs) {
            const qint64 start=floorBucketStart(timeNs,width);
            const qint64 end=start>std::numeric_limits<qint64>::max()-width
                ?std::numeric_limits<qint64>::max():start+width;
            const auto clipped=clippedBucketRange(start,end,from,to);
            if(clipped.fromNs<=clipped.toNs)ranges.append(clipped);
        };
        if(floorBucketStart(from,width)!=from)addBucket(from);
        if(endExclusive>from&&floorBucketStart(endExclusive-1,width)+width!=endExclusive)addBucket(endExclusive-1);
        const qint64 span=qMax<qint64>(1,to-from);
        for(int pixel=1;pixel<plan.panel.pixelWidth;++pixel) {
            const qint64 boundary=from+qint64((static_cast<long double>(span)*pixel)/qMax(1,plan.panel.pixelWidth));
            if(boundary>from&&boundary<endExclusive)addBucket(boundary);
        }
        return mergeTimeRanges(std::move(ranges));
    };
    if(bucketWindow&&!lodGroups.isEmpty()) {
        for(const auto& sourceValue:legacySources) {
            const auto source=sourceValue.toObject();addNonBucketRead(source);
            if(source.value("raw_candidate").toBool())continue;
            const QString session=source.value("session").toString();
            const QString record=source.value("record_file").toString();
            const qint64 upper=integer(source,"upper_sequence");
            const QString fingerprint=handle->manifest.value("decoder_fingerprint").toString();
            const QString rowFile=lodObservationFileForSource(source);
            if(rowFile.isEmpty())continue;

            QElapsedTimer lodStoreOpenTimer;lodStoreOpenTimer.start();
            try {
                auto store=openRowSQLite(rowFile,false);
                store->initialize(session,fingerprint,{},{});
                QHash<QString,Variable> variablesById;
                QHash<qint64,Variable> variablesByKey;
                QHash<qint64,Domain> domainsByKey;
                for(const auto& variable:store->variables()) {
                    variablesById.insert(variable.id,variable);variablesByKey.insert(variable.key,variable);
                }
                for(const auto& domain:store->domains())domainsByKey.insert(domain.key,domain);
                if(timings)timings->windowStoreOpenNs+=lodStoreOpenTimer.nsecsElapsed();

                for(auto groupIt=lodGroups.cbegin();groupIt!=lodGroups.cend();++groupIt) {
                    const auto plan=lodGroupPlans.value(groupIt.key());
                    for(const auto& id:groupIt.value()) {
                        if(lodHandledIdsBySource[sourceIdentity(source)].contains(id))continue;
                        const auto variableIt=variablesById.constFind(id);
                        if(variableIt==variablesById.cend())continue;
                        const Variable variable=variableIt.value();
                        QVector<LodGapRange> requestGaps=[&] {
                            QVector<LodGapRange> result;
                            for(const auto& domain:domainsByKey)for(const auto& gap:data->gaps) {
                                if(!gap.recordingSessionId.isEmpty()&&gap.recordingSessionId!=session)continue;
                                if(!gap.source.isEmpty()&&gap.source!=domain.source)continue;
                                if(!gap.channel.isEmpty()&&gap.channel!=domain.channel)continue;
                                if(!gap.clockDomain.isEmpty()&&gap.clockDomain!=domain.clock)continue;
                                LodGapRange requestGap;requestGap.fromNs=gap.fromNs;requestGap.toNs=gap.toNs;
                                requestGap.variableKey=variable.key;requestGap.domainKey=domain.key;
                                requestGap.timeBasis=LodTimeBasis::Receive;result.append(requestGap);
                            }
                            return result;
                        }();
                        const auto mergeStoredGaps=[&](const QVector<LodGapRange>& storedGaps) {
                            for(const auto& gap:storedGaps) {
                                if(gap.variableKey>0&&gap.variableKey!=variable.key)continue;
                                const bool known=std::any_of(requestGaps.cbegin(),requestGaps.cend(),[&](const LodGapRange& prior){
                                    return prior.fromNs==gap.fromNs&&prior.toNs==gap.toNs
                                        &&prior.variableKey==gap.variableKey&&prior.domainKey==gap.domainKey
                                        &&prior.sequence==gap.sequence;
                                });
                                if(!known)requestGaps.append(gap);
                                if(!gap.domainKey)continue;
                                auto& continuity=lodContinuityGapsById[id];
                                const bool continuityKnown=std::any_of(continuity.cbegin(),continuity.cend(),[&](const auto& prior){
                                    return prior.fromNs==gap.fromNs&&prior.toNs==gap.toNs&&prior.domain==gap.domainKey;
                                });
                                if(!continuityKnown)continuity.append({gap.fromNs,gap.toNs,gap.domainKey});
                            }
                        };
                        const auto bucketHasGap=[&](const LodBucket& bucket,const QVector<LodGapRange>& gaps) {
                            for(const auto& gap:gaps) {
                                if(gap.variableKey>0&&gap.variableKey!=bucket.variableKey)continue;
                                if(gap.domainKey&&*gap.domainKey!=bucket.domainKey)continue;
                                if(gap.fromNs<bucket.bucketEndNs&&gap.toNs>bucket.bucketStartNs)return true;
                            }
                            return false;
                        };

                        LodReadRequest coarseRequest;coarseRequest.variableKey=variable.key;
                        coarseRequest.fromNs=plan.panel.fromNs;coarseRequest.toNs=plan.panel.toNs;
                        coarseRequest.upperSequence=upper;coarseRequest.widthNs=plan.coarseWidthNs;
                        coarseRequest.timeBasis=LodTimeBasis::Receive;coarseRequest.gaps=requestGaps;
                        QVector<LodBucket> coarseBuckets;
                        const auto coarseResult=store->visitBuckets(coarseRequest,cancel,[&](const LodBucket& bucket){
                            coarseBuckets.append(bucket);return true;
                        });
                        check(cancel);
                        mergeStoredGaps(coarseResult.storedGaps);
                        if(timings){timings->windowLodReadNs+=coarseResult.elapsedNs;timings->windowLodRows+=coarseResult.bucketRowsRead;}
                        if(!coarseResult.available||!coarseResult.error.isEmpty()
                            ||(coarseResult.baseUpper==0&&upper>0)) {
                            if(timings)++timings->windowLodUnavailableSources;
                            continue;
                        }
                        const qint64 coarseFence=coarseResult.baseUpper;
                        QVector<ObservationTimeRange> refineRanges=pixelBoundaryRanges(plan);
                        appendUnsealedRanges(refineRanges,{{plan.panel.fromNs,plan.panel.toNs}},
                            coarseResult.sealedTimeFromNs,coarseResult.sealedTimeThroughNs);
                        QVector<LodBucket> selectedCoarse;
                        for(const auto& bucket:coarseBuckets) {
                            const auto clipped=clippedBucketRange(bucket.bucketStartNs,bucket.bucketEndNs,
                                plan.panel.fromNs,plan.panel.toNs);
                            const auto domain=domainsByKey.constFind(bucket.domainKey);
                            const bool safe=bucket.engineeringSafe&&!bucket.dirty
                                &&!bucketHasGap(bucket,requestGaps)&&domain!=domainsByKey.cend();
                            const bool pixelSafe=bucketInsidePixel(bucket.bucketStartNs,bucket.bucketEndNs,
                                plan.panel.fromNs,plan.panel.toNs,plan.panel.pixelWidth);
                            const bool alreadyRefined=std::any_of(refineRanges.cbegin(),refineRanges.cend(),
                                [&](const auto& range){return intersects(range,clipped);});
                            if(safe&&pixelSafe&&!alreadyRefined)selectedCoarse.append(bucket);
                            else if(clipped.fromNs<=clipped.toNs)refineRanges.append(clipped);
                        }
                        coarseBuckets.clear();coarseBuckets.squeeze();
                        refineRanges=mergeTimeRanges(std::move(refineRanges));
                        selectedCoarse.erase(std::remove_if(selectedCoarse.begin(),selectedCoarse.end(),[&](const LodBucket& bucket){
                            const auto range=clippedBucketRange(bucket.bucketStartNs,bucket.bucketEndNs,
                                plan.panel.fromNs,plan.panel.toNs);
                            return std::any_of(refineRanges.cbegin(),refineRanges.cend(),
                                [&](const auto& detail){return intersects(range,detail);});
                        }),selectedCoarse.end());

                        QVector<LodBucket> selectedFine;
                        QVector<ObservationTimeRange> detailRanges;
                        qint64 fineFence=coarseFence;
                        if(plan.fineWidthNs<=0)detailRanges=refineRanges;
                        else if(!refineRanges.isEmpty()) {
                            LodReadRequest fineRequest;fineRequest.variableKey=variable.key;
                            fineRequest.fromNs=plan.panel.fromNs;fineRequest.toNs=plan.panel.toNs;
                            fineRequest.upperSequence=coarseFence;fineRequest.widthNs=plan.fineWidthNs;
                            fineRequest.timeBasis=LodTimeBasis::Receive;fineRequest.ranges=refineRanges;
                            fineRequest.gaps=requestGaps;
                            QVector<LodBucket> fineBuckets;
                            const auto fineResult=store->visitBuckets(fineRequest,cancel,[&](const LodBucket& bucket){
                                fineBuckets.append(bucket);return true;
                            });
                            check(cancel);
                            mergeStoredGaps(fineResult.storedGaps);
                            if(timings){timings->windowLodReadNs+=fineResult.elapsedNs;timings->windowLodRows+=fineResult.bucketRowsRead;}
                            if(fineResult.available&&fineResult.error.isEmpty()&&fineResult.baseUpper<=coarseFence) {
                                fineFence=fineResult.baseUpper;
                                QVector<ObservationTimeRange> fineUnsealed;
                                appendUnsealedRanges(fineUnsealed,refineRanges,
                                    fineResult.sealedTimeFromNs,fineResult.sealedTimeThroughNs);
                                detailRanges+=fineUnsealed;
                                for(const auto& bucket:fineBuckets) {
                                    const auto clipped=clippedBucketRange(bucket.bucketStartNs,bucket.bucketEndNs,
                                        plan.panel.fromNs,plan.panel.toNs);
                                    const auto domain=domainsByKey.constFind(bucket.domainKey);
                                    const bool safe=bucket.engineeringSafe&&!bucket.dirty
                                        &&!bucketHasGap(bucket,requestGaps)&&domain!=domainsByKey.cend();
                                    const bool pixelSafe=bucketInsidePixel(bucket.bucketStartNs,bucket.bucketEndNs,
                                        plan.panel.fromNs,plan.panel.toNs,plan.panel.pixelWidth);
                                    const bool unsealed=std::any_of(fineUnsealed.cbegin(),fineUnsealed.cend(),
                                        [&](const auto& range){return intersects(range,clipped);});
                                    if(safe&&pixelSafe&&!unsealed)selectedFine.append(bucket);
                                    else if(clipped.fromNs<=clipped.toNs)detailRanges.append(clipped);
                                }
                                fineBuckets.clear();fineBuckets.squeeze();
                            } else {
                                // A missing/failed fine generation affects only these
                                // refined ranges; complete coarse buckets remain usable.
                                detailRanges+=refineRanges;
                                if(timings)++timings->windowLodUnavailableSources;
                            }
                        }
                        detailRanges=mergeTimeRanges(std::move(detailRanges));
                        selectedFine.erase(std::remove_if(selectedFine.begin(),selectedFine.end(),[&](const LodBucket& bucket){
                            const auto range=clippedBucketRange(bucket.bucketStartNs,bucket.bucketEndNs,
                                plan.panel.fromNs,plan.panel.toNs);
                            return std::any_of(detailRanges.cbegin(),detailRanges.cend(),
                                [&](const auto& detail){return intersects(range,detail);});
                        }),selectedFine.end());

                        QVector<Observation> detailObservations;
                        qint64 summaryRows=0,summaryBuckets=0,detailRows=0,localTailRows=0,tailRows=0;
                        for(qsizetype offset=0;offset<detailRanges.size();offset+=256) {
                            ReadRequest detail;detail.variables={variable.key};detail.fromNs=plan.panel.fromNs;
                            detail.toNs=plan.panel.toNs;detail.upperSequence=fineFence;
                            detail.timeRanges=detailRanges.mid(offset,qMin<qsizetype>(256,detailRanges.size()-offset));
                            store->visit(detail,cancel,[&](const Observation& observation){
                                if(!domainsByKey.contains(observation.domain))HistorySql::fail("LOD局部明细缺少来源字典。");
                                detailObservations.append(observation);++detailRows;return true;
                            });
                            check(cancel);
                        }
                        if(fineFence<coarseFence&&!refineRanges.isEmpty()) {
                            for(qsizetype offset=0;offset<refineRanges.size();offset+=256) {
                                ReadRequest localTail;localTail.variables={variable.key};localTail.fromNs=plan.panel.fromNs;
                                localTail.toNs=plan.panel.toNs;localTail.upperSequence=coarseFence;
                                localTail.lowerSequenceExclusive=fineFence;
                                localTail.timeRanges=refineRanges.mid(offset,qMin<qsizetype>(256,refineRanges.size()-offset));
                                store->visit(localTail,cancel,[&](const Observation& observation){
                                    if(!domainsByKey.contains(observation.domain))HistorySql::fail("LOD局部尾部缺少来源字典。");
                                    detailObservations.append(observation);++localTailRows;return true;
                                });
                                check(cancel);
                            }
                        }
                        if(coarseFence<upper) {
                            ReadRequest tail;tail.variables={variable.key};tail.fromNs=plan.panel.fromNs;
                            tail.toNs=plan.panel.toNs;tail.upperSequence=upper;
                            tail.lowerSequenceExclusive=coarseFence;
                            store->visit(tail,cancel,[&](const Observation& observation){
                                if(!domainsByKey.contains(observation.domain))HistorySql::fail("LOD尾部明细缺少来源字典。");
                                detailObservations.append(observation);++tailRows;return true;
                            });
                            check(cancel);
                        }

                        using PixelKey=std::pair<qint64,int>;
                        struct PixelAggregate {
                            bool active=false;
                            Observation first,minimum,maximum,last;
                            Value minimumValue,maximumValue;
                        };
                        const auto observationLess=[](const Observation& left,const Observation& right) {
                            return std::tie(left.timeNs,left.sequence,left.logical,left.ordinal)
                                <std::tie(right.timeNs,right.sequence,right.logical,right.ordinal);
                        };
                        const qint64 windowSpan=qMax<qint64>(1,plan.panel.toNs-plan.panel.fromNs);
                        const auto pixelForTime=[&](qint64 timeNs) {
                            const long double elapsed=static_cast<long double>(timeNs)-plan.panel.fromNs;
                            const long double fraction=elapsed*qMax(1,plan.panel.pixelWidth)
                                /static_cast<long double>(windowSpan);
                            return int(qBound<qint64>(qint64(0),qint64(std::floor(fraction)),
                                qint64(qMax(0,plan.panel.pixelWidth-1))));
                        };
                        std::set<PixelKey> complexPixels;
                        std::map<PixelKey,PixelAggregate> pixelAggregates;
                        QVector<LodPlotCandidate> complexCandidates;
                        const auto markGapPixels=[&](const LodGapRange& gap) {
                            if(gap.variableKey>0&&gap.variableKey!=variable.key)return;
                            if(!gap.domainKey)return;
                            const qint64 from=qMax(gap.fromNs,plan.panel.fromNs);
                            const qint64 to=qMin(gap.toNs,plan.panel.toNs);
                            if(from>to)return;
                            const int firstPixel=pixelForTime(from),lastPixel=pixelForTime(to);
                            for(int pixel=firstPixel;pixel<=lastPixel;++pixel)
                                complexPixels.insert({*gap.domainKey,pixel});
                        };
                        for(const auto& gap:requestGaps)markGapPixels(gap);
                        for(const auto& observation:detailObservations) {
                            if(!StateTransitionCore::isValidObservationValue(observation,observation.engineering))
                                complexPixels.insert({observation.domain,pixelForTime(observation.timeNs)});
                        }
                        const auto appendExactCandidate=[&](const Observation& observation,bool exact) {
                            const auto domain=domainsByKey.constFind(observation.domain);
                            if(domain==domainsByKey.cend())return;
                            const PixelKey key{observation.domain,pixelForTime(observation.timeNs)};
                            if(complexPixels.contains(key))complexCandidates.append({observation,exact});
                            else {
                                auto& aggregate=pixelAggregates[key];
                                if(!aggregate.active) {
                                    aggregate.active=true;aggregate.first=aggregate.minimum=aggregate.maximum=aggregate.last=observation;
                                    aggregate.minimumValue=aggregate.maximumValue=observation.engineering;
                                } else {
                                    if(observationLess(observation,aggregate.first))aggregate.first=observation;
                                    if(observationLess(aggregate.last,observation))aggregate.last=observation;
                                    const int minOrder=StateTransitionCore::compareValues(observation.engineering,aggregate.minimumValue);
                                    if(minOrder<0||(minOrder==0&&observationLess(observation,aggregate.minimum))) {
                                        aggregate.minimum=observation;aggregate.minimumValue=observation.engineering;
                                    }
                                    const int maxOrder=StateTransitionCore::compareValues(observation.engineering,aggregate.maximumValue);
                                    if(maxOrder>0||(maxOrder==0&&observationLess(observation,aggregate.maximum))) {
                                        aggregate.maximum=observation;aggregate.maximumValue=observation.engineering;
                                    }
                                }
                            }
                        };
                        const auto appendBuckets=[&](const QVector<LodBucket>& buckets) {
                            for(const auto& bucket:buckets) {
                                summaryRows+=bucket.count;++summaryBuckets;
                                const Observation* representatives[]{&bucket.first,&bucket.minEngineering,
                                    &bucket.maxEngineering,&bucket.last};
                                for(int index=0;index<4;++index) {
                                    const auto& observation=*representatives[index];bool duplicate=false;
                                    for(int prior=0;prior<index;++prior) {
                                        const auto& existing=*representatives[prior];
                                        if(observation.sequence==existing.sequence&&observation.logical==existing.logical
                                            &&observation.ordinal==existing.ordinal) {duplicate=true;break;}
                                    }
                                    if(!duplicate)appendExactCandidate(observation,false);
                                }
                            }
                        };
                        appendBuckets(selectedCoarse);appendBuckets(selectedFine);
                        selectedCoarse.clear();selectedCoarse.squeeze();
                        selectedFine.clear();selectedFine.squeeze();
                        for(const auto& observation:detailObservations)appendExactCandidate(observation,false);
                        QVector<LodPlotCandidate> candidates=std::move(complexCandidates);
                        for(const auto& [pixelKey,aggregate]:pixelAggregates) {
                            Q_UNUSED(pixelKey);
                            if(!aggregate.active)continue;
                            const Observation representatives[]{aggregate.first,aggregate.minimum,aggregate.maximum,aggregate.last};
                            for(int index=0;index<4;++index) {
                                const auto& observation=representatives[index];bool duplicate=false;
                                for(int prior=0;prior<index;++prior) {
                                    const auto& existing=representatives[prior];
                                    if(observation.sequence==existing.sequence&&observation.logical==existing.logical
                                        &&observation.ordinal==existing.ordinal) {duplicate=true;break;}
                                }
                                if(!duplicate)candidates.append({observation,false});
                            }
                        }
                        // A pixel winner can originate from either a sealed
                        // representative or the local exact/tail read. Preserve
                        // a real identity if both supplied the same sample.
                        const auto identityLess=[](const Observation& a,const Observation& b) {
                            return std::tie(a.domain,a.sequence,a.logical,a.ordinal) <
                                   std::tie(b.domain,b.sequence,b.logical,b.ordinal);
                        };
                        std::sort(detailObservations.begin(),detailObservations.end(),identityLess);
                        for(auto& candidate:candidates) {
                            const auto domain=domainsByKey.constFind(candidate.observation.domain);
                            const bool exact=std::binary_search(detailObservations.cbegin(),detailObservations.cend(),
                                candidate.observation,identityLess);
                            if(domain!=domainsByKey.cend())
                                addLodCandidate(source,std::move(candidate.observation),variable,domain.value(),exact);
                        }
                        lodHandledIdsBySource[sourceIdentity(source)].insert(id);
                        if(timings) {
                            timings->windowSummaryHits+=summaryBuckets;
                            timings->windowSummaryBlocksRead+=summaryBuckets;
                            timings->windowSummaryMisses+=detailRanges.size();
                            const qint64 exactRows=detailRows+localTailRows+tailRows;
                            qint64 validExactRows=0,invalidExactRows=0;
                            for(const auto& observation:detailObservations) {
                                if(observation.quality==DataQuality::Valid)++validExactRows;
                                else ++invalidExactRows;
                            }
                            timings->windowInputSamples+=summaryRows+exactRows;
                            timings->typedReadRows+=exactRows;
                            timings->validInputSamples+=summaryRows+validExactRows;
                            timings->invalidInputSamples+=invalidExactRows;
                            timings->sourceInputSamples[session]+=summaryRows+exactRows;
                            timings->windowLodFallbackRows+=detailRows;
                            timings->windowLodTailRows+=localTailRows+tailRows;
                            timings->windowBoundarySamples+=detailRows;
                        }
                    }
                }

                if(timings) {
                    const auto readStats=store->observationReadStatistics();
                    timings->windowStoreVisitNs+=readStats.visitWallNs;
                    timings->windowStoreRows+=readStats.rowsVisited;
                    timings->windowSqlDriverResidualNs+=readStats.sqliteDriverResidualNs;
                    timings->windowTypedRowDecodeSampledNs+=readStats.typedRowDecodeEstimatedNs;
                    timings->windowStoreVisitorSampledNs+=readStats.visitorEstimatedNs;
                    timings->windowVisitorTimingSamples+=readStats.timingSamples;
                }
            } catch(const std::exception&) {
                if(cancel.load())check(cancel);
                if(timings)++timings->windowLodUnavailableSources;
            }
        }
    }
    QElapsedTimer bucketReadTimer;if(!bucketIds.isEmpty())bucketReadTimer.start();
    qint64 bucketRowsRead=0;
    if(bucketWindow&&!bucketIds.isEmpty()) {
        struct BucketSource {
            QJsonObject source;
            QStringList ids;
            std::unique_ptr<ObservationStore> store;
            QHash<qint64,Domain> domains;
            QHash<qint64,Variable> variables;
            QHash<QString,qint64> keys;
        };
        // BucketSource owns a unique_ptr<ObservationStore>; keep it in a
        // move-only container instead of Qt's implicitly-shared QVector.
        std::vector<BucketSource> stores;
        for(const auto& value:legacySources) {
            const auto source=value.toObject();
            addNonBucketRead(source);
            const auto& lodHandled=lodHandledIdsBySource[sourceIdentity(source)];
            QStringList legacyBucketIds;
            for(const auto& id:bucketIds)if(!lodHandled.contains(id))legacyBucketIds.append(id);
            if(legacyBucketIds.isEmpty())continue;
            if(source.value("raw_candidate").toBool()) {
                addExactRead(source,legacyBucketIds);continue;
            }
            check(cancel);
            try{
                BucketSource entry;entry.source=source;entry.ids=legacyBucketIds;
                entry.store=open(source.value("file").toString(),false);
                entry.store->initialize(source.value("session").toString(),handle->manifest.value("decoder_fingerprint").toString(),{},{});
                if(!entry.store->hasBuckets()){addExactRead(source,legacyBucketIds);continue;}
                for(const auto& domain:entry.store->domains())entry.domains.insert(domain.key,domain);
                for(const auto& variable:entry.store->variables()) {
                    entry.variables.insert(variable.key,variable);
                    if(legacyBucketIds.contains(variable.id))entry.keys.insert(variable.id,variable.key);
                }
                stores.push_back(std::move(entry));
            }catch(const std::exception&){addExactRead(source,legacyBucketIds);}
        }
            qint64 rowsRead=0,rawSamples=0;
            struct Item{ObservationStore::BucketRow row;Variable variable;Domain domain;QVector<QString> panelIds;QString session,record;};
            QVector<Item> items;
            for(auto& entry:stores){
                const auto& source=entry.source;auto& store=entry.store;
                QVector<qint64> keys;for(auto it=entry.keys.cbegin();it!=entry.keys.cend();++it)keys.append(it.value());
                const QString session=source.value("session").toString(),record=source.value("record_file").toString();
                QSet<QString> sourceBucketRows,partialUpperIds;
                const qint64 upper=integer(source,"upper_sequence");
                const qint64 sourceRows=store->visitBuckets(ReadRequest{keys,request.fromNs,request.toNs,integer(source,"upper_sequence"),false},bucketResolutionNs,cancel,[&](const ObservationStore::BucketRow& row){
                    const auto variableIt=entry.variables.constFind(row.variable);
                    if(variableIt==entry.variables.cend())return true;
                    const auto& variable=*variableIt;
                    // State plots need the real transition sequence, and array or
                    // bit-field values have no scalar summary.
                    if(!entry.ids.contains(variable.id))return true;
                    if(row.firstSequence<=upper&&row.lastSequence>upper) {
                        partialUpperIds.insert(variable.id);return true;
                    }
                    Item item;item.row=row;item.variable=variable;item.domain=entry.domains.value(row.domainKey,Domain{});item.domain.key=row.domainKey;item.session=session;item.record=record;
                    for(int index=0;index<panels.size();++index)if(panels[index].ids.contains(variable.id))item.panelIds.append(panels[index].panelId);
                    if(item.panelIds.isEmpty())return true;
                    metaVars.insert(variable.id,variable);
                    ++rowsRead;++bucketRowsRead;sourceBucketRows.insert(variable.id);
                    items.append(item);
                    return true;});
                if(!sourceRows){
                    items.erase(std::remove_if(items.begin(),items.end(),[&](const Item& item){return sourceIdentity(source)==item.session+QChar(0x1f)+item.record;}),items.end());
                    addExactRead(source,bucketIds.values());continue;
                }
                // Plot input is summarized, but the result metadata keeps counting
                // the underlying observations: the bucket table must not change
                // what the query result reports as its sample count.
                qint64 exactFallbackRows=0;QSet<QString> sourceExactIds;
                for(const auto& id:entry.ids) {
                    const auto variableKey=entry.keys.value(id,-1);
                    if(variableKey<0)continue;
                    if(partialUpperIds.contains(id)||!sourceBucketRows.contains(id)) {
                        const qint64 variableRows=store->count(ReadRequest{{variableKey},request.fromNs,request.toNs,upper,false});
                        if(variableRows>0) {
                            sourceExactIds.insert(id);
                            exactFallbackRows+=variableRows;
                        }
                    }
                }
                const qint64 rawRows=store->count(ReadRequest{keys,request.fromNs,request.toNs,integer(source,"upper_sequence"),false},cancel);
                const qint64 summarizedRows=qMax<qint64>(0,rawRows-exactFallbackRows);
                rawSamples+=summarizedRows;
                if(timings)timings->sourceInputSamples[session]+=summarizedRows;
                for(const auto& id:entry.ids) {
                    if(!entry.keys.contains(id)) {
                        // This source's dictionary proves that the variable is
                        // outside this source's membership, so there is no data to read.
                        continue;
                    }
                    if(partialUpperIds.contains(id)) {
                        items.erase(std::remove_if(items.begin(),items.end(),[&](const Item& item){return item.session==session&&item.record==record&&item.variable.id==id;}),items.end());
                        addExactRead(source,QStringList{id});continue;
                    }
                    if(sourceBucketRows.contains(id)) {
                        continue;
                    }
                    if(sourceExactIds.contains(id))addExactRead(source,QStringList{id});
                }
            }
            if(timings){timings->windowInputSamples+=rawSamples;timings->typedReadRows+=rowsRead;timings->validInputSamples+=rowsRead;}
            // Synthetic bucket points spend their time in value formatting, not in
            // the store, so build the samples on several threads and append the
            // finished vectors here.
            const int workers=qBound(1,qMin(8,QThread::idealThreadCount()),int(items.size()));
            std::vector<QVector<TelemetryPlotSample>> chunks;chunks.resize(size_t(workers));
            std::exception_ptr failure;std::mutex failureMutex;
            if(workers<=1){
                for(const auto& item:items){
                    const struct Extreme{qint64 timeNs;double value;int ordinal;} extremes[2]={{item.row.minTimeNs,item.row.minValue,0},{item.row.maxTimeNs,item.row.maxValue,1}};
                    for(int extremeIndex=0;extremeIndex<2;++extremeIndex){
                        const auto& extreme=extremes[extremeIndex];
                        if(extremeIndex==1&&extreme.timeNs==extremes[0].timeNs)continue;
                        if(extreme.timeNs<request.fromNs||extreme.timeNs>request.toNs)continue;
                        Observation o;o.variable=item.row.variable;o.timeNs=extreme.timeNs;o.receiveNs=extreme.timeNs;o.productionNs=extreme.timeNs;
                        o.sequence=item.row.firstSequence;o.logical=0;o.ordinal=extreme.ordinal;o.domain=item.domain.key;
                        o.quality=item.row.validCount>0?DataQuality::Valid:DataQuality::Invalid;
                        o.raw=Value::real(extreme.value);o.engineering=Value::real(extreme.value);o.applicability=TelemetryApplicability::Applicable;
                        chunks[0].append(makeSample(o,item.variable,item.domain,item.panelIds,item.session,item.record));
                    }
                }
            }else{
                std::atomic<int> next{0};
                std::vector<std::thread> workersList;workersList.reserve(size_t(workers));
                for(int w=0;w<workers;++w)workersList.push_back(std::thread([&,w]{
                    try{
                        for(int index=next++;index<int(items.size());index=next++){
                            const auto& item=items[index];
                            const struct Extreme{qint64 timeNs;double value;int ordinal;} extremes[2]={{item.row.minTimeNs,item.row.minValue,0},{item.row.maxTimeNs,item.row.maxValue,1}};
                            for(int extremeIndex=0;extremeIndex<2;++extremeIndex){
                                const auto& extreme=extremes[extremeIndex];
                                if(extremeIndex==1&&extreme.timeNs==extremes[0].timeNs)continue;
                                if(extreme.timeNs<request.fromNs||extreme.timeNs>request.toNs)continue;
                                Observation o;o.variable=item.row.variable;o.timeNs=extreme.timeNs;o.receiveNs=extreme.timeNs;o.productionNs=extreme.timeNs;
                                o.sequence=item.row.firstSequence;o.logical=0;o.ordinal=extreme.ordinal;o.domain=item.domain.key;
                                o.quality=item.row.validCount>0?DataQuality::Valid:DataQuality::Invalid;
                                o.raw=Value::real(extreme.value);o.engineering=Value::real(extreme.value);o.applicability=TelemetryApplicability::Applicable;
                                chunks[size_t(w)].append(makeSample(o,item.variable,item.domain,item.panelIds,item.session,item.record));
                            }
                        }
                    }catch(...){std::lock_guard<std::mutex> guard(failureMutex);failure=std::current_exception();}
                }));
                for(auto& worker:workersList)worker.join();
            }
            if(failure)std::rethrow_exception(failure);
            for(auto& chunk:chunks)for(auto& sample:chunk){
                sample.bucketProjection=true;
                const auto variable=metaVars.value(sample.telemetryId);
                TelemetryPlotSeriesSpec meta;meta.telemetryId=sample.telemetryId;meta.label=variable.name;meta.unit=variable.unit;meta.state=variable.state;
                data->metadata.insert(sample.telemetryId,meta);
                data->samples[sample.telemetryId].append(std::move(sample));
            }
    }
    if(!statePlans.isEmpty()) {
        struct StateIndexProjection {
            StateEventKey key;
            Value value,activityMinimum,activityMaximum;
            bool hasValue=false,breakBefore=false,stateEvent=false,dense=false;
            quint64 transitionCount=0;
            qint64 activityFromNs=0,activityToNs=0;
        };
        for(const auto& value:legacySources) {
            check(cancel);const auto source=value.toObject();
            const QString session=source.value(QStringLiteral("session")).toString();
            const QString record=source.value(QStringLiteral("record_file")).toString();
            QSet<QString> routedIds;
            const auto fallbackSource=[&](const QString& id) {
                if(routedIds.contains(id))return;
                routedIds.insert(id);
                addExactRead(source,{id});
                if(timings)++timings->stateIndexFallbackGroups;
            };
            if(source.value(QStringLiteral("raw_candidate")).toBool()
                ) {
                for(const auto& id:stateIndexIds)fallbackSource(id);
                continue;
            }
            try {
                const QString stateLodFile=lodObservationFileForSource(source);
                auto store=open(stateLodFile.isEmpty()?source.value(QStringLiteral("file")).toString():stateLodFile,false);
                store->initialize(session,handle->manifest.value(QStringLiteral("decoder_fingerprint")).toString(),{},{});
                std::unique_ptr<ObservationLodReader> stateLodReader;
                if(!stateLodFile.isEmpty())stateLodReader=std::make_unique<ObservationLodReader>(
                    stateLodFile,session,handle->manifest.value(QStringLiteral("decoder_fingerprint")).toString());
                QHash<qint64,Domain> domains;
                for(const auto& domain:store->domains())domains.insert(domain.key,domain);
                for(const auto& id:stateIndexIds) {
                    check(cancel);const auto plan=statePlans.value(id);
                    const auto variable=store->variable(id);
                    if(!variable){routedIds.insert(id);continue;}
                    const qint64 upper=integer(source,"upper_sequence");
                    qint64 stateFence=upper;bool useLodStateIndex=false;
                    if(stateLodReader&&stateLodReader->stateIndexAvailable()) {
                        const qint64 covered=stateLodReader->stateIndexUpperSequence(variable->key,plan.valueMode);
                        if(covered>0){stateFence=qMin(upper,covered);useLodStateIndex=true;}
                    }
                    if(useLodStateIndex) {
                        const Variable& stateVariable=variable.value();
                        qint64 observationCount=0,countElapsedNs=0;
                        QElapsedTimer countTimer;
                        countTimer.start();
                        const auto stateCountPlan=stateLodReader->stateObservationCount(
                            {stateVariable.key,plan.fromNs,plan.toNs,upper});
                        if(!stateCountPlan.available) {
                            fallbackSource(id);
                            continue;
                        }
                        const qint64 stateCountFence=stateCountPlan.summaryUpperSequence;
                        if(timings) {
                            observationCount=stateCountPlan.summaryCount;
                            timings->stateCountSummaryParts+=stateCountPlan.rowsRead;
                            timings->stateCountEdgeWindows+=stateCountPlan.exactTimeRanges.size();
                            timings->stateCountTailSequences+=upper-stateCountFence;
                            countElapsedNs=countTimer.nsecsElapsed();
                        }
                        StateIndexReadRequest stateRequest;
                        stateRequest.variableKey=stateVariable.key;stateRequest.fromNs=plan.fromNs;stateRequest.toNs=plan.toNs;
                        stateRequest.sequenceFrom=1;stateRequest.upperSequence=stateFence;stateRequest.recordFile=record;
                        stateRequest.timeBasis=QStringLiteral("receive");stateRequest.valueMode=plan.valueMode;
                        stateRequest.purpose=StateIndexPurpose::Search;stateRequest.direction=PageDirection::Forward;
                        stateRequest.pageSize=4096;stateRequest.pixelWidth=plan.pixelWidth;
                        QVector<StateTransitionEvent> stateEvents;
                        QVector<StateIndexGapBoundary> stateGaps;
                        StateIndexReadStats stateStats;bool stateComplete=true,hasMore=false;int statePages=0;
                        do {
                            check(cancel);const auto read=stateLodReader->readStateIndex(stateRequest,cancel);
                            if(read.availability==StateIndexAvailability::Cancelled)throw std::runtime_error("CANCELLED");
                            if(read.availability!=StateIndexAvailability::Complete||read.coveredUpperSequence<stateFence) {stateComplete=false;break;}
                            stateStats.eventBlocksRead+=read.stats.eventBlocksRead;stateStats.eventsRead+=read.stats.eventsRead;
                            stateStats.sqlReadNs+=read.stats.sqlReadNs;stateStats.readerElapsedNs+=read.stats.readerElapsedNs;
                            stateStats.eventDirectorySqlNs+=read.stats.eventDirectorySqlNs;
                            stateStats.eventPayloadSqlNs+=read.stats.eventPayloadSqlNs;
                            stateStats.validationSqlNs+=read.stats.validationSqlNs;stateStats.coverageSqlNs+=read.stats.coverageSqlNs;
                            stateStats.domainHydrationSqlNs+=read.stats.domainHydrationSqlNs;
                            stateStats.snapshotSqlNs+=read.stats.snapshotSqlNs;
                            for(const auto& event:read.events)stateEvents.append(event);
                            for(const auto& gap:read.gapBoundaries)if(!stateGaps.contains(gap))stateGaps.append(gap);
                            hasMore=read.hasMore;
                            if(hasMore) {
                                if(read.events.isEmpty()||++statePages>100000) {stateComplete=false;break;}
                                stateRequest.cursor=read.events.last().key;
                            }
                        } while(hasMore);
                        if(!stateComplete) {fallbackSource(id);continue;}

                        QVector<Observation> exactStateRows;
                        qint64 stateTailRows=0,stateTailReadNs=0;
                        const qint64 stateTailFence=qMin(stateFence,stateCountFence);
                        if(stateTailFence<upper) {
                            if(!store->supportsSequenceRead()) {fallbackSource(id);continue;}
                            QElapsedTimer tailTimer;tailTimer.start();
                            ObservationSequenceCursor initial;initial.sequence=stateTailFence;
                            initial.logical=std::numeric_limits<int>::max();initial.variable=std::numeric_limits<qint64>::max();
                            initial.ordinal=std::numeric_limits<int>::max();initial.valid=true;
                            std::optional<ObservationSequenceCursor> after=initial;
                            bool advanced=true;
                            while(advanced) {
                                check(cancel);
                                const auto batch=store->readSequenceBatch(upper,after,4096,{stateVariable.key},false);
                                exactStateRows+=batch.rows;stateTailRows+=batch.rows.size();
                                if(batch.exhausted)break;
                                if(batch.rows.isEmpty()||!batch.last.valid){advanced=false;break;}
                                after=batch.last;
                            }
                            stateTailReadNs=tailTimer.nsecsElapsed();
                            if(!advanced) {fallbackSource(id);continue;}
                        }

                        QVector<ObservationTimeRange> pixelRanges;
                        const qint64 span=qMax<qint64>(1,plan.toNs-plan.fromNs);
                        for(int pixel=0;pixel<qMax(1,plan.pixelWidth);++pixel) {
                            const qint64 left=plan.fromNs+qint64(std::ceil(static_cast<long double>(span)*pixel/qMax(1,plan.pixelWidth)));
                            const qint64 rightExclusive=pixel+1>=qMax(1,plan.pixelWidth)
                                ?(plan.toNs==std::numeric_limits<qint64>::max()?plan.toNs:plan.toNs+1)
                                :plan.fromNs+qint64(std::ceil(static_cast<long double>(span)*(pixel+1)/qMax(1,plan.pixelWidth)));
                            const qint64 right=rightExclusive>plan.fromNs?rightExclusive-1:plan.fromNs;
                            if(left<=right)pixelRanges.append({left,qMin(right,plan.toNs)});
                        }
                        using StateObservationKey=std::tuple<qint64,int,int>;
                        struct StateObservationCandidate {Observation observation;bool exact=false;};
                        std::map<qint64,std::map<StateObservationKey,StateObservationCandidate>> stateRowsByDomain;
                        std::map<qint64,std::set<StateObservationKey>> stateEventIdentities;
                        const auto addStateObservation=[&](const Observation& observation,bool exact) {
                            auto& bucket=stateRowsByDomain[observation.domain];
                            const StateObservationKey key{observation.sequence,observation.logical,observation.ordinal};
                            const auto found=bucket.find(key);
                            if(found==bucket.end()||(!found->second.exact&&exact))bucket[key]={observation,exact};
                        };
                        for(const auto& event:stateEvents) {
                            if(event.hasPreviousKey)stateEventIdentities[event.previousKey.domainKey].insert(
                                {event.previousKey.sequence,event.previousKey.logical,event.previousKey.ordinal});
                            stateEventIdentities[event.key.domainKey].insert(
                                {event.key.sequence,event.key.logical,event.key.ordinal});
                        }
                        for(const auto& observation:exactStateRows) {
                            if(timings && observation.sequence>stateCountFence &&
                               observation.timeNs>=plan.fromNs && observation.timeNs<=plan.toNs) ++observationCount;
                            addStateObservation(observation,true);
                        }
                        bool endpointsAvailable=true;
                        for(const auto& domain:domains) {
                            ReadRequest endpointRequest;endpointRequest.variables={stateVariable.key};
                            endpointRequest.fromNs=plan.fromNs;endpointRequest.toNs=plan.toNs;
                            endpointRequest.upperSequence=upper;endpointRequest.domains={domain.key};
                            const bool read=store->visitRangeEndpoints(endpointRequest,pixelRanges,cancel,[&](const Observation& observation){
                                addStateObservation(observation,true);return true;
                            });
                            if(!read){endpointsAvailable=false;break;}
                        }
                        check(cancel);
                        if(!endpointsAvailable){fallbackSource(id);continue;}
                        auto stateExactRanges=stateCountPlan.exactTimeRanges;
                        for(const auto& unsafe:stateCountPlan.unsafeTimeRanges)stateExactRanges.append(unsafe);
                        stateExactRanges=mergeTimeRanges(std::move(stateExactRanges));
                        for(qsizetype offset=0;offset<stateExactRanges.size();offset+=256) {
                            ReadRequest exactRange;exactRange.variables={stateVariable.key};
                            exactRange.fromNs=plan.fromNs;exactRange.toNs=plan.toNs;
                            exactRange.upperSequence=stateCountFence;
                            exactRange.timeRanges=stateExactRanges.mid(offset,
                                qMin<qsizetype>(256,stateExactRanges.size()-offset));
                            store->visit(exactRange,cancel,[&](const Observation& observation){
                                if(timings) ++observationCount;
                                addStateObservation(observation,true);return true;
                            });
                            check(cancel);
                        }
                        QVector<StateEventKey> stateKeysToHydrate;
                        for(const auto& event:stateEvents) {
                            const auto needsObservation=[&](const StateEventKey& key) {
                                const auto domainRows=stateRowsByDomain.find(key.domainKey);
                                if(domainRows==stateRowsByDomain.end())return true;
                                const auto found=domainRows->second.find({key.sequence,key.logical,key.ordinal});
                                return found==domainRows->second.end()||!found->second.exact;
                            };
                            if(event.hasPreviousKey&&needsObservation(event.previousKey))
                                stateKeysToHydrate.append(event.previousKey);
                            if(needsObservation(event.key))stateKeysToHydrate.append(event.key);
                        }
                        if(!stateKeysToHydrate.isEmpty()) {
                            std::sort(stateKeysToHydrate.begin(),stateKeysToHydrate.end(),[](const auto& left,const auto& right){
                                return std::tie(left.sequence,left.logical,left.domainKey,left.ordinal)
                                    <std::tie(right.sequence,right.logical,right.domainKey,right.ordinal);
                            });
                            stateKeysToHydrate.erase(std::unique(stateKeysToHydrate.begin(),stateKeysToHydrate.end()),
                                stateKeysToHydrate.end());
                            const bool hydrated=store->visitStateObservations(variable->key,stateKeysToHydrate,upper,cancel,
                                [&](const Observation& observation){addStateObservation(observation,true);return true;});
                            check(cancel);
                            if(!hydrated){fallbackSource(id);continue;}
                        }

                        for(const auto& gap:stateGaps) {
                            const auto domain=domains.constFind(gap.domainKey);if(domain==domains.cend())continue;
                            VtmPlot::TimeGap plotGap;plotGap.fromNs=gap.fromNs;plotGap.toNs=gap.toNs;
                            plotGap.recordingSessionId=session;plotGap.source=domain->source;
                            plotGap.channel=domain->channel;plotGap.clockDomain=domain->clock;
                            plotGap.timeSegment=session+QLatin1Char(':')+QString::number(domain->segment);
                            const bool exists=std::any_of(data->gaps.cbegin(),data->gaps.cend(),[&](const auto& prior){
                                return prior.fromNs==plotGap.fromNs&&prior.toNs==plotGap.toNs
                                    &&prior.recordingSessionId==plotGap.recordingSessionId
                                    &&prior.source==plotGap.source&&prior.channel==plotGap.channel;
                            });
                            if(!exists){HistoryPlotMemory::accountGap(*data,plotGap);data->gaps.append(plotGap);}
                        }

                        qint64 plannedStateEvents=0,plannedStateActivity=0;
                        qint64 exactStateInputRows=0,exactStateValidRows=0,exactStateInvalidRows=0;
                        for(auto domainRows=stateRowsByDomain.begin();domainRows!=stateRowsByDomain.end();++domainRows) {
                            const auto domain=domains.constFind(domainRows->first);
                            if(domain==domains.cend()) {stateComplete=false;break;}
                            QVector<Observation> ordered;ordered.reserve(int(domainRows->second.size()));
                            for(const auto& candidate:domainRows->second) {
                                ordered.append(candidate.second.observation);
                                if(candidate.second.exact) {
                                    ++exactStateInputRows;
                                    if(candidate.second.observation.quality==DataQuality::Valid)++exactStateValidRows;
                                    else ++exactStateInvalidRows;
                                }
                            }
                            std::stable_sort(ordered.begin(),ordered.end(),[](const auto& left,const auto& right){
                                return std::tie(left.timeNs,left.sequence,left.logical,left.ordinal)
                                    <std::tie(right.timeNs,right.sequence,right.logical,right.ordinal);
                            });
                            SimplePlot::Window plotWindow;plotWindow.recordingSessionId=session;
                            plotWindow.fromNs=plan.fromNs;plotWindow.toNs=plan.toNs;plotWindow.pixelWidth=plan.pixelWidth;
                            plotWindow.state=true;plotWindow.preserveContinuity=plan.preserveContinuity;
                            plotWindow.valueMode=plan.valueMode==StateValueMode::Raw
                                ?SimplePlot::ValueMode::Raw:SimplePlot::ValueMode::Engineering;
                            plotWindow.gaps=continuityGapsFor(session,QVector<Domain>{domain.value()});
                            for(const auto& gap:stateGaps)if(gap.domainKey==domainRows->first)
                                plotWindow.gaps.append({gap.fromNs,gap.toNs,domainRows->first});
                            SimplePlot::ObservationReducer reducer(stateVariable.key,plotWindow);
                            for(const auto& observation:ordered) {
                                const auto appendStatus=reducer.append(observation);
                                if(appendStatus==SimplePlot::AppendResult::OutOfOrder) {stateComplete=false;break;}
                            }
                            if(!stateComplete)break;
                            const auto reduced=reducer.finish();
                            qint64 denseTransitions=0;
                            for (const auto& point : reduced) {
                                if (point.denseStateActivity) denseTransitions+=point.transitionCount;
                            }
                            // The event counter describes individually plotted transitions.
                            // Dense transitions are already represented by their activity band.
                            plannedStateEvents+=reducer.stats().stateTransitions-denseTransitions;
                            plannedStateActivity+=reducer.stats().denseStateBuckets;
                            for(const auto& point:reduced)for(const auto& panelId:plan.panelIds) {
                                emitSample(point.observation,stateVariable,domain.value(),source,&point,panelId,session,record);
                                const auto eventDomain=stateEventIdentities.find(domainRows->first);
                                const StateObservationKey eventKey{point.observation.sequence,
                                    point.observation.logical,point.observation.ordinal};
                                const bool isSparseEvent=eventDomain!=stateEventIdentities.end()
                                    &&eventDomain->second.contains(eventKey)&&!point.denseStateActivity;
                                const QString sampleIdentity=session+QChar(0x1f)+record+QChar(0x1f)+stateVariable.id+QChar(0x1f)
                                    +QString::number(point.observation.domain)+QLatin1Char(':')
                                    +QString::number(point.observation.sequence)+QLatin1Char(':')
                                    +QString::number(point.observation.logical)+QLatin1Char(':')
                                    +QString::number(point.observation.ordinal);
                                const auto sampleIndex=emitted.constFind(sampleIdentity);
                                if(sampleIndex!=emitted.cend()) {
                                    auto& sample=data->samples[stateVariable.id][sampleIndex.value()];
                                    sample.stateIndexEvent=isSparseEvent;
                                    sample.stateIndexActivity=point.denseStateActivity;
                                }
                            }
                        }
                        if(!stateComplete){fallbackSource(id);continue;}
                        routedIds.insert(id);
                        if(timings) {
                            timings->stateEventBlocksRead+=stateStats.eventBlocksRead;
                            timings->stateEventsRead+=stateStats.eventsRead;
                            timings->stateIndexSqlReadNs+=stateStats.sqlReadNs;
                            timings->stateIndexReaderElapsedNs+=stateStats.readerElapsedNs;
                            timings->stateTailRowsRead+=stateTailRows;timings->stateTailReadNs+=stateTailReadNs;
                            timings->typedReadRows+=exactStateInputRows;
                            timings->validInputSamples+=exactStateValidRows;
                            timings->invalidInputSamples+=exactStateInvalidRows;
                            timings->windowInputSamples+=observationCount;
                            timings->sourceInputSamples[session]+=observationCount;
                            timings->stateIndexSqlReadNs+=countElapsedNs;
                            ++timings->stateIndexCompleteGroups;timings->plottedStateEvents+=plannedStateEvents;
                            timings->plottedStateActivitySamples+=plannedStateActivity;
                        }
                        continue;
                    }
                    StateIndexReadRequest indexRequest;
                    indexRequest.variableKey=variable->key;indexRequest.fromNs=plan.fromNs;indexRequest.toNs=plan.toNs;
                    indexRequest.sequenceFrom=1;indexRequest.upperSequence=stateFence;indexRequest.recordFile=record;
                    indexRequest.timeBasis=QStringLiteral("receive");
                    indexRequest.valueMode=plan.valueMode;indexRequest.purpose=StateIndexPurpose::PlotLOD;
                    indexRequest.direction=PageDirection::Forward;indexRequest.pageSize=qBound(256,plan.pixelWidth*8,65536);
                    indexRequest.pixelWidth=plan.pixelWidth;
                    QVector<StateTransitionEvent> events;QVector<StateActivityRollup> rollups;
                    QVector<StateIndexBucketKey> boundaryBuckets;
                    QVector<StateIndexGapBoundary> stateGapBoundaries;
                    StateIndexFrontier stateFrontier;
                    QSet<QString> rollupIdentities;StateIndexReadStats indexStats;
                    bool complete=true,hasMore=false;int pageCount=0;
                    do {
                        check(cancel);const auto readResult=useLodStateIndex
                            ?stateLodReader->readStateIndex(indexRequest,cancel)
                            :store->readStateIndex(indexRequest,cancel);
                        if(readResult.availability==StateIndexAvailability::Cancelled)throw std::runtime_error("CANCELLED");
                        if(readResult.availability!=StateIndexAvailability::Complete) {complete=false;break;}
                        if(useLodStateIndex&&readResult.coveredUpperSequence<stateFence) {complete=false;break;}
                        if(useLodStateIndex)stateFrontier=readResult.frontier;
                        indexStats.eventBlocksRead+=readResult.stats.eventBlocksRead;
                        indexStats.eventsRead+=readResult.stats.eventsRead;
                        indexStats.fineRollupsRead+=readResult.stats.fineRollupsRead;
                        indexStats.coarseRollupsRead+=readResult.stats.coarseRollupsRead;
                        indexStats.exactObservationBlocksRead+=readResult.stats.exactObservationBlocksRead;
                        indexStats.exactObservationBytesRead+=readResult.stats.exactObservationBytesRead;
                        indexStats.sqlReadNs+=readResult.stats.sqlReadNs;
                        indexStats.readerElapsedNs+=readResult.stats.readerElapsedNs;
                        indexStats.fineRollupMetadataRowsRead+=readResult.stats.fineRollupMetadataRowsRead;
                        indexStats.coarseRollupSqlNs+=readResult.stats.coarseRollupSqlNs;
                        indexStats.fineRollupSqlNs+=readResult.stats.fineRollupSqlNs;
                        indexStats.fineRollupMetadataSqlNs+=readResult.stats.fineRollupMetadataSqlNs;
                        indexStats.fineRollupPayloadSqlNs+=readResult.stats.fineRollupPayloadSqlNs;
                        indexStats.boundaryScanSqlNs+=readResult.stats.boundaryScanSqlNs;
                        indexStats.eventDirectorySqlNs+=readResult.stats.eventDirectorySqlNs;
                        indexStats.eventPayloadSqlNs+=readResult.stats.eventPayloadSqlNs;
                        indexStats.validationSqlNs+=readResult.stats.validationSqlNs;
                        indexStats.coverageSqlNs+=readResult.stats.coverageSqlNs;
                        indexStats.domainHydrationSqlNs+=readResult.stats.domainHydrationSqlNs;
                        indexStats.snapshotSqlNs+=readResult.stats.snapshotSqlNs;
                        for(const auto& event:readResult.events)events.append(event);
                        for(const auto& gap:readResult.gapBoundaries)
                            if(!stateGapBoundaries.contains(gap))stateGapBoundaries.append(gap);
                        for(const auto& bucket:readResult.boundaryBuckets)
                            if(!boundaryBuckets.contains(bucket))boundaryBuckets.append(bucket);
                        for(const auto& rollup:readResult.rollups) {
                            const QString identity=QString::number(rollup.domainKey)+QLatin1Char(':')
                                +QString::number(rollup.widthNs)+QLatin1Char(':')+QString::number(rollup.bucketNs);
                            if(!rollupIdentities.contains(identity)){rollupIdentities.insert(identity);rollups.append(rollup);}
                        }
                        hasMore=readResult.hasMore;
                        if(hasMore) {
                            if(readResult.events.isEmpty()||++pageCount>100000) {complete=false;break;}
                            indexRequest.cursor=readResult.events.last().key;
                        }
                    } while(hasMore);
                    qint64 stateTailRows=0,stateTailReadNs=0,stateTailValidRows=0,stateTailInvalidRows=0;
                    if(complete&&useLodStateIndex&&stateFence<upper) {
                        QElapsedTimer tailTimer;tailTimer.start();
                        const qsizetype indexedEventCount=events.size();
                        if(!store->supportsSequenceRead())complete=false;
                        if(complete) {
                            ObservationSequenceCursor cursor;
                            cursor.sequence=stateFence;
                            cursor.logical=std::numeric_limits<int>::max();
                            cursor.variable=std::numeric_limits<qint64>::max();
                            cursor.ordinal=std::numeric_limits<int>::max();cursor.valid=true;
                            std::optional<ObservationSequenceCursor> after=cursor;
                            while(true) {
                                check(cancel);
                                const auto batch=store->readSequenceBatch(upper,after,4096,{variable->key},false);
                                for(const auto& observation:batch.rows) {
                                    ++stateTailRows;
                                    const Value& value=plan.valueMode==StateValueMode::Raw?observation.raw:observation.engineering;
                                    const bool valid=StateTransitionCore::isValidObservationValue(observation,value);
                                    if(observation.quality==DataQuality::Valid)++stateTailValidRows;else ++stateTailInvalidRows;
                                    StateTransitionEvent event;event.key={observation.timeNs,observation.sequence,
                                        observation.logical,observation.ordinal,observation.domain};
                                    event.valueMode=plan.valueMode;event.recordFile=record;event.session=session;
                                    event.domain=domains.value(observation.domain);
                                    if(stateFrontier.present) {
                                        if(std::tie(event.key.timeNs,event.key.sequence,event.key.logical,event.key.ordinal,event.key.domainKey)
                                            <std::tie(stateFrontier.key.timeNs,stateFrontier.key.sequence,stateFrontier.key.logical,
                                                stateFrontier.key.ordinal,stateFrontier.key.domainKey)) {
                                            complete=false;break;
                                        }
                                        event.previousKey=stateFrontier.key;event.hasPreviousKey=true;
                                        event.previousValue=stateFrontier.value;event.hasPreviousValue=stateFrontier.valid;
                                    }
                                    event.hasCurrentValue=valid;if(valid)event.currentValue=value;
                                    bool writeEvent=false;
                                    if(!stateFrontier.present) {event.kind=valid?StateEventKind::Baseline:StateEventKind::Break;writeEvent=true;}
                                    else if(stateFrontier.key.domainKey!=event.key.domainKey) {event.kind=StateEventKind::Break;writeEvent=true;}
                                    else if(!valid) {if(stateFrontier.valid){event.kind=StateEventKind::Break;writeEvent=true;}}
                                    else if(!stateFrontier.valid) {event.kind=StateEventKind::Recovery;writeEvent=true;}
                                    else if(!StateTransitionCore::sameValue(stateFrontier.value,value)) {event.kind=StateEventKind::Change;writeEvent=true;}
                                    if(writeEvent)events.append(std::move(event));
                                    stateFrontier.present=true;stateFrontier.key={observation.timeNs,observation.sequence,
                                        observation.logical,observation.ordinal,observation.domain};
                                    stateFrontier.valid=valid;stateFrontier.value=valid?value:Value{};
                                }
                                if(!complete)break;
                                if(batch.exhausted)break;
                                if(batch.rows.isEmpty()||!batch.last.valid){complete=false;break;}
                                after=batch.last;
                            }
                        }
                        if(!complete)events.resize(indexedEventCount);
                        if(complete&&stateLodReader) {
                            LodReadRequest gapRequest;gapRequest.variableKey=variable->key;
                            gapRequest.fromNs=plan.fromNs;gapRequest.toNs=plan.toNs;
                            gapRequest.upperSequence=upper;gapRequest.widthNs=observationLodWidthsNs.front();
                            gapRequest.timeBasis=LodTimeBasis::Receive;
                            const auto gapResult=stateLodReader->visitBuckets(gapRequest,cancel,
                                [](const LodBucket&){return true;});
                            check(cancel);
                            if(timings){timings->windowLodReadNs+=gapResult.elapsedNs;timings->windowLodRows+=gapResult.bucketRowsRead;}
                            for(const auto& gap:gapResult.storedGaps) {
                                StateIndexGapBoundary boundary{gap.fromNs,gap.toNs,gap.domainKey.value_or(0),gap.sequence};
                                if(!stateGapBoundaries.contains(boundary))stateGapBoundaries.append(boundary);
                            }
                        }
                        stateTailReadNs=tailTimer.nsecsElapsed();
                    }
                    if(!complete) {fallbackSource(id);continue;}
                    if(timings) {
                        timings->stateTailRowsRead+=stateTailRows;
                        timings->stateTailReadNs+=stateTailReadNs;
                        timings->stateEventBlocksRead+=indexStats.eventBlocksRead;
                        timings->stateEventsRead+=indexStats.eventsRead;
                        timings->stateFineRollupsRead+=indexStats.fineRollupsRead;
                        timings->stateCoarseRollupsRead+=indexStats.coarseRollupsRead;
                        timings->stateExactObservationBlocksRead+=indexStats.exactObservationBlocksRead;
                        timings->stateExactObservationBytesRead+=indexStats.exactObservationBytesRead;
                        timings->stateIndexSqlReadNs+=indexStats.sqlReadNs;
                        timings->stateIndexReaderElapsedNs+=indexStats.readerElapsedNs;
                        timings->stateFineRollupMetadataRowsRead+=indexStats.fineRollupMetadataRowsRead;
                        timings->stateCoarseRollupSqlNs+=indexStats.coarseRollupSqlNs;
                        timings->stateFineRollupSqlNs+=indexStats.fineRollupSqlNs;
                        timings->stateFineRollupMetadataSqlNs+=indexStats.fineRollupMetadataSqlNs;
                        timings->stateFineRollupPayloadSqlNs+=indexStats.fineRollupPayloadSqlNs;
                        timings->stateBoundaryScanSqlNs+=indexStats.boundaryScanSqlNs;
                        timings->stateEventDirectorySqlNs+=indexStats.eventDirectorySqlNs;
                        timings->stateEventPayloadSqlNs+=indexStats.eventPayloadSqlNs;
                        timings->stateValidationSqlNs+=indexStats.validationSqlNs;
                        timings->stateCoverageSqlNs+=indexStats.coverageSqlNs;
                        timings->stateDomainHydrationSqlNs+=indexStats.domainHydrationSqlNs;
                        timings->stateSnapshotSqlNs+=indexStats.snapshotSqlNs;
                    }
                    const auto observationStatsBefore=store->observationReadStatistics();
                    QVector<StateIndexProjection> projections;QHash<QString,int> projectionPositions;
                    qint64 plannedStateEvents=0,plannedStateActivity=0;
                    const auto appendProjection=[&](const StateEventKey& key,const Value& value,bool hasValue,
                        bool breakBefore,bool stateEvent,const StateActivityRollup* activity) -> bool {
                        if(key.timeNs<plan.fromNs||key.timeNs>plan.toNs)return true;
                        if(!domains.contains(key.domainKey))return false;
                        if(hasValue&&!VtmHistory::StateTransitionCore::isComparableValue(value))return false;
                        const QString identity=session+QChar(0x1f)+record+QChar(0x1f)+id+QChar(0x1f)
                            +QString::number(key.timeNs)+QChar(':')+QString::number(key.sequence)
                            +QChar(':')+QString::number(key.logical)+QChar(':')+QString::number(key.ordinal)
                            +QChar(':')+QString::number(key.domainKey);
                        auto found=projectionPositions.constFind(identity);
                        int pointIndex=-1;
                        if(found==projectionPositions.cend()) {
                            StateIndexProjection point;point.key=key;point.value=value;point.hasValue=hasValue;
                            point.breakBefore=breakBefore;point.stateEvent=stateEvent;
                            pointIndex=projections.size();projectionPositions.insert(identity,pointIndex);
                            projections.append(std::move(point));
                        } else {
                            pointIndex=found.value();auto& point=projections[pointIndex];
                            point.breakBefore|=breakBefore;point.stateEvent|=stateEvent;
                        }
                        if(activity) {
                            auto& point=projections[pointIndex];point.dense=true;point.stateEvent=false;
                            point.transitionCount=quint64(qMax<qint64>(0,activity->changeCount));
                            point.activityMinimum=activity->minimumValue;point.activityMaximum=activity->maximumValue;
                            point.activityFromNs=activity->firstChange.timeNs;point.activityToNs=activity->lastChange.timeNs;
                        }
                        return true;
                    };
                    const auto crossesStateGap=[&](qint64 domain,qint64 fromNs,qint64 toNs) {
                        return std::any_of(stateGapBoundaries.cbegin(),stateGapBoundaries.cend(),
                            [&](const StateIndexGapBoundary& gap){return gap.domainKey==domain
                                &&gap.fromNs<toNs&&gap.toNs>fromNs;});
                    };
                    bool hydrateComplete=true;
                    for(const auto& event:events) {
                        check(cancel);
                        if(event.valueMode!=plan.valueMode) {hydrateComplete=false;break;}
                        if(event.kind==StateEventKind::Change
                            &&(!event.hasPreviousValue||!event.hasCurrentValue)) {hydrateComplete=false;break;}
                        if((event.kind==StateEventKind::Baseline||event.kind==StateEventKind::Recovery)
                            &&!event.hasCurrentValue) {hydrateComplete=false;break;}
                        if(event.hasPreviousValue&&event.previousKey.timeNs>=plan.fromNs
                            &&event.previousKey.timeNs<=plan.toNs) {
                            if(!appendProjection(event.previousKey,event.previousValue,true,false,true,nullptr)) {
                                hydrateComplete=false;break;
                            }
                        }
                        if(event.key.timeNs<plan.fromNs||event.key.timeNs>plan.toNs)continue;
                        const bool breakBefore=event.kind==StateEventKind::Break
                            ||(event.hasPreviousKey&&crossesStateGap(event.key.domainKey,
                                event.previousKey.timeNs,event.key.timeNs));
                        if(!appendProjection(event.key,event.currentValue,event.hasCurrentValue,
                                breakBefore,true,nullptr)) {hydrateComplete=false;break;}
                        if(event.kind==StateEventKind::Change)++plannedStateEvents;
                    }
                    if(hydrateComplete)for(const auto& activity:rollups) {
                        check(cancel);
                        if(!activity.hasChange||!activity.hasValidRange||activity.valueMode!=plan.valueMode
                            ||activity.lastChange.timeNs<plan.fromNs||activity.lastChange.timeNs>plan.toNs)continue;
                        const qint64 bucketEnd=activity.bucketNs+activity.widthNs;
                        const bool boundaryInBucket=activity.recoveryCount>0
                            ||boundaryBuckets.contains(StateIndexBucketKey{activity.domainKey,activity.widthNs,activity.bucketNs})
                            ||std::any_of(events.cbegin(),events.cend(),[&](const StateTransitionEvent& event){
                            return event.key.domainKey==activity.domainKey
                                &&(event.kind==StateEventKind::Break||event.kind==StateEventKind::Recovery)
                                &&event.key.timeNs>=activity.bucketNs&&event.key.timeNs<bucketEnd;
                        });
                        // A boundary bucket stays on its exact event list while
                        // neighboring buckets keep their LOD summaries.
                        if(boundaryInBucket)continue;
                        if(activity.lastChange.domainKey!=activity.domainKey
                            ||!appendProjection(activity.lastChange,activity.lastValue,true,false,false,&activity)) {
                            hydrateComplete=false;break;
                        }
                        ++plannedStateActivity;
                    }
                    const ReadRequest endpointRead{{variable->key},plan.fromNs,plan.toNs,upper,false};
                    QVector<Observation> endpointObservations;
                    if(hydrateComplete) {
                        const auto first=store->readDirectedPage(endpointRead,{},1,PageDirection::Forward,PageBoundary::Exclusive);
                        const auto last=store->readDirectedPage(endpointRead,{},1,PageDirection::Reverse,PageBoundary::Exclusive);
                        for(const auto& observation:first) {
                            if(!domains.contains(observation.domain)){hydrateComplete=false;break;}
                            endpointObservations.append(observation);
                        }
                        if(hydrateComplete)for(const auto& observation:last) {
                            if(!domains.contains(observation.domain)){hydrateComplete=false;break;}
                            endpointObservations.append(observation);
                        }
                    }
                    if(hydrateComplete)for(const auto& observation:endpointObservations) {
                        const Value& value=plan.valueMode==StateValueMode::Raw?observation.raw:observation.engineering;
                        const bool valid=StateTransitionCore::isValidObservationValue(observation,value);
                        if(!appendProjection({observation.timeNs,observation.sequence,observation.logical,
                            observation.ordinal,observation.domain},value,valid,false,false,nullptr)) {
                            hydrateComplete=false;break;
                        }
                    }
                    const auto observationStatsAfter=store->observationReadStatistics();
                    if(timings) {
                        timings->stateExactObservationBlocksRead+=qMax<qint64>(0,observationStatsAfter.blocksRead-observationStatsBefore.blocksRead);
                        timings->stateExactObservationBytesRead+=qMax<qint64>(0,observationStatsAfter.payloadBytesRead-observationStatsBefore.payloadBytesRead);
                        timings->typedReadRows+=endpointObservations.size()+stateTailRows;
                        timings->validInputSamples+=stateTailValidRows;
                        timings->invalidInputSamples+=stateTailInvalidRows;
                        for(const auto& observation:endpointObservations)if(observation.quality==DataQuality::Valid)++timings->validInputSamples;
                            else ++timings->invalidInputSamples;
                    }
                    if(!hydrateComplete) {fallbackSource(id);continue;}
                    QElapsedTimer stateCountTimer;stateCountTimer.start();
                    qint64 sourceObservationCount=0;
                    try {
                        sourceObservationCount=store->count(ReadRequest{{variable->key},plan.fromNs,plan.toNs,upper,false});
                    } catch(const std::exception&) {
                        fallbackSource(id);continue;
                    }
                    if(timings) {
                        timings->windowInputSamples+=sourceObservationCount;
                        timings->sourceInputSamples[session]+=sourceObservationCount;
                        timings->stateIndexSqlReadNs+=stateCountTimer.nsecsElapsed();
                    }
                    routedIds.insert(id);
                    if(timings) {
                        ++timings->stateIndexCompleteGroups;
                        timings->plottedStateEvents+=plannedStateEvents;
                        timings->plottedStateActivitySamples+=plannedStateActivity;
                    }
                    std::stable_sort(projections.begin(),projections.end(),[](const StateIndexProjection& left,const StateIndexProjection& right){
                        return std::tie(left.key.timeNs,left.key.sequence,left.key.logical,left.key.ordinal)
                            <std::tie(right.key.timeNs,right.key.sequence,right.key.logical,right.key.ordinal);
                    });
                    for(const auto& gap:stateGapBoundaries) {
                        StateIndexProjection* next=nullptr;
                        for(auto& point:projections)if(point.key.domainKey==gap.domainKey&&point.key.timeNs>=gap.toNs
                            &&(!next||point.key.timeNs<next->key.timeNs))next=&point;
                        if(next)next->breakBefore=true;
                    }
                    for(const auto& point:projections) {
                        const auto domain=domains.value(point.key.domainKey);
                        emitStateIndexSample(point.key,point.value,point.hasValue,domain,*variable,
                            plan.panelIds,point.breakBefore,point.stateEvent,point.dense,point.transitionCount,
                            point.activityMinimum,point.activityMaximum,point.activityFromNs,point.activityToNs,
                            session,record);
                    }
                }
            } catch(const std::exception& exception) {
                if(QString::fromUtf8(exception.what())==QStringLiteral("CANCELLED"))throw;
                for(const auto& id:stateIndexIds)if(!routedIds.contains(id))fallbackSource(id);
            }
        }
    }
    if(bucketIds.isEmpty())
        for(const auto& value:legacySources)
            addNonBucketRead(value.toObject());
    if(timings&&bucketRowsRead>0) {
        timings->windowSummaryReadMs+=bucketReadTimer.elapsed();
        timings->windowSummaryBlocksRead+=bucketRowsRead;
        timings->windowSummaryHits+=bucketRowsRead;
    }
    QJsonValue activeSessionValue;QString activeSession,activeRecord;qint64 activeVariable=-1,activeDomain=-1;
    QVector<std::pair<int,SimplePlot::ObservationReducer*>> activeReducers;
    // Stored observations are independent per variable, so the read+reduce work
    // parallelizes across variables. Emission stays on this thread because the
    // plot set, its sample identity table, and memory accounting are not shared.
    // ponytail: a worker pays ~0.3 s for its own SQLite attach and dictionary
    // load, so short windows lose; gate on the window length until the manifest
    // carries a cheap row estimate, then replace this heuristic with that.
    QStringList exactIds;
    for(const auto& read:exactSourceReads)for(const auto& id:read.ids)if(!exactIds.contains(id))exactIds.append(id);
    const bool longWindow=request.toNs-request.fromNs>=12LL*3600*1000000000LL;
    const bool sameVariables=exactIds.size()==ids.size() &&
        std::all_of(ids.cbegin(),ids.cend(),[&](const QString& id){return exactIds.contains(id);});
    bool parallelEligible=ids.size()>1&&exactSourceReads.size()==1&&sameVariables&&longWindow&&QThread::idealThreadCount()>1
        &&!exactSourceReads.first().source.value("raw_candidate").toBool()
        &&lodCandidates.empty()
        ;
    for(const auto& p:panels)if(p.plotType==VtmPlot::Type::XY||p.plotType==VtmPlot::Type::XYZ){parallelEligible=false;break;}
    if(!exactSourceReads.isEmpty()&&parallelEligible){
        struct Task{QJsonObject source;QString session,record,file;qint64 key=0,upper=0;QVector<int> panels;QVector<Domain> domains;qint64 samples=0;};
        QVector<Task> tasks;
        {
            const auto source=exactSourceReads.first().source;
            auto store=open(source.value("file").toString(),false);
            store->initialize(source.value("session").toString(),handle->manifest.value("decoder_fingerprint").toString(),{},{});
            const auto sourceDomains=store->domains();
            for(const auto& variable:store->variables()){
                if(!exactSourceReads.first().ids.contains(variable.id))continue;
                QVector<int> taskPanels;for(int index=0;index<panels.size();++index)if(panels[index].ids.contains(variable.id))taskPanels.append(index);
                if(taskPanels.isEmpty())continue;
                Task task;task.source=source;task.session=source.value("session").toString();task.record=source.value("record_file").toString();task.file=source.value("file").toString();task.key=variable.key;task.upper=integer(source,"upper_sequence");task.panels=taskPanels;task.domains=sourceDomains;tasks.append(task);
            }
        }
        std::mutex bulkMutex;QHash<QString,QVector<TelemetryPlotSample>> bulk;QHash<QString,TelemetryPlotSeriesSpec> metas;
        std::exception_ptr failure;std::mutex failureMutex;std::atomic_bool failed{false};
        std::atomic<int> nextTask{0};
        std::atomic<qint64> inputSamples{0},validSamples{0},invalidSamples{0},typedSamples{0};
        if(!tasks.isEmpty()){
            const auto reservation=HistoryPlotMemory::attach(*data);
            const int workerCount=qBound(1,qMin(8,QThread::idealThreadCount()),int(tasks.size()));
            std::vector<std::thread> workers;workers.reserve(workerCount);
            for(int worker=0;worker<workerCount;++worker)workers.push_back(std::thread([&]{
                for(;;){
                    const int taskIndex=nextTask.fetch_add(1);if(failed.load()||taskIndex>=tasks.size())return;
                    auto& task=tasks[taskIndex];
                    try{
                        // One read-only connection and one dictionary load per
                        // (worker, file): opening a store per variable repeats
                        // the 5690-row dictionary read 30 times and costs more
                        // than the parallel decode saves.
                        struct CachedStore{std::unique_ptr<ObservationStore> store;QHash<qint64,Domain> domains;QHash<qint64,Variable> variables;};
                        static thread_local std::map<QString,CachedStore> caches;
                        auto cached=caches.find(task.file);
                        if(cached==caches.end()){
                            // Opening the same SQLite WAL file from every worker
                            // at once intermittently trips SQLITE_PROTOCOL in the
                            // driver's first prepare. Serialize the attach probe
                            // and retry a transient locking-protocol failure.
                            std::unique_ptr<ObservationStore> opened;
                            for(int attempt=0;!opened;++attempt){
                                try{
                                    static std::mutex attachMutex;
                                    std::lock_guard<std::mutex> lock(attachMutex);
                                    auto candidate=open(task.file,false);
                                    candidate->initialize(task.session,handle->manifest.value("decoder_fingerprint").toString(),{},{});
                                    opened=std::move(candidate);
                                } catch(const std::exception&){
                                    if(attempt>=3)throw;
                                    std::this_thread::sleep_for(std::chrono::milliseconds(50));
                                }
                            }
                            CachedStore entry;entry.store=std::move(opened);
                            for(const auto& domain:entry.store->domains())entry.domains.insert(domain.key,domain);
                            for(const auto& item:entry.store->variables())entry.variables.insert(item.key,item);
                            cached=caches.emplace(task.file,std::move(entry)).first;
                        }
                        ObservationStore* store=cached->second.store.get();
                        const auto variableIt=cached->second.variables.constFind(task.key);
                        if(variableIt==cached->second.variables.cend())continue;
                        const Variable& variable=*variableIt;
                        struct Local {
                            std::map<qint64,std::unique_ptr<SimplePlot::ObservationReducer>> streams;
                            int panelIndex=0;
                            SimplePlot::Window window;
                        };
                        std::vector<Local> locals;
                        for(const int panelIndex:task.panels){
                            const auto& p=panels[panelIndex];SimplePlot::Window w;
                            w.recordingSessionId=task.session;w.fromNs=p.hasTimeRange?p.fromNs:request.fromNs;w.toNs=p.hasTimeRange?p.toNs:request.toNs;w.pixelWidth=qMax(1,p.pixelWidth);w.state=variable.state||p.plotType==VtmPlot::Type::State;w.preserveContinuity=p.preserveContinuity;w.preserveTransitions=p.transitionModes.isEmpty()?p.preserveTransitions:p.transitionModes.value(variable.id,false);w.valueMode=p.valueModes.value(variable.id,request.valueMode)=="raw"?SimplePlot::ValueMode::Raw:SimplePlot::ValueMode::Engineering;w.gaps=continuityGapsFor(task.session,task.domains);
                            Local local;local.panelIndex=panelIndex;local.window=std::move(w);locals.push_back(std::move(local));
                        }
                        qint64 in=0,valid=0,invalid=0;
                        QVector<TelemetryPlotSample> samples;QHash<QString,int> localIndex;TelemetryPlotSeriesSpec meta;
                        const auto emitPoint=[&](const Observation& o,const SimplePlot::ReducedPoint* point,const QString& panelId,const Domain& d){
                            const QString identity=task.session+QChar(0x1f)+task.record+QChar(0x1f)+variable.id+QChar(0x1f)
                                +QString::number(o.domain)+':'+QString::number(o.sequence)+':'+QString::number(o.logical)+':'+QString::number(o.ordinal);
                            TelemetryPlotReductionMark mark;
                            if(point){mark.breakBefore=point->breakBefore;mark.denseStateActivity=point->denseStateActivity;mark.stateTransitionCount=point->transitionCount;mark.stateActivityMinimum=point->activityMinimumCode.number();mark.stateActivityMaximum=point->activityMaximumCode.number();mark.stateActivityFromNs=point->activityFromNs;mark.stateActivityToNs=point->activityToNs;}
                            const auto found=localIndex.constFind(identity);
                            if(found!=localIndex.cend()){auto& existing=samples[found.value()];if(!existing.panelMarks.contains(panelId))reservation->add(sizeof(mark)+sizeof(QString)+96);existing.panelMarks.insert(panelId,mark);return;}
                            localIndex.insert(identity,samples.size());TelemetryPlotSample s;s.telemetryId=variable.id;s.receiveTimestampNs=o.timeNs;s.originalReceiveTimestampNs=o.receiveNs;s.productionTimestampNs=o.productionNs;s.panelMarks.insert(panelId,mark);
                            s.physicalSequence=o.sequence;s.logicalFrame=o.logical;s.observationOrdinal=o.ordinal;s.batchKey=o.sequence;s.engineeringValue=plotEngineeringValue(o,variable);
                            s.valid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;s.rawNumericValue=o.raw.kind==ValueKind::Null||o.raw.kind==ValueKind::Array?std::optional<double>{}:o.raw.number();
                            s.stateNumericValue=computedStateNumericValue(o,variable);
                            s.rawExactText=o.raw.exactText();s.logicalRaw=s.rawExactText;s.exactEngineeringText=o.engineering.exactText();s.stateText=variableStateText(o,variable);s.qualityCode=int(o.quality);s.quality=QString::number(int(o.quality));s.bitWidth=variable.bitWidth;
                            s.recordingSessionId=task.session;s.recordFile=task.record;s.source=d.source;s.channel=d.channel;s.clockDomain=d.clock;s.timeSegment=s.recordingSessionId+':'+QString::number(d.segment);s.frameKey=s.recordingSessionId+':'+QString::number(o.sequence)+':'+QString::number(o.logical);
                            s.runtimeApplicability=int(o.applicability);s.runtimeRawBitWidth=o.raw.kind==ValueKind::Null?0:variable.bitWidth;s.runtimeRawSigned=o.raw.kind==ValueKind::Signed;
                            if(point){s.breakBefore=point->breakBefore;s.denseStateActivity=point->denseStateActivity;s.stateTransitionCount=point->transitionCount;s.stateActivityMinimum=point->activityMinimumCode.number();s.stateActivityMaximum=point->activityMaximumCode.number();s.stateActivityFromNs=point->activityFromNs;s.stateActivityToNs=point->activityToNs;}
                            reservation->sample(s);reservation->add(sizeof(mark)+sizeof(QString)+96);samples.append(std::move(s));
                            if(meta.telemetryId.isEmpty()){meta.telemetryId=variable.id;meta.label=variable.name;meta.unit=variable.unit;meta.state=variable.state;}
                        };
                        store->visit(ReadRequest{{task.key},request.fromNs,request.toNs,task.upper,false},cancel,
                            [&](const Observation& row) {
                                ++in;
                                if(row.quality==DataQuality::Valid) ++valid; else ++invalid;
                                for(auto& local:locals) {
                                    auto& reducer=local.streams[row.domain];
                                    if(!reducer) reducer=std::make_unique<SimplePlot::ObservationReducer>(variable.key,local.window);
                                    if(reducer->append(row)==SimplePlot::AppendResult::OutOfOrder)
                                        HistorySql::fail(QStringLiteral("历史观测读取顺序违反时间/序号契约。"));
                                }
                                return true;
                            });
                        typedSamples+=in;
                        for(auto& local:locals) {
                            for (auto& [domain,reducer]:local.streams) {
                                for(auto& point:reducer->finish()) {
                                    emitPoint(point.observation,&point,panels[local.panelIndex].panelId,
                                              cached->second.domains.value(domain));
                                }
                            }
                        }
                        task.samples=in;inputSamples+=in;validSamples+=valid;invalidSamples+=invalid;
                        std::lock_guard<std::mutex> lock(bulkMutex);
                        auto& target=bulk[variable.id];target.reserve(target.size()+samples.size());for(auto& sample:samples)target.append(std::move(sample));
                        if(!meta.telemetryId.isEmpty())metas.insert(variable.id,meta);
                    }catch(...){std::lock_guard<std::mutex> lock(failureMutex);if(!failure)failure=std::current_exception();failed.store(true);return;}
                }
            }));
            for(auto& worker:workers)worker.join();
            if(failure)std::rethrow_exception(failure);
            qint64 total=0;for(auto i=bulk.begin();i!=bulk.end();++i){total+=i.value().size();data->samples.insert(i.key(),std::move(i.value()));}
            for(auto i=metas.cbegin();i!=metas.cend();++i)data->metadata.insert(i.key(),i.value());
            if(timings){timings->windowInputSamples+=inputSamples;timings->typedReadRows+=typedSamples;timings->validInputSamples+=validSamples;timings->invalidInputSamples+=invalidSamples;for(const auto& task:tasks)timings->sourceInputSamples[task.session]+=task.samples;}
        }
    } else if(!exactSourceReads.isEmpty()||!lodCandidates.empty()) {
    const auto consumeExactObservation=[&](const auto& o,const auto& variable,const auto& domain,const auto& source,bool countAsObservation){
        check(cancel);current->ensureCurrent(generation);if(timings&&countAsObservation){++timings->windowInputSamples;++timings->typedReadRows;}
        const auto sessionValue=source.value(QStringLiteral("session"));
        const QString record=source.value(QStringLiteral("record_file")).toString();
        if(sessionValue!=activeSessionValue||record!=activeRecord||o.variable!=activeVariable||o.domain!=activeDomain){
            if(sessionValue!=activeSessionValue||record!=activeRecord){activeSessionValue=sessionValue;activeSession=sessionValue.toString();activeRecord=record;}
            activeVariable=o.variable;activeDomain=o.domain;activeReducers.clear();
        for(int index=0;index<panels.size();++index){const auto& p=panels[index];if(!p.ids.contains(variable.id))continue;
            if(p.plotType==VtmPlot::Type::XY||p.plotType==VtmPlot::Type::XYZ){activeReducers.append({index,nullptr});continue;}
            const Key key{activeSession,activeRecord,o.variable,o.domain,index};auto found=reducers.find(key);
            if(found==reducers.end()){SimplePlot::Window w;w.recordingSessionId=activeSession;w.fromNs=p.hasTimeRange?p.fromNs:request.fromNs;w.toNs=p.hasTimeRange?p.toNs:request.toNs;w.pixelWidth=qMax(1,p.pixelWidth);w.state=variable.state||p.plotType==VtmPlot::Type::State;w.preserveContinuity=p.preserveContinuity;w.preserveTransitions=p.transitionModes.isEmpty()?p.preserveTransitions:p.transitionModes.value(variable.id,false);w.valueMode=p.valueModes.value(variable.id,request.valueMode)=="raw"?SimplePlot::ValueMode::Raw:SimplePlot::ValueMode::Engineering;w.gaps=continuityGapsFor(activeSession,QVector<Domain>{domain});for(const auto& gap:lodContinuityGapsById.value(variable.id))if(!gap.domain||*gap.domain==domain.key)w.gaps.append(gap);
                Reduction reduction;reduction.reducer=std::make_unique<SimplePlot::ObservationReducer>(o.variable,w);reduction.variable=variable;reduction.domain=domain;reduction.source=source;reduction.session=activeSession;reduction.record=activeRecord;found=reducers.emplace(key,std::move(reduction)).first;}
            activeReducers.append({index,found->second.reducer.get()});
        }}
        if(timings&&countAsObservation){++timings->sourceInputSamples[activeSession];
            if(o.quality==DataQuality::Valid)++timings->validInputSamples;else ++timings->invalidInputSamples;}
        for(const auto& [index,reducer]:activeReducers){if(!reducer){emitSample(o,variable,domain,source,nullptr,panels[index].panelId,activeSession,activeRecord);continue;}
            const auto status=reducer->append(o);if(status==SimplePlot::AppendResult::OutOfOrder)HistorySql::fail("历史数值读取顺序违反时间/序号契约。");}
        return true;
    };
    for(const auto& exactRead:exactSourceReads) {
        check(cancel);
        QJsonObject sourceOnly=handle->manifest;
        sourceOnly.insert(QStringLiteral("sources"),QJsonArray{exactRead.source});
        visit(sourceOnly,exactRead.ids,cancel,
            [&](const auto& o,const auto& variable,const auto& domain,const auto& source){
                return consumeExactObservation(o,variable,domain,source,true);
            },request.fromNs,request.toNs,progress,&rawStats,timings);
    }
    QElapsedTimer lodCandidateTimer;lodCandidateTimer.start();
    for(auto& [key,candidates]:lodCandidates) {
        check(cancel);
        const auto contextIt=lodCandidateContexts.find(key);
        if(contextIt==lodCandidateContexts.end())continue;
        const auto& context=contextIt->second;
        std::sort(candidates.begin(),candidates.end(),[](const auto& a,const auto& b){
            return std::tie(a.observation.timeNs,a.observation.sequence,a.observation.logical,a.observation.ordinal)
                <std::tie(b.observation.timeNs,b.observation.sequence,b.observation.logical,b.observation.ordinal);
        });
        for(const auto& candidate:candidates) {
            const auto identity=pointIdentity(candidate.observation,context.variable.id,std::get<0>(key),std::get<1>(key));
            auto exact=lodPointIsExact.find(identity);
            if(exact==lodPointIsExact.end()) lodPointIsExact.insert(identity,candidate.exactObservation);
            else if(candidate.exactObservation) exact.value()=true;
            // Summary and detail input counts were already recorded when the
            // source was read. Provenance above controls picking, not counting.
            consumeExactObservation(candidate.observation,context.variable,context.domain,
                context.source,false);
        }
    }
    if(timings)timings->windowLodCandidateConsumeNs+=lodCandidateTimer.nsecsElapsed();
    QElapsedTimer reducerFinishTimer;reducerFinishTimer.start();
    for(auto& [key,r]:reducers){check(cancel);for(const auto& point:r.reducer->finish())emitSample(point.observation,r.variable,r.domain,r.source,&point,panels[std::get<4>(key)].panelId,r.session,r.record);}
    if(timings)timings->windowReducerFinishNs+=reducerFinishTimer.nsecsElapsed();
    }
    // Membership comes from the complete query manifest, not observations that
    // happened to land in this window. A valid zero-sample variable remains an
    // editable plot identity with no fabricated data points.
    const auto plotDefinitions=[&] {
        auto value=handle->manifest.value(QStringLiteral("definitions")).toObject();
        if(value.isEmpty())value=handle->manifest.value(QStringLiteral("column_definitions")).toObject();
        return value;
    }();
    for(const auto& id:ids) {
        if(data->metadata.contains(id))continue;
        const auto definition=plotDefinitions.value(id).toObject();
        if(definition.isEmpty())continue;
        TelemetryPlotSeriesSpec metadata;metadata.telemetryId=id;
        metadata.label=definition.value(QStringLiteral("name")).toString(id);
        metadata.unit=definition.value(QStringLiteral("unit")).toString();
        metadata.group=definition.value(QStringLiteral("group")).toString();
        metadata.state=definition.value(QStringLiteral("has_enum")).toBool();
        if(!metadata.state)metadata.state=stateDefinition(definition);
        data->metadata.insert(id,metadata);
    }
    QElapsedTimer outputOrderTimer;outputOrderTimer.start();
    qint64 count=0;for(auto i=data->samples.begin();i!=data->samples.end();++i){std::stable_sort(i->begin(),i->end(),[](const auto& a,const auto& b){return std::tie(a.receiveTimestampNs,a.recordingSessionId,a.physicalSequence,a.logicalFrame,a.observationOrdinal)<std::tie(b.receiveTimestampNs,b.recordingSessionId,b.physicalSequence,b.logicalFrame,b.observationOrdinal);});count+=i->size();}
    if(timings)timings->windowOutputOrderNs+=outputOrderTimer.nsecsElapsed();
    current->ensureCurrent(generation);if(timings){timings->windowOutputSamples=count;timings->windowAggregateMs=timer.elapsed();timings->typedSampleReadAndConversionMs=qint64((timings->windowStoreOpenNs+timings->windowStoreVisitNs+timings->windowLodReadNs)/1000000);timings->gapEvidenceComplete=true;
        timings->rawPacketsRead=rawStats.packets;timings->rawLogicalFrames=rawStats.logicalFrames;timings->rawFailedFrames=rawStats.failedFrames;timings->rawWarmupPackets=rawStats.warmupPackets;timings->rawFieldExtractions=rawStats.fieldExtractions;timings->rawReadNs=rawStats.readNs;timings->rawDecodeNs=rawStats.decodeNs;timings->rawConfigurationNs=rawStats.configurationNs;}return data;
}
std::shared_ptr<const VtmPlot::PlotDataSet> nearest(const std::shared_ptr<const HistoryQueryDataHandle>& handle,const QStringList& ids,
    qint64 target,quint64 generation,const std::atomic_bool& cancel,HistoryPlotReadTimings* timings,bool includeReferenceNeighbors){
    check(cancel);const auto current=protocolFor(handle->manifest);const auto protocolGeneration=integer(handle->manifest,"protocol_generation");
    auto out=std::make_shared<VtmPlot::PlotDataSet>();out->owner=std::const_pointer_cast<HistoryQueryDataHandle>(handle);out->timeBasis=handle->timeBasis;out->windowGeneration=generation;QElapsedTimer timer;timer.start();
    if(target<handle->fromNs||target>handle->toNs)return out;
    for(const auto& sourceValue:handle->manifest.value("sources").toArray()){
        check(cancel);const auto source=sourceValue.toObject();
        if(source.value("raw_candidate").toBool()){
            if (includeReferenceNeighbors)
                HistorySql::fail(QStringLiteral("辅助线精确读数需要已保存的历史观测。"));
            struct CandidateObservation {Observation observation;Variable variable;Domain domain;};
            QHash<QString,QVector<CandidateObservation>> groups;qint64 radius=1000000000LL;
            const auto protocol=protocolFor(handle->manifest);
            while(true){groups.clear();const auto lower=qMax(handle->fromNs,target-radius),upper=qMin(handle->toNs,target+radius);
                decodeRaw(source.value("record_file").toString(),source.value("session").toString(),protocol,integer(handle->manifest,"protocol_generation"),ids,lower,upper,integer(source,"upper_sequence"),cancel,
                    [&](const auto& observation,const auto& variable,const auto& domain){auto& rows=groups[variable.id];qint64 previous=std::numeric_limits<qint64>::min(),next=std::numeric_limits<qint64>::max();
                        for(const auto& row:rows){if(row.observation.timeNs<=target)previous=qMax(previous,row.observation.timeNs);if(row.observation.timeNs>=target)next=qMin(next,row.observation.timeNs);}
                        if(observation.timeNs==target){if(previous!=target||next!=target)rows.clear();rows.append({observation,variable,domain});}
                        else if(previous!=target&&next!=target){if(observation.timeNs<target&&observation.timeNs>=previous){if(observation.timeNs>previous)rows.erase(std::remove_if(rows.begin(),rows.end(),[&](const auto& row){return row.observation.timeNs<target;}),rows.end());rows.append({observation,variable,domain});}
                            else if(observation.timeNs>target&&observation.timeNs<=next){if(observation.timeNs<next)rows.erase(std::remove_if(rows.begin(),rows.end(),[&](const auto& row){return row.observation.timeNs>target;}),rows.end());rows.append({observation,variable,domain});}}
                        return true;});
                bool complete=true;for(const auto& id:ids){bool before=lower==handle->fromNs,after=upper==handle->toNs;for(const auto& row:groups.value(id)){before|=row.observation.timeNs<=target;after|=row.observation.timeNs>=target;}complete&=before&&after;}
                if(complete||(lower==handle->fromNs&&upper==handle->toNs))break;const qint64 span=qMax<qint64>(1,handle->toNs-handle->fromNs);radius=qMin(span,radius>span/2?span:radius*2);
            }
            for(const auto& rows:groups)for(const auto& row:rows){const auto& o=row.observation;const auto& v=row.variable;const auto& d=row.domain;const auto value=typedSample(o,v,d,source);TelemetryPlotSample s;s.telemetryId=v.id;s.receiveTimestampNs=o.timeNs;s.originalReceiveTimestampNs=o.receiveNs;s.physicalSequence=o.sequence;s.logicalFrame=o.logical;s.observationOrdinal=o.ordinal;s.recordingSessionId=source.value("session").toString();s.recordFile=source.value("record_file").toString();s.clockDomain=d.clock;s.source=d.source;s.channel=d.channel;s.timeSegment=s.recordingSessionId+':'+QString::number(d.segment);s.engineeringValue=plotEngineeringValue(o,v);s.rawNumericValue=o.raw.kind==ValueKind::Null||o.raw.kind==ValueKind::Array?std::optional<double>{}:o.raw.number();s.stateNumericValue=computedStateNumericValue(o,v);s.rawExactText=value.rawValue;s.logicalRaw=value.rawValue;s.logicalRawHex=value.rawHex;s.exactEngineeringText=value.engineeringText;s.stateText=value.enumText;s.valid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;s.qualityCode=int(o.quality);HistoryPlotMemory::account(*out,s);out->samples[v.id].append(s);if(timings)++timings->hoverExactRows;}
            continue;
        }
        auto store=open(source.value("file").toString(),false);store->initialize(source.value("session").toString(),handle->manifest.value("decoder_fingerprint").toString(),{},{});QHash<qint64,Domain> domains;for(const auto& d:store->domains())domains.insert(d.key,d);
        for(const auto& variable:store->variables())if(ids.contains(variable.id)){
            check(cancel);
            const ReadRequest window{{variable.key},handle->fromNs,handle->toNs,integer(source,"upper_sequence"),false};
            const auto rows=includeReferenceNeighbors ? store->referenceNeighbors(window,target)
                                                      : store->nearest(window,target);
            for(const auto& o:rows){const auto d=domains.value(o.domain);const auto value=typedSample(o,variable,d,source);TelemetryPlotSample sample;
                sample.telemetryId=variable.id;sample.receiveTimestampNs=o.timeNs;sample.originalReceiveTimestampNs=o.receiveNs;sample.physicalSequence=o.sequence;sample.logicalFrame=o.logical;sample.observationOrdinal=o.ordinal;
                sample.engineeringValue=plotEngineeringValue(o,variable);sample.valid=o.quality==DataQuality::Valid&&o.engineering.kind!=ValueKind::Null&&o.engineering.kind!=ValueKind::Array;sample.rawNumericValue=o.raw.kind==ValueKind::Null||o.raw.kind==ValueKind::Array?std::optional<double>{}:o.raw.number();sample.stateNumericValue=computedStateNumericValue(o,variable);
                sample.logicalRaw=value.rawValue;sample.rawExactText=value.rawValue;sample.logicalRawHex=value.rawHex;sample.exactEngineeringText=value.engineeringText;sample.stateText=value.enumText;sample.qualityCode=int(o.quality);sample.quality=QString::number(int(o.quality));sample.recordingSessionId=value.session;sample.recordFile=value.recordFile;sample.clockDomain=d.clock;sample.source=d.source;sample.channel=d.channel;sample.timeSegment=value.session+':'+QString::number(d.segment);sample.frameKey=value.session+':'+QString::number(o.sequence)+':'+QString::number(o.logical);
                HistoryPlotMemory::account(*out,sample);out->samples[variable.id].append(std::move(sample));if(timings)++timings->hoverExactRows;
            }
        }
    }check(cancel);current->ensureCurrent(protocolGeneration);if(timings)timings->hoverExactReadMs=timer.elapsed();return out;
}
}
