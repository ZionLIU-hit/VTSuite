#include "TdmHistory.h"
#include "OracleConnection.h"
#include <QDateTime>
#include <QMap>
#include <QSet>
#include <QSettings>
#include <QSqlError>
#include <QSqlRecord>
#include <tuple>
#include <QtEndian>
#include <algorithm>
#include <bit>
#include <cmath>
#include <limits>
#include <memory>
#include <queue>
#include <stdexcept>
#include <vector>

namespace VtmOracle::TdmHistory {
namespace {
thread_local std::optional<QTimeZone> requestArchiveZone;
using Sample = HistoryIndexedResult::TypedSample;
constexpr qint64 ticksPerDay = 864000000000LL; // .NET ticks of 100 ns
constexpr qint64 nsPerMs = 1000000;
constexpr int samplePageSize = 128;
const QDate epoch2000(2000, 1, 1);
const QDate epochNet(1, 1, 1);

[[noreturn]] void fail(const QString& detail) {
    throw std::runtime_error(("TDM Oracle: " + detail).toUtf8().constData());
}

QSqlQuery read(QSqlDatabase& db, const QString& statement, const QVariantList& values = {}) {
    QSqlQuery q(db);
    q.setForwardOnly(true);
    if (!q.prepare(statement)) fail(q.lastError().text());
    for (const auto& value : values) {
        if (value.metaType().id() == QMetaType::LongLong)
            q.addBindValue(QString::number(value.toLongLong()));
        else
            q.addBindValue(value);
    }
    if (!q.exec()) fail(q.lastError().text());
    return q;
}

bool next(QSqlQuery& q) {
    if (q.next()) return true;
    if (q.lastError().isValid()) fail(q.lastError().text());
    return false;
}

qint64 taskId(const QString& session) {
    bool ok = false;
    const qint64 id = session.mid(4).toLongLong(&ok);
    if (!ok || id <= 0 || session != "tdm:" + QString::number(id)) fail("invalid task reference");
    return id;
}

qint64 packSequence(qint64 group, qint64 ordinal) {
    if (group < 0 || group > std::numeric_limits<qint32>::max() ||
        ordinal < 0 || ordinal > std::numeric_limits<quint32>::max()) fail("invalid group/sample index");
    return (group << 32) | ordinal;
}

qint64 dateNs(const QDate& date, qint64 nsOfDay, const QTimeZone& zone) {
    if (nsOfDay < 0 || nsOfDay >= 86400000000000LL) fail("invalid archived time of day");
    const QDateTime dateTime(date, QTime::fromMSecsSinceStartOfDay(int(nsOfDay / nsPerMs)), zone);
    if (!dateTime.isValid()) fail("invalid archived timestamp");
    const qint64 ms = dateTime.toMSecsSinceEpoch();
    const qint64 fraction = nsOfDay % nsPerMs;
    if (ms < std::numeric_limits<qint64>::min() / nsPerMs ||
        ms > (std::numeric_limits<qint64>::max() - fraction) / nsPerMs) fail("timestamp outside VTM range");
    return ms * nsPerMs + fraction;
}

qint64 catalogNs(const QVariant& value, int width, const QTimeZone& zone) {
    if (width == 7) {
        const double days = value.toDouble();
        if (!std::isfinite(days) || days < 1 || days >= 65537) fail("invalid TDM day count");
        const int day = int(days);
        const qint64 count = std::llround((days - day) * 864000000.);
        if (count == 864000000) return dateNs(epoch2000.addDays(day), 0, zone);
        return dateNs(epoch2000.addDays(day - 1), count * 100000, zone);
    }
    if (width != 8) fail("unsupported TS_TIME_FLAG_LENG");
    bool ok;
    const auto ticks = value.toString().toLongLong(&ok);
    if (!ok || ticks <= 0) fail("invalid TDM ticks");
    return dateNs(epochNet.addDays(ticks / ticksPerDay), (ticks % ticksPerDay) * 100, zone);
}

QVariant databaseTime(qint64 ns, int width, const QTimeZone& zone) {
    auto ms = ns / nsPerMs;
    auto remainder = ns % nsPerMs;
    if (remainder < 0) { --ms; remainder += nsPerMs; }
    const auto dateTime = QDateTime::fromMSecsSinceEpoch(ms, zone);
    const qint64 dayNs = dateTime.time().msecsSinceStartOfDay() * nsPerMs + remainder;
    if (width == 7) return epoch2000.daysTo(dateTime.date()) + 1 + dayNs / 86400000000000.;
    if (width != 8) fail("unsupported TS_TIME_FLAG_LENG");
    return epochNet.daysTo(dateTime.date()) * ticksPerDay + dayNs / 100;
}

// TDM passes block boundaries through System.Double (and legacy writers
// sometimes through DateTime.Millisecond). Keep the coarse block selection
// inclusive; sample timestamps are filtered exactly after reading the BLOB.
qint64 searchEdge(qint64 ns, bool upper) {
    return upper ? std::min(ns, std::numeric_limits<qint64>::max() - nsPerMs) + nsPerMs
                 : std::max(ns, std::numeric_limits<qint64>::min() + nsPerMs) - nsPerMs;
}

struct Field {
    qint64 group, channel;
    QString id, name, groupName, dbType, unit;
    int width, rawStart, rawLength, lowBit, highBit, storageMode;
    int bitWidth() const { return rawLength ? highBit - lowBit + 1 : width * 8; }
};

QVector<Field> fields(QSqlDatabase& db, const QString& session) {
    auto q = read(db, "SELECT c.gc_gro_id,c.gc_cha_id,c.gc_cha_name,g.tg_group_name,"
                      "d.dt_name,d.dt_length,c.gc_sour_st_index,c.gc_sour_length,c.gc_note,"
                      "c.gc_start_bit,c.gc_end_bit,c.gc_m "
                      "FROM t_group_channel c LEFT JOIN t_data_type d ON d.dt_id=c.gc_cha_type "
                      "JOIN t_task_group g ON g.tg_task_id=c.gc_task_id AND g.tg_group_id=c.gc_gro_id "
                      "WHERE c.gc_task_id=? ORDER BY c.gc_gro_id,c.gc_cha_id", {taskId(session)});
    QVector<Field> list;
    while (next(q)) {
        // Forward-only ODBC cursors may only read columns in SELECT order.
        QVariantList row;
        for (int i = 0; i != 12; ++i) row.append(q.value(i));
        auto group = row[0].toLongLong(), channel = row[1].toLongLong();
        const int mode = row[11].toInt(); // 0 both, 1 decoded only, 2 raw only
        if (mode < 0 || mode > 2) fail("invalid GC_M storage mode");
        const int rawBytes = mode == 1 ? 0 : row[7].toInt();
        if (rawBytes < 0 || rawBytes > std::numeric_limits<int>::max() / 8) fail("invalid channel raw width");
        const int a = row[9].isNull() ? 0 : row[9].toInt();
        const int b = row[10].isNull() ? rawBytes * 8 - 1 : row[10].toInt();
        if (rawBytes && (std::min(a,b) < 0 || std::max(a,b) >= rawBytes * 8)) fail("invalid channel bit range");
        list.append({group, channel, session + ":" + QString::number(group) + ":" + QString::number(channel),
                     row[2].toString(), row[3].toString(), row[4].toString().trimmed().toLower(),
                     row[8].toString(), row[5].toInt(), row[6].toInt(), rawBytes,
                     std::min(a,b), std::max(a,b), mode});
    }
    return list;
}

QString displayType(const QString& name) {
    if (name == "double") return "Float64";
    if (name == "float") return "Float32";
    if (name.startsWith("uint")) return "UInt" + name.mid(4);
    if (name.startsWith("int")) return "Int" + name.mid(3);
    return name;
}

void decodeValue(const Field& field, const char* data, Sample& sample) {
    const auto type = field.dbType;
    if (type == "double" && field.width == 8)
        sample.engineeringValue = std::bit_cast<double>(qFromLittleEndian<quint64>(data));
    else if (type == "float" && field.width == 4)
        sample.engineeringValue = std::bit_cast<float>(qFromLittleEndian<quint32>(data));
    else {
        quint64 bits;
        switch (field.width) {
        case 1: bits = static_cast<quint8>(data[0]); break;
        case 2: bits = qFromLittleEndian<quint16>(data); break;
        case 4: bits = qFromLittleEndian<quint32>(data); break;
        case 8: bits = qFromLittleEndian<quint64>(data); break;
        default: fail("invalid TDM numeric type width");
        }
        const auto suffix = QString::number(field.width * 8);
        if (type == "uint" + suffix) {
            sample.engineeringValue = double(bits);
            sample.engineeringText = QString::number(bits);
        } else if (type == "int" + suffix) {
            const int shift = 64 - field.width * 8;
            const qint64 signedValue = std::bit_cast<qint64>(bits << shift) >> shift;
            sample.engineeringValue = double(signedValue);
            sample.engineeringText = QString::number(signedValue);
        } else fail("unsupported archived data type " + type);
    }
    sample.numericValid = std::isfinite(sample.engineeringValue);
    sample.quality = sample.numericValid ? DataQuality::Valid : DataQuality::Invalid;
    if (sample.numericValid && sample.engineeringText.isEmpty())
        sample.engineeringText = QString::number(sample.engineeringValue, 'g', 17);
}

// SQL RAW values fit 2000 bytes on older Oracle installations. No unbounded
// output BLOBs are bound through the ODBC driver's fixed-size OUT buffers.
QByteArray blobSlice(QSqlDatabase& db, const QString& rid, const QString& column,
                     qint64 oneBasedOffset, qint64 size, const std::atomic_bool* cancel = nullptr) {
    QByteArray output;
    if (size < 0 || oneBasedOffset <= 0) fail("invalid LOB slice");
    if (size == 0) return output;
    // Return the ordered RAW pieces via a single cursor rather than making a
    // network round trip for every two kilobytes of an archived packet page.
    auto q = read(db, "SELECT RAWTOHEX(DBMS_LOB.SUBSTR(b." + column +
                      ",LEAST(2000,?-k.idx*2000),?+k.idx*2000)) "
                      "FROM t_data_source b CROSS JOIN "
                      "(SELECT LEVEL-1 idx FROM dual CONNECT BY LEVEL<=?) k "
                      "WHERE b.ROWID=CHARTOROWID(?) ORDER BY k.idx",
                  {size, oneBasedOffset, (size - 1) / 2000 + 1, rid});
    while (next(q)) {
        if (cancel && cancel->load()) fail("query canceled");
        const int bytes = int(std::min<qint64>(2000, size - output.size()));
        output += decodeLobHex(q.value(0).toString(),bytes);
    }
    if (output.size() != size) fail("archived BLOB disappeared");
    return output;
}

struct DecodedPage { QByteArray times, values; };
DecodedPage l3Page(QSqlDatabase& db, qint64 task, const Field& field, qint64 first,
                   int count, int timeWidth) {
    QSqlQuery q(db);
    if (!q.prepare("DECLARE t BLOB; v BLOB; over_flag NUMBER; BEGIN "
                   "p_get_channel_l3_xcp(?,?,?,?,over_flag,t,v); "
                   "? := RAWTOHEX(DBMS_LOB.SUBSTR(t,?,1)); "
                   "? := RAWTOHEX(DBMS_LOB.SUBSTR(v,?,1)); "
                   "IF DBMS_LOB.ISTEMPORARY(t)=1 THEN DBMS_LOB.FREETEMPORARY(t); END IF; "
                   "IF DBMS_LOB.ISTEMPORARY(v)=1 THEN DBMS_LOB.FREETEMPORARY(v); END IF; END;")) fail(q.lastError().text());
    q.addBindValue(QString::number(task));
    q.addBindValue(QString::number(field.channel));
    q.addBindValue(QString::number(first));
    q.addBindValue(count);
    // QODBC 6.11 passes the bound string size as SQLBindParameter's byte
    // capacity, including the terminating SQLTCHAR written by the driver.
    q.addBindValue(QString(count * timeWidth * 2 + 1, ' '), QSql::Out);
    q.addBindValue(count * timeWidth);
    q.addBindValue(QString(count * field.width * 2 + 1, ' '), QSql::Out);
    q.addBindValue(count * field.width);
    if (!q.exec()) fail(q.lastError().text());
    return {decodeLobHex(q.boundValue(4).toString(),count * timeWidth),
            decodeLobHex(q.boundValue(6).toString(),count * field.width)};
}

struct GroupStream {
    QSqlDatabase& db;
    QString session;
    qint64 task, upper;
    int timeWidth;
    const QTimeZone& zone;
    QVector<Field> columns;
    QSqlQuery blocks;
    QString rid;
    qint64 first = 0, rawRows = 0, capacity = 0, rawStride = 0, offset = 0;
    qint64 blobBytes = 0, storedRows = 0;
    QVector<Sample> page;
    qsizetype position = 0;

    bool advancePage(qint64 from, qint64 to, const std::atomic_bool& cancel) {
        while (!cancel.load()) {
            if (offset >= rawRows) {
                if (!next(blocks)) return false;
                rid = blocks.value(0).toString();
                first = blocks.value(1).toLongLong();
                rawRows = blocks.value(2).toLongLong();
                capacity = blocks.value(3).toLongLong();
                rawStride = blocks.value(4).toLongLong();
                blobBytes = blocks.value(5).toLongLong();
                if (first <= 0 || rawRows <= 0) fail("invalid TDM block header");
                storedRows = rawRows;
                rawRows = std::min(rawRows, upper - first + 1);
                offset = 0;
                if (!rawRows) continue;
            }
            int n = int(std::min<qint64>(rawRows - offset, samplePageSize));
            // Bound packet-page buffers even when each packed parameter row is large.
            if (rawStride) n = int(std::min<qint64>(n, std::max<qint64>(1, 64 * 1024 / rawStride)));
            const Slot slot = locateSlot(storedRows, capacity, timeWidth, rawStride, blobBytes, offset);
            const auto stamps = blobSlice(db, rid, "ds_sour_lob", slot.timestampOffset, qint64(n) * timeWidth, &cancel);
            bool inRange = false;
            QVector<std::optional<qint64>> time;
            for (int i = 0; i < n; ++i) {
                auto t = timeNs(QByteArrayView(stamps).sliced(i * timeWidth, timeWidth), zone);
                if (t && *t >= from && *t <= to) inRange = true;
                time.append(t);
            }
            if (!inRange) { offset += n; continue; }

            const qint64 rawBase = slot.payloadOffset;
            // Select a narrow span for single-sample pages. Do not fetch unused
            // bytes outside the selected fields at either edge of a page.
            qint64 lo = rawStride, hi = 0;
            for (const Field& c : columns) if (c.rawLength > 0) {
                const qint64 start = c.rawStart - 1LL;
                if (start < 0 || start + c.rawLength > rawStride) fail("invalid channel raw slice");
                lo = std::min(lo, start);
                hi = std::max(hi, start + c.rawLength);
            }
            QByteArray raw;
            if (hi > lo)
                raw = blobSlice(db, rid, "ds_sour_lob", rawBase + lo, (n - 1) * rawStride + hi - lo, &cancel);
            page.clear();
            for (const auto& c : columns) {
                if (cancel.load()) return false;
                DecodedPage decoded;
                if (c.storageMode != 2) {
                    if (c.width < 1 || c.width > 8) fail("unsupported TDM type width");
                    decoded = l3Page(db, task, c, first + offset, n, timeWidth);
                    if (decoded.times != stamps) fail("L3 and raw timestamps differ; verify archive offsets");
                }
                for (int i = 0; i < n; ++i) {
                    if (!time[i] || *time[i] < from || *time[i] > to) continue;
                    Sample s;
                    s.session = s.recordFile = session;
                    s.source = "TDM";
                    s.channel = QString::number(c.group);
                    s.clockDomain = "receive";
                    s.sequence = packSequence(c.group, first + offset + i);
                    s.timeNs = s.receiveNs = *time[i];
                    s.telemetryId = c.id;
                    s.bitWidth = c.bitWidth();
                    if (c.rawLength > 0) decodeRaw(raw.mid(i * rawStride + c.rawStart - 1 - lo, c.rawLength), c.lowBit, c.highBit, s);
                    if (c.storageMode != 2) decodeValue(c, decoded.values.constData() + i * c.width, s);
                    else s.quality = s.sourceBytes.isEmpty() ? DataQuality::Invalid : DataQuality::Valid;
                    page.push_back(std::move(s));
                }
            }
            offset += n;
            std::sort(page.begin(), page.end(), [](const Sample& a, const Sample& b) {
                return std::tie(a.timeNs, a.sequence, a.telemetryId) < std::tie(b.timeNs, b.sequence, b.telemetryId);
            });
            position = 0;
            if (!page.isEmpty()) return true;
        }
        return false;
    }
};
} // namespace

QByteArray decodeLobHex(QStringView value, qsizetype expectedBytes) {
    // fromHex silently accepts nonhex characters and pads an odd leading
    // nibble, so checking the decoded byte count alone can accept corrupt data.
    value = value.trimmed();
    if (value.endsWith(QChar::Null)) value.chop(1);
    if (expectedBytes < 0 || value.size() % 2 || value.size() / 2 != expectedBytes)
        fail(QStringLiteral("归档 BLOB 的实际返回长度不完整，请核对 ODBC 驱动与 TDM 存储过程版本。"));
    for (const QChar ch : value) {
        const auto c = ch.unicode();
        if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f')))
            fail(QStringLiteral("归档 BLOB 返回了无效的十六进制内容。"));
    }
    return QByteArray::fromHex(value.toLatin1());
}

ScopedArchiveZone::ScopedArchiveZone(const QTimeZone& zone)
    : previous_(requestArchiveZone)
{
    requestArchiveZone = zone;
}

ScopedArchiveZone::~ScopedArchiveZone()
{
    requestArchiveZone = previous_;
}

QTimeZone archiveZone() {
    if (requestArchiveZone) return *requestArchiveZone;
    QByteArray id = qgetenv("VTM_TDM_TIME_ZONE").trimmed();
    if (id.isEmpty()) {
        QSettings settings(QSettings::defaultFormat(), QSettings::UserScope,
                           QStringLiteral("VTMonitor"), QStringLiteral("VTMonitor_0.3"));
        id = settings.value("oracle/tdmTimeZone").toString().trimmed().toUtf8();
    }
    const auto zone = id.isEmpty() ? QTimeZone::systemTimeZone() : QTimeZone(id);
    if (!zone.isValid()) fail(QStringLiteral("归档时区无效：%1").arg(QString::fromUtf8(id)));
    return zone;
}

Slot locateSlot(qint64 rows, qint64 capacity, int stampWidth, qint64 stride,
                qint64 blobBytes, qint64 index) {
    if (rows < 1 || capacity < rows || capacity > std::numeric_limits<qint32>::max()
        || (stampWidth != 7 && stampWidth != 8)
        || stride < 0 || stride > std::numeric_limits<qint32>::max()
        || index < 0 || index >= rows)
        fail(QStringLiteral("归档块头或样本索引无效，请核对原码与整包槽宽。"));
    const qint64 rowBytes = stampWidth + stride;
    qint64 slotCount = capacity;
    if (blobBytes != capacity * rowBytes) {
        if (blobBytes != rows * rowBytes) fail(QStringLiteral("归档块长度与有效条数、容量和槽宽均不匹配。"));
        slotCount = rows;
    }
    return {index * stampWidth + 1, slotCount * stampWidth + index * stride + 1};
}

void decodeRaw(QByteArray bytes, int lowBit, int highBit, Sample& sample) {
    if (lowBit < 0 || highBit < lowBit || highBit / 8 >= bytes.size())
        fail("invalid raw bit range");
    sample.sourceBytes = std::move(bytes);
    const int width = highBit - lowBit + 1;
    sample.runtimeRawBitWidth = width;
    sample.runtimeRawSigned = false;
    if (width % 8 == 0 && lowBit % 8 == 0) {
        // Preserve TDM's displayed wire code and its byte order.
        sample.rawHex = QString::fromLatin1(sample.sourceBytes.mid(lowBit / 8, width / 8).toHex().toUpper());
        sample.rawValue = "0x" + sample.rawHex;
    } else {
        // Common.combineByteArrayToStr numbers bits from the LSB of the first byte.
        QString bits;
        bits.reserve(width);
        for (int bit = highBit; bit >= lowBit; --bit)
            bits += (quint8(sample.sourceBytes[bit / 8]) & (1u << (bit % 8))) ? '1' : '0';
        sample.rawValue = "0b" + bits;
        const auto padded = bits.rightJustified(((width - 1) / 4 + 1) * qsizetype(4), '0');
        sample.rawHex.clear();
        for (qsizetype i = 0; i < padded.size(); i += 4)
            sample.rawHex += QLatin1Char("0123456789ABCDEF"[QStringView(padded).mid(i, 4).toInt(nullptr, 2)]);
    }
    if (width <= 64) {
        sample.typedRaw = VtmHistory::Value::unsignedInteger(sample.rawHex.toULongLong(nullptr, 16));
    } else {
        // A longer code stays an exact byte sequence, without a scalar interpretation.
        sample.typedRaw.reset();
    }
}

std::optional<qint64> timeNs(QByteArrayView stamp, const QTimeZone& zone) {
    if (stamp.size() == 7) {
        if (quint8(stamp[6]) == 0xff || quint8(stamp[6]) == 0x80) return {};
        const auto day = qFromLittleEndian<quint16>(stamp.data());
        if (!day) fail("invalid one-based day");
        return dateNs(epoch2000.addDays(day - 1),
                      qint64(qFromLittleEndian<qint32>(stamp.data()+2)) * 100000, zone);
    }
    if (stamp.size() == 8) {
        const auto ticks = qFromLittleEndian<qint64>(stamp.data());
        if (!ticks) return {};
        if (ticks < 0) fail("invalid .NET timestamp");
        return dateNs(epochNet.addDays(ticks / ticksPerDay), ticks % ticksPerDay * 100, zone);
    }
    fail("unsupported timestamp length");
}

QJsonArray tasks() {
    OracleConnection connection(false);
    const auto zone = archiveZone();
    auto q = read(connection.db(), "SELECT t.ts_id,t.ts_name,t.ts_exp_id,t.ts_time_flag_leng,"
                                   "TO_CHAR(r.first_time,'TM9','NLS_NUMERIC_CHARACTERS=''.,'''),"
                                   "TO_CHAR(r.last_time,'TM9','NLS_NUMERIC_CHARACTERS=''.,''') FROM t_task t LEFT JOIN "
                                   "(SELECT ds_task_id,MIN(ds_beg_date) first_time,MAX(ds_end_date) last_time "
                                   "FROM t_data_source WHERE ds_sour_con>0 AND ds_beg_date>0 AND ds_end_date>0 "
                                   "GROUP BY ds_task_id) r ON r.ds_task_id=t.ts_id "
                                   "ORDER BY t.ts_id DESC");
    QJsonArray list;
    while (next(q)) {
        QJsonObject obj{{"session","tdm:" + q.value(0).toString()}, {"name",q.value(1).toString()},
                        {"stage_id",q.value(2).toString()}};
        if (!q.value(4).isNull() && !q.value(5).isNull()) {
            const int width = q.value(3).toInt();
            if (width == 7 || width == 8) {
                obj.insert("start_ns", QString::number(catalogNs(q.value(4), width, zone)));
                obj.insert("end_ns", QString::number(catalogNs(q.value(5), width, zone)));
            }
        }
        list.append(obj);
    }
    return list;
}

QJsonArray variables(const QString& session) {
    OracleConnection connection(false);
    QJsonArray list;
    for (const auto& c : fields(connection.db(), session))
        list.append(QJsonObject{{"id",c.id},{"name",c.name},{"group",c.groupName},
                                {"group_id",QString::number(c.group)},
                                {"data_type",c.storageMode == 2 ? QStringLiteral("BitField") : displayType(c.dbType)},
                                {"bit_width",c.bitWidth()},{"has_stored_raw",c.rawLength > 0},{"unit",c.unit}});
    return list;
}

QJsonArray bounds(const QString& session, qint64 fromNs, qint64 toNs) {
    OracleConnection connection(false);
    const qint64 task = taskId(session);
    auto time = read(connection.db(), "SELECT ts_time_flag_leng FROM t_task WHERE ts_id=?", {task});
    if (!next(time)) fail("trial not found: " + session);
    const int width = time.value(0).toInt();
    const auto zone = archiveZone();
    auto q = read(connection.db(), "SELECT ds_group_id,MAX(ds_l3_p_s+ds_sour_con-1) FROM t_data_source "
                                   "WHERE ds_task_id=? AND ds_end_date>=? AND ds_beg_date<=? AND ds_sour_con>0 "
                                   "GROUP BY ds_group_id", {task, databaseTime(searchEdge(fromNs,false),width,zone),
                                                           databaseTime(searchEdge(toNs,true),width,zone)});
    QJsonObject limits;
    qint64 upper = 0;
    while (next(q)) {
        const auto group = q.value(0).toLongLong(), ordinal = q.value(1).toLongLong();
        limits.insert(QString::number(group),QString::number(ordinal));
        upper = std::max(upper,packSequence(group,ordinal));
    }
    if (limits.isEmpty()) return {};
    return {QJsonObject{{"session",session},{"file",session},{"record_file",session},
                        {"from_ns",QString::number(fromNs)},{"to_ns",QString::number(toNs)},
                        {"upper_sequence",QString::number(upper)},{"group_uppers",limits},{"stamp_bytes",width},
                        {"time_zone",QString::fromLatin1(zone.id())}}};
}

void forEachSample(const QJsonArray& frozen, const QStringList& ids, qint64 fromNs, qint64 toNs,
                   const std::atomic_bool& cancel, const std::function<bool(const Sample&)>& visitor) {
    if (frozen.isEmpty() || cancel.load()) return;
    if (frozen.size() != 1) fail("choose a single TDM trial per query");
    const auto bound = frozen.first().toObject();
    const auto session = bound.value("session").toString();
    const auto task = taskId(session);
    const auto limits = bound.value("group_uppers").toObject();
    const int width = bound.value("stamp_bytes").toInt();
    const QTimeZone zone(bound.value("time_zone").toString().toLatin1());
    if (!zone.isValid()) fail("invalid query time zone");
    OracleConnection connection(false);
    const auto selected = QSet<QString>(ids.cbegin(), ids.cend());
    QMap<qint64,QVector<Field>> groups;
    QSet<QString> available;
    for (const auto& c : fields(connection.db(), session)) {
        available.insert(c.id);
        if ((selected.isEmpty() || selected.contains(c.id)) && limits.contains(QString::number(c.group)))
            groups[c.group].append(c);
    }
    if (!(selected - available).isEmpty()) fail("unknown channel in this TDM trial");
    std::vector<std::unique_ptr<GroupStream>> streams;
    for (auto it = groups.cbegin(); it != groups.cend(); ++it) {
        const auto upper = limits.value(QString::number(it.key())).toString().toLongLong();
        auto q = read(connection.db(), "SELECT ROWIDTOCHAR(ROWID),ds_l3_p_s,ds_sour_con,ds_sour_sum_con,"
                      "ds_sour_length,DBMS_LOB.GETLENGTH(ds_sour_lob) FROM t_data_source "
                      "WHERE ds_task_id=? AND ds_group_id=? AND ds_end_date>=? AND ds_beg_date<=? "
                      "AND ds_l3_p_s<=? AND ds_sour_con>0 ORDER BY ds_l3_p_s",
                      {task,it.key(),databaseTime(searchEdge(fromNs,false),width,zone),
                       databaseTime(searchEdge(toNs,true),width,zone),upper});
        auto stream = std::unique_ptr<GroupStream>(new GroupStream{connection.db(),session,task,upper,width,zone,it.value(),std::move(q)});
        if (stream->advancePage(fromNs,toNs,cancel)) streams.emplace_back(std::move(stream));
    }
    const auto compare = [](GroupStream* a, GroupStream* b) {
        const auto& x = a->page[a->position]; const auto& y = b->page[b->position];
        return std::tie(x.timeNs,x.sequence,x.telemetryId) > std::tie(y.timeNs,y.sequence,y.telemetryId);
    };
    std::priority_queue<GroupStream*,std::vector<GroupStream*>,decltype(compare)> pending(compare);
    for (const auto& s : streams) pending.push(s.get());
    while (!pending.empty() && !cancel.load()) {
        auto* s = pending.top(); pending.pop();
        if (!visitor(s->page[s->position++])) return;
        if (s->position < s->page.size() || s->advancePage(fromNs,toNs,cancel)) pending.push(s);
    }
}

QJsonObject rawPacket(const QString& session, qint64 sequence, const QTimeZone& zone) {
    const auto task = taskId(session), group = sequence >> 32;
    const auto index = sequence & 0xffffffffLL;
    OracleConnection connection(false);
    auto& db = connection.db();
    // Both column spellings exist in shipped TDM DDL. Use zero-row metadata
    // so synonyms and a read-only login in another schema both work.
    auto meta = read(db, "SELECT * FROM t_data_source WHERE 1=0");
    const auto rec = meta.record();
    const QString col = rec.indexOf("DS_PACKET_LOB") >= 0 ? "ds_packet_lob" : "b_packetlob";
    if (rec.indexOf(col) < 0) fail("whole packet BLOB column missing");
    auto q = read(db,"SELECT ROWIDTOCHAR(b.ROWID),b.ds_l3_p_s,b.ds_sour_con,b.ds_sour_sum_con,"
                     "DBMS_LOB.GETLENGTH(b." + col + "),t.ts_time_flag_leng,g.tg_group_count "
                     "FROM t_data_source b JOIN t_task t ON t.ts_id=b.ds_task_id "
                     "JOIN t_task_group g ON g.tg_task_id=b.ds_task_id AND g.tg_group_id=b.ds_group_id "
                     "WHERE b.ds_task_id=? AND b.ds_group_id=? AND b.ds_l3_p_s<=? "
                     "AND b.ds_l3_p_s+b.ds_sour_con>?",{task,group,index,index});
    if (!next(q)) fail("archived packet not found");
    const auto rid = q.value(0).toString();
    const auto off = index - q.value(1).toLongLong(), rows = q.value(2).toLongLong();
    const auto capacity = q.value(3).toLongLong(), len = q.value(4).toLongLong();
    const int width = q.value(5).toInt();
    // TDM FrmRecevie writes the whole-packet slot length in TG_GROUP_COUNT.
    const qint64 stride = q.value(6).toLongLong();
    if (next(q)) fail("ambiguous archived packet index");
    if (stride <= 0) fail(QStringLiteral("当前包组未提供有效的整包槽长 TG_GROUP_COUNT。"));
    const Slot slot = locateSlot(rows, capacity, width, stride, len, off);
    const auto stamp = timeNs(blobSlice(db,rid,col,slot.timestampOffset,width),zone);
    if (!stamp) fail("no valid sample at this index");
    const auto raw = blobSlice(db,rid,col,slot.payloadOffset,stride);
    return {{"session",session},{"sequence",QString::number(sequence)},{"receive_ns",QString::number(*stamp)},
            {"source","TDM"},{"channel",QString::number(group)},{"raw_kind","tdm_archived_packet_slot"},
            {"datagram_hex",QString::fromLatin1(raw.toHex(' '))}};
}
} // namespace VtmOracle::TdmHistory
