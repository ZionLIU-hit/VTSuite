#pragma once

#include "Observation.h"
#include <QSqlDatabase>
#include <QByteArrayView>
class HistorySqliteCancellation;
#include <QSet>
#include <functional>

namespace VtmHistory {

// Sample identities and values are immutable. Block IDs are snapshot-local. The caller owns
// WAL transactions, raw commit checks, coverage and the shared dictionaries.
namespace CompactObservationData {

constexpr int schemaVersion = 2;

using PairedBlockVisitor = std::function<bool(qint64 variableKey,qint64 domainKey,int samples,QByteArrayView payload)>;

void create(QSqlDatabase& db);

struct Block {
    qint64 variable = 0, domain = 0, cell = 0;
    qint64 firstTime = 0, lastTime = 0, firstSequence = 0, lastSequence = 0;
    std::optional<qint64> firstProduction, lastProduction;
    qint64 samples = 0;
    QByteArray payload, summary;
};

QVector<Block> packSegments(std::span<const std::span<const Observation>> parts,const QSet<qint64>& states,qsizetype maxSamples,bool compress=true);
QVector<Block> packLimited(std::span<const Observation> rows,const QSet<qint64>& stateVariables,qsizetype maxSamples);
QVector<Block> pack(std::span<const Observation> rows,const QSet<qint64>& stateVariables);
void write(QSqlDatabase& db, const QVector<Block>& blocks, qint64& inserted, qint64& bytes);
// Only includes freshly appended, contiguous blocks owned by this writer.
struct RecentBlocks {
    qint64 firstId=0, lastId=0, samples=0, bytes=0, batches=0;
    bool due() const;
    void record(qint64 last,qint64 count,qint64 rows,qint64 storageBytes);
    QVector<Block> repack(QSqlDatabase& db,const QSet<qint64>& states) const;
    void replace(QSqlDatabase& db,const QVector<Block>& blocks) const;
};

QVector<Observation> removeCommittedDuplicates(QSqlDatabase& db,
    std::span<const Observation> rows, qint64 durableSequence);

std::unique_ptr<ObservationCursor> cursor(QSqlDatabase& db, const ReadRequest& request,
    PageDirection direction = PageDirection::Forward, std::optional<ObservationPageKey> after = {},
    PageBoundary boundary = PageBoundary::Exclusive, const std::atomic_bool* cancel = nullptr);
bool visitPlot(QSqlDatabase& db,const ReadRequest&,const SimplePlot::Window&,
    const std::atomic_bool&,PlotObservationScan&,const std::function<bool(const Observation&,bool)>&,
    std::span<QSqlDatabase* const> overlappingFiles={});
// One SQLite cursor obtains the compressed blocks for all selected axes.
bool visitPairedBlocks(QSqlDatabase& db,const HistorySqliteCancellation& driver,const ReadRequest& request,bool scanWholeRecording,
    const std::atomic_bool& cancel,const PairedBlockVisitor& visitor);
std::optional<Observation> readExact(QSqlDatabase& db,const ReadRequest&,const ObservationPageKey&);
bool hasSamples(QSqlDatabase& db, const ReadRequest& request, const std::atomic_bool& cancel);
qint64 count(QSqlDatabase& db, const ReadRequest& request, const std::atomic_bool& cancel);
std::pair<qint64,qint64> sampleAndFrameCounts(QSqlDatabase& db,
    const ReadRequest& request, const std::atomic_bool& cancel);

} // namespace CompactObservationData
} // namespace VtmHistory
