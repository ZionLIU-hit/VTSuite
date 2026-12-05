#include "CompactObservationCodec.h"
#include "history/HistorySql.h"

#include <QtEndian>
#include <bit>
#include <limits>

namespace VtmHistory::CompactObservationCodec {
namespace {
constexpr qsizetype maxPayloadBytes = 64 * 1024 * 1024;

void putUnsigned(QByteArray& out, quint64 value)
{
    while (value >= 128) {
        out.append(char((value & 127) | 128));
        value >>= 7;
    }
    out.append(char(value));
}

// Subtract in unsigned space so even a clock reset between signed extremes
// round trips without signed overflow.
void putDifference(QByteArray& out, qint64 value, qint64 base)
{
    const quint64 delta = quint64(value) - quint64(base);
    putUnsigned(out, (delta << 1) ^ (quint64(0) - (delta >> 63)));
}

void putValue(QByteArray& out, const Value& value, quint64& previousBits)
{
    if (value.kind == ValueKind::Array) {
        putUnsigned(out, value.array.size());
        out.append(value.array);
    } else if (value.kind != ValueKind::Null) {
        putUnsigned(out, value.bits ^ previousBits);
        previousBits = value.bits;
    }
}

class Reader {
public:
    explicit Reader(QByteArrayView bytes) : remaining_(bytes) {}
    quint8 byte() { return quint8(take(1).at(0)); }
    QByteArrayView take(qsizetype length) {
        if (length < 0 || length > remaining_.size()) fail();
        const auto prefix = remaining_.first(length);
        remaining_=remaining_.sliced(length);
        return prefix;
    }
    quint64 number() {
        quint64 number = 0;
        for (int shift = 0; shift <= 63; shift += 7) {
            const quint8 part = byte();
            if (shift == 63 && part > 1) fail();
            number |= quint64(part & 127) << shift;
            if (part < 128) return number;
        }
        fail();
    }
    qint64 delta(qint64 base) {
        const quint64 encoded = number();
        const quint64 delta = (encoded >> 1) ^ (quint64(0) - (encoded & 1));
        return std::bit_cast<qint64>(quint64(base) + delta);
    }
    Value value(ValueKind kind, quint64& previousBits) {
        Value result;
        result.kind = kind;
        if (kind == ValueKind::Array) {
            const quint64 size = number();
            if (!size || size > quint64(maxPayloadBytes)) fail();
            const auto bytes = take(qsizetype(size));
            result.array = QByteArray(bytes.data(), bytes.size());
        } else if (kind != ValueKind::Null) {
            result.bits = previousBits ^ number();
            previousBits = result.bits;
        }
        return result;
    }
    bool empty() const { return remaining_.isEmpty(); }
    [[noreturn]] static void fail() {
        HistorySql::fail(QStringLiteral("Invalid compact observation block payload"));
    }
private:
    QByteArrayView remaining_;
};

enum Field : quint8 {
    SeparateReceive = 1, HasProduction = 2, SeparateRaw = 4, VaryingTypes = 8,
    VaryingStatus = 16, VaryingOffset = 32
};

quint8 types(const Observation& row) {
    return quint8(row.raw.kind) | (quint8(row.engineering.kind) << 4);
}
quint8 status(const Observation& row) {
    return quint8(row.quality) | (quint8(row.applicability) << 4);
}
}

QByteArray encode(std::span<const Observation> rows, bool compress)
{
    if (rows.empty() || rows.size() > maxSamples) Reader::fail();
    QByteArray data;
    data.reserve(qsizetype(rows.size()) * 16 + 24);
    const auto& first = rows.front();
    putUnsigned(data, rows.size());
    putDifference(data, first.variable, 0);
    putDifference(data, first.domain, 0);
    data.append(char(types(first)));
    data.append(char(status(first)));
    putDifference(data, first.logical, 0);
    putDifference(data, first.ordinal, 0);

    qint64 previousTime = 0, previousSequence = 0;
    quint64 engineeringBits = 0, rawBits = 0;
    for (const auto& row : rows) {
        if (row.variable != first.variable || row.domain != first.domain) Reader::fail();
        quint8 flags = 0;
        if (row.receiveNs != row.timeNs) flags |= SeparateReceive;
        if (row.productionNs) flags |= HasProduction;
        if (row.raw != row.engineering) flags |= SeparateRaw;
        if (types(row) != types(first)) flags |= VaryingTypes;
        if (status(row) != status(first)) flags |= VaryingStatus;
        if (row.logical != first.logical || row.ordinal != first.ordinal) flags |= VaryingOffset;
        data.append(char(flags));
        putDifference(data, row.timeNs, previousTime);
        putDifference(data, row.sequence, previousSequence);
        previousTime = row.timeNs;
        previousSequence = row.sequence;
        if (flags & SeparateReceive) putDifference(data, row.receiveNs, row.timeNs);
        if (flags & HasProduction) putDifference(data, *row.productionNs, row.timeNs);
        if (flags & VaryingTypes) data.append(char(types(row)));
        if (flags & VaryingStatus) data.append(char(status(row)));
        if (flags & VaryingOffset) {
            putDifference(data, row.logical, first.logical);
            putDifference(data, row.ordinal, first.ordinal);
        }
        putValue(data, row.engineering, engineeringBits);
        if (flags & SeparateRaw) putValue(data, row.raw, rawBits);
        if (data.size() > maxPayloadBytes) Reader::fail();
    }
    if (compress && data.size() >= 128) {
        auto packed = qCompress(data, 1);
        if (!packed.isEmpty() && packed.size() < data.size()) {
            packed.prepend('Z');
            return packed;
        }
    }
    data.prepend('C');
    return data;
}

QVector<Observation> decode(const QByteArray& block)
{
    if (block.isEmpty()) Reader::fail();
    QByteArray decoded;
    QByteArrayView bytes(block);
    if (block.front() == 'Z') {
        if (block.size() < 6 || qFromBigEndian<quint32>(block.constData() + 1) > maxPayloadBytes)
            Reader::fail();
        decoded = qUncompress(reinterpret_cast<const uchar*>(block.constData() + 1), block.size() - 1);
        bytes = decoded;
    } else if (block.front() == 'C') {
        bytes = bytes.sliced(1);
    } else {
        Reader::fail();
    }
    Reader in(bytes);
    const quint64 count = in.number();
    if (!count || count > maxSamples) Reader::fail();
    const qint64 variable = in.delta(0), domain = in.delta(0);
    const quint8 defaultTypes = in.byte(), defaultStatus = in.byte();
    const qint64 logical = in.delta(0), ordinal = in.delta(0);
    qint64 time = 0, sequence = 0;
    quint64 engineeringBits = 0, rawBits = 0;
    QVector<Observation> rows;
    rows.reserve(qsizetype(count));
    for (quint64 i = 0; i < count; ++i) {
        Observation row;
        const quint8 flags = in.byte();
        if (flags & 0xc0) Reader::fail();
        row.variable = variable;
        row.domain = domain;
        row.timeNs = time = in.delta(time);
        row.sequence = sequence = in.delta(sequence);
        row.receiveNs = flags & SeparateReceive ? in.delta(time) : time;
        if (flags & HasProduction) row.productionNs = in.delta(time);
        const quint8 rowTypes = flags & VaryingTypes ? in.byte() : defaultTypes;
        const quint8 rowStatus = flags & VaryingStatus ? in.byte() : defaultStatus;
        const auto rawKind = ValueKind(rowTypes & 15), engineeringKind = ValueKind(rowTypes >> 4);
        if (rawKind > ValueKind::Array || engineeringKind > ValueKind::Array ||
            (rowStatus & 15) > quint8(DataQuality::ParseError) ||
            (rowStatus >> 4) > quint8(TelemetryApplicability::NotApplicable)) Reader::fail();
        row.quality = DataQuality(rowStatus & 15);
        row.applicability = TelemetryApplicability(rowStatus >> 4);
        const auto rowLogical = flags & VaryingOffset ? in.delta(logical) : logical;
        const auto rowOrdinal = flags & VaryingOffset ? in.delta(ordinal) : ordinal;
        if (rowLogical < 0 || rowLogical > (std::numeric_limits<int>::max)() ||
            rowOrdinal < 0 || rowOrdinal > (std::numeric_limits<int>::max)()) Reader::fail();
        row.logical = int(rowLogical);
        row.ordinal = int(rowOrdinal);
        row.engineering = in.value(engineeringKind, engineeringBits);
        row.raw = flags & SeparateRaw ? in.value(rawKind, rawBits) : row.engineering;
        if (row.raw.kind != rawKind) Reader::fail();
        rows.append(std::move(row));
    }
    if (!in.empty()) Reader::fail();
    return rows;
}

NumericVisitResult visitNumeric(QByteArrayView block,const std::atomic_bool& cancel,
    const std::function<bool(const NumericObservation&)>& visitor,NumericBlockIdentity* identity)
{
    if(block.isEmpty())Reader::fail();
    QByteArray decoded;
    QByteArrayView bytes(block);
    if(block.front()=='Z') {
        if(block.size()<6||qFromBigEndian<quint32>(block.data()+1)>maxPayloadBytes)
            Reader::fail();
        decoded=qUncompress(reinterpret_cast<const uchar*>(block.data()+1),block.size()-1);
        bytes=decoded;
    } else if(block.front()=='C') {
        bytes=bytes.sliced(1);
    } else Reader::fail();

    Reader in(bytes);
    const quint64 count=in.number();
    if(!count||count>maxSamples)Reader::fail();
    const qint64 variable=in.delta(0),domain=in.delta(0);
    if(identity)*identity={variable,domain,int(count)};
    const quint8 defaultTypes=in.byte(),defaultStatus=in.byte();
    const qint64 logical=in.delta(0),ordinal=in.delta(0);
    qint64 time=0,sequence=0;
    quint64 engineeringBits=0,rawBits=0;
    const auto readBits=[](Reader& reader,ValueKind kind,quint64& previous,quint64& bits) {
        if(kind==ValueKind::Array)return false;
        if(kind==ValueKind::Null) { bits=0;return true; }
        bits=previous^reader.number();
        previous=bits;
        return true;
    };

    for(quint64 index=0;index<count;++index) {
        if(cancel.load(std::memory_order_relaxed))return NumericVisitResult::Stopped;
        NumericObservation row;
        const quint8 flags=in.byte();
        if(flags&0xc0)Reader::fail();
        row.timeNs=time=in.delta(time);
        row.sequence=sequence=in.delta(sequence);
        if(flags&SeparateReceive)(void)in.delta(time);
        if(flags&HasProduction)(void)in.delta(time);
        const quint8 rowTypes=flags&VaryingTypes?in.byte():defaultTypes;
        const quint8 rowStatus=flags&VaryingStatus?in.byte():defaultStatus;
        row.rawKind=ValueKind(rowTypes&15);
        row.engineeringKind=ValueKind(rowTypes>>4);
        if(row.rawKind>ValueKind::Array||row.engineeringKind>ValueKind::Array
            ||(rowStatus&15)>quint8(DataQuality::ParseError)
            ||(rowStatus>>4)>quint8(TelemetryApplicability::NotApplicable))Reader::fail();
        if(row.rawKind==ValueKind::Array||row.engineeringKind==ValueKind::Array)
            return NumericVisitResult::Unsupported;
        row.quality=DataQuality(rowStatus&15);
        const qint64 rowLogical=flags&VaryingOffset?in.delta(logical):logical;
        const qint64 rowOrdinal=flags&VaryingOffset?in.delta(ordinal):ordinal;
        if(rowLogical<0||rowLogical>(std::numeric_limits<int>::max)()
            ||rowOrdinal<0||rowOrdinal>(std::numeric_limits<int>::max)())Reader::fail();
        row.logical=int(rowLogical);row.ordinal=int(rowOrdinal);
        if(!readBits(in,row.engineeringKind,engineeringBits,row.engineeringBits))
            return NumericVisitResult::Unsupported;
        if(flags&SeparateRaw) {
            if(!readBits(in,row.rawKind,rawBits,row.rawBits))return NumericVisitResult::Unsupported;
        } else {
            row.rawKind=row.engineeringKind;
            row.rawBits=row.engineeringBits;
        }
        if(!visitor(row))return NumericVisitResult::Stopped;
    }
    if(!in.empty())Reader::fail();
    return NumericVisitResult::Complete;
}

} // namespace VtmHistory::CompactObservationCodec
