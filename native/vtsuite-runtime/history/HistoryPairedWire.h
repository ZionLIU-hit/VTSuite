#pragma once

#include <QJsonObject>
#include <QString>

#include <span>

namespace vtsuite {

// Pair identity keeps observation-level fields separate from interned stream
// identity. The paired wire packs the context index and numeric segment per
// axis, then sends only the streams referenced by retained points.
struct PairContext {
  QString session,source,channel,clockDomain,segment,timeSegment;
};

struct PairSampleIdentity {
  qint64 timeNs=0,sequence=0;
  int logicalFrame=0,ordinal=0,context=0;
  bool identifiable=false;
};

struct CompactPairPoint {
  qint64 timestampNs=0;
  double x=0,y=0,z=0;
  PairSampleIdentity xIdentity,yIdentity,zIdentity;
  bool breakBefore=false;
};

// Returns a versioned JSON envelope for the selected VTM representatives.
// `payload` is qCompress level-1 output without Qt's four-byte size prefix;
// point records are little-endian and use a stream table plus per-axis integer
// segment fields to avoid repeating long source/session identities.
QJsonObject encodeHistoryPairedWire(std::span<const CompactPairPoint> retained,
                                    std::span<const PairContext> contexts,
                                    bool xyz);

} // namespace vtsuite
