#pragma once
#include <QJsonObject>
#include <QJsonArray>
#include <QStringList>
#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include "HistoryCurrentProtocol.h"
// Raw queries retain every observation. Replay state preparation may index
// minute-final observations before the target minute, whose samples stay full.
enum class HistoryImageQueryStrategy { Stable, RawPacketsExperimental };
enum class HistoryIndexProjection { RawSamples, ReplayState, ReplayRawWindow };
class HistoryDecodePlan;
namespace VtmPlot { struct PlotDataSet; }
// Worker-owned immutable configuration reuse. It contains no runtime Store or
// mutable formula state; callers publish only a successfully built plan.
struct HistoryQueryPlanCache {
    QString fingerprint;
    quint64 protocolGeneration=0;
    QStringList requestedIds;
    std::shared_ptr<const HistoryDecodePlan> plan;
};
struct HistoryQueryRequest {
    HistoryImageQueryStrategy imageQueryStrategy=HistoryImageQueryStrategy::Stable;
    QString root;
    QString observationRoot; // Empty uses root, matching recording; overrides keep raw inputs read-only.
    std::shared_ptr<void> resultOwner; // Lifetime of the small query membership descriptor.
    QString recordFile; // Optional single newly stopped recording to prepare.
    QString liveRecordingSession; // Captured by the workspace; missing observations wait for stop.
    std::shared_ptr<HistoryCurrentProtocol> currentProtocol;
    quint64 protocolGeneration = 0;
    QStringList ids;
    // Replay only needs runtime state for the telemetry it displays; an empty
    // list keeps the historical all-telemetry recovery.
    QStringList stateIds;
    qint64 fromNs=0, toNs=0;
    std::optional<qint64> initialReplayNs; // Suggested first replay position; never changes query/export boundaries.
    qint64 maxSamples=500000000;
    QString timeBasis = QStringLiteral("receive");
    bool allTelemetry = false;
    bool prepareOnly = false;
    bool samplesOnly = false;
    bool requireSampleCount = true;
    bool requireRuntimePayload = false; // Internal replay; ordinary result keys/coverage stay valid.
    HistoryIndexProjection indexProjection = HistoryIndexProjection::RawSamples;
    bool useFixedBounds = false;
    bool columnarCache = true; // Retired legacy diagnostic field; the formal path ignores it.
    int plotPixelWidth = 1200; // Actual panel request can override this in the plot provider.
    int firstPageSize = 100; // Used when the caller subscribes to early table rows.
    QJsonArray fixedBounds; // Frozen recording membership and sequence upper limits.
    std::shared_ptr<HistoryQueryPlanCache> replayPlanCache; // Created per replay worker, never shared between concurrent sessions.
};
struct HistoryRawImageResult {
    std::shared_ptr<const VtmPlot::PlotDataSet> data;
    QJsonObject metadata;
};
class HistoryQuery {
public:
    using ImagePlotDataReady=std::function<void(std::shared_ptr<const VtmPlot::PlotDataSet>,const QJsonObject&)>;
    // Explicit experiment: no sample SQLite materialization, never selected by the stable path.
    static HistoryRawImageResult runRawImage(const HistoryQueryRequest&,const std::atomic_bool&,
        std::function<void(const QJsonObject&)> diagnosticProgress = {},
        const QString& resultFile = {}, ImagePlotDataReady imageReady = {});
    static void forEachRawImageSample(const HistoryRawImageResult&,
        const std::function<bool(const QJsonObject&)>& visitor);
    static QString cacheDecoderVersion();
    static int cacheSamplePayloadVersion();
    static QJsonArray captureRecordingBounds(const HistoryQueryRequest& request,
                                             QJsonObject* locationDiagnostics = nullptr);
    // Runs only in the caller's background thread; independent of live stores.
    static QJsonObject run(const HistoryQueryRequest& request, const QString& resultFile,
                           const std::atomic_bool& cancel,
                           std::function<void(qint64)> progress = {},
                           std::function<void(const QJsonObject&)> firstPage = {},
                           std::function<void(const QJsonObject&)> diagnosticProgress = {},
                           HistoryQueryPlanCache* reusablePlan = nullptr,
                           std::function<void(const QString&)> resultLeaseReady = {},
                           ImagePlotDataReady imagePlotDataReady = {});
    static QJsonArray page(const QString& resultFile, qint64 afterRow, int limit=500);
    // Streams the fixed result cache in row order; it does not consult live values.
    static void forEachResultRow(const QString& resultFile,
                                 const std::function<bool(const QJsonObject&)>& visitor);
    static QJsonObject rawPacket(const QString& root, const QString& session, qint64 sequence,
                                const QString& recordFile = {});
    static bool hasPackets(const QString& root, qint64 fromNs, qint64 toNs);
    static void exportCsv(const QString& resultFile, const QString& directory,
                          const QJsonObject& metadata, const std::atomic_bool& cancel);
};
