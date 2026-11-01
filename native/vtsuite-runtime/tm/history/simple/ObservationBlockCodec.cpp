#include "ObservationBlockCodec.h"

#include <QString>

#include <algorithm>
#include <cstring>
#include <stdexcept>
#include <utility>

namespace VtmHistory {
namespace BlockCodec {
namespace {

[[noreturn]] void codecFail(const QString& message)
{
    throw std::runtime_error((QStringLiteral("Observation block: ")+message).toUtf8().constData());
}

constexpr quint8 ColumnTime=1;
constexpr quint8 ColumnSequence=2;
constexpr quint8 ColumnReceive=3;
constexpr quint8 ColumnLogical=4;
constexpr quint8 ColumnOrdinal=5;
constexpr quint8 ColumnDomain=6;
constexpr quint8 ColumnProduction=7;
constexpr quint8 ColumnRawKind=8;
constexpr quint8 ColumnEngineeringKind=9;
constexpr quint8 ColumnRawBits=10;
constexpr quint8 ColumnEngineeringBits=11;
constexpr quint8 ColumnArrays=12;
constexpr quint8 ColumnQuality=13;
constexpr quint8 ColumnApplicability=14;
constexpr int ColumnSlots=16;

constexpr quint8 BlockFlagSameDomain=0x01;
constexpr quint8 BlockFlagHasProduction=0x02;
constexpr quint8 BlockFlagHasArrays=0x04;

bool isValidValue(const Value& value)
{
    switch(value.kind) {
    case ValueKind::Null:return true;
    case ValueKind::Signed:
    case ValueKind::Unsigned:
    case ValueKind::Real:return true;
    case ValueKind::Array:return !value.array.isEmpty();
    }
    return false;
}

void putVarint(QByteArray& out,quint64 value)
{
    while(value>=0x80) {
        out.append(char(quint8(value)|0x80));
        value>>=7;
    }
    out.append(char(quint8(value)));
}

void putSigned(QByteArray& out,qint64 value)
{
    putVarint(out,(quint64(value)<<1)^quint64(value>>63));
}

void putFixed16(QByteArray& out,quint16 value)
{
    out.append(char(value&0xff));
    out.append(char((value>>8)&0xff));
}

void putFixed32(QByteArray& out,quint32 value)
{
    out.append(char(value&0xff));
    out.append(char((value>>8)&0xff));
    out.append(char((value>>16)&0xff));
    out.append(char((value>>24)&0xff));
}

void putFixed64(QByteArray& out,quint64 value)
{
    for(int byte=0;byte<8;++byte)out.append(char(quint8(value>>(byte*8))));
}

quint64 readVarint(const uchar*& cursor,const uchar* end)
{
    quint64 result=0;
    int shift=0;
    while(cursor<end) {
        const quint8 byte=*cursor++;
        result|=quint64(byte&0x7f)<<shift;
        if(!(byte&0x80))return result;
        shift+=7;
        if(shift>63)codecFail(QStringLiteral("varint overflow"));
    }
    codecFail(QStringLiteral("truncated varint"));
}

qint64 readSigned(const uchar*& cursor,const uchar* end)
{
    const quint64 value=readVarint(cursor,end);
    return qint64(value>>1)^-qint64(value&1);
}

quint16 readFixed16(const uchar*& cursor,const uchar* end)
{
    if(end-cursor<2)codecFail(QStringLiteral("truncated uint16"));
    const quint16 value=quint16(cursor[0])|(quint16(cursor[1])<<8);
    cursor+=2;
    return value;
}

quint32 readFixed32(const uchar*& cursor,const uchar* end)
{
    if(end-cursor<4)codecFail(QStringLiteral("truncated uint32"));
    const quint32 value=quint32(cursor[0])|(quint32(cursor[1])<<8)|(quint32(cursor[2])<<16)|(quint32(cursor[3])<<24);
    cursor+=4;
    return value;
}

quint64 readFixed64(const uchar*& cursor,const uchar* end)
{
    if(end-cursor<8)codecFail(QStringLiteral("truncated uint64"));
    quint64 value=0;
    for(int byte=0;byte<8;++byte)value|=quint64(cursor[byte])<<(byte*8);
    cursor+=8;
    return value;
}

quint32 crc32(const char* data,int size)
{
    quint32 crc=0xffffffffu;
    for(int index=0;index<size;++index) {
        crc^=quint8(data[index]);
        for(int bit=0;bit<8;++bit)crc=(crc>>1)^(0xedb88320u&(0u-quint32(crc&1u)));
    }
    return crc^0xffffffffu;
}

// Absolute value first, then delta-of-delta: a steady 10 Hz stream turns into a
// run of zeros that zlib reduces to a handful of bytes.
void encodeDeltaColumn(QByteArray& out,const QVector<qint64>& values)
{
    qint64 previous=0;
    qint64 previousDelta=0;
    for(int index=0;index<values.size();++index) {
        const qint64 value=values.at(index);
        if(index==0) {
            putSigned(out,value);
        } else {
            const qint64 delta=value-previous;
            putSigned(out,delta-previousDelta);
            previousDelta=delta;
        }
        previous=value;
    }
}

void decodeDeltaColumn(const uchar*& cursor,const uchar* end,QVector<qint64>& out,int count)
{
    out.resize(count);
    qint64 previous=0;
    qint64 previousDelta=0;
    for(int index=0;index<count;++index) {
        if(index==0) {
            previous=readSigned(cursor,end);
        } else {
            const qint64 delta=previousDelta+readSigned(cursor,end);
            previous+=delta;
            previousDelta=delta;
        }
        out[index]=previous;
    }
}

void encodeRleBytes(QByteArray& out,const QVector<quint8>& values)
{
    int runs=0;
    int index=0;
    while(index<values.size()) {
        ++runs;
        const quint8 value=values.at(index);
        while(index<values.size()&&values.at(index)==value)++index;
    }
    putVarint(out,quint64(runs));
    index=0;
    while(index<values.size()) {
        const quint8 value=values.at(index);
        const int start=index;
        while(index<values.size()&&values.at(index)==value)++index;
        putVarint(out,quint64(index-start));
        out.append(char(value));
    }
}

void decodeRleBytes(const uchar*& cursor,const uchar* end,QVector<quint8>& out,int count)
{
    const quint64 runs=readVarint(cursor,end);
    out.resize(count);
    int written=0;
    for(quint64 run=0;run<runs;++run) {
        const quint64 length=readVarint(cursor,end);
        if(cursor>=end)codecFail(QStringLiteral("truncated RLE value"));
        const quint8 value=*cursor++;
        if(quint64(written)+length>quint64(count))codecFail(QStringLiteral("RLE overruns the block"));
        for(quint64 step=0;step<length;++step)out[written++]=value;
    }
    if(written!=count)codecFail(QStringLiteral("RLE underruns the block"));
}

void encodeRleSigned(QByteArray& out,const QVector<qint64>& values)
{
    int runs=0;
    int index=0;
    while(index<values.size()) {
        ++runs;
        const qint64 value=values.at(index);
        while(index<values.size()&&values.at(index)==value)++index;
    }
    putVarint(out,quint64(runs));
    qint64 previous=0;
    index=0;
    while(index<values.size()) {
        const qint64 value=values.at(index);
        const int start=index;
        while(index<values.size()&&values.at(index)==value)++index;
        putVarint(out,quint64(index-start));
        putSigned(out,value-previous);
        previous=value;
    }
}

void decodeRleSigned(const uchar*& cursor,const uchar* end,QVector<qint64>& out,int count)
{
    const quint64 runs=readVarint(cursor,end);
    out.resize(count);
    int written=0;
    qint64 previous=0;
    for(quint64 run=0;run<runs;++run) {
        const quint64 length=readVarint(cursor,end);
        previous+=readSigned(cursor,end);
        if(quint64(written)+length>quint64(count))codecFail(QStringLiteral("RLE overruns the block"));
        for(quint64 step=0;step<length;++step)out[written++]=previous;
    }
    if(written!=count)codecFail(QStringLiteral("RLE underruns the block"));
}

// Byte planes: equal high bytes collapse, so counters and doubles both compress
// far better than interleaved 64-bit words. Appends to out.
void encodePlanes(QByteArray& out,const QVector<quint64>& words)
{
    const int count=words.size();
    const int start=out.size();
    out.resize(start+8*count);
    char* base=out.data()+start;
    for(int plane=0;plane<8;++plane) {
        char* destination=base+plane*count;
        for(int index=0;index<count;++index)destination[index]=char(quint8(words.at(index)>>(plane*8)));
    }
}

void decodePlanes(const uchar*& cursor,const uchar* end,QVector<quint64>& out)
{
    const int count=out.size();
    if(end-cursor<qint64(8*count))codecFail(QStringLiteral("truncated bit planes"));
    const uchar* base=cursor;
    for(int plane=0;plane<8;++plane) {
        const uchar* source=base+plane*count;
        for(int index=0;index<count;++index)out[index]|=quint64(source[index])<<(plane*8);
    }
    cursor=base+8*count;
}

void encodeBitmap(QByteArray& out,const QVector<bool>& bits)
{
    const int bytes=(bits.size()+7)/8;
    const int start=out.size();
    out.resize(start+bytes);
    char* data=out.data()+start;
    std::memset(data,0,size_t(bytes));
    for(int index=0;index<bits.size();++index) {
        if(bits.at(index))data[index>>3]|=char(1<<(index&7));
    }
}

bool bitmapAt(const char* data,int bytes,int index)
{
    if((index>>3)>=bytes)return false;
    return ((quint8(data[index>>3])>>(index&7))&1)!=0;
}

struct Column
{
    quint8 id=0;
    QByteArray payload;
    quint32 offset=0;
};

} // namespace

QByteArray encode(const QVector<Observation>& input)
{
    if(input.isEmpty())codecFail(QStringLiteral("cannot encode an empty block"));
    QVector<Observation> rows=input;
    std::stable_sort(rows.begin(),rows.end(),[](const Observation& left,const Observation& right) {
        if(left.timeNs!=right.timeNs)return left.timeNs<right.timeNs;
        if(left.sequence!=right.sequence)return left.sequence<right.sequence;
        if(left.logical!=right.logical)return left.logical<right.logical;
        if(left.ordinal!=right.ordinal)return left.ordinal<right.ordinal;
        return left.variable<right.variable;
    });
    const qint64 variable=rows.front().variable;

    const int count=rows.size();
    QVector<qint64> timeNs(count);
    QVector<qint64> sequence(count);
    QVector<qint64> receiveNs(count);
    QVector<qint64> logical(count);
    QVector<qint64> ordinal(count);
    QVector<qint64> domain(count);
    QVector<quint8> rawKind(count);
    QVector<quint8> engineeringKind(count);
    QVector<quint8> quality(count);
    QVector<quint8> applicability(count);
    QVector<quint64> engineeringBits(count);
    QVector<bool> productionPresent(count);
    QVector<bool> rawDistinct(count);
    QVector<bool> rawArray(count);
    QVector<bool> engineeringArray(count);

    bool anyProduction=false;
    bool anyArray=false;
    bool sameDomain=true;

    for(int index=0;index<count;++index) {
        const Observation& row=rows.at(index);
        if(row.variable!=variable)codecFail(QStringLiteral("a block holds exactly one variable"));
        if(!isValidValue(row.raw)||!isValidValue(row.engineering))codecFail(QStringLiteral("invalid value in block"));
        timeNs[index]=row.timeNs;
        sequence[index]=row.sequence;
        receiveNs[index]=row.receiveNs;
        logical[index]=row.logical;
        ordinal[index]=row.ordinal;
        domain[index]=row.domain;
        rawKind[index]=quint8(row.raw.kind);
        engineeringKind[index]=quint8(row.engineering.kind);
        quality[index]=quint8(row.quality);
        applicability[index]=quint8(row.applicability);
        engineeringBits[index]=row.engineering.bits;
        productionPresent[index]=row.productionNs.has_value();
        anyProduction=anyProduction||productionPresent.at(index);
        rawDistinct[index]=!(row.raw==row.engineering);
        rawArray[index]=row.raw.kind==ValueKind::Array;
        engineeringArray[index]=row.engineering.kind==ValueKind::Array;
        anyArray=anyArray||rawArray.at(index)||engineeringArray.at(index);
        if(row.domain!=rows.front().domain)sameDomain=false;
    }

    QVector<Column> columns;
    columns.reserve(ColumnSlots);

    QByteArray payload;
    payload.reserve(count*3);
    encodeDeltaColumn(payload,timeNs);
    columns.append(Column{ColumnTime,payload,0});

    payload.clear();
    encodeDeltaColumn(payload,sequence);
    columns.append(Column{ColumnSequence,payload,0});

    payload.clear();
    encodeDeltaColumn(payload,receiveNs);
    columns.append(Column{ColumnReceive,payload,0});

    payload.clear();
    encodeDeltaColumn(payload,logical);
    columns.append(Column{ColumnLogical,payload,0});

    payload.clear();
    encodeDeltaColumn(payload,ordinal);
    columns.append(Column{ColumnOrdinal,payload,0});

    payload.clear();
    if(sameDomain)encodeRleSigned(payload,domain);
    else encodeDeltaColumn(payload,domain);
    columns.append(Column{ColumnDomain,payload,0});

    if(anyProduction) {
        payload.clear();
        encodeBitmap(payload,productionPresent);
        qint64 previous=0;
        for(int index=0;index<count;++index) {
            if(!productionPresent.at(index))continue;
            const qint64 value=rows.at(index).productionNs.value();
            putSigned(payload,value-previous);
            previous=value;
        }
        columns.append(Column{ColumnProduction,payload,0});
    }

    payload.clear();
    encodeRleBytes(payload,rawKind);
    columns.append(Column{ColumnRawKind,payload,0});

    payload.clear();
    encodeRleBytes(payload,engineeringKind);
    columns.append(Column{ColumnEngineeringKind,payload,0});

    payload.clear();
    encodeRleBytes(payload,quality);
    columns.append(Column{ColumnQuality,payload,0});

    payload.clear();
    encodeRleBytes(payload,applicability);
    columns.append(Column{ColumnApplicability,payload,0});

    payload.clear();
    encodePlanes(payload,engineeringBits);
    columns.append(Column{ColumnEngineeringBits,payload,0});

    payload.clear();
    encodeBitmap(payload,rawDistinct);
    QVector<quint64> rawBits;
    rawBits.reserve(count);
    for(int index=0;index<count;++index) {
        if(rawDistinct.at(index))rawBits.append(rows.at(index).raw.bits);
    }
    encodePlanes(payload,rawBits);
    columns.append(Column{ColumnRawBits,payload,0});

    if(anyArray) {
        payload.clear();
        encodeBitmap(payload,rawArray);
        encodeBitmap(payload,engineeringArray);
        for(int index=0;index<count;++index) {
            if(rawArray.at(index)) {
                const QByteArray& bytes=rows.at(index).raw.array;
                putFixed32(payload,quint32(bytes.size()));
                payload.append(bytes);
            }
            if(engineeringArray.at(index)) {
                const QByteArray& bytes=rows.at(index).engineering.array;
                putFixed32(payload,quint32(bytes.size()));
                payload.append(bytes);
            }
        }
        columns.append(Column{ColumnArrays,payload,0});
    }

    quint8 blockFlags=0;
    if(sameDomain)blockFlags|=BlockFlagSameDomain;
    if(anyProduction)blockFlags|=BlockFlagHasProduction;
    if(anyArray)blockFlags|=BlockFlagHasArrays;

    const int columnCount=columns.size();
    qint64 offset=4+1+1+4+8+2+columnCount*10;
    for(auto& column:columns) {
        column.offset=quint32(offset);
        offset+=column.payload.size();
    }

    QByteArray raw;
    raw.reserve(int(offset)+4);
    raw.append("VTB1",4);
    raw.append(char(quint8(formatVersion)));
    raw.append(char(blockFlags));
    putFixed32(raw,quint32(count));
    putFixed64(raw,quint64(variable));
    putFixed16(raw,quint16(columnCount));
    for(const auto& column:columns) {
        raw.append(char(column.id));
        raw.append(char(0));
        putFixed32(raw,column.offset);
        putFixed32(raw,quint32(column.payload.size()));
    }
    for(const auto& column:columns)raw.append(column.payload);
    const quint32 checksum=crc32(raw.constData(),raw.size());
    putFixed32(raw,checksum);
    return qCompress(raw,6);
}

void decodeKeys(const QByteArray& payload,QVector<qint64>& timeNs,QVector<qint64>& sequence,
                QVector<qint64>& logical)
{
    timeNs.clear();sequence.clear();logical.clear();
    if(payload.isEmpty())codecFail(QStringLiteral("empty block payload"));
    const QByteArray raw=qUncompress(payload);
    if(raw.isEmpty())codecFail(QStringLiteral("block payload is not a compressed buffer"));
    const uchar* base=reinterpret_cast<const uchar*>(raw.constData());
    const uchar* end=base+raw.size();
    const uchar* cursor=base;
    constexpr qint64 minimumSize=4+1+1+4+8+2+4;
    if(raw.size()<minimumSize)codecFail(QStringLiteral("block payload is truncated"));
    if(std::memcmp(cursor,"VTB1",4)!=0)codecFail(QStringLiteral("payload is not an observation block"));
    cursor+=4;
    const int version=int(*cursor++);
    if(version!=formatVersion)codecFail(QStringLiteral("unsupported observation block version %1").arg(version));
    cursor+=1;
    const quint32 count=readFixed32(cursor,end);
    if(count==0||count>quint32(8*samplesPerBlock))codecFail(QStringLiteral("implausible sample count %1").arg(count));
    cursor+=8;
    const quint32 columnCount=readFixed16(cursor,end);
    if(columnCount==0||columnCount>quint32(ColumnSlots))codecFail(QStringLiteral("implausible column count %1").arg(columnCount));
    const uchar* columnsBegin[ColumnSlots]={};
    const uchar* columnsEnd[ColumnSlots]={};
    const qint64 dataEnd=raw.size()-4;
    for(quint32 column=0;column<columnCount;++column) {
        if(end-cursor<10)codecFail(QStringLiteral("truncated column table"));
        const quint8 id=*cursor++;
        cursor+=1;
        const quint32 offset=readFixed32(cursor,end);
        const quint32 length=readFixed32(cursor,end);
        if(id==0||id>=ColumnSlots)codecFail(QStringLiteral("unknown column %1").arg(id));
        if(qint64(offset)+qint64(length)>dataEnd)codecFail(QStringLiteral("column %1 leaves the block").arg(id));
        columnsBegin[id]=base+offset;
        columnsEnd[id]=base+offset+length;
    }
    const uchar* checksumCursor=base+dataEnd;
    const quint32 storedCrc=readFixed32(checksumCursor,end);
    if(crc32(raw.constData(),raw.size()-4)!=storedCrc)codecFail(QStringLiteral("block checksum mismatch"));
    if(!columnsBegin[ColumnTime]||!columnsBegin[ColumnSequence]||!columnsBegin[ColumnLogical])
        codecFail(QStringLiteral("block is missing an identity column"));
    const uchar* position=columnsBegin[ColumnTime];
    decodeDeltaColumn(position,columnsEnd[ColumnTime],timeNs,int(count));
    position=columnsBegin[ColumnSequence];
    decodeDeltaColumn(position,columnsEnd[ColumnSequence],sequence,int(count));
    position=columnsBegin[ColumnLogical];
    decodeDeltaColumn(position,columnsEnd[ColumnLogical],logical,int(count));
}

void decode(const QByteArray& payload,QVector<Observation>& rows)
{
    rows.clear();
    if(payload.isEmpty())codecFail(QStringLiteral("empty block payload"));
    const QByteArray raw=qUncompress(payload);
    if(raw.isEmpty())codecFail(QStringLiteral("block payload is not a compressed buffer"));

    const uchar* base=reinterpret_cast<const uchar*>(raw.constData());
    const uchar* end=base+raw.size();
    const uchar* cursor=base;

    constexpr qint64 minimumSize=4+1+1+4+8+2+4;
    if(raw.size()<minimumSize)codecFail(QStringLiteral("block payload is truncated"));
    if(std::memcmp(cursor,"VTB1",4)!=0)codecFail(QStringLiteral("payload is not an observation block"));
    cursor+=4;
    const int version=int(*cursor++);
    if(version!=formatVersion)codecFail(QStringLiteral("unsupported observation block version %1").arg(version));
    const quint8 blockFlags=*cursor++;
    const quint32 count=readFixed32(cursor,end);
    if(count==0||count>quint32(8*samplesPerBlock))codecFail(QStringLiteral("implausible sample count %1").arg(count));
    const quint64 variable=readFixed64(cursor,end);
    const quint32 columnCount=readFixed16(cursor,end);
    if(columnCount==0||columnCount>quint32(ColumnSlots))codecFail(QStringLiteral("implausible column count %1").arg(columnCount));

    const uchar* columnsBegin[ColumnSlots]={};
    const uchar* columnsEnd[ColumnSlots]={};
    const qint64 dataEnd=raw.size()-4;
    for(quint32 column=0;column<columnCount;++column) {
        if(end-cursor<10)codecFail(QStringLiteral("truncated column table"));
        const quint8 id=*cursor++;
        cursor+=1;
        const quint32 offset=readFixed32(cursor,end);
        const quint32 length=readFixed32(cursor,end);
        if(id==0||id>=ColumnSlots)codecFail(QStringLiteral("unknown column %1").arg(id));
        if(qint64(offset)+qint64(length)>dataEnd)codecFail(QStringLiteral("column %1 leaves the block").arg(id));
        columnsBegin[id]=base+offset;
        columnsEnd[id]=base+offset+length;
    }
    const uchar* checksumCursor=base+dataEnd;
    const quint32 storedCrc=readFixed32(checksumCursor,end);
    const quint32 computedCrc=crc32(raw.constData(),raw.size()-4);
    if(computedCrc!=storedCrc) {
        codecFail(QStringLiteral("block checksum mismatch (%1 bytes, stored %2, computed %3)")
                      .arg(raw.size()).arg(storedCrc).arg(computedCrc));
    }

    auto require=[&columnsBegin](quint8 id) {
        if(!columnsBegin[id])codecFail(QStringLiteral("block is missing column %1").arg(id));
    };
    require(ColumnTime);
    require(ColumnSequence);
    require(ColumnReceive);
    require(ColumnLogical);
    require(ColumnOrdinal);
    require(ColumnDomain);
    require(ColumnRawKind);
    require(ColumnEngineeringKind);
    require(ColumnQuality);
    require(ColumnApplicability);
    require(ColumnEngineeringBits);
    require(ColumnRawBits);

    QVector<qint64> timeNs,sequence,receiveNs,logical,ordinal,domain;
    QVector<quint8> rawKind,engineeringKind,quality,applicability;
    QVector<quint64> engineeringBits(count);
    QVector<bool> productionPresent(count,false);
    QVector<qint64> productionNs(count,0);
    QVector<bool> rawDistinct(count,false);
    QVector<quint64> rawBits;

    {
        const uchar* position=columnsBegin[ColumnTime];
        decodeDeltaColumn(position,columnsEnd[ColumnTime],timeNs,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnSequence];
        decodeDeltaColumn(position,columnsEnd[ColumnSequence],sequence,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnReceive];
        decodeDeltaColumn(position,columnsEnd[ColumnReceive],receiveNs,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnLogical];
        decodeDeltaColumn(position,columnsEnd[ColumnLogical],logical,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnOrdinal];
        decodeDeltaColumn(position,columnsEnd[ColumnOrdinal],ordinal,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnDomain];
        if(blockFlags&BlockFlagSameDomain)decodeRleSigned(position,columnsEnd[ColumnDomain],domain,int(count));
        else decodeDeltaColumn(position,columnsEnd[ColumnDomain],domain,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnRawKind];
        decodeRleBytes(position,columnsEnd[ColumnRawKind],rawKind,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnEngineeringKind];
        decodeRleBytes(position,columnsEnd[ColumnEngineeringKind],engineeringKind,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnQuality];
        decodeRleBytes(position,columnsEnd[ColumnQuality],quality,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnApplicability];
        decodeRleBytes(position,columnsEnd[ColumnApplicability],applicability,int(count));
    }
    {
        const uchar* position=columnsBegin[ColumnEngineeringBits];
        decodePlanes(position,columnsEnd[ColumnEngineeringBits],engineeringBits);
    }

    QVector<bool> rawArray(count,false);
    QVector<bool> engineeringArray(count,false);
    QVector<QByteArray> rawArrayBytes(count);
    QVector<QByteArray> engineeringArrayBytes(count);

    if(columnsBegin[ColumnProduction]) {
        const int bitmapBytes=int((count+7)/8);
        const char* bitmapData=reinterpret_cast<const char*>(columnsBegin[ColumnProduction]);
        if(columnsEnd[ColumnProduction]-columnsBegin[ColumnProduction]<qint64(bitmapBytes))codecFail(QStringLiteral("truncated production bitmap"));
        const uchar* position=columnsBegin[ColumnProduction]+bitmapBytes;
        qint64 previous=0;
        for(int index=0;index<int(count);++index) {
            if(!bitmapAt(bitmapData,bitmapBytes,index))continue;
            productionPresent[index]=true;
            previous+=readSigned(position,columnsEnd[ColumnProduction]);
            productionNs[index]=previous;
        }
    }
    {
        const int bitmapBytes=int((count+7)/8);
        const char* bitmapData=reinterpret_cast<const char*>(columnsBegin[ColumnRawBits]);
        if(columnsEnd[ColumnRawBits]-columnsBegin[ColumnRawBits]<qint64(bitmapBytes))codecFail(QStringLiteral("truncated raw bitmap"));
        int distinct=0;
        for(int index=0;index<int(count);++index) {
            rawDistinct[index]=bitmapAt(bitmapData,bitmapBytes,index);
            if(rawDistinct.at(index))++distinct;
        }
        const uchar* position=columnsBegin[ColumnRawBits]+bitmapBytes;
        rawBits.resize(distinct);
        rawBits.fill(0);
        decodePlanes(position,columnsEnd[ColumnRawBits],rawBits);
    }
    if(columnsBegin[ColumnArrays]) {
        const int bitmapBytes=int((count+7)/8);
        const uchar* begin=columnsBegin[ColumnArrays];
        if(columnsEnd[ColumnArrays]-begin<qint64(2*bitmapBytes))codecFail(QStringLiteral("truncated array bitmaps"));
        const char* rawBitmap=reinterpret_cast<const char*>(begin);
        const char* engineeringBitmap=reinterpret_cast<const char*>(begin+bitmapBytes);
        const uchar* position=begin+2*bitmapBytes;
        for(int index=0;index<int(count);++index) {
            if(bitmapAt(rawBitmap,bitmapBytes,index)) {
                rawArray[index]=true;
                const quint32 length=readFixed32(position,columnsEnd[ColumnArrays]);
                if(columnsEnd[ColumnArrays]-position<qint64(length))codecFail(QStringLiteral("truncated raw array"));
                rawArrayBytes[index]=QByteArray(reinterpret_cast<const char*>(position),int(length));
                position+=length;
            }
            if(bitmapAt(engineeringBitmap,bitmapBytes,index)) {
                engineeringArray[index]=true;
                const quint32 length=readFixed32(position,columnsEnd[ColumnArrays]);
                if(columnsEnd[ColumnArrays]-position<qint64(length))codecFail(QStringLiteral("truncated engineering array"));
                engineeringArrayBytes[index]=QByteArray(reinterpret_cast<const char*>(position),int(length));
                position+=length;
            }
        }
    }

    rows.resize(int(count));
    int distinctCursor=0;
    for(int index=0;index<int(count);++index) {
        Observation& row=rows[index];
        row.variable=qint64(variable);
        row.timeNs=timeNs.at(index);
        row.receiveNs=receiveNs.at(index);
        row.sequence=sequence.at(index);
        row.logical=int(logical.at(index));
        row.ordinal=int(ordinal.at(index));
        row.domain=domain.at(index);
        row.productionNs.reset();
        if(productionPresent.at(index))row.productionNs=productionNs.at(index);
        row.quality=DataQuality(quality.at(index));
        row.applicability=TelemetryApplicability(applicability.at(index));

        Value engineering;
        engineering.kind=ValueKind(engineeringKind.at(index));
        engineering.bits=engineeringBits.at(index);
        if(engineeringArray.at(index))engineering.array=engineeringArrayBytes.at(index);
        row.engineering=engineering;

        Value raw;
        raw.kind=ValueKind(rawKind.at(index));
        if(rawDistinct.at(index)) {
            if(distinctCursor>=rawBits.size())codecFail(QStringLiteral("raw bit stream underruns the block"));
            raw.bits=rawBits.at(distinctCursor++);
        } else {
            raw.bits=engineering.bits;
            raw.array=engineering.array;
        }
        if(rawArray.at(index))raw.array=rawArrayBytes.at(index);
        row.raw=raw;
    }
}

} // namespace BlockCodec
} // namespace VtmHistory
