#pragma once
#include <QByteArray>
#include <QElapsedTimer>
#include <QScopeGuard>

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
void routeTelemetryDatagram(const QByteArray& bytes, bool dynamicsChannel, Decode decode,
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
    static const auto dynamicsPrefix=QByteArray::fromHex("FEFEFEFE9003");
    static const auto statusPrefix=QByteArray::fromHex("FEFE");
    if (bytes.size() >= 20 && bytes.startsWith(dynamicsPrefix)) {
        if (invoke(8,-1,true,true,false)) return;
        if (bytes.size() >= 912) invoke(14,898,true,false,true);
        else if (!dynamicsChannel) invoke(0,-1,false,false,true);
    } else if (dynamicsChannel && bytes.size() < 912 && bytes.startsWith(statusPrefix)) {
        // Non-telemetry control/status datagram; still present in raw history.
    } else if (dynamicsChannel) invoke(0,-1,true,false,true);
    else if (bytes.size() >= 366) {
        invoke(2,182,false,false,true); invoke(184,182,false,false,true);
    } else invoke(0,-1,false,false,true);
}
