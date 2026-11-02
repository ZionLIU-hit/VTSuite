#pragma once
#include <QByteArray>
#include <QElapsedTimer>
#include <QScopeGuard>
#include "ProtocolDatagramFraming.h"

struct DatagramRoutingProfile {
    struct Timing {
        qint64 totalNs=0, maximumNs=0; quint64 calls=0;
        void record(qint64 ns) {++calls;totalNs+=ns;maximumNs=qMax(maximumNs,ns);}
    };
    Timing outerIdentification, slices, callbacks;
};
struct DatagramRoutingSlice {int offset=0,length=0;};
// The same envelope selection is used by live UDP and isolated history replay.
// decode(bytes, logicalDynamics, canonicalOnly, reportRejection) returns success.
template<class Decode>
void routeTelemetryDatagram(const QByteArray& bytes, bool dynamicsChannel, const ProtocolDatagramFraming& framing, Decode decode,
                            DatagramRoutingProfile* profile=nullptr,DatagramRoutingSlice* activeSlice=nullptr) {
    QElapsedTimer outer;
    qint64 priorSlices=0,priorCallbacks=0;
    if(profile){outer.start();priorSlices=profile->slices.totalNs;priorCallbacks=profile->callbacks.totalNs;}
    const auto scope=qScopeGuard([&]{if(profile)profile->outerIdentification.record(qMax(qint64(0),
        outer.nsecsElapsed()-(profile->slices.totalNs-priorSlices)-(profile->callbacks.totalNs-priorCallbacks)));});
    const auto invoke=[&](int offset,int length,bool dynamics,bool canonical,bool report) {
        QElapsedTimer timer;if(profile)timer.start();
        const QByteArray logical=offset==0&&length<0?bytes:bytes.mid(offset,length);
        if(activeSlice)*activeSlice={offset,int(logical.size())};
        if(profile){profile->slices.record(timer.nsecsElapsed());timer.restart();}
        const bool accepted=decode(logical,dynamics,canonical,report);
        if(profile)profile->callbacks.record(timer.nsecsElapsed());
        return accepted;
    };
    const auto sequence=[&](int start) {
        QVector<DatagramRoutingSlice> slices;
        int offset=start;
        while(offset<bytes.size()) {
            const int padding=framing.trailingZeroPaddingBytes();
            if(!slices.isEmpty() && padding>0 && bytes.size()-offset==padding
                && bytes.mid(offset)==QByteArray(padding,'\0')) {offset=bytes.size();break;}
            const int length=framing.packetLength(bytes,offset,true);
            if(length<=0 || length>bytes.size()-offset)break;
            slices.append({offset,length});offset+=length;
        }
        if(offset!=bytes.size() || slices.isEmpty())return false;
        for(const auto& slice:slices)invoke(slice.offset,slice.length,dynamicsChannel,false,true);
        return true;
    };
    // A complete standalone packet takes precedence over transport envelopes.
    const int directLength=framing.packetLength(bytes);
    if(directLength<0) {
        invoke(0,-1,dynamicsChannel,true,true);
        return;
    }
    if(directLength>0) {
        if(directLength<bytes.size() && framing.concatenatedPackets() && sequence(0))return;
        invoke(0,-1,dynamicsChannel,false,true);
        return;
    }
    // TMDisplay framing: magic plus little-endian datagram length, followed by
    // the complete protocol packet. This is independent of DYN identifier/size.
    if(framing.markerLength32() && bytes.size()>=8
        && bytes.startsWith(QByteArray::fromHex("FEFEFEFE"))) {
        quint32 length=0;
        for(int i=3;i>=0;--i)length=(length<<8)|quint8(bytes[4+i]);
        if(length==quint32(bytes.size())) {
            invoke(8,-1,true,false,true);
            return;
        }
        invoke(0,-1,dynamicsChannel,true,true);
        return;
    }
    // Length-prefixed aggregates contain protocol-sized packets. Validate all
    // boundaries before emitting any frame, and retain physical slice offsets.
    if(framing.lengthPrefix16() && bytes.size()>=2
        && ((quint32(quint8(bytes[0]))<<8)|quint8(bytes[1]))==quint32(bytes.size()-2)) {
        if(sequence(2))return;
        invoke(0,-1,dynamicsChannel,true,true);
        return;
    }
    invoke(0,-1,dynamicsChannel,false,true);
}
