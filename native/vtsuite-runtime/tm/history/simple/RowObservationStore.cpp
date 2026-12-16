#include "CompactObservationData.h"
#include "ObservationShards.h"
#include "ShardRead.h"
#include "ObservationReducer.h"
#include "ObservationLodStore.h"
#include "Observation.h"

#include "history/HistorySql.h"
#include "history/HistorySqliteCancellation.h"
#include "history/RecordingWriterPriority.h"
#include "../../../third_party/qt_sqlite_6_11_1/vtm_sqlite_batch.h"

#include <QDir>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QLockFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLibrary>
#include <QMutex>
#include <QMutexLocker>
#include <QScopeGuard>
#include <QSqlDriver>
#include <QSqlQuery>
#include <QVariant>
#include <QtEndian>
#ifdef Q_OS_WIN
#include <QtCore/qt_windows.h>
#else
#include <dlfcn.h>
#endif

#include <algorithm>
#include <array>
#include <cstring>
#include <limits>
#include <memory>
#include <optional>
#include <stdexcept>
#include <utility>

struct sqlite3;

namespace VtmHistory {
namespace {

constexpr int rowSchemaVersion = 1;
// Keep concurrently updated series on nearby SQLite pages. Readers enumerate
// only occupied ten-second spans, then seek each selected variable inside one.
constexpr qint64 indexSpanNs = 10000000000LL;
const QString spanExpression = QStringLiteral("(time_ns/%1)").arg(indexSpanNs);
constexpr qint64 maximumPageSize = 4096;
constexpr qint64 visitTimingStride = 256;
constexpr char selectColumns[] =
    "variable_key,time_ns,receive_ns,sequence,logical_frame,ordinal,production_ns,"
    "domain_key,raw_kind,raw_bits,raw_array,engineering_kind,engineering_bits,"
    "engineering_array,quality,applicability";

[[noreturn]] void storeFail(const QString& message)
{
    HistorySql::fail(QStringLiteral("Row observation SQLite: ") + message);
}

void checkQuery(const QSqlQuery& query)
{
    if (query.lastError().isValid())
        HistorySql::fail(query.lastError(),query,QStringLiteral("step"));
}

bool tableExists(QSqlDatabase& db, const QString& name)
{
    QSqlQuery query(db);
    HistorySql::prepare(query,QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"));
    query.addBindValue(name);
    HistorySql::exec(query);
    const bool found = query.next();
    checkQuery(query);
    return found;
}

QString metadataValue(QSqlDatabase& db, const QString& key)
{
    QSqlQuery query(db);
    HistorySql::prepare(query,QStringLiteral("SELECT value FROM observation_metadata WHERE key=?"));
    query.addBindValue(key);
    HistorySql::exec(query);
    if (!query.next()) {
        checkQuery(query);
        query.finish();
        return {};
    }
    const QString result = query.value(0).toString();
    checkQuery(query);
    return result;
}

QString enumJson(const Variable& variable)
{
    QJsonArray values;
    for (auto iterator = variable.enums.cbegin(); iterator != variable.enums.cend(); ++iterator)
        values.append(QJsonArray{QString::number(iterator.key()), iterator.value()});
    return QString::fromUtf8(QJsonDocument(values).toJson(QJsonDocument::Compact));
}

QByteArray bitsBlob(quint64 bits)
{
    QByteArray result(8, Qt::Uninitialized);
    qToLittleEndian<quint64>(bits, reinterpret_cast<uchar*>(result.data()));
    return result;
}

quint64 bitsFromBlob(const QByteArray& bytes)
{
    if (bytes.size() != 8) storeFail(QStringLiteral("typed scalar payload must contain eight bytes"));
    return qFromLittleEndian<quint64>(reinterpret_cast<const uchar*>(bytes.constData()));
}

bool validArray(const QByteArray& bytes)
{
    constexpr char magic[] = {'V','T','A','1'};
    constexpr qsizetype headerSize = 10;
    if (bytes.size() < headerSize || std::memcmp(bytes.constData(), magic, sizeof(magic)) != 0)
        return false;
    const auto kind = ValueKind(quint8(bytes[4]));
    const int width = quint8(bytes[5]);
    const quint32 count = qFromBigEndian<quint32>(
        reinterpret_cast<const uchar*>(bytes.constData() + 6));
    return (kind == ValueKind::Signed || kind == ValueKind::Unsigned || kind == ValueKind::Real)
        && width > 0 && width <= 8
        && quint64(headerSize) + quint64(count) * quint64(width) == quint64(bytes.size());
}

bool validValue(const Value& value)
{
    switch (value.kind) {
    case ValueKind::Null:
    case ValueKind::Signed:
    case ValueKind::Unsigned:
    case ValueKind::Real:
        return value.array.isEmpty();
    case ValueKind::Array:
        return validArray(value.array);
    }
    return false;
}

Observation observationFromQuery(const QSqlQuery& query)
{
    Observation row;
    row.variable = query.value(0).toLongLong();
    row.timeNs = query.value(1).toLongLong();
    row.receiveNs = query.value(2).toLongLong();
    row.sequence = query.value(3).toLongLong();
    row.logical = query.value(4).toInt();
    row.ordinal = query.value(5).toInt();
    if (!query.value(6).isNull()) row.productionNs = query.value(6).toLongLong();
    row.domain = query.value(7).toLongLong();
    row.raw.kind = ValueKind(query.value(8).toInt());
    row.raw.bits = row.raw.kind == ValueKind::Array || row.raw.kind == ValueKind::Null
        ? 0 : bitsFromBlob(query.value(9).toByteArray());
    row.raw.array = query.value(10).toByteArray();
    row.engineering.kind = ValueKind(query.value(11).toInt());
    row.engineering.bits = row.engineering.kind == ValueKind::Array
            || row.engineering.kind == ValueKind::Null
        ? 0 : bitsFromBlob(query.value(12).toByteArray());
    row.engineering.array = query.value(13).toByteArray();
    row.quality = DataQuality(query.value(14).toInt());
    row.applicability = TelemetryApplicability(query.value(15).toInt());
    if (!validValue(row.raw) || !validValue(row.engineering))
        storeFail(QStringLiteral("invalid typed observation payload"));
    return row;
}

Variable variableFromQuery(const QSqlQuery& query)
{
    Variable variable;
    variable.key = query.value(0).toLongLong();
    variable.id = query.value(1).toString();
    variable.name = query.value(2).toString();
    variable.unit = query.value(3).toString();
    variable.type = TelemetryDataType(query.value(4).toInt());
    variable.bitWidth = query.value(5).toInt();
    variable.state = query.value(6).toBool();
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(
        query.value(7).toByteArray(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isArray())
        storeFail(QStringLiteral("invalid variable enum dictionary"));
    for (const QJsonValue& value : document.array()) {
        const QJsonArray pair = value.toArray();
        if (pair.size() != 2 || !pair.at(0).isString() || !pair.at(1).isString())
            storeFail(QStringLiteral("invalid variable enum entry"));
        bool ok = false;
        const qint64 code = pair.at(0).toString().toLongLong(&ok);
        if (!ok) storeFail(QStringLiteral("invalid variable enum key"));
        variable.enums.insert(code, pair.at(1).toString());
    }
    return variable;
}

bool sameVariable(const Variable& left, const Variable& right)
{
    return left.key == right.key && left.id == right.id && left.name == right.name
        && left.unit == right.unit && left.type == right.type
        && left.bitWidth == right.bitWidth && left.state == right.state
        && left.enums == right.enums;
}

bool sameDomain(const Domain& left, const Domain& right)
{
    return left.key == right.key && left.source == right.source
        && left.channel == right.channel && left.clock == right.clock
        && left.segment == right.segment;
}

QByteArray segmentBlob(quint64 segment)
{
    QByteArray result(8, Qt::Uninitialized);
    qToLittleEndian<quint64>(segment, reinterpret_cast<uchar*>(result.data()));
    return result;
}

Domain domainFromQuery(const QSqlQuery& query)
{
    Domain result;
    result.key = query.value(0).toLongLong();
    result.source = query.value(1).toString();
    result.channel = query.value(2).toString();
    result.clock = query.value(3).toString();
    result.segment = bitsFromBlob(query.value(4).toByteArray());
    return result;
}

struct RequestFilter {
    QString sql;
    QVariantList values;
};

RequestFilter baseRequestFilter(const ReadRequest& request)
{
    RequestFilter result;
    QStringList clauses;
    if (request.variables.isEmpty()) {
        clauses.append(QStringLiteral("0"));
    } else {
        QStringList placeholders;
        for (qint64 key : request.variables) {
            placeholders.append(QStringLiteral("?"));
            result.values.append(key);
        }
        clauses.append(QStringLiteral("variable_key IN (%1)").arg(placeholders.join(',')));
    }
    if (request.upperSequence > 0) {
        clauses.append(QStringLiteral("sequence<=?"));
        result.values.append(request.upperSequence);
    } else {
        clauses.append(QStringLiteral("0"));
    }
    if(request.lowerSequenceExclusive>0) {
        clauses.append(QStringLiteral("sequence>?"));
        result.values.append(request.lowerSequenceExclusive);
    }
    const QString timeColumn = request.productionTime
        ? QStringLiteral("production_ns") : QStringLiteral("time_ns");
    if(request.timeRanges.isEmpty()) {
        if (request.productionTime) clauses.append(QStringLiteral("production_ns IS NOT NULL"));
        clauses.append(timeColumn + QStringLiteral(">=?"));
        result.values.append(request.fromNs);
        clauses.append(timeColumn + QStringLiteral("<=?"));
        result.values.append(request.toNs);
    } else {
        QStringList ranges;
        for(const auto& range:request.timeRanges) {
            if(range.fromNs>range.toNs)continue;
            ranges.append(QLatin1Char('(')+timeColumn+QStringLiteral(">=? AND ")
                +timeColumn+QStringLiteral("<=?)"));
            result.values.append(range.fromNs);
            result.values.append(range.toNs);
        }
        if(ranges.isEmpty())clauses.append(QStringLiteral("0"));
        else {
            if(request.productionTime)clauses.append(QStringLiteral("production_ns IS NOT NULL"));
            clauses.append(QLatin1Char('(')+ranges.join(QStringLiteral(" OR "))+QLatin1Char(')'));
        }
    }
    if (!request.domains.isEmpty()) {
        QStringList placeholders;
        for (qint64 key : request.domains) {
            placeholders.append(QStringLiteral("?"));
            result.values.append(key);
        }
        clauses.append(QStringLiteral("domain_key IN (%1)").arg(placeholders.join(',')));
    }
    result.sql = clauses.join(QStringLiteral(" AND "));
    return result;
}

void bindValues(QSqlQuery& query, const QVariantList& values)
{
    for (const QVariant& value : values) query.addBindValue(value);
}

QVector<Range> mergeRanges(QVector<Range> ranges, qint64 upperSequence)
{
    ranges.erase(std::remove_if(ranges.begin(), ranges.end(), [upperSequence](Range range) {
        return range.first < 1 || range.last < range.first || range.first > upperSequence;
    }), ranges.end());
    for (Range& range : ranges) range.last = qMin(range.last, upperSequence);
    std::sort(ranges.begin(), ranges.end(), [](Range left, Range right) {
        return left.first < right.first
            || (left.first == right.first && left.last < right.last);
    });
    QVector<Range> result;
    for (const Range range : ranges) {
        if (result.isEmpty() || range.first > result.last().last + 1) {
            result.append(range);
        } else {
            result.last().last = qMax(result.last().last, range.last);
        }
    }
    return result;
}

bool rowInRequest(const Observation& row, const ReadRequest& request)
{
    if(row.sequence<=request.lowerSequenceExclusive)return false;
    if (row.sequence > request.upperSequence) return false;
    if (request.productionTime) {
        if (!row.productionNs) return false;
        if(request.timeRanges.isEmpty())
            return *row.productionNs >= request.fromNs && *row.productionNs <= request.toNs;
        for(const auto& range:request.timeRanges)
            if(*row.productionNs>=range.fromNs&&*row.productionNs<=range.toNs)return true;
        return false;
    }
    if(request.timeRanges.isEmpty())
        return row.timeNs >= request.fromNs && row.timeNs <= request.toNs;
    for(const auto& range:request.timeRanges)
        if(row.timeNs>=range.fromNs&&row.timeNs<=range.toNs)return true;
    return false;
}

qint64 orderTime(const Observation& row, bool productionTime)
{
    return productionTime ? row.productionNs.value_or(0) : row.timeNs;
}

bool rowOrderLess(const Observation& left, const Observation& right, bool productionTime)
{
    const qint64 leftTime = orderTime(left, productionTime);
    const qint64 rightTime = orderTime(right, productionTime);
    if (leftTime != rightTime) return leftTime < rightTime;
    if (left.sequence != right.sequence) return left.sequence < right.sequence;
    if (left.logical != right.logical) return left.logical < right.logical;
    if (left.ordinal != right.ordinal) return left.ordinal < right.ordinal;
    return left.variable < right.variable;
}

class NativeRowApi final {
public:
    using Execute = int (*)(void*, const char*, int, int, VtmSqliteFetchRow,
                            void*, int64_t*, const char**);
    using Visit = int (*)(void*, const char*, int, const VtmSqliteBatchValue*,
                          VtmSqliteVisitRow, void*, int*, const char**);

    explicit NativeRowApi(QSqlDatabase& database)
    {
        QSqlDriver* driver = database.driver();
        const QVariant handle = driver ? driver->handle() : QVariant{};
        if (!handle.isValid() || qstrcmp(handle.typeName(), "sqlite3*") != 0) return;
        database_ = *static_cast<sqlite3* const*>(handle.constData());
        if (!database_) return;
#ifdef Q_OS_WIN
        HMODULE module = nullptr;
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                reinterpret_cast<LPCWSTR>(driver->metaObject()), &module)) return;
        execute_ = reinterpret_cast<Execute>(GetProcAddress(
            module, "vtm_sqlite_execute_bound_rows_v1"));
        visit_ = reinterpret_cast<Visit>(GetProcAddress(
            module, "vtm_sqlite_visit_bound_rows_v1"));
#else
        Dl_info module{};
        if (!dladdr(driver->metaObject(), &module) || !module.dli_fname) return;
        library_ = std::make_unique<QLibrary>(QString::fromLocal8Bit(module.dli_fname));
        execute_ = reinterpret_cast<Execute>(library_->resolve(
            "vtm_sqlite_execute_bound_rows_v1"));
        visit_ = reinterpret_cast<Visit>(library_->resolve(
            "vtm_sqlite_visit_bound_rows_v1"));
#endif
    }

    bool canExecute() const { return database_ && execute_; }
    bool canVisit() const { return database_ && visit_; }
    void* database() const { return database_; }
    Execute execute() const { return execute_; }
    Visit visit() const { return visit_; }

private:
    void* database_ = nullptr;
    Execute execute_ = nullptr;
    Visit visit_ = nullptr;
#ifndef Q_OS_WIN
    std::unique_ptr<QLibrary> library_;
#endif
};

VtmSqliteBatchValue integerValue(qint64 value)
{
    return {1, static_cast<int64_t>(value), nullptr, 0};
}

VtmSqliteBatchValue nullValue()
{
    return {0, 0, nullptr, 0};
}

VtmSqliteBatchValue blobValue(const QByteArray& value)
{
    if (value.size() > (std::numeric_limits<int>::max)())
        storeFail(QStringLiteral("typed observation blob exceeds SQLite batch ABI limit"));
    return {2, 0, value.constData(), int(value.size())};
}

struct RowBatchContext {
    std::span<const Observation> rows;
    QByteArray rawBits;
    QByteArray engineeringBits;
};

void fetchNativeObservation(void* context, int index, VtmSqliteBatchValue* columns)
{
    auto& batch = *static_cast<RowBatchContext*>(context);
    const Observation& row = batch.rows[size_t(index)];
    batch.rawBits = bitsBlob(row.raw.bits);
    batch.engineeringBits = bitsBlob(row.engineering.bits);
    columns[0] = integerValue(row.variable);
    columns[1] = integerValue(row.timeNs);
    columns[2] = integerValue(row.receiveNs);
    columns[3] = integerValue(row.sequence);
    columns[4] = integerValue(row.logical);
    columns[5] = integerValue(row.ordinal);
    columns[6] = row.productionNs ? integerValue(*row.productionNs) : nullValue();
    columns[7] = integerValue(row.domain);
    columns[8] = integerValue(int(row.raw.kind));
    columns[9] = blobValue(batch.rawBits);
    columns[10] = blobValue(row.raw.array);
    columns[11] = integerValue(int(row.engineering.kind));
    columns[12] = blobValue(batch.engineeringBits);
    columns[13] = blobValue(row.engineering.array);
    columns[14] = integerValue(int(row.quality));
    columns[15] = integerValue(int(row.applicability));
}

struct VisitContext {
    const std::atomic_bool* cancel = nullptr;
    const std::function<bool(const Observation&)>* visitor = nullptr;
    QString error;
    bool cancelled = false;
    qint64 rowsVisited=0,typedRowDecodeSampleNs=0,visitorSampleNs=0,timingSamples=0;
};

QByteArray nativeBlob(const VtmSqliteBatchValue& value)
{
    if (value.kind != 2 || value.size < 0 || (value.size > 0 && !value.bytes))
        storeFail(QStringLiteral("unexpected native SQLite row type"));
    return QByteArray(static_cast<const char*>(value.bytes), value.size);
}

qint64 nativeInteger(const VtmSqliteBatchValue& value)
{
    if (value.kind != 1) storeFail(QStringLiteral("expected native SQLite integer"));
    return qint64(value.integer);
}

Observation observationFromNative(const VtmSqliteBatchValue* columns)
{
    Observation row;
    row.variable = nativeInteger(columns[0]);
    row.timeNs = nativeInteger(columns[1]);
    row.receiveNs = nativeInteger(columns[2]);
    row.sequence = nativeInteger(columns[3]);
    row.logical = int(nativeInteger(columns[4]));
    row.ordinal = int(nativeInteger(columns[5]));
    if (columns[6].kind != 0) row.productionNs = nativeInteger(columns[6]);
    row.domain = nativeInteger(columns[7]);
    row.raw.kind = ValueKind(nativeInteger(columns[8]));
    row.raw.bits = row.raw.kind == ValueKind::Null || row.raw.kind == ValueKind::Array
        ? 0 : bitsFromBlob(nativeBlob(columns[9]));
    row.raw.array = nativeBlob(columns[10]);
    row.engineering.kind = ValueKind(nativeInteger(columns[11]));
    row.engineering.bits = row.engineering.kind == ValueKind::Null
            || row.engineering.kind == ValueKind::Array
        ? 0 : bitsFromBlob(nativeBlob(columns[12]));
    row.engineering.array = nativeBlob(columns[13]);
    row.quality = DataQuality(nativeInteger(columns[14]));
    row.applicability = TelemetryApplicability(nativeInteger(columns[15]));
    if (!validValue(row.raw) || !validValue(row.engineering))
        storeFail(QStringLiteral("invalid native typed observation value"));
    return row;
}

int visitNativeObservation(void* context, const VtmSqliteBatchValue* columns)
{
    auto& state = *static_cast<VisitContext*>(context);
    if (state.cancel->load(std::memory_order_relaxed)) {
        state.cancelled = true;
        return 0;
    }
    try {
        const bool sample=(state.rowsVisited%visitTimingStride)==0;
        qint64 decodeNs=0;
        Observation row;
        if(sample){QElapsedTimer timer;timer.start();row=observationFromNative(columns);decodeNs=timer.nsecsElapsed();}
        else row=observationFromNative(columns);
        if(sample)state.typedRowDecodeSampleNs+=decodeNs;
        QElapsedTimer timer;
        if(sample)timer.start();
        const bool keep=(*state.visitor)(row);
        if(sample){state.visitorSampleNs+=timer.nsecsElapsed();++state.timingSamples;}
        ++state.rowsVisited;
        return keep ? 1 : 0;
    } catch (const std::exception& exception) {
        state.error = QString::fromUtf8(exception.what());
        return -1;
    }
}

} // namespace

class RowSQLiteObservationStore final : public ObservationStore {
public:
    class Cursor final : public ObservationCursor {
    public:
        Cursor(RowSQLiteObservationStore* store, ReadRequest request)
            : store_(store), request_(std::move(request)) {}

        QVector<Observation> next(int limit) override
        {
            QVector<Observation> rows = store_->readCursorPage(request_, after_, limit);
            if (!rows.isEmpty()) after_ = rows.last();
            return rows;
        }

    private:
        RowSQLiteObservationStore* store_;
        ReadRequest request_;
        std::optional<Observation> after_;
    };

    class TimeCursor final : public ObservationCursor {
    public:
        TimeCursor(QSqlDatabase& db, const QString& statement, const QVariantList& values)
            : query_(db)
        {
            query_.setForwardOnly(true);
            HistorySql::prepare(query_,statement);
            bindValues(query_, values);
            HistorySql::exec(query_);
        }

        QVector<Observation> next(int limit) override
        {
            QVector<Observation> rows;
            while (rows.size() < limit && query_.next())
                rows.append(observationFromQuery(query_));
            checkQuery(query_);
            return rows;
        }
    private:
        QSqlQuery query_;
    };

    RowSQLiteObservationStore(const QString& path, bool writable, bool compactNew = false,int rotation=0)
        : path_(QFileInfo(path).absoluteFilePath()), writable_(writable),
          writerPriority_(path_, writable), compact_(compactNew), sharded_(rotation>0), rotationBatches_(rotation)
    {
        if (writable_ && !QDir().mkpath(QFileInfo(path_).absolutePath()))
            storeFail(QStringLiteral("cannot create row-store directory"));
        if(writable_) {
            writerFileLock_=std::make_unique<QLockFile>(HistorySql::recordingFileLockPath(path_));
            writerFileLock_->setStaleLockTime(0);
            if(!writerFileLock_->tryLock(0))
                storeFail(QStringLiteral("观测数据库已有独立写入者：%1").arg(path_));
        }
        connection_ = std::make_unique<HistorySql::Connection>(path_,!writable_,
            writable_?QStringLiteral("derived-observation-writer")
                     :QStringLiteral("observation-history-reader"));
        native_ = std::make_unique<NativeRowApi>(connection_->db);
        if (writable_) {
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA foreign_keys=ON"));
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA journal_mode=WAL"));
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA synchronous=NORMAL"));
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA wal_autocheckpoint=1000"));
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA cache_size=-32768"));
        } else {
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA query_only=ON"));
            HistorySql::sql(connection_->db, QStringLiteral("PRAGMA cache_size=-32768"));
        }
    }

    bool matchesRecording(const QString& session, const QString& fingerprint) const
    {
        QSqlDatabase& db = connection_->db;
        if (!tableExists(db, QStringLiteral("observation_metadata"))) return false;
        const auto storedSchema=metadataValue(db,QStringLiteral("store_schema"));
        const bool sharded=storedSchema==QString::number(shardedObservationSchema);
        const bool compact=sharded || storedSchema==QString::number(CompactObservationData::schemaVersion);
        if ((!compact && storedSchema!=QString::number(rowSchemaVersion))
            || !tableExists(db, QStringLiteral("variable_dictionary"))
            || !tableExists(db, QStringLiteral("domain_dictionary"))
            || !tableExists(db, sharded?QStringLiteral("hot_shard"):compact?QStringLiteral("compact_block"):QStringLiteral("observation_row"))
            || !tableExists(db, QStringLiteral("variable_coverage"))
            || !tableExists(db, QStringLiteral("global_coverage")))
            storeFail(QStringLiteral("incomplete or unsupported row observation schema"));
        return metadataValue(db, QStringLiteral("session")) == session
            && metadataValue(db, QStringLiteral("decode_fingerprint")) == fingerprint;
    }

    void initialize(const QString& session, const QString& fingerprint,
        const QVector<Variable>& variables, const QVector<Domain>& domains) override
    {
        if (session.isEmpty() || fingerprint.isEmpty())
            storeFail(QStringLiteral("session and decode fingerprint are required"));
        if (!writable_ && (!variables.isEmpty() || !domains.isEmpty()))
            storeFail(QStringLiteral("read-only row store cannot modify dictionaries"));
        session_ = session;
        fingerprint_ = fingerprint;
        QSqlDatabase& db = connection_->db;
        const bool metadataExists = tableExists(db, QStringLiteral("observation_metadata"));
        if (metadataExists && !writable_) {
            const auto version=metadataValue(db,QStringLiteral("store_schema"));
            sharded_=version==QString::number(shardedObservationSchema);
            compact_=sharded_ || version==QString::number(CompactObservationData::schemaVersion);
        }
        const int schemaVersion=sharded_?shardedObservationSchema:compact_?CompactObservationData::schemaVersion:rowSchemaVersion;
        const QString dataTable=sharded_?QStringLiteral("hot_shard"):compact_?QStringLiteral("compact_block"):QStringLiteral("observation_row");
        if (!metadataExists) {
            if (!writable_) storeFail(QStringLiteral("row observation metadata is missing"));
            for (const QString& table : {QStringLiteral("variable_dictionary"),
                     QStringLiteral("domain_dictionary"), dataTable,
                     QStringLiteral("variable_coverage"), QStringLiteral("global_coverage")}) {
                if (tableExists(db, table))
                    storeFail(QStringLiteral("incomplete row observation schema"));
            }
            QElapsedTimer priorityWait;
            priorityWait.start();
            const auto turn = writerPriority_.acquire();
            recordWriterWait(priorityWait.nsecsElapsed());
            executeTransaction([&] {
                HistorySql::sql(db, QStringLiteral(
                    "CREATE TABLE observation_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID"));
                HistorySql::sql(db, QStringLiteral(
                    "CREATE TABLE variable_dictionary(variable_key INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,unit TEXT NOT NULL,type INTEGER NOT NULL,bit_width INTEGER NOT NULL,state INTEGER NOT NULL,enums_json TEXT NOT NULL)"));
                HistorySql::sql(db, QStringLiteral(
                    "CREATE TABLE domain_dictionary(domain_key INTEGER PRIMARY KEY,source TEXT NOT NULL,channel TEXT NOT NULL,clock TEXT NOT NULL,segment BLOB NOT NULL,UNIQUE(source,channel,clock,segment))"));
                if (sharded_) ObservationShards::create(db);
                else if (compact_) CompactObservationData::create(db);
                else {
                    HistorySql::sql(db, QStringLiteral(
                        "CREATE TABLE observation_row(variable_key INTEGER NOT NULL,time_ns INTEGER NOT NULL,receive_ns INTEGER NOT NULL,sequence INTEGER NOT NULL,logical_frame INTEGER NOT NULL,ordinal INTEGER NOT NULL,production_ns INTEGER,domain_key INTEGER NOT NULL,raw_kind INTEGER NOT NULL,raw_bits BLOB NOT NULL,raw_array BLOB NOT NULL,engineering_kind INTEGER NOT NULL,engineering_bits BLOB NOT NULL,engineering_array BLOB NOT NULL,quality INTEGER NOT NULL,applicability INTEGER NOT NULL,PRIMARY KEY(sequence,logical_frame,variable_key,ordinal),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key),FOREIGN KEY(domain_key) REFERENCES domain_dictionary(domain_key)) WITHOUT ROWID"));
                    // One index serves both recording and variable/time lookups.
                    HistorySql::sql(db, QStringLiteral("CREATE INDEX observation_row_segment_variable "
                        "ON observation_row(%1,variable_key,time_ns)").arg(spanExpression));
                }
                HistorySql::sql(db, QStringLiteral(
                    "CREATE TABLE variable_coverage(variable_key INTEGER NOT NULL,first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,PRIMARY KEY(variable_key,first_sequence,last_sequence),FOREIGN KEY(variable_key) REFERENCES variable_dictionary(variable_key)) WITHOUT ROWID"));
                HistorySql::sql(db, QStringLiteral(
                    "CREATE TABLE global_coverage(first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,PRIMARY KEY(first_sequence,last_sequence)) WITHOUT ROWID"));
                writeMetadata(db, QStringLiteral("store_schema"), QString::number(schemaVersion));
                writeMetadata(db, QStringLiteral("session"), session);
                writeMetadata(db, QStringLiteral("decode_fingerprint"), fingerprint);
                insertVariables(db, variables);
                insertDomains(db, domains);
            });
        } else {
            if (metadataValue(db, QStringLiteral("store_schema"))
                    != QString::number(schemaVersion)
                || metadataValue(db, QStringLiteral("session")) != session
                || metadataValue(db, QStringLiteral("decode_fingerprint")) != fingerprint)
                storeFail(QStringLiteral("row observation schema, session or fingerprint mismatch"));
            for (const QString& table : {QStringLiteral("variable_dictionary"),
                     QStringLiteral("domain_dictionary"), dataTable,
                     QStringLiteral("variable_coverage"), QStringLiteral("global_coverage")}) {
                if (!tableExists(db, table))
                    storeFail(QStringLiteral("incomplete row observation schema"));
            }
            if (writable_ && (!variables.isEmpty() || !domains.isEmpty())) {
                QElapsedTimer priorityWait;
                priorityWait.start();
                const auto turn = writerPriority_.acquire();
                recordWriterWait(priorityWait.nsecsElapsed());
                executeTransaction([&] {
                    insertVariables(db, variables);
                    insertDomains(db, domains);
                });
            }
        }
        QSqlQuery indexQuery(db);
        if (!indexQuery.exec(QStringLiteral("SELECT 1 FROM sqlite_master WHERE type='index' "
                "AND name='observation_row_segment_variable'"))) HistorySql::fail(indexQuery.lastError());
        hasSegmentIndex_ = indexQuery.next();
        if (compact_) {
            // Compact chronological reads revisit index and payload pages
            // across selected variables. Map a bounded range on read-only
            // connections, leaving the collector and its pager untouched.
            if (!writable_) HistorySql::sql(db,QStringLiteral("PRAGMA mmap_size=67108864"));
            auto states=HistorySql::sql(db,QStringLiteral("SELECT variable_key FROM variable_dictionary WHERE state=1"));
            while (states.next()) compactStateVariables_.insert(states.value(0).toLongLong());
            checkQuery(states);
        }
        checkQuery(indexQuery);
        indexQuery.finish();
        if (sharded_) {
            if (writable_) {
                shards_=std::make_unique<ObservationShards>(db,compactStateVariables_,rotationBatches_);
                compactUpper_=shards_->upper();
            } else {
                snapshot_=openShardSnapshot(db);
                if (!snapshot_) storeFail(QStringLiteral("Missing observation shard manifest"));
            }
        } else if (compact_ && writable_) {
            auto high=HistorySql::sql(db,QStringLiteral("SELECT ifnull(MAX(last_sequence),0) FROM compact_block"));
            if (high.next()) compactUpper_=high.value(0).toLongLong();
            checkQuery(high);
        }
        initialized_ = true;
    }

    QVector<Variable> variables() override
    {
        QVector<Variable> result;
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        if (!query.exec(QStringLiteral(
                "SELECT variable_key,id,name,unit,type,bit_width,state,enums_json "
                "FROM variable_dictionary ORDER BY variable_key"))) HistorySql::fail(query.lastError());
        while (query.next()) result.append(variableFromQuery(query));
        checkQuery(query);
        return result;
    }

    std::optional<Variable> variable(const QString& id) override
    {
        QSqlQuery query(connection_->db);
        HistorySql::prepare(query,QStringLiteral(
            "SELECT variable_key,id,name,unit,type,bit_width,state,enums_json "
            "FROM variable_dictionary WHERE id=?"));
        query.addBindValue(id);
        HistorySql::exec(query);
        if (!query.next()) return {};
        return variableFromQuery(query);
    }

    QVector<Domain> domains() override
    {
        QVector<Domain> result;
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        if (!query.exec(QStringLiteral(
                "SELECT domain_key,source,channel,clock,segment FROM domain_dictionary ORDER BY domain_key")))
            HistorySql::fail(query.lastError(),query,QStringLiteral("exec"));
        while (query.next()) result.append(domainFromQuery(query));
        checkQuery(query);
        return result;
    }

    qint64 internDomain(const Domain& identity) override
    {
        requireWritable();
        qint64 key = -1;
        QElapsedTimer priorityWait;
        priorityWait.start();
        const auto turn = writerPriority_.acquire();
        recordWriterWait(priorityWait.nsecsElapsed());
        executeTransaction([&] { key = internDomainOnce(identity); });
        return key;
    }

    void appendSegments(std::span<const std::span<const Observation>> parts,qint64 upper) override
    {
        if (!shards_) return ObservationStore::appendSegments(parts,upper);
        requireWritable();
        QElapsedTimer timer;
        timer.start();
        qint64 low=std::numeric_limits<qint64>::max(),high=0;
        for (auto rows:parts) for (const auto& row:rows) {
            if (row.sequence<1 || row.sequence>upper || row.variable<0 || row.domain<0 ||
                row.logical<0 || row.ordinal<0 || !validValue(row.raw) || !validValue(row.engineering))
                storeFail(QStringLiteral("Invalid observation or uncommitted raw sequence"));
            low=qMin(low,row.sequence);
            high=qMax(high,row.sequence);
        }
        if (!high) return;
        QVector<Observation> retry;
        std::span<const Observation> remaining;
        if (low<=compactUpper_) {
            // Only replay needs a flat copy. An input may straddle a previous
            // publication boundary on restart or be a split raw packet.
            for (auto rows:parts) for (const auto& row:rows) retry.append(row);
            HistorySql::Connection catalog(path_,true);
            auto view=openShardSnapshot(catalog.db);
            for (const auto& file:view->files) {
                if (retry.isEmpty()) return;
                retry=CompactObservationData::removeCommittedDuplicates(file->db,
                    {retry.constData(),size_t(retry.size())},compactUpper_);
            }
            if (retry.isEmpty()) return;
            for (const auto& row:std::as_const(retry))
                if (row.sequence<=shards_->sealedThrough())
                    storeFail(QStringLiteral("Cannot add a new identity to a sealed observation packet"));
            remaining={retry.constData(),size_t(retry.size())};
            parts={&remaining,1};
        }
        auto& db=shards_->active();
        const auto blocks=CompactObservationData::packSegments(parts,compactStateVariables_,512,false);
        qint64 inserted=0,bytes=0;
        executeTransaction([&] {
            inserted=bytes=0;
            CompactObservationData::write(db,blocks,inserted,bytes);
        },2,&db);
        shards_->appended(inserted,bytes,high);
        compactUpper_=qMax(compactUpper_,high);
        QMutexLocker lock(&statsMutex_);
        stats_.observations+=inserted;
        stats_.bytes+=bytes;
        ++stats_.batches;
        stats_.writeNs+=timer.nsecsElapsed();
    }

    void append(std::span<const Observation> rows, qint64 committedRawUpper) override
    {
        if (shards_) return appendSegments({&rows,1},committedRawUpper);
        requireWritable();
        if (rows.empty()) return;
        for (const Observation& row : rows) {
            if (row.sequence < 1 || row.sequence > committedRawUpper)
                storeFail(QStringLiteral("observation exceeds committed raw upper"));
            if (row.variable < 0 || row.domain < 0 || row.logical < 0 || row.ordinal < 0)
                storeFail(QStringLiteral("invalid observation identity"));
            if (!validValue(row.raw) || !validValue(row.engineering))
                storeFail(QStringLiteral("invalid typed observation value"));
        }
        QElapsedTimer timer;
        timer.start();
        if (compact_) {
            appendCompact(rows,timer);
            return;
        }
        qint64 inserted = 0;
        QElapsedTimer priorityWait;
        priorityWait.start();
        const auto turn = writerPriority_.acquire();
        recordWriterWait(priorityWait.nsecsElapsed());
        executeTransaction([&] { insertRows(rows, &inserted); });
        QMutexLocker lock(&statsMutex_);
        stats_.observations += inserted;
        ++stats_.batches;
        stats_.writeNs += timer.nsecsElapsed();
        for (const Observation& row : rows) {
            stats_.bytes += sizeof(qint64) * 5 + sizeof(qint32) * 6
                + (row.productionNs ? sizeof(qint64) : 0)
                + (row.raw.kind == ValueKind::Array ? row.raw.array.size() : 8)
                + (row.engineering.kind == ValueKind::Array
                    ? row.engineering.array.size() : 8);
        }
    }

    void markCoverage(const QVector<qint64>& variableKeys, Range scanned,
                      qint64 committedRawUpper) override
    {
        requireWritable();
        validateCoverage(scanned, committedRawUpper);
        if (variableKeys.isEmpty()) return;
        QElapsedTimer priorityWait;
        priorityWait.start();
        const auto turn = writerPriority_.acquire();
        recordWriterWait(priorityWait.nsecsElapsed());
        executeTransaction([&] {
            QSet<qint64> unique;
            for (qint64 key : variableKeys) {
                if (unique.contains(key)) continue;
                unique.insert(key);
                mergeCoverage(QStringLiteral("variable_coverage"), key, scanned);
            }
        });
    }

    void markAllCoverage(Range scanned, qint64 committedRawUpper) override
    {
        requireWritable();
        validateCoverage(scanned, committedRawUpper);
        QElapsedTimer priorityWait;
        priorityWait.start();
        const auto turn = writerPriority_.acquire();
        recordWriterWait(priorityWait.nsecsElapsed());
        executeTransaction([&] { mergeCoverage(QStringLiteral("global_coverage"), 0, scanned); });
        if (shards_) shards_->finalized(scanned.last);
    }

    void setRecoveryGap(qint64 first,qint64 last,const QString& reason) override
    {
        requireWritable();
        const bool closeGap=first==0 && last==0;
        if (!closeGap && (first<1 || last<first || reason.isEmpty()))
            storeFail(QStringLiteral("invalid live observation recovery range"));
        const auto turn=writerPriority_.acquire();
        executeTransaction([&] {
            auto& db=connection_->db;
            if (closeGap) {
                HistorySql::sql(db,QStringLiteral("UPDATE OR REPLACE observation_metadata "
                    "SET key='last_recovered_gap' WHERE key='active_recovery_gap'"));
                return;
            }
            const QJsonObject gap{{"first",QString::number(first)},{"last",QString::number(last)},
                                  {"reason",reason}};
            QSqlQuery query(db);
            HistorySql::prepare(query,QStringLiteral("INSERT OR REPLACE INTO observation_metadata(key,value) "
                                         "VALUES('active_recovery_gap',?)"));
            query.addBindValue(QString::fromUtf8(QJsonDocument(gap).toJson(QJsonDocument::Compact)));
            HistorySql::exec(query);
        });
    }

    void markPacketRejected(qint64 sequence, const QVector<TelemetryFrameRejection>& failures,
                            qint64 committedRawUpper) override
    {
        requireWritable();
        validateCoverage({sequence, sequence}, committedRawUpper);
        if (failures.isEmpty()) storeFail(QStringLiteral("packet rejection requires a frame diagnostic"));
        QElapsedTimer wait;
        wait.start();
        const auto turn = writerPriority_.acquire();
        recordWriterWait(wait.nsecsElapsed());
        executeTransaction([&] {
            auto& db = connection_->db;
            if (!rejectionTableReady_) {
                HistorySql::sql(db, QStringLiteral(
                    "CREATE TABLE IF NOT EXISTS packet_rejection("
                    "sequence INTEGER NOT NULL,logical_frame INTEGER NOT NULL,channel TEXT NOT NULL,"
                    "byte_offset INTEGER NOT NULL,byte_length INTEGER NOT NULL,reason TEXT NOT NULL,"
                    "PRIMARY KEY(sequence,logical_frame)) WITHOUT ROWID"));
            }
            QSqlQuery insert(db);
            HistorySql::prepare(insert,QStringLiteral(
                "INSERT INTO packet_rejection(sequence,logical_frame,channel,byte_offset,byte_length,reason)"
                " VALUES(?,?,?,?,?,?) ON CONFLICT(sequence,logical_frame) DO UPDATE SET "
                "channel=excluded.channel,byte_offset=excluded.byte_offset,"
                "byte_length=excluded.byte_length,reason=excluded.reason"));
            for (const auto& frame : failures) {
                insert.bindValue(0, sequence);
                insert.bindValue(1, frame.logicalFrame);
                insert.bindValue(2, frame.channel);
                insert.bindValue(3, frame.offset);
                insert.bindValue(4, frame.length);
                insert.bindValue(5, frame.reason);
                HistorySql::exec(insert);
            }
        });
        rejectionTableReady_ = true;
        if (shards_) shards_->finalized(sequence);
    }

    QVector<qint64> rejectedSequences(qint64 lower, qint64 upper) override
    {
        QVector<qint64> result;
        if (lower > upper) return result;
        auto& db = connection_->db;
        if (!rejectionTableReady_) {
            rejectionTableReady_ = tableExists(db, QStringLiteral("packet_rejection"));
            if (!rejectionTableReady_) return result;
        }
        QSqlQuery query(db);
        query.setForwardOnly(true);
        HistorySql::prepare(query,QStringLiteral("SELECT DISTINCT sequence FROM packet_rejection "
                                     "WHERE sequence BETWEEN ? AND ? ORDER BY sequence"));
        query.addBindValue(lower);
        query.addBindValue(upper);
        HistorySql::exec(query);
        while (query.next()) result.append(query.value(0).toLongLong());
        checkQuery(query);
        return result;
    }

    QVector<ObservationRejection> rejectionDetails(qint64 lower,qint64 upper) override
    {
        QVector<ObservationRejection> result;
        if(lower>upper)return result;
        auto& db=connection_->db;
        if(!rejectionTableReady_) {
            rejectionTableReady_=tableExists(db,QStringLiteral("packet_rejection"));
            if(!rejectionTableReady_)return result;
        }
        QSqlQuery query(db);
        query.setForwardOnly(true);
        HistorySql::prepare(query,QStringLiteral("SELECT sequence,logical_frame,channel,byte_offset,byte_length,reason "
            "FROM packet_rejection WHERE sequence BETWEEN ? AND ? ORDER BY sequence,logical_frame"));
        query.addBindValue(lower);query.addBindValue(upper);
        HistorySql::exec(query);
        while(query.next()) {
            ObservationRejection rejection;
            rejection.sequence=query.value(0).toLongLong();
            rejection.frame.logicalFrame=query.value(1).toInt();
            rejection.frame.channel=query.value(2).toString();
            rejection.frame.offset=query.value(3).toInt();
            rejection.frame.length=query.value(4).toInt();
            rejection.frame.reason=query.value(5).toString();
            result.append(std::move(rejection));
        }
        checkQuery(query);
        return result;
    }

    QVector<Range> globalCoverage(qint64 upperSequence) override
    {
        if (upperSequence < 1) return {};
        QVector<Range> result;
        QSqlQuery global(connection_->db);
        HistorySql::prepare(global,QStringLiteral("SELECT first_sequence,last_sequence FROM global_coverage "
                                      "WHERE first_sequence<=? ORDER BY first_sequence"));
        global.addBindValue(upperSequence);
        HistorySql::exec(global);
        while (global.next()) result.append({global.value(0).toLongLong(), global.value(1).toLongLong()});
        checkQuery(global);
        return mergeRanges(std::move(result), upperSequence);
    }

    QVector<Range> coverage(qint64 variableKey, qint64 upperSequence) override
    {
        if (upperSequence < 1) return {};
        QVector<Range> result = globalCoverage(upperSequence);
        QSqlQuery specific(connection_->db);
        HistorySql::prepare(specific,QStringLiteral(
            "SELECT first_sequence,last_sequence FROM variable_coverage "
            "WHERE variable_key=? ORDER BY first_sequence"));
        specific.addBindValue(variableKey);
        HistorySql::exec(specific);
        while (specific.next()) result.append({specific.value(0).toLongLong(), specific.value(1).toLongLong()});
        checkQuery(specific);
        return mergeRanges(std::move(result), upperSequence);
    }

    QString archiveError() const override { return shards_?shards_->error():QString{}; }
    qint64 archiveBacklog() const override { return shards_?shards_->backlog():0; }

    void sealOpenBlocks() override
    {
        if (shards_) { shards_->finish(); return; }
        if (!compact_ || !writable_ || !recent_.batches) return;
        const auto run=std::exchange(recent_,{});
        // The append has already committed. A skipped merge (e.g. a busy
        // database) leaves fully readable small blocks, never pending data.
        auto& db=connection_->db;
        try {
            const auto blocks=run.repack(db,compactStateVariables_);
            if (blocks.isEmpty()) return;
            const auto turn=writerPriority_.acquire();
            // Do not spend the live recorder's lock-recovery budget on an
            // optional repack. Restore its busy handler even on cancellation.
            auto timeout=HistorySql::sql(db,QStringLiteral("PRAGMA busy_timeout"));
            if (!timeout.next()) return;
            const int previous=timeout.value(0).toInt();
            timeout.finish();
            HistorySql::sql(db,QStringLiteral("PRAGMA busy_timeout=0"));
            const auto restore=qScopeGuard([&] {
                QSqlQuery reset(db);
                if (!reset.exec(QStringLiteral("PRAGMA busy_timeout=%1").arg(previous)))
                    qWarning()<<"Could not restore SQLite busy timeout:"<<reset.lastError();
            });
            executeTransaction([&] { run.replace(db,blocks); },0);
        } catch (const HistorySql::TransientLockError&) {
            // BEGIN failed or executeTransaction already rolled back. A
            // failed rollback is a distinct exception and must propagate.
            return;
        }
    }

    bool usesCompactBlocks() const override { return compact_; }
    bool supportsSequenceRead() const override { return !compact_; }

    ObservationSequenceBatch readSequenceBatch(qint64 upperSequence,
        const std::optional<ObservationSequenceCursor>& after,int limit,
        const QVector<qint64>& variableFilter,bool stateVariablesOnly) override
    {
        if (compact_) return {};
        ObservationSequenceBatch result;
        if(upperSequence<1||limit<1)return result;
        const qint64 afterSequence=after&&after->valid?after->sequence:0;
        if(afterSequence>=upperSequence){result.exhausted=true;return result;}
        auto& rows = result.rows;
        QString variableClause;
        if(stateVariablesOnly)variableClause=QStringLiteral(" AND variable_key IN (SELECT variable_key FROM variable_dictionary WHERE state=1)");
        else if(!variableFilter.isEmpty()) {
            QStringList marks;marks.reserve(variableFilter.size());
            for(qsizetype i=0;i<variableFilter.size();++i)marks.append(QStringLiteral("?"));
            variableClause=QStringLiteral(" AND variable_key IN (%1)").arg(marks.join(QLatin1Char(',')));
        }
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE sequence>? AND sequence<=?%2 "
            "ORDER BY sequence,logical_frame,variable_key,ordinal LIMIT ?").arg(QString::fromLatin1(selectColumns),variableClause));
        query.addBindValue(afterSequence);
        query.addBindValue(upperSequence);
        if(!stateVariablesOnly)for(qint64 variable:variableFilter)query.addBindValue(variable);
        query.addBindValue(qint64(limit)+1);
        HistorySql::exec(query);
        while(query.next()) rows.append(observationFromQuery(query));
        checkQuery(query);
        query.finish();
        result.exhausted = rows.size() <= limit;
        if (!result.exhausted) {
            const qint64 nextSequence = rows.last().sequence;
            if (nextSequence != rows.first().sequence) {
                // The last row is a lookahead. Return the complete packets
                // already in memory; the next keyset read starts at the next packet.
                while (rows.last().sequence == nextSequence) rows.removeLast();
            } else {
                // A single physical packet exceeds the page size. Continue
                // after the last converted row rather than reading it twice.
                const auto last = rows.constLast();
                HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE sequence=?%2 "
                    "AND (logical_frame,variable_key,ordinal)>(?,?,?) "
                    "ORDER BY logical_frame,variable_key,ordinal").arg(QString::fromLatin1(selectColumns),variableClause));
                query.addBindValue(nextSequence);
                if(!stateVariablesOnly)for(qint64 variable:variableFilter)query.addBindValue(variable);
                query.addBindValue(last.logical);
                query.addBindValue(last.variable);
                query.addBindValue(last.ordinal);
                HistorySql::exec(query);
                while (query.next()) rows.append(observationFromQuery(query));
                checkQuery(query);
                result.exhausted = nextSequence == upperSequence;
            }
        }
        if(!result.rows.isEmpty()) {
            const Observation& last=result.rows.constLast();
            result.last={last.sequence,last.logical,last.variable,last.ordinal,true};
        } else result.exhausted=true;
        return result;
    }

    QVector<Observation> latestByDomain(const ReadRequest& request,
                                       bool validOnly = false) override
    {
        QVector<Observation> result;
        if (request.fromNs > request.toNs || request.upperSequence < 1
            || request.variables.isEmpty() || request.domains.isEmpty()) return result;
        if (compact_) {
            for (const auto variable:request.variables) {
                for (const auto domain:request.domains) {
                    auto scoped=request;
                    scoped.variables={variable};
                    scoped.domains={domain};
                    auto stream=(snapshot_ ? ShardRead::cursor(snapshot_,scoped,PageDirection::Reverse)
                    : CompactObservationData::cursor(connection_->db,scoped,PageDirection::Reverse));
                    bool found=false;
                    for (auto rows=stream->next(32);!rows.isEmpty() && !found;rows=stream->next(32)) {
                        for (const auto& row:rows) {
                            if (validOnly && row.quality!=DataQuality::Valid) continue;
                            result.append(row);
                            found=true;
                            break;
                        }
                    }
                }
            }
            return result;
        }
        RequestFilter filter = requestFilter(request);
        if (validOnly) filter.sql += QStringLiteral(" AND quality=?"),
            filter.values.append(int(DataQuality::Valid));
        const QString timeColumn = request.productionTime
            ? QStringLiteral("production_ns") : QStringLiteral("time_ns");
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE %2 "
            "ORDER BY variable_key,domain_key,%3 DESC,sequence DESC,logical_frame DESC,ordinal DESC")
            .arg(QString::fromLatin1(selectColumns), filter.sql, timeColumn));
        bindValues(query, filter.values);
        HistorySql::exec(query);
        QSet<QPair<qint64,qint64>> seen;
        while (query.next()) {
            Observation row = observationFromQuery(query);
            const QPair<qint64,qint64> key{row.variable, row.domain};
            if (seen.contains(key)) continue;
            seen.insert(key);
            result.append(std::move(row));
        }
        checkQuery(query);
        return result;
    }

    bool hasBuckets(const LodReadRequest& request) const override
    {
        return initialized_ && !writable_ && request.widthNs>0 &&
            (bucketReader_ || QFileInfo::exists(observationLodSidecarPath(path_)));
    }

    LodReadResult visitBuckets(const LodReadRequest& request,const std::atomic_bool& cancel,
        const std::function<bool(const LodBucket&)>& visitor) override
    {
        if (!hasBuckets(request)) return {};
        auto* reader=bucketSnapshot();
        return reader ? reader->visitBuckets(request,cancel,visitor) : LodReadResult{};
    }

    StateIndexReadResult readStateIndex(const StateIndexReadRequest& request,
        const std::atomic_bool& cancel) override
    {
        auto* reader=bucketSnapshot();
        if(!reader || !reader->stateIndexAvailable()) return {};
        return reader->readStateIndex(request,cancel);
    }

    bool visitStateObservations(qint64 variable,const QVector<StateEventKey>& keys,qint64 upper,
        const std::atomic_bool& cancel,const std::function<bool(const Observation&)>& visitor) override
    {
        // The state-event index carries a change code. Fetch the authoritative
        // typed rows for those identities with a primary-key join so that the
        // other value mode and the original quality are also available.
        auto& db=connection_->db;
        HistorySqliteCancellation cancellation(db,cancel);
        constexpr qsizetype batchSize=128;
        for (qsizetype offset=0;offset<keys.size();offset+=batchSize) {
            if (cancel.load(std::memory_order_relaxed)) return false;
            const auto end=qMin(offset+batchSize,keys.size());
            QStringList placeholders;
            for (qsizetype i=offset;i<end;++i) placeholders.append(QStringLiteral("(?,?,?,?,?)"));
            QSqlQuery query(db);
            query.setForwardOnly(true);
            HistorySql::prepare(query,QStringLiteral("WITH wanted(s,f,o,d,t) AS (VALUES %1) SELECT %2 FROM wanted "
                "CROSS JOIN observation_row r WHERE (r.sequence,r.logical_frame,r.variable_key,r.ordinal)="
                "(wanted.s,wanted.f,?,wanted.o) AND r.domain_key=wanted.d AND r.time_ns=wanted.t AND r.sequence<=?")
                .arg(placeholders.join(QLatin1Char(',')),QString::fromLatin1(selectColumns)));
            for (qsizetype i=offset;i<end;++i) {
                const auto& key=keys[i];
                query.addBindValue(key.sequence);query.addBindValue(key.logical);query.addBindValue(key.ordinal);
                query.addBindValue(key.domainKey);query.addBindValue(key.timeNs);
            }
            query.addBindValue(variable);query.addBindValue(upper);
            HistorySql::exec(query);
            qsizetype found=0;
            while (query.next()) {
                if (cancel.load(std::memory_order_relaxed) || !visitor(observationFromQuery(query))) return false;
                ++found;
            }
            checkQuery(query);
            if (found!=end-offset) return false;
        }
        return true;
    }

    bool visitRangeEndpoints(const ReadRequest& request,const QVector<ObservationTimeRange>& ranges,
        const std::atomic_bool& cancel,const std::function<bool(const Observation&)>& visitor) override
    {
        if (!hasSegmentIndex_ || request.productionTime || request.variables.size()!=1 ||
            request.domains.size()!=1) return false;
        if (request.upperSequence<=0 || ranges.isEmpty()) return true;
        auto& db=connection_->db;
        HistorySqliteCancellation cancellation(db,cancel);
        const QString condition = spanExpression+QStringLiteral(
            "=p.seg AND variable_key=? AND domain_key=? AND sequence>? AND sequence<=? AND time_ns BETWEEN p.lo AND p.hi");
        constexpr qsizetype pageSize=128;
        for (qsizetype base=0;base<ranges.size();base+=pageSize) {
            QVariantList bounds;
            QStringList pairs;
            const qsizetype end=qMin(base+pageSize,ranges.size());
            for (qsizetype i=base;i<end;++i) {
                const qint64 lo=qMax(request.fromNs,ranges[i].fromNs);
                const qint64 hi=qMin(request.toNs,ranges[i].toNs);
                if (lo<=hi) { pairs.append(QStringLiteral("(?,?)")); bounds << lo << hi; }
            }
            if (pairs.isEmpty()) continue;
            for (bool forward : {true,false}) {
                if (cancel.load(std::memory_order_relaxed)) return true;
                const QString start=forward?QStringLiteral("lo"):QStringLiteral("hi");
                const QString stop=forward?QStringLiteral("hi"):QStringLiteral("lo");
                const QString next=forward?QStringLiteral("MIN"):QStringLiteral("MAX");
                const QString beyond=forward?QStringLiteral(">"):QStringLiteral("<");
                const QString before=forward?QStringLiteral("<"):QStringLiteral(">");
                const QString direction=forward?QStringLiteral("ASC"):QStringLiteral("DESC");
                // Seek into the edge span for every pixel in one statement.
                // If this stream has no sample there, advance to the next
                // occupied ten-second span, still bounded by the pixel.
                const QString sql = QStringLiteral(
                    "WITH RECURSIVE windows(lo,hi) AS (VALUES %1),probes(lo,hi,seg) AS ("
                    "SELECT lo,hi,%2/%3 FROM windows UNION ALL SELECT p.lo,p.hi,"
                    "(SELECT %4(%5) FROM observation_row INDEXED BY observation_row_segment_variable "
                    "WHERE %5%6p.seg AND %5%7=p.%8/%3) FROM probes p WHERE p.seg%7p.%8/%3 "
                    "AND NOT EXISTS(SELECT 1 FROM observation_row INDEXED BY observation_row_segment_variable WHERE %9)) ")
                    .arg(pairs.join(QLatin1Char(',')),start,QString::number(indexSpanNs),next,spanExpression,
                         beyond,before,stop,condition)
                    + QStringLiteral("SELECT %1 FROM probes p CROSS JOIN observation_row r WHERE "
                        "(r.sequence,r.logical_frame,r.variable_key,r.ordinal)=(SELECT sequence,logical_frame,variable_key,ordinal "
                        "FROM observation_row INDEXED BY observation_row_segment_variable WHERE %2 "
                        "ORDER BY time_ns %3,sequence %3,logical_frame %3,ordinal %3 LIMIT 1)")
                        .arg(QString::fromLatin1(selectColumns),condition,direction);
                QSqlQuery query(db);
                query.setForwardOnly(true);
                HistorySql::prepare(query,sql);
                for (const auto& value : std::as_const(bounds)) query.addBindValue(value);
                for (int use=0;use<2;++use) {
                    query.addBindValue(request.variables.front());
                    query.addBindValue(request.domains.front());
                    query.addBindValue(request.lowerSequenceExclusive);
                    query.addBindValue(request.upperSequence);
                }
                HistorySql::exec(query);
                while (query.next()) {
                    if (cancel.load(std::memory_order_relaxed) || !visitor(observationFromQuery(query))) return true;
                }
                checkQuery(query);
            }
        }
        return true;
    }

    bool visitPlot(const ReadRequest& request,const SimplePlot::Window& window,const std::atomic_bool& cancel,
        PlotObservationScan& stats,const std::function<bool(const Observation&,bool)>& visitor) override
    {
        if (!compact_ || request.variables.size()!=1 ||
            window.state!=compactStateVariables_.contains(request.variables.first())) return false;
        HistorySqliteCancellation cancellation(connection_->db,cancel);
        try {
            return (snapshot_ ? ShardRead::visitPlot(snapshot_,request,window,cancel,stats,visitor)
                    : CompactObservationData::visitPlot(connection_->db,request,window,cancel,stats,visitor));
        } catch (...) {
            if (cancel.load(std::memory_order_relaxed)) return true;
            throw;
        }
    }

    void visit(const ReadRequest& request, const std::atomic_bool& cancel,
               const std::function<bool(const Observation&)>& visitor) override
    {
        if (request.fromNs > request.toNs || request.upperSequence < 1
            || request.variables.isEmpty() || cancel.load(std::memory_order_relaxed)) return;
        if (compact_) {
            QElapsedTimer timer;
            timer.start();
            qint64 visited=0;
            {
                HistorySqliteCancellation cancellation(connection_->db,cancel);
                auto stream=(snapshot_ ? ShardRead::cursor(snapshot_,request,PageDirection::Forward,{},PageBoundary::Exclusive,&cancel)
                    : CompactObservationData::cursor(connection_->db,request,PageDirection::Forward,{},PageBoundary::Exclusive,&cancel));
                bool keepGoing=true;
                for (auto rows=stream->next(256);!rows.isEmpty() && keepGoing;rows=stream->next(256)) {
                    for (const auto& row:rows) {
                        if (cancel.load(std::memory_order_relaxed)) return;
                        ++visited;
                        if (!visitor(row)) { keepGoing=false;break; }
                    }
                    if (!keepGoing) break;
                }
            }
            QMutexLocker lock(&statsMutex_);
            readStats_.rowsVisited+=visited;
            readStats_.visitWallNs+=timer.nsecsElapsed();
            return;
        }
        QElapsedTimer visitTimer;
        visitTimer.start();
        const auto publishStats=[&](qint64 rows,qint64 decodeSampleNs,
                                    qint64 visitorSampleNs,qint64 samples) {
            const qint64 wallNs=visitTimer.nsecsElapsed();
            const qint64 decodeEstimated=samples>0
                ? qMax<qint64>(0,decodeSampleNs*rows/samples):0;
            const qint64 visitorEstimated=samples>0
                ? qMax<qint64>(0,visitorSampleNs*rows/samples):0;
            const qint64 driverResidual=qMax<qint64>(0,wallNs-decodeEstimated-visitorEstimated);
            QMutexLocker lock(&statsMutex_);
            readStats_.rowsVisited+=rows;
            readStats_.visitWallNs+=wallNs;
            readStats_.sqlReadNs+=wallNs;
            readStats_.sqliteDriverResidualNs+=driverResidual;
            readStats_.typedRowDecodeEstimatedNs+=decodeEstimated;
            readStats_.visitorEstimatedNs+=visitorEstimated;
            readStats_.timingSamples+=samples;
        };
        auto filter = hasSegmentIndex_ && !request.productionTime && !request.timeRanges.isEmpty()
            ? sparseVisitQuery(request) : RequestFilter{};
        if (filter.sql.isEmpty()) {
            filter = requestFilter(request);
            filter.sql = orderedReadSql(request,filter.sql);
        }
        const QString& sql = filter.sql;
        if (native_ && native_->canVisit()) {
            QVector<VtmSqliteBatchValue> bindings;
            bindings.reserve(filter.values.size());
            for (const QVariant& value : filter.values)
                bindings.append(integerValue(value.toLongLong()));
            VisitContext context{&cancel, &visitor};
            int stopped = 0;
            const char* nativeError = nullptr;
            HistorySqliteCancellation cancellation(connection_->db, cancel);
            const int result = native_->visit()(native_->database(), sql.toUtf8().constData(),
                bindings.size(), bindings.constData(), &visitNativeObservation,
                &context, &stopped, &nativeError);
            publishStats(context.rowsVisited,context.typedRowDecodeSampleNs,
                         context.visitorSampleNs,context.timingSamples);
            if (cancel.load(std::memory_order_relaxed)) return;
            if (!context.error.isEmpty()) storeFail(context.error);
            if (result != 0) {
                HistorySql::failNative(nativeError?QString::fromUtf8(nativeError)
                    :QStringLiteral("row visit failed"),result,connection_->db,
                    sql,QStringLiteral("step"),QStringLiteral("inactive"));
            }
            return;
        }
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        HistorySql::prepare(query,sql);
        bindValues(query, filter.values);
        HistorySqliteCancellation cancellation(connection_->db, cancel);
        if (!query.exec()) {
            if (cancel.load(std::memory_order_relaxed)) return;
            HistorySql::fail(query.lastError());
        }
        qint64 rowsVisited=0,decodeSampleNs=0,visitorSampleNs=0,timingSamples=0;
        while (query.next()) {
            if (cancel.load(std::memory_order_relaxed)) return;
            const bool sample=(rowsVisited%visitTimingStride)==0;
            qint64 decodeNs=0;
            Observation row;
            if(sample){QElapsedTimer sampleTimer;sampleTimer.start();row=observationFromQuery(query);decodeNs=sampleTimer.nsecsElapsed();}
            else row=observationFromQuery(query);
            if(sample)decodeSampleNs+=decodeNs;
            QElapsedTimer sampleTimer;
            if(sample)sampleTimer.start();
            const bool keep=visitor(row);
            if(sample){visitorSampleNs+=sampleTimer.nsecsElapsed();++timingSamples;}
            ++rowsVisited;
            if(!keep){publishStats(rowsVisited,decodeSampleNs,visitorSampleNs,timingSamples);return;}
        }
        publishStats(rowsVisited,decodeSampleNs,visitorSampleNs,timingSamples);
        if (!cancel.load(std::memory_order_relaxed)) checkQuery(query);
    }

    QVector<Observation> readPage(const ReadRequest& request,
        const std::optional<Observation>& after, int limit) override
    {
        if (request.variables.size() != 1)
            storeFail(QStringLiteral("readPage requires one variable key"));
        if (after && after->variable != request.variables.first())
            storeFail(QStringLiteral("page cursor variable mismatch"));
        if (after && request.productionTime && !after->productionNs)
            storeFail(QStringLiteral("production-time page cursor has no production time"));
        std::optional<ObservationPageKey> cursor;
        if (after) cursor = ObservationPageKey{
            request.productionTime ? after->productionNs.value_or(0) : after->timeNs,
            after->sequence, after->logical, after->ordinal};
        return readDirectedPage(request, cursor, limit, PageDirection::Forward,
                                PageBoundary::Exclusive);
    }

    QVector<Observation> readDirectedPage(const ReadRequest& request,
        const std::optional<ObservationPageKey>& cursor, int limit,
        PageDirection direction, PageBoundary boundary = PageBoundary::Exclusive) override
    {
        QVector<Observation> result;
        if (request.variables.size() != 1)
            storeFail(QStringLiteral("readDirectedPage requires one variable key"));
        if (request.fromNs > request.toNs || request.upperSequence < 1 || limit <= 0)
            return result;
        if (compact_)
            return (snapshot_ ? ShardRead::cursor(snapshot_,request,direction,cursor,boundary)
                    : CompactObservationData::cursor(connection_->db,request,direction,cursor,boundary))->next(qMin(limit,int(maximumPageSize)));
        ReadRequest remaining = request;
        if (cursor && direction == PageDirection::Forward) remaining.fromNs = qMax(remaining.fromNs, cursor->timeNs);
        if (cursor && direction != PageDirection::Forward) remaining.toNs = qMin(remaining.toNs, cursor->timeNs);
        RequestFilter filter = requestFilter(remaining);
        const QString timeColumn = request.productionTime
            ? QStringLiteral("production_ns") : QStringLiteral("time_ns");
        if (cursor) {
            const bool forward = direction == PageDirection::Forward;
            if (boundary == PageBoundary::IncludeEqualTime) {
                filter.sql += QStringLiteral(" AND %1%2?").arg(timeColumn,
                    forward ? QStringLiteral(">=") : QStringLiteral("<="));
                filter.values.append(cursor->timeNs);
            } else if (boundary == PageBoundary::IncludeEqualFrame) {
                filter.sql += QStringLiteral(" AND (%1%2? OR (%1=? AND "
                    "(sequence%3? OR (sequence=? AND logical_frame%4?))))")
                    .arg(timeColumn, forward ? QStringLiteral(">") : QStringLiteral("<"),
                         forward ? QStringLiteral(">") : QStringLiteral("<"),
                         forward ? QStringLiteral(">=") : QStringLiteral("<="));
                filter.values << cursor->timeNs << cursor->timeNs
                    << cursor->sequence << cursor->sequence << cursor->logical;
            } else {
                const int ordinal = cursor->ordinal.value_or(0);
                filter.sql += QStringLiteral(" AND (%1%2? OR (%1=? AND "
                    "(sequence%3? OR (sequence=? AND (logical_frame%4? OR "
                    "(logical_frame=? AND ordinal%5?))))))")
                    .arg(timeColumn, forward ? QStringLiteral(">") : QStringLiteral("<"),
                         forward ? QStringLiteral(">") : QStringLiteral("<"),
                         forward ? QStringLiteral(">") : QStringLiteral("<"),
                         forward ? QStringLiteral(">") : QStringLiteral("<"));
                filter.values << cursor->timeNs << cursor->timeNs
                    << cursor->sequence << cursor->sequence
                    << cursor->logical << cursor->logical << ordinal;
            }
        }
        const QString order = direction == PageDirection::Forward
            ? QStringLiteral("ASC") : QStringLiteral("DESC");
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE %2 "
            "ORDER BY %3,sequence %4,logical_frame %4,ordinal %4,variable_key %4 LIMIT ?")
            .arg(QString::fromLatin1(selectColumns), filter.sql, timeOrder(request, order), order));
        bindValues(query, filter.values);
        query.addBindValue(qMin(limit, int(maximumPageSize)));
        HistorySql::exec(query);
        while (query.next()) result.append(observationFromQuery(query));
        checkQuery(query);
        return result;
    }

    std::optional<Observation> readExact(const ReadRequest& request,
        const ObservationPageKey& identity) override
    {
        if (request.variables.size() != 1 || request.fromNs > request.toNs
            || request.upperSequence < 1 || identity.sequence < 1
            || identity.sequence > request.upperSequence) return {};
        if (compact_) return (snapshot_ ? ShardRead::readExact(snapshot_,request,identity)
                    : CompactObservationData::readExact(connection_->db,request,identity));
        RequestFilter filter = requestFilter(request);
        filter.sql += QStringLiteral(" AND sequence=? AND logical_frame=? AND %1=?")
            .arg(request.productionTime ? QStringLiteral("production_ns")
                                        : QStringLiteral("time_ns"));
        filter.values << identity.sequence << identity.logical << identity.timeNs;
        if (identity.ordinal) {
            filter.sql += QStringLiteral(" AND ordinal=?");
            filter.values.append(*identity.ordinal);
        }
        QSqlQuery query(connection_->db);
        HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE %2 "
                                     "ORDER BY ordinal LIMIT 1")
            .arg(QString::fromLatin1(selectColumns), filter.sql));
        bindValues(query, filter.values);
        HistorySql::exec(query);
        if (!query.next()) return {};
        return observationFromQuery(query);
    }

    std::unique_ptr<ObservationCursor> cursor(const ReadRequest& request) override
    {
        if (compact_) return (snapshot_ ? ShardRead::cursor(snapshot_,request)
                    : CompactObservationData::cursor(connection_->db,request));
        return std::make_unique<Cursor>(this, request);
    }

    std::unique_ptr<ObservationCursor> timeOrderedCursor(const ReadRequest& request,
        const std::optional<Observation>& after) override
    {
        if (compact_) {
            std::optional<ObservationPageKey> key;
            if (after) key=ObservationPageKey{after->timeNs,after->sequence,after->logical,after->ordinal};
            return (snapshot_ ? ShardRead::cursor(snapshot_,request,PageDirection::Forward,key)
                    : CompactObservationData::cursor(connection_->db,request,PageDirection::Forward,key));
        }
        if (hasSegmentIndex_ || request.productionTime || !request.domains.isEmpty()) return {};
        auto filter = requestFilter(request);
        if (after) {
            filter.sql += QStringLiteral(" AND (time_ns,sequence,logical_frame)>(?,?,?)");
            filter.values << after->timeNs << after->sequence << after->logical;
        }
        return std::make_unique<TimeCursor>(connection_->db, orderedReadSql(request, filter.sql),
                                            filter.values);
    }

    QVector<Observation> nearest(const ReadRequest& request, qint64 targetNs) override
    {
        QVector<Observation> result;
        if (request.variables.size() != 1 || request.fromNs > request.toNs
            || request.upperSequence < 1) return result;
        if (compact_) {
            auto left=request, right=request;
            left.toNs=qMin(left.toNs,targetNs);
            right.fromNs=qMax(right.fromNs,targetNs);
            const auto before=(snapshot_ ? ShardRead::cursor(snapshot_,left,PageDirection::Reverse)
                    : CompactObservationData::cursor(connection_->db,left,PageDirection::Reverse))->next(1);
            const auto after=(snapshot_ ? ShardRead::cursor(snapshot_,right)
                    : CompactObservationData::cursor(connection_->db,right))->next(1);
            if (before.isEmpty() && after.isEmpty()) return {};
            const auto time=[&](const Observation& row){return orderTime(row,request.productionTime);};
            const auto target=before.isEmpty() ? time(after.first()) : after.isEmpty() ||
                quint64(targetNs)-quint64(time(before.first()))<=quint64(time(after.first()))-quint64(targetNs)
                ? time(before.first()) : time(after.first());
            auto group=request;
            group.fromNs=group.toNs=target;
            auto stream=(snapshot_ ? ShardRead::cursor(snapshot_,group)
                    : CompactObservationData::cursor(connection_->db,group));
            for (auto rows=stream->next(64);!rows.isEmpty();rows=stream->next(64)) result+=rows;
            return result;
        }
        const QString timeColumn = request.productionTime
            ? QStringLiteral("production_ns") : QStringLiteral("time_ns");
        const RequestFilter filter = requestFilter(request);
        const auto candidateTime = [&](bool before) -> std::optional<qint64> {
            QSqlQuery query(connection_->db);
            HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE %2 AND %1%3? "
                "ORDER BY %1 %4 LIMIT 1")
                .arg(timeColumn, filter.sql,
                     before ? QStringLiteral("<=") : QStringLiteral(">="),
                     before ? QStringLiteral("DESC") : QStringLiteral("ASC")));
            bindValues(query, filter.values);
            query.addBindValue(targetNs);
            HistorySql::exec(query);
            if (!query.next()) {
                checkQuery(query);
                return {};
            }
            const qint64 time = query.value(0).toLongLong();
            checkQuery(query);
            return time;
        };
        const auto before = candidateTime(true);
        const auto after = candidateTime(false);
        if (!before && !after) return result;
        qint64 nearestTime = before ? *before : *after;
        if (before && after) {
            const quint64 beforeDistance = quint64(targetNs) - quint64(*before);
            const quint64 afterDistance = quint64(*after) - quint64(targetNs);
            if (afterDistance < beforeDistance) nearestTime = *after;
        }

        RequestFilter groupFilter = requestFilter(request);
        groupFilter.sql += QStringLiteral(" AND %1=?").arg(timeColumn);
        groupFilter.values.append(nearestTime);
        QSqlQuery rows(connection_->db);
        rows.setForwardOnly(true);
        HistorySql::prepare(rows,QStringLiteral("SELECT %1 FROM observation_row WHERE %2 "
            "ORDER BY %3,sequence,logical_frame,ordinal")
            .arg(QString::fromLatin1(selectColumns), groupFilter.sql, timeColumn));
        bindValues(rows, groupFilter.values);
        HistorySql::exec(rows);
        while (rows.next()) result.append(observationFromQuery(rows));
        checkQuery(rows);
        return result;
    }

    bool hasSamples(const ReadRequest& request,const std::atomic_bool& cancel) override
    {
        if (!compact_) return count(request,cancel)>0;
        HistorySqliteCancellation cancellation(connection_->db,cancel);
        return (snapshot_ ? ShardRead::hasSamples(snapshot_,request,cancel)
                    : CompactObservationData::hasSamples(connection_->db,request,cancel));
    }

    qint64 count(const ReadRequest& request) override
    {
        const std::atomic_bool cancel{false};
        return count(request, cancel);
    }

    qint64 count(const ReadRequest& request, const std::atomic_bool& cancel) override
    {
        if (request.fromNs > request.toNs || request.upperSequence < 1
            || request.variables.isEmpty() || cancel.load(std::memory_order_relaxed)) return 0;
        if (compact_) {
            HistorySqliteCancellation cancellation(connection_->db,cancel);
            try {
                return (snapshot_ ? ShardRead::count(snapshot_,request,cancel)
                    : CompactObservationData::count(connection_->db,request,cancel));
            } catch (...) {
                if (cancel.load(std::memory_order_relaxed)) return {};
                throw;
            }
        }
        const RequestFilter filter = requestFilter(request);
        QSqlQuery query(connection_->db);
        HistorySql::prepare(query,QStringLiteral("SELECT COUNT(*) FROM observation_row WHERE %1").arg(filter.sql));
        bindValues(query, filter.values);
        try {
            HistorySqliteCancellation cancellation(connection_->db, cancel);
            if (!query.exec()) {
                if (cancel.load(std::memory_order_relaxed)) return 0;
                HistorySql::fail(query.lastError());
            }
            if (!query.next()) {
                if (cancel.load(std::memory_order_relaxed)) return 0;
                checkQuery(query);
                return 0;
            }
            const qint64 count = query.value(0).toLongLong();
            if (cancel.load(std::memory_order_relaxed)) return 0;
            return count;
        } catch (const std::exception&) {
            if (cancel.load(std::memory_order_relaxed)) return 0;
            throw;
        }
    }

    qint64 frameCount(const ReadRequest& request) override
    {
        const std::atomic_bool cancel{false};
        return frameCount(request, cancel);
    }

    qint64 frameCount(const ReadRequest& request, const std::atomic_bool& cancel) override
    {
        return sampleAndFrameCounts(request, cancel).second;
    }

    std::pair<qint64,qint64> sampleAndFrameCounts(const ReadRequest& request,
                                                   const std::atomic_bool& cancel) override
    {
        if (request.fromNs > request.toNs || request.upperSequence < 1
            || request.variables.isEmpty() || cancel.load(std::memory_order_relaxed)) return {};
        if (compact_) {
            HistorySqliteCancellation cancellation(connection_->db,cancel);
            try {
                return (snapshot_ ? ShardRead::sampleAndFrameCounts(snapshot_,request,cancel)
                    : CompactObservationData::sampleAndFrameCounts(connection_->db,request,cancel));
            } catch (...) {
                if (cancel.load(std::memory_order_relaxed)) return {};
                throw;
            }
        }
        const RequestFilter filter = requestFilter(request);
        if (request.bucketNs < 0)
            storeFail(QStringLiteral("frame-count bucket width must be nonnegative"));
        QSqlQuery query(connection_->db);
        query.setForwardOnly(true);
        QString group = QStringLiteral("sequence,logical_frame");
        if (request.bucketNs > 0) {
            const QString timeColumn = request.productionTime
                ? QStringLiteral("production_ns") : QStringLiteral("time_ns");
            const QString bucket = QStringLiteral(
                "CASE WHEN %1<0 AND %1%%%2!=0 THEN CAST(%1/%2 AS INTEGER)-1 "
                "ELSE CAST(%1/%2 AS INTEGER) END")
                .arg(timeColumn, QString::number(request.bucketNs));
            group = QStringLiteral("domain_key,") + bucket;
        }
        HistorySql::prepare(query,QStringLiteral("SELECT COALESCE(SUM(samples),0),COUNT(*) "
            "FROM (SELECT COUNT(*) AS samples FROM observation_row WHERE %1 GROUP BY %2)")
            .arg(filter.sql, group));
        bindValues(query, filter.values);
        try {
            HistorySqliteCancellation cancellation(connection_->db, cancel);
            if (!query.exec()) {
                if (cancel.load(std::memory_order_relaxed)) return {};
                HistorySql::fail(query.lastError());
            }
            const bool ok = query.next();
            if (cancel.load(std::memory_order_relaxed)) return {};
            if (!ok) HistorySql::fail(query.lastError());
            return {query.value(0).toLongLong(),query.value(1).toLongLong()};
        } catch (const std::exception&) {
            if (cancel.load(std::memory_order_relaxed)) return {};
            throw;
        }
    }

    void checkpoint() override
    {
        if (!writable_) return;
        QElapsedTimer timer;
        timer.start();
        qint64 busy = 0;
        qint64 logFrames = 0;
        qint64 checkpointedFrames = 0;
        QString error;
        try {
            auto checkpoint = HistorySql::sql(connection_->db,
                QStringLiteral("PRAGMA wal_checkpoint(PASSIVE)"));
            if (checkpoint.next()) {
                busy = checkpoint.value(0).toLongLong();
                logFrames = checkpoint.value(1).toLongLong();
                checkpointedFrames = checkpoint.value(2).toLongLong();
                checkQuery(checkpoint);
            }
        } catch (const std::exception& exception) {
            error = QString::fromUtf8(exception.what());
        }
        const qint64 elapsed = timer.nsecsElapsed();
        QMutexLocker lock(&statsMutex_);
        ++walStats_.calls;
        walStats_.busy += busy;
        walStats_.logFrames = logFrames;
        walStats_.checkpointedFrames = checkpointedFrames;
        walStats_.walBytes = QFileInfo(path_ + QStringLiteral("-wal")).size();
        walStats_.totalNs += elapsed;
        walStats_.maxNs = qMax(walStats_.maxNs, elapsed);
        if (!error.isEmpty()) walStats_.error = error;
    }

    void setWalAutoCheckpointPages(int pages) override
    {
        requireWritable();
        if (pages < 0) storeFail(QStringLiteral("WAL autocheckpoint pages must be nonnegative"));
        HistorySql::sql(connection_->db,
            QStringLiteral("PRAGMA wal_autocheckpoint=%1").arg(pages));
    }

    ObservationWalCheckpointStats walCheckpointStatistics() const override
    {
        QMutexLocker lock(&statsMutex_);
        return walStats_;
    }

    WriteStats statistics() const override
    {
        QMutexLocker lock(&statsMutex_);
        return stats_;
    }

    ObservationReadStats observationReadStatistics() const override
    {
        QMutexLocker lock(&statsMutex_);
        return readStats_;
    }

private:
    QVector<Observation> readCursorPage(const ReadRequest& request,
        const std::optional<Observation>& after, int limit)
    {
        if (request.variables.isEmpty() || request.fromNs > request.toNs
            || request.upperSequence < 1 || limit <= 0) return {};
        return HistorySql::retryTransientLocks([&] {
            QVector<Observation> result;
            ReadRequest remaining = request;
            if (after) {
                if (request.productionTime && !after->productionNs)
                    storeFail(QStringLiteral("production-time cursor has no production timestamp"));
                remaining.fromNs = qMax(remaining.fromNs,
                    request.productionTime ? *after->productionNs : after->timeNs);
            }
            const RequestFilter filter = requestFilter(remaining);
            const QString timeColumn = request.productionTime
                ? QStringLiteral("production_ns") : QStringLiteral("time_ns");
            QString where = filter.sql;
            QVariantList parameters = filter.values;
            if (after) {
                where += QStringLiteral(" AND (%1,sequence,logical_frame,ordinal,variable_key) ")
                       + QStringLiteral(">(?,?,?,?,?)");
                where = where.arg(timeColumn);
                const qint64 cursorTime = request.productionTime
                    ? after->productionNs.value_or(0) : after->timeNs;
                parameters << cursorTime << after->sequence << after->logical
                    << after->ordinal << after->variable;
            }
            QSqlQuery query(connection_->db);
            query.setForwardOnly(true);
            HistorySql::prepare(query,QStringLiteral("SELECT %1 FROM observation_row WHERE %2 "
                "ORDER BY %3,sequence,logical_frame,ordinal,variable_key LIMIT ?")
                .arg(QString::fromLatin1(selectColumns), where, timeOrder(request)));
            bindValues(query, parameters);
            query.addBindValue(qMin(limit, int(maximumPageSize)));
            HistorySql::exec(query);
            result.reserve(qMin(limit, int(maximumPageSize)));
            while (query.next()) result.append(observationFromQuery(query));
            checkQuery(query);
            query.finish();
            return result;
        });
    }

    QString timeOrder(const ReadRequest& request, const QString& direction = QStringLiteral("ASC")) const
    {
        if (request.productionTime) return QStringLiteral("production_ns ") + direction;
        const QString time = QStringLiteral("time_ns ") + direction;
        // Monotone span prefixes preserve ordering, and let LIMIT stop at the
        // first occupied span rather than sorting the whole requested window.
        return hasSegmentIndex_ ? spanExpression + QLatin1Char(' ') + direction
                                      + QLatin1Char(',') + time : time;
    }

    RequestFilter requestFilter(const ReadRequest& request) const
    {
        auto filter = baseRequestFilter(request);
        if (!hasSegmentIndex_ || request.productionTime || !request.timeRanges.isEmpty()) return filter;
        const qint64 first = request.fromNs / indexSpanNs;
        const qint64 last = request.toNs / indexSpanNs;
        if (first == last) {
            filter.sql += QStringLiteral(" AND %1=?").arg(spanExpression);
            filter.values << first;
        } else {
            // A keyset walk costs one index seek per occupied span, even for
            // an unbounded query or recordings separated by long idle periods.
            filter.sql += QStringLiteral(" AND %1 IN (WITH RECURSIVE spans(k) AS ("
                "SELECT MIN(%1) FROM observation_row INDEXED BY observation_row_segment_variable "
                "WHERE %1 BETWEEN ? AND ? UNION ALL "
                "SELECT (SELECT MIN(%1) FROM observation_row INDEXED BY observation_row_segment_variable "
                "WHERE %1>spans.k AND %1<=?) FROM spans WHERE k IS NOT NULL) "
                "SELECT k FROM spans WHERE k IS NOT NULL)").arg(spanExpression);
            filter.values << first << last << last;
        }
        return filter;
    }

    RequestFilter sparseVisitQuery(const ReadRequest& request) const
    {
        // The recording index starts with the ten-second span. A disjunction
        // of timestamps alone sends SQLite down the packet primary key and
        // rereads the whole snapshot for every group of pixel boundaries.
        auto sorted = request.timeRanges;
        std::sort(sorted.begin(), sorted.end(), [](auto a,auto b){ return a.fromNs < b.fromNs; });
        QVector<ObservationTimeRange> ranges;
        for (const auto& range : std::as_const(sorted)) {
            if (range.fromNs > range.toNs) continue;
            if (!ranges.isEmpty() && range.fromNs <= ranges.last().toNs)
                ranges.last().toNs = qMax(range.toNs,ranges.last().toNs);
            else ranges.append(range);
        }
        if (ranges.isEmpty()) return {};
        QStringList pairs;
        RequestFilter result;
        for (const auto& range : std::as_const(ranges)) {
            pairs.append(QStringLiteral("(?,?)"));
            result.values << range.fromNs << range.toNs;
        }
        // Bind the normal variable, domain, time and frozen sequence bounds.
        auto bounds = request;
        bounds.timeRanges.clear();
        bounds.fromNs = ranges.first().fromNs;
        bounds.toNs = ranges.last().toNs;
        const auto filter = baseRequestFilter(bounds);
        result.values += filter.values;
        result.sql = QStringLiteral(
            "WITH RECURSIVE ranges(lo,hi) AS (VALUES %1), segments(lo,hi,seg) AS ("
            "SELECT lo,hi,lo/%2 FROM ranges UNION ALL SELECT lo,hi,"
            "(SELECT MIN(%3) FROM observation_row INDEXED BY observation_row_segment_variable "
            "WHERE %3>segments.seg AND %3<=segments.hi/%2) FROM segments WHERE seg<hi/%2) "
            "SELECT %4 FROM segments CROSS JOIN observation_row INDEXED BY observation_row_segment_variable "
            "WHERE %3=seg AND time_ns BETWEEN lo AND hi AND %5 ORDER BY time_ns,sequence,logical_frame,ordinal,variable_key")
            .arg(pairs.join(QLatin1Char(',')),QString::number(indexSpanNs),spanExpression,
                 QString::fromLatin1(selectColumns),filter.sql);
        return result;
    }

    QString orderedReadSql(const ReadRequest& request, const QString& condition) const
    {
        if (hasSegmentIndex_ || request.productionTime || !request.domains.isEmpty()) {
            return QStringLiteral("SELECT %1 FROM observation_row WHERE %2 "
                "ORDER BY %3,sequence,logical_frame,ordinal,variable_key")
                .arg(QString::fromLatin1(selectColumns), condition, timeOrder(request));
        }
        // On the old time-first index SQLite seeks the payload before testing
        // variable_key on a direct SELECT. Filter the covering index first,
        // then fetch exactly the matching rows by their WITHOUT ROWID key.
        static const QString payloadColumns = QStringLiteral("p.") +
            QString::fromLatin1(selectColumns).replace(QLatin1Char(','), QStringLiteral(",p."));
        return QStringLiteral("SELECT %1 FROM (SELECT time_ns,sequence,logical_frame,ordinal,variable_key "
            "FROM observation_row WHERE %2) k CROSS JOIN observation_row p "
            "USING(sequence,logical_frame,variable_key,ordinal) "
            "ORDER BY k.time_ns,k.sequence,k.logical_frame,k.ordinal,k.variable_key")
            .arg(payloadColumns, condition);
    }

    void appendCompact(std::span<const Observation> rows,const QElapsedTimer& timer)
    {
        const auto first=std::min_element(rows.begin(),rows.end(),[](const Observation& a,const Observation& b){
            return a.sequence<b.sequence;
        });
        // If the batch overlaps the last durable packet, compare immutable
        // identities before opening a write transaction. This also handles
        // a retry regrouped into a different batch after a process restart.
        QVector<Observation> newRows;
        if (first->sequence<=compactUpper_) {
            newRows=CompactObservationData::removeCommittedDuplicates(connection_->db,rows,compactUpper_);
            rows=std::span(newRows.constData(),size_t(newRows.size()));
        }
        if (rows.empty()) return;
        QElapsedTimer packing;
        packing.start();
        const auto blocks=CompactObservationData::pack(rows,compactStateVariables_);
        const auto packingNs=packing.nsecsElapsed();
        qint64 inserted=0,bytes=0,lastId=0;
        {
            QElapsedTimer priorityWait;
            priorityWait.start();
            const auto turn=writerPriority_.acquire();
            recordWriterWait(priorityWait.nsecsElapsed());
            executeTransaction([&] {
                inserted=bytes=0;
                CompactObservationData::write(connection_->db,blocks,inserted,bytes);
                auto id=HistorySql::sql(connection_->db,QStringLiteral("SELECT last_insert_rowid()"));
                if (!id.next()) storeFail(QStringLiteral("Missing compact observation row id"));
                lastId=id.value(0).toLongLong();
            });
        }
        for (const auto& block:blocks) compactUpper_=qMax(compactUpper_,block.lastSequence);
        recent_.record(lastId,blocks.size(),inserted,bytes);
        if (recent_.due()) sealOpenBlocks();
        QMutexLocker lock(&statsMutex_);
        stats_.observations+=inserted;
        stats_.bytes+=bytes;
        ++stats_.batches;
        stats_.writeNs+=timer.nsecsElapsed();
        stats_.summaryBuildNs+=packingNs;
    }

    ObservationLodReader* bucketSnapshot()
    {
        if (!initialized_ || writable_) return nullptr;
        if (!bucketReader_) {
            if (!QFileInfo::exists(observationLodSidecarPath(path_))) return nullptr;
            bucketReader_=std::make_unique<ObservationLodReader>(path_,session_,fingerprint_);
        }
        return bucketReader_.get();
    }

    void requireWritable() const
    {
        if (!writable_) storeFail(QStringLiteral("row observation store is read-only"));
        if (!initialized_) storeFail(QStringLiteral("row observation store is not initialized"));
    }

    void recordWriterWait(qint64 elapsedNs)
    {
        if (elapsedNs <= 0) return;
        QMutexLocker lock(&statsMutex_);
        stats_.writerWaitNs += elapsedNs;
    }

    void recordWriterLock(qint64 elapsedNs)
    {
        if (elapsedNs <= 0) return;
        QMutexLocker lock(&statsMutex_);
        stats_.writerLockNs += elapsedNs;
        stats_.maxWriterLockNs = qMax(stats_.maxWriterLockNs, elapsedNs);
    }

    template<class Operation>
    void executeTransaction(Operation&& operation,int retries=2,QSqlDatabase* target=nullptr)
    {
        QSqlDatabase& db = target ? *target : connection_->db;
        HistorySql::retryTransientLocks([&] {
            QElapsedTimer writerWait;
            writerWait.start();
            QSqlQuery begin(db);
            if (!begin.exec(QStringLiteral("BEGIN IMMEDIATE"))) {
                recordWriterWait(writerWait.nsecsElapsed());
                HistorySql::fail(begin.lastError(),begin,QStringLiteral("exec"),
                                  QStringLiteral("inactive"));
            }
            recordWriterWait(writerWait.nsecsElapsed());
            QElapsedTimer writerLock;
            writerLock.start();
            HistorySql::ScopedTransactionState transactionState(QStringLiteral("active"));
            try {
                operation();
                if (!db.commit())
                    HistorySql::fail(db.lastError(),db,QStringLiteral("COMMIT"),
                                      QStringLiteral("exec"),QStringLiteral("active"));
                recordWriterLock(writerLock.nsecsElapsed());
            } catch (...) {
                recordWriterLock(writerLock.nsecsElapsed());
                HistorySql::rollbackOrFail(db);
                throw;
            }
        }, [this] {
            QMutexLocker lock(&statsMutex_);
            ++stats_.busyRetryCount;
        },retries);
    }

    void writeMetadata(QSqlDatabase& db, const QString& key, const QString& value)
    {
        QSqlQuery query(db);
        HistorySql::prepare(query,QStringLiteral("INSERT INTO observation_metadata(key,value) VALUES(?,?)"));
        query.addBindValue(key);
        query.addBindValue(value);
        HistorySql::exec(query);
    }

    void insertVariables(QSqlDatabase& db, const QVector<Variable>& values)
    {
        QSqlQuery insert(db);
        HistorySql::prepare(insert,QStringLiteral(
            "INSERT OR IGNORE INTO variable_dictionary(variable_key,id,name,unit,type,bit_width,state,enums_json) "
            "VALUES(?,?,?,?,?,?,?,?)"));
        for (const Variable& variable : values) {
            insert.bindValue(0, variable.key);
            insert.bindValue(1, variable.id);
            insert.bindValue(2, variable.name.isNull() ? QStringLiteral("") : variable.name);
            insert.bindValue(3, variable.unit.isNull() ? QStringLiteral("") : variable.unit);
            insert.bindValue(4, int(variable.type));
            insert.bindValue(5, variable.bitWidth);
            insert.bindValue(6, int(variable.state));
            insert.bindValue(7, enumJson(variable));
            HistorySql::exec(insert);
            insert.finish();
        }
        for (const Variable& variable : values) {
            QSqlQuery existing(db);
            HistorySql::prepare(existing,QStringLiteral(
                "SELECT variable_key,id,name,unit,type,bit_width,state,enums_json "
                "FROM variable_dictionary WHERE variable_key=?"));
            existing.addBindValue(variable.key);
            HistorySql::exec(existing);
            const bool found=existing.next();
            checkQuery(existing);
            if (!found || !sameVariable(variable, variableFromQuery(existing)))
                storeFail(QStringLiteral("variable dictionary changed within a row-store session"));
        }
    }

    void insertDomains(QSqlDatabase& db, const QVector<Domain>& values)
    {
        QSqlQuery insert(db);
        HistorySql::prepare(insert,QStringLiteral(
            "INSERT OR IGNORE INTO domain_dictionary(domain_key,source,channel,clock,segment) "
            "VALUES(?,?,?,?,?)"));
        for (const Domain& domain : values) {
            insert.bindValue(0, domain.key);
            insert.bindValue(1, domain.source);
            insert.bindValue(2, domain.channel);
            insert.bindValue(3, domain.clock);
            insert.bindValue(4, segmentBlob(domain.segment));
            if (!insert.exec()) HistorySql::fail(insert.lastError());
            insert.finish();
        }
        for (const Domain& domain : values) {
            QSqlQuery existing(db);
            HistorySql::prepare(existing,QStringLiteral(
                "SELECT domain_key,source,channel,clock,segment FROM domain_dictionary WHERE domain_key=?"));
            existing.addBindValue(domain.key);
            HistorySql::exec(existing);
            const bool found=existing.next();
            checkQuery(existing);
            if (!found || !sameDomain(domain, domainFromQuery(existing)))
                storeFail(QStringLiteral("domain dictionary changed within a row-store session"));
        }
    }

    qint64 internDomainOnce(const Domain& identity)
    {
        QSqlDatabase& db = connection_->db;
        QSqlQuery find(db);
        HistorySql::prepare(find,QStringLiteral(
            "SELECT domain_key FROM domain_dictionary WHERE source=? AND channel=? AND clock=? AND segment=?"));
        find.addBindValue(identity.source);
        find.addBindValue(identity.channel);
        find.addBindValue(identity.clock);
        find.addBindValue(segmentBlob(identity.segment));
        HistorySql::exec(find);
        if (find.next()) return find.value(0).toLongLong();
        checkQuery(find);
        QSqlQuery maximum(db);
        if (!maximum.exec(QStringLiteral("SELECT COALESCE(MAX(domain_key),0)+1 FROM domain_dictionary")))
            HistorySql::fail(maximum.lastError());
        if (!maximum.next()) storeFail(QStringLiteral("cannot allocate domain key"));
        const qint64 key = maximum.value(0).toLongLong();
        QSqlQuery insert(db);
        HistorySql::prepare(insert,QStringLiteral(
            "INSERT INTO domain_dictionary(domain_key,source,channel,clock,segment) VALUES(?,?,?,?,?)"));
        insert.addBindValue(key);
        insert.addBindValue(identity.source);
        insert.addBindValue(identity.channel);
        insert.addBindValue(identity.clock);
        insert.addBindValue(segmentBlob(identity.segment));
        HistorySql::exec(insert);
        return key;
    }

    void insertRows(std::span<const Observation> rows, qint64* inserted)
    {
        QSqlDatabase& db = connection_->db;
        const QString sql = QStringLiteral(
            "INSERT INTO observation_row(" )
            + QString::fromLatin1(selectColumns)
            + QStringLiteral(") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                             "ON CONFLICT(sequence,logical_frame,variable_key,ordinal) DO NOTHING");
        if (native_ && native_->canExecute()) {
            if (rows.size() > size_t((std::numeric_limits<int>::max)()))
                storeFail(QStringLiteral("append chunk exceeds SQLite row-batch API capacity"));
            RowBatchContext context{rows, {}, {}};
            const QByteArray statement = sql.toUtf8();
            const char* error = nullptr;
            int64_t nativeInserted = 0;
            const int result = native_->execute()(native_->database(), statement.constData(),
                int(rows.size()), 16, &fetchNativeObservation, &context,
                &nativeInserted, &error);
            if (result != 0) {
                HistorySql::failNative(error?QString::fromUtf8(error)
                    :QStringLiteral("native observation row batch failed"),result,db,
                    sql,QStringLiteral("step"),QStringLiteral("active"));
            }
            *inserted += nativeInserted;
            return;
        }

        QSqlQuery query(db);
        HistorySql::prepare(query,sql);
        for (const Observation& row : rows) {
            query.bindValue(0, row.variable);
            query.bindValue(1, row.timeNs);
            query.bindValue(2, row.receiveNs);
            query.bindValue(3, row.sequence);
            query.bindValue(4, row.logical);
            query.bindValue(5, row.ordinal);
            query.bindValue(6, row.productionNs ? QVariant(*row.productionNs) : QVariant{});
            query.bindValue(7, row.domain);
            query.bindValue(8, int(row.raw.kind));
            query.bindValue(9, bitsBlob(row.raw.bits));
            query.bindValue(10, row.raw.array);
            query.bindValue(11, int(row.engineering.kind));
            query.bindValue(12, bitsBlob(row.engineering.bits));
            query.bindValue(13, row.engineering.array);
            query.bindValue(14, int(row.quality));
            query.bindValue(15, int(row.applicability));
            if (!query.exec()) HistorySql::fail(query.lastError());
            if (query.numRowsAffected() > 0) *inserted += query.numRowsAffected();
            query.finish();
        }
    }

    void validateCoverage(Range range, qint64 committedRawUpper) const
    {
        if (range.first < 1 || range.last < range.first || range.last > committedRawUpper)
            storeFail(QStringLiteral("coverage exceeds committed raw sequence"));
    }

    void mergeCoverage(const QString& table, qint64 variable, Range addition)
    {
        QSqlDatabase& db = connection_->db;
        const QString variableClause = table == QStringLiteral("variable_coverage")
            ? QStringLiteral("variable_key=? AND ") : QString{};
        // Stored intervals are disjoint and coalesced. An append after a gap
        // must not scan every older interval whose start is below the new one.
        QSqlQuery previous(db);
        HistorySql::prepare(previous,QStringLiteral("SELECT first_sequence,last_sequence FROM %1 "
            "WHERE %2first_sequence<=? ORDER BY first_sequence DESC LIMIT 1")
            .arg(table, variableClause));
        const auto atOrBefore = [&](qint64 sequence) -> std::optional<Range> {
            int index = 0;
            if (!variableClause.isEmpty()) previous.bindValue(index++, variable);
            previous.bindValue(index, sequence);
            HistorySql::exec(previous);
            std::optional<Range> result;
            if (previous.next()) result = Range{previous.value(0).toLongLong(),
                                                previous.value(1).toLongLong()};
            checkQuery(previous);
            previous.finish();
            return result;
        };

        const qint64 right = addition.last == (std::numeric_limits<qint64>::max)()
            ? addition.last : addition.last + 1;
        const auto last = atOrBefore(right);
        if (last && last->last >= addition.first - 1) {
            if (last->first <= addition.first && last->last >= addition.last) return;
            const auto first = last->first <= addition.first ? last : atOrBefore(addition.first);
            if (first && first->last >= addition.first - 1) addition.first = first->first;
            addition.last = qMax(addition.last, last->last);
            QSqlQuery remove(db);
            HistorySql::prepare(remove,QStringLiteral("DELETE FROM %1 WHERE %2first_sequence BETWEEN ? AND ?")
                               .arg(table, variableClause));
            if (!variableClause.isEmpty()) remove.addBindValue(variable);
            remove.addBindValue(addition.first);
            remove.addBindValue(last->first);
            HistorySql::exec(remove);
        }
        QSqlQuery insert(db);
        if (!variableClause.isEmpty()) {
            HistorySql::prepare(insert,QStringLiteral(
                "INSERT INTO variable_coverage(variable_key,first_sequence,last_sequence) VALUES(?,?,?)"));
            insert.addBindValue(variable);
        } else {
            HistorySql::prepare(insert,QStringLiteral(
                "INSERT INTO global_coverage(first_sequence,last_sequence) VALUES(?,?)"));
        }
        insert.addBindValue(addition.first);
        insert.addBindValue(addition.last);
        HistorySql::exec(insert);
    }

    // A writable store owns the cross-process lease for the full lifetime of
    // its SQLite connection. Declare the lease before the connection so C++
    // destroys the connection first and releases the lease last.
    std::unique_ptr<QLockFile> writerFileLock_;
    std::unique_ptr<HistorySql::Connection> connection_;
    std::unique_ptr<NativeRowApi> native_;
    std::unique_ptr<ObservationLodReader> bucketReader_;
    QString path_, session_, fingerprint_;
    bool writable_ = false;
    bool initialized_ = false;
    bool rejectionTableReady_ = false;
    bool hasSegmentIndex_ = false;
    HistorySql::RecordingWriterPriority writerPriority_;
    mutable QMutex statsMutex_;
    bool compact_=false;
    bool sharded_=false;
    int rotationBatches_=0;
    std::unique_ptr<ObservationShards> shards_;
    std::shared_ptr<ShardSnapshot> snapshot_;
    qint64 compactUpper_=0;
    CompactObservationData::RecentBlocks recent_;
    QSet<qint64> compactStateVariables_;
    WriteStats stats_;
    ObservationReadStats readStats_;
    ObservationWalCheckpointStats walStats_;
};

std::unique_ptr<ObservationStore> openRowSQLite(const QString& path, bool writable)
{
    return std::make_unique<RowSQLiteObservationStore>(path, writable);
}

std::unique_ptr<ObservationStore> createShardedObservationStore(const QString& path,int rotationBatches)
{
    return std::make_unique<RowSQLiteObservationStore>(path,true,true,qMax(1,rotationBatches));
}

std::unique_ptr<ObservationStore> createCompactObservationStore(const QString& path)
{
    if (QFileInfo::exists(path)) {
        HistorySql::Connection existing(path,true);
        if (!tableExists(existing.db,QStringLiteral("observation_metadata")) ||
            metadataValue(existing.db,QStringLiteral("store_schema"))!=QString::number(CompactObservationData::schemaVersion))
            storeFail(QStringLiteral("cannot use a previous observation format as a compact recording destination"));
    }
    return std::make_unique<RowSQLiteObservationStore>(path,true,true);
}

std::unique_ptr<ObservationStore> openExistingRowSQLite(
    const QString& path, const QString& session, const QString& fingerprint)
{
    if (!QFileInfo::exists(path)) return {};
    auto result = std::make_unique<RowSQLiteObservationStore>(path, false);
    if (!result->matchesRecording(session, fingerprint)) return {};
    result->initialize(session, fingerprint, {}, {});
    return result;
}

} // namespace VtmHistory
