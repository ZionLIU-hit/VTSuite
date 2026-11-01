#pragma once

#include "Observation.h"

#include <QObject>
#include <QMutex>
#include <QWaitCondition>
#include <QHash>
#include <QJsonObject>
#include <QThread>
#include <deque>
#include <memory>

namespace VtmHistory {

// Copies already-decoded wire updates into a bounded worker queue. The worker
// keeps private per-domain formula state from those updates; it never reads the
// live TelemetryStore/UI runtime or decodes the raw packet again. Raw commit
// progress and packet-completion markers gate sample publication and coverage.
class ObservationRecorder final : public QObject
{
    Q_OBJECT
public:
    explicit ObservationRecorder(QObject* parent=nullptr);
    ~ObservationRecorder() override;

    bool start(const QString& root,const QString& session,const QString& fingerprint,
        const QVector<TelemetryDefinition>& definitions,quint64 decodeGeneration,
        QString* error=nullptr,Backend backend=Backend::SQLite);
    void packetStarted(const TelemetryRecordToken& token,quint64 decodeGeneration,
        const QString& source,const QString& channel,qint64 receiveNs,const QString& epoch);
    void recordFrame(const TelemetryRecordToken& token,quint64 decodeGeneration,
        int logicalFrame,qint64 receiveNs,QVector<Observation> observations);
    // The live decoder has already produced these wire updates. The recorder
    // worker uses them to rebuild per-source formula state without a second decode.
    void recordDecodedFrame(const TelemetryRecordToken& token,quint64 decodeGeneration,
        int logicalFrame,qint64 receiveNs,TelemetryBatch decodedWireBatch);
    void packetProcessed(const TelemetryRecordToken& token,quint64 decodeGeneration);
    void rawCommitted(const QString& session,qint64 committedUpper);
    void stop();
    bool isActive() const;
    QJsonObject status() const;

signals:
    void failed(const QString& message);
    void stateChanged(const QString& state);

private:
    struct Event {
        enum class Kind { PacketStarted, Frame, DecodedFrame, PacketComplete, RawCommitted } kind=Kind::Frame;
        TelemetryRecordToken token;
        quint64 generation=0;
        int logicalFrame=0;
        qint64 receiveNs=0;
        qint64 upper=0;
        qint64 accountedBytes=0;
        QString source,channel,epoch;
        Domain domain;
        QVector<Observation> observations;
        TelemetryBatch decodedBatch;
    };

    struct SourceClockState {
        QString epoch;
        qint64 lastTimeNs=0,thresholdNs=2000000000LL;
        QVector<qint64> cadence;
        quint64 segment=0;
        bool hasPacket=false;
    };
    static QString domainIdentity(const Domain&);
    static qint64 eventBytes(const Event&);
    bool enqueue(Event event);
    void run(QString path,QString session,QString fingerprint,
        QVector<TelemetryDefinition> definitions,QVector<Variable> variables,
        quint64 generation,Backend backend);
    void failQueueLocked(const QString& message,QString* emitMessage);

    mutable QMutex mutex_;
    QWaitCondition ready_;
    QWaitCondition initialized_;
    std::unique_ptr<QThread> worker_;
    std::deque<Event> queue_;
    QString root_,session_,fingerprint_,error_,state_=QStringLiteral("STOPPED");
    quint64 decodeGeneration_=0;
    qint64 queuedBytes_=0,peakBytes_=0;
    qint64 committedUpper_=0,processedUpper_=0,coverageUpper_=0;
    qint64 storedRows_=0;
    qint64 writtenBatches_=0,batchWriteNs_=0;
    qint64 stateIndexEventsWritten_=0,stateIndexBlocksWritten_=0;
    qint64 stateIndexRollupsWritten_=0,stateIndexBytesWritten_=0,stateIndexBuildNs_=0;
    qint64 stateIndexAppendCalls_=0,stateIndexObservationsIndexed_=0;
    qint64 stateIndexEventPayloadReads_=0,stateIndexEventPayloadReadBytes_=0;
    qint64 stateIndexEventPayloadDecodeNs_=0,stateIndexEventPayloadEncodeNs_=0;
    qint64 stateIndexFrontierReads_=0,stateIndexFrontierWrites_=0;
    qint64 stateIndexRollupRowsRead_=0,stateIndexRollupPayloadReadBytes_=0;
    qint64 stateIndexRollupDecodeNs_=0,stateIndexRollupPayloadEncodeNs_=0;
    qint64 stateIndexRollupLookupQueries_=0,stateIndexRollupInserts_=0,stateIndexRollupUpserts_=0;
    qint64 stateIndexSqlStatements_=0,stateIndexSqlNs_=0;
    QString stateIndexError_;
    qint64 maxQueuedBytes_=64*1024*1024;
    int maxQueuedEvents_=65536;
    bool initializedOk_=false,accepting_=false,stopRequested_=false,faulted_=false;
    bool stateIndexEnabled_=false;
};

} // namespace VtmHistory
