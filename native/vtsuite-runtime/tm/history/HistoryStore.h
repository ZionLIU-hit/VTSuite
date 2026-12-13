#pragma once
#include <QObject>
#include <QByteArray>
#include <QJsonObject>
#include <QJsonArray>
#include <QMutex>
#include <QWaitCondition>
#include <QElapsedTimer>
#include <QThread>
#include "core/TelemetryTypes.h"
#include <deque>
#include <memory>

class QLockFile;

// One bounded producer queue; SQL and checkpoints belong exclusively to the worker.
class HistoryStore : public QObject {
    Q_OBJECT
public:
    explicit HistoryStore(QObject* parent = nullptr);
    ~HistoryStore() override;
    enum class Origin { Manual, Automatic };
    bool start(const QString& root, QString* error = nullptr, bool separateObservations = false, Origin origin = Origin::Manual);
    void stop();
    void requestStop();
    bool append(const QByteArray& bytes, const QString& source, const QString& channel,
                qint64 receiveNs);
    TelemetryRecordToken appendWithToken(const QByteArray& bytes,const QString& source,
                                         const QString& channel,qint64 receiveNs,
                                         const QString& epoch={});
    QJsonObject status() const;
    std::shared_ptr<QLockFile> recordingFileGuard() const;
    void setQueueLimits(int packets, qint64 bytes); // before start; useful for controlled tests
signals:
    void fault(const QString& message);
    void rawCommitted(const QString& sessionId,qint64 committedUpper);
    void recordingFinished(const QString& sessionId,qint64 committedUpper,
                           const QString& state,const QString& error);
private:
    struct Packet {
        QByteArray bytes;
        QString source, channel, epoch;
        qint64 sequence, receiveNs, monotonicNs;
    };
    void run(QString root, bool separateObservations, Origin origin);
    void rememberFailureLocked(const QString& message);
    mutable QMutex mutex_;
    QWaitCondition ready_;
    QWaitCondition initialized_;
    std::unique_ptr<QThread> worker_;
    std::shared_ptr<QLockFile> recordingFileGuard_;
    std::deque<Packet> queue_;
    QString state_ = QStringLiteral("STOPPED"), error_, session_, path_;
    QJsonObject lastFailure_;
    QString sqliteVersion_, journalMode_;
    QJsonArray compileOptions_;
    qint64 sequence_ = 0, accepted_ = 0, committed_ = 0, rejected_ = 0;
    qint64 pendingBytes_ = 0, pendingCount_ = 0, peakBytes_ = 0;
    qint64 maxBytes_ = 64 * 1024 * 1024, maxPackets_ = 16384;
    qint64 writeMs_ = 0, checkpointMs_ = 0, walBytes_ = 0;
    qint64 busyRetryCount_ = 0, writerWaitNs_ = 0;
    qint64 checkpointBusyCount_ = 0;
    int synchronous_ = -1;
    bool stopping_ = false;
    QElapsedTimer clock_;
};
