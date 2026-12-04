#include "PlotDataSet.h"
#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>
namespace VtmPlot {
std::optional<double> numericValue(const TelemetryPlotSample& sample,const QString& mode){
    // State-index projections carry exact typed Raw codes and identities, but
    // intentionally do not claim a full Observation::engineering value. State
    // panels have always drawn the physical state code as their coordinate.
    if(sample.stateIndexEvent||sample.stateIndexActivity) {
        if(sample.rawNumericValue&&std::isfinite(*sample.rawNumericValue))return sample.rawNumericValue;
        return std::nullopt;
    }
    if(mode=="raw") {
        if(sample.rawNumericValue&&std::isfinite(*sample.rawNumericValue))return sample.rawNumericValue;
        if(sample.valid&&sample.stateNumericValue&&std::isfinite(*sample.stateNumericValue))return sample.stateNumericValue;
        return std::nullopt;
    }
    return sample.valid&&std::isfinite(sample.engineeringValue)?std::optional<double>(sample.engineeringValue):std::nullopt;
}
QString displayRawText(const TelemetryPlotSample& sample){return sample.rawExactText;}
namespace {
bool contextMatches(const TimeGap& gap,const QString& domain,const QString& segment,const QString& session,const QString& source,const QString& channel)
{
    return (gap.clockDomain.isEmpty() || domain.isEmpty() || gap.clockDomain==domain)
        && (gap.timeSegment.isEmpty() || segment.isEmpty() || gap.timeSegment==segment)
        && (gap.recordingSessionId.isEmpty() || session.isEmpty() || gap.recordingSessionId==session)
        && (gap.source.isEmpty() || gap.source==source)
        && (gap.channel.isEmpty() || gap.channel==channel);
}
QString contextKey(const TelemetryPlotSample& sample)
{
    return sample.clockDomain+QChar(0x1f)+sample.timeSegment+QChar(0x1f)+sample.recordingSessionId
        +QChar(0x1f)+sample.source+QChar(0x1f)+sample.channel;
}
bool usable(const TelemetryPlotSample& sample,const QString& mode)
{
    return numericValue(sample,mode).has_value();
}
using Samples=QVector<TelemetryPlotSample>;
bool startsRun(const TelemetryPlotSample& sample,const QString& panelId,PanelMarkScope markScope)
{
    const auto* mark=reductionMarkForPanel(sample,panelId,markScope);
    return mark?mark->breakBefore:sample.breakBefore;
}
struct ContextIndex {
    const Samples* samples=nullptr;
    QHash<QString,QVector<int>> contexts;
    QVector<int> runStarts;
    explicit ContextIndex(const Samples* source,const QString& panelId,PanelMarkScope markScope,
                          const std::atomic_bool* cancel,bool trackRuns):samples(source)
    {
        if(!source)return;
        for(int index=0;index<source->size();++index) {
            if((index&8191)==0&&cancel&&cancel->load())throw std::runtime_error("CANCELLED");
            const auto& sample=source->at(index);
            if(!sampleSelectedForPanel(sample,panelId,markScope))continue;
            contexts[contextKey(sample)].append(index);
            if(trackRuns&&startsRun(sample,panelId,markScope))runStarts.append(index);
        }
    }
    bool crossesRun(int first,int last) const
    {
        if(first==last||runStarts.isEmpty())return false;
        if(first>last)std::swap(first,last);
        const auto next=std::upper_bound(runStarts.cbegin(),runStarts.cend(),first);
        return next!=runStarts.cend()&&*next<=last;
    }
    int nearest(const TelemetryPlotSample& anchor,const QString& context,qint64 tolerance,const QString& mode) const
    {
        const auto it=contexts.constFind(context);
        if(!samples || it==contexts.cend()) return -1;
        const auto& indexes=*it;
        auto position=std::lower_bound(indexes.cbegin(),indexes.cend(),anchor.receiveTimestampNs,
            [&](int index,qint64 time){return (*samples)[index].receiveTimestampNs<time;});
        int result=-1;
        long double distance=std::numeric_limits<long double>::infinity();
        auto consider=[&](int index){
            const auto& value=(*samples)[index];
            const auto delta=std::abs(static_cast<long double>(value.receiveTimestampNs)-anchor.receiveTimestampNs);
            const bool validTie=delta==distance && result>=0 && !usable((*samples)[result],mode) && usable(value,mode);
            const bool frameTie=delta==distance && result>=0 && usable(value,mode)==usable((*samples)[result],mode)
                && value.batchKey && value.batchKey==anchor.batchKey;
            if(delta<=tolerance && (delta<distance || validTie || frameTie)) {
                result=index;distance=delta;
            }
        };
        // Keep real duplicate-time samples available. A bad duplicate must not
        // hide a valid sample at the same timestamp.
        if(position!=indexes.cend()) {
            const qint64 time=(*samples)[*position].receiveTimestampNs;
            for(auto next=position;next!=indexes.cend() && (*samples)[*next].receiveTimestampNs==time;++next)consider(*next);
        }
        if(position!=indexes.cbegin()) {
            auto previous=position-1;const qint64 time=(*samples)[*previous].receiveTimestampNs;
            while(true) {
                consider(*previous);
                if(previous==indexes.cbegin() || (*samples)[*(previous-1)].receiveTimestampNs!=time)break;
                --previous;
            }
        }
        return result;
    }
};
QVector<PairedPlotPoint> paired(const PlotDataSet& data,const QString& x,const QString& y,
                               const QString& z,qint64 tolerance,View view,const QString& xMode,const QString& yMode,
                               const QString& zMode,const std::atomic_bool* cancel,const QString& panelId,PanelMarkScope markScope)
{
    QVector<PairedPlotPoint> points;
    const auto xi=data.samples.constFind(x),yi=data.samples.constFind(y);
    if(xi==data.samples.cend() || yi==data.samples.cend() || tolerance<0) return points;
    const auto zi=z.isEmpty()?data.samples.cend():data.samples.constFind(z);
    if(!z.isEmpty() && zi==data.samples.cend()) return points;
    const bool xyz=!z.isEmpty();
    const auto& anchorSamples=xyz?*zi:*yi;
    ContextIndex xs(&*xi,panelId,markScope,cancel,xyz),ys(xyz?&*yi:nullptr,panelId,markScope,cancel,xyz);
    const auto first=view.fromNs==0&&view.toNs==0?anchorSamples.cbegin()
        :std::lower_bound(anchorSamples.cbegin(),anchorSamples.cend(),view.fromNs,
            [](const auto& sample,qint64 time){return sample.receiveTimestampNs<time;});
    const auto last=view.fromNs==0&&view.toNs==0?anchorSamples.cend()
        :std::upper_bound(first,anchorSamples.cend(),view.toNs,
            [](qint64 time,const auto& sample){return time<sample.receiveTimestampNs;});
    if(xyz)points.reserve(last-first);
    bool interrupted=false;
    for(auto anchor=first;anchor!=last;++anchor) {
        const int a=int(anchor-anchorSamples.cbegin());
        if((a&8191)==0&&cancel&&cancel->load())throw std::runtime_error("CANCELLED");
        if(!sampleSelectedForPanel(*anchor,panelId,markScope))continue;
        const auto context=contextKey(*anchor);
        const int i=xs.nearest(*anchor,context,tolerance,xMode),j=xyz?ys.nearest(*anchor,context,tolerance,yMode):a;
        const auto xv=i<0?std::nullopt:numericValue(xi->at(i),xMode);
        const auto yv=j<0?std::nullopt:numericValue(yi->at(j),yMode);
        const auto zv=xyz?numericValue(*anchor,zMode):yv;
        if(!xv||!yv||!zv) {
            interrupted=true;continue;
        }
        const auto& sx=(*xi)[i];const auto& sy=(*yi)[j];
        const qint64 low=qMin(sx.receiveTimestampNs,qMin(sy.receiveTimestampNs,anchor->receiveTimestampNs));
        const qint64 high=qMax(sx.receiveTimestampNs,qMax(sy.receiveTimestampNs,anchor->receiveTimestampNs));
        if(static_cast<long double>(high)-low>tolerance
            || crossesGap(data,low,high,anchor->clockDomain,anchor->timeSegment,anchor->recordingSessionId,anchor->source,anchor->channel)
            || inGap(data,anchor->receiveTimestampNs,anchor->clockDomain,anchor->timeSegment,anchor->recordingSessionId,anchor->source,anchor->channel)) {
            interrupted=true;continue;
        }
        PairedPlotPoint point {anchor->receiveTimestampNs,*xv,*yv,
            xyz?*zv:0,i,j,xyz?a:-1,
            anchor->clockDomain,anchor->timeSegment,anchor->recordingSessionId,interrupted};
        if(!points.isEmpty()) {
            const auto& prior=points.last();
            point.breakBefore|=prior.clockDomain!=point.clockDomain || prior.timeSegment!=point.timeSegment
                || prior.recordingSessionId!=point.recordingSessionId
                || crossesGap(data,prior.timestampNs,point.timestampNs,point.clockDomain,point.timeSegment,point.recordingSessionId,anchor->source,anchor->channel);
            if(xyz) {
                const auto& precedingAnchor=anchorSamples.at(prior.zSampleIndex);
                point.breakBefore|=startsRun(*anchor,panelId,markScope)
                    ||xs.crossesRun(prior.xSampleIndex,i)||ys.crossesRun(prior.ySampleIndex,j)
                    ||precedingAnchor.source!=anchor->source||precedingAnchor.channel!=anchor->channel;
            }
        }
        points.append(std::move(point));interrupted=false;
    }
    return points;
}
}
bool inGap(const PlotDataSet& data,qint64 time,const QString& domain,const QString& segment,const QString& session,const QString& source,const QString& channel)
{
    for(const auto& gap:data.gaps)
        if(time>gap.fromNs && time<gap.toNs && contextMatches(gap,domain,segment,session,source,channel)) return true;
    return false;
}
bool crossesGap(const PlotDataSet& data,qint64 from,qint64 to,const QString& domain,const QString& segment,const QString& session,const QString& source,const QString& channel)
{
    if(from>to) std::swap(from,to);
    for(const auto& gap:data.gaps)
        if(from<gap.toNs && to>gap.fromNs && gap.fromNs<gap.toNs
            && contextMatches(gap,domain,segment,session,source,channel)) return true;
    return false;
}
QVector<TelemetryPlotSample> visibleSamples(const Samples& samples,View view)
{
    if(view.fromNs==0&&view.toNs==0) return samples;
    const auto first=std::lower_bound(samples.cbegin(),samples.cend(),view.fromNs,
        [](const auto& sample,qint64 time){return sample.receiveTimestampNs<time;});
    const auto last=std::upper_bound(first,samples.cend(),view.toNs,
        [](qint64 time,const auto& sample){return time<sample.receiveTimestampNs;});
    return Samples(first,last);
}
QVector<PairedPlotPoint> pairedXY(const PlotDataSet& data,const QString& x,const QString& y,qint64 tolerance,View view,const QString& xMode,const QString& yMode)
{
    return paired(data,x,y,{},tolerance,view,xMode,yMode,"decoded",nullptr,{},PanelMarkScope::None);
}
QVector<PairedPlotPoint> pairedXY(const PlotDataSet& data,const QString& x,const QString& y,qint64 tolerance,
    View view,const QString& xMode,const QString& yMode,const std::atomic_bool* cancel)
{
    return paired(data,x,y,{},tolerance,view,xMode,yMode,"decoded",cancel,{},PanelMarkScope::None);
}
QVector<PairedPlotPoint> pairedXYZ(const PlotDataSet& data,const QString& x,const QString& y,const QString& z,
    qint64 tolerance,View view,const QString& xMode,const QString& yMode,const QString& zMode,
    const std::atomic_bool* cancel,const QString& panelId,PanelMarkScope markScope)
{
    return paired(data,x,y,z,tolerance,view,xMode,yMode,zMode,cancel,panelId,markScope);
}
QVector<QPointF> xyPoints(const PlotDataSet& data,const QString& x,const QString& y,qint64 tolerance,View view)
{
    QVector<QPointF> result;
    for(const auto& point:pairedXY(data,x,y,tolerance,view)) result.append({point.x,point.y});
    return result;
}
}
