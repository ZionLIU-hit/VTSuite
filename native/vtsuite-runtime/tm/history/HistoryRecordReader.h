#pragma once

#include "HistorySql.h"
#include <QByteArray>
#include <QString>
#include <QVector>
#include <memory>

struct RawHistoryPacket {
    qint64 sequence = 0;
    qint64 receiveNs = 0;
    qint64 monotonicNs = 0;
    QString source;
    QString channel;
    QByteArray raw;
};

struct HistoryRecordingMetadata {
    int schemaVersion = 0;
    QString sessionId;
    QString state;
    qint64 startedNs = 0;
    qint64 upperSequence = 0;
    qint64 minReceiveNs = 0;
    qint64 maxReceiveNs = 0;
};

struct HistoryPacketRange {
    qint64 firstSequence = 0;
    qint64 lastSequence = 0;
    qint64 packetCount = 0;
    qint64 minReceiveNs = 0;
    qint64 maxReceiveNs = 0;
};

// Schema 1 and 3 store the same raw packet fields. Recorded protocols and
// snapshots are deliberately excluded; decoding belongs to the current protocol.
class HistoryRecordReader {
public:
    explicit HistoryRecordReader(const QString& path, const QString& role = {});
    int schemaVersion() const { return schemaVersion_; }
    QString sessionId();
    HistoryRecordingMetadata recordingMetadata();
    bool hasPackets(qint64 fromNs, qint64 toNs);
    HistoryPacketRange packetRange(qint64 fromNs, qint64 toNs, qint64 upperSequence);
    QVector<RawHistoryPacket> readBatch(qint64 afterSequence, qint64 upperSequence,
                                      int limit = 256);
    // Source/channel/time metadata can rebuild physical stream boundaries
    // without loading each packet's potentially large raw payload.
    QVector<RawHistoryPacket> readMetadataBatch(qint64 afterSequence,qint64 upperSequence,
                                                int limit=4096);
    // Only the boundary/segment state at the cursor matters to a stateless
    // repair, so a bounded indexed tail replaces the forward metadata sweep.
    QVector<RawHistoryPacket> readMetadataTail(qint64 afterSequence,qint64 upperSequence,
                                               int limit=256);
    // Indexed reverse-time scan used to recover the latest stateless sample
    // without reading raw payloads before the observation that satisfies it.
    QVector<RawHistoryPacket> readReceiveDescending(qint64 fromNs,qint64 toNs,
        qint64 firstSequence,qint64 upperSequence,const QString& source,const QString& channel,
        bool hasCursor=false,qint64 beforeReceiveNs=0,qint64 beforeSequence=0,int limit=256);
    // Ordinary queries reuse a forward-only statement and a bounded larger batch.
    // Replay keeps readBatch and its existing snapshot/iteration cadence.
    QVector<RawHistoryPacket> readQueryBatch(qint64 afterSequence, qint64 upperSequence);
    RawHistoryPacket rawPacket(qint64 sequence);

private:
    HistorySql::Connection connection_;
    int schemaVersion_ = 0;
    std::unique_ptr<QSqlQuery> queryBatch_;
    QString querySource_,queryChannel_;
};
