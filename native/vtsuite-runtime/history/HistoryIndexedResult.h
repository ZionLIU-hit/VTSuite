#pragma once
#include <QJsonArray>
#include <QJsonObject>
#include <QString>
#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include "core/TelemetryTypes.h"
#include "history/simple/Observation.h"
#include <QSqlQuery>
#include <QStringList>
#include <QVector>
class QSqlDatabase;

// Immutable query membership references structured decoded sample stores.
// A session never duplicates raw-wide or per-sample JSON data.
namespace HistoryIndexedResult {
enum class Projection { Plot, Replay };
struct TypedSample {
    QString telemetryId;
    qint64 timeNs=0, receiveNs=0, sequence=0, segment=0;
    std::optional<qint64> productionNs;
    int logicalFrame=0,bitWidth=0;
    double engineeringValue=0;
    bool numericValid=false;
    DataQuality quality=DataQuality::Invalid;
    QString enumText, rawValue, rawHex, clockDomain,engineeringText;
    QString session, recordFile, source, channel;
    std::optional<int> runtimeApplicability, runtimeRawBitWidth;
    std::optional<bool> runtimeRawSigned;
    QByteArray sourceBytes;
    int observationOrdinal=0;
    std::optional<VtmHistory::Value> typedRaw,typedEngineering;
};
// A stable key for one logical wide-result row. Time alone is not an identity:
// separate sessions, packets and logical frames may share the same timestamp.
struct ViewportFrameCursor {
    qint64 timeNs=0;
    QString recordFile,session;
    qint64 sequence=0;
    int logicalFrame=0;
    QString source,channel,clockDomain;
    qint64 segment=0;
    bool valid=false;
};
struct ViewportFrame {
    ViewportFrameCursor cursor;
    QVector<TypedSample> samples;
};
struct ViewportPage {
    QVector<ViewportFrame> frames;
    ViewportFrameCursor nextCursor;
    qint64 samplesRead=0;
    bool hasMore=false;
};
struct TypedReadTimings {
    qint64 connectionOpenNs=0,statementExecNs=0,rowReadAndVisitNs=0;
    qint64 sources=0,rows=0;
};
struct SourceWindow {
    QString file,recordFile,session,timeBasis;
    qint64 upperSequence=0,fromNs=0,toNs=0;
    bool replayStateProjection=false;
};
struct LatestStreamBoundary {
    SourceWindow window;
    QString source,channel,clockDomain;
    qint64 timeNs=0,sequence=0,segment=0;
    int logicalFrame=0;
    bool indexed=false;
    bool rawBoundary=false;
    qint64 rawReceiveNs=0,rawSequence=0;
};
struct LatestSample {
    TypedSample sample;
    std::optional<qint64> lastValidReceiveNs;
};
struct LatestState {
    QVector<LatestSample> samples;
    QVector<LatestStreamBoundary> boundaries;
    QJsonObject diagnostics;
};
QJsonObject manifest(const QString& file);
QJsonObject resultSample(const TypedSample& sample,const QJsonObject& manifest);
QVector<SourceWindow> sourceWindows(const QString& file,qint64 fromNs,qint64 toNs);
// Prepare the per-variable route/time lookup indexes used by random replay
// restores. Call only from explicit replay interval preparation, never from a
// normal history query or the first interactive seek.
QJsonObject prepareLatestStateIndexes(const QJsonObject& manifest,qint64 fromNs,qint64 toNs,
    const std::atomic_bool& cancel,const std::function<void(const QJsonObject&)>& progress={});
// Prepare only the receive-time/source/channel/sequence metadata sidecar to
// each frozen recording's upper sequence. Packet payloads are never read.
QJsonObject preparePhysicalBoundaryIndexes(const QJsonArray& frozenBounds,
    const std::atomic_bool& cancel,const std::function<void(const QJsonObject&)>& progress={});
// Complete current state within an already-proven indexed prefix. No raw decode
// or protocol snapshots. Physical boundary indexes are rebuildable sidecars.
// Receive-axis raw boundaries prevent a new
// recording with no matching samples from inheriting the previous session.
LatestState readLatestState(const QString& file,qint64 fromNs,qint64 toNs,
    const QString& timeline,const QJsonArray& frozenBounds,const std::atomic_bool& cancel,
    const QStringList& subset={},QJsonArray* queryPlans=nullptr);
// At most first/last physical packet per frozen recording/source/channel in a
// receive-time window. Values remain in the shared sample index, never copied.
QVector<LatestStreamBoundary> readRawBoundaryEvents(const QJsonArray& frozenBounds,
    qint64 fromNs,qint64 toNs,const std::atomic_bool& cancel,QJsonObject* diagnostics=nullptr);
// Continuous playback already has a restored prefix. Read only the bounded
// window's physical metadata instead of building a whole-prefix sidecar.
QVector<LatestStreamBoundary> readRawWindowBoundaryEvents(const QJsonArray& frozenBounds,
    qint64 fromNs,qint64 toNs,const std::atomic_bool& cancel,QJsonObject* diagnostics=nullptr);
// Column order shared with Replay's bounded latest-value SQL reader. s=sample,
// f=frame. Plot omits physical HEX and source bytes while retaining stream identity.
QString typedColumns(Projection projection, bool runtimeColumns = true);
bool runtimePayloadColumns(QSqlDatabase& database,const QString& table = "sample");
// Range proof only; no full-file runtime completeness flag is inferred.
bool replayRuntimeCovered(const QJsonObject& manifest,qint64 fromNs,qint64 toNs,
                          const std::atomic_bool& cancel,bool includeState = false);
TypedSample typedSample(const QSqlQuery& query,const SourceWindow& source,Projection projection);
// Per-series time/sequence order; never constructs wide JSON or decodes raw packets.
void forEachTypedSample(const QString& file,const QStringList& subset,
    const std::atomic_bool& cancel,const std::function<bool(const TypedSample&)>& visitor,
    Projection projection=Projection::Plot,
    std::optional<qint64> fromNs={},std::optional<qint64> toNs={});
// Read the already completed sample sources without first publishing an indexed
// result file. The caller retains its immutable query manifest and ownership.
void forEachTypedSample(const QJsonObject& manifest,const QStringList& subset,
    const std::atomic_bool& cancel,const std::function<bool(const TypedSample&)>& visitor,
    Projection projection=Projection::Plot,
    std::optional<qint64> fromNs={},std::optional<qint64> toNs={});
// The caller's handle already pins all manifest sources. Keep that owner alive
// across a read task without creating another ledger lease in the worker.
void forEachTypedSample(const QJsonObject& manifest,std::shared_ptr<void> sourceOwner,
    const QStringList& subset,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,
    Projection projection=Projection::Plot,
    std::optional<qint64> fromNs={},std::optional<qint64> toNs={},
    TypedReadTimings* timings=nullptr);
// Reads a bounded window as complete logical-frame rows. Each source/ID stream
// seeks from the cursor identity and contributes at most pageSize+1 samples;
// the bounded candidates are merged before frame grouping so repeated times
// and cross-session frames are preserved without reading the preceding range.
ViewportPage viewportPage(const QJsonObject& manifest,std::shared_ptr<void> sourceOwner,
    const QStringList& subset,qint64 fromNs,qint64 toNs,
    const ViewportFrameCursor& after,int pageSize,const std::atomic_bool& cancel);
bool exists(const QString& file);
// Numeric trend scans omit display payloads until representative identities are
// selected. Complete table/export/replay visitors above remain lossless.
void forEachPlotSample(const QJsonObject& manifest,std::shared_ptr<void> sourceOwner,
    const QStringList& subset,const std::atomic_bool& cancel,
    const std::function<bool(const TypedSample&)>& visitor,
    std::optional<qint64> fromNs={},std::optional<qint64> toNs={},bool rawMode=false,
    TypedReadTimings* timings=nullptr);
QJsonObject create(const QString& file, const QJsonObject& manifest,
                   const std::atomic_bool& cancel);
QJsonArray page(const QString& file, qint64 after, int limit, bool raw = false);
void forEachRow(const QString& file, const std::function<bool(const QJsonObject&)>& visitor,
                bool raw = false);
// Direct structured sample SQL; independent of the current wide sampling view.
void forEachSample(const QString& file, const std::function<bool(const QJsonObject&)>& visitor);
QJsonArray samplePage(const QString& file, qint64 after, int limit);
qint64 setSampling(const QString& file, const QString& sampling,
                   const std::atomic_bool& cancel);
}
