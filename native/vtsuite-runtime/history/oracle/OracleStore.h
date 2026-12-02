#pragma once
#include "OracleValueCodec.h"

namespace VtmOracle {
struct Packet {
    qint64 sequence = 0;
    qint64 receiveNs = 0;
    qint64 monotonicNs = 0;
    QString source, channel, epoch;
    QByteArray raw;
};

}
