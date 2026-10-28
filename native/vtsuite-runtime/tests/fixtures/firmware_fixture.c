#include <stdint.h>

typedef struct {
    int theta0_sum[2];
} NavSensorCalibType;

volatile NavSensorCalibType NavSensorCalib = {{1, 2}};

typedef int32_t MatrixRow[3];
typedef MatrixRow Matrix6x3[6];
typedef Matrix6x3 Matrix6x3Alias;
volatile Matrix6x3Alias MutableMatrix6x3 = {
    {101, 102, 103}, {201, 202, 203}, {301, 302, 303},
    {401, 402, 403}, {501, 502, 503}, {601, 602, 603}
};

typedef const uint16_t ConstWord;
typedef volatile ConstWord QualifiedWord;
QualifiedWord QualifiedVector[4] = {11, 22, 33, 44};

typedef volatile uint16_t NestedRow[3];
typedef NestedRow NestedRows[2];
typedef struct {
    NestedRows nested;
} NestedArrays;
volatile NestedArrays NestedArrayContainer = {{{7, 8, 9}, {10, 11, 12}}};

int main(void)
{
    return NavSensorCalib.theta0_sum[0] + MutableMatrix6x3[0][0]
        + QualifiedVector[0] + NestedArrayContainer.nested[0][0];
}
