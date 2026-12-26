#pragma once

#include "Observation.h"

namespace VtmHistory::StateTransitionCore {

// Decode only a Signed value. For threshold comparisons pass a comparable
// scalar and a finite bound. Do not round stored integers through double.
[[nodiscard]] qint64 signedBits(const Value& value);
[[nodiscard]] int compareIntegerToDouble(const Value& integer,double threshold);

// State indexes contain only scalar observations whose value can be compared
// without losing its stored integer type. Arrays, nulls and non-finite reals
// break the run; callers must not treat them as a state value.
[[nodiscard]] bool isComparableValue(const Value& value);

// A stored value is a transition sample only when the decoder says the
// variable applies to this frame and the selected value is an exact scalar.
// NotApplicable means the prior held value must not generate a transition.
[[nodiscard]] bool isValidObservationValue(const Observation& observation,
    const Value& selectedValue);

// Uses exact Signed and Unsigned bits, including cross-signedness and integer
// versus binary-real comparisons. Presentation strings and doubles are never
// used as a substitute for a stored integer.
[[nodiscard]] bool sameValue(const Value& left,const Value& right);

// Three-way ordering for comparable scalar values, including exact integers.
// Used when choosing typed minima and maxima for dense activity summaries.
[[nodiscard]] int compareValues(const Value& left,const Value& right);

} // namespace VtmHistory::StateTransitionCore
