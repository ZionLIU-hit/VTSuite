#include "StateIndexCodec.h"

#include <QDataStream>
#include <QIODevice>
#include <QtEndian>
#include <cmath>
#include <stdexcept>
#include <utility>

namespace VtmHistory::StateIndexCodec {
namespace {
constexpr quint32 magic=0x56545345; // VTSE
constexpr int maximumPayloadBytes=1024*1024;

void checkStream(QDataStream& stream)
{
    if(stream.status()!=QDataStream::Ok)
        throw std::runtime_error("State-index event block is truncated or invalid.");
}

void writeKey(QDataStream& stream,const StateEventKey& key)
{
    stream<<key.timeNs<<key.sequence<<qint32(key.logical)<<qint32(key.ordinal)<<key.domainKey;
}

bool readKey(QDataStream& stream,StateEventKey* key)
{
    qint32 logical=0,ordinal=0;
    stream>>key->timeNs>>key->sequence>>logical>>ordinal>>key->domainKey;
    key->logical=logical;key->ordinal=ordinal;
    return stream.status()==QDataStream::Ok&&key->sequence>=1
        &&key->logical>=0&&key->ordinal>=0&&key->domainKey>=0;
}

void writeEvent(QDataStream& stream,const StateTransitionEvent& event)
{
    if(event.hasPreviousValue&&!event.hasPreviousKey)
        throw std::runtime_error("A typed previous state value requires its observation identity.");
    stream<<quint8(event.kind)<<quint8(event.valueMode);
    writeKey(stream,event.key);
    stream<<event.hasPreviousKey;
    if(event.hasPreviousKey)writeKey(stream,event.previousKey);
    stream<<event.hasPreviousValue;
    if(event.hasPreviousValue)writeValue(stream,event.previousValue);
    stream<<event.hasCurrentValue;
    if(event.hasCurrentValue)writeValue(stream,event.currentValue);
}

bool readEvent(QDataStream& stream,StateTransitionEvent* event)
{
    quint8 kind=0,mode=0;
    stream>>kind>>mode;
    if(stream.status()!=QDataStream::Ok
        ||kind>quint8(StateEventKind::Recovery)||mode>quint8(StateValueMode::Raw)
        ||!readKey(stream,&event->key))return false;
    event->kind=StateEventKind(kind);event->valueMode=StateValueMode(mode);
    stream>>event->hasPreviousKey;
    if(event->hasPreviousKey&&!readKey(stream,&event->previousKey))return false;
    stream>>event->hasPreviousValue;
    if(event->hasPreviousValue&&(!event->hasPreviousKey
        ||!readValue(stream,&event->previousValue)))return false;
    stream>>event->hasCurrentValue;
    if(event->hasCurrentValue&&!readValue(stream,&event->currentValue))return false;
    return stream.status()==QDataStream::Ok;
}
} // namespace

void writeValue(QDataStream& stream,const Value& value)
{
    if(value.kind!=ValueKind::Signed&&value.kind!=ValueKind::Unsigned&&value.kind!=ValueKind::Real)
        throw std::runtime_error("State-index values must be exact signed, unsigned or finite real scalars.");
    if(value.kind==ValueKind::Real&&!std::isfinite(value.number()))
        throw std::runtime_error("State-index real values must be finite.");
    stream<<quint8(value.kind)<<value.bits;
}

bool readValue(QDataStream& stream,Value* value)
{
    if(!value)return false;
    quint8 kind=0;quint64 bits=0;stream>>kind>>bits;
    if(stream.status()!=QDataStream::Ok
        ||kind<quint8(ValueKind::Signed)||kind>quint8(ValueKind::Real))return false;
    value->kind=ValueKind(kind);value->bits=bits;value->array.clear();
    return value->kind!=ValueKind::Real||std::isfinite(value->number());
}

QByteArray encode(const QVector<StateTransitionEvent>& events)
{
    if(events.size()>eventsPerObservationBlock)
        throw std::runtime_error("State-index event block exceeds its observation block capacity.");
    QByteArray raw;
    QDataStream stream(&raw,QIODevice::WriteOnly);
    stream.setByteOrder(QDataStream::BigEndian);
    stream.setVersion(QDataStream::Qt_6_0);
    stream<<magic<<formatVersion<<quint16(events.size());
    for(const auto& event:events)writeEvent(stream,event);
    checkStream(stream);
    // The event payload is already typed and block-bounded. Level 3 keeps the
    // existing qCompress format while reducing repeated per-append CPU cost.
    return qCompress(raw,3);
}

QVector<StateTransitionEvent> decode(const QByteArray& payload)
{
    if(payload.size()<4)
        throw std::runtime_error("State-index compressed payload is truncated.");
    const auto declaredSize=qFromBigEndian<quint32>(
        reinterpret_cast<const uchar*>(payload.constData()));
    if(declaredSize<10||declaredSize>quint32(maximumPayloadBytes))
        throw std::runtime_error("State-index compressed payload declares an invalid size.");
    const QByteArray raw=qUncompress(payload);
    if(raw.isEmpty()||raw.size()>maximumPayloadBytes)
        throw std::runtime_error("State-index compressed payload is invalid.");
    QDataStream stream(raw);
    stream.setByteOrder(QDataStream::BigEndian);
    stream.setVersion(QDataStream::Qt_6_0);
    quint32 header=0,version=0;quint16 count=0;
    stream>>header>>version>>count;
    if(header!=magic||version!=formatVersion||count>eventsPerObservationBlock)
        throw std::runtime_error("Unsupported or invalid state-index event block.");
    QVector<StateTransitionEvent> events;events.reserve(count);
    for(quint16 row=0;row<count;++row) {
        StateTransitionEvent event;
        if(!readEvent(stream,&event))
            throw std::runtime_error("State-index event block contains an invalid event.");
        events.append(std::move(event));
    }
    checkStream(stream);
    if(!stream.atEnd())throw std::runtime_error("State-index event block has trailing data.");
    return events;
}
} // namespace VtmHistory::StateIndexCodec
