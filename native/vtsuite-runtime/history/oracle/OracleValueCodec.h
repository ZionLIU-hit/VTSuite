#pragma once

#include "history/simple/Observation.h"
#include <QByteArray>

namespace VtmOracle {
QByteArray encodeValue(const VtmHistory::Value& value);
VtmHistory::Value decodeValue(VtmHistory::ValueKind kind, const QByteArray& bytes);
}
