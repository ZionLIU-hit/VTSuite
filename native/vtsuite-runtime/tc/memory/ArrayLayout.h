#pragma once

#include "ArrayDimension.h"
#include <QList>
#include <limits>

namespace vtc::memory_internal {

// Byte extents use absolute strides. Address expansion still applies the
// original stride direction and checks the base address separately.
inline bool checkedMultiply(quint64 left, quint64 right, quint64 *result) {
    if (!result || (right && left > std::numeric_limits<quint64>::max() / right))
        return false;
    *result = left * right;
    return true;
}

inline bool checkedAdd(quint64 left, quint64 right, quint64 *result) {
    if (!result || left > std::numeric_limits<quint64>::max() - right)
        return false;
    *result = left + right;
    return true;
}

inline quint64 strideMagnitude(qint64 stride) {
    return stride >= 0 ? quint64(stride) : quint64(-(stride + 1)) + 1;
}

inline bool checkedElementProduct(const QList<ArrayDimension> &dimensions,
                           quint64 *product) {
    if (!product) return false;
    *product = 1;
    for (const auto &dimension : dimensions) {
        if (!dimension.elementCount
            || !checkedMultiply(*product, dimension.elementCount, product))
            return false;
    }
    return !dimensions.isEmpty();
}

inline bool arrayExtent(const QList<ArrayDimension> &dimensions, quint64 scalarSize,
                 quint64 *extent) {
    if (!extent || dimensions.isEmpty() || !scalarSize) return false;
    quint64 lastByte = 0;
    for (const auto &dimension : dimensions) {
        if (!dimension.elementCount || !dimension.byteStride) return false;
        quint64 dimensionEnd = 0;
        if (!checkedMultiply(dimension.elementCount - 1,
                             strideMagnitude(dimension.byteStride),
                             &dimensionEnd)
            || !checkedAdd(lastByte, dimensionEnd, &lastByte))
            return false;
    }
    return checkedAdd(lastByte, scalarSize, extent);
}

} // namespace vtc::memory_internal
