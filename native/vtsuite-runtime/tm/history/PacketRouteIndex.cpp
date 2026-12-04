#include "PacketRouteIndex.h"
#include "HistoryCacheCoordinator.h"
#include "HistorySql.h"
#include <QDataStream>
#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QLockFile>
#include <QSaveFile>
#include <algorithm>
#include <limits>

namespace {
constexpr quint32 formatVersion=1,magic=0x56545249; // VTRI
void check(const HistoryQueryRequest& request,const std::atomic_bool& cancel) {
    if(cancel.load())HistorySql::fail("CANCELLED");
    request.currentProtocol->ensureCurrent(request.protocolGeneration);
}
void writeDescriptor(QDataStream& out,const LegacyFrameDecoder::HistoryRouteDescriptor& value) {
    out<<value.routeToken<<value.recordOrdinals<<value.observationIndices<<value.emptyPayload;
    auto keys=value.applicability.keys();std::sort(keys.begin(),keys.end());out<<quint32(keys.size());
    for(int key:keys)out<<qint32(key)<<qint32(value.applicability.value(key));
}
LegacyFrameDecoder::HistoryRouteDescriptor readDescriptor(QDataStream& in,qint64 bytes) {
    LegacyFrameDecoder::HistoryRouteDescriptor value;
    in>>value.routeToken>>value.recordOrdinals>>value.observationIndices>>value.emptyPayload;
    quint32 count=0;in>>count;if(count>quint64(bytes)/8)HistorySql::fail("Invalid route applicability count");
    for(quint32 i=0;i<count;++i) {
        qint32 index=0,applicability=0;in>>index>>applicability;
        if(index<0||value.applicability.contains(index)
            ||(TelemetryApplicability(applicability)!=TelemetryApplicability::Applicable
               &&TelemetryApplicability(applicability)!=TelemetryApplicability::NotApplicable
               &&TelemetryApplicability(applicability)!=TelemetryApplicability::Unknown))
            HistorySql::fail("Invalid route applicability");
        value.applicability.insert(index,TelemetryApplicability(applicability));
    }
    return value;
}
QByteArray descriptorKey(const LegacyFrameDecoder::HistoryRouteDescriptor& value) {
    QByteArray bytes;QDataStream out(&bytes,QIODevice::WriteOnly);out.setVersion(QDataStream::Qt_6_0);
    writeDescriptor(out,value);return bytes;
}
}

std::unique_ptr<PacketRouteIndex> PacketRouteIndex::open(const HistoryQueryRequest& request,
    const QJsonObject& bound,int schema,qint64 requestedUpper,qint64 requestedCount,const std::atomic_bool& cancel)
{
    check(request,cancel);QElapsedTimer timer;timer.start();auto result=std::make_unique<PacketRouteIndex>();
    const auto fingerprint=request.currentProtocol->decodeFingerprint(request.protocolGeneration);
    const auto decoder=HistoryQuery::cacheDecoderVersion();
    const auto directory=QDir(request.root).filePath(".history-index/q"+decoder.section('-',-1)+"-"+fingerprint.left(24)+"/packet-routes-v1");
    result->file_=QDir(directory).filePath(bound.value("session").toString()+QString("-s%1.bin").arg(schema));
    HistoryCacheCoordinator::registerRoot(request.root);
    result->cacheLease_=HistoryCacheCoordinator::acquire({result->file_});
    result->requestedUpper_=requestedUpper;
    result->identity_=QJsonDocument(QJsonObject{{"route_format",int(formatVersion)},{"decoder",decoder},
        {"protocol",fingerprint},{"record_schema",schema},{"record_file",QFileInfo(bound.value("record_file").toString()).absoluteFilePath()},
        {"session",bound.value("session")},{"frozen_upper",bound.value("upper_sequence")},
        {"first_receive_ns",bound.value("min_receive_ns")}}).toJson(QJsonDocument::Compact);
    QFile file(result->file_);
    if(!file.exists()){result->rebuildReason="missing";result->loadNs=timer.nsecsElapsed();return result;}
    try {
        if(!file.open(QIODevice::ReadOnly))HistorySql::fail("Cannot read packet-route index");
        QDataStream in(&file);in.setVersion(QDataStream::Qt_6_0);
        quint32 signature=0,version=0,descriptorCount=0;QByteArray identity;qint64 covered=0;quint64 count=0;
        in>>signature>>version>>identity>>covered>>descriptorCount;
        if(signature!=magic||version!=formatVersion||identity!=result->identity_||covered<requestedUpper
            ||descriptorCount>quint64(file.size())/8)HistorySql::fail("Packet-route identity or coverage mismatch");
        for(quint32 i=0;i<descriptorCount;++i){check(request,cancel);result->descriptors.append(readDescriptor(in,file.size()));}
        in>>count;if(count>quint64(file.size())/32)HistorySql::fail("Invalid physical route count");
        qint64 previous=0,previousTime=std::numeric_limits<qint64>::min(),prefixCount=0;
        for(quint64 i=0;i<count;++i) {
            if((i&255)==0)check(request,cancel);
            Packet packet;quint32 views=0;in>>packet.sequence>>packet.receiveNs>>packet.source>>packet.channel>>packet.rawSize>>views;
            if(packet.sequence<=previous||packet.sequence>covered||packet.receiveNs<previousTime||packet.rawSize<0||views>quint64(file.size())/16)
                HistorySql::fail("Invalid physical route boundary");
            previous=packet.sequence;previousTime=packet.receiveNs;
            for(quint32 n=0;n<views;++n) {
                LogicalView view;in>>view.offset>>view.length>>view.descriptor>>view.canonical;
                if(view.offset<0||view.length<0||qint64(view.offset)+view.length>packet.rawSize
                    ||view.descriptor<0||view.descriptor>=result->descriptors.size())HistorySql::fail("Invalid indexed logical slice");
                packet.views.append(view);
            }
            if(packet.sequence<=requestedUpper){++prefixCount;result->packets.append(std::move(packet));}
        }
        if(in.status()!=QDataStream::Ok||!file.atEnd()||(count&&previous!=covered)||prefixCount!=requestedCount)
            HistorySql::fail("Incomplete packet-route index");
        check(request,cancel);result->hit=true;
    } catch(const std::exception& error) {
        check(request,cancel);result->rebuildReason=QString::fromUtf8(error.what());result->packets.clear();result->descriptors.clear();
    }
    result->loadNs=timer.nsecsElapsed();return result;
}

int PacketRouteIndex::intern(const LegacyFrameDecoder::HistoryRouteDescriptor& descriptor,
                             const LegacyFrameDecoder::HistoryRouteDescriptor* workerIdentity) {
    if(workerIdentity) {
        const auto known=workerDictionary_.constFind(workerIdentity);
        if(known!=workerDictionary_.cend()){++workerHits_;return known.value();}
    }
    ++serializations_;const auto key=descriptorKey(descriptor);const auto found=dictionary_.constFind(key);
    int index;
    if(found!=dictionary_.cend())index=found.value();
    else {index=descriptors.size();descriptors.append(descriptor);dictionary_.insert(key,index);}
    if(workerIdentity)workerDictionary_.insert(workerIdentity,index);return index;
}

void PacketRouteIndex::commit(const HistoryQueryRequest& request,const std::atomic_bool& cancel,const std::function<void(const QString&)>& stageObserver) {
    const auto phase=[&](const QString& name){if(stageObserver)stageObserver(name);};
    if(hit)return;check(request,cancel);QElapsedTimer timer;timer.start();
    if(!QDir().mkpath(QFileInfo(file_).absolutePath()))HistorySql::fail("Cannot create packet-route sidecar directory");
    QLockFile lock(HistorySql::lockFilePath(file_+".lock"));lock.setStaleLockTime(30000);
    phase("route_commit_lock_wait");bool ownerReported=false;
    while(!lock.tryLock(25)) {
        if(stageObserver&&!ownerReported){qint64 owner=0;QString host,application;lock.getLockInfo(&owner,&host,&application);phase(QString("route_commit_lock_wait_owner_%1_self_%2").arg(owner).arg(QCoreApplication::applicationPid()));ownerReported=true;}
        check(request,cancel);if(lock.error()!=QLockFile::LockFailedError)HistorySql::fail("Cannot lock packet-route sidecar");
    }
    phase("route_commit_lock_acquired");
    qint64 estimatedBytes=identity_.size()+256;
    for(const auto& value:std::as_const(descriptors))
        estimatedBytes+=64+qint64(value.recordOrdinals.size()+value.observationIndices.size())*8+qint64(value.applicability.size())*16;
    for(const auto& packet:std::as_const(packets))
        estimatedBytes+=64+qint64(packet.source.size()+packet.channel.size())*2+qint64(packet.views.size())*24;
    QString budgetReason;
    // Atomic replacement needs space for the new file while the previous
    // complete route index remains live. A refused reservation never commits.
    const auto diskReservation=HistoryCacheCoordinator::reserveDisk(estimatedBytes,file_,&budgetReason);
    if(!diskReservation)HistorySql::fail(budgetReason);
    phase("route_commit_atomic_open");QSaveFile file(file_);if(!file.open(QIODevice::WriteOnly))HistorySql::fail("Cannot create packet-route sidecar");
    phase("route_commit_serialize");QDataStream out(&file);out.setVersion(QDataStream::Qt_6_0);
    out<<magic<<formatVersion<<identity_<<requestedUpper_<<quint32(descriptors.size());
    for(const auto& value:std::as_const(descriptors)){check(request,cancel);writeDescriptor(out,value);}
    out<<quint64(packets.size());
    for(qsizetype i=0;i<packets.size();++i) {
        if((i&255)==0)check(request,cancel);const auto& packet=packets.at(i);
        out<<packet.sequence<<packet.receiveNs<<packet.source<<packet.channel<<packet.rawSize<<quint32(packet.views.size());
        for(const auto& view:packet.views)out<<view.offset<<view.length<<view.descriptor<<view.canonical;
    }
    check(request,cancel);
    if(file.pos()>estimatedBytes)HistorySql::fail("Packet-route serialized size exceeded its disk reservation");
    phase("route_commit_atomic_commit");if(out.status()!=QDataStream::Ok||!file.commit())HistorySql::fail("Packet-route sidecar was not committed");
    writeNs=timer.nsecsElapsed();phase("route_commit_atomic_completed");
}
