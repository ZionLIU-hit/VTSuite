#pragma once

#include "LegacyFrameDecoder.h"
#include "core/TelemetryTypes.h"

#include <QHostAddress>
#include <QNetworkInterface>
#include <QJsonObject>
#include <QJsonArray>
#include <QStringList>
#include <QObject>
#include <QUdpSocket>
#include <QSet>

class UdpTelemetrySource : public QObject
{
    Q_OBJECT
public:
    struct Channel
    {
        QString id;
        QString name;
        QString legacyChannel;
        QHostAddress listenAddress = QHostAddress::AnyIPv4;
        QHostAddress multicastGroup;
        quint16 port = 0;
        QString networkInterfaceName;
        bool enabled = true;
        bool shareAddress = true;
        QStringList protocolSourceIds;
        bool sourceBindingExplicit = false;
    };
    struct Config
    {
        QString configurationId;
        QVector<Channel> channels;
        QHostAddress listenAddress = QHostAddress::AnyIPv4;
        QHostAddress multicastGroup;
        quint16 port = 50001;
        // Preserve the VTM1.0 default: listen for TMDisplay dynamics telemetry
        // by default. Set dynamicsPort to 0 for main-only operation.
        quint16 dynamicsPort = 30005;
        bool mainEnabled = true;
        bool dynamicsEnabled = true;
        QString networkInterfaceName;
        bool shareAddress = true;
    };

    explicit UdpTelemetrySource(QObject* parent = nullptr);
    bool configure(const Config& config, const QVector<TelemetryDefinition>& definitions,
                   QString* error, const QJsonObject& telemetryModel = {},
                   const QJsonObject& protocolMetadata = {});
    bool isRunning() const { return isMainRunning() || isDynamicsRunning(); }
    bool isMainRunning() const
    { return explicitDynamicsChannel_ ? false
        : socket_.state() == QAbstractSocket::BoundState; }
    bool isDynamicsRunning() const
    { return dynamicsSocket_.state() == QAbstractSocket::BoundState; }
    quint16 localPort() const
    { return explicitDynamicsChannel_ ? 0 : socket_.localPort(); }
    quint16 localDynamicsPort() const
    { return dynamicsSocket_.localPort(); }
    quint64 receivedDatagramCount() const { return receivedDatagramCount_; }
    quint64 receivedMainDatagramCount() const { return receivedMainDatagramCount_; }
    quint64 receivedDynamicsDatagramCount() const { return receivedDynamicsDatagramCount_; }
    quint64 decodedPacketCount() const { return decodedPacketCount_; }
    quint64 decodedMainPacketCount() const { return decodedMainPacketCount_; }
    quint64 decodedDynamicsPacketCount() const { return decodedDynamicsPacketCount_; }
    quint64 rejectedPacketCount() const { return rejectedPacketCount_; }
    quint64 rejectedMainPacketCount() const { return rejectedMainPacketCount_; }
    quint64 rejectedDynamicsPacketCount() const { return rejectedDynamicsPacketCount_; }
    Config config() const { return config_; }
    QString channelId() const { return channelId_; }
    QJsonObject channelDiagnostics() const;
    QJsonObject lastRejectedCapture() const { return lastRejectedCapture_; }
    bool captureNextRejectedDatagram(const QString& channelId, const QString& filePath,
                                     QString* error);
    bool cancelRejectedCapture(const QString& channelId);
    QString currentStreamEpoch(const QString& channel)
    { return channelEpochs_.value(explicitChannel_
        ? (explicitDynamicsChannel_ ? &dynamicsSocket_ : &socket_)
        : channel == QStringLiteral("dynamics") ? &dynamicsSocket_ : &socket_); }
    bool captureNextDecodedFrame(const QString& filePath, QString* error);
    void setPendingRawRecord(const TelemetryRecordToken& token) { pendingRawRecord_=token; }
    void setDecodeGeneration(quint64 generation) { decodeGeneration_=generation; }
    void clearProtocol();

public slots:
    void start();
    void stop();
    void startMain();
    void startDynamics();
    void stopMain();
    void stopDynamics();
    void restartMain();
    void restartDynamics();

signals:
    void protocolConfigured(const QJsonObject& protocol);
    void rawDatagramReceived(const QByteArray& bytes, const QString& source,
                             const QString& channel, qint64 receiveNs);
    void rawPacketProcessed(const TelemetryRecordToken& token,quint64 decodeGeneration);
    void batchReady(const TelemetryBatch& batch);
    void runningChanged(bool running);
    void channelRunningChanged(const QString& channel, bool running);
    void errorOccurred(const QString& message);
    void socketFailure(const QString& message);
    void packetRejected(const QString& message);
    void frameCaptured(const QString& filePath, int byteCount);
    void rejectedDatagramCaptured(const QString& channelId, const QString& filePath,
                                  const QJsonObject& diagnostic);

private:
    bool bindChannel(QUdpSocket* target, quint16 port, const QString& channel);
    void closeChannel(QUdpSocket* target, const QString& channel);
    void readPendingDatagrams(QUdpSocket* receiver);
    bool decodeAndEmit(const QByteArray& packet, qint64 timestampNs, qint64 receiveMonotonicNs,
                       const LegacyFrameDecoder* decoder, bool dynamicsTraffic,
                       int logicalFrameOrdinal,
                       bool requireCanonicalMatch = false,
                       bool reportRejection = true);

    Config config_;
    LegacyFrameDecoder mainDecoder_;
    LegacyFrameDecoder dynamicsDecoder_;
    bool mainDecoderConfigured_ = false;
    bool dynamicsDecoderConfigured_ = false;
    QUdpSocket socket_;
    QUdpSocket dynamicsSocket_;
    bool configured_ = false;
    quint64 batchSequence_ = 0;
    quint64 receivedDatagramCount_ = 0;
    quint64 receivedMainDatagramCount_ = 0;
    quint64 receivedDynamicsDatagramCount_ = 0;
    quint64 decodedPacketCount_ = 0;
    quint64 decodedMainPacketCount_ = 0;
    quint64 decodedDynamicsPacketCount_ = 0;
    quint64 rejectedPacketCount_ = 0;
    quint64 rejectedMainPacketCount_ = 0;
    quint64 rejectedDynamicsPacketCount_ = 0;
    quint64 logicalFrameCount_ = 0;
    quint64 matchedFrameCount_ = 0;
    quint64 updateFrameCount_ = 0;
    quint64 matchedNoUpdateFrameCount_ = 0;
    quint64 conditionalNotApplicableFrameCount_ = 0;
    quint64 localFieldErrorFrameCount_ = 0;
    QString captureFilePath_;
    QString rejectedCaptureChannelId_;
    QString rejectedCaptureFilePath_;
    QJsonObject lastRejectedCapture_;
    QString channelId_;
    QString channelName_;
    QString lastDecodeError_;
    quint16 configuredPort_ = 0;
    QStringList sourceIds_;
    bool explicitChannel_ = false;
    bool explicitDynamicsChannel_ = false;
    QJsonObject protocolMetadata_;
    QJsonObject selectedTelemetryModel_;
    quint64 malformedEnvelopeCount_ = 0;
    QHash<QString, quint64> rejectionReasons_;
    QJsonArray recentRejections_;
    QJsonObject lastDatagramDiagnostic_;
    QSet<QUdpSocket*> scheduledReads_;
    QHash<QUdpSocket*, QString> channelEpochs_;
    QHash<QUdpSocket*, qint64> channelLastTimes_;
    QHash<QUdpSocket*, quint64> channelSegments_;
    TelemetryObservationContext observation_;
    TelemetryRecordToken pendingRawRecord_;
    quint64 decodeGeneration_=0;
};
