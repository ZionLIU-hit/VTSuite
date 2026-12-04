#pragma once
#include "PlotSpec.h"
#include <QByteArray>
#include <QHash>
#include <QMap>
#include <QPointF>
#include <QStringList>
#include <QVector>
#include <atomic>
#include <memory>
#include <optional>
#include <utility>
struct TelemetryPlotReductionMark {
    bool breakBefore=false,denseStateActivity=false;
    quint64 stateTransitionCount=0;
    double stateActivityMinimum=0,stateActivityMaximum=0;
    qint64 stateActivityFromNs=0,stateActivityToNs=0;
    QString stateActivityMinimumExactText,stateActivityMaximumExactText;
};
struct TelemetryPlotSample {QString telemetryId;qint64 receiveTimestampNs=0;quint64 batchKey=0;QString logicalRaw;QByteArray sourceRawBytes;double engineeringValue=0;bool valid=true;QString clockDomain,timeSegment,frameKey;QString recordingSessionId,quality,stateText;qint64 originalReceiveTimestampNs=0;std::optional<qint64> productionTimestampNs;std::optional<double> rawNumericValue;std::optional<double> stateNumericValue;QString rawExactText;QString source,channel,recordFile;int logicalFrame=0,observationOrdinal=0;qint64 physicalSequence=0;
    // Derived state codes may have a valid exact integer engineering value
    // without any physical raw payload. This optional feeds state drawing and
    // hit selection while rawNumericValue and rawExactText stay physically empty.
    // Exact typed cache fields retained by direct image queries so rendering
    // can begin before the query worker persists its selected sample rows.
    QString exactEngineeringText,logicalRawHex;int qualityCode=1,bitWidth=0;bool cacheWritePending=false;
    // A state transition-index value is a typed Raw/Engineering projection
    // with an exact event identity, not a full Observation row. Exact
    // engineering fields remain empty until an observation read hydrates it.
    bool stateIndexEvent=false;
    bool stateIndexActivity=false;
    // Reducers keep real observation identity while preserving breaks and
    // explicitly marking dense per-pixel state activity for the renderer.
    bool breakBefore=false,denseStateActivity=false;
    quint64 stateTransitionCount=0;
    double stateActivityMinimum=0,stateActivityMaximum=0;
    qint64 stateActivityFromNs=0,stateActivityToNs=0;
    QString stateActivityMinimumExactText,stateActivityMaximumExactText;
    // A window may union representatives selected for several panels. The
    // empty key is reserved for an initial request made before panel specs
    // exist; once concrete keys are present, an absent panel key means that
    // this observation is not part of that panel's result.
    // Usually one panel per point. QHash's minimum allocation per tiny map
    // multiplies across every representative; a node map scales with entries.
    QMap<QString,TelemetryPlotReductionMark> panelMarks;
    std::optional<int> runtimeApplicability,runtimeRawBitWidth;std::optional<bool> runtimeRawSigned;
    bool bucketProjection=false; // Numeric extrema have real times, but no individual frame identity.
};
struct TelemetryPlotSeriesSpec {enum class Axis {Left,Right};QString telemetryId,label,unit;QColor color;Axis axis=Axis::Left;bool visible=true;QString group;bool state=false;};
struct TelemetryPlotAxisRange {bool manual=false;double minimum=0,maximum=1;};
namespace VtmPlot {
// These are the two representative budgets used by VTM's XYZ renderer.
inline constexpr qsizetype xyzInteractiveBudget=1800;
inline constexpr qsizetype xyzSettledBudget=24000;
struct TimeGap {qint64 fromNs=0,toNs=0;QString clockDomain,timeSegment,recordingSessionId,source,channel;};
struct PairedPlotPoint {qint64 timestampNs=0;double x=0,y=0,z=0;int xSampleIndex=-1,ySampleIndex=-1,zSampleIndex=-1;QString clockDomain,timeSegment,recordingSessionId;bool breakBefore=false;};
struct PlotDataSet {QHash<QString,QVector<TelemetryPlotSample>> samples;QHash<QString,TelemetryPlotSeriesSpec> metadata;std::shared_ptr<void> owner;std::shared_ptr<void> memoryAccounting;QString timeBasis="receive";QVector<TimeGap> gaps;QString querySessionIdentity;bool windowed=false;quint64 windowGeneration=0;qint64 windowFromNs=0,windowToNs=0;int windowPixelWidth=0;QString windowRequestKey;
    // Only live pages mutate datasets in place, on the GUI thread. Immutable
    // data providers are identified by their snapshot address.
    QHash<QString,quint64> liveSampleVersions;
};
enum class PanelMarkScope { None, Generic, PerPanel };
inline PanelMarkScope panelMarkScope(const PlotDataSet& data) {
    bool generic=false;
    for(auto values=data.samples.cbegin();values!=data.samples.cend();++values)
        for(const auto& sample:values.value())for(auto mark=sample.panelMarks.cbegin();mark!=sample.panelMarks.cend();++mark)
            if(mark.key().isEmpty())generic=true;else return PanelMarkScope::PerPanel;
    return generic?PanelMarkScope::Generic:PanelMarkScope::None;
}
inline bool sampleSelectedForPanel(const TelemetryPlotSample& sample,const QString& panelId,PanelMarkScope scope) {
    if(scope==PanelMarkScope::PerPanel)return sample.panelMarks.contains(panelId);
    if(scope==PanelMarkScope::Generic)return sample.panelMarks.contains(QString{});
    return true;
}
inline const TelemetryPlotReductionMark* reductionMarkForPanel(
    const TelemetryPlotSample& sample,const QString& panelId,PanelMarkScope scope) {
    const auto selected=scope==PanelMarkScope::PerPanel?sample.panelMarks.constFind(panelId)
        :scope==PanelMarkScope::Generic?sample.panelMarks.constFind(QString{}):sample.panelMarks.cend();
    return selected==sample.panelMarks.cend()?nullptr:&selected.value();
}
inline void applyReductionMark(TelemetryPlotSample& sample,const QString& panelId,PanelMarkScope scope) {
    if(const auto* mark=reductionMarkForPanel(sample,panelId,scope)) {
        sample.breakBefore=mark->breakBefore;
        sample.denseStateActivity=mark->denseStateActivity;
        sample.stateTransitionCount=mark->stateTransitionCount;
        sample.stateActivityMinimum=mark->stateActivityMinimum;
        sample.stateActivityMaximum=mark->stateActivityMaximum;
        sample.stateActivityFromNs=mark->stateActivityFromNs;
        sample.stateActivityToNs=mark->stateActivityToNs;
        sample.stateActivityMinimumExactText=mark->stateActivityMinimumExactText;
        sample.stateActivityMaximumExactText=mark->stateActivityMaximumExactText;
    }
}
struct PanelSampleProjection {
    PlotDataSet data;
    QHash<QString,QVector<int>> originalIndexes;
};
inline PanelSampleProjection projectSamplesForPanel(
    const PlotDataSet& source,const QStringList& ids,const QString& panelId,PanelMarkScope scope) {
    PanelSampleProjection projection;
    projection.data.metadata=source.metadata;projection.data.gaps=source.gaps;
    projection.data.timeBasis=source.timeBasis;projection.data.querySessionIdentity=source.querySessionIdentity;
    projection.data.windowed=source.windowed;projection.data.windowGeneration=source.windowGeneration;
    projection.data.windowFromNs=source.windowFromNs;projection.data.windowToNs=source.windowToNs;
    projection.data.windowPixelWidth=source.windowPixelWidth;projection.data.windowRequestKey=source.windowRequestKey;
    for(const auto& id:ids) {
        if(projection.data.samples.contains(id))continue;
        const auto found=source.samples.constFind(id);if(found==source.samples.cend())continue;
        QVector<TelemetryPlotSample> selected;QVector<int> original;
        selected.reserve(found->size());original.reserve(found->size());
        for(int index=0;index<found->size();++index) {
            if(!sampleSelectedForPanel(found->at(index),panelId,scope))continue;
            auto sample=found->at(index);applyReductionMark(sample,panelId,scope);
            selected.append(std::move(sample));original.append(index);
        }
        projection.data.samples.insert(id,std::move(selected));
        projection.originalIndexes.insert(id,std::move(original));
    }
    return projection;
}
inline bool remapPanelPairIndices(PairedPlotPoint& point,const PanelSampleProjection& projection,
    const QStringList& ids,bool xyz) {
    const int filtered[]={point.xSampleIndex,point.ySampleIndex,point.zSampleIndex};
    const int count=xyz?3:2;int* targets[]={&point.xSampleIndex,&point.ySampleIndex,&point.zSampleIndex};
    for(int axis=0;axis<count;++axis) {
        const auto indexes=projection.originalIndexes.constFind(ids.at(axis));
        if(indexes==projection.originalIndexes.cend()||filtered[axis]<0||filtered[axis]>=indexes->size())return false;
        *targets[axis]=indexes->at(filtered[axis]);
    }
    return true;
}
struct View {qint64 fromNs=0,toNs=0;};
std::optional<double> numericValue(const TelemetryPlotSample&,const QString& valueMode="decoded");
QString displayRawText(const TelemetryPlotSample&);
bool inGap(const PlotDataSet&,qint64 timestampNs,const QString& domain={},const QString& segment={},const QString& session={},const QString& source={},const QString& channel={});
bool crossesGap(const PlotDataSet&,qint64 fromNs,qint64 toNs,const QString& domain={},const QString& segment={},const QString& session={},const QString& source={},const QString& channel={});
QVector<PairedPlotPoint> pairedXY(const PlotDataSet&,const QString& x,const QString& y,qint64 toleranceNs,View view={},const QString& xMode="decoded",const QString& yMode="decoded");
QVector<PairedPlotPoint> pairedXY(const PlotDataSet&,const QString& x,const QString& y,qint64 toleranceNs,
    View view,const QString& xMode,const QString& yMode,const std::atomic_bool* cancel);
QVector<PairedPlotPoint> pairedXYZ(const PlotDataSet&,const QString& x,const QString& y,const QString& z,
    qint64 toleranceNs,View view={},const QString& xMode="decoded",const QString& yMode="decoded",
    const QString& zMode="decoded",const std::atomic_bool* cancel=nullptr,const QString& panelId={},
    PanelMarkScope markScope=PanelMarkScope::None);
QVector<QPointF> xyPoints(const PlotDataSet&,const QString& x,const QString& y,qint64 toleranceNs,View view={});
QVector<TelemetryPlotSample> visibleSamples(const QVector<TelemetryPlotSample>&,View);
}
