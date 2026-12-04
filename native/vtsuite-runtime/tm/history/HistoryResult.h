#pragma once
#include <QJsonObject>
#include <QJsonArray>
#include <QStringList>
#include <atomic>
#include <functional>

// Samples retain record_file, session, sequence, logical_frame,
// decoder_version/protocol generation, current id, receive_ns, optional
// production_ns, clock_domain, time_segment, raw_value/raw_hex,
// engineering_value, enum_text, quality and source_hex. Integer ticks and
// values are decimal strings; absence is never represented by numeric zero.
// A raw wide row groups only the same logical frame, never sample ordinals.
// Wide JSON: row_id, time_ns, clock_domain, time_segment, frame_context and
// cells{id: variable-specific fields}; reconstruct a full sample by combining
// frame_context with its cell. sample_row_id references the lossless result
// sample, also preserving per-variable provenance in resampled rows.
// Raw views alias the immutable wide row table.
namespace HistoryResult {
struct Column { QString id, title, field; };
using CellRowSink = std::function<bool(const QStringList&)>;
using CellRowStream = std::function<bool(const CellRowSink&)>;
QString telemetryTitle(const QString& id, const QJsonObject& names = {});
QVector<Column> columns(const QStringList& ids, const QString& mode, const QJsonObject& names = {});
QStringList headers(const QStringList& ids, const QString& mode, const QJsonObject& names = {});
QStringList cells(const QJsonObject& row, const QStringList& ids, const QString& mode);
QString timeText(const QString& ticks, bool production = false);
qint64 build(const QString& file, const QStringList& ids, const QString& timeBasis,
             const QString& sampling, const std::atomic_bool& cancel,
             std::function<void(qint64)> onFirstPage = {});
QJsonArray page(const QString& file, qint64 afterRow, int limit = 500);
QJsonArray pageBeforeCount(const QString& file, qint64 afterRow, int limit, bool& hasMore);
bool isIndexed(const QString& file);
QJsonObject createIndexed(const QString& file, const QJsonObject& manifest,
                          const std::atomic_bool& cancel);
void forEachSample(const QString& file, const std::function<bool(const QJsonObject&)>& visitor);
QJsonArray samplePage(const QString& file, qint64 afterRow, int limit = 500);
// Changes only the derived result view; original rows and samples remain intact.
qint64 setSampling(const QString& file, const QString& sampling, const std::atomic_bool& cancel);
void forEachRow(const QString& file, const std::function<bool(const QJsonObject&)>& visitor);
void exportFile(const QString& file, const QString& destination, const QStringList& ids,
                const QString& mode, bool xlsx, const std::atomic_bool& cancel,
                bool production = false, bool rawResults = true, const QJsonObject& names = {});
// Writes caller-supplied complete cell rows through the formal CSV/XLSX
// writers. The stream is called once and must stop when the sink returns false.
void exportCellRows(const QString& destination,const QStringList& headers,bool xlsx,
                    const std::atomic_bool& cancel,const CellRowStream& stream);
}
