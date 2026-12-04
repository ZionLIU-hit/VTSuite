// Data and sample cadence from VT-Testing 2f6c3d552ce5, tools/
// history_recorded_query_fixture.cpp and state_transition_lod_benchmark.cpp.
// This is an accelerated recorder workload. No receiver or wall-clock wait is involved.
#include "history/HistoryCurrentProtocol.h"
#include "history/HistoryStore.h"
#include "history/simple/ObservationRecorder.h"
#include "history/simple/SimpleHistory.h"
#include "protocol/LegacyFrameDecoder.h"
#include "protocol/ProtocolJsonCodec.h"

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QJsonDocument>
#include <QSaveFile>
#include <QTextStream>
#include <QtEndian>
#include <cmath>
#include <stdexcept>

using namespace VtmHistory;
namespace {
constexpr qint64 defaultStartNs = 1700000000000000000LL;
constexpr quint64 exactBase = 9007199254740993ULL;
const QString source = QStringLiteral("synthetic-source");
const QString channel = QStringLiteral("main");

void require(bool ok, const QString& message) {
    if (!ok) throw std::runtime_error(message.toUtf8().constData());
}

void saveJson(const QString& path, const QJsonObject& document) {
    QSaveFile file(path);
    require(file.open(QIODevice::WriteOnly), file.errorString());
    const auto bytes = QJsonDocument(document).toJson(QJsonDocument::Indented);
    require(file.write(bytes) == bytes.size() && file.commit(), file.errorString());
}

QVector<TelemetryDefinition> definitions(bool mixed) {
    QVector<TelemetryDefinition> result;
    const QStringList ids{"numeric-u64", "numeric-f64", "numeric-counter", "numeric-range",
        "state-stable", "state-sparse", "state-dense", "state-bursty", "state-invalid", "state-u64"};
    const QList<TelemetryDataType> types{TelemetryDataType::UInt64, TelemetryDataType::Float64,
        TelemetryDataType::UInt64, TelemetryDataType::UInt32, TelemetryDataType::Enum,
        TelemetryDataType::Enum, TelemetryDataType::Enum, TelemetryDataType::UInt8,
        TelemetryDataType::Enum, TelemetryDataType::UInt64};
    for (int n = 0; n < (mixed ? 10 : 20); ++n) {
        TelemetryDefinition d;
        d.name = d.id = mixed ? ids[n] : QStringLiteral("trend_%1").arg(n, 2, 10, QLatin1Char('0'));
        d.dataType = mixed ? types[n] : TelemetryDataType::UInt16;
        // The mixed VTM fixture passes predecoded values. Give the protocol a
        // concrete layout for catalog/identity loading on both products.
        const int width = !mixed ? 2 : (n < 3 || n == 9) ? 8 : n == 3 ? 4 : 1;
        d.streamPosition = result.isEmpty() ? 0 : result.last().streamPosition + result.last().declaredLength;
        d.bitWidth = width * 8;
        d.elementLength = d.declaredLength = width;
        if (mixed) {
            d.unit = QStringLiteral("code");
            d.semanticType = n >= 4 ? TelemetrySemanticType::Enum : TelemetrySemanticType::Numeric;
            if (n >= 4) d.enumMapping = {{1, QStringLiteral("OFF")}, {3, QStringLiteral("ON")}};
        }
        result.append(d);
    }
    return result;
}

Observation mixedSample(int n, qint64 key, qint64 seq, qint64 time) {
    Observation row;
    row.variable = key; row.sequence = seq; row.logical = 0; row.ordinal = 0;
    row.timeNs = row.receiveNs = time;
    row.quality = DataQuality::Valid; row.applicability = TelemetryApplicability::Applicable;
    switch (n) {
    case 0: row.raw = Value::unsignedInteger(exactBase + quint64(seq) * 17); break;
    case 1: row.raw = Value::real(std::sin(double(seq) * 0.00031) * 100); break;
    case 2: row.raw = Value::unsignedInteger(quint64(seq) * 1024); break;
    case 3: row.raw = Value::unsignedInteger(quint64((seq * 37) % 4096)); break;
    case 4: row.raw = Value::signedInteger(1); break;
    case 5: row.raw = Value::signedInteger(seq % 7200 < 2 ? 3 : 1); break;
    case 6: row.raw = Value::signedInteger(seq % 2 ? 1 : 3); break;
    case 7: row.raw = Value::signedInteger(seq % 120 < 16 && !(seq % 2) ? 3 : 1); break;
    case 8:
        if (seq % 12000 == 0) row.quality = DataQuality::ParseError;
        else row.raw = Value::signedInteger(seq % 2 ? 1 : 3);
        break;
    case 9: row.raw = Value::unsignedInteger(exactBase + quint64(seq % 2)); break;
    }
    row.engineering = row.raw;
    return row;
}

void generate(const QString& dest, bool mixed, int count, qint64 startNs) {
    const QDir root(QFileInfo(dest).absoluteFilePath());
    const QString records = root.filePath("history");
    require(!root.exists() && QDir().mkpath(records), QStringLiteral("Use a new fixture directory."));
    auto defs = definitions(mixed);
    QString error;
    const QString protocolPath = root.filePath("protocol.json");
    require(ProtocolJsonCodec::saveToFile(protocolPath, defs, &error), error);
    QJsonObject metadata;
    require(ProtocolJsonCodec::loadFromFile(protocolPath, &defs, &error, &metadata), error);
    auto current = std::make_shared<HistoryCurrentProtocol>();
    current->setCurrent(defs, metadata);
    const auto gen = current->generation();
    const auto vars = SimpleHistory::variables(defs);
    QHash<QString, qint64> keys;
    for (const auto& var : vars) keys.insert(var.id, var.key);
    LegacyFrameDecoder decoder;
    if (!mixed) require(decoder.configure(defs, &error), error);
    HistoryStore raw;
    ObservationRecorder typed;
    QObject::connect(&raw, &HistoryStore::rawCommitted, &typed, &ObservationRecorder::rawCommitted, Qt::DirectConnection);
    require(raw.start(records, &error, true), error);
    const auto session = raw.status().value("session_id").toString();
    const auto fingerprint = current->decodeFingerprint(gen);
    require(typed.start(records, session, fingerprint, defs, gen, &error, raw.recordingFileGuard(), current), error);
    require(QFile::copy(protocolPath, QDir(records).filePath(session + ".protocol.json")), "session protocol snapshot");
    const qint64 periodNs = mixed ? 500000000LL : 10000000000LL;
    QElapsedTimer recording; recording.start();
    for (int seq = 1; seq <= count; ++seq) {
        const qint64 time = startNs + (seq - 1) * periodNs;
        const QString epoch = mixed && seq > 259200 ? QStringLiteral("epoch-b") : QStringLiteral("epoch-a");
        QByteArray bytes(mixed ? 8 : defs.size() * 2, Qt::Uninitialized);
        if (mixed) qToLittleEndian(quint64(seq), bytes.data());
        else for (int n = 0; n < defs.size(); ++n) qToBigEndian(quint16((seq * 17 + n * 7919) & 0xffff), bytes.data() + n * 2);
        const auto token = raw.appendWithToken(bytes, source, channel, time, epoch);
        require(token.isValid(), "raw input rejected");
        typed.packetStarted(token, gen, source, channel, time, epoch);
        if (mixed) {
            QVector<Observation> rows;
            rows.reserve(defs.size());
            for (int n = 0; n < defs.size(); ++n) rows.append(mixedSample(n, keys.value(defs[n].id), seq, time));
            typed.recordFrame(token, gen, 0, time, std::move(rows));
        } else {
            TelemetryBatch wire;
            require(decoder.decodePacket(bytes, time, &wire, &error), error);
            require(wire.updates.size() == defs.size(), "decoded count");
            wire.batchSequence = token.sequence; wire.rawRecord = token; wire.logicalFrameOrdinal = 1; wire.decodeGeneration = gen;
            typed.recordDecodedFrame(token, gen, 1, time, std::move(wire));
        }
        typed.packetProcessed(token, gen);
        // Keep accelerated input bounded while preserving the production writer.
        if (seq % 4096 == 0) {
            QElapsedTimer waiting; waiting.start();
            for (;;) {
                auto s = typed.status();
                if (s.value("coverage_upper").toVariant().toLongLong() >= seq) break;
                require(s.value("error").toString().isEmpty() && waiting.elapsed() < 45000,
                        QString::fromUtf8(QJsonDocument(s).toJson(QJsonDocument::Compact)));
                QThread::msleep(2);
            }
        }
    }
    raw.stop(); typed.stop();
    const auto rawStatus = raw.status(), typedStatus = typed.status();
    require(rawStatus.value("committed").toVariant().toLongLong() == count, "raw committed count");
    require(typedStatus.value("coverage_upper").toVariant().toLongLong() == count, "typed coverage");
    require(typedStatus.value("stored_rows").toVariant().toLongLong() == qint64(count) * defs.size(), "typed row count");
    const auto rawPath = QDir(records).filePath(session + ".sqlite");
    const auto sidecar = SimpleHistory::rowObservationFile(records, session, fingerprint);
    QJsonArray ids; QJsonObject byId;
    for (const auto& d : defs) {
        byId.insert(d.id, QJsonObject{{"samples", QString::number(count)}});
        if (ids.size() < 10) ids.append(d.id);
    }
    const QJsonObject manifest{{"model", mixed ? "mixed-2Hz" : "numeric-0.1Hz"}, {"fixture_version", 1},
        {"protocol_json", protocolPath}, {"raw_file", rawPath}, {"typed_file", sidecar}, {"session", session},
        {"time_basis", "receive"}, {"from_ns", QString::number(startNs)}, {"to_ns", QString::number(startNs + (count - 1) * periodNs)},
        {"ids", ids}, {"expected_counts", QJsonObject{{"physical_packets", count}, {"by_id", byId}}},
        {"observation_count", qint64(count) * defs.size()}, {"raw_bytes", QFileInfo(rawPath).size()},
        {"typed_bytes", QFileInfo(sidecar).size()}, {"protocol_bytes", QFileInfo(protocolPath).size()},
        {"period_ns", QString::number(periodNs)}, {"decode_fingerprint", fingerprint}, {"recorder_ms", recording.elapsed()}};
    saveJson(root.filePath("native_fixture.json"), manifest);
    QTextStream(stdout) << QJsonDocument(manifest).toJson(QJsonDocument::Compact) << Qt::endl;
}
}
int main(int argc, char** argv) {
    QCoreApplication app(argc, argv);
    const auto args = app.arguments();
    if (args.size() < 3 || (args[1] != "mixed" && args[1] != "numeric")) return 2;
    const bool mixed = args[1] == "mixed";
    try {
        const int count = args.size() > 3 ? args[3].toInt() : mixed ? 518400 : 25921;
        require(count > 0, "positive sample count required");
        bool validStart = true;
        const qint64 startNs = args.size() > 4 ? args[4].toLongLong(&validStart) : defaultStartNs;
        require(validStart && args.size() <= 5, "expected [sample count] [start nanoseconds]");
        generate(args[2], mixed, count, startNs);
        return 0;
    } catch (const std::exception& e) { QTextStream(stderr) << e.what() << Qt::endl; return 1; }
}
