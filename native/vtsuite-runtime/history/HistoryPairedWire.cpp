#include "HistoryPairedWire.h"

#include <QByteArray>
#include <QJsonArray>
#include <QtEndian>

#include <array>
#include <bit>
#include <cstddef>
#include <cstring>
#include <limits>
#include <map>
#include <stdexcept>

namespace vtsuite {
namespace {

using StreamKey = std::array<QString, 4>;
constexpr qsizetype commonRecordBytes = 36;
constexpr qsizetype axisRecordBytes = 40;

void writeUInt32(char* destination, quint32 value)
{
  qToLittleEndian(value, reinterpret_cast<uchar*>(destination));
}

void writeInt32(char* destination, qint32 value)
{
  qToLittleEndian(value, reinterpret_cast<uchar*>(destination));
}

void writeInt64(char* destination, qint64 value)
{
  qToLittleEndian(value, reinterpret_cast<uchar*>(destination));
}

void writeDouble(char* destination, double value)
{
  qToLittleEndian(std::bit_cast<quint64>(value), reinterpret_cast<uchar*>(destination));
}

quint64 segmentValue(const PairContext& context)
{
  bool ok = false;
  const quint64 value = context.segment.toULongLong(&ok);
  if (!ok)
    throw std::runtime_error("Paired plot wire received a non-numeric domain segment.");
  return value;
}

} // namespace

QJsonObject encodeHistoryPairedWire(std::span<const CompactPairPoint> retained,
                                    std::span<const PairContext> contexts,
                                    bool xyz)
{
  const qsizetype axisCount = xyz ? 3 : 2;
  const qsizetype unpaddedRecordSize = commonRecordBytes + axisRecordBytes * axisCount;
  const qsizetype recordSize = (unpaddedRecordSize + 7) & ~qsizetype(7);
  if (retained.size() > std::numeric_limits<qsizetype>::max() / recordSize)
    throw std::runtime_error("Paired plot wire point buffer is too large.");
  const qsizetype byteCount = qsizetype(retained.size()) * recordSize;
  QByteArray records;
  records.resize(byteCount);

  QJsonArray streams;
  std::map<StreamKey, quint32> streamIndexes;
  const auto streamIndex = [&](const PairSampleIdentity& identity) -> quint32 {
    if (identity.context < 0 || qsizetype(identity.context) >= qsizetype(contexts.size()))
      throw std::runtime_error("Paired plot wire sample has an invalid context index.");
    const auto& context = contexts[std::size_t(identity.context)];
    const StreamKey key{context.session, context.source, context.channel, context.clockDomain};
    const auto found = streamIndexes.find(key);
    if (found != streamIndexes.end()) return found->second;
    if (streams.size() >= std::numeric_limits<quint32>::max())
      throw std::runtime_error("Paired plot wire has too many stream identities.");
    const quint32 index = quint32(streams.size());
    streamIndexes.emplace(key, index);
    streams.append(QJsonArray{key[0], key[1], key[2], key[3]});
    return index;
  };

  const auto writeIdentity = [&](char* destination, const PairSampleIdentity& identity) {
    const quint32 stream = streamIndex(identity);
    const auto& context = contexts[std::size_t(identity.context)];
    writeInt64(destination, identity.timeNs);
    writeInt64(destination + 8, identity.sequence);
    writeInt32(destination + 16, qint32(identity.logicalFrame));
    writeInt32(destination + 20, qint32(identity.ordinal));
    writeUInt32(destination + 24, stream);
    qToLittleEndian<quint64>(segmentValue(context), reinterpret_cast<uchar*>(destination + 28));
    destination[36] = char(identity.identifiable ? 1 : 0);
    destination[37] = destination[38] = destination[39] = 0;
  };

  for (qsizetype index = 0; index < qsizetype(retained.size()); ++index) {
    const auto& point = retained[std::size_t(index)];
    char* row = records.data() + index * recordSize;
    std::memset(row, 0, std::size_t(recordSize));
    writeInt64(row, point.timestampNs);
    writeDouble(row + 8, point.x);
    writeDouble(row + 16, point.y);
    writeDouble(row + 24, point.z);
    row[32] = char(point.breakBefore ? 1 : 0);
    writeIdentity(row + commonRecordBytes, point.xIdentity);
    writeIdentity(row + commonRecordBytes + axisRecordBytes, point.yIdentity);
    if (xyz) writeIdentity(row + commonRecordBytes + axisRecordBytes * 2, point.zIdentity);
  }

  const QByteArray compressed = records.isEmpty() ? QByteArray{} : qCompress(records, 1).sliced(4);
  return {
    {"encoding", QStringLiteral("qcompress-paired-wire-v1")},
    {"pointCount", qint64(retained.size())},
    {"recordSize", qint64(recordSize)},
    {"axisCount", qint64(axisCount)},
    {"streams", streams},
    {"payload", QString::fromLatin1(compressed.toBase64())},
  };
}

} // namespace vtsuite
