#include "history/HistoryCurrentProtocol.h"
#include "history/HistoryStore.h"
#include "history/simple/Observation.h"
#include "history/simple/SimpleHistory.h"
#include "protocol/ProtocolJsonCodec.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QSaveFile>
#include <QTextStream>
#include <QThread>
#include <QtEndian>

#include <array>
#include <bit>
#include <cmath>
#include <span>
#include <stdexcept>

using namespace VtmHistory;

namespace {

constexpr int defaultFrameCount = 1000000;
constexpr int writeBatchFrames = 4096;
constexpr qint64 epochNs = 1700000000000000000LL;
constexpr qint64 framePeriodNs = 1000000LL;
const QString source = QStringLiteral("xyz-fixture");
const QString channel = QStringLiteral("main");

void require(bool condition, const QString& message)
{
    if (!condition) throw std::runtime_error(message.toUtf8().constData());
}

QVector<TelemetryDefinition> definitions()
{
    QVector<TelemetryDefinition> result;
    for (const auto& id : {QStringLiteral("xyz-x"), QStringLiteral("xyz-y"), QStringLiteral("xyz-z")}) {
        TelemetryDefinition definition;
        definition.id = id;
        definition.name = id;
        definition.unit = QStringLiteral("m");
        definition.dataType = TelemetryDataType::Float64;
        definition.sourceSymbol = id;
        definition.scale = 1.0;
        definition.streamPosition = result.size() * 8;
        definition.declaredLength = 8;
        definition.elementLength = 8;
        definition.bitWidth = 64;
        result.append(std::move(definition));
    }
    return result;
}

int segmentForSequence(int sequence)
{
    if (sequence <= 250000) return 0;
    if (sequence == 250001) return 1;
    if (sequence <= 500000) return 2;
    if (sequence == 500001) return 3;
    if (sequence <= 750000) return 4;
    if (sequence == 750001) return 5;
    return 6;
}

std::array<double, 3> coordinates(int sequence, int segment)
{
    if (sequence == 250001) return {-38.0, 0.0, -23.0};
    if (sequence == 500001) return {4.0, 0.0, 32.0};
    if (sequence == 750001) return {34.0, 0.0, -7.0};
    const int runStart = segment == 0 ? 1 : segment == 2 ? 250002
        : segment == 4 ? 500002 : 750002;
    const double time = double(sequence - runStart) * 0.0005;
    const double offset = segment % 2 ? 30.0 : -40.0;
    return {10.0 * std::sin(time) + offset,
            std::cos(time * 0.73) * 4.0,
            double((sequence - runStart) % 127) * 0.23 + segment * 3.0};
}

QByteArray packetBytes(const std::array<double, 3>& values)
{
    QByteArray bytes(24, Qt::Uninitialized);
    for (int axis = 0; axis < 3; ++axis)
        qToLittleEndian(std::bit_cast<quint64>(values[size_t(axis)]),
                        reinterpret_cast<uchar*>(bytes.data() + axis * 8));
    return bytes;
}

void writeJson(const QString& path, const QJsonObject& object)
{
    QSaveFile file(path);
    require(file.open(QIODevice::WriteOnly), file.errorString());
    const auto bytes = QJsonDocument(object).toJson(QJsonDocument::Indented);
    require(file.write(bytes) == bytes.size() && file.commit(), file.errorString());
}

void waitForRawCommit(HistoryStore& raw, qint64 target)
{
    QElapsedTimer timer;
    timer.start();
    for (;;) {
        const auto status = raw.status();
        if (status.value(QStringLiteral("committed")).toString().toLongLong() >= target) return;
        require(status.value(QStringLiteral("error")).toString().isEmpty(),
                status.value(QStringLiteral("error")).toString());
        require(timer.elapsed() < 60000,
                QStringLiteral("Timed out waiting for raw packet commit %1").arg(target));
        QThread::msleep(1);
    }
}

void generate(const QString& outputDirectory, int frameCount)
{
    const QFileInfo outputInfo(outputDirectory);
    require(!outputInfo.exists(), QStringLiteral("Choose a new fixture output directory."));
    require(frameCount >= 3 && frameCount <= defaultFrameCount,
            QStringLiteral("Frame count must be between 3 and 1000000."));
    const QString root = outputInfo.absoluteFilePath();
    const QString records = QDir(root).filePath(QStringLiteral("history"));
    require(QDir().mkpath(records), QStringLiteral("Cannot create XYZ fixture directory."));

    QString error;
    const auto sourceDefinitions = definitions();
    const QString protocolFile = QDir(root).filePath(QStringLiteral("xyz-protocol.json"));
    require(ProtocolJsonCodec::saveToFile(protocolFile, sourceDefinitions, &error), error);
    QVector<TelemetryDefinition> persistedDefinitions;
    QJsonObject metadata;
    require(ProtocolJsonCodec::loadFromFile(protocolFile, &persistedDefinitions, &error, &metadata), error);
    auto protocol = std::make_shared<HistoryCurrentProtocol>();
    protocol->setCurrent(persistedDefinitions, metadata);
    const quint64 generation = protocol->generation();
    const QString fingerprint = protocol->decodeFingerprint(generation);
    const auto variables = SimpleHistory::variables(persistedDefinitions);
    require(variables.size() == 3, QStringLiteral("XYZ protocol must contain three axes."));

    QVector<Domain> domains;
    for (int segment = 0; segment < 7; ++segment) {
        Domain domain;
        domain.key = segment + 1;
        domain.source = source;
        domain.channel = channel;
        domain.clock = source + QLatin1Char('|') + channel;
        domain.segment = quint64(segment);
        domains.append(domain);
    }

    QElapsedTimer total;
    total.start();
    HistoryStore raw;
    require(raw.start(records, &error, true), error);
    const QString session = raw.status().value(QStringLiteral("session_id")).toString();
    require(!session.isEmpty(), QStringLiteral("Raw recorder did not create a session."));
    const QString sessionProtocol = QDir(records).filePath(session + QStringLiteral(".protocol.json"));
    require(QFile::copy(protocolFile, sessionProtocol), QStringLiteral("Cannot copy the session protocol snapshot."));

    const QString observationFile = SimpleHistory::rowObservationFile(records, session, fingerprint);
    auto observations = createCompactObservationStore(observationFile);
    observations->initialize(session, fingerprint, variables, domains);

    QVector<qint64> variableKeys;
    for (const auto& variable : variables) variableKeys.append(variable.key);
    qint64 lastCommitted = 0;
    QVector<Observation> batch;
    batch.reserve(writeBatchFrames * variables.size());
    for (int sequence = 1; sequence <= frameCount; ++sequence) {
        const int segment = segmentForSequence(sequence);
        const auto values = coordinates(sequence, segment);
        const qint64 receiveNs = epochNs + qint64(sequence - 1) * framePeriodNs;
        const QString epoch = QStringLiteral("run-%1").arg(segment);
        const auto token = raw.appendWithToken(packetBytes(values), source, channel, receiveNs, epoch);
        require(token.isValid() && token.sequence == sequence,
                QStringLiteral("Raw packet %1 was rejected or reordered.").arg(sequence));

        for (qsizetype axis = 0; axis < variables.size(); ++axis) {
            Observation observation;
            observation.variable = variables[axis].key;
            observation.timeNs = receiveNs;
            observation.receiveNs = receiveNs;
            observation.sequence = sequence;
            observation.logical = 1;
            observation.ordinal = 0;
            observation.domain = domains[segment].key;
            observation.raw = Value::real(values[size_t(axis)]);
            observation.engineering = observation.raw;
            observation.quality = DataQuality::Valid;
            observation.applicability = TelemetryApplicability::Applicable;
            batch.append(std::move(observation));
        }

        if (sequence % writeBatchFrames == 0 || sequence == frameCount) {
            waitForRawCommit(raw, sequence);
            observations->append(std::span<const Observation>(batch.constData(), size_t(batch.size())), sequence);
            lastCommitted = sequence;
            batch.clear();
        }
    }
    raw.stop();
    if (lastCommitted > 0) {
        observations->markCoverage(variableKeys, Range{1, lastCommitted}, lastCommitted);
        observations->finalizeSummaries(true);
        observations->sealOpenBlocks();
    }
    observations.reset();
    const QString rawFile = QDir(records).filePath(session + QStringLiteral(".sqlite"));
    QJsonArray runBoundaries;
    for (const int boundary : {1, 250001, 250002, 500001, 500002, 750001, 750002})
        if (boundary <= frameCount) runBoundaries.append(boundary);
    QJsonArray isolatedFrames;
    for (const int sequence : {250001, 500001, 750001})
        if (sequence <= frameCount) isolatedFrames.append(sequence);
    QJsonArray prefixes;
    for (const int prefix : {10000, 100000, defaultFrameCount}) {
        if (prefix > frameCount) continue;
        prefixes.append(QJsonObject{{"frames", prefix}, {"windowUpperSequence", prefix},
            {"frozenRecordingUpperSequence", frameCount}, {"fromNs", QString::number(epochNs)},
            {"toExclusiveNs", QString::number(epochNs + qint64(prefix) * framePeriodNs)}});
    }
    const auto rawStatus = raw.status();
    const auto manifest = QJsonObject{
        {"fixture", QStringLiteral("VTM 1.10 XYZ synthetic recording")},
        {"recordingId", session}, {"sourceId", session}, {"directory", records},
        {"rawFile", rawFile}, {"observationFile", observationFile},
        {"protocolFile", sessionProtocol}, {"protocolToLoad", protocolFile},
        {"frameCount", frameCount}, {"physicalPacketCount", frameCount},
        {"observationCount", qint64(frameCount) * 3},
        {"variableIds", QJsonArray{variables[0].id, variables[1].id, variables[2].id}},
        {"fromNs", QString::number(epochNs)},
        {"toNs", QString::number(epochNs + qint64(frameCount - 1) * framePeriodNs)},
        {"toExclusiveNs", QString::number(epochNs + qint64(frameCount) * framePeriodNs)},
        {"upperSequence", frameCount}, {"runStartSequences", runBoundaries},
        {"isolatedFrameSequences", isolatedFrames}, {"prefixes", prefixes},
        {"sqliteVersion", rawStatus.value(QStringLiteral("sqlite_version"))},
        {"rawBytes", QFileInfo(rawFile).size()},
        {"observationBytes", QFileInfo(observationFile).size()},
        {"plotSummaryStore", QStringLiteral("compact observation buckets in observationFile")},
        {"protocolBytes", QFileInfo(sessionProtocol).size()}, {"elapsedMs", total.elapsed()}};
    writeJson(QDir(root).filePath(QStringLiteral("xyz-fixture.json")), manifest);
    QTextStream(stdout) << QJsonDocument(manifest).toJson(QJsonDocument::Compact) << Qt::endl;
}

}

int main(int argc, char** argv)
{
    QCoreApplication application(argc, argv);
    const auto arguments = application.arguments();
    if (arguments.size() < 2 || arguments.size() > 3) {
        QTextStream(stderr) << "Usage: history_xyz_fixture <new-output-directory> [frame-count]" << Qt::endl;
        return 2;
    }
    bool countOk = true;
    const int frameCount = arguments.size() == 3 ? arguments[2].toInt(&countOk) : defaultFrameCount;
    if (!countOk) {
        QTextStream(stderr) << "Frame count must be an integer." << Qt::endl;
        return 2;
    }
    try {
        generate(arguments[1], frameCount);
        return 0;
    } catch (const std::exception& error) {
        QTextStream(stderr) << error.what() << Qt::endl;
        return 1;
    }
}
