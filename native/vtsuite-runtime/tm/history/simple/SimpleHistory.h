#pragma once
#include "Observation.h"
#include "history/HistoryRecordReader.h"
#include "history/HistoryQuery.h"
#include "history/HistoryIndexedResult.h"
#include "history/HistoryPlotDataReader.h"

namespace VtmHistory::SimpleHistory {
enum class Candidate { Production, Raw, SQLite };
// Diagnostic executable only. The GUI exposes no backend selector.
void setDiagnosticCandidate(Candidate);
Candidate candidate();
// Bind the current in-process protocol object for a reused manifest context.
void bindProtocolContext(const std::shared_ptr<HistoryCurrentProtocol>&,quint64 generation);
QString observationFile(const QString& root,const QString& session,const QString& fingerprint);
QString rowObservationFile(const QString& root, const QString& session, const QString& fingerprint);
std::unique_ptr<ObservationStore> openObservationFile(const QString& path, bool writable);
QVector<Variable> variables(const QVector<TelemetryDefinition>&);
struct DecodeStats {qint64 packets=0,metadataPackets=0,metadataPrefixSkipped=0,rawPayloadBytes=0,logicalFrames=0,failedFrames=0,observations=0,observationsMaterialized=0,warmupPackets=0,readNs=0,decodeNs=0,configurationNs=0,totalNs=0,fieldExtractions=0;int definitionCount=0,decodeDefinitionCount=0,requestedCount=0;};
TelemetryBatch recordableWireBatch(const TelemetryBatch& batch,const QVector<TelemetryDefinition>& definitions,
    const QHash<QString,qint64>& variableKeys);
struct RawWireStreamState {
    QString source,channel,epoch;
    qint64 lastTimeNs=std::numeric_limits<qint64>::min(),lastSequence=0;
    bool hasPacket=false;
};
struct RawWireChannelClockState {
    QString channel;
    qint64 lastTimeNs=std::numeric_limits<qint64>::min();
    quint64 timeSegment=0;
    bool hasPacket=false;
};
struct RawWireRecoveryContext;
struct RawWireReplayState {
    QString recordFile,session,decodeFingerprint,protocolIdentity;
    quint64 protocolGeneration=0,batchSequence=0;
    qint64 cursor=0,upperSequence=0;
    bool receiveMonotonic=true,complete=false;
    QVector<RawWireStreamState> streams;
    QVector<RawWireChannelClockState> channelClocks;
    std::shared_ptr<RawWireRecoveryContext> recoveryContext;
};
struct RawWirePacketReplay {
    RawHistoryPacket packet;
    TelemetryRecordToken token;
    QString epoch,physicalChannel;
    QVector<TelemetryBatch> frames;
    QVector<TelemetryFrameRejection> failures;
    qint64 udpTimeSegment=0;
    bool warmupOnly=false,malformedEnvelope=false;
};
struct RawWireReplayStats {
    qint64 upperSequence=0,cursor=0,packets=0,logicalFrames=0,decodedFrames=0;
    qint64 rejectedFrames=0,rawPayloadBytes=0;
    bool complete=false;
    QString error;
};
using RawWirePacketVisitor=std::function<bool(const RawWirePacketReplay&)>;
using RawWireRecoveryProgress=std::function<void(qint64,qint64)>;
// Reads only a caller-frozen raw sequence fence. The visitor receives wire
// batches before TelemetryManager/formula processing, plus sibling-frame
// rejection details, so a single recorder worker can advance its existing
// formula context. `continuation` pins plan/decoder/domain cursor state for
// bounded `cursor + 1` extensions. No observation store is written here.
RawWireReplayStats visitRawWireRange(const QString& record,const QString& session,
    const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation,
    const QString& expectedFingerprint,qint64 firstSequence,qint64 outputFromSequence,
    qint64 rawCommittedUpper,const std::atomic_bool& cancel,
    const RawWirePacketVisitor& visitor,const RawWireRecoveryProgress& progress={},
    RawWireReplayState* continuation=nullptr);
using ReplayProgress=std::function<void(const QJsonObject&)>;
QJsonObject restoreReplayState(const HistoryQueryRequest&,const QString& descriptor,const std::atomic_bool&,
    std::shared_ptr<ReplayDecodeState>* stateOut,const ReplayProgress& progress={});
// Streams the existing product decoder; no legacy cache or sample materialization.
DecodeStats decodeRaw(const QString& record,const QString& session,
    const std::shared_ptr<HistoryCurrentProtocol>& protocol,quint64 generation,
    const QStringList& ids,qint64 fromNs,qint64 toNs,qint64 upper,
    const std::atomic_bool& cancel,
    const std::function<bool(const Observation&,const Variable&,const Domain&)>& visitor,
    const std::function<void(qint64)>& progress={},qint64 afterSequence=0,
    const ReplayDecodeState* replaySeed=nullptr,ReplayDecodeState* replayStateOut=nullptr,
    std::optional<Range> outputRange={});
QJsonObject run(const HistoryQueryRequest&,const QString& descriptor,const std::atomic_bool&,
    const std::function<void(qint64)>& progress={},
    const std::function<void(const QJsonObject&)>& diagnostics={},
    const std::function<void(const QString&)>& resultReady={},
    const HistoryQuery::ImagePlotDataReady& imageReady={},ReplayDecodeState* replayState=nullptr,
    const std::function<void(const QJsonObject&)>& firstPageReady={});
bool isSimple(const QJsonObject&);
QJsonObject manifest(const QString&);
QJsonObject writeDescriptor(const QString&,const QJsonObject&);
void visit(const QJsonObject&,const QStringList&,const std::atomic_bool&,
    const std::function<bool(const Observation&,const Variable&,const Domain&,const QJsonObject&)>&,
    std::optional<qint64> from={},std::optional<qint64> to={},
    const std::function<void(qint64)>& progress={},DecodeStats* rawStats=nullptr,
    HistoryPlotReadTimings* plotTimings=nullptr);
QJsonObject sampleJson(const Observation&,const Variable&,const Domain&,const QJsonObject& source);
HistoryIndexedResult::TypedSample typedSample(const Observation&,const Variable&,const Domain&,const QJsonObject& source);
HistoryIndexedResult::ViewportPage viewportPage(const QJsonObject& manifest,std::shared_ptr<void> sourceOwner,
    const QStringList& ids,qint64 fromNs,qint64 toNs,const HistoryIndexedResult::ViewportFrameCursor& after,
    int pageSize,const std::atomic_bool& cancel);
QJsonArray samplePage(const QString&,qint64 after,int limit);
struct SecondWindowPage { QJsonArray rows; QString nextCursor; };
SecondWindowPage secondWindowPage(const QJsonObject& frozenManifest, const QStringList& ids,
    qint64 fromNs, qint64 toNs, const QString& afterCursor, int limit, const std::atomic_bool& cancel);
QJsonArray page(const QString&,qint64 after,int limit);
void forEachRow(const QString&,const std::function<bool(const QJsonObject&)>&,const std::atomic_bool* cancel=nullptr);
qint64 setSampling(const QString&,const QString&,const std::atomic_bool&);
std::shared_ptr<const VtmPlot::PlotDataSet> plot(const std::shared_ptr<const HistoryQueryDataHandle>&,
    const HistoryPlotWindowRequest&,const std::atomic_bool&,HistoryPlotReadTimings* timings=nullptr,
    const std::function<void(qint64)>& progress={});
std::shared_ptr<const VtmPlot::PlotDataSet> nearest(const std::shared_ptr<const HistoryQueryDataHandle>&,
    const QStringList&,qint64 target,quint64 generation,const std::atomic_bool&,
    HistoryPlotReadTimings* timings=nullptr,bool includeReferenceNeighbors=false);
QJsonArray recordingBounds(const HistoryQueryRequest&);
}
