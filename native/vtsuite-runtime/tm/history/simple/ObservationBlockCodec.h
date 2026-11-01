#pragma once

#include "Observation.h"

#include <QByteArray>
#include <QVector>

namespace VtmHistory {

// Compressed columnar payload for the samples of ONE variable that belong to one
// fixed sequence cell. The observation table keeps one tiny row per block; the
// samples themselves live in here, so a stored sample costs bytes instead of a
// 65-byte wide row.
namespace BlockCodec {

// Bump when the column layout changes. Payloads carrying another version are
// refused, never guessed at read time.
constexpr int formatVersion=1;
// Samples per block. Large enough that per-block overhead disappears, small
// enough that a block read stays a single page-sized chunk.
constexpr int samplesPerBlock=512;

// Encodes one variable's rows (any order; sorted internally).
QByteArray encode(const QVector<Observation>& rows);
// Appends the decoded rows in stored order (time_ns, sequence, logical_frame, ordinal).
void decode(const QByteArray& payload,QVector<Observation>& rows);
// Decodes only the time/sequence/logical columns. Frame counting needs the row
// keys, never the values, so skipping value columns keeps a whole-window count
// off the allocation-heavy full decode.
void decodeKeys(const QByteArray& payload,QVector<qint64>& timeNs,QVector<qint64>& sequence,
                QVector<qint64>& logical);

} // namespace BlockCodec
} // namespace VtmHistory
