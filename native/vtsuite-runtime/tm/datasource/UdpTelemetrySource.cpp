#include <QUuid>
#include "UdpTelemetrySource.h"
#include <chrono>
#include "ProtocolJsonCodec.h"
#include "DatagramRouting.h"
#include "core/TelemetryProtocolAccess.h"

#include <QDateTime>
#include <QElapsedTimer>
#include <QNetworkDatagram>
#include <QFileInfo>
#include <QDir>
#include <QSaveFile>
#include <QRegularExpression>
#include <algorithm>
namespace {
QString rejectionCode(const QString& reason)
{
    if (reason.contains(QStringLiteral("多个无包含关系"))
        || reason.contains(QStringLiteral("多个无条件布局")))
        return QStringLiteral("ambiguous_route");
    if (reason.contains(QStringLiteral("报文标识已匹配"))
        || reason.contains(QStringLiteral("数据长度不足")))
        return QStringLiteral("frame_too_short");
    if (reason.contains(QStringLiteral("长度字段"))
        || reason.contains(QStringLiteral("长度声明")))
        return QStringLiteral("invalid_length");
    if (reason.contains(QStringLiteral("未找到 APID=")))
        return QStringLiteral("no_route");
    return QStringLiteral("decode_rejected");
}
}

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
            if (source->error() == QAbstractSocket::UnknownSocketError) return;
            const auto message = QStringLiteral("%1 UDP：%2").arg(channel, source->errorString());
            emit errorOccurred(message);
            emit socketFailure(message);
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
    rejectedCaptureChannelId_.clear();
    rejectedCaptureFilePath_.clear();
    lastRejectedCapture_ = {};
}

QJsonObject UdpTelemetrySource::channelDiagnostics() const
{
    QJsonObject rejectionReasons;
    for (auto entry = rejectionReasons_.cbegin(); entry != rejectionReasons_.cend(); ++entry)
        rejectionReasons.insert(entry.key(), double(entry.value()));
    return QJsonObject{
        {QStringLiteral("channelId"), channelId_},
        {QStringLiteral("name"), channelName_},
        {QStringLiteral("port"), int(localPort() ? localPort() : localDynamicsPort())},
        {QStringLiteral("enabled"), config_.mainEnabled || config_.dynamicsEnabled},
        {QStringLiteral("running"), isRunning()},
        {QStringLiteral("protocolSourceIds"), QJsonArray::fromStringList(sourceIds_)},
        {QStringLiteral("receivedDatagrams"), double(receivedDatagramCount_)},
        {QStringLiteral("logicalFrames"), double(logicalFrameCount_)},
        {QStringLiteral("matchedFrames"), double(matchedFrameCount_)},
        {QStringLiteral("decodedFrames"), double(decodedPacketCount_)},
        {QStringLiteral("updateFrames"), double(updateFrameCount_)},
        {QStringLiteral("matchedNoUpdateFrames"), double(matchedNoUpdateFrameCount_)},
        {QStringLiteral("conditionalNotApplicableFrames"),
            double(conditionalNotApplicableFrameCount_)},
        {QStringLiteral("localFieldErrorFrames"), double(localFieldErrorFrameCount_)},
        {QStringLiteral("rejectedFrames"), double(rejectedPacketCount_)},
        {QStringLiteral("malformedEnvelopes"), double(malformedEnvelopeCount_)},
        {QStringLiteral("rejectionReasons"), rejectionReasons},
        {QStringLiteral("recentRejections"), recentRejections_},
        {QStringLiteral("lastRejectedCapture"), lastRejectedCapture_}
    };
}

bool UdpTelemetrySource::captureNextRejectedDatagram(const QString& channelId,
                                                      const QString& filePath,
                                                      QString* error)
{
    if (channelId != channelId_) {
        if (error) *error = QStringLiteral("捕获通道与当前接收器不匹配。");
        return false;
    }
    if (!isRunning()) {
        if (error) *error = QStringLiteral("请先启动指定的 UDP 接收通道。");
        return false;
    }
    if (filePath.trimmed().isEmpty()) {
        if (error) *error = QStringLiteral("失败报文保存路径不能为空。");
        return false;
    }
    if (!QDir().mkpath(QFileInfo(filePath).absolutePath())) {
        if (error) *error = QStringLiteral("无法创建失败报文保存目录。");
        return false;
    }
    rejectedCaptureChannelId_ = channelId;
    rejectedCaptureFilePath_ = QFileInfo(filePath).absoluteFilePath();
    lastRejectedCapture_ = {{QStringLiteral("state"), QStringLiteral("WAITING")},
                            {QStringLiteral("channelId"), channelId},
                            {QStringLiteral("path"), rejectedCaptureFilePath_}};
    if (error) error->clear();
    return true;
}

bool UdpTelemetrySource::cancelRejectedCapture(const QString& channelId)
{
    if (rejectedCaptureFilePath_.isEmpty() || rejectedCaptureChannelId_ != channelId)
        return false;
    rejectedCaptureFilePath_.clear();
    rejectedCaptureChannelId_.clear();
    lastRejectedCapture_ = {{QStringLiteral("state"), QStringLiteral("CANCELLED")},
                            {QStringLiteral("channelId"), channelId}};
    return true;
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
    if (config.channels.size() > 1) {
        if (error) *error = QStringLiteral("每个 UDP 数据源实例只配置一个物理通道。");
        return false;
    }
    if (config.channels.size() == 1) {
        const Channel& channel = config.channels.first();
        if (channel.id.trimmed().isEmpty() || channel.name.trimmed().isEmpty()) {
            if (error) *error = QStringLiteral("UDP 通道必须具有稳定 ID 和名称。");
            return false;
        }
        if (!channel.multicastGroup.isNull() && !channel.multicastGroup.isMulticast()) {
            if (error) *error = QStringLiteral("multicastGroup 不是合法组播地址。");
            return false;
        }
        QStringList selectedSources = channel.protocolSourceIds;
        TelemetryProtocolAccess::ChannelDefinitions selected;
        if (!selectedSources.isEmpty()) {
            selected = TelemetryProtocolAccess::forSources(definitions, selectedSources);
        } else if (!channel.legacyChannel.isEmpty()) {
            selectedSources = TelemetryProtocolAccess::sourceIdsForChannel(
                protocolMetadata, channel.legacyChannel);
            selected = selectedSources.isEmpty()
                ? TelemetryProtocolAccess::forChannel(
                    definitions, protocolMetadata, channel.legacyChannel)
                : TelemetryProtocolAccess::forSources(definitions, selectedSources);
        } else {
            selected.definitions = definitions;
            selected.indices.reserve(definitions.size());
            for (int index = 0; index < definitions.size(); ++index)
                selected.indices.append(index);
        }
        QVector<int> indices = selected.indices;
        if (indices.isEmpty() && !selected.definitions.isEmpty()) {
            indices.reserve(selected.definitions.size());
            for (int index = 0; index < selected.definitions.size(); ++index)
                indices.append(index);
        }
        QString modelError;
        QJsonObject selectedModel = selectedSources.isEmpty()
            ? telemetryModel
            : TelemetryProtocolAccess::modelForSources(
                protocolMetadata, selectedSources, telemetryModel, &modelError);
        if (selectedSources.isEmpty() && !channel.legacyChannel.isEmpty()) {
            const auto scoped = TelemetryProtocolAccess::forChannel(
                definitions, protocolMetadata, channel.legacyChannel);
            if (!scoped.definitions.isEmpty()) {
                selected = scoped;
                selectedModel = telemetryModel;
            }
        }
        if (!modelError.isEmpty()) {
            if (error) *error = modelError;
            return false;
        }
        LegacyFrameDecoder candidate;
        QString decoderError;
        if (selected.definitions.isEmpty()
            || !candidate.configure(selected.definitions, indices, selectedModel, &decoderError)) {
            if (error) *error = decoderError.isEmpty()
                ? QStringLiteral("所选 UDP 通道没有可解码的遥测定义。")
                : decoderError;
            return false;
        }
        if (selectedSources.size() > 1
            && !candidate.validateChannelSourceMatches(&decoderError)) {
            if (error) *error = decoderError;
            return false;
        }
        explicitDynamicsChannel_ = channel.legacyChannel.compare(
            QStringLiteral("dynamics"), Qt::CaseInsensitive) == 0;
        if (explicitDynamicsChannel_) {
            dynamicsDecoder_ = std::move(candidate);
            mainDecoder_.clear();
            mainDecoderConfigured_ = false;
            dynamicsDecoderConfigured_ = true;
        } else {
            mainDecoder_ = std::move(candidate);
            dynamicsDecoder_.clear();
            mainDecoderConfigured_ = true;
            dynamicsDecoderConfigured_ = false;
        }
        config_ = config;
        config_.listenAddress = channel.listenAddress;
        config_.multicastGroup = channel.multicastGroup;
        config_.port = channel.port;
        config_.dynamicsPort = 0;
        config_.mainEnabled = channel.enabled && !explicitDynamicsChannel_;
        config_.dynamicsEnabled = channel.enabled && explicitDynamicsChannel_;
        if (explicitDynamicsChannel_) config_.dynamicsPort = channel.port;
        config_.networkInterfaceName = channel.networkInterfaceName;
        config_.shareAddress = channel.shareAddress;
        channelId_ = channel.id;
        channelName_ = channel.name;
        configuredPort_ = channel.port;
        sourceIds_ = selectedSources;
        explicitChannel_ = true;
        protocolMetadata_ = protocolMetadata;
        selectedTelemetryModel_ = selectedModel;
        malformedEnvelopeCount_ = 0;
        rejectionReasons_.clear();
        recentRejections_ = {};
        batchSequence_ = 0;
        receivedDatagramCount_ = receivedMainDatagramCount_ = receivedDynamicsDatagramCount_ = 0;
        decodedPacketCount_ = decodedMainPacketCount_ = decodedDynamicsPacketCount_ = 0;
        rejectedPacketCount_ = rejectedMainPacketCount_ = rejectedDynamicsPacketCount_ = 0;
        logicalFrameCount_ = matchedFrameCount_ = updateFrameCount_ = 0;
        matchedNoUpdateFrameCount_ = conditionalNotApplicableFrameCount_ = 0;
        localFieldErrorFrameCount_ = 0;
        configured_ = true;
        emit protocolConfigured(ProtocolJsonCodec::toJsonObject(
            selected.definitions, {{QStringLiteral("telemetryModel"), selectedModel}}));
        if (error) error->clear();
        return true;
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
    channelId_ = config.configurationId.isEmpty() ? QStringLiteral("legacy") : config.configurationId;
    channelName_ = QStringLiteral("星上遥测");
    configuredPort_ = config.port;
    sourceIds_.clear();
    explicitChannel_ = false;
    protocolMetadata_ = protocolMetadata;
    selectedTelemetryModel_ = telemetryModel;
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
    rejectionReasons_.clear();
    recentRejections_ = {};
    logicalFrameCount_ = matchedFrameCount_ = updateFrameCount_ = 0;
    matchedNoUpdateFrameCount_ = conditionalNotApplicableFrameCount_ = 0;
    localFieldErrorFrameCount_ = 0;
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
    const QString label = explicitChannel_ && !channelName_.isEmpty() ? channelName_ : channel;
    QUdpSocket::BindMode mode = QUdpSocket::DefaultForPlatform;
    if (config_.shareAddress)
        mode = QUdpSocket::ShareAddress | QUdpSocket::ReuseAddressHint;
    if (!target->bind(config_.listenAddress, port, mode)) {
        emit errorOccurred(QStringLiteral("%1 UDP 端口 %2 绑定失败：%3")
            .arg(label).arg(port).arg(target->errorString()));
        emit channelRunningChanged(channel, false);
        return false;
    }
    // Leave room for a burst while the model thread serves a status request.
    constexpr int receiveBytes = 1024 * 1024;
    if (target->socketOption(QAbstractSocket::ReceiveBufferSizeSocketOption).toInt() < receiveBytes)
        target->setSocketOption(QAbstractSocket::ReceiveBufferSizeSocketOption, receiveBytes);
    if (!config_.multicastGroup.isNull()) {
        bool joined = false;
        if (config_.networkInterfaceName.isEmpty()) {
            joined = target->joinMulticastGroup(config_.multicastGroup);
        } else {
            const QNetworkInterface interface = QNetworkInterface::interfaceFromName(
                config_.networkInterfaceName);
            if (!interface.isValid()) {
                target->close();
                emit errorOccurred(QStringLiteral("%1 找不到网络接口：%2")
                                   .arg(label, config_.networkInterfaceName));
                emit channelRunningChanged(channel, false);
                return false;
            }
            joined = target->joinMulticastGroup(config_.multicastGroup, interface);
        }
        if (!joined) {
            const QString message = target->errorString();
            target->close();
            emit errorOccurred(QStringLiteral("%1 UDP 加入组播 %2 失败：%3")
                .arg(label, config_.multicastGroup.toString(), message));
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
    bindChannel(&socket_, config_.port, explicitChannel_ ? channelId_ : QStringLiteral("星上遥测"));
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
    closeChannel(&socket_, explicitChannel_ ? channelId_ : QStringLiteral("星上遥测"));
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

bool UdpTelemetrySource::decodeAndEmit(const QByteArray& packet, qint64 timestampNs, qint64 receiveMonotonicNs,
                                       const LegacyFrameDecoder* decoder,
                                       bool dynamicsTraffic,
                                       int logicalFrameOrdinal,
                                       bool requireCanonicalMatch,
                                       bool reportRejection)
{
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
    lastDecodeError_.clear();
    if (!decoder->decodePacket(packet, timestampNs, &batch, &error,
                               requireCanonicalMatch)) {
        lastDecodeError_ = error;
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
    batch.receiveMonotonicNs = receiveMonotonicNs;
    batch.observation = observation_;
    batch.rawRecord = pendingRawRecord_;
    batch.logicalFrameOrdinal = logicalFrameOrdinal;
    batch.decodeGeneration = decodeGeneration_;
    batch.sourceChannel = explicitChannel_ ? (config_.channels.isEmpty()
        ? channelId_ : config_.channels.first().legacyChannel.isEmpty()
            ? channelId_ : config_.channels.first().legacyChannel)
        : dynamicsTraffic ? QStringLiteral("dynamics") : QStringLiteral("main");
    ++matchedFrameCount_;
    if (batch.updates.isEmpty()) ++matchedNoUpdateFrameCount_;
    else {
        ++updateFrameCount_;
        if (std::any_of(batch.updates.cbegin(), batch.updates.cend(),
                [](const TelemetryUpdate& update) {
                    return update.quality == DataQuality::ParseError;
                }))
            ++localFieldErrorFrameCount_;
    }
    if (!batch.conditionApplicability.isEmpty()
        && std::all_of(batch.conditionApplicability.cbegin(), batch.conditionApplicability.cend(),
            [](TelemetryApplicability value) {
                return value == TelemetryApplicability::NotApplicable;
            }))
        ++conditionalNotApplicableFrameCount_;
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
    if (!receiver || scheduledReads_.contains(receiver)) return;
    QElapsedTimer slice;
    slice.start();
    int processed = 0;
    while (receiver->hasPendingDatagrams()) {
        // A continuously readable socket must not starve testing checkpoints
        // or pause/stop requests. Yield only between complete datagrams.
        if (processed && (processed >= 128 || slice.elapsed() >= 2)) {
            scheduledReads_.insert(receiver);
            QMetaObject::invokeMethod(this, [this, receiver] {
                scheduledReads_.remove(receiver);
                if (receiver->state() == QAbstractSocket::BoundState) readPendingDatagrams(receiver);
            }, Qt::QueuedConnection);
            return;
        }
        ++processed;
        // Stamp before reading, so a slow decoder cannot move an earlier
        // datagram across a concurrent command's response boundary.
        const auto receiveMonotonicNs = std::chrono::duration_cast<std::chrono::nanoseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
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
        const QString physicalChannel = explicitChannel_ ? (config_.channels.isEmpty()
            ? channelId_ : config_.channels.first().legacyChannel.isEmpty()
                ? channelId_ : config_.channels.first().legacyChannel)
            : dynamicsChannel ? QStringLiteral("dynamics") : QStringLiteral("main");
        emit rawDatagramReceived(bytes, datagram.senderAddress().toString() + QLatin1Char(':')
            + QString::number(datagram.senderPort()), physicalChannel, timestampNs);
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
        const auto* ingressDecoder = dynamicsChannel ? (dynamicsDecoderConfigured_ ? &dynamicsDecoder_ : nullptr) : (mainDecoderConfigured_ ? &mainDecoder_ : nullptr);
        const quint64 rejectedBefore = rejectedPacketCount_;
        DatagramRoutingSlice activeSlice;
        DatagramRoutingSummary summary;
        QVector<QJsonObject> rejectionDetails;
        routeTelemetryDatagram(bytes, dynamicsChannel, ingressDecoder ? ingressDecoder->datagramFraming() : ProtocolDatagramFraming{},
            [&](const QByteArray& frame, bool logicalDynamics, bool canonical, bool report) {
                const int ordinal=++logicalFrameOrdinal;
                ++logicalFrameCount_;
                const auto* selected = logicalDynamics ? (dynamicsDecoderConfigured_ ? &dynamicsDecoder_ : nullptr) : (mainDecoderConfigured_ ? &mainDecoder_ : nullptr);
                const bool accepted = decodeAndEmit(
                    frame, timestampNs, receiveMonotonicNs, selected, logicalDynamics, ordinal, canonical, report);
                if (!accepted && report) {
                    QJsonObject rejection{
                        {QStringLiteral("logicalFrameOrdinal"), ordinal},
                        {QStringLiteral("sliceOffset"), activeSlice.offset},
                        {QStringLiteral("sliceLength"), activeSlice.length},
                        {QStringLiteral("header"), QString::fromLatin1(frame.left(8).toHex(' ').toUpper())},
                        {QStringLiteral("reason"), lastDecodeError_},
                        {QStringLiteral("reasonCode"), rejectionCode(lastDecodeError_)},
                        {QStringLiteral("routeSelection"), selected
                            ? selected->lastRouteSelection() : QJsonObject{}}
                    };
                    if (frame.size() >= 2)
                        rejection.insert(QStringLiteral("apidOrFrameHex"),
                            QString::fromLatin1(frame.left(2).toHex().toUpper()));
                    static const QRegularExpression routeFields(
                        QStringLiteral("APID=([0-9A-F]{2}(?: [0-9A-F]{2})*)(?: Frame=([0-9A-F]+))?"));
                    const auto route = routeFields.match(lastDecodeError_);
                    if (route.hasMatch()) {
                        rejection.insert(QStringLiteral("apid"), route.captured(1).remove(QLatin1Char(' ')));
                        if (!route.captured(2).isEmpty())
                            rejection.insert(QStringLiteral("frame"), route.captured(2));
                    }
                    rejectionDetails.append(rejection);
                }
                return accepted;
            }, nullptr, &activeSlice, &summary);
        if (summary.malformedEnvelope) {
            ++malformedEnvelopeCount_;
            ++rejectedPacketCount_;
            if (dynamicsChannel) ++rejectedDynamicsPacketCount_;
            else ++rejectedMainPacketCount_;
            lastDecodeError_ = summary.failure;
            emit packetRejected(summary.failure);
            rejectionDetails.append(QJsonObject{
                {QStringLiteral("failureOffset"), summary.failureOffset},
                {QStringLiteral("reason"), summary.failure},
                {QStringLiteral("reasonCode"), QStringLiteral("malformed_outer_envelope")}
            });
        }
        if (rejectedPacketCount_ != rejectedBefore || summary.malformedEnvelope) {
            QJsonObject baseDiagnostic{
                {QStringLiteral("channelId"), physicalChannel},
                {QStringLiteral("name"), explicitChannel_ ? channelName_ :
                    dynamicsChannel ? QStringLiteral("动力学遥测") : QStringLiteral("星上遥测")},
                {QStringLiteral("port"), int(receiver->localPort())},
                {QStringLiteral("protocolSourceIds"), QJsonArray::fromStringList(sourceIds_)},
                {QStringLiteral("sender"), datagram.senderAddress().toString()},
                {QStringLiteral("senderPort"), datagram.senderPort()},
                {QStringLiteral("udpLength"), bytes.size()},
                {QStringLiteral("logicalFrames"), summary.logicalFrames},
                {QStringLiteral("sliceOffset"), activeSlice.offset},
                {QStringLiteral("sliceLength"), activeSlice.length},
                {QStringLiteral("header"), QString::fromLatin1(bytes.left(16).toHex(' ').toUpper())},
                {QStringLiteral("outerEnvelope"), summary.outerEnvelope}
            };
            baseDiagnostic.insert(QStringLiteral("apid"), QJsonValue::Null);
            baseDiagnostic.insert(QStringLiteral("frame"), QJsonValue::Null);
            for (const auto& detail : rejectionDetails) {
                QJsonObject diagnostic = baseDiagnostic;
                for (auto it = detail.constBegin(); it != detail.constEnd(); ++it)
                    diagnostic.insert(it.key(), it.value());
                ++rejectionReasons_[diagnostic.value(QStringLiteral("reasonCode")).toString()];
                lastDatagramDiagnostic_ = diagnostic;
                recentRejections_.append(diagnostic);
                while (recentRejections_.size() > 8) recentRejections_.removeAt(0);
            }
            if (!rejectedCaptureFilePath_.isEmpty() && rejectedCaptureChannelId_ == physicalChannel) {
                const QString path = rejectedCaptureFilePath_;
                rejectedCaptureFilePath_.clear();
                rejectedCaptureChannelId_.clear();
                QSaveFile file(path);
                if (!file.open(QIODevice::WriteOnly) || file.write(bytes) != bytes.size()
                    || !file.commit()) {
                    const QString error = file.errorString();
                    lastRejectedCapture_ = lastDatagramDiagnostic_;
                    lastRejectedCapture_.insert(QStringLiteral("state"), QStringLiteral("FAILED"));
                    lastRejectedCapture_.insert(QStringLiteral("error"), error);
                    emit errorOccurred(QStringLiteral("保存失败 UDP 数据报失败：%1").arg(error));
                } else {
                    lastRejectedCapture_ = lastDatagramDiagnostic_;
                    lastRejectedCapture_.insert(QStringLiteral("state"), QStringLiteral("CAPTURED"));
                    lastRejectedCapture_.insert(QStringLiteral("path"), path);
                    emit rejectedDatagramCaptured(physicalChannel, path, lastRejectedCapture_);
                }
            }
        }
        emit rawPacketProcessed(pendingRawRecord_,decodeGeneration_);
        pendingRawRecord_={};
    }
}
