#pragma once
#include "HistoryQuery.h"
#include "LegacyFrameDecoder.h"
#include <QHash>
#include <memory>

// Rebuildable routing evidence for original physical packets. No values or
// formula results are stored; the payload remains in the read-only recording.
class PacketRouteIndex final {
public:
    struct LogicalView {
        int offset=0,length=0,descriptor=-1;
        bool canonical=false;
    };
    struct Packet {
        qint64 sequence=0,receiveNs=0;
        QString source,channel;
        int rawSize=0;
        QVector<LogicalView> views; // Only actual successful prepare outcomes.
    };
    QVector<Packet> packets;
    QVector<LegacyFrameDecoder::HistoryRouteDescriptor> descriptors;
    bool hit=false;
    QString rebuildReason;
    qint64 loadNs=0,writeNs=0;
    static std::unique_ptr<PacketRouteIndex> open(const HistoryQueryRequest& request,
        const QJsonObject& bound,int recordSchema,qint64 requestedUpper,qint64 requestedCount,
        const std::atomic_bool& cancel);
    int intern(const LegacyFrameDecoder::HistoryRouteDescriptor& descriptor,
               const LegacyFrameDecoder::HistoryRouteDescriptor* workerIdentity=nullptr);
    void commit(const HistoryQueryRequest& request,const std::atomic_bool& cancel,
                const std::function<void(const QString&)>& stageObserver = {});
    QString filePath() const {return file_;}
private:
    QString file_;
    std::shared_ptr<void> cacheLease_;
    QByteArray identity_;
    qint64 requestedUpper_=0;
    QHash<QByteArray,int> dictionary_;
    // Only while constructing this index. No pointer is serialized.
    QHash<const LegacyFrameDecoder::HistoryRouteDescriptor*,int> workerDictionary_;
    quint64 serializations_=0,workerHits_=0;
public:
    quint64 descriptorSerializations() const {return serializations_;}
    quint64 descriptorWorkerHits() const {return workerHits_;}
};
