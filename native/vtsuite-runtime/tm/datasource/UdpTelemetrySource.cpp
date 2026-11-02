#include <QUuid>
#include "UdpTelemetrySource.h"
#include "ProtocolJsonCodec.h"
#include "DatagramRouting.h"
#include "core/TelemetryProtocolAccess.h"

#include <QDateTime>
#include <QNetworkDatagram>
#include <QFileInfo>
#include <QDir>
#include <QSaveFile>

UdpTelemetrySource::UdpTelemetrySource(QObject* parent)
    : QObject(parent)
{
    connect(&socket_, &QUdpSocket::readyRead,
            this, [this] { readPendingDatagrams(&socket_); });
    connect(&dynamicsSocket_, &QUdpSocket::readyRead,
            this, [this] { readPendingDatagrams(&dynamicsSocket_); });
    const auto forwardSocketError = [this](QUdpSocket* source, const QString& channel) {
        connect(source, &QUdpSocket::errorOccurred, this,
                [this, source, channel](QAbstractSocket::SocketError) {
            if (source->error() != QAbstractSocket::UnknownSocketError)
                emit errorOccurred(QStringLiteral("%1 UDP：%2")
                    .arg(channel, source->errorString()));
        });
    };
    forwardSocketError(&socket_, QStringLiteral("主遥测"));
    forwardSocketError(&dynamicsSocket_, QStringLiteral("动力学"));
}

void UdpTelemetrySource::clearProtocol()
{
    stop();
    mainDecoder_.clear();
    dynamicsDecoder_.clear();
    mainDecoderConfigured_ = false;
    dynamicsDecoderConfigured_ = false;
    configured_ = false;
    batchSequence_ = 0;
    captureFilePath_.clear();
    pendingRawRecord_={};
}

bool UdpTelemetrySource::configure(const Config& config,
                                   const QVector<TelemetryDefinition>& definitions,
                                   QString* error, const QJsonObject& telemetryModel,
                                   const QJsonObject& protocolMetadata)
{
    if (isRunning()) {
        if (error) *error = QStringLiteral("UDP 数据源配置失败：请先停止正在运行的接收器。");
        return false;
    }
    if (config.port == 0) {
        // Port 0 is useful for tests and means the OS selects an ephemeral port.
    }
    if (!config.multicastGroup.isNull() && !config.multicastGroup.isMulticast()) {
        if (error) *error = QStringLiteral("multicastGroup 不是合法组播地址。");
        return false;
    }
    if (!config.mainEnabled && (!config.dynamicsEnabled || config.dynamicsPort == 0)) {
        if (error) *error = QStringLiteral("UDP 数据源至少需要启用星上或动力学一路。");
        return false;
    }
    if (config.mainEnabled && config.dynamicsEnabled && config.dynamicsPort != 0
        && config.dynamicsPort == config.port) {
        if (error) *error = QStringLiteral("主遥测端口与动力学端口不能相同；动力学端口设为 0 可禁用。");
        return false;
    }
    // Only the formal Protocol Set channel binding restricts source ownership.
    // Standalone/XML provenance never determines which fields can be decoded.
    const auto main = TelemetryProtocolAccess::forChannel(definitions, protocolMetadata, QStringLiteral("onboard"));
    const auto dynamics = TelemetryProtocolAccess::forChannel(definitions, protocolMetadata, QStringLiteral("dynamics"));
    const QString noRecords = QStringLiteral("协议中没有可解码的物理遥测定义。");
    QString mainError = main.definitions.isEmpty() ? noRecords : QString{};
    QString dynamicsError = dynamics.definitions.isEmpty() ? noRecords : QString{};
    LegacyFrameDecoder mainCandidate;
    LegacyFrameDecoder dynamicsCandidate;
    const bool mainConfigured = !main.definitions.isEmpty()
        && mainCandidate.configure(main.definitions, main.indices, telemetryModel, &mainError);
    const bool dynamicsConfigured = !dynamics.definitions.isEmpty()
        && dynamicsCandidate.configure(dynamics.definitions, dynamics.indices, telemetryModel, &dynamicsError);

    if (!mainConfigured && mainError != noRecords) {
        if (error) *error = mainError;
        return false;
    }
    if (!dynamicsConfigured && dynamicsError != noRecords) {
        if (error) *error = dynamicsError;
        return false;
    }
    if (!mainConfigured && !dynamicsConfigured) {
        if (error) *error = noRecords;
        return false;
    }
    mainDecoder_ = std::move(mainCandidate);
    dynamicsDecoder_ = std::move(dynamicsCandidate);
    mainDecoderConfigured_ = mainConfigured;
    dynamicsDecoderConfigured_ = dynamicsConfigured;
    emit protocolConfigured(ProtocolJsonCodec::toJsonObject(definitions, {{QStringLiteral("telemetryModel"), telemetryModel}}));
    config_ = config;
    configured_ = true;
    batchSequence_ = 0;
    receivedDatagramCount_ = 0;
    receivedMainDatagramCount_ = 0;
    receivedDynamicsDatagramCount_ = 0;
    decodedPacketCount_ = 0;
    decodedMainPacketCount_ = 0;
    decodedDynamicsPacketCount_ = 0;
    rejectedPacketCount_ = 0;
    rejectedMainPacketCount_ = 0;
    rejectedDynamicsPacketCount_ = 0;
    if (error) error->clear();
    return true;
}

void UdpTelemetrySource::start()
{
    if (isRunning()) return;
    if (!configured_) {
        emit errorOccurred(QStringLiteral("UDP 数据源尚未配置。"));
        return;
    }
    if (!(config_.mainEnabled && mainDecoderConfigured_)
        && !(config_.dynamicsEnabled && config_.dynamicsPort != 0 && dynamicsDecoderConfigured_)) {
        emit errorOccurred(QStringLiteral("当前协议在所选接收通道中没有可解码定义。"));
        return;
    }
    if (config_.mainEnabled && mainDecoderConfigured_) startMain();
    if (config_.dynamicsEnabled && config_.dynamicsPort != 0
        && dynamicsDecoderConfigured_) startDynamics();
}

void UdpTelemetrySource::stop()
{
    if (!isRunning()) return;
    stopMain();
    stopDynamics();
}

bool UdpTelemetrySource::bindChannel(QUdpSocket* target, quint16 port,
                                     const QString& channel)
{
    if (!target || target->state() == QAbstractSocket::BoundState) return true;
    QUdpSocket::BindMode mode = QUdpSocket::DefaultForPlatform;
    if (config_.shareAddress)
        mode = QUdpSocket::ShareAddress | QUdpSocket::ReuseAddressHint;
    if (!target->bind(config_.listenAddress, port, mode)) {
        emit errorOccurred(QStringLiteral("%1 UDP 端口 %2 绑定失败：%3")
            .arg(channel).arg(port).arg(target->errorString()));
        emit channelRunningChanged(channel, false);
        return false;
    }
    if (!config_.multicastGroup.isNull()) {
        bool joined = false;
        if (config_.networkInterfaceName.isEmpty()) {
            joined = target->joinMulticastGroup(config_.multicastGroup);
        } else {
            const QNetworkInterface interface = QNetworkInterface::interfaceFromName(
                config_.networkInterfaceName);
            if (!interface.isValid()) {
                target->close();
                emit errorOccurred(QStringLiteral("找不到网络接口：%1")
                                   .arg(config_.networkInterfaceName));
                emit channelRunningChanged(channel, false);
                return false;
            }
            joined = target->joinMulticastGroup(config_.multicastGroup, interface);
        }
        if (!joined) {
            const QString message = target->errorString();
            target->close();
            emit errorOccurred(QStringLiteral("%1 UDP 加入组播 %2 失败：%3")
                .arg(channel, config_.multicastGroup.toString(), message));
            emit channelRunningChanged(channel, false);
            return false;
        }
    }
    channelEpochs_[target] = QUuid::createUuid().toString(QUuid::WithoutBraces);
    channelLastTimes_[target] = 0;
    channelSegments_[target] = 0;
    emit channelRunningChanged(channel, true);
    return true;
}

void UdpTelemetrySource::closeChannel(QUdpSocket* target, const QString& channel)
{
    if (!target || target->state() != QAbstractSocket::BoundState) return;
    if (!config_.multicastGroup.isNull())
        target->leaveMulticastGroup(config_.multicastGroup);
    target->close();
    emit channelRunningChanged(channel, false);
}

void UdpTelemetrySource::startMain()
{
    if (!configured_ || !config_.mainEnabled || !mainDecoderConfigured_) return;
    const bool wasRunning = isRunning();
    bindChannel(&socket_, config_.port, QStringLiteral("星上遥测"));
    if (wasRunning != isRunning()) emit runningChanged(isRunning());
}

void UdpTelemetrySource::startDynamics()
{
    if (!configured_ || !config_.dynamicsEnabled || config_.dynamicsPort == 0
        || !dynamicsDecoderConfigured_) return;
    const bool wasRunning = isRunning();
    bindChannel(&dynamicsSocket_, config_.dynamicsPort, QStringLiteral("动力学遥测"));
    if (wasRunning != isRunning()) emit runningChanged(isRunning());
}

void UdpTelemetrySource::stopMain()
{
    const bool wasRunning = isRunning();
    closeChannel(&socket_, QStringLiteral("星上遥测"));
    if (wasRunning != isRunning()) emit runningChanged(isRunning());
}

void UdpTelemetrySource::stopDynamics()
{
    const bool wasRunning = isRunning();
    closeChannel(&dynamicsSocket_, QStringLiteral("动力学遥测"));
    if (wasRunning != isRunning()) emit runningChanged(isRunning());
}

void UdpTelemetrySource::restartMain()
{
    stopMain();
    startMain();
}

void UdpTelemetrySource::restartDynamics()
{
    stopDynamics();
    startDynamics();
}

bool UdpTelemetrySource::captureNextDecodedFrame(const QString& filePath, QString* error)
{
    if (filePath.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("帧保存路径不能为空。");
        return false;
    }
    if (!QDir().mkpath(QFileInfo(filePath).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建帧保存目录。");
        return false;
    }
    captureFilePath_ = QFileInfo(filePath).absoluteFilePath();
    if (error) error->clear();
    return true;
}

bool UdpTelemetrySource::decodeAndEmit(const QByteArray& packet, qint64 timestampNs,
                                       const LegacyFrameDecoder* decoder,
                                       bool dynamicsTraffic,
                                       int logicalFrameOrdinal,
                                       bool requireCanonicalMatch,
                                       bool reportRejection)
{
    // A multicast burst can contain a 182-byte slice whose APID is 0618,
    // while the real TMDisplay dynamics frame is the separate 898-byte
    // 4E31/ DD envelope on the dynamics socket.  Do not turn that main
    // channel fragment into a ParseError update that overwrites the latest
    // valid dynamics value.
    if (!dynamicsTraffic && packet.size() < 898
        && packet.left(2) == QByteArray::fromHex("0618")) {
        if (qEnvironmentVariableIsSet("VTMONITOR_UDP_PARSE_LOG")) {
            qInfo().noquote() << QStringLiteral(
                "[UDP_PARSE] logical_channel=main result=ignored_short_dynamics_fragment "
                "packet_size=%1").arg(packet.size());
        }
        return false;
    }
    if (!decoder) {
        if (reportRejection) {
            ++rejectedPacketCount_;
            if (dynamicsTraffic) ++rejectedDynamicsPacketCount_;
            else ++rejectedMainPacketCount_;
            emit packetRejected(QStringLiteral("当前协议未配置此 UDP 通道的遥测定义。"));
        }
        return false;
    }
    TelemetryBatch batch;
    QString error;
    if (!decoder->decodePacket(packet, timestampNs, &batch, &error,
                               requireCanonicalMatch)) {
        if (reportRejection) {
            ++rejectedPacketCount_;
            if (dynamicsTraffic) ++rejectedDynamicsPacketCount_;
            else ++rejectedMainPacketCount_;
        }
        if (reportRejection && qEnvironmentVariableIsSet("VTMONITOR_UDP_PARSE_LOG")) {
            qInfo().noquote() << QStringLiteral(
                "[UDP_PARSE] logical_channel=%1 result=rejected packet_size=%2 error=%3")
                .arg(dynamicsTraffic ? QStringLiteral("dynamics")
                                     : QStringLiteral("main"))
                .arg(packet.size()).arg(error);
        }
        if (reportRejection) emit packetRejected(error);
        return false;
    }
    batch.batchSequence = ++batchSequence_;
    batch.observation = observation_;
    batch.rawRecord = pendingRawRecord_;
    batch.logicalFrameOrdinal = logicalFrameOrdinal;
    batch.decodeGeneration = decodeGeneration_;
    batch.sourceChannel = dynamicsTraffic ? QStringLiteral("dynamics") : QStringLiteral("main");
    ++decodedPacketCount_;
    if (dynamicsTraffic) ++decodedDynamicsPacketCount_;
    else ++decodedMainPacketCount_;
    if (qEnvironmentVariableIsSet("VTMONITOR_UDP_PARSE_LOG")) {
        qInfo().noquote() << QStringLiteral(
            "[UDP_PARSE] logical_channel=%1 result=decoded packet_size=%2 updates=%3 "
            "decoded_main=%4 decoded_dynamics=%5")
            .arg(dynamicsTraffic ? QStringLiteral("dynamics")
                                 : QStringLiteral("main"))
            .arg(packet.size()).arg(batch.updates.size())
            .arg(decodedMainPacketCount_).arg(decodedDynamicsPacketCount_);
    }
    if (!captureFilePath_.isEmpty()) {
        const QString path = captureFilePath_;
        captureFilePath_.clear();
        QSaveFile file(path);
        if (!file.open(QIODevice::WriteOnly) || file.write(packet) != packet.size()
            || !file.commit()) {
            emit errorOccurred(QStringLiteral("保存原始遥测帧失败：%1").arg(file.errorString()));
        } else {
            emit frameCaptured(path, packet.size());
        }
    }
    emit batchReady(batch);
    return true;
}

void UdpTelemetrySource::readPendingDatagrams(QUdpSocket* receiver)
{
    if (!receiver) return;
    while (receiver->hasPendingDatagrams()) {
        const QNetworkDatagram datagram = receiver->receiveDatagram();
        if (!datagram.isValid()) continue;
        ++receivedDatagramCount_;
        const QByteArray bytes = datagram.data();
        const qint64 timestampNs = QDateTime::currentMSecsSinceEpoch() * 1000000LL;
        const bool dynamicsChannel = receiver == &dynamicsSocket_;
        if (channelLastTimes_.value(receiver) > timestampNs) ++channelSegments_[receiver];
        channelLastTimes_[receiver] = timestampNs;
        observation_ = {QStringLiteral("udp://") + datagram.senderAddress().toString()
            + QLatin1Char(':') + QString::number(datagram.senderPort()), channelEpochs_.value(receiver),
            QStringLiteral("GROUND_RECEIVE_UTC"), channelSegments_.value(receiver)};
        pendingRawRecord_={};
        emit rawDatagramReceived(bytes, datagram.senderAddress().toString() + QLatin1Char(':')
            + QString::number(datagram.senderPort()),
            dynamicsChannel ? QStringLiteral("dynamics") : QStringLiteral("main"), timestampNs);
        if (dynamicsChannel) ++receivedDynamicsDatagramCount_;
        else ++receivedMainDatagramCount_;


        if (qEnvironmentVariableIsSet("VTMONITOR_UDP_PARSE_LOG")) {
            qInfo().noquote() << QStringLiteral(
                "[UDP_PARSE] channel=%1 datagram_size=%2 received_main=%3 "
                "received_dynamics=%4")
                .arg(dynamicsChannel ? QStringLiteral("dynamics")
                                     : QStringLiteral("main"))
                .arg(bytes.size()).arg(receivedMainDatagramCount_)
                .arg(receivedDynamicsDatagramCount_);
        }

        int logicalFrameOrdinal=0;
        routeTelemetryDatagram(bytes, dynamicsChannel,
            [&](const QByteArray& frame, bool logicalDynamics, bool canonical, bool report) {
                const int ordinal=++logicalFrameOrdinal;
                const auto* selected = logicalDynamics ? (dynamicsDecoderConfigured_ ? &dynamicsDecoder_ : nullptr) : (mainDecoderConfigured_ ? &mainDecoder_ : nullptr);
                return decodeAndEmit(frame, timestampNs, selected, logicalDynamics, ordinal, canonical, report);
            });
        emit rawPacketProcessed(pendingRawRecord_,decodeGeneration_);
        pendingRawRecord_={};
    }
}
