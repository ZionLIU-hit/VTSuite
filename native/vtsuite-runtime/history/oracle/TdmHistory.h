#pragma once

#include "history/HistoryIndexedResult.h"
#include <QTimeZone>
#include <optional>

namespace VtmOracle::TdmHistory {
class ScopedArchiveZone {
public:
    explicit ScopedArchiveZone(const QTimeZone& zone);
    ~ScopedArchiveZone();
    ScopedArchiveZone(const ScopedArchiveZone&) = delete;
    ScopedArchiveZone& operator=(const ScopedArchiveZone&) = delete;
private:
    std::optional<QTimeZone> previous_;
};
QTimeZone archiveZone();
QByteArray decodeLobHex(QStringView value, qsizetype expectedBytes);
// The archive may pad both the timestamp prefix and the data slots to capacity,
// or store just the valid rows. Offsets are Oracle BLOB offsets (one-based).
struct Slot {
    qint64 timestampOffset;
    qint64 payloadOffset;
};
Slot locateSlot(qint64 rows, qint64 capacity, int stampWidth, qint64 stride,
                qint64 blobBytes, qint64 index);
void decodeRaw(QByteArray bytes, int lowBit, int highBit,
               HistoryIndexedResult::TypedSample& sample);
QJsonArray tasks();
QJsonArray variables(const QString& session);
QJsonArray bounds(const QString& session, qint64 fromNs, qint64 toNs);
void forEachSample(const QJsonArray& frozen, const QStringList& ids, qint64 fromNs, qint64 toNs,
                   const std::atomic_bool& cancel,
                   const std::function<bool(const HistoryIndexedResult::TypedSample&)>& visitor);
QJsonObject rawPacket(const QString& session, qint64 sequence, const QTimeZone& zone);
std::optional<qint64> timeNs(QByteArrayView stamp, const QTimeZone& zone);
}
