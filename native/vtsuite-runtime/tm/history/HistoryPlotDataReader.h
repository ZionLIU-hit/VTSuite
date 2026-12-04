#pragma once
#include "HistoryIndexedResult.h"
#include "plot/PlotDataSet.h"
#include <memory>
class QSqlDatabase;

struct HistoryQueryDataHandle {
    QString resultFile,timeBasis,queryLockRoot;
    QStringList telemetryIds;
    qint64 fromNs=0,toNs=0;
    quint64 protocolGeneration=0;
    QJsonObject manifest;
    std::shared_ptr<void> owner;
    std::shared_ptr<void> cacheLease;
    bool readSourcesDirectly=false;
    bool queryLockHeld=false;
};
struct HistoryPlotReadTimings {
    qint64 continuityGapScanMs=0;
    qint64 gapWindowBuildMs=0,gapPrefixRows=0,gapWindowRows=0,gapPredecessorRows=0,gapSuccessorRows=0;
    qint64 typedSampleReadAndConversionMs=0;
    qint64 typedSampleWorkerWallMs=0,typedSampleDispatchMs=0,typedSampleJoinWaitMs=0;
    qint64 sampleOrderingMs=0,sampleOrderDispatchMs=0,sampleOrderJoinWaitMs=0,sampleOrderWorkerWallMs=0;
    qint64 typedConnectionOpenMs=0,typedSqlStatementExecMs=0,typedSqlRowReadAndVisitMs=0;
    qint64 typedReadSources=0,typedReadRows=0;
    // Windowed production plot stages. Store driver/decode and the visitor/M4
    // callback use sampled estimates from RowObservationStore::visit; the
    // enclosing store-visit duration remains the exact wall time.
    qint64 windowStoreOpenNs=0,windowStoreVisitNs=0,windowStoreRows=0;
    qint64 windowSqlDriverResidualNs=0,windowTypedRowDecodeSampledNs=0;
    qint64 windowPlotVisitorSampledNs=0,windowStoreVisitorSampledNs=0,windowVisitorTimingSamples=0;
    qint64 windowReducerFinishNs=0,windowOutputOrderNs=0;
    qint64 windowLodReadNs=0,windowLodRows=0,windowLodFallbackRows=0,windowLodTailRows=0;
    qint64 windowLodCandidateConsumeNs=0,windowLodUnavailableSources=0;
    qint64 plotSnapshotReadMs=0,plotSnapshotSqlReadMs=0,plotSnapshotDecompressMs=0;
    qint64 plotSnapshotRestoreMs=0,plotSnapshotBytes=0;
    bool plotSnapshotCacheHit=false;
    qint64 gapCatalogHits=0;
    bool queryWindowGapEvidenceUsed=false,gapEvidenceComplete=false;
    bool windowGapCacheHit=false;
    bool fullFileGapCacheHit=false;
    qint64 windowInputSamples=0,windowOutputSamples=0,windowSummaryHits=0,windowSummaryMisses=0;
    qint64 windowBoundarySamples=0,windowAggregateMs=0,windowSummaryReadMs=0,windowSummaryWriteMs=0,windowRepresentativeReadMs=0;
    qint64 windowSummarySqlReadMs=0,windowSummaryDeserializeMs=0,windowSummarySelectMs=0,windowSummaryHydrateMs=0;
    qint64 windowSummaryPayloadBytes=0,windowSummaryWriteBytes=0,windowSummaryRefinementRows=0;
    qint64 windowSummaryBlocksBuilt=0,windowSummaryBlocksRead=0,windowRepresentativeReads=0;
    qint64 stateEventBlocksRead=0,stateEventsRead=0,stateFineRollupsRead=0,stateCoarseRollupsRead=0;
    qint64 stateTailRowsRead=0,stateTailReadNs=0;
    qint64 stateExactObservationBlocksRead=0,stateExactObservationBytesRead=0;
    qint64 stateIndexSqlReadNs=0,stateIndexReaderElapsedNs=0;
    qint64 stateCountSummaryParts=0,stateCountEdgeWindows=0,stateCountTailSequences=0;
    qint64 stateFineRollupMetadataRowsRead=0,stateCoarseRollupSqlNs=0,stateFineRollupSqlNs=0;
    qint64 stateFineRollupMetadataSqlNs=0,stateFineRollupPayloadSqlNs=0;
    qint64 stateBoundaryScanSqlNs=0,stateEventDirectorySqlNs=0,stateEventPayloadSqlNs=0;
    qint64 stateValidationSqlNs=0,stateCoverageSqlNs=0,stateDomainHydrationSqlNs=0,stateSnapshotSqlNs=0;
    qint64 stateIndexCompleteGroups=0,stateIndexFallbackGroups=0;
    qint64 plottedStateEvents=0,plottedStateActivitySamples=0;
    qint64 hoverExactReadMs=0,hoverExactRows=0;
    bool windowSummaryCoverageComplete=false;
    QHash<QString,qint64> sourceInputSamples;
    qint64 rawPacketsRead=0,rawLogicalFrames=0,rawFailedFrames=0,rawWarmupPackets=0,rawFieldExtractions=0;
    qint64 rawReadNs=0,rawDecodeNs=0,rawConfigurationNs=0;
    qint64 validInputSamples=0,invalidInputSamples=0;
};
struct HistoryPlotPanelWindowRequest {
    QString panelId;
    QStringList ids;
    qint64 fromNs=0,toNs=0;
    bool hasTimeRange=false;
    int pixelWidth=1200;
    VtmPlot::Type plotType=VtmPlot::Type::Time;
    QHash<QString,QString> valueModes;
    bool preserveContinuity=true;
    bool preserveTransitions=false;
    QHash<QString,bool> transitionModes; // Per-series stairs; empty uses panel policy.
};
struct HistoryPlotWindowRequest {
    QStringList ids;
    qint64 fromNs=0,toNs=0;
    int pixelWidth=1200;
    QString valueMode=QStringLiteral("decoded");
    VtmPlot::Type plotType=VtmPlot::Type::Time;
    quint64 requestGeneration=0;
    bool preserveContinuity=true;
    bool preserveTransitions=false;
    QVector<HistoryPlotPanelWindowRequest> panels;
};
struct HistoryPlotGapObservation {
    qint64 sequence=0,receiveNs=0;
    QString source,channel;
};
struct HistoryPlotGapTimings {
    qint64 calibrationMs=0,windowProcessMs=0,predecessorMs=0,successorMs=0;
    qint64 prefixRows=0,windowRows=0,predecessorRows=0,successorRows=0;
    bool fullFileCacheHit=false,windowCacheHit=false;
};
// Optional cache publication of already complete gap evidence. The recorded
// file identity is rechecked before publication; no query data is deferred.
struct HistoryPlotGapProof {
    QString recordFile,session;
    qint64 upperSequence=0,fromNs=0,toNs=0,sourceSize=0,sourceModified=0;
    QJsonArray gaps;
    bool fullFile=false;
};
class HistoryPlotGapAccumulator {
public:
    explicit HistoryPlotGapAccumulator(QString session);
    void observe(qint64 receiveNs,const QString& source,const QString& channel);
    bool streamCalibrated(const QString& source,const QString& channel) const;
    void setLastObservation(qint64 receiveNs,const QString& source,const QString& channel);
    QJsonArray finish();
private:
    struct State;
    std::shared_ptr<State> state_;
};
// A completed immutable membership handle is shared by table, Plot and Report.
class HistoryPlotDataReader {
public:
    static std::shared_ptr<const HistoryQueryDataHandle> open(
        const QString& resultFile,std::shared_ptr<void> owner={},quint64 protocolGeneration=0,
        bool queryLockHeld=false,const QString& queryLockRoot={});
    // Builds a transient plot view directly from the already completed source
    // sample indexes. The indexed result manifest may still be assembled for
    // table/export use while the caller starts rendering this exact dataset.
    static std::shared_ptr<const HistoryQueryDataHandle> openManifest(
        const QString& resultFile,const QJsonObject& manifest,std::shared_ptr<void> owner={},
        bool queryLockHeld=false,const QString& queryLockRoot={});
    static std::shared_ptr<const VtmPlot::PlotDataSet> read(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,
        const QStringList& subset,const std::atomic_bool& cancel,
        HistoryPlotReadTimings* timings=nullptr);
    // Reads only the observations needed for the requested view. Numeric time
    // panels are reduced while TypedSample rows stream from the sample store;
    // state and XY/XYZ preserve their event/pairing semantics.
    static std::shared_ptr<const VtmPlot::PlotDataSet> readWindow(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,
        const HistoryPlotWindowRequest& request,const std::atomic_bool& cancel,
        HistoryPlotReadTimings* timings=nullptr);
    static std::shared_ptr<const VtmPlot::PlotDataSet> fromWindowSamples(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,
        const HistoryPlotWindowRequest& request,
        const QHash<QString,QVector<HistoryIndexedResult::TypedSample>>& samples,
        const QVector<VtmPlot::TimeGap>& gaps,const std::atomic_bool& cancel,
        HistoryPlotReadTimings* timings=nullptr);
    static std::shared_ptr<const VtmPlot::PlotDataSet> readNearestWindow(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,const QStringList& ids,
        qint64 targetNs,quint64 requestGeneration,const QVector<VtmPlot::TimeGap>& knownGaps,
        const std::atomic_bool& cancel,HistoryPlotReadTimings* timings=nullptr);
    static std::shared_ptr<const VtmPlot::PlotDataSet> readReferenceWindow(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,const QStringList& ids,
        qint64 targetNs,quint64 requestGeneration,const std::atomic_bool& cancel,
        HistoryPlotReadTimings* timings=nullptr);
    static QString windowRequestKey(const HistoryPlotWindowRequest& request);
    static bool persistPlotDataSnapshot(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,
        const VtmPlot::PlotDataSet& data,const std::atomic_bool& cancel,
        qint64* elapsedMs=nullptr,qint64* storedBytes=nullptr,QString* failureReason=nullptr);
    static void appendSamples(VtmPlot::PlotDataSet& data,
                              QVector<TelemetryPlotSample>&& samples,
                              const std::atomic_bool& cancel);
    static void finalizeSampleOrder(VtmPlot::PlotDataSet& data,
                                    const std::atomic_bool& cancel,
                                    qint64* elapsedMs=nullptr);
    static std::shared_ptr<const VtmPlot::PlotDataSet> cachedPlotData(
        const std::shared_ptr<const HistoryQueryDataHandle>& handle,const QStringList& subset,
        quint64 protocolGeneration=0);
    static void rememberPlotData(const std::shared_ptr<const HistoryQueryDataHandle>& handle,
        const QStringList& subset,std::shared_ptr<const VtmPlot::PlotDataSet> data,
        quint64 protocolGeneration=0);
    static void publishContinuityGaps(QSqlDatabase& catalog,const QString& recordFile,
        const QString& session,qint64 upperSequence,const QJsonArray& gaps);
    static QJsonArray gapsForWindow(const QString& recordFile,const QString& session,
        qint64 upperSequence,const QVector<HistoryPlotGapObservation>& observations,
        qint64 fromNs,qint64 toNs,const std::atomic_bool& cancel,bool* complete,
        HistoryPlotGapTimings* timings=nullptr,QJsonArray* fullFileGaps=nullptr,
        bool queryLockHeld=false,bool observationsCoverWindow=false,
        QVector<HistoryPlotGapProof>* deferredProofs=nullptr);
    static void persistGapProofs(const QVector<HistoryPlotGapProof>& proofs,
        const std::atomic_bool& cancel,QSqlDatabase* lockedCatalog=nullptr);
    static bool queryWindowGapEvidenceMatches(const QJsonObject& manifest);
};
