#include "Observation.h"

#include <QtEndian>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <stdexcept>

namespace VtmHistory {
QVector<Observation> ObservationStore::referenceNeighbors(const ReadRequest& window,qint64 targetNs)
{
    constexpr int maxRowsPerSide=128;
    auto before=window;
    before.toNs=qMin(window.toNs,targetNs);
    // The store walks its time index in proximity order for each side.
    // Preserve all ties at the nearest timestamp of each candidate domain.
    const auto groups=[&](const ReadRequest& request,PageDirection direction) {
        const auto rows=readDirectedPage(request,{},maxRowsPerSide,direction);
        QVector<Observation> nearest;
        QHash<qint64,qint64> timestamps;
        for (const auto& row:rows) {
            const auto time=window.productionTime?row.productionNs.value_or(0):row.timeNs;
            const auto first=timestamps.constFind(row.domain);
            if (first==timestamps.cend()) timestamps.insert(row.domain,time);
            else if (*first!=time) continue;
            nearest.append(row);
        }
        return nearest;
    };
    auto result=groups(before,PageDirection::Reverse);
    std::reverse(result.begin(),result.end());
    if (targetNs<std::numeric_limits<qint64>::max()) {
        auto after=window;
        after.fromNs=qMax(window.fromNs,targetNs+1);
        result.append(groups(after,PageDirection::Forward));
    }
    return result;
}

void ObservationStore::setRecoveryGap(qint64,qint64,const QString&)
{
    throw std::logic_error("This observation store does not support live queue recovery");
}

void ObservationStore::markPacketRejected(qint64,const QVector<TelemetryFrameRejection>&,qint64)
{
    throw std::logic_error("This observation store does not record packet rejections");
}

namespace {
constexpr char arrayMagic[4]={'V','T','A','1'};
constexpr qsizetype arrayHeaderSize=10;

bool isSignedType(TelemetryDataType type)
{
    switch(type) {
    case TelemetryDataType::Int8: case TelemetryDataType::Int16:
    case TelemetryDataType::Int32: case TelemetryDataType::Int64:
    case TelemetryDataType::Int8Array: case TelemetryDataType::Int16Array:
    case TelemetryDataType::Int32Array: case TelemetryDataType::Enum: return true;
    default: return false;
    }
}

bool isUnsignedType(TelemetryDataType type)
{
    switch(type) {
    case TelemetryDataType::UInt8: case TelemetryDataType::UInt16:
    case TelemetryDataType::UInt32: case TelemetryDataType::UInt64:
    case TelemetryDataType::Boolean:
    case TelemetryDataType::UInt8Array: case TelemetryDataType::UInt16Array:
    case TelemetryDataType::UInt32Array: return true;
    default: return false;
    }
}

bool isArrayType(TelemetryDataType type)
{
    switch(type) {
    case TelemetryDataType::Float32Array: case TelemetryDataType::Float64Array:
    case TelemetryDataType::UInt8Array: case TelemetryDataType::Int8Array:
    case TelemetryDataType::UInt16Array: case TelemetryDataType::Int16Array:
    case TelemetryDataType::UInt32Array: case TelemetryDataType::Int32Array:
        return true;
    default: return false;
    }
}

ValueKind arrayElementKind(TelemetryDataType type)
{
    if(isSignedType(type)) return ValueKind::Signed;
    if(isUnsignedType(type)) return ValueKind::Unsigned;
    return ValueKind::Real;
}

int arrayElementWidth(TelemetryDataType type)
{
    switch(type) {
    case TelemetryDataType::UInt8Array: case TelemetryDataType::Int8Array: return 1;
    case TelemetryDataType::UInt16Array: case TelemetryDataType::Int16Array: return 2;
    case TelemetryDataType::UInt32Array: case TelemetryDataType::Int32Array:
    case TelemetryDataType::Float32Array: return 4;
    case TelemetryDataType::Float64Array: return 8;
    default: return 0;
    }
}

void appendUnsigned(QByteArray& output,quint64 bits,int width)
{
    for(int i=width-1;i>=0;--i) output.append(char((bits>>(i*8))&0xff));
}

quint64 readUnsigned(const char* data,int width)
{
    quint64 result=0;
    for(int i=0;i<width;++i) result=(result<<8)|quint8(data[i]);
    return result;
}

qint64 signExtend(quint64 bits,int width)
{
    if(width>=8) return qint64(bits);
    const int bitCount=width*8;
    const quint64 sign=quint64(1)<<(bitCount-1);
    if(bits&sign) bits|=(~quint64(0))<<bitCount;
    return qint64(bits);
}

bool parseSigned(const QString& text,qint64* value)
{
    if(!value||text.isEmpty()) return false;
    bool ok=false;const qint64 parsed=text.toLongLong(&ok,10);
    if(ok)*value=parsed;
    return ok;
}

bool parseUnsigned(const QString& text,quint64* value)
{
    if(!value||text.isEmpty()) return false;
    bool ok=false;const quint64 parsed=text.toULongLong(&ok,10);
    if(ok)*value=parsed;
    return ok;
}

bool parseHex(const QString& text,quint64* value)
{
    if(!value||text.isEmpty()) return false;
    QString normalized=text;
    if(normalized.startsWith(QStringLiteral("0x"),Qt::CaseInsensitive))normalized.remove(0,2);
    bool ok=false;const quint64 parsed=normalized.toULongLong(&ok,16);
    if(ok)*value=parsed;
    return ok;
}

QByteArray arrayBlob(ValueKind kind,int width,const QVector<quint64>& elements)
{
    if((kind!=ValueKind::Signed&&kind!=ValueKind::Unsigned&&kind!=ValueKind::Real)
        ||width<=0||width>8||quint64(elements.size())>std::numeric_limits<quint32>::max())return {};
    QByteArray result(arrayMagic,4);
    result.append(char(kind));result.append(char(width));
    const quint32 count=qToBigEndian<quint32>(quint32(elements.size()));
    result.append(reinterpret_cast<const char*>(&count),qsizetype(sizeof(count)));
    result.reserve(arrayHeaderSize+elements.size()*width);
    for(quint64 bits:elements)appendUnsigned(result,bits,width);
    return result;
}

QString arrayText(const QByteArray& encoded)
{
    if(encoded.size()<arrayHeaderSize||std::memcmp(encoded.constData(),arrayMagic,4)!=0)
        return QStringLiteral("[]");
    const auto kind=ValueKind(quint8(encoded[4]));
    const int width=quint8(encoded[5]);
    const quint32 count=qFromBigEndian<quint32>(reinterpret_cast<const uchar*>(encoded.constData()+6));
    if((kind!=ValueKind::Signed&&kind!=ValueKind::Unsigned&&kind!=ValueKind::Real)
        ||width<=0||width>8||quint64(arrayHeaderSize)+quint64(count)*quint64(width)!=quint64(encoded.size()))
        return QStringLiteral("[]");
    QStringList values;values.reserve(int(count));
    const char* cursor=encoded.constData()+arrayHeaderSize;
    for(quint32 i=0;i<count;++i,cursor+=width) {
        const quint64 bits=readUnsigned(cursor,width);
        if(kind==ValueKind::Signed) values.append(QString::number(signExtend(bits,width)));
        else if(kind==ValueKind::Unsigned) values.append(QString::number(bits));
        else if(width==4) {
            const quint32 raw=quint32(bits);float value=0.0f;std::memcpy(&value,&raw,sizeof(value));
            values.append(QString::number(double(value),'g',9));
        } else if(width==8) {
            double value=0.0;std::memcpy(&value,&bits,sizeof(value));
            values.append(QString::number(value,'g',17));
        } else return QStringLiteral("[]");
    }
    return QLatin1Char('[')+values.join(QLatin1Char(','))+QLatin1Char(']');
}

Value integerValue(TelemetryDataType type,const TelemetryRuntimeValue& runtime,
                   bool signedBits)
{
    qint64 signedValue=0;quint64 unsignedValue=0;
    if(signedBits) {
        if(parseSigned(runtime.rawInteger,&signedValue))return Value::signedInteger(signedValue);
        quint64 raw=0;
        if(parseHex(runtime.logicalRawHex,&raw))
            return Value::signedInteger(signExtend(raw,qMax(1,(runtime.logicalRawBitWidth+7)/8)));
        if(type==TelemetryDataType::Int64)return {};
        const double numeric=runtime.rawValue;
        if(std::isfinite(numeric)&&numeric>=double(std::numeric_limits<qint64>::min())
            &&numeric<=double(std::numeric_limits<qint64>::max()))
            return Value::signedInteger(qint64(numeric));
    } else {
        if(parseUnsigned(runtime.rawInteger,&unsignedValue))return Value::unsignedInteger(unsignedValue);
        quint64 raw=0;
        if(parseHex(runtime.logicalRawHex,&raw))return Value::unsignedInteger(raw);
        if(type==TelemetryDataType::UInt64)return {};
        const double numeric=runtime.rawValue;
        if(std::isfinite(numeric)&&numeric>=0.0&&numeric<18446744073709551616.0)
            return Value::unsignedInteger(quint64(numeric));
    }
    Q_UNUSED(type);
    return {};
}

Value rawArrayValue(TelemetryDataType type,const TelemetryDefinition& definition,
                    const TelemetryRuntimeValue& runtime)
{
    const ValueKind kind=arrayElementKind(type);const int width=arrayElementWidth(type);
    if(!width)return {};
    QVector<quint64> elements;
    if(!runtime.rawIntegerArray.isEmpty()) {
        elements.reserve(runtime.rawIntegerArray.size());
        for(const auto& text:runtime.rawIntegerArray) {
            if(kind==ValueKind::Signed) {qint64 value=0;if(!parseSigned(text,&value))return {};elements.append(quint64(value));}
            else if(kind==ValueKind::Unsigned) {quint64 value=0;if(!parseUnsigned(text,&value))return {};elements.append(value);}
            else return {};
        }
    } else {
        elements.reserve(runtime.rawArray.size());
        for(double value:runtime.rawArray) {
            if(!std::isfinite(value))return {};
            if(kind==ValueKind::Real) {
                if(width==4) {const float narrowed=float(value);quint32 bits=0;std::memcpy(&bits,&narrowed,sizeof(bits));elements.append(bits);}
                else {quint64 bits=0;std::memcpy(&bits,&value,sizeof(bits));elements.append(bits);}
            } else if(kind==ValueKind::Signed)elements.append(quint64(qint64(value)));
            else elements.append(quint64(value));
        }
    }
    Q_UNUSED(definition);
    if(elements.isEmpty())return {};
    Value result;result.kind=ValueKind::Array;result.array=arrayBlob(kind,width,elements);return result;
}

Value engineeringArrayValue(const QVector<double>& values)
{
    if(values.isEmpty())return {};
    QVector<quint64> elements;elements.reserve(values.size());
    for(double value:values){quint64 bits=0;std::memcpy(&bits,&value,sizeof(bits));elements.append(bits);}
    Value result;result.kind=ValueKind::Array;result.array=arrayBlob(ValueKind::Real,8,elements);return result;
}
}

Value Value::signedInteger(qint64 value)
{
    Value result;result.kind=ValueKind::Signed;result.bits=quint64(value);return result;
}

Value Value::unsignedInteger(quint64 value)
{
    Value result;result.kind=ValueKind::Unsigned;result.bits=value;return result;
}

Value Value::real(double value)
{
    Value result;result.kind=ValueKind::Real;std::memcpy(&result.bits,&value,sizeof(value));return result;
}

double Value::number() const
{
    switch(kind) {
    case ValueKind::Signed:{qint64 value=0;std::memcpy(&value,&bits,sizeof(value));return double(value);}
    case ValueKind::Unsigned:return double(bits);
    case ValueKind::Real:{double value=0.0;std::memcpy(&value,&bits,sizeof(value));return value;}
    case ValueKind::Null:case ValueKind::Array:return std::numeric_limits<double>::quiet_NaN();
    }
    return std::numeric_limits<double>::quiet_NaN();
}

QString Value::exactText() const
{
    switch(kind) {
    case ValueKind::Null:return {};
    case ValueKind::Signed:{qint64 value=0;std::memcpy(&value,&bits,sizeof(value));return QString::number(value);}
    case ValueKind::Unsigned:return QString::number(bits);
    case ValueKind::Real:return QString::number(number(),'g',17);
    case ValueKind::Array:return arrayText(array);
    }
    return {};
}

Variable variableFromDefinition(const TelemetryDefinition& definition,qint64 key)
{
    Variable result;result.key=key;result.id=definition.id;result.name=definition.name;
    result.unit=definition.unit;result.type=definition.dataType;
    result.bitWidth=definition.bitWidth>0?definition.bitWidth:
        (definition.elementLength>0?int(definition.elementLength*8):0);
    result.state=definition.dataType==TelemetryDataType::Boolean
        ||definition.dataType==TelemetryDataType::Enum||definition.dataType==TelemetryDataType::BitField
        ||!definition.enumMapping.isEmpty()||!definition.bitMapping.isEmpty();
    result.enums=definition.enumMapping;
    if(result.enums.isEmpty()) {
        for(auto it=definition.bitMapping.cbegin();it!=definition.bitMapping.cend();++it)
            result.enums.insert(it.key(),it.value());
    }
    return result;
}

std::unique_ptr<ObservationCursor> ObservationStore::cursor(const ReadRequest& request)
{
    class KeysetCursor final : public ObservationCursor {
        ObservationStore* store_;ReadRequest request_;std::optional<Observation> after_;
    public:
        KeysetCursor(ObservationStore* store,ReadRequest request):store_(store),request_(std::move(request)){}
        QVector<Observation> next(int limit) override {
            auto rows=store_->readPage(request_,after_,limit);
            if(!rows.isEmpty())after_=rows.last();
            return rows;
        }
    };
    return std::make_unique<KeysetCursor>(this,request);
}

Observation observationFromRuntime(const TelemetryDefinition& definition,
    const TelemetryRuntimeValue& runtime,qint64 key,qint64 sequence,int logical,int ordinal,
    qint64 receiveNs,qint64 domain)
{
    Observation result;result.variable=key;
    result.timeNs=runtime.sourceTimestampNs?runtime.sourceTimestampNs:receiveNs;
    result.receiveNs=receiveNs?receiveNs:runtime.receiveTimestampNs;
    result.sequence=sequence;result.logical=logical;result.ordinal=ordinal;result.domain=domain;
    result.quality=runtime.quality;result.applicability=runtime.applicability;
    const bool hasWireInteger=!runtime.rawInteger.isEmpty()||!runtime.logicalRawHex.isEmpty();
    const bool hasWireArray=!runtime.rawIntegerArray.isEmpty()||!runtime.rawArray.isEmpty()
        ||!runtime.logicalRawHexArray.isEmpty();
    const bool hasParsedWireValue=hasWireInteger||hasWireArray;
    const bool invalidEngineering=runtime.quality==DataQuality::Invalid
        ||runtime.quality==DataQuality::ParseError;
    const bool noWireDerived=(definition.formula.has_value()||definition.isDerived)
        &&!definition.isDerivedBitField&&!hasParsedWireValue;
    if(!noWireDerived&&(!invalidEngineering||hasParsedWireValue)) {
        if(isArrayType(definition.dataType))result.raw=rawArrayValue(definition.dataType,definition,runtime);
        else if(isSignedType(definition.dataType)||definition.dataType==TelemetryDataType::BitField)
            result.raw=integerValue(definition.dataType,runtime,
                runtime.logicalRawSigned||definition.bitFieldSigned||isSignedType(definition.dataType));
        else if(isUnsignedType(definition.dataType))result.raw=integerValue(definition.dataType,runtime,false);
        else if(definition.dataType==TelemetryDataType::Float32||definition.dataType==TelemetryDataType::Float64)
            result.raw=Value::real(runtime.rawValue);
    }
    if(invalidEngineering)result.engineering={};
    else if(isArrayType(definition.dataType)&&!runtime.engineeringArray.isEmpty())
        result.engineering=engineeringArrayValue(runtime.engineeringArray);
    else if(!definition.formula.has_value()&&!definition.isDerived
        &&definition.scale.value_or(1.0)==1.0&&definition.bias==0.0
        &&(!definition.engineeringType.has_value()
           ||(*definition.engineeringType!=TelemetryDataType::Float32
              &&*definition.engineeringType!=TelemetryDataType::Float64))
        &&(isSignedType(definition.dataType)||isUnsignedType(definition.dataType)
           ||definition.dataType==TelemetryDataType::BitField))
        result.engineering=result.raw;
    else result.engineering=Value::real(runtime.engineeringValue);
    return result;
}
}
