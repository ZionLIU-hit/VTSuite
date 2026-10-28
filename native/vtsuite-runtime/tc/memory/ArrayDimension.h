#pragma once

#include <QtGlobal>

namespace vtc {

// One dimension of a statically bounded DWARF array. Bounds are inclusive;
// byte_stride is the distance between adjacent elements in this dimension.
// bit_stride is retained for accurate SymbolDB serialization, while only
// byte-aligned strides can be expanded into byte-addressable symbols.
struct ArrayDimension {
    qint64 lowerBound{0};
    qint64 upperBound{-1};
    quint64 elementCount{0};
    qint64 byteStride{0};
    qint64 bitStride{0};
};

} // namespace vtc
