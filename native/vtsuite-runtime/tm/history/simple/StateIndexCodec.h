#pragma once

#include "Observation.h"
#include "ObservationBlockCodec.h"

#include <QByteArray>
#include <QVector>

class QDataStream;

namespace VtmHistory::StateIndexCodec {

inline constexpr quint32 formatVersion=2;
// BlockCodec permits several logical frames and ordinals for one raw packet.
inline constexpr int eventsPerObservationBlock=8*BlockCodec::samplesPerBlock;

// The payload contains numeric identifiers, keys and typed bits only. State
// names stay in variable_dictionary and are resolved when a UI needs them.
QByteArray encode(const QVector<StateTransitionEvent>& events);
QVector<StateTransitionEvent> decode(const QByteArray& payload);

// Reversible typed scalar serialization shared with the block writer and
// coverage frontier. Array payloads are rejected: state indexes are scalar.
void writeValue(QDataStream& stream,const Value& value);
bool readValue(QDataStream& stream,Value* value);

} // namespace VtmHistory::StateIndexCodec
