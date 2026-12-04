#include "ObservationReducer.h"
#include "StateTransitionCore.h"

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <utility>

namespace VtmHistory::SimplePlot {
namespace {
bool isInteger(const Value& value) {
    return value.kind==ValueKind::Signed||value.kind==ValueKind::Unsigned;
}

bool isScalarNumber(const Value& value) {
    return StateTransitionCore::isComparableValue(value);
}

int compareValues(const Value& left,const Value& right) {
    return StateTransitionCore::compareValues(left,right);
}

std::optional<Value> selectedValue(const Observation& observation,const Window& window) {
    if(window.state) {
        if(isInteger(observation.raw))return observation.raw;
        if(observation.raw.kind==ValueKind::Null) {
            if(isInteger(observation.engineering))return observation.engineering;
            if(observation.engineering.kind==ValueKind::Real) {
                const double code=observation.engineering.number();
                constexpr double maximumExactIntegerCode=9007199254740992.0; // 2^53
                if(std::isfinite(code)&&std::trunc(code)==code&&std::abs(code)<=maximumExactIntegerCode)
                    return observation.engineering;
            }
        }
        return {};
    }
    const Value& value=window.valueMode==ValueMode::Raw?observation.raw:observation.engineering;
    return isScalarNumber(value)?std::optional<Value>(value):std::nullopt;
}

bool validValue(const Observation& observation,const Window& window) {
    const auto value=selectedValue(observation,window);
    return value&&StateTransitionCore::isValidObservationValue(observation,*value);
}

bool sameIdentity(const Observation& left,const Observation& right) {
    return left.variable==right.variable&&left.sequence==right.sequence
        &&left.logical==right.logical&&left.ordinal==right.ordinal;
}

bool orderedBefore(const Observation& left,const Observation& right) {
    if(left.timeNs!=right.timeNs)return left.timeNs<right.timeNs;
    if(left.sequence!=right.sequence)return left.sequence<right.sequence;
    if(left.logical!=right.logical)return left.logical<right.logical;
    return left.ordinal<right.ordinal;
}

struct GapSeries {
    QVector<ContinuityGap> intervals;
    QVector<qint64> prefixMaxTo;

    bool crosses(qint64 fromNs,qint64 toNs)const {
        qsizetype low=0,high=intervals.size();
        while(low<high) {
            const qsizetype middle=low+(high-low)/2;
            if(intervals[middle].fromNs<toNs)low=middle+1;else high=middle;
        }
        return low>0&&prefixMaxTo[low-1]>fromNs;
    }
};

class GapIndex {
public:
    explicit GapIndex(const QVector<ContinuityGap>& gaps) {
        QHash<qint64,QVector<ContinuityGap>> grouped;
        for(const auto& gap:gaps) {
            if(gap.fromNs>=gap.toNs)continue;
            if(gap.domain)grouped[*gap.domain].append(gap);
            else wildcard_.intervals.append(gap);
        }
        build(&wildcard_);
        for(auto it=grouped.cbegin();it!=grouped.cend();++it) {
            GapSeries series;series.intervals=it.value();build(&series);exact_.insert(it.key(),std::move(series));
        }
    }

    bool crosses(qint64 fromNs,qint64 toNs,qint64 domain)const {
        if(wildcard_.crosses(fromNs,toNs))return true;
        const auto found=exact_.constFind(domain);
        return found!=exact_.cend()&&found->crosses(fromNs,toNs);
    }

private:
    static void build(GapSeries* series) {
        if(!series||series->intervals.isEmpty())return;
        std::sort(series->intervals.begin(),series->intervals.end(),[](const auto& left,const auto& right){
            return left.fromNs!=right.fromNs?left.fromNs<right.fromNs:left.toNs<right.toNs;
        });
        series->prefixMaxTo.reserve(series->intervals.size());
        qint64 maxTo=std::numeric_limits<qint64>::min();
        for(const auto& interval:series->intervals) {
            maxTo=qMax(maxTo,interval.toNs);series->prefixMaxTo.append(maxTo);
        }
    }

    GapSeries wildcard_;
    QHash<qint64,GapSeries> exact_;
};
}

struct ObservationReducer::Impl {
    struct NumericRun {
        bool active=false;
        qint64 pixel=0;
        bool breakBefore=false;
        ReducedPoint first,minimum,maximum,last;
        Value minimumValue,maximumValue;
    };

    struct StateBucket {
        bool active=false,dense=false;
        qint64 pixel=0;
        ReducedPoint first;
        Observation last;
        Value currentCode,minimumCode,maximumCode;
        qint64 activityFromNs=0,activityToNs=0;
        quint64 transitionCount=0;
        QVector<ReducedPoint> sparseTransitions;
    };

    struct InvalidRun {
        bool active=false;
        qint64 pixel=0;
        ReducedPoint first,last;
    };

    qint64 variableKey=0;
    Window window;
    GapIndex gapIndex;
    Statistics statistics;
    QVector<ReducedPoint> output;
    NumericRun numericRun;
    StateBucket stateBucket;
    InvalidRun invalidRun;
    std::optional<Observation> previous;
    bool forceBreakNext=false,finished=false;

    Impl(qint64 variable,Window request)
        :variableKey(variable),window(std::move(request)),gapIndex(window.gaps) {
        if(variableKey<=0)throw std::invalid_argument("ObservationReducer requires a positive stable variable key");
        if(window.recordingSessionId.isEmpty())throw std::invalid_argument("ObservationReducer requires a recording session identity");
        if(window.fromNs>window.toNs)throw std::invalid_argument("ObservationReducer window has reversed time bounds");
        if(window.pixelWidth<=0)throw std::invalid_argument("ObservationReducer pixel width must be positive");
        // A reducer is scoped to one session/variable/domain segment. Most
        // segments are short, so reserving the full pixel budget per segment
        // multiplies empty capacity by segment count before any samples arrive.
        output.reserve(16);
    }

    qint64 pixelFor(qint64 timeNs)const {
        if(window.toNs<=window.fromNs)return 0;
        const long double elapsed=static_cast<long double>(timeNs)-window.fromNs;
        const long double span=static_cast<long double>(window.toNs)-window.fromNs;
        const qint64 pixel=qint64(std::floor(elapsed*window.pixelWidth/span));
        return qBound<qint64>(qint64(0),pixel,qint64(window.pixelWidth-1));
    }

    ReducedPoint point(const Observation& observation,bool breakBefore=false)const {
        ReducedPoint result;result.recordingSessionId=window.recordingSessionId;
        result.observation=observation;result.breakBefore=breakBefore;return result;
    }

    void appendOutput(ReducedPoint point) {
        output.append(std::move(point));
    }

    void flushNumeric() {
        if(!numericRun.active)return;
        std::array<ReducedPoint,4> picked{numericRun.first,numericRun.minimum,numericRun.maximum,numericRun.last};
        std::sort(picked.begin(),picked.end(),[](const auto& left,const auto& right){
            return orderedBefore(left.observation,right.observation);
        });
        bool firstOutput=true;
        std::optional<Observation> lastIdentity;
        for(const auto& selected:picked) {
            if(lastIdentity&&sameIdentity(*lastIdentity,selected.observation))continue;
            ReducedPoint outputPoint=selected;
            outputPoint.breakBefore=firstOutput&&numericRun.breakBefore;
            appendOutput(std::move(outputPoint));lastIdentity=selected.observation;firstOutput=false;
        }
        numericRun=NumericRun{};
    }

    void flushState() {
        if(!stateBucket.active)return;
        if(stateBucket.dense) {
            appendOutput(stateBucket.first);
            auto densePoint=point(stateBucket.last);
            densePoint.denseStateActivity=true;densePoint.transitionCount=stateBucket.transitionCount;
            densePoint.activityMinimumCode=stateBucket.minimumCode;densePoint.activityMaximumCode=stateBucket.maximumCode;
            densePoint.activityFromNs=stateBucket.activityFromNs;densePoint.activityToNs=stateBucket.activityToNs;
            appendOutput(std::move(densePoint));
            ++statistics.denseStateBuckets;
        } else {
            appendOutput(stateBucket.first);
            Observation lastOutput=stateBucket.first.observation;
            for(auto& transition:stateBucket.sparseTransitions) {
                if(sameIdentity(lastOutput,transition.observation))continue;
                lastOutput=transition.observation;
                appendOutput(std::move(transition));
            }
            if(!sameIdentity(lastOutput,stateBucket.last))
                appendOutput(point(stateBucket.last));
        }
        stateBucket=StateBucket{};
    }

    void flushInvalid() {
        if(!invalidRun.active)return;
        appendOutput(invalidRun.first);
        if(!sameIdentity(invalidRun.first.observation,invalidRun.last.observation))
            appendOutput(invalidRun.last);
        ++statistics.invalidRuns;
        invalidRun=InvalidRun{};
        forceBreakNext=true;
    }

    bool contextBreak(const Observation& current)const {
        if(!previous)return false;
        return current.domain!=previous->domain||current.quality!=previous->quality
            ||current.applicability!=previous->applicability
            ||validValue(current,window)!=validValue(*previous,window)
            ||(window.preserveContinuity&&gapIndex.crosses(previous->timeNs,current.timeNs,current.domain));
    }

    void appendInvalid(const Observation& observation,bool contextChanged,bool breakBefore) {
        flushNumeric();flushState();++statistics.invalidObservations;
        const qint64 pixel=pixelFor(observation.timeNs);
        if(invalidRun.active&&(contextChanged||pixel!=invalidRun.pixel
            ||observation.quality!=invalidRun.last.observation.quality
            ||observation.applicability!=invalidRun.last.observation.applicability
            ||observation.domain!=invalidRun.last.observation.domain))flushInvalid();
        if(!invalidRun.active) {
            invalidRun.active=true;invalidRun.pixel=pixel;
            invalidRun.first=invalidRun.last=point(observation,breakBefore||!previous);
        } else invalidRun.last=point(observation,true);
        forceBreakNext=true;
    }

    void appendNumeric(const Observation& observation,const Value& value,bool breakBefore) {
        const qint64 pixel=pixelFor(observation.timeNs);
        if(numericRun.active&&(pixel!=numericRun.pixel||breakBefore))flushNumeric();
        const auto current=point(observation,breakBefore);
        if(!numericRun.active) {
            numericRun.active=true;numericRun.pixel=pixel;numericRun.breakBefore=breakBefore;
            numericRun.first=numericRun.minimum=numericRun.maximum=numericRun.last=current;
            numericRun.minimumValue=numericRun.maximumValue=value;return;
        }
        if(compareValues(value,numericRun.minimumValue)<0) {
            numericRun.minimumValue=value;numericRun.minimum=current;
        }
        if(compareValues(value,numericRun.maximumValue)>0) {
            numericRun.maximumValue=value;numericRun.maximum=current;
        }
        numericRun.last=current;
    }

    void appendState(const Observation& observation,const Value& code,bool breakBefore) {
        const qint64 pixel=pixelFor(observation.timeNs);
        if(stateBucket.active&&(pixel!=stateBucket.pixel||breakBefore))flushState();
        if(!stateBucket.active) {
            stateBucket.active=true;stateBucket.pixel=pixel;stateBucket.first=point(observation,breakBefore);
            stateBucket.last=observation;stateBucket.currentCode=stateBucket.minimumCode=stateBucket.maximumCode=code;
            stateBucket.activityFromNs=stateBucket.activityToNs=observation.timeNs;return;
        }
        if(compareValues(code,stateBucket.currentCode)!=0) {
            ++stateBucket.transitionCount;++statistics.stateTransitions;stateBucket.currentCode=code;
            if(stateBucket.transitionCount<=ObservationReducer::maxSparseStateTransitionsPerPixel)
                stateBucket.sparseTransitions.append(point(observation));
            else {stateBucket.dense=true;stateBucket.sparseTransitions.clear();}
        }
        if(compareValues(code,stateBucket.minimumCode)<0)stateBucket.minimumCode=code;
        if(compareValues(code,stateBucket.maximumCode)>0)stateBucket.maximumCode=code;
        stateBucket.last=observation;stateBucket.activityToNs=observation.timeNs;
    }

    AppendResult append(const Observation& observation) {
        if(finished)return AppendResult::AlreadyFinished;
        ++statistics.observationsVisited;
        if(observation.variable!=variableKey)return AppendResult::WrongVariable;
        if(observation.timeNs<window.fromNs||observation.timeNs>window.toNs)return AppendResult::OutsideWindow;
        if(previous&&sameIdentity(*previous,observation))
            return *previous==observation?AppendResult::Duplicate:AppendResult::IdentityConflict;
        if(previous&&orderedBefore(observation,*previous))return AppendResult::OutOfOrder;
        ++statistics.observationsInWindow;

        const bool broken=contextBreak(observation);
        const bool startsBrokenRun=broken||forceBreakNext;
        const auto value=selectedValue(observation,window);
        if(observation.quality!=DataQuality::Valid||observation.applicability==TelemetryApplicability::NotApplicable||!value) {
            appendInvalid(observation,broken,startsBrokenRun);previous=observation;return AppendResult::Accepted;
        }
        flushInvalid();
        if(startsBrokenRun){flushNumeric();flushState();}
        forceBreakNext=false;
        if(window.state||window.preserveTransitions)appendState(observation,*value,startsBrokenRun);
        else appendNumeric(observation,*value,startsBrokenRun);
        previous=observation;return AppendResult::Accepted;
    }

    QVector<ReducedPoint> finish() {
        if(!finished) {
            flushNumeric();flushState();flushInvalid();finished=true;statistics.outputPoints=output.size();
        }
        return std::move(output);
    }
};

ObservationReducer::ObservationReducer(qint64 variableKey,Window window)
    :impl_(std::make_unique<Impl>(variableKey,std::move(window))) {}
ObservationReducer::~ObservationReducer()=default;
ObservationReducer::ObservationReducer(ObservationReducer&&) noexcept=default;
ObservationReducer& ObservationReducer::operator=(ObservationReducer&&) noexcept=default;
AppendResult ObservationReducer::append(const Observation& observation) {
    return impl_?impl_->append(observation):AppendResult::AlreadyFinished;
}
QVector<ReducedPoint> ObservationReducer::finish() {
    return impl_?impl_->finish():QVector<ReducedPoint>{};
}
const Statistics& ObservationReducer::stats()const {
    static const Statistics empty{};return impl_?impl_->statistics:empty;
}
const Window& ObservationReducer::window()const {
    if(!impl_)throw std::logic_error("Moved-from ObservationReducer has no window");return impl_->window;
}
qint64 ObservationReducer::variableKey()const {
    return impl_?impl_->variableKey:0;
}

} // namespace VtmHistory::SimplePlot
