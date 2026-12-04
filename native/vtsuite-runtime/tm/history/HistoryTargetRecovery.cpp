#include "history/HistoryChannelIdentity.h"
#include "HistoryTargetRecovery.h"
#include "HistoryRecoveryPlan.h"
#include "HistoryDecodePlan.h"
#include "HistoryRecordReader.h"
#include "HistorySql.h"
#include "PacketRouteIndex.h"
#include "TelemetryManager.h"
#include "LegacyFrameDecoder.h"
#include "DatagramRouting.h"
#include <QElapsedTimer>
#include <QFileInfo>
#include <QSet>
#include <QJsonDocument>
#include <map>
#include <vector>
#include <limits>
#include <cmath>

namespace {
using namespace HistorySql;
using Timing=LegacyFrameDecoder::PhaseTiming;
template<class Phase> QJsonObject timingJson(const Phase& phase,const QString& scope) {
    return {{"calls",QString::number(phase.calls)},{"total_ns",QString::number(phase.totalNs)},
        {"maximum_ns",QString::number(phase.maximumNs)},{"total_ms",double(phase.totalNs)/1000000.0},
        {"average_ms",phase.calls?double(phase.totalNs)/double(phase.calls)/1000000.0:0.0},
        {"maximum_ms",double(phase.maximumNs)/1000000.0},{"scope",scope}};
}
template<class Phase> void mergeTiming(Timing& target,const Phase& source) {
    target.calls+=source.calls;target.totalNs+=source.totalNs;target.maximumNs=qMax(target.maximumNs,source.maximumNs);
}
void check(const HistoryQueryRequest& request,const std::atomic_bool& cancel) {
    if(cancel.load())fail("CANCELLED");
    request.currentProtocol->ensureCurrent(request.protocolGeneration);
}
struct Reader {
    QString file,session;
    HistoryRecordReader reader;
    std::unique_ptr<PacketRouteIndex> routeIndex;
    QHash<qint64,RawHistoryPacket> selectedRaw;
    const PacketRouteIndex::Packet* indexedPacket=nullptr;
    bool descriptorsValidated=false;
    qint64 rawPacketsRead=0;
    qint64 upper=0,after=0,previous=std::numeric_limits<qint64>::min();
    qint64 seedSequence=0,seedReceiveNs=std::numeric_limits<qint64>::min();
    QVector<RawHistoryPacket> batch;
    qsizetype offset=0;
    RawHistoryPacket packet;
    Timing rawReads;
    bool available=false;
    Reader(const HistoryQueryRequest& request,const QJsonObject& bound,qint64 target,const std::atomic_bool& cancel,
           qint64 afterSequence=0,qint64 afterReceiveNs=std::numeric_limits<qint64>::min())
        : file(bound.value("record_file").toString()),session(bound.value("session").toString()),reader(file) {
        if(reader.sessionId()!=session)fail("Frozen recording session changed");
        seedSequence=afterSequence;after=afterSequence;seedReceiveNs=afterReceiveNs;previous=afterReceiveNs;
        const auto range=reader.packetRange(bound.value("min_receive_ns").toString().toLongLong(),target,
                                           bound.value("upper_sequence").toString().toLongLong());
        upper=range.lastSequence;
        routeIndex=PacketRouteIndex::open(request,bound,reader.schemaVersion(),upper,range.packetCount,cancel);
        if(routeIndex->hit&&afterSequence>0) {
            const auto found=std::upper_bound(routeIndex->packets.cbegin(),routeIndex->packets.cend(),afterSequence,
                [](qint64 sequence,const PacketRouteIndex::Packet& packet){return sequence<packet.sequence;});
            offset=found-routeIndex->packets.cbegin();
        }
        next();
    }
    void invalidateRoutes(const QString& reason) {
        routeIndex->hit=false;routeIndex->rebuildReason=reason;routeIndex->packets.clear();routeIndex->descriptors.clear();
        indexedPacket=nullptr;after=seedSequence;offset=0;batch.clear();previous=seedReceiveNs;next();
    }
    const RawHistoryPacket& raw(const PacketRouteIndex::Packet& expected) {
        const auto found=selectedRaw.constFind(expected.sequence);if(found!=selectedRaw.cend())return found.value();
        QElapsedTimer read;read.start();auto value=reader.rawPacket(expected.sequence);rawReads.record(read.nsecsElapsed());++rawPacketsRead;
        if(value.receiveNs!=expected.receiveNs||value.source!=expected.source||value.channel!=expected.channel||value.raw.size()!=expected.rawSize)
            fail("Frozen physical packet changed beneath route index");
        return selectedRaw.insert(expected.sequence,std::move(value)).value();
    }
    void next() {
        if(routeIndex->hit) {
            available=offset<routeIndex->packets.size();if(!available)return;
            indexedPacket=&routeIndex->packets.at(offset++);
            if(indexedPacket->sequence<=seedSequence)fail("Route index seek precedes complete replay checkpoint");
            packet={indexedPacket->sequence,indexedPacket->receiveNs,0,indexedPacket->source,indexedPacket->channel,{}};
            if(packet.receiveNs<previous)fail("Receive time moves backwards within recording");
            after=packet.sequence;previous=packet.receiveNs;return;
        }
        if(offset>=batch.size()) {
            QElapsedTimer read;read.start();batch=reader.readBatch(after,upper);rawReads.record(read.nsecsElapsed());
            rawPacketsRead+=batch.size();offset=0;
        }
        available=!batch.isEmpty()&&offset<batch.size();if(!available)return;
        packet=batch.at(offset++);after=packet.sequence;
        // Current replay's time-order state and sequence decoder state cannot
        // be equated for a backwards receive clock. Report it, do not invent state.
        if(packet.receiveNs<previous)fail("Receive time moves backwards within recording");
        previous=packet.receiveNs;
    }
};
struct Evaluator {
    TelemetryStore store;
    TelemetryManager manager{&store};
    TelemetryBatch effective;
    Evaluator(const QVector<TelemetryDefinition>& all,const QSet<int>& retained) {
        auto projected=all;
        for(int i=0;i<projected.size();++i)if(!retained.contains(i)) {
            projected[i].formula.reset();projected[i].signTelemetryId.clear();
            projected[i].isDerivedBitField=false;
        }
        QString error;if(!store.initialize(std::move(projected),&error))fail(error);
        QStringList errors;if(!manager.configureFormulas(&errors))fail(errors.join(';'));
        QObject::connect(&manager,&TelemetryManager::batchAppliedDetailed,&manager,
                         [this](const TelemetryBatch& batch,qint64){effective=batch;},Qt::DirectConnection);
    }
    void apply(const TelemetryBatch& batch,qint64 recordedReceiveNs) {
        effective={};
        if(recordedReceiveNs>0) {manager.applyBatch(batch);return;}
        auto recorded=batch;recorded.timestampNs=recordedReceiveNs;
        for(auto& update:recorded.updates)update.timestampNs=recordedReceiveNs;
        QVector<QPair<bool,qint64>> priorValidity;priorValidity.reserve(store.size());
        for(int index=0;index<store.size();++index) {
            const auto& runtime=store.runtimeValue(index);
            priorValidity.append({runtime.hasValidSample,runtime.lastValidSampleTimestampNs});
        }
        // The live decoder treats timestamp 0 as "not supplied" and substitutes
        // wall time. A history packet has an explicit recorded receive time.
        // Normalize before formula evaluation so formulas never see wall time.
        manager.applyBatch(recorded);
        // TelemetryStore keeps a live last-valid fallback for timestamp 0.
        // Correct only this sentinel case after formula evaluation.
        for(const auto& update:effective.updates) {
            if(update.telemetryIndex<0||update.telemetryIndex>=store.size())continue;
            auto runtime=store.runtimeValue(update.telemetryIndex);
            runtime.sourceTimestampNs=update.timestampNs;
            runtime.receiveTimestampNs=recordedReceiveNs;
            if(runtime.quality==DataQuality::Valid) {
                runtime.hasValidSample=true;
                runtime.lastValidSampleTimestampNs=recordedReceiveNs;
            } else {
                runtime.hasValidSample=priorValidity.at(update.telemetryIndex).first;
                runtime.lastValidSampleTimestampNs=priorValidity.at(update.telemetryIndex).second;
            }
            store.restoreRuntimeValue(update.telemetryIndex,runtime);
        }
    }
};
struct Context {
    LegacyFrameDecoder decoder;
    std::unique_ptr<Evaluator> recursive,local;
    QHash<int,HistoryTargetObservation> latest,valid;
    QSet<int> actualApplicable;
    QSet<int> observedLocal;
    QString recordFile,session,domain;
    Context(const QVector<TelemetryDefinition>& all, const HistoryDecodePlan& plan, const QString& channel,
            const QSet<int>& recursiveIndices,const QSet<int>& localIndices) {
        QString error;
        if (!plan.configureDecoder(&decoder, &error, channel)) fail(error);
        if(!recursiveIndices.isEmpty())recursive=std::make_unique<Evaluator>(all,recursiveIndices);
        if(!localIndices.isEmpty())local=std::make_unique<Evaluator>(all,localIndices);
    }
};
struct Frame {
    Context* context=nullptr;
    LegacyFrameDecoder::HistoryPreparedPacket prepared;
    HistoryTargetObservation identity;
    QString stream;
    qint64 physicalPacketBytes=0;
    Reader* reader=nullptr;
    const PacketRouteIndex::Packet* indexedPacket=nullptr;
    PacketRouteIndex::LogicalView indexedView;
    QHash<int,TelemetryRuntimeValue> localCompleted;
};
struct CheckpointPoint {
    QString file,session;
    qint64 sequence=0,receiveNs=0;
    bool beforeMinute=false;
    QHash<QString,QHash<int,TelemetryRuntimeValue>> contexts;
};
QString precise(double value) {return std::isfinite(value)?QString::number(value,'g',17):QString{};}
QJsonObject checkpointValue(const QString& id,const TelemetryRuntimeValue& v) {
    QJsonArray raw,engineering;for(double x:v.rawArray)raw.append(precise(x));for(double x:v.engineeringArray)engineering.append(precise(x));
    return {{"id",id},{"raw",precise(v.rawValue)},{"eng",precise(v.engineeringValue)},
        {"integer",v.rawInteger},{"hex",v.logicalRawHex},{"bytes",QString::fromLatin1(v.rawBytes.toHex())},
        {"source",QString::fromLatin1(v.sourceRawBytes.toHex())},{"array",raw},
        {"integers",QJsonArray::fromStringList(v.rawIntegerArray)},{"hexes",QJsonArray::fromStringList(v.logicalRawHexArray)},
        {"width",v.logicalRawBitWidth},{"signed",v.logicalRawSigned},{"time",QString::number(v.sourceTimestampNs)},
        {"quality",int(v.quality)},{"engineering_array",engineering},{"receive_time",QString::number(v.receiveTimestampNs)},
        {"update_sequence",QString::number(v.updateSequence)},{"applicability",int(v.applicability)},
        {"alarm",int(v.alarmLevel)},{"has_valid_sample",v.hasValidSample},{"last_valid_time",QString::number(v.lastValidSampleTimestampNs)},
        {"observation_context",QJsonObject{{"source_id",v.observation.sourceId},{"stream_epoch",v.observation.streamEpoch},
            {"clock_domain",v.observation.clockDomain},{"time_segment",QString::number(v.observation.timeSegment)}}}};
}
QString exactNumber(double value) {
    if(std::isnan(value))return "NaN";if(std::isinf(value))return value>0?"+Infinity":"-Infinity";
    return QString::number(value,'g',17);
}
double parseExactNumber(const QString& value) {
    if(value=="NaN")return std::numeric_limits<double>::quiet_NaN();
    if(value=="+Infinity")return std::numeric_limits<double>::infinity();
    if(value=="-Infinity")return -std::numeric_limits<double>::infinity();
    bool ok=false;const double parsed=value.toDouble(&ok);if(!ok)fail("Invalid complete replay checkpoint number");return parsed;
}
QJsonObject completeRuntimeValue(const QString& id,const TelemetryRuntimeValue& value) {
    QJsonArray raw,engineering;for(double item:value.rawArray)raw.append(exactNumber(item));
    for(double item:value.engineeringArray)engineering.append(exactNumber(item));
    QJsonObject observation{{"source_id",value.observation.sourceId},{"stream_epoch",value.observation.streamEpoch},
        {"clock_domain",value.observation.clockDomain},{"time_segment",QString::number(value.observation.timeSegment)}};
    return {{"id",id},{"raw",exactNumber(value.rawValue)},{"engineering",exactNumber(value.engineeringValue)},
        {"integer",value.rawInteger},{"hex",value.logicalRawHex},{"bytes",QString::fromLatin1(value.rawBytes.toHex())},
        {"source_bytes",QString::fromLatin1(value.sourceRawBytes.toHex())},{"raw_array",raw},{"engineering_array",engineering},
        {"integer_array",QJsonArray::fromStringList(value.rawIntegerArray)},{"hex_array",QJsonArray::fromStringList(value.logicalRawHexArray)},
        {"width",value.logicalRawBitWidth},{"signed",value.logicalRawSigned},{"time_ns",QString::number(value.sourceTimestampNs)},
        {"receive_ns",QString::number(value.receiveTimestampNs)},{"quality",int(value.quality)},
        {"alarm",int(value.alarmLevel)},{"update_sequence",QString::number(value.updateSequence)},
        {"has_valid_sample",value.hasValidSample},{"last_valid_ns",QString::number(value.lastValidSampleTimestampNs)},
        {"applicability",int(value.applicability)},{"observation",observation}};
}
TelemetryRuntimeValue completeRuntimeValue(const QJsonObject& json) {
    TelemetryRuntimeValue value;value.rawValue=parseExactNumber(json.value("raw").toString());
    value.engineeringValue=parseExactNumber(json.value("engineering").toString());value.rawInteger=json.value("integer").toString();
    value.logicalRawHex=json.value("hex").toString();value.rawBytes=QByteArray::fromHex(json.value("bytes").toString().toLatin1());
    value.sourceRawBytes=QByteArray::fromHex(json.value("source_bytes").toString().toLatin1());
    for(const auto& item:json.value("raw_array").toArray())value.rawArray.append(parseExactNumber(item.toString()));
    for(const auto& item:json.value("engineering_array").toArray())value.engineeringArray.append(parseExactNumber(item.toString()));
    for(const auto& item:json.value("integer_array").toArray())value.rawIntegerArray.append(item.toString());
    for(const auto& item:json.value("hex_array").toArray())value.logicalRawHexArray.append(item.toString());
    value.logicalRawBitWidth=json.value("width").toInt(-1);if(value.logicalRawBitWidth<0)fail("Invalid complete replay checkpoint bit width");
    value.logicalRawSigned=json.value("signed").toBool();
    bool timeOk=false,receiveOk=false,sequenceOk=false,lastValidOk=false,segmentOk=false;
    value.sourceTimestampNs=json.value("time_ns").toString().toLongLong(&timeOk);
    value.receiveTimestampNs=json.value("receive_ns").toString().toLongLong(&receiveOk);
    value.updateSequence=json.value("update_sequence").toString().toULongLong(&sequenceOk);
    value.lastValidSampleTimestampNs=json.value("last_valid_ns").toString().toLongLong(&lastValidOk);
    if(!timeOk||!receiveOk||!sequenceOk||!lastValidOk)fail("Invalid complete replay checkpoint runtime time");
    const int quality=json.value("quality").toInt(-1),alarm=json.value("alarm").toInt(-1),applicability=json.value("applicability").toInt(-1);
    if(quality<0||quality>3||alarm<0||alarm>2||applicability<0||applicability>2)fail("Invalid complete replay checkpoint runtime enum");
    value.quality=DataQuality(quality);value.alarmLevel=AlarmLevel(alarm);value.applicability=TelemetryApplicability(applicability);
    value.hasValidSample=json.value("has_valid_sample").toBool();const auto context=json.value("observation").toObject();
    value.observation.sourceId=context.value("source_id").toString();value.observation.streamEpoch=context.value("stream_epoch").toString();
    value.observation.clockDomain=context.value("clock_domain").toString();value.observation.timeSegment=context.value("time_segment").toString().toULongLong(&segmentOk);
    if(!segmentOk)fail("Invalid complete replay checkpoint observation context");return value;
}
QJsonObject completeObservation(const TelemetryDefinition& definition,const HistoryTargetObservation& observation) {
    auto result=completeRuntimeValue(definition.id,observation.value);
    result.insert("record_file",observation.recordFile);result.insert("session",observation.session);
    result.insert("source",observation.source);result.insert("channel",observation.channel);
    result.insert("clock_domain",observation.clockDomain);result.insert("sequence",QString::number(observation.sequence));
    result.insert("receive_ns",QString::number(observation.receiveNs));result.insert("logical_frame",observation.logicalFrame);
    result.insert("segment",QString::number(observation.segment));return result;
}
HistoryTargetObservation completeObservation(const QJsonObject& json,const QHash<QString,int>& indices) {
    HistoryTargetObservation observation;observation.definitionIndex=indices.value(json.value("id").toString(),-1);
    if(observation.definitionIndex<0)fail("Invalid complete replay checkpoint telemetry ID");
    observation.recordFile=json.value("record_file").toString();observation.session=json.value("session").toString();
    observation.source=json.value("source").toString();observation.channel=json.value("channel").toString();
    observation.clockDomain=json.value("clock_domain").toString();bool sequenceOk=false,receiveOk=false,segmentOk=false;
    observation.sequence=json.value("sequence").toString().toLongLong(&sequenceOk);
    observation.receiveNs=json.value("receive_ns").toString().toLongLong(&receiveOk);
    observation.logicalFrame=json.value("logical_frame").toInt(-1);
    observation.segment=json.value("segment").toString().toULongLong(&segmentOk);
    if(!sequenceOk||!receiveOk||!segmentOk||observation.sequence<0||observation.logicalFrame<0)fail("Invalid complete replay checkpoint observation identity");
    observation.value=completeRuntimeValue(json);return observation;
}
bool earlier(const HistoryTargetObservation& a,const HistoryTargetObservation& b) {
    if(a.receiveNs!=b.receiveNs)return a.receiveNs<b.receiveNs;
    if(a.sequence!=b.sequence)return a.sequence<b.sequence;
    return a.logicalFrame<b.logicalFrame;
}
void capture(Context& context,const Frame& frame,Evaluator& evaluator,const QSet<int>& retained,
             bool backwards,qint64& copies) {
    QSet<int> changed;
    for(const auto& update:evaluator.effective.updates)
        if(retained.contains(update.telemetryIndex))changed.insert(update.telemetryIndex);
    for(int index:changed) {
        auto observation=frame.identity;observation.definitionIndex=index;
        observation.value=evaluator.store.runtimeValue(index);++copies;
        if(observation.value.applicability==TelemetryApplicability::Applicable)
            context.actualApplicable.insert(index);
        if(!context.latest.contains(index)||(!backwards&&earlier(context.latest[index],observation)))
            context.latest.insert(index,observation);
        // Formula failures can follow a transient valid raw extraction. Only
        // final effective quality contributes to the replay last-valid ledger.
        if(observation.value.quality==DataQuality::Valid
           &&(!context.valid.contains(index)||(!backwards&&earlier(context.valid[index],observation))))
            context.valid.insert(index,std::move(observation));
    }
}
}

HistoryTargetRecoveryResult HistoryTargetRecovery::recover(const HistoryQueryRequest& request,
                                                           qint64 target,const std::atomic_bool& cancel,const std::function<void(const QString&)>& stageObserver,
                                                           const QJsonObject& priorCheckpoint) {
    const auto phase=[&](const QString& name){if(stageObserver)stageObserver(name);};
    phase("recovery_protocol_snapshot");QElapsedTimer wall;wall.start();
    if(!request.currentProtocol||!request.currentProtocol->isLoaded())fail("Current protocol required");
    if(!request.useFixedBounds||request.timeBasis!="receive")fail("Frozen receive-axis bounds required");
    check(request,cancel);
    QVector<TelemetryDefinition> all;QJsonObject metadata;
    request.currentProtocol->configure(request.protocolGeneration,[&](const auto& definitions,const auto& model){all=definitions;metadata=model;});
    phase("recovery_classification");HistoryRecoveryPlan plan;QString error;if(!plan.build(all,metadata,&error))fail(error);
    QStringList catalogIds;for(const auto& definition:all)catalogIds.append(definition.id);
    catalogIds.sort();
    phase("recovery_decode_plan");HistoryDecodePlan decodePlan;if(!decodePlan.build(all,metadata,catalogIds,&error))fail(error);
    if(request.replayPlanCache) {
        // The replay worker owns this configuration cache and executes its
        // requests sequentially. Share the already-built immutable plan only;
        // no decoder observations, Store or formula runtime are retained here.
        const auto fingerprint=request.currentProtocol->decodeFingerprint(request.protocolGeneration);
        *request.replayPlanCache={fingerprint,request.protocolGeneration,catalogIds,
            std::make_shared<const HistoryDecodePlan>(decodePlan)};
    }
    QSet<int> warmupIndices;
    for(int i=0;i<all.size();++i)if(decodePlan.warmupIds.contains(all[i].id))warmupIndices.insert(i);
    QSet<int> recursiveIndices,localIndices;
    for(const auto& entry:plan.entries)
        if(entry.category!=HistoryRecoveryCategory::PacketLocal||!entry.packetLocalProof)
            recursiveIndices.insert(entry.index);
    // B is conservatively evaluated at every real trigger in this prototype.
    // This does not misclassify it as recurrence: diagnostics distinguish B/C/D.
    QVector<int> pending=recursiveIndices.values();
    for(qsizetype i=0;i<pending.size();++i)
        for(int dependency:plan.entries[pending[i]].dependencyIndices)
            if(!recursiveIndices.contains(dependency)){recursiveIndices.insert(dependency);pending.append(dependency);}
    for(const auto& entry:plan.entries)if(entry.category==HistoryRecoveryCategory::PacketLocal
        &&entry.packetLocalProof&&!recursiveIndices.contains(entry.index))localIndices.insert(entry.index);
    QSet<int> localWarmup=warmupIndices;localWarmup.intersect(localIndices);
    QHash<QString,int> definitionIndices;for(int i=0;i<all.size();++i)definitionIndices.insert(all[i].id,i);
    QHash<QString,qint64> fileLastSequence,fileLastReceive;
    QHash<QString,QString> currentContext;
    QHash<QString,qint64> lastFrames;
    QJsonObject resumedStreamBoundaries;
    std::map<QString,std::unique_ptr<Context>> contexts;
    qint64 seedTarget=std::numeric_limits<qint64>::min();
    if(!priorCheckpoint.isEmpty()) {
        phase("recovery_complete_checkpoint_restore");bool seedTargetOk=false;
        seedTarget=priorCheckpoint.value("target_ns").toString().toLongLong(&seedTargetOk);
        if(!seedTargetOk||seedTarget>=target||priorCheckpoint.value("checkpoint_version").toInt()!=1
           ||priorCheckpoint.value("time_basis").toString()!="receive"
           ||priorCheckpoint.value("decoder_version").toString()!=HistoryQuery::cacheDecoderVersion()
           ||priorCheckpoint.value("decoder_fingerprint").toString()!=request.currentProtocol->decodeFingerprint(request.protocolGeneration)
           ||priorCheckpoint.value("target_fixed_bounds").toArray()!=request.fixedBounds)
            fail("Invalid complete replay checkpoint identity");
        const auto cursors=priorCheckpoint.value("file_cursors").toObject();
        for(const auto& boundValue:request.fixedBounds) {
            const auto bound=boundValue.toObject();const QString file=bound.value("record_file").toString();
            const auto cursor=cursors.value(file).toObject();bool sequenceOk=false,receiveOk=false;
            const qint64 sequence=cursor.value("sequence").toString().toLongLong(&sequenceOk);
            const qint64 receive=cursor.value("receive_ns").toString().toLongLong(&receiveOk);
            if(!sequenceOk||!receiveOk||cursor.value("session").toString()!=bound.value("session").toString()
               ||sequence<0||sequence>bound.value("upper_sequence").toString().toLongLong()||receive>seedTarget)
                fail("Invalid complete replay checkpoint recording cursor");
            fileLastSequence.insert(file,sequence);fileLastReceive.insert(file,receive);
        }
        const QJsonObject savedContexts=priorCheckpoint.value("current_contexts").toObject();
        for(auto it=savedContexts.begin();it!=savedContexts.end();++it)
            currentContext.insert(it.key(),it.value().toString());
        const QJsonObject savedLastFrames=priorCheckpoint.value("last_frame_times").toObject();
        for(auto it=savedLastFrames.begin();it!=savedLastFrames.end();++it) {
            bool ok=false;const qint64 time=it.value().toString().toLongLong(&ok);if(!ok||time>seedTarget)fail("Invalid complete replay checkpoint frame time");lastFrames.insert(it.key(),time);
        }
        resumedStreamBoundaries=priorCheckpoint.value("stream_boundaries").toObject();
        for(const auto& item:priorCheckpoint.value("contexts").toArray()) {
            const auto json=item.toObject();const QString file=json.value("record_file").toString();
            const QString session=json.value("session").toString(),domain=json.value("domain").toString();
            if(file.isEmpty()||session.isEmpty()||domain.isEmpty())fail("Invalid complete replay checkpoint context identity");
            const auto key=session+QChar(31)+domain;
            auto context=std::make_unique<Context>(all,decodePlan,domain.section('|',-1),recursiveIndices,localIndices);
            context->recordFile=file;context->session=session;context->domain=domain;
            for(const auto& value:json.value("runtime").toArray()) {
                const auto row=value.toObject();const int index=definitionIndices.value(row.value("id").toString(),-1);
                if(index<0)fail("Invalid complete replay checkpoint runtime ID");
                const auto runtime=completeRuntimeValue(row);if(runtime.receiveTimestampNs>seedTarget||runtime.sourceTimestampNs>seedTarget)
                    fail("Invalid complete replay checkpoint: runtime is newer than its boundary");
                if(context->recursive&&recursiveIndices.contains(index))context->recursive->store.restoreRuntimeValue(index,runtime);
                if(context->local&&localIndices.contains(index))context->local->store.restoreRuntimeValue(index,runtime);
            }
            for(const auto& observationValue:json.value("latest").toArray()) {
                auto observation=completeObservation(observationValue.toObject(),definitionIndices);
                if(observation.recordFile!=file||observation.session!=session||observation.clockDomain!=domain||observation.receiveNs>seedTarget
                   ||observation.sequence>fileLastSequence.value(file,-1)||observation.receiveNs!=observation.value.receiveTimestampNs)
                    fail("Invalid complete replay checkpoint latest observation identity");
                if(observation.value.quality==DataQuality::Valid)context->valid.insert(observation.definitionIndex,observation);
                context->latest.insert(observation.definitionIndex,std::move(observation));
            }
            for(const auto& observationValue:json.value("prior_valid").toArray()) {
                auto observation=completeObservation(observationValue.toObject(),definitionIndices);
                if(observation.recordFile!=file||observation.session!=session||observation.clockDomain!=domain||observation.receiveNs>seedTarget
                   ||observation.sequence>fileLastSequence.value(file,-1)||observation.receiveNs!=observation.value.receiveTimestampNs
                   ||observation.value.quality!=DataQuality::Valid)fail("Invalid complete replay checkpoint last-valid identity");
                context->valid.insert(observation.definitionIndex,std::move(observation));
            }
            for(const auto& id:json.value("actual_applicable").toArray()) {
                const int index=definitionIndices.value(id.toString(),-1);if(index<0)fail("Invalid complete replay checkpoint applicability ID");
                context->actualApplicable.insert(index);
            }
            if(contexts.contains(key))fail("Duplicate complete replay checkpoint context");contexts.emplace(key,std::move(context));
        }
        const auto boundaries=priorCheckpoint.value("stream_boundaries").toObject();
        for(auto it=currentContext.cbegin();it!=currentContext.cend();++it)
            if(!contexts.contains(it.value())||!boundaries.contains(it.key())||!boundaries.value(it.key()).isString())
                fail("Incomplete complete replay checkpoint stream context");
    }
    std::vector<std::unique_ptr<Reader>> readers;
    QJsonArray ranges;
    for(const auto& value:request.fixedBounds) {
        const auto bound=value.toObject();
        const qint64 begin=bound.value("min_receive_ns").toString().toLongLong();if(begin>target)continue;
        const QString file=bound.value("record_file").toString();phase("recovery_reader_and_route_open");
        readers.push_back(std::make_unique<Reader>(request,bound,target,cancel,fileLastSequence.value(file),fileLastReceive.value(file,std::numeric_limits<qint64>::min())));
        ranges.append(QJsonObject{{"session",bound.value("session")},{"from_ns",QString::number(priorCheckpoint.isEmpty()?begin:qMax(begin,seedTarget))},
            {"through_ns",QString::number(qMin(target,bound.value("max_receive_ns").toString().toLongLong()))},
            {"after_sequence",QString::number(fileLastSequence.value(file))},
            {"dependency_count",recursiveIndices.size()}});
    }
    QVector<CheckpointPoint> checkpointPoints;
    QSet<QString> prefixCaptured;
    qint64 packets=0,routePackets=0,indexedLogicalFrames=0,logicalFrames=0,selectedPackets=0,copies=0,retainedBytes=0;
    qint64 selectedRawHighWaterPackets=0,readerBatchHighWaterPackets=0,selectedRawPackets=0,selectedRawBytes=0;
    qint64 routeNs=0,conservativeNs=0,localNs=0,sourceReadNs=0;
    Timing temporaryObjects,managerApply,stateCapture,conservativeTiming,descriptorCapture,indexIntern;
    DatagramRoutingProfile datagramProfile;
    QSet<QString> fullyDecodedPackets;
    struct DescriptorPlan {bool conservative=false;QVector<int> local;};
    std::map<Reader*,QVector<DescriptorPlan>> descriptorPlans;
    const auto descriptorPlan=[&](Reader* reader,int descriptorIndex)->const DescriptorPlan& {
        auto& plans=descriptorPlans[reader];
        if(plans.size()>reader->routeIndex->descriptors.size())plans.clear();
        while(plans.size()<reader->routeIndex->descriptors.size()) {
            const auto& descriptor=reader->routeIndex->descriptors.at(plans.size());DescriptorPlan plan;
            for(int index:descriptor.observationIndices) {
                plan.conservative|=recursiveIndices.contains(index);
                if(localIndices.contains(index))plan.local.append(index);
            }
            plans.append(std::move(plan));
        }
        if(descriptorIndex<0||descriptorIndex>=plans.size())fail("Packet-route descriptor plan outside index");
        return plans.at(descriptorIndex);
    };
    const qint64 minute=60000000000LL;
    const qint64 naturalTargetMinute=(target/minute-(target<0&&target%minute?1:0))*minute;
    const qint64 targetMinute=priorCheckpoint.isEmpty()?naturalTargetMinute:qMax(naturalTargetMinute,seedTarget);
    const auto capturePoint=[&](const QString& file,const QString& session,bool prefix) {
        CheckpointPoint point;point.file=file;point.session=session;point.beforeMinute=prefix;
        point.sequence=fileLastSequence.value(file);point.receiveNs=fileLastReceive.value(file);
        for(const auto& item:contexts) {
            auto& context=*item.second;if(context.recordFile!=file)continue;
            auto& values=point.contexts[context.domain];
            if(context.recursive)for(int index:warmupIndices)if(recursiveIndices.contains(index)) {
                const auto& runtime=context.recursive->store.runtimeValue(index);
                if(runtime.updateSequence){values.insert(index,runtime);++copies;}
            }
            if(context.local)for(int index:localWarmup) {
                const auto& runtime=context.local->store.runtimeValue(index);
                if(runtime.updateSequence){values.insert(index,runtime);++copies;}
            }
        }
        checkpointPoints.append(std::move(point));
    };
    auto extract=[&](Frame& frame,const QSet<int>& indices,Evaluator& evaluator,bool backwards,bool captureResult) {
        check(request,cancel);TelemetryBatch decoded;QString failure;QSet<int> selected=indices;
        if(!frame.prepared.data) {
            const bool alreadyRetained=frame.reader->selectedRaw.contains(frame.indexedPacket->sequence);
            const auto& raw=frame.reader->raw(*frame.indexedPacket);
            if(!alreadyRetained){++selectedRawPackets;selectedRawBytes+=raw.raw.size();}
            frame.physicalPacketBytes=raw.raw.size();
            selectedRawHighWaterPackets=qMax(selectedRawHighWaterPackets,selectedRawPackets);
            const auto& view=frame.indexedView;
            const auto& descriptor=frame.reader->routeIndex->descriptors.at(view.descriptor);
            if(!frame.context->decoder.prepareIndexedHistoryPacket(descriptor,raw.raw.mid(view.offset,view.length),
                frame.identity.receiveNs,&frame.prepared,&failure))fail("Invalid packet-route descriptor: "+failure);
        }
        const bool payloadAlreadyCounted=frame.indexedPacket
            &&frame.reader->selectedRaw.contains(frame.indexedPacket->sequence);
        retainedBytes=qMax(retainedBytes,selectedRawBytes+(payloadAlreadyCounted?0:frame.physicalPacketBytes)
            +qint64(frame.prepared.retainedBytes));
        if(!frame.context->decoder.decodeHistoryPrepared(frame.prepared,selected,&decoded,&failure))return;
        fullyDecodedPackets.insert(frame.identity.recordFile+QChar(31)+QString::number(frame.identity.sequence));
        if(decoded.updates.isEmpty())return;
        decoded.batchSequence=frame.identity.sequence;
        QElapsedTimer apply;apply.start();evaluator.apply(decoded,frame.identity.receiveNs);managerApply.record(apply.nsecsElapsed());
        if(backwards)for(const auto& update:evaluator.effective.updates)
            if(selected.contains(update.telemetryIndex))frame.localCompleted.insert(update.telemetryIndex,evaluator.store.runtimeValue(update.telemetryIndex));
        if(captureResult) {
            QElapsedTimer captureTimer;captureTimer.start();
            capture(*frame.context,frame,evaluator,selected,backwards,copies);
            stateCapture.record(captureTimer.nsecsElapsed());
        }
    };
    const auto releaseSelectedRaw=[&](Reader* reader,qint64 sequence) {
        const auto found=reader->selectedRaw.find(sequence);
        if(found==reader->selectedRaw.end())return;
        selectedRawBytes-=found->raw.size();--selectedRawPackets;reader->selectedRaw.erase(found);
    };
    phase("recovery_route_scan");for(;;) {
        check(request,cancel);Reader* reader=nullptr;
        for(const auto& item:readers)if(item->available&&(!reader||item->packet.receiveNs<reader->packet.receiveNs
            ||(item->packet.receiveNs==reader->packet.receiveNs&&(item->session<reader->session
               ||(item->session==reader->session&&item->packet.sequence<reader->packet.sequence)))))reader=item.get();
        if(!reader||reader->packet.receiveNs>target)break;
        QElapsedTimer packetObjects;packetObjects.start();
        const auto packet=reader->packet;++packets;
        temporaryObjects.record(packetObjects.nsecsElapsed());
        if(packet.receiveNs>=targetMinute&&!prefixCaptured.contains(reader->file)) {
            capturePoint(reader->file,reader->session,true);prefixCaptured.insert(reader->file);
        }
        const QString stream=packet.source+QChar(31)+packet.channel,domain=packet.source+'|'+packet.channel;
        const QString contextKey=reader->session+QChar(31)+domain;
        currentContext.insert(stream,contextKey);lastFrames.insert(stream,packet.receiveNs);
        auto context=contexts.find(contextKey);
        if(context==contexts.end()) {
            phase("recovery_context_configure");context=contexts.emplace(contextKey,std::make_unique<Context>(all,decodePlan,packet.channel,recursiveIndices,localIndices)).first;
            context->second->recordFile=reader->file;context->second->session=reader->session;context->second->domain=domain;phase("recovery_route_scan");
        }
        if(reader->routeIndex->hit&&!reader->descriptorsValidated) {
            QString failure;
            const auto validate = [&](const LegacyFrameDecoder& decoder,
                                      const LegacyFrameDecoder::HistoryRouteDescriptor& descriptor,
                                      qint64 receiveNs) {
                LegacyFrameDecoder::HistoryPreparedPacket proof;
                if (!decoder.prepareIndexedHistoryPacket(descriptor, QByteArray(1, '\0'),
                                                         receiveNs, &proof, &failure))
                    return false;
                for (auto it = descriptor.applicability.cbegin(); it != descriptor.applicability.cend(); ++it) {
                    if (it.key() >= 0 && it.key() < all.size()) continue;
                    failure = QStringLiteral("Applicability index outside protocol");
                    return false;
                }
                return true;
            };
            bool valid = true;
            if (metadata.value(QStringLiteral("protocolSources")).toArray().isEmpty()) {
                for (const auto& descriptor : std::as_const(reader->routeIndex->descriptors)) {
                    check(request, cancel);
                    if (!validate(context->second->decoder, descriptor, packet.receiveNs)) {
                        valid = false;
                        break;
                    }
                }
            } else {
                QHash<QString, LegacyFrameDecoder> validators;
                QHash<QString, QSet<int>> verified;
                for (const auto& indexed : std::as_const(reader->routeIndex->packets)) {
                    check(request, cancel);
                    auto& seen = verified[indexed.channel];
                    for (const auto& view : indexed.views) {
                        if (seen.contains(view.descriptor)) continue;
                        auto decoder = validators.find(indexed.channel);
                        if (decoder == validators.end()) {
                            decoder = validators.insert(indexed.channel, LegacyFrameDecoder{});
                            if (!decodePlan.configureDecoder(&decoder.value(), &failure, indexed.channel)) {
                                valid = false;
                                break;
                            }
                        }
                        const auto& descriptor = reader->routeIndex->descriptors.at(view.descriptor);
                        if (!validate(decoder.value(), descriptor, indexed.receiveNs)) {
                            valid = false;
                            break;
                        }
                        seen.insert(view.descriptor);
                    }
                    if (!valid) break;
                }
            }
            if(!valid){reader->invalidateRoutes("Invalid descriptor: "+failure);descriptorPlans[reader].clear();--packets;continue;}
            reader->descriptorsValidated=true;
        }
        int logical=0;
        QElapsedTimer routing;routing.start();
        const auto consume=[&](Frame frame,const DescriptorPlan& plan) {
            QElapsedTimer objects;objects.start();
            ++logical;++logicalFrames;
            frame.identity.recordFile=reader->file;frame.identity.session=reader->session;
            frame.identity.source=packet.source;frame.identity.channel=packet.channel;frame.identity.clockDomain=domain;
            frame.identity.sequence=packet.sequence;frame.identity.receiveNs=packet.receiveNs;frame.identity.logicalFrame=logical;
            temporaryObjects.record(objects.nsecsElapsed());
            if(plan.conservative) {
                QElapsedTimer compute;compute.start();extract(frame,recursiveIndices,*frame.context->recursive,false,true);
                const auto elapsed=compute.nsecsElapsed();conservativeNs+=elapsed;conservativeTiming.record(elapsed);
            }
        };
        if(reader->routeIndex->hit) {
            for(const auto& view:reader->indexedPacket->views) {
                check(request,cancel);Frame frame;frame.context=context->second.get();frame.stream=stream;
                frame.reader=reader;frame.indexedPacket=reader->indexedPacket;frame.indexedView=view;
                consume(std::move(frame),descriptorPlan(reader,view.descriptor));++indexedLogicalFrames;
            }
        } else {
            ++routePackets;PacketRouteIndex::Packet evidence;
            evidence.sequence=packet.sequence;evidence.receiveNs=packet.receiveNs;evidence.source=packet.source;
            evidence.channel=packet.channel;evidence.rawSize=packet.raw.size();DatagramRoutingSlice slice;
            routeTelemetryDatagram(packet.raw,HistoryChannelIdentity::isDynamics(packet.channel),context->second->decoder.datagramFraming(),[&](const QByteArray& bytes,bool,bool canonical,bool) {
                check(request,cancel);QElapsedTimer objects;objects.start();
                Frame frame;frame.context=context->second.get();frame.stream=stream;
                frame.physicalPacketBytes=packet.raw.size();
                temporaryObjects.record(objects.nsecsElapsed());
                QString failure;if(!frame.context->decoder.prepareHistoryPacket(bytes,packet.receiveNs,&frame.prepared,&failure,canonical))return false;
                LegacyFrameDecoder::HistoryRouteDescriptor descriptor;const LegacyFrameDecoder::HistoryRouteDescriptor* identity=nullptr;
                QElapsedTimer capture;capture.start();
                if(!frame.context->decoder.historyRouteDescriptor(frame.prepared,&descriptor,&failure,&identity))fail(failure);
                descriptorCapture.record(capture.nsecsElapsed());
                QElapsedTimer intern;intern.start();const auto descriptorId=reader->routeIndex->intern(descriptor,identity);
                indexIntern.record(intern.nsecsElapsed());
                evidence.views.append({slice.offset,slice.length,descriptorId,canonical});
                consume(std::move(frame),descriptorPlan(reader,descriptorId));return true;
            },&datagramProfile,&slice);
            reader->routeIndex->packets.append(std::move(evidence));
        }
        routeNs+=routing.nsecsElapsed();
        fileLastSequence.insert(reader->file,packet.sequence);fileLastReceive.insert(reader->file,packet.receiveNs);
        releaseSelectedRaw(reader,packet.sequence);
        QElapsedTimer read;read.start();reader->next();sourceReadNs+=read.nsecsElapsed();
    }
    for(const auto& reader:readers) {
        if(!prefixCaptured.contains(reader->file)){capturePoint(reader->file,reader->session,true);prefixCaptured.insert(reader->file);}
        capturePoint(reader->file,reader->session,false);
    }
    // Commit only the complete physical prefix, never an interrupted scan. The
    // target state and raw sample coverage remain separate cache contracts.
    phase("recovery_route_commit");
    // A resumed suffix cannot certify a complete per-record prefix route
    // index. Leave the existing sidecar untouched until a cold full-prefix
    // scan can safely publish that coverage.
    if(priorCheckpoint.isEmpty())for(const auto& reader:readers)reader->routeIndex->commit(request,cancel,stageObserver);

    // Packet-local values do not need a forward decode on every packet. Keep
    // only route metadata during the prefix scan, then walk those indexed
    // candidates backwards and decode the newest actual updates (plus the
    // prior-valid sample when the newest result is invalid). This preserves
    // sample identity while avoiding a prefix-sized vector of prepared Frames
    // and repeated work for values which were already resolved by a later packet.
    phase("recovery_local_restore");QElapsedTimer localRecovery;localRecovery.start();
    for(const auto& readerOwner:readers) {
        Reader* reader=readerOwner.get();QHash<QString,QSet<int>> seenDescriptors;
        for(const auto& packet:reader->routeIndex->packets) {
            check(request,cancel);if(packet.sequence<=reader->seedSequence||packet.receiveNs>target)continue;
            const QString domain=packet.source+'|'+packet.channel;
            const QString contextKey=reader->session+QChar(31)+domain;
            auto context=contexts.find(contextKey);if(context==contexts.end())continue;
            auto& seen=seenDescriptors[contextKey];
            for(const auto& view:packet.views) {
                const auto& plan=descriptorPlan(reader,view.descriptor);
                if(plan.local.isEmpty()||seen.contains(view.descriptor))continue;
                seen.insert(view.descriptor);for(int index:plan.local)context->second->observedLocal.insert(index);
            }
        }
    }
    const auto walkLocalCandidatesBackward=[&](const QString& onlyFile,qint64 throughSequence,bool retainSelectedRaw,auto&& visitor) {
        qint64 packetChecks=0;
        for(const auto& readerOwner:readers) {
            Reader* reader=readerOwner.get();if(!onlyFile.isEmpty()&&reader->file!=onlyFile)continue;
            const auto& packets=reader->routeIndex->packets;
            for(auto packetIt=packets.crbegin();packetIt!=packets.crend();++packetIt) {
                if((packetChecks++&255)==0)check(request,cancel);
                const auto& packet=*packetIt;
                if(packet.sequence<=reader->seedSequence)break;
                if(packet.sequence>throughSequence||packet.receiveNs>target)continue;
                const QString domain=packet.source+'|'+packet.channel;
                const QString stream=packet.source+QChar(31)+packet.channel;
                const QString contextKey=reader->session+QChar(31)+domain;
                auto context=contexts.find(contextKey);if(context==contexts.end()||!context->second->local)continue;
                for(qsizetype viewIndex=packet.views.size();viewIndex>0;--viewIndex) {
                    const auto view=packet.views.at(viewIndex-1);const auto& plan=descriptorPlan(reader,view.descriptor);
                    if(plan.local.isEmpty())continue;
                    Frame frame;frame.context=context->second.get();frame.stream=stream;frame.reader=reader;
                    frame.indexedPacket=&packet;frame.indexedView=view;frame.physicalPacketBytes=packet.rawSize;
                    frame.identity.recordFile=reader->file;frame.identity.session=reader->session;
                    frame.identity.source=packet.source;frame.identity.channel=packet.channel;frame.identity.clockDomain=domain;
                    frame.identity.sequence=packet.sequence;frame.identity.receiveNs=packet.receiveNs;
                    frame.identity.logicalFrame=int(viewIndex);
                    if(!visitor(frame,plan.local)) {if(!retainSelectedRaw)releaseSelectedRaw(reader,packet.sequence);return false;}
                }
                if(!retainSelectedRaw)releaseSelectedRaw(reader,packet.sequence);
            }
        }
        return true;
    };
    struct LocalSeedState {
        QHash<int,HistoryTargetObservation> latest,valid;
        QHash<int,TelemetryRuntimeValue> runtime;
        QSet<int> applicable;
    };
    QHash<Context*,LocalSeedState> localSeeds;
    QHash<Context*,QSet<int>> localPending;
    QSet<Context*> activeContexts;
    for(auto it=currentContext.cbegin();it!=currentContext.cend();++it)
        if(contexts.contains(it.value()))activeContexts.insert(contexts.at(it.value()).get());
    for(Context* context:activeContexts) {
        if(!context->local)continue;LocalSeedState seed;
        for(int index:localIndices) {
            if(context->latest.contains(index))seed.latest.insert(index,context->latest.take(index));
            if(context->valid.contains(index))seed.valid.insert(index,context->valid.take(index));
            if(context->actualApplicable.remove(index))seed.applicable.insert(index);
            const auto& runtime=context->local->store.runtimeValue(index);
            if(runtime.updateSequence)seed.runtime.insert(index,runtime);
        }
        localSeeds.insert(context,std::move(seed));localPending.insert(context,context->observedLocal);
    }
    bool localWork=false;for(auto it=localPending.cbegin();it!=localPending.cend();++it)localWork|=!it.value().isEmpty();
    if(localWork)walkLocalCandidatesBackward({},std::numeric_limits<qint64>::max(),true,[&](Frame& frame,const QVector<int>& candidates) {
        if(!activeContexts.contains(frame.context))return true;
        const QString contextKey=frame.context->session+QChar(31)+frame.context->domain;
        if(currentContext.value(frame.stream)!=contextKey)return true;
        auto pending=localPending.find(frame.context);if(pending==localPending.end()||pending->isEmpty())return true;
        QSet<int> selected;for(int index:candidates)if(pending->contains(index))selected.insert(index);
        if(selected.isEmpty())return true;
        frame.context->local->store.resetRuntimeValues();++selectedPackets;
        QElapsedTimer compute;compute.start();extract(frame,selected,*frame.context->local,true,true);localNs+=compute.nsecsElapsed();
        const auto seed=localSeeds.constFind(frame.context);
        for(int index:selected) {
            const auto latest=frame.context->latest.constFind(index);
            const bool seedHasValid=seed!=localSeeds.cend()&&seed->valid.contains(index);
            if(latest!=frame.context->latest.cend()
               &&(latest->value.quality==DataQuality::Valid||frame.context->valid.contains(index)||seedHasValid))
                pending->remove(index);
        }
        return true;
    });
    for(Context* context:activeContexts) {
        if(!context->local)continue;const auto seed=localSeeds.constFind(context);
        if(seed==localSeeds.cend())continue;
        for(int index:localIndices) {
            const auto oldLatest=seed->latest.constFind(index);auto currentLatest=context->latest.find(index);
            if(oldLatest!=seed->latest.cend()&&(currentLatest==context->latest.end()||earlier(currentLatest.value(),oldLatest.value())))
                context->latest.insert(index,oldLatest.value());
            const auto oldValid=seed->valid.constFind(index);auto currentValid=context->valid.find(index);
            if(oldValid!=seed->valid.cend()&&(currentValid==context->valid.end()||earlier(currentValid.value(),oldValid.value())))
                context->valid.insert(index,oldValid.value());
            if(seed->applicable.contains(index))context->actualApplicable.insert(index);
            bool haveRuntime=false;TelemetryRuntimeValue runtime;
            const auto latest=context->latest.constFind(index);
            if(latest!=context->latest.cend()){runtime=latest->value;haveRuntime=true;}
            else if(seed->runtime.contains(index)){runtime=seed->runtime.value(index);haveRuntime=true;}
            else if(context->valid.contains(index)){runtime=context->valid.value(index).value;haveRuntime=true;}
            if(haveRuntime) {
                const auto valid=context->valid.constFind(index);runtime.hasValidSample=valid!=context->valid.cend();
                runtime.lastValidSampleTimestampNs=valid==context->valid.cend()?0:valid->receiveNs;
                context->local->store.restoreRuntimeValue(index,runtime);
            }
        }
    }
    for(auto& point:checkpointPoints) {
        if(localWarmup.isEmpty())break;QHash<QString,QSet<int>> pending,latestSeen,validSeen;
        QHash<QString,QHash<int,qint64>> priorValidTime;
        for(auto context=point.contexts.begin();context!=point.contexts.end();++context) {
            pending.insert(context.key(),localWarmup);
            for(int index:localWarmup)if(context->contains(index)) {
                const auto value=context->value(index);
                if(value.hasValidSample){validSeen[context.key()].insert(index);priorValidTime[context.key()].insert(index,value.lastValidSampleTimestampNs);}
            }
            auto targetContext=contexts.find(point.session+QChar(31)+context.key());
            if(targetContext==contexts.end()||targetContext->second->recordFile!=point.file)continue;
            for(int index:localWarmup) {
                const auto latest=targetContext->second->latest.constFind(index);
                if(latest==targetContext->second->latest.cend()||latest->recordFile!=point.file
                   ||latest->sequence>point.sequence||latest->receiveNs>point.receiveNs)continue;
                auto value=latest->value;const auto valid=targetContext->second->valid.constFind(index);
                const bool validAtPoint=valid!=targetContext->second->valid.cend()
                    &&valid->recordFile==point.file&&valid->sequence<=point.sequence&&valid->receiveNs<=point.receiveNs;
                value.hasValidSample=validAtPoint;value.lastValidSampleTimestampNs=validAtPoint?valid->receiveNs:0;
                context->insert(index,value);latestSeen[context.key()].insert(index);
                if(validAtPoint){validSeen[context.key()].insert(index);priorValidTime[context.key()].insert(index,valid->receiveNs);}
                pending[context.key()].remove(index);
            }
        }
        bool pointWork=false;for(auto it=pending.cbegin();it!=pending.cend();++it)pointWork|=!it.value().isEmpty();
        if(!pointWork)continue;
        walkLocalCandidatesBackward(point.file,point.sequence,true,[&](Frame& frame,const QVector<int>& candidates) {
            auto needed=pending.find(frame.context->domain);if(needed==pending.end()||needed->isEmpty())return true;
            if(frame.context->recordFile!=point.file||frame.context->session!=point.session)return true;
            QSet<int> selected;for(int index:candidates)if(needed->contains(index))selected.insert(index);
            if(selected.isEmpty())return true;
            frame.context->local->store.resetRuntimeValues();++selectedPackets;
            QElapsedTimer compute;compute.start();extract(frame,selected,*frame.context->local,true,false);localNs+=compute.nsecsElapsed();
            auto& values=point.contexts[frame.context->domain];
            for(int index:selected) {
                const auto completed=frame.localCompleted.constFind(index);if(completed==frame.localCompleted.cend())continue;
                auto& seen=latestSeen[frame.context->domain];auto& hasValid=validSeen[frame.context->domain];
                if(!seen.contains(index)) {
                    auto latest=*completed;
                    if(hasValid.contains(index)) {latest.hasValidSample=true;latest.lastValidSampleTimestampNs=priorValidTime[frame.context->domain].value(index);}
                    values.insert(index,latest);seen.insert(index);
                }
                if(completed->hasValidSample&&!hasValid.contains(index)) {
                    hasValid.insert(index);const auto lastValid=completed->lastValidSampleTimestampNs;
                    priorValidTime[frame.context->domain].insert(index,lastValid);
                    auto latest=values.value(index);latest.hasValidSample=true;latest.lastValidSampleTimestampNs=lastValid;values.insert(index,latest);
                }
                if(seen.contains(index)&&hasValid.contains(index))needed->remove(index);
            }
            return true;
        });
    }
    for(const auto& readerOwner:readers) {
        Reader* reader=readerOwner.get();for(auto raw=reader->selectedRaw.cbegin();raw!=reader->selectedRaw.cend();++raw) {
            selectedRawBytes-=raw->raw.size();--selectedRawPackets;
        }
        reader->selectedRaw.clear();
    }
    localNs=localRecovery.nsecsElapsed();
    HistoryTargetRecoveryResult result;result.targetNs=target;
    result.streamBoundaries=resumedStreamBoundaries;
    for(auto it=lastFrames.cbegin();it!=lastFrames.cend();++it)result.lastFrameTimes.insert(it.key(),QString::number(it.value()));
    QElapsedTimer checkpointTimer;checkpointTimer.start();
    QStringList scopeIds;for(const auto& definition:decodePlan.definitions)scopeIds.append(definition.id);
    const QString checkpointScope=QString::fromUtf8(QJsonDocument(QJsonObject{{"ids",QJsonArray::fromStringList(scopeIds)}}).toJson(QJsonDocument::Compact));
    qint64 checkpointRows=0,checkpointBytes=0;
    phase("recovery_query_checkpoint_format");for(auto& point:checkpointPoints) {
        QJsonObject contextJson;
        for(auto context=point.contexts.begin();context!=point.contexts.end();++context) {
            QJsonArray values;
            for(int i=0;i<all.size();++i)if(context->contains(i)) {
                values.append(checkpointValue(all[i].id,context->value(i)));++checkpointRows;
            }
            contextJson.insert(context.key(),QJsonObject{{"values",values}});
        }
        HistoryTargetDecoderCheckpoint checkpoint;
        checkpoint.recordFile=point.file;checkpoint.session=point.session;
        checkpoint.sequence=point.sequence;checkpoint.receiveNs=point.receiveNs;checkpoint.scope=checkpointScope;
        checkpoint.checkpoint={{"scope_kind","prior_state"},{"scope_ids",QJsonArray::fromStringList(decodePlan.warmupIds)},
            {"contexts",contextJson}};
        checkpointBytes+=QJsonDocument(checkpoint.checkpoint).toJson(QJsonDocument::Compact).size();
        result.decoderCheckpoints.append(std::move(checkpoint));
    }
    const qint64 checkpointNs=checkpointTimer.nsecsElapsed();
    phase("recovery_result_state");for(auto it=currentContext.begin();it!=currentContext.end();++it) {
        auto& context=*contexts.at(it.value());
        const auto separator=it.value().indexOf(QChar(31));const auto session=it.value().left(separator);
        auto newest=context.latest.cend();for(auto value=context.latest.cbegin();value!=context.latest.cend();++value)
            if(newest==context.latest.cend()||earlier(*newest,value.value()))newest=value;
        QString boundaryValue=session+QChar(31)+"NO_DECODED_FRAME";
        if(newest!=context.latest.cend())boundaryValue=session+QChar(31)+QString::number(newest->segment);
        else if(result.streamBoundaries.value(it.key()).toString().startsWith(session+QChar(31)))boundaryValue=result.streamBoundaries.value(it.key()).toString();
        result.streamBoundaries.insert(it.key(),boundaryValue);
        result.lastFrameTimes.insert(it.key(),QString::number(lastFrames.value(it.key())));
        for(auto observation=context.latest.begin();observation!=context.latest.end();++observation) {
            const auto valid=context.valid.constFind(observation.key());
            observation->value.hasValidSample=valid!=context.valid.cend();
            observation->value.lastValidSampleTimestampNs=valid==context.valid.cend()?0:valid->receiveNs;
            // Stored availability is independent of final-valid history. A
            // valid raw update followed by an invalid engineering formula
            // can be Applicable while never having a final-valid sample.
            if(context.actualApplicable.contains(observation.key()))
                observation->value.applicability=TelemetryApplicability::Applicable;
            result.observations.append(observation.value());
            if(valid!=context.valid.cend()&&observation->value.quality!=DataQuality::Valid)result.priorValidObservations.append(*valid);
        }
    }
    phase("recovery_full_checkpoint_format");QJsonArray checkpointContexts;
    for(const auto& item:contexts) {
        const auto& context=*item.second;QJsonArray recursiveRuntime,localRuntime,latest,priorValid,applicable;
        QJsonArray runtime;
        if(context.recursive)for(int index=0;index<all.size();++index) {
            const auto& value=context.recursive->store.runtimeValue(index);if(value.updateSequence)recursiveRuntime.append(completeRuntimeValue(all[index].id,value));
        }
        if(context.local)for(int index=0;index<all.size();++index) {
            const auto& value=context.local->store.runtimeValue(index);if(value.updateSequence)localRuntime.append(completeRuntimeValue(all[index].id,value));
        }
        for(const auto& value:recursiveRuntime)runtime.append(value);
        for(const auto& value:localRuntime)runtime.append(value);
        for(auto value=context.latest.cbegin();value!=context.latest.cend();++value)
            latest.append(completeObservation(all[value.key()],value.value()));
        for(auto value=context.valid.cbegin();value!=context.valid.cend();++value)
            priorValid.append(completeObservation(all[value.key()],value.value()));
        for(int index:context.actualApplicable)applicable.append(all[index].id);
        checkpointContexts.append(QJsonObject{{"record_file",context.recordFile},{"session",context.session},{"domain",context.domain},
            {"runtime",runtime},{"latest",latest},
            {"prior_valid",priorValid},{"actual_applicable",applicable}});
    }
    QJsonObject fileCursors;
    for(const auto& boundValue:request.fixedBounds) {
        const auto bound=boundValue.toObject();const QString file=bound.value("record_file").toString();
        fileCursors.insert(file,QJsonObject{{"session",bound.value("session")},
            {"sequence",QString::number(fileLastSequence.value(file))},{"receive_ns",QString::number(fileLastReceive.value(file))}});
    }
    QJsonObject currentContexts;for(auto it=currentContext.cbegin();it!=currentContext.cend();++it)currentContexts.insert(it.key(),it.value());
    result.fullStateCheckpoint={{"checkpoint_version",1},{"time_basis","receive"},{"target_ns",QString::number(target)},
        {"decoder_version",HistoryQuery::cacheDecoderVersion()},
        {"decoder_fingerprint",request.currentProtocol->decodeFingerprint(request.protocolGeneration)},
        {"target_fixed_bounds",request.fixedBounds},{"file_cursors",fileCursors},{"current_contexts",currentContexts},
        {"stream_boundaries",result.streamBoundaries},{"last_frame_times",result.lastFrameTimes},{"contexts",checkpointContexts}};
    for(const auto& observation:result.priorValidObservations)
        result.priorValidCheckpoint.append(completeObservation(all[observation.definitionIndex],observation));
    quint64 fields=0,formulas=0,extractions=0,sharedLayouts=0;
    qint64 rawPacketsRead=0,indexHits=0,indexLoadNs=0,indexWriteNs=0,indexRows=0,indexDescriptors=0;
    quint64 descriptorSerializations=0,workerDescriptorHits=0,decoderDescriptorHits=0;
    QJsonArray indexFiles;
    Timing prepareTiming,selectionTiming,conditionTiming,recordsTiming,decoderObjectsTiming,diagnosticTiming,sourceReadTiming;
    for(const auto& reader:readers) {
        mergeTiming(sourceReadTiming,reader->rawReads);rawPacketsRead+=reader->rawPacketsRead;
        readerBatchHighWaterPackets=qMax<qint64>(readerBatchHighWaterPackets,reader->batch.size());
        const auto& index=*reader->routeIndex;indexHits+=index.hit?1:0;
        indexLoadNs+=index.loadNs;indexWriteNs+=index.writeNs;indexDescriptors+=index.descriptors.size();
        if(!index.hit)indexRows+=index.packets.size();
        descriptorSerializations+=index.descriptorSerializations();workerDescriptorHits+=index.descriptorWorkerHits();
        indexFiles.append(QJsonObject{{"session",reader->session},{"hit",index.hit},{"path",index.filePath()},
            {"rebuild_reason",index.rebuildReason},{"physical_prefix_rows",QString::number(index.packets.size())},
            {"descriptor_count",index.descriptors.size()},{"load_ms",double(index.loadNs)/1000000.0},
            {"write_ms",double(index.writeNs)/1000000.0},{"bytes",QString::number(QFileInfo(index.filePath()).size())}});
    }
    for(const auto& context:contexts) {
        const auto profile=context.second->decoder.workProfile();fields+=profile.fieldExtractions;extractions+=profile.preparedExtractions;
        sharedLayouts+=profile.sharedPreparedLayouts;
        decoderDescriptorHits+=profile.descriptorCacheHits;
        mergeTiming(prepareTiming,profile.prepare);mergeTiming(selectionTiming,profile.routeSelection);
        mergeTiming(conditionTiming,profile.conditions);mergeTiming(recordsTiming,profile.preparedRecords);
        mergeTiming(decoderObjectsTiming,profile.temporaryObjects);mergeTiming(diagnosticTiming,profile.diagnostics);
        if(context.second->recursive)formulas+=context.second->recursive->manager.formulaEvaluationCount();
        if(context.second->local)formulas+=context.second->local->manager.formulaEvaluationCount();
    }
    phase("recovery_result_diagnostics");result.diagnostics={{"classification",plan.diagnostics()},{"light_route_packets",QString::number(routePackets)},
        {"physical_packets_considered",QString::number(packets)},{"raw_packets_read",QString::number(rawPacketsRead)},
        {"route_index_hit_files",QString::number(indexHits)},{"route_index_files",indexFiles},
        {"route_index_reused_logical_frames",QString::number(indexedLogicalFrames)},
        {"route_index_load_ms",double(indexLoadNs)/1000000.0},{"route_index_write_ms",double(indexWriteNs)/1000000.0},
        {"route_index_rows_written",QString::number(indexRows)},{"route_index_dictionary_rows",QString::number(indexDescriptors)},
        {"route_index_descriptor_serializations",QString::number(descriptorSerializations)},
        {"route_index_worker_descriptor_hits",QString::number(workerDescriptorHits)},
        {"decoder_descriptor_cache_hits",QString::number(decoderDescriptorHits)},
        {"route_index_proof","Actual per-sequence payload routing outcomes; all condition resolution reads only that payload and fixed protocol definitions. No APID-only or historical Store routing inference."},
        {"routed_logical_frames",QString::number(logicalFrames)},{"full_decoded_packets","0"},
        {"packets_with_selected_extraction",QString::number(fullyDecodedPackets.size())},
        {"field_extractions",QString::number(fields)},{"formula_executions",QString::number(formulas)},
        {"prepared_field_passes",QString::number(extractions)},{"local_selected_frames",QString::number(selectedPackets)},
        {"necessary_recursive_range",ranges},{"conservative_dependency_count",recursiveIndices.size()},
        {"direct_local_count",localIndices.size()},{"retained_raw_peak_bytes",QString::number(retainedBytes)},
        {"retained_prepared_frames",0},{"selected_raw_high_water_packets",QString::number(selectedRawHighWaterPackets)},
        {"reader_batch_high_water_packets",QString::number(readerBatchHighWaterPackets)},
        {"decoder_checkpoint_scope_count",warmupIndices.size()},{"checkpoint_extra_local_ids",localWarmup.size()},
        {"decoder_checkpoint_count",result.decoderCheckpoints.size()},{"decoder_checkpoint_runtime_rows",QString::number(checkpointRows)},
        {"decoder_checkpoint_json_bytes",QString::number(checkpointBytes)},{"decoder_checkpoint_ms",double(checkpointNs)/1000000.0},
        {"existing_checkpoint_consumed",!priorCheckpoint.isEmpty()},{"existing_checkpoint_policy","Only versioned replay target checkpoints with matching protocol identity, frozen bounds, stream/runtime state, and final-valid observation identity are consumed; legacy query checkpoints remain non-seeding."},
        {"prior_checkpoint_target_ns",priorCheckpoint.value("target_ns")},{"recovery_seed_time_ns",priorCheckpoint.value("target_ns")},
        {"recovery_seed_file_cursors",priorCheckpoint.value("file_cursors")},
        {"state_runtime_copies",QString::number(copies)},{"cache_copy_rows","0"},{"format_rows",QString::number(checkpointRows)},{"write_rows","0"},
        {"route_scan_with_conservative_ms",double(routeNs)/1000000.0},{"conservative_compute_ms",double(conservativeNs)/1000000.0},
        {"route_phase_timing",QJsonObject{
            {"raw_batch_read",timingJson(sourceReadTiming,"actual raw SQL batch/single reads including first batch; selected reads nest in conservative compute on route-index hits")},
            {"outer_identification",timingJson(datagramProfile.outerIdentification,"exclusive outer form selection, excludes logical slice and callbacks")},
            {"logical_slice_construction",timingJson(datagramProfile.slices,"exclusive QByteArray logical slice construction")},
            {"route_callback",timingJson(datagramProfile.callbacks,"inclusive prepare, conservative compute and descriptor interning; do not add nested phases")},
            {"prepare_history_packet",timingJson(prepareTiming,"inclusive decoder prepare; sum of its exclusive subphases")},
            {"canonical_fallback_selection",timingJson(selectionTiming,"exclusive decoder prepare remainder, excludes conditions, layout, diagnostics and view allocation")},
            {"condition_evaluation",timingJson(conditionTiming,"exclusive nonempty packet and field conditions; empty conditions are not executed")},
            {"prepared_record_layout",timingJson(recordsTiming,"exclusive prepared records and applicability; condition evaluation excluded")},
            {"decoder_temporary_objects",timingJson(decoderObjectsTiming,"exclusive prepared view allocation and initialization")},
            {"route_diagnostics",timingJson(diagnosticTiming,"exclusive route trace value construction")},
            {"descriptor_capture",timingJson(descriptorCapture,"exclusive typed route descriptor capture; immutable outcome reuse after actual payload conditions")},
            {"route_index_intern",timingJson(indexIntern,"exclusive route dictionary interning; binary serialization only once per worker-local immutable outcome, not per packet")},
            {"recovery_temporary_objects",timingJson(temporaryObjects,"exclusive packet, Frame and observation identity copies")},
            {"conservative_dependency_compute",timingJson(conservativeTiming,"inclusive selected raw load/indexed view, extraction, manager and capture; nested in route callback on misses or indexed metadata traversal on hits")},
            {"manager_apply",timingJson(managerApply,"inclusive store apply, formula evaluation and effective batch construction; also includes local recovery")},
            {"observation_capture",timingJson(stateCapture,"exclusive final runtime observation copies; also includes local recovery")}}},
        {"shared_prepared_layout_calls",QString::number(sharedLayouts)},
        {"retained_raw_bytes_scope","High-water estimate for selected local packet payloads retained through target/checkpoint recovery plus one active prepared view; no prefix-wide prepared frames or raw payloads are retained. Not a process RSS peak."},
        {"source_batch_read_ms",double(sourceReadNs)/1000000.0},{"local_recovery_ms",double(localNs)/1000000.0},
        {"end_to_end_ms",double(wall.nsecsElapsed())/1000000.0},{"complete_state_ready",true},
        {"conservative_policy","B/C/D plus engineering dependency closure evaluated at real forward triggers; proven packet-local A is selected backwards from actual route candidates and decoded only while latest/last-valid state remains unresolved; matching complete checkpoints seed only their validated prefix"},
        {"full_decode_definition","Unprojected decodePacket calls emitting all route outputs; prototype invokes prepared subset extraction instead. Actual field/formula work is counted separately."},
        {"read_contract","Route miss: one original batch read and actual route preparation per logical input. Route hit: physical metadata supplies boundaries; packet-local candidates load original payloads on demand and retain only selected samples needed through target/checkpoint restoration. Exact target state remains separate."}};
    check(request,cancel);return result;
}
