#include "StateTransitionCore.h"

#include <cmath>
#include <cstring>
#include <limits>

namespace VtmHistory::StateTransitionCore {
namespace {
qint64 signedBits(const Value& value)
{
    qint64 result=0;
    std::memcpy(&result,&value.bits,sizeof(result));
    return result;
}

int compareIntegerToDouble(const Value& integer,double threshold)
{
    if(!std::isfinite(threshold))return 0;
    if(integer.kind==ValueKind::Signed) {
        const qint64 exact=signedBits(integer);
        const double lower=-std::ldexp(1.0,63),upper=std::ldexp(1.0,63);
        if(threshold<lower)return 1;
        if(threshold>=upper)return -1;
        double whole=0.0;const double fraction=std::modf(threshold,&whole);
        const qint64 floorValue=qint64(whole);
        if(exact<floorValue)return -1;
        if(exact>floorValue)return 1;
        if(fraction>0.0)return -1;
        if(fraction<0.0)return 1;
        return 0;
    }
    if(integer.kind==ValueKind::Unsigned) {
        const quint64 exact=integer.bits;
        if(threshold<0.0)return 1;
        const double upper=std::ldexp(1.0,64);
        if(threshold>=upper)return -1;
        double whole=0.0;const double fraction=std::modf(threshold,&whole);
        const quint64 floorValue=quint64(whole);
        if(exact<floorValue)return -1;
        if(exact>floorValue)return 1;
        return fraction>0.0?-1:0;
    }
    const double value=integer.number();
    return value<threshold?-1:(value>threshold?1:0);
}
} // namespace

bool isComparableValue(const Value& value)
{
    if(value.kind==ValueKind::Signed||value.kind==ValueKind::Unsigned)return true;
    return value.kind==ValueKind::Real&&std::isfinite(value.number());
}

bool isValidObservationValue(const Observation& observation,const Value& selectedValue)
{
    return observation.quality==DataQuality::Valid
        &&observation.applicability!=TelemetryApplicability::NotApplicable
        &&isComparableValue(selectedValue);
}

int compareValues(const Value& left,const Value& right)
{
    if(!isComparableValue(left)||!isComparableValue(right))return 0;
    if(left.kind==right.kind) {
        if(left.kind==ValueKind::Signed) {
            const qint64 a=signedBits(left),b=signedBits(right);
            return a<b?-1:(a>b?1:0);
        }
        if(left.kind==ValueKind::Unsigned)
            return left.bits<right.bits?-1:(left.bits>right.bits?1:0);
        const double a=left.number(),b=right.number();
        return a<b?-1:(a>b?1:0);
    }
    const bool leftInteger=left.kind==ValueKind::Signed||left.kind==ValueKind::Unsigned;
    const bool rightInteger=right.kind==ValueKind::Signed||right.kind==ValueKind::Unsigned;
    if(leftInteger&&rightInteger) {
        if(left.kind==ValueKind::Signed) {
            const qint64 exact=signedBits(left);
            if(exact<0)return -1;
            const quint64 value=quint64(exact);
            return value<right.bits?-1:(value>right.bits?1:0);
        }
        const qint64 exact=signedBits(right);
        if(exact<0)return 1;
        const quint64 value=quint64(exact);
        return left.bits<value?-1:(left.bits>value?1:0);
    }
    if(leftInteger)return compareIntegerToDouble(left,right.number());
    if(rightInteger)return -compareIntegerToDouble(right,left.number());
    const double a=left.number(),b=right.number();
    return a<b?-1:(a>b?1:0);
}

bool sameValue(const Value& left,const Value& right)
{
    return isComparableValue(left)&&isComparableValue(right)&&compareValues(left,right)==0;
}
} // namespace VtmHistory::StateTransitionCore
