#pragma once

#include "HistoryIndexedResult.h"
#include "HistorySampleStore.h"
#include <algorithm>
#include <cmath>
#include <QDataStream>
#include <QHash>
#include <QSet>
#include <limits>
#include <optional>

// Streaming First/Min/Max/Last summaries for continuous numeric time panels.
// The input is the complete typed observation stream. Every retained point
// keeps its original session/sequence/logical-frame identity; invalid samples
// and continuity changes split runs and are never averaged away.
namespace HistoryTrendSummary {

inline std::optional<double> numericValue(const HistoryIndexedResult::TypedSample& sample,
                                          const QString& valueMode)
{
    if (sample.quality != DataQuality::Valid)
        return {};
    if (valueMode == QStringLiteral("raw")) {
        bool ok = false;
        const double value = sample.rawValue.toDouble(&ok);
        if (!ok || !std::isfinite(value)) return {};
        return value;
    }
    return sample.numericValid && std::isfinite(sample.engineeringValue)
        ? std::optional<double>(sample.engineeringValue) : std::nullopt;
}

struct ComparableValue {
    bool exactInteger=false,negative=false;
    quint64 magnitude=0;
    double floating=0;
};

inline std::optional<ComparableValue> comparableValue(
    const HistoryIndexedResult::TypedSample& sample,const QString& valueMode)
{
    const auto numeric=numericValue(sample,valueMode);if(!numeric)return {};
    const auto parseInteger=[](const QString& text,ComparableValue* output) {
        const QString raw=text.trimmed();bool ok=false;
        if(raw.startsWith(QLatin1Char('-'))) {
            const qint64 signedValue=raw.toLongLong(&ok,10);
            if(ok) {
                output->exactInteger=true;output->negative=signedValue<0;
                output->magnitude=signedValue<0?quint64(-(signedValue+1))+1:quint64(signedValue);
                return true;
            }
        } else {
            const quint64 unsignedValue=raw.toULongLong(&ok,10);
            if(ok){output->exactInteger=true;output->magnitude=unsignedValue;return true;}
        }
        return false;
    };
    ComparableValue result;
    if(valueMode==QStringLiteral("raw")) {
        if(parseInteger(sample.rawValue,&result))return result;
    } else if(parseInteger(sample.engineeringText,&result)) {
        return result;
    }
    result.floating=*numeric;return result;
}

inline int compareComparableValues(const ComparableValue& left,const ComparableValue& right)
{
    if(left.exactInteger&&right.exactInteger) {
        if(left.negative!=right.negative)return left.negative?-1:1;
        if(left.magnitude==right.magnitude)return 0;
        if(left.negative)return left.magnitude>right.magnitude?-1:1;
        return left.magnitude<right.magnitude?-1:1;
    }
    const auto asDouble=[](const ComparableValue& value) {
        if(!value.exactInteger)return value.floating;
        const double magnitude=static_cast<double>(value.magnitude);
        return value.negative?-magnitude:magnitude;
    };
    const double leftValue=asDouble(left),rightValue=asDouble(right);
    return leftValue<rightValue?-1:leftValue>rightValue?1:0;
}

inline int compareValues(const HistoryIndexedResult::TypedSample& left,
                         const HistoryIndexedResult::TypedSample& right,
                         const QString& valueMode)
{
    const auto leftValue=comparableValue(left,valueMode),rightValue=comparableValue(right,valueMode);
    if(!leftValue||!rightValue)return 0;
    return compareComparableValues(*leftValue,*rightValue);
}

inline bool sameObservation(const HistoryIndexedResult::TypedSample& left,
                            const HistoryIndexedResult::TypedSample& right)
{
    return left.telemetryId == right.telemetryId && left.session == right.session
        && left.sequence == right.sequence && left.logicalFrame == right.logicalFrame
        && left.source == right.source && left.channel == right.channel
        && left.recordFile == right.recordFile;
}

inline bool orderedBefore(const HistoryIndexedResult::TypedSample& left,
                          const HistoryIndexedResult::TypedSample& right)
{
    if (left.timeNs != right.timeNs) return left.timeNs < right.timeNs;
    if (left.session != right.session) return left.session < right.session;
    if (left.sequence != right.sequence) return left.sequence < right.sequence;
    if (left.logicalFrame != right.logicalFrame) return left.logicalFrame < right.logicalFrame;
    if (left.source != right.source) return left.source < right.source;
    return left.channel < right.channel;
}

inline bool blockOrderedBefore(const HistoryIndexedResult::TypedSample& left,
                               const HistoryIndexedResult::TypedSample& right)
{
    if(left.telemetryId!=right.telemetryId)return left.telemetryId<right.telemetryId;
    if(left.timeNs!=right.timeNs)return left.timeNs<right.timeNs;
    if(left.sequence!=right.sequence)return left.sequence<right.sequence;
    return left.logicalFrame<right.logicalFrame;
}

struct GapLookupStats {qint64 contextGroupsVisited=0,intervalComparisons=0;};

struct GapContextKey {
    QString clockDomain,timeSegment,recordingSessionId,source,channel;
    bool operator==(const GapContextKey&)const=default;
};
inline size_t qHash(const GapContextKey& key,size_t seed=0) noexcept {
    seed=::qHash(key.clockDomain,seed);seed=::qHash(key.timeSegment,seed);
    seed=::qHash(key.recordingSessionId,seed);seed=::qHash(key.source,seed);
    return ::qHash(key.channel,seed);
}

class GapIntervalIndex {
public:
    explicit GapIntervalIndex(const QVector<VtmPlot::TimeGap>& gaps) {
        QHash<quint8,QHash<GapContextKey,QVector<Interval>>> grouped;
        for(const auto& gap:gaps) {
            quint8 mask=0;
            if(!gap.clockDomain.isEmpty())mask|=ClockDomain;
            if(!gap.timeSegment.isEmpty())mask|=TimeSegment;
            if(!gap.recordingSessionId.isEmpty())mask|=RecordingSession;
            if(!gap.source.isEmpty())mask|=Source;
            if(!gap.channel.isEmpty())mask|=Channel;
            GapContextKey context;
            if(mask&ClockDomain)context.clockDomain=gap.clockDomain;
            if(mask&TimeSegment)context.timeSegment=gap.timeSegment;
            if(mask&RecordingSession)context.recordingSessionId=gap.recordingSessionId;
            if(mask&Source)context.source=gap.source;
            if(mask&Channel)context.channel=gap.channel;
            grouped[mask][context].append({gap.fromNs,gap.toNs});
        }
        QVector<quint8> masks;masks.reserve(grouped.size());
        for(auto it=grouped.cbegin();it!=grouped.cend();++it)masks.append(it.key());
        std::sort(masks.begin(),masks.end());groups_.reserve(masks.size());
        for(const quint8 mask:masks) {
            MaskGroup group;group.mask=mask;const auto contexts=grouped.value(mask);
            for(auto it=contexts.cbegin();it!=contexts.cend();++it) {
                auto ranges=it.value();std::sort(ranges.begin(),ranges.end(),[](const Interval& a,const Interval& b){
                    return a.fromNs!=b.fromNs?a.fromNs<b.fromNs:a.toNs<b.toNs;
                });
                QVector<qint64> prefixMaxTo;prefixMaxTo.reserve(ranges.size());
                qint64 maximumTo=std::numeric_limits<qint64>::min();
                for(const auto& range:ranges){maximumTo=qMax(maximumTo,range.toNs);prefixMaxTo.append(maximumTo);}
                group.contexts.insert(it.key(),{std::move(ranges),std::move(prefixMaxTo)});
            }
            groups_.append(std::move(group));
        }
    }

    bool empty()const{return groups_.isEmpty();}

    bool intersects(const HistoryIndexedResult::TypedSample& left,
                    const HistoryIndexedResult::TypedSample& right,
                    GapLookupStats* stats=nullptr)const {
        if(groups_.isEmpty())return false;
        for(const auto& group:groups_) {
            if(stats)++stats->contextGroupsVisited;
            const auto found=group.contexts.constFind(queryContext(group.mask,right));
            if(found==group.contexts.cend())continue;
            const auto& ranges=found->ranges;qsizetype low=0,high=ranges.size();
            while(low<high) {
                const qsizetype middle=low+(high-low)/2;
                if(stats)++stats->intervalComparisons;
                if(ranges[middle].fromNs<right.timeNs)low=middle+1;else high=middle;
            }
            if(low>0) {
                if(stats)++stats->intervalComparisons;
                if(found->prefixMaxTo[low-1]>left.timeNs)return true;
            }
        }
        return false;
    }

private:
    struct Interval {qint64 fromNs=0,toNs=0;};
    struct IntervalSeries {QVector<Interval> ranges;QVector<qint64> prefixMaxTo;};
    struct MaskGroup {quint8 mask=0;QHash<GapContextKey,IntervalSeries> contexts;};
    static constexpr quint8 ClockDomain=1,TimeSegment=2,RecordingSession=4,Source=8,Channel=16;

    static GapContextKey queryContext(quint8 mask,const HistoryIndexedResult::TypedSample& sample) {
        GapContextKey context;
        if(mask&ClockDomain)context.clockDomain=sample.clockDomain;
        if(mask&TimeSegment)context.timeSegment=sample.session+QLatin1Char(':')+QString::number(sample.segment);
        if(mask&RecordingSession)context.recordingSessionId=sample.session;
        if(mask&Source)context.source=sample.source;
        if(mask&Channel)context.channel=sample.channel;
        return context;
    }

    QVector<MaskGroup> groups_;
};

inline bool sameContext(const HistoryIndexedResult::TypedSample& left,
                        const HistoryIndexedResult::TypedSample& right);
inline bool gapBetween(const HistoryIndexedResult::TypedSample& left,
                       const HistoryIndexedResult::TypedSample& right,
                       const QVector<VtmPlot::TimeGap>& gaps);
inline bool gapBetween(const HistoryIndexedResult::TypedSample& left,
                       const HistoryIndexedResult::TypedSample& right,
                       const GapIntervalIndex& gaps,GapLookupStats* stats=nullptr);

class Accumulator {
public:
    Accumulator(qint64 fromNs, qint64 toNs, int pixelWidth, QString valueMode,
                bool preserveContinuity, bool preserveTransitions)
        : fromNs_(fromNs), toNs_(toNs), pixelWidth_(qMax(1, pixelWidth)),
          valueMode_(std::move(valueMode)), preserveContinuity_(preserveContinuity),
          preserveTransitions_(preserveTransitions)
    {
    }

    void append(const HistoryIndexedResult::TypedSample& sample, bool gapBefore = false)
    {
        ++inputCount_;
        const qint64 pixel = pixelFor(sample.timeNs);
        const auto numeric = numericValue(sample, valueMode_);
        std::optional<double> previousNumeric;
        if(hasPrevious_)previousNumeric=numericValue(previous_,valueMode_);
        const bool valueChanged=numeric.has_value()!=previousNumeric.has_value()
            ||(numeric&&previousNumeric&&compareValues(sample,previous_,valueMode_)!=0);
        const bool contextChanged = hasPrevious_ &&
            (pixel != currentPixel_ || sample.clockDomain != previous_.clockDomain
             || sample.segment != previous_.segment || sample.session != previous_.session
             || sample.source != previous_.source || sample.channel != previous_.channel
             || sample.quality != previous_.quality || sample.enumText != previous_.enumText
             || (preserveContinuity_ && gapBefore)
             || (preserveTransitions_ && valueChanged));
        if (contextChanged)
            flush();

        if (!numeric) {
            flush();
            selected_.append(sample);
            hasPrevious_ = true;
            previous_ = sample;
            currentPixel_ = pixel;
            return;
        }
        if (!hasRun_) {
            first_ = low_ = high_ = sample;
            hasRun_ = true;
            currentPixel_ = pixel;
        } else {
            if (compareValues(sample,low_,valueMode_)<0)low_=sample;
            if (compareValues(sample,high_,valueMode_)>0)high_=sample;
        }
        last_ = sample;
        ++runCount_;
        previous_ = sample;
        hasPrevious_ = true;
        currentPixel_ = pixel;
    }

    QVector<HistoryIndexedResult::TypedSample> finish()
    {
        flush();
        std::stable_sort(selected_.begin(), selected_.end(), orderedBefore);
        QVector<HistoryIndexedResult::TypedSample> unique;
        unique.reserve(selected_.size());
        for (const auto& sample : selected_) {
            if (!unique.isEmpty() && sameObservation(unique.constLast(), sample))
                continue;
            unique.append(sample);
        }
        selected_.clear();
        return unique;
    }

    qint64 inputCount() const { return inputCount_; }
    qint64 summaryRuns() const { return summaryRuns_; }

private:
    qint64 pixelFor(qint64 timeNs) const
    {
        if (toNs_ <= fromNs_)
            return 0;
        const long double elapsed = static_cast<long double>(timeNs) - fromNs_;
        const long double span = static_cast<long double>(toNs_) - fromNs_;
        const auto pixel = qint64(std::floor(elapsed * pixelWidth_ / span));
        return qBound<qint64>(qint64(0), pixel, qint64(pixelWidth_ - 1));
    }

    void flush()
    {
        if (!hasRun_)
            return;
        QVector<HistoryIndexedResult::TypedSample> picked{first_, low_, high_, last_};
        std::stable_sort(picked.begin(), picked.end(), orderedBefore);
        for (const auto& sample : picked) {
            if (!selected_.isEmpty() && sameObservation(selected_.constLast(), sample))
                continue;
            selected_.append(sample);
        }
        hasRun_ = false;
        runCount_ = 0;
        ++summaryRuns_;
    }

    qint64 fromNs_=0,toNs_=0,pixelWidth_=1,currentPixel_=0;
    QString valueMode_;
    bool preserveContinuity_=true,preserveTransitions_=false;
    bool hasPrevious_=false,hasRun_=false;
    qint64 runCount_=0,inputCount_=0,summaryRuns_=0;
    HistoryIndexedResult::TypedSample previous_,first_,last_,low_,high_;
    QVector<HistoryIndexedResult::TypedSample> selected_;
};

// Mergeable across block arrival order. A global pixel/context key keeps only
// First/Min/Max/Last; transitions, invalid observations and gap edges remain
// explicit events. Block endpoints are retained so out-of-order block lists
// still reveal continuity changes when their real time order is restored.
class UnorderedAccumulator {
public:
    UnorderedAccumulator(qint64 fromNs,qint64 toNs,int pixelWidth,QString valueMode,
        bool preserveContinuity=true)
        :fromNs_(fromNs),toNs_(toNs),pixelWidth_(qMax(1,pixelWidth)),
         valueMode_(std::move(valueMode)),preserveContinuity_(preserveContinuity){}

    void appendBlock(QVector<HistoryIndexedResult::TypedSample> block,
                     const QVector<VtmPlot::TimeGap>& gaps) {
        const GapIntervalIndex indexedGaps(gaps);
        appendBlockIndexed(std::move(block),indexedGaps);
    }

    void appendBlockIndexed(QVector<HistoryIndexedResult::TypedSample> block,
                     const GapIntervalIndex& gaps) {
        if(block.isEmpty())return;
        std::stable_sort(block.begin(),block.end(),orderedBefore);
        std::optional<HistoryIndexedResult::TypedSample> previous;
        std::optional<HistoryIndexedResult::TypedSample> blockFirst,blockLast;
        for(const auto& sample:block) {
            if(sample.timeNs<fromNs_||sample.timeNs>toNs_)continue;
            if(!blockFirst||orderedBefore(sample,*blockFirst))blockFirst=sample;
            if(!blockLast||orderedBefore(*blockLast,sample))blockLast=sample;
            ++inputCount_;
            const auto value=numericValue(sample,valueMode_);
            bool boundary=false;
            if(previous) {
                boundary=!sameContext(*previous,sample)
                    ||(preserveContinuity_&&gapBetween(*previous,sample,gaps));
                if(boundary){events_.append(*previous);events_.append(sample);++continuityEvents_;}
            }
            if(!value) {
                events_.append(sample);previous=sample;continue;
            }
            const QByteArray groupKey=keyFor(sample,pixelFor(sample.timeNs));
            auto found=groups_.find(groupKey);
            if(found==groups_.end()) {
                Group group;group.first=group.last=group.minimum=group.maximum=sample;groups_.insert(groupKey,std::move(group));
            } else {
                auto& group=found.value();
                if(orderedBefore(sample,group.first))group.first=sample;
                if(orderedBefore(group.last,sample))group.last=sample;
                if(compareValues(sample,group.minimum,valueMode_)<0)group.minimum=sample;
                if(compareValues(sample,group.maximum,valueMode_)>0)group.maximum=sample;
            }
            previous=sample;
        }
        if(blockFirst)blockEdges_.append(*blockFirst);
        if(blockLast)blockEdges_.append(*blockLast);
    }

    QVector<HistoryIndexedResult::TypedSample> finish(const QVector<VtmPlot::TimeGap>& gaps={}) {
        const GapIntervalIndex indexedGaps(gaps);
        return finishIndexed(indexedGaps);
    }

    QVector<HistoryIndexedResult::TypedSample> finishIndexed(const GapIntervalIndex& gaps) {
        std::stable_sort(blockEdges_.begin(),blockEdges_.end(),orderedBefore);
        QVector<HistoryIndexedResult::TypedSample> edges;
        for(const auto& sample:blockEdges_)
            if(edges.isEmpty()||!sameObservation(edges.constLast(),sample))edges.append(sample);
        for(qsizetype index=1;index<edges.size();++index) {
            if(!sameContext(edges[index-1],edges[index])
                ||(preserveContinuity_&&gapBetween(edges[index-1],edges[index],gaps))) {
                events_.append(edges[index-1]);events_.append(edges[index]);++continuityEvents_;
            }
        }
        QVector<HistoryIndexedResult::TypedSample> result=events_;
        for(auto it=groups_.cbegin();it!=groups_.cend();++it) {
            result.append(it->first);result.append(it->minimum);result.append(it->maximum);result.append(it->last);
        }
        std::stable_sort(result.begin(),result.end(),orderedBefore);
        QVector<HistoryIndexedResult::TypedSample> unique;unique.reserve(result.size());
        for(const auto& sample:result)
            if(unique.isEmpty()||!sameObservation(unique.constLast(),sample))unique.append(sample);
        groups_.clear();events_.clear();blockEdges_.clear();
        return unique;
    }

    qint64 inputCount()const{return inputCount_;}
    qint64 continuityEvents()const{return continuityEvents_;}
    qint64 groupCount()const{return groups_.size();}

private:
    struct Group {
        HistoryIndexedResult::TypedSample first,minimum,maximum,last;
    };
    qint64 pixelFor(qint64 time)const {
        if(toNs_<=fromNs_)return 0;
        const long double elapsed=static_cast<long double>(time)-fromNs_;
        const long double span=static_cast<long double>(toNs_)-fromNs_;
        const qint64 pixel=qint64(std::floor(elapsed*pixelWidth_/span));
        return qBound<qint64>(qint64(0),pixel,qint64(pixelWidth_-1));
    }
    QByteArray keyFor(const HistoryIndexedResult::TypedSample& sample,qint64 pixel)const {
        QByteArray bytes;QDataStream stream(&bytes,QIODevice::WriteOnly);stream.setVersion(QDataStream::Qt_6_0);
        stream<<pixel<<sample.session<<sample.clockDomain<<sample.segment<<sample.source<<sample.channel
              <<qint32(sample.quality)<<sample.enumText;return bytes;
    }
    qint64 fromNs_=0,toNs_=0,pixelWidth_=1,inputCount_=0,continuityEvents_=0;
    QString valueMode_;bool preserveContinuity_=true;
    QHash<QByteArray,Group> groups_;
    QVector<HistoryIndexedResult::TypedSample> events_,blockEdges_;
};

inline constexpr quint32 blockSummaryMagic=0x56545331; // VTS1
inline constexpr quint16 blockSummaryVersion=4;
inline constexpr int blockLeafSamples=64;
inline constexpr int maximumSummaryNodes=2*(4096/blockLeafSamples)-1;

struct Point {
    qint64 timeNs=0,sequence=0,segment=0;
    int logicalFrame=0;
    double engineeringValue=0;
    QString engineeringText;
    DataQuality quality=DataQuality::Invalid;
    bool numericValid=false;
    QString session,clockDomain,source,channel,enumText,rawValue;
};

struct Node {
    qint32 left=-1,right=-1;
    qint32 firstOrdinal=-1;
    qint64 minTimeNs=0,maxTimeNs=0,count=0;
    bool mergeable=false;
    Point first,min,max,last;
};

struct BlockTree {
    QString valueMode;
    qint32 root=-1;
    QVector<Node> nodes;
    qint64 sampleCount=0;
};

struct BlockSelection {
    QVector<HistoryIndexedResult::TypedSample> summarySamples;
    struct OrdinalRange { quint32 first=0,count=0; };
    QVector<OrdinalRange> refineRanges;
    qint64 summaryNodesRead=0,refinedSamples=0;
};

inline Point pointFrom(const HistoryIndexedResult::TypedSample& sample,bool preserveExactText=true) {
    return {sample.timeNs,sample.sequence,sample.segment,sample.logicalFrame,sample.engineeringValue,
        preserveExactText?sample.engineeringText:QString{},
        sample.quality,sample.numericValid,sample.session,sample.clockDomain,sample.source,sample.channel,sample.enumText,
        preserveExactText?sample.rawValue:QString{}};
}

inline HistoryIndexedResult::TypedSample typedFromPoint(const Point& point,const QString& id,const QString& session) {
    HistoryIndexedResult::TypedSample sample;sample.telemetryId=id;sample.timeNs=point.timeNs;
    sample.sequence=point.sequence;sample.logicalFrame=point.logicalFrame;sample.segment=point.segment;
    sample.engineeringValue=point.engineeringValue;sample.engineeringText=point.engineeringText;
    sample.numericValid=point.numericValid;sample.quality=point.quality;
    sample.session=point.session.isEmpty()?session:point.session;
    sample.clockDomain=point.clockDomain;sample.source=point.source;sample.channel=point.channel;
    sample.enumText=point.enumText;sample.rawValue=point.rawValue;return sample;
}

inline bool sameContext(const HistoryIndexedResult::TypedSample& left,
                        const HistoryIndexedResult::TypedSample& right) {
    return left.session==right.session&&left.clockDomain==right.clockDomain&&left.segment==right.segment
        &&left.source==right.source&&left.channel==right.channel&&left.quality==right.quality
        &&left.enumText==right.enumText;
}

inline bool gapBetween(const HistoryIndexedResult::TypedSample& left,
                       const HistoryIndexedResult::TypedSample& right,
                       const QVector<VtmPlot::TimeGap>& gaps) {
    for(const auto& gap:gaps) {
        const bool context=(gap.clockDomain.isEmpty()||gap.clockDomain==right.clockDomain)
            &&(gap.timeSegment.isEmpty()||gap.timeSegment==right.session+QLatin1Char(':')+QString::number(right.segment))
            &&(gap.recordingSessionId.isEmpty()||gap.recordingSessionId==right.session)
            &&(gap.source.isEmpty()||gap.source==right.source)&&(gap.channel.isEmpty()||gap.channel==right.channel);
        if(context&&gap.fromNs<right.timeNs&&gap.toNs>left.timeNs)return true;
    }
    return false;
}

inline bool gapBetween(const HistoryIndexedResult::TypedSample& left,
                       const HistoryIndexedResult::TypedSample& right,
                       const GapIntervalIndex& gaps,GapLookupStats* stats) {
    return gaps.intersects(left,right,stats);
}

inline BlockTree buildBlockTreeIndexed(QVector<HistoryIndexedResult::TypedSample> samples,
    const QString& valueMode,const GapIntervalIndex& gaps,bool preserveExactText=true) {
    BlockTree tree;tree.valueMode=valueMode;tree.sampleCount=samples.size();
    // Ordinals address the immutable block's existing (time,seq,logical)
    // order, so summary construction must use the same ordering as SampleStore.
    std::stable_sort(samples.begin(),samples.end(),blockOrderedBefore);
    QVector<qint32> layer;layer.reserve((samples.size()+blockLeafSamples-1)/blockLeafSamples);
    const auto mergeNode=[&](const Node& left,const Node& right,Node* output) {
        if(!left.mergeable||!right.mergeable||!sameContext(typedFromPoint(left.last,QString(),QString()),typedFromPoint(right.first,QString(),QString())))return false;
        auto leftBoundary=typedFromPoint(left.last,QString(),QString()),rightBoundary=typedFromPoint(right.first,QString(),QString());
        if(gapBetween(leftBoundary,rightBoundary,gaps))return false;
        output->mergeable=true;output->first=left.first;output->last=right.last;
        output->min=left.min;output->max=left.max;
        const auto leftMin=typedFromPoint(left.min,QString(),QString());
        const auto rightMin=typedFromPoint(right.min,QString(),QString());
        const auto leftMax=typedFromPoint(left.max,QString(),QString());
        const auto rightMax=typedFromPoint(right.max,QString(),QString());
        if(compareValues(rightMin,leftMin,valueMode)<0)output->min=right.min;
        if(compareValues(rightMax,leftMax,valueMode)>0)output->max=right.max;
        output->count=left.count+right.count;output->minTimeNs=qMin(left.minTimeNs,right.minTimeNs);
        output->maxTimeNs=qMax(left.maxTimeNs,right.maxTimeNs);return true;
    };
    for(qsizetype begin=0;begin<samples.size();begin+=blockLeafSamples) {
        const qsizetype end=qMin(begin+blockLeafSamples,samples.size());Node leaf;
        leaf.firstOrdinal=qint32(begin);leaf.count=end-begin;
        leaf.minTimeNs=samples[begin].timeNs;leaf.maxTimeNs=samples[end-1].timeNs;
        const auto firstValue=numericValue(samples[begin],valueMode);
        leaf.mergeable=bool(firstValue);leaf.first=leaf.min=leaf.max=leaf.last=pointFrom(samples[begin],preserveExactText);
        auto minimumSample=samples[begin],maximumSample=samples[begin];
        for(qsizetype index=begin+1;index<end;++index) {
            const auto value=numericValue(samples[index],valueMode);
            if(!value||!sameContext(samples[index-1],samples[index])||gapBetween(samples[index-1],samples[index],gaps))leaf.mergeable=false;
            if(value&&compareValues(samples[index],minimumSample,valueMode)<0){minimumSample=samples[index];leaf.min=pointFrom(samples[index],preserveExactText);}
            if(value&&compareValues(samples[index],maximumSample,valueMode)>0){maximumSample=samples[index];leaf.max=pointFrom(samples[index],preserveExactText);}
        }
        leaf.last=pointFrom(samples[end-1],preserveExactText);
        if(leaf.mergeable)for(qsizetype index=begin+1;index<end;++index)
            if(!numericValue(samples[index],valueMode)){leaf.mergeable=false;break;}
        tree.nodes.append(std::move(leaf));layer.append(tree.nodes.size()-1);
    }
    while(layer.size()>1) {
        QVector<qint32> parent;parent.reserve((layer.size()+1)/2);
        for(qsizetype index=0;index<layer.size();index+=2) {
            if(index+1==layer.size()){parent.append(layer[index]);continue;}
            Node node;node.left=layer[index];node.right=layer[index+1];
            node.firstOrdinal=tree.nodes[node.left].firstOrdinal;
            node.mergeable=mergeNode(tree.nodes[node.left],tree.nodes[node.right],&node);
            if(!node.mergeable) {
                node.count=tree.nodes[node.left].count+tree.nodes[node.right].count;
                node.minTimeNs=qMin(tree.nodes[node.left].minTimeNs,tree.nodes[node.right].minTimeNs);
                node.maxTimeNs=qMax(tree.nodes[node.left].maxTimeNs,tree.nodes[node.right].maxTimeNs);
            }
            tree.nodes.append(std::move(node));parent.append(tree.nodes.size()-1);
        }
        layer=std::move(parent);
    }
    if(!layer.isEmpty())tree.root=layer.first();
    return tree;
}

inline BlockTree buildBlockTree(QVector<HistoryIndexedResult::TypedSample> samples,
    const QString& valueMode,const QVector<VtmPlot::TimeGap>& gaps,bool preserveExactText=true) {
    const GapIntervalIndex indexedGaps(gaps);
    return buildBlockTreeIndexed(std::move(samples),valueMode,indexedGaps,preserveExactText);
}

inline BlockSelection selectBlockTreeIndexed(const BlockTree& tree,const QString& id,const QString& session,
    qint64 fromNs,qint64 toNs,int pixelWidth,const GapIntervalIndex& gaps) {
    BlockSelection selected;if(tree.root<0)return selected;pixelWidth=qMax(1,pixelWidth);
    const auto pixel=[&](qint64 time) {
        const long double span=qMax<long double>(1,static_cast<long double>(toNs)-fromNs);
        const auto value=qint64(std::floor((static_cast<long double>(time)-fromNs)*pixelWidth/span));
        return qBound<qint64>(qint64(0),value,qint64(pixelWidth-1));
    };
    std::function<void(qint32)> visit=[&](qint32 index) {
        const auto& node=tree.nodes[index];++selected.summaryNodesRead;
        if(node.maxTimeNs<fromNs||node.minTimeNs>toNs)return;
        const bool inside=node.minTimeNs>=fromNs&&node.maxTimeNs<=toNs;
        bool currentWindowGap=false;
        if(node.mergeable&&inside&&pixel(node.minTimeNs)==pixel(node.maxTimeNs)) {
            const auto first=typedFromPoint(node.first,id,session),last=typedFromPoint(node.last,id,session);
            currentWindowGap=gapBetween(first,last,gaps);
        }
        if(node.mergeable&&inside&&pixel(node.minTimeNs)==pixel(node.maxTimeNs)&&!currentWindowGap) {
            QVector<Point> points{node.first,node.min,node.max,node.last};
            std::stable_sort(points.begin(),points.end(),[](const auto& a,const auto& b){
                if(a.timeNs!=b.timeNs)return a.timeNs<b.timeNs;
                if(a.sequence!=b.sequence)return a.sequence<b.sequence;
                return a.logicalFrame<b.logicalFrame;
            });
            for(const auto& point:points)selected.summarySamples.append(typedFromPoint(point,id,session));
            return;
        }
        if(node.left>=0&&node.right>=0) {visit(node.left);visit(node.right);return;}
        if(node.firstOrdinal<0||node.count<=0)return;
        selected.refineRanges.append({quint32(node.firstOrdinal),quint32(node.count)});
        selected.refinedSamples+=node.count;
    };
    visit(tree.root);return selected;
}

inline BlockSelection selectBlockTree(const BlockTree& tree,const QString& id,const QString& session,
    qint64 fromNs,qint64 toNs,int pixelWidth) {
    const QVector<VtmPlot::TimeGap> noGaps;const GapIntervalIndex emptyIndex(noGaps);
    return selectBlockTreeIndexed(tree,id,session,fromNs,toNs,pixelWidth,emptyIndex);
}

inline void writePoint(QDataStream& out,const Point& point) {
    out<<point.timeNs<<point.sequence<<point.segment<<qint32(point.logicalFrame)<<point.engineeringValue<<point.engineeringText
       <<qint32(point.quality)<<quint8(point.numericValid)<<point.session<<point.clockDomain<<point.source<<point.channel
       <<point.enumText<<point.rawValue;
}
inline bool readPoint(QDataStream& in,Point* point) {
    qint32 logical=0,quality=0;quint8 valid=0;
    in>>point->timeNs>>point->sequence>>point->segment>>logical>>point->engineeringValue>>point->engineeringText>>quality>>valid
      >>point->session>>point->clockDomain>>point->source>>point->channel>>point->enumText>>point->rawValue;
    if(in.status()!=QDataStream::Ok||valid>1||quality<int(DataQuality::Invalid)||quality>int(DataQuality::ParseError))return false;
    point->logicalFrame=logical;point->quality=DataQuality(quality);point->numericValid=bool(valid);return true;
}
inline QByteArray serializeBlockTree(const BlockTree& tree) {
    QHash<QString,qint32> dictionaryIndexes;QVector<QString> dictionary;
    const auto intern=[&](const QString& value) {
        const auto found=dictionaryIndexes.constFind(value);if(found!=dictionaryIndexes.cend())return *found;
        const qint32 index=dictionary.size();dictionary.append(value);dictionaryIndexes.insert(value,index);return index;
    };
    for(const auto& node:tree.nodes)if(node.mergeable)
        for(const auto* point:{&node.first,&node.min,&node.max,&node.last}) {
            intern(point->engineeringText);intern(point->session);intern(point->clockDomain);
            intern(point->source);intern(point->channel);intern(point->enumText);intern(point->rawValue);
        }
    QByteArray bytes;QDataStream out(&bytes,QIODevice::WriteOnly);out.setVersion(QDataStream::Qt_6_0);
    out.setByteOrder(QDataStream::LittleEndian);
    out<<blockSummaryMagic<<blockSummaryVersion<<tree.valueMode<<qint64(tree.sampleCount)<<qint32(tree.root)<<qint32(tree.nodes.size());
    out<<qint32(dictionary.size());for(const auto& value:dictionary)out<<value;
    for(const auto& node:tree.nodes) {
        out<<qint32(node.left)<<qint32(node.right)<<node.firstOrdinal<<node.minTimeNs<<node.maxTimeNs<<node.count<<quint8(node.mergeable);
        const auto writeCompactPoint=[&](const Point& point) {
            out<<point.timeNs<<point.sequence<<point.segment<<qint32(point.logicalFrame)<<point.engineeringValue
               <<qint32(point.quality)<<quint8(point.numericValid)<<dictionaryIndexes.value(point.engineeringText)
               <<dictionaryIndexes.value(point.session)<<dictionaryIndexes.value(point.clockDomain)
               <<dictionaryIndexes.value(point.source)<<dictionaryIndexes.value(point.channel)
               <<dictionaryIndexes.value(point.enumText)<<dictionaryIndexes.value(point.rawValue);
        };
        if(node.mergeable){writeCompactPoint(node.first);writeCompactPoint(node.min);writeCompactPoint(node.max);writeCompactPoint(node.last);}
    }
    return out.status()==QDataStream::Ok?bytes:QByteArray{};
}
inline std::optional<BlockTree> deserializeBlockTree(const QByteArray& bytes,const QString& expectedMode,qint64 expectedCount) {
    if(bytes.isEmpty()||bytes.size()>32*1024*1024)return {};
    QDataStream in(bytes);in.setVersion(QDataStream::Qt_6_0);in.setByteOrder(QDataStream::LittleEndian);
    quint32 magic=0;quint16 version=0;qint64 count=0;qint32 root=-1,nodeCount=0;QString mode;
    in>>magic>>version>>mode>>count>>root>>nodeCount;
    if(in.status()!=QDataStream::Ok||magic!=blockSummaryMagic||version!=blockSummaryVersion||mode!=expectedMode
        ||count!=expectedCount||nodeCount<=0||nodeCount>maximumSummaryNodes||root<0||root>=nodeCount)return {};
    qint32 dictionaryCount=0;in>>dictionaryCount;
    if(in.status()!=QDataStream::Ok||dictionaryCount<0||dictionaryCount>expectedCount*8+16)return {};
    QVector<QString> dictionary;dictionary.reserve(dictionaryCount);
    for(int index=0;index<dictionaryCount;++index){QString value;in>>value;if(in.status()!=QDataStream::Ok)return {};dictionary.append(std::move(value));}
    const auto readCompactPoint=[&](Point* point) {
        qint32 logical=0,quality=0,engineeringText=0,session=0,clock=0,source=0,channel=0,enumText=0,rawValue=0;quint8 valid=0;
        in>>point->timeNs>>point->sequence>>point->segment>>logical>>point->engineeringValue>>quality>>valid
          >>engineeringText>>session>>clock>>source>>channel>>enumText>>rawValue;
        if(in.status()!=QDataStream::Ok||valid>1||quality<int(DataQuality::Invalid)||quality>int(DataQuality::ParseError)
            ||engineeringText<0||engineeringText>=dictionary.size()||session<0||session>=dictionary.size()
            ||clock<0||clock>=dictionary.size()||source<0||source>=dictionary.size()||channel<0||channel>=dictionary.size()
            ||enumText<0||enumText>=dictionary.size()||rawValue<0||rawValue>=dictionary.size())return false;
        point->logicalFrame=logical;point->quality=DataQuality(quality);point->numericValid=bool(valid);
        point->engineeringText=dictionary[engineeringText];point->session=dictionary[session];point->clockDomain=dictionary[clock];
        point->source=dictionary[source];point->channel=dictionary[channel];point->enumText=dictionary[enumText];point->rawValue=dictionary[rawValue];
        return true;
    };
    BlockTree tree;tree.valueMode=mode;tree.sampleCount=count;tree.root=root;tree.nodes.reserve(nodeCount);
    for(int index=0;index<nodeCount;++index) {
        Node node;qint32 left=-1,right=-1;quint8 mergeable=0;
        in>>left>>right>>node.firstOrdinal>>node.minTimeNs>>node.maxTimeNs>>node.count>>mergeable;
        if(in.status()!=QDataStream::Ok||mergeable>1||left>=index||right>=index||left< -1||right< -1
            ||node.count<1||node.firstOrdinal<0||qint64(node.firstOrdinal)+node.count>count)return {};
        node.left=left;node.right=right;node.mergeable=bool(mergeable);
        if(node.mergeable&&(!readCompactPoint(&node.first)||!readCompactPoint(&node.min)
            ||!readCompactPoint(&node.max)||!readCompactPoint(&node.last)))return {};
        if(left<0&&right<0) {if(node.count>blockLeafSamples)return {};}
        else if(left<0||right<0)return {};
        tree.nodes.append(std::move(node));
    }
    if(in.status()!=QDataStream::Ok||!in.atEnd())return {};
    for(int index=0;index<tree.nodes.size();++index) {
        const auto& node=tree.nodes[index];
        if(node.left<0&&node.right<0) {
            if(node.count>blockLeafSamples)return {};
        } else {
            const auto& left=tree.nodes[node.left];const auto& right=tree.nodes[node.right];
            if(node.count!=left.count+right.count||node.minTimeNs!=qMin(left.minTimeNs,right.minTimeNs)
                ||node.maxTimeNs!=qMax(left.maxTimeNs,right.maxTimeNs)||node.firstOrdinal!=left.firstOrdinal
                ||right.firstOrdinal!=node.firstOrdinal+left.count)return {};
        }
    }
    if(tree.nodes[tree.root].count!=expectedCount||tree.nodes[tree.root].firstOrdinal!=0)return {};
    return tree;
}

} // namespace HistoryTrendSummary
