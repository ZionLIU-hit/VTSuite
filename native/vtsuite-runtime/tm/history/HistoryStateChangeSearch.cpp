#include "HistoryStateChangeSearch.h"

#include "HistoryRecordReader.h"
#include "simple/SimpleHistory.h"
#include "simple/StateTransitionCore.h"

#include <QElapsedTimer>
#include <QFileInfo>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <tuple>

namespace VtmHistory {
namespace {
using Search=HistoryStateChangeSearch;

struct SearchObservation {
    Search::Cursor cursor;
    Value value;
    DataQuality quality=DataQuality::Invalid;
    QString displayText;
    bool breakBefore=false;
};

struct SearchPage {
    QVector<SearchObservation> rows;
    bool hasMore=false;
    qint64 rowsRead=0;
    qint64 sourceReads=0;
    qint64 stateEventBlocksRead=0,stateEventsRead=0;
    qint64 stateFineRollupsRead=0,stateCoarseRollupsRead=0;
    qint64 stateExactObservationBlocksRead=0,stateExactObservationBytesRead=0;
    qint64 stateIndexSqlReadNs=0,stateIndexReaderElapsedNs=0;
    qint64 intervalNs=0;
    QString error;
};

struct RequestIdentity {
    QString resultFile,querySessionIdentity,seriesId,telemetryId,timeBasis;
    Search::ValueMode valueMode=Search::ValueMode::Decoded;
    Search::Direction direction=Search::Direction::Next;
    bool cursorIsStateChange=false;
    qint64 fromNs=0,toNs=0;
    std::optional<qint64> anchorNs;
    std::optional<double> threshold;
    quint64 generation=0;
};

qint64 manifestInteger(const QJsonObject& object,const QString& name,qint64 fallback=0)
{
    const auto value=object.value(name);
    if(value.isString())return value.toString().toLongLong();
    if(value.isDouble())return qint64(value.toDouble());
    return fallback;
}

std::unique_ptr<ObservationStore> openStore(const QJsonObject& source)
{
    const QString path=source.value(QStringLiteral("file")).toString();
    if(path.isEmpty())throw std::runtime_error("persistent observation source has no file path");
    return SimpleHistory::openObservationFile(path, false);
}

bool isScalarNumeric(const Value& value)
{
    return StateTransitionCore::isComparableValue(value);
}

qint64 signedBits(const Value& value)
{
    qint64 result=0;
    std::memcpy(&result,&value.bits,sizeof(result));
    return result;
}

// Compare an exact typed integer with the exact binary value represented by a
// double. This avoids converting UInt64 observations to double for threshold
// crossing near the 2^53 precision boundary.
int compareIntegerToDouble(const Value& integer,double threshold)
{
    if(!std::isfinite(threshold))return 0;
    if(integer.kind==ValueKind::Signed) {
        const qint64 exact=signedBits(integer);
        const double lower=-std::ldexp(1.0,63),upper=std::ldexp(1.0,63);
        if(threshold<lower)return 1;
        if(threshold>=upper)return -1;
        double whole=0.0;const double fraction=std::modf(threshold,&whole);
        const qint64 floorValue=qint64(whole);
        if(exact<floorValue)return -1;
        if(exact>floorValue)return 1;
        if(fraction>0.0)return -1;
        if(fraction<0.0)return 1;
        return 0;
    }
    if(integer.kind==ValueKind::Unsigned) {
        const quint64 exact=integer.bits;
        if(threshold<0.0)return 1;
        const double upper=std::ldexp(1.0,64);
        if(threshold>=upper)return -1;
        double whole=0.0;const double fraction=std::modf(threshold,&whole);
        const quint64 floorValue=quint64(whole);
        if(exact<floorValue)return -1;
        if(exact>floorValue)return 1;
        return fraction>0.0?-1:0;
    }
    const double value=integer.number();
    return value<threshold?-1:(value>threshold?1:0);
}

bool equalValues(const Value& left,const Value& right)
{
    return StateTransitionCore::sameValue(left,right);
}

struct ExactIntegerMagnitude {
    bool aboveUInt64=false;
    quint64 value=0;
};

quint64 orderedSignedKey(qint64 value)
{
    // Mapping signed values into unsigned order lets subtraction stay exact,
    // including the INT64_MIN to INT64_MAX distance.
    return static_cast<quint64>(value) ^ (quint64(1) << 63);
}

ExactIntegerMagnitude integerMagnitude(const Value& left,const Value& right)
{
    if(left.kind==ValueKind::Signed&&right.kind==ValueKind::Signed) {
        const quint64 a=orderedSignedKey(signedBits(left));
        const quint64 b=orderedSignedKey(signedBits(right));
        return {false,a>=b?a-b:b-a};
    }
    if(left.kind==ValueKind::Unsigned&&right.kind==ValueKind::Unsigned)
        return {false,left.bits>=right.bits?left.bits-right.bits:right.bits-left.bits};

    const Value& signedValue=left.kind==ValueKind::Signed?left:right;
    const Value& unsignedValue=left.kind==ValueKind::Unsigned?left:right;
    const qint64 signedNumber=signedBits(signedValue);
    const quint64 unsignedNumber=unsignedValue.bits;
    if(signedNumber>=0) {
        const quint64 positive=quint64(signedNumber);
        return {false,positive>=unsignedNumber?positive-unsignedNumber:unsignedNumber-positive};
    }

    // A negative Int64 and UInt64 can differ by more than UINT64_MAX.
    // Keep that carry separately instead of overflowing or converting either
    // exact source integer to floating point.
    const quint64 negativeMagnitude=quint64(-(signedNumber+1))+1;
    const bool carry=unsignedNumber>std::numeric_limits<quint64>::max()-negativeMagnitude;
    return {carry,negativeMagnitude+unsignedNumber};
}

bool integerMagnitudeAtLeast(const Value& left,const Value& right,double threshold)
{
    const auto magnitude=integerMagnitude(left,right);
    if(!magnitude.aboveUInt64)
        return compareIntegerToDouble(Value::unsignedInteger(magnitude.value),threshold)>=0;

    constexpr double uint64Limit=0x1p64;
    constexpr double signedUnsignedMaximum=0x1.8p64; // 3 * 2^63
    if(threshold<=uint64Limit)return true;
    if(threshold>=signedUnsignedMaximum)return false;
    // In this interval subtraction is exact in binary floating point. The
    // remaining low 64 bits are still compared as an integer.
    return compareIntegerToDouble(Value::unsignedInteger(magnitude.value),
                                  threshold-uint64Limit)>=0;
}

long double numericValue(const Value& value)
{
    if(value.kind==ValueKind::Signed)return static_cast<long double>(signedBits(value));
    if(value.kind==ValueKind::Unsigned)return static_cast<long double>(value.bits);
    return static_cast<long double>(value.number());
}

bool deltaAtLeast(const Value& earlier,const Value& later,double minimumDelta)
{
    if(!isScalarNumeric(earlier)||!isScalarNumeric(later))return false;
    const bool earlierInteger=earlier.kind==ValueKind::Signed||earlier.kind==ValueKind::Unsigned;
    const bool laterInteger=later.kind==ValueKind::Signed||later.kind==ValueKind::Unsigned;
    if(earlierInteger&&laterInteger)
        return integerMagnitudeAtLeast(earlier,later,minimumDelta);

    // A single telemetry definition has one stable value kind. This path also
    // handles real-valued engineering outputs without routing them through a
    // narrower double conversion of the integer observations.
    return std::fabs(numericValue(later)-numericValue(earlier))
        >=static_cast<long double>(minimumDelta);
}

Value numberFromText(const QString& text,bool signedHint=false)
{
    const QString value=text.trimmed();
    if(value.isEmpty())return {};
    if(value.contains(QLatin1Char('.'))||value.contains(QLatin1Char('e'),Qt::CaseInsensitive)) {
        bool ok=false;const double parsed=value.toDouble(&ok);
        return ok?Value::real(parsed):Value{};
    }
    if(signedHint||value.startsWith(QLatin1Char('-'))) {
        bool ok=false;const qint64 parsed=value.toLongLong(&ok);
        if(ok)return Value::signedInteger(parsed);
    }
    bool unsignedOk=false;const quint64 unsignedValue=value.toULongLong(&unsignedOk);
    if(unsignedOk)return Value::unsignedInteger(unsignedValue);
    bool signedOk=false;const qint64 signedValue=value.toLongLong(&signedOk);
    return signedOk?Value::signedInteger(signedValue):Value{};
}

Search::Cursor cursorFor(const Observation& observation,const Variable& variable,
    const Domain& domain,const QJsonObject& source)
{
    Search::Cursor cursor;
    cursor.timeNs=observation.timeNs;cursor.sequence=observation.sequence;
    cursor.logicalFrame=observation.logical;cursor.observationOrdinal=observation.ordinal;
    cursor.session=source.value(QStringLiteral("session")).toString();
    cursor.recordFile=source.value(QStringLiteral("record_file")).toString();
    cursor.source=domain.source;cursor.channel=domain.channel;cursor.clockDomain=domain.clock;
    cursor.segment=domain.segment;cursor.timeSegment=cursor.session+QLatin1Char(':')+QString::number(domain.segment);
    cursor.valid=!cursor.session.isEmpty()&&!cursor.recordFile.isEmpty()&&variable.key==observation.variable;
    return cursor;
}

QString enumText(const Value& value,const Variable& variable)
{
    qint64 code=0;bool ok=false;
    if(value.kind==ValueKind::Signed){code=signedBits(value);ok=true;}
    else if(value.kind==ValueKind::Unsigned&&value.bits<=quint64(std::numeric_limits<qint64>::max())) {
        code=qint64(value.bits);ok=true;
    } else if(value.kind==ValueKind::Real) {
        const double number=value.number();
        if(std::isfinite(number)&&std::trunc(number)==number
            &&number>=double(std::numeric_limits<qint64>::min())
            &&number<double(std::numeric_limits<qint64>::max())) {
            code=qint64(number);ok=true;
        }
    }
    return ok?variable.enums.value(code):QString{};
}

SearchObservation searchObservation(const Observation& observation,const Variable& variable,
    const Domain& domain,const QJsonObject& source,Search::ValueMode mode)
{
    SearchObservation result;
    result.cursor=cursorFor(observation,variable,domain,source);
    result.value=mode==Search::ValueMode::Raw?observation.raw:observation.engineering;
    result.quality=StateTransitionCore::isValidObservationValue(observation,result.value)
        ?DataQuality::Valid:DataQuality::Invalid;
    result.displayText=enumText(result.value,variable);
    if(result.displayText.isEmpty())result.displayText=result.value.exactText();
    return result;
}

Value plotValue(const TelemetryPlotSample& sample,Search::ValueMode mode)
{
    if(mode==Search::ValueMode::Raw)
        return numberFromText(sample.rawExactText,sample.runtimeRawSigned.value_or(false));
    return numberFromText(sample.exactEngineeringText);
}

SearchObservation searchObservation(const TelemetryPlotSample& sample,Search::ValueMode mode)
{
    SearchObservation result;
    result.cursor.timeNs=sample.receiveTimestampNs;result.cursor.sequence=sample.physicalSequence;
    result.cursor.logicalFrame=sample.logicalFrame;result.cursor.session=sample.recordingSessionId;
    result.cursor.recordFile=sample.recordFile;result.cursor.source=sample.source;
    result.cursor.channel=sample.channel;result.cursor.clockDomain=sample.clockDomain;
    result.cursor.timeSegment=sample.timeSegment;result.cursor.valid=true;
    result.value=plotValue(sample,mode);
    const bool notApplicable=sample.runtimeApplicability
        &&*sample.runtimeApplicability==int(TelemetryApplicability::NotApplicable);
    result.quality=sample.valid&&sample.qualityCode==int(DataQuality::Valid)&&!notApplicable
        ?DataQuality::Valid:DataQuality::Invalid;
    result.displayText=sample.stateText;
    if(result.displayText.isEmpty())result.displayText=result.value.exactText();
    result.breakBefore=sample.breakBefore;
    return result;
}

bool cursorContinuityMatches(const Search::Cursor& left,const Search::Cursor& right)
{
    if(left.session!=right.session||left.recordFile!=right.recordFile||left.source!=right.source
        ||left.channel!=right.channel||left.clockDomain!=right.clockDomain)return false;
    if(!left.timeSegment.isEmpty()||!right.timeSegment.isEmpty())return left.timeSegment==right.timeSegment;
    return left.segment==right.segment;
}

auto cursorSortKey(const Search::Cursor& cursor)
{
    return std::tie(cursor.timeNs,cursor.sequence,cursor.logicalFrame,cursor.session,
        cursor.source,cursor.channel,cursor.clockDomain,cursor.segment,cursor.recordFile,
        cursor.observationOrdinal);
}

bool cursorLess(const Search::Cursor& left,const Search::Cursor& right)
{
    return cursorSortKey(left)<cursorSortKey(right);
}

bool sameObservationIdentity(const Search::Cursor& left,const Search::Cursor& right)
{
    return left.timeNs==right.timeNs&&left.sequence==right.sequence
        &&left.logicalFrame==right.logicalFrame&&left.observationOrdinal==right.observationOrdinal
        &&left.session==right.session
        &&left.recordFile==right.recordFile&&left.source==right.source
        &&left.channel==right.channel&&left.clockDomain==right.clockDomain
        &&left.segment==right.segment;
}

bool cursorMatchesRequest(const Search::Cursor& actual,const Search::Cursor& requested)
{
    if(actual.timeNs!=requested.timeNs||actual.sequence!=requested.sequence
        ||actual.logicalFrame!=requested.logicalFrame||actual.session!=requested.session
        ||actual.recordFile!=requested.recordFile)return false;
    if(requested.observationOrdinal&&actual.observationOrdinal!=requested.observationOrdinal)return false;
    if(!requested.source.isEmpty()&&actual.source!=requested.source)return false;
    if(!requested.channel.isEmpty()&&actual.channel!=requested.channel)return false;
    if(!requested.clockDomain.isEmpty()&&actual.clockDomain!=requested.clockDomain)return false;
    if(!requested.timeSegment.isEmpty()&&actual.timeSegment!=requested.timeSegment)return false;
    if(requested.segment!=0&&actual.segment!=requested.segment)return false;
    return true;
}

bool sourceAfterCursor(const QString& session,const QString& recordFile,
    const Search::Cursor& cursor)
{
    if(session!=cursor.session)return session>cursor.session;
    if(recordFile!=cursor.recordFile)return recordFile>cursor.recordFile;
    return false;
}

bool coverageIncludes(const QVector<Range>& ranges,qint64 first,qint64 last)
{
    if(first>last)return true;
    qint64 expected=first;
    for(const auto& range:ranges) {
        if(range.last<expected)continue;
        if(range.first>expected)return false;
        if(range.last>=last)return true;
        if(range.last==std::numeric_limits<qint64>::max())return true;
        expected=range.last+1;
    }
    return false;
}

QString sourceFailure(const QString& session,const QString& reason)
{
    return QStringLiteral("历史状态变化定位失败（session=%1）：%2").arg(session,reason);
}

QString sourcePath(const QJsonObject& source,const QString& key)
{
    return source.value(key).toString();
}

SearchObservation indexedObservation(const StateEventKey& key,const Value& value,bool hasValue,
    const Domain& domain,const Variable& variable,const QString& session,const QString& recordFile,
    bool breakBefore=false)
{
    SearchObservation result;
    result.cursor.timeNs=key.timeNs;result.cursor.sequence=key.sequence;
    result.cursor.logicalFrame=key.logical;result.cursor.observationOrdinal=key.ordinal;
    result.cursor.session=session;result.cursor.recordFile=recordFile;
    result.cursor.source=domain.source;result.cursor.channel=domain.channel;
    result.cursor.clockDomain=domain.clock;result.cursor.segment=domain.segment;
    result.cursor.timeSegment=session+QLatin1Char(':')+QString::number(domain.segment);
    result.cursor.valid=variable.key>0;
    result.value=hasValue?value:Value{};
    result.quality=hasValue&&StateTransitionCore::isComparableValue(result.value)
        ?DataQuality::Valid:DataQuality::Invalid;
    result.displayText=enumText(result.value,variable);
    if(result.displayText.isEmpty())result.displayText=result.value.exactText();
    result.breakBefore=breakBefore;
    return result;
}

SearchPage readHandlePage(const Search::Request& request,const Search::Cursor* cursor,
    qint64 fromNs,qint64 toNs,int limit)
{
    SearchPage page;QElapsedTimer total;total.start();
    const auto sources=request.handle->manifest.value(QStringLiteral("sources")).toArray();
    QVector<SearchObservation> merged;merged.reserve(qMax(1,sources.size()*limit));
    const PageDirection direction=request.direction==Search::Direction::Next
        ?PageDirection::Forward:PageDirection::Reverse;
    const auto checkCancel=[&] {
        if(request.cancel&&request.cancel->load(std::memory_order_relaxed))
            throw std::runtime_error("CANCELLED");
        if(request.currentGeneration&&request.currentGeneration->load(std::memory_order_relaxed)!=request.generation)
            throw std::runtime_error("STALE_GENERATION");
    };
    const std::atomic_bool neverCancelled=false;
    const auto readIndexedPage=[&]() -> std::optional<SearchPage> {
        // Threshold searches express a numeric magnitude rule, not simple
        // state equality. They remain on the exact typed-observation reader.
        if(request.threshold||!cursor||!cursor->valid
            ||request.timeBasis!=QStringLiteral("receive")
            ||request.handle->timeBasis!=request.timeBasis)return {};
        SearchPage indexed;QVector<SearchObservation> merged;
        const StateValueMode valueMode=request.valueMode==Search::ValueMode::Raw
            ?StateValueMode::Raw:StateValueMode::Engineering;
        for(const auto& item:sources) {
            checkCancel();const auto source=item.toObject();
            if(source.value(QStringLiteral("raw_candidate")).toBool())return {};
            const QString session=sourcePath(source,QStringLiteral("session"));
            const QString record=sourcePath(source,QStringLiteral("record_file"));
            if(session.isEmpty()||record.isEmpty())return {};
            try {
                auto store=openStore(source);store->initialize(session,
                    request.handle->manifest.value(QStringLiteral("decoder_fingerprint")).toString(),{},{});
                ++indexed.sourceReads;
                const auto variable=store->variable(request.telemetryId);
                if(!variable||!variable->state)return {};
                QHash<qint64,Domain> domains;
                for(const auto& domain:store->domains())domains.insert(domain.key,domain);
                StateIndexReadRequest read;
                read.variableKey=variable->key;read.fromNs=fromNs;read.toNs=toNs;
                read.sequenceFrom=1;read.upperSequence=manifestInteger(source,QStringLiteral("upper_sequence"));
                read.recordFile=record;read.timeBasis=request.timeBasis;read.valueMode=valueMode;
                read.purpose=StateIndexPurpose::Search;
                read.direction=request.direction==Search::Direction::Next
                    ?PageDirection::Forward:PageDirection::Reverse;
                read.pageSize=qBound(1,qMin(limit,4096),4096);

                const bool sameSource=session==cursor->session&&record==cursor->recordFile;
                StateEventKey eventCursor;
                eventCursor.timeNs=cursor->timeNs;eventCursor.sequence=cursor->sequence;
                eventCursor.logical=cursor->logicalFrame;
                eventCursor.ordinal=cursor->observationOrdinal.value_or(0);
                if(sameSource) {
                    bool foundDomain=false;
                    for(auto domain=domains.cbegin();domain!=domains.cend();++domain) {
                        const auto& value=domain.value();
                        if(value.source==cursor->source&&value.channel==cursor->channel
                            &&value.clock==cursor->clockDomain&&value.segment==cursor->segment) {
                            eventCursor.domainKey=domain.key();foundDomain=true;break;
                        }
                    }
                    if(!foundDomain)return {};
                } else {
                    // Domain ids are local to each recording. Reproduce the
                    // old IncludeEqualFrame rule with an ordinal/domain
                    // sentinel, then apply the global cursor order below.
                    const bool later=sourceAfterCursor(session,record,*cursor);
                    const bool includeEqualFrame=request.direction==Search::Direction::Next?later:!later;
                    if(request.direction==Search::Direction::Next) {
                        eventCursor.ordinal=includeEqualFrame?std::numeric_limits<int>::min():std::numeric_limits<int>::max();
                        eventCursor.domainKey=includeEqualFrame?std::numeric_limits<qint64>::min():std::numeric_limits<qint64>::max();
                    } else {
                        eventCursor.ordinal=includeEqualFrame?std::numeric_limits<int>::max():std::numeric_limits<int>::min();
                        eventCursor.domainKey=includeEqualFrame?std::numeric_limits<qint64>::max():std::numeric_limits<qint64>::min();
                    }
                }
                read.cursor=eventCursor;
                const auto result=store->readStateIndex(read,
                    request.cancel?*request.cancel:neverCancelled);
                if(result.availability==StateIndexAvailability::Cancelled)throw std::runtime_error("CANCELLED");
                if(result.availability!=StateIndexAvailability::Complete)return {};
                indexed.hasMore|=result.hasMore;
                indexed.stateEventBlocksRead+=result.stats.eventBlocksRead;
                indexed.stateEventsRead+=result.stats.eventsRead;
                indexed.stateFineRollupsRead+=result.stats.fineRollupsRead;
                indexed.stateCoarseRollupsRead+=result.stats.coarseRollupsRead;
                indexed.stateExactObservationBlocksRead+=result.stats.exactObservationBlocksRead;
                indexed.stateExactObservationBytesRead+=result.stats.exactObservationBytesRead;
                indexed.stateIndexSqlReadNs+=result.stats.sqlReadNs;
                indexed.stateIndexReaderElapsedNs+=result.stats.readerElapsedNs;

                QVector<SearchObservation> sourceRows;
                const auto appendObservation=[&](const StateEventKey& key,const Value& value,bool hasValue,
                    bool breakBefore) -> bool {
                    const auto domain=domains.constFind(key.domainKey);
                    if(domain==domains.cend())return false;
                    auto observation=indexedObservation(key,value,hasValue,domain.value(),*variable,
                        session,record,breakBefore);
                    if(!observation.cursor.valid)return false;
                    if(observation.cursor.timeNs<fromNs||observation.cursor.timeNs>toNs)return true;
                    if(cursor) {
                        const bool after=request.direction==Search::Direction::Next
                            ?cursorLess(*cursor,observation.cursor):cursorLess(observation.cursor,*cursor);
                        if(!after)return true;
                    }
                    sourceRows.append(std::move(observation));return true;
                };
                for(const auto& event:result.events) {
                    checkCancel();
                    if(event.valueMode!=valueMode)return {};
                    if(event.kind==StateEventKind::Change||event.kind==StateEventKind::Break) {
                        if(event.hasPreviousValue
                            &&!appendObservation(event.previousKey,event.previousValue,true,false))return {};
                    }
                    const bool breakBefore=event.kind==StateEventKind::Break;
                    if(!appendObservation(event.key,event.currentValue,event.hasCurrentValue,breakBefore))return {};
                }
                std::optional<QPair<SearchObservation,SearchObservation>> denseCandidate;
                std::optional<QPair<StateEventKey,StateEventKey>> denseSpan;
                for(const auto& rollup:result.rollups) {
                    if(!rollup.hasChange||rollup.valueMode!=valueMode)continue;
                    const qint64 bucketEnd=rollup.bucketNs+rollup.widthNs;
                    const bool boundaryInBucket=rollup.recoveryCount>0
                        ||std::any_of(result.events.cbegin(),result.events.cend(),[&](const StateTransitionEvent& event){
                            return event.key.domainKey==rollup.domainKey
                                &&(event.kind==StateEventKind::Break||event.kind==StateEventKind::Recovery)
                                &&event.key.timeNs>=rollup.bucketNs&&event.key.timeNs<bucketEnd;
                        });
                    if(boundaryInBucket)continue;
                    const StateEventKey candidateKey=request.direction==Search::Direction::Next
                        ?rollup.firstChange:rollup.lastChange;
                    const auto domain=domains.constFind(candidateKey.domainKey);
                    if(domain==domains.cend()||candidateKey.domainKey!=rollup.domainKey)return {};
                    auto candidateOrder=indexedObservation(candidateKey,
                        request.direction==Search::Direction::Next?rollup.firstValue:rollup.lastValue,
                        true,domain.value(),*variable,session,record);
                    const bool after=request.direction==Search::Direction::Next
                        ?cursorLess(*cursor,candidateOrder.cursor):cursorLess(candidateOrder.cursor,*cursor);
                    if(!after||candidateKey.timeNs<fromNs||candidateKey.timeNs>toNs)continue;
                    if(denseCandidate) {
                        const bool nearer=request.direction==Search::Direction::Next
                            ?cursorLess(candidateOrder.cursor,denseCandidate->second.cursor)
                            :cursorLess(denseCandidate->second.cursor,candidateOrder.cursor);
                        if(!nearer)continue;
                    }
                    const auto beforeRead=store->observationReadStatistics();
                    const ReadRequest exactRequest{QVector<qint64>{variable->key},fromNs,toNs,read.upperSequence,false};
                    const ObservationPageKey exactKey{candidateKey.timeNs,candidateKey.sequence,
                        candidateKey.logical,candidateKey.ordinal};
                    const auto currentObservation=store->readExact(exactRequest,exactKey);
                    if(!currentObservation||currentObservation->domain!=rollup.domainKey)return {};
                    const auto previousRows=store->readDirectedPage(exactRequest,exactKey,1,
                        PageDirection::Reverse,PageBoundary::Exclusive);
                    if(previousRows.isEmpty())return {};
                    const auto previousObservation=previousRows.first();
                    if(previousObservation.domain!=currentObservation->domain)return {};
                    const auto previousDomain=domains.constFind(previousObservation.domain);
                    const auto currentDomain=domains.constFind(currentObservation->domain);
                    if(previousDomain==domains.cend()||currentDomain==domains.cend())return {};
                    auto previous=searchObservation(previousObservation,*variable,previousDomain.value(),source,request.valueMode);
                    auto current=searchObservation(*currentObservation,*variable,currentDomain.value(),source,request.valueMode);
                    if(previous.quality!=DataQuality::Valid||current.quality!=DataQuality::Valid
                        ||!StateTransitionCore::isComparableValue(previous.value)
                        ||!StateTransitionCore::isComparableValue(current.value)
                        ||!cursorContinuityMatches(previous.cursor,current.cursor)
                        ||StateTransitionCore::sameValue(previous.value,current.value))return {};
                    const Value& expected=request.direction==Search::Direction::Next?rollup.firstValue:rollup.lastValue;
                    if(!StateTransitionCore::sameValue(current.value,expected))return {};
                    const auto afterRead=store->observationReadStatistics();
                    indexed.rowsRead+=2;
                    indexed.stateExactObservationBlocksRead+=qMax<qint64>(0,afterRead.blocksRead-beforeRead.blocksRead);
                    indexed.stateExactObservationBytesRead+=qMax<qint64>(0,afterRead.payloadBytesRead-beforeRead.payloadBytesRead);
                    denseCandidate=qMakePair(std::move(previous),std::move(current));
                    denseSpan=qMakePair(rollup.firstChange,rollup.lastChange);
                }
                if(denseCandidate&&denseSpan) {
                    sourceRows.erase(std::remove_if(sourceRows.begin(),sourceRows.end(),[&](const SearchObservation& observation){
                        const auto& key=observation.cursor;
                        return cursorContinuityMatches(key,denseCandidate->second.cursor)
                            &&key.timeNs>=denseSpan->first.timeNs&&key.timeNs<=denseSpan->second.timeNs;
                    }),sourceRows.end());
                    if(request.direction==Search::Direction::Next) {
                        if(cursorLess(*cursor,denseCandidate->first.cursor))sourceRows.append(denseCandidate->first);
                        sourceRows.append(denseCandidate->second);
                    } else {
                        sourceRows.append(denseCandidate->second);
                        if(cursorLess(denseCandidate->first.cursor,*cursor))sourceRows.append(denseCandidate->first);
                    }
                }
                merged.reserve(merged.size()+sourceRows.size());
                for(auto& observation:sourceRows)merged.append(std::move(observation));
            } catch(const std::exception& exception) {
                if(QString::fromUtf8(exception.what())==QStringLiteral("CANCELLED")
                    ||QString::fromUtf8(exception.what())==QStringLiteral("STALE_GENERATION"))throw;
                return {};
            }
        }
        std::stable_sort(merged.begin(),merged.end(),[&](const SearchObservation& left,const SearchObservation& right){
            return request.direction==Search::Direction::Next
                ?cursorLess(left.cursor,right.cursor):cursorLess(right.cursor,left.cursor);
        });
        QVector<SearchObservation> unique;unique.reserve(merged.size());
        for(auto& observation:merged) {
            if(!unique.isEmpty()&&sameObservationIdentity(unique.back().cursor,observation.cursor)) {
                unique.back().breakBefore|=observation.breakBefore;
                continue;
            }
            unique.append(std::move(observation));
        }
        if(unique.size()>limit) {indexed.hasMore=true;unique.resize(limit);}
        indexed.rows=std::move(unique);indexed.intervalNs=total.nsecsElapsed();
        return indexed;
    };
    if(auto indexed=readIndexedPage())return *indexed;
    for(const auto& item:sources) {
        checkCancel();const auto source=item.toObject();
        if(source.value(QStringLiteral("raw_candidate")).toBool()) {
            page.error=QStringLiteral("该历史结果是 Raw 诊断候选，没有可增量定位的持久化 typed observations；请先使用正式 Production 方式重新查询。");
            return page;
        }
        if(source.value(QStringLiteral("sample_store")).toString()!=QStringLiteral("persistent-observations-v1")) {
            page.error=sourceFailure(source.value(QStringLiteral("session")).toString(),QStringLiteral("所选遥测没有完整持久化观测存储。"));
            return page;
        }
        const QString session=sourcePath(source,QStringLiteral("session"));
        const QString record=sourcePath(source,QStringLiteral("record_file"));
        if(session.isEmpty()||record.isEmpty()) {
            page.error=sourceFailure(session,QStringLiteral("固定记录身份缺失。"));return page;
        }
        auto store=openStore(source);store->initialize(session,
            request.handle->manifest.value(QStringLiteral("decoder_fingerprint")).toString(),{},{});
        ++page.sourceReads;
        const auto variable=store->variable(request.telemetryId);
        if(!variable) {
            page.error=sourceFailure(session,QStringLiteral("所选遥测定义不在该固定样本源中。"));return page;
        }
        const QString backend=source.value(QStringLiteral("backend")).toString();
        if(backend!=QStringLiteral("sqlite")) {
            page.error=sourceFailure(session,QStringLiteral("样本源后端身份无效。"));return page;
        }
        const qint64 upper=manifestInteger(source,QStringLiteral("upper_sequence"));
        ReadRequest read{QVector<qint64>{variable->key},fromNs,toNs,upper,false};
        std::optional<ObservationPageKey> key;
        PageBoundary boundary=PageBoundary::Exclusive;
        if(cursor&&cursor->valid) {
            key=ObservationPageKey{cursor->timeNs,cursor->sequence,cursor->logicalFrame,cursor->observationOrdinal};
            const bool sameFrozenSource=session==cursor->session&&record==cursor->recordFile;
            if(!sameFrozenSource) {
                const bool later=sourceAfterCursor(session,record,*cursor);
                const bool includeEqual=request.direction==Search::Direction::Next?later:!later;
                if(includeEqual)boundary=PageBoundary::IncludeEqualFrame;
            }
        }
        const auto rows=store->readDirectedPage(read,key,limit,direction,boundary);
        page.rowsRead+=rows.size();
        if(rows.size()>=qMin(limit,4096))page.hasMore=true;
        QHash<qint64,Domain> domainsByKey;
        for(const auto& domain:store->domains())domainsByKey.insert(domain.key,domain);
        for(const auto& row:rows) {
            const auto domain=domainsByKey.constFind(row.domain);
            if(domain==domainsByKey.cend()) {
                page.error=sourceFailure(session,QStringLiteral("样本缺少来源域字典。"));return page;
            }
            auto decoded=searchObservation(row,*variable,domain.value(),source,request.valueMode);
            if(cursor&&cursor->valid) {
                const bool after=request.direction==Search::Direction::Next
                    ?cursorLess(*cursor,decoded.cursor):cursorLess(decoded.cursor,*cursor);
                if(!after)continue;
            }
            merged.append(std::move(decoded));
        }
    }
    std::stable_sort(merged.begin(),merged.end(),[&](const SearchObservation& left,const SearchObservation& right){
        return request.direction==Search::Direction::Next
            ?cursorLess(left.cursor,right.cursor):cursorLess(right.cursor,left.cursor);
    });
    if(merged.size()>limit) {page.hasMore=true;merged.resize(limit);}
    page.rows=std::move(merged);page.intervalNs=total.nsecsElapsed();
    return page;
}

bool validateHandle(const Search::Request& request,qint64 fromNs,qint64 toNs,QString* error)
{
    if(!request.handle){if(error)*error=QStringLiteral("历史查询数据句柄不可用。");return false;}
    const auto& manifest=request.handle->manifest;
    if(manifest.value(QStringLiteral("state")).toString()!=QStringLiteral("COMPLETED")) {
        if(error)*error=QStringLiteral("历史查询尚未证明所选遥测观测完整，不能定位状态变化。");return false;
    }
    if(manifest.value(QStringLiteral("sample_store")).toString()!=QStringLiteral("persistent-observations-v1")) {
        if(error)*error=QStringLiteral("该历史结果没有正式 Production typed-observation 存储；请先使用正式 Production 方式重新查询。");return false;
    }
    if(request.timeBasis!=QStringLiteral("receive")||request.handle->timeBasis!=request.timeBasis) {
        if(error)*error=QStringLiteral("当前持久化历史状态变化定位只支持查询使用的 receive 时间基准。");return false;
    }
    if(request.telemetryId.isEmpty()||!request.handle->telemetryIds.contains(request.telemetryId)) {
        if(error)*error=QStringLiteral("所选遥测不属于当前固定历史查询。 ");return false;
    }
    if(fromNs>toNs){if(error)*error=QStringLiteral("历史状态变化定位范围无效。");return false;}
    const auto sources=manifest.value(QStringLiteral("sources")).toArray();
    if(sources.isEmpty()){if(error)*error=QStringLiteral("固定历史查询没有可读取的样本源。");return false;}
    const QString fingerprint=manifest.value(QStringLiteral("decoder_fingerprint")).toString();
    for(const auto& item:sources) {
        const auto source=item.toObject();
        if(source.value(QStringLiteral("raw_candidate")).toBool()) {
            if(error)*error=QStringLiteral("该历史结果是 Raw 诊断候选，没有可增量定位的持久化 typed observations；请先使用正式 Production 方式重新查询。");return false;
        }
        const QString session=sourcePath(source,QStringLiteral("session"));
        const QString record=sourcePath(source,QStringLiteral("record_file"));
        const QString file=sourcePath(source,QStringLiteral("file"));
        if(source.value(QStringLiteral("sample_store")).toString()!=QStringLiteral("persistent-observations-v1")
            ||session.isEmpty()||record.isEmpty()||file.isEmpty()) {
            if(error)*error=sourceFailure(session,QStringLiteral("正式查询所需的固定观测源不完整。"));return false;
        }
        try {
            auto store=openStore(source);store->initialize(session,fingerprint,{},{});
            const auto variable=store->variable(request.telemetryId);
            if(!variable) {
                if(error)*error=sourceFailure(session,QStringLiteral("所选遥测的观察覆盖证明缺失。"));return false;
            }
            HistoryRecordReader raw(record);
            const auto identity=raw.recordingMetadata();
            const qint64 upper=manifestInteger(source,QStringLiteral("upper_sequence"));
            if(identity.sessionId!=session||identity.upperSequence<upper) {
                if(error)*error=sourceFailure(session,QStringLiteral("固定原始记录身份或提交上界已变化。"));return false;
            }
            const auto packets=raw.packetRange(fromNs,toNs,upper);
            if(packets.packetCount>0&&!coverageIncludes(store->coverage(variable->key,upper),
                    packets.firstSequence,packets.lastSequence)) {
                if(error)*error=sourceFailure(session,QStringLiteral("所选遥测的持久观测没有覆盖完整查询区间；请重新执行正式历史查询。"));return false;
            }
        } catch(const std::exception& exception) {
            if(error)*error=sourceFailure(session,QString::fromUtf8(exception.what()));return false;
        }
    }
    return true;
}

std::optional<SearchObservation> exactHandleAnchor(const Search::Request& request,
    qint64 fromNs,qint64 toNs,QString* error)
{
    const auto sources=request.handle->manifest.value(QStringLiteral("sources")).toArray();
    for(const auto& item:sources) {
        const auto source=item.toObject();
        if(source.value(QStringLiteral("raw_candidate")).toBool())continue;
        if(source.value(QStringLiteral("session")).toString()!=request.cursor.session
            ||source.value(QStringLiteral("record_file")).toString()!=request.cursor.recordFile)continue;
        try {
            auto store=openStore(source);store->initialize(request.cursor.session,
                request.handle->manifest.value(QStringLiteral("decoder_fingerprint")).toString(),{},{});
            const auto variable=store->variable(request.telemetryId);
            if(!variable)break;
            ReadRequest read{QVector<qint64>{variable->key},fromNs,toNs,manifestInteger(source,QStringLiteral("upper_sequence")),false};
            const ObservationPageKey identity{request.cursor.timeNs,request.cursor.sequence,
                request.cursor.logicalFrame,request.cursor.observationOrdinal};
            const auto observation=store->readExact(read,identity);
            if(!observation)break;
            QHash<qint64,Domain> domains;
            for(const auto& domain:store->domains())domains.insert(domain.key,domain);
            const auto domain=domains.constFind(observation->domain);
            if(domain==domains.cend())break;
            auto result=searchObservation(*observation,*variable,domain.value(),source,request.valueMode);
            const auto checkOptional=[&](const QString& provided,const QString& actual){return provided.isEmpty()||provided==actual;};
            if(!checkOptional(request.cursor.source,result.cursor.source)
                ||!checkOptional(request.cursor.channel,result.cursor.channel)
                ||!checkOptional(request.cursor.clockDomain,result.cursor.clockDomain)
                ||(!request.cursor.timeSegment.isEmpty()&&request.cursor.timeSegment!=result.cursor.session+QLatin1Char(':')+QString::number(result.cursor.segment)))break;
            return result;
        } catch(const std::exception& exception) {
            if(error)*error=sourceFailure(request.cursor.session,QString::fromUtf8(exception.what()));return {};
        }
    }
    if(error&&error->isEmpty())*error=QStringLiteral("当前图上游标不属于这份固定的完整观测结果。");
    return {};
}

bool plotSampleMatchesCursor(const TelemetryPlotSample& sample,const Search::Cursor& cursor)
{
    return sample.receiveTimestampNs==cursor.timeNs&&sample.physicalSequence==cursor.sequence
        &&sample.logicalFrame==cursor.logicalFrame
        &&(cursor.session.isEmpty()||sample.recordingSessionId==cursor.session)
        &&(cursor.recordFile.isEmpty()||sample.recordFile==cursor.recordFile)
        &&(cursor.source.isEmpty()||sample.source==cursor.source)
        &&(cursor.channel.isEmpty()||sample.channel==cursor.channel)
        &&(cursor.clockDomain.isEmpty()||sample.clockDomain==cursor.clockDomain)
        &&(cursor.timeSegment.isEmpty()||sample.timeSegment==cursor.timeSegment);
}

qsizetype findPlotAnchor(const QVector<TelemetryPlotSample>& samples,const Search::Request& request,
    qint64 fromNs,qint64 toNs,QString* error)
{
    if(samples.isEmpty())return -1;
    if(request.cursor.valid) {
        auto begin=std::lower_bound(samples.cbegin(),samples.cend(),request.cursor.timeNs,
            [](const TelemetryPlotSample& sample,qint64 time){return sample.receiveTimestampNs<time;});
        for(auto it=begin;it!=samples.cend()&&it->receiveTimestampNs==request.cursor.timeNs;++it) {
            if(!plotSampleMatchesCursor(*it,request.cursor))continue;
            if(it->receiveTimestampNs<fromNs||it->receiveTimestampNs>toNs)continue;
            return it-samples.cbegin();
        }
        if(error)*error=QStringLiteral("当前图上游标不属于这份完整内存历史数据。");
        return -1;
    }
    const qint64 anchor=request.anchorNs.value_or(request.direction==Search::Direction::Next?fromNs:toNs);
    if(request.direction==Search::Direction::Next) {
        auto it=std::lower_bound(samples.cbegin(),samples.cend(),anchor,
            [](const TelemetryPlotSample& sample,qint64 time){return sample.receiveTimestampNs<time;});
        while(it!=samples.cend()&&it->receiveTimestampNs<=toNs) {
            if(it->receiveTimestampNs>=fromNs)return it-samples.cbegin();
            ++it;
        }
    } else {
        auto it=std::upper_bound(samples.cbegin(),samples.cend(),anchor,
            [](qint64 time,const TelemetryPlotSample& sample){return time<sample.receiveTimestampNs;});
        while(it!=samples.cbegin()) {
            --it;
            if(it->receiveTimestampNs<fromNs)break;
            if(it->receiveTimestampNs<=toNs)return it-samples.cbegin();
        }
    }
    return -1;
}

bool validateRequest(const Search::Request& request,QString* error)
{
    if(request.seriesId.trimmed().isEmpty()||request.telemetryId.trimmed().isEmpty()) {
        if(error)*error=QStringLiteral("状态变化定位缺少稳定序列或遥测标识。");return false;
    }
    if(request.fromNs>request.toNs) {
        if(error)*error=QStringLiteral("历史状态变化定位范围无效。");return false;
    }
    if(request.threshold&&(!std::isfinite(*request.threshold)||*request.threshold<=0.0)) {
        if(error)*error=QStringLiteral("最小变化幅度必须是有限正数。");return false;
    }
    if(request.timeBasis!=QStringLiteral("receive")) {
        if(error)*error=QStringLiteral("当前历史状态变化定位只支持 receive 时间基准。");return false;
    }
    return true;
}

bool shouldCancel(const Search::Request& request)
{
    return (request.cancel&&request.cancel->load(std::memory_order_relaxed))
        ||(request.currentGeneration&&request.currentGeneration->load(std::memory_order_relaxed)!=request.generation);
}

Search::Status cancelledStatus(const Search::Request& request)
{
    Q_UNUSED(request);
    return Search::Status::Cancelled;
}

bool matches(const RequestIdentity& identity,const Search::Request& request)
{
    const QString resultFile=request.handle?request.handle->resultFile:QString{};
    const QString queryIdentity=request.handle?request.handle->resultFile:QString{};
    return identity.resultFile==resultFile&&identity.querySessionIdentity==queryIdentity
        &&identity.seriesId==request.seriesId&&identity.telemetryId==request.telemetryId
        &&identity.timeBasis==request.timeBasis&&identity.valueMode==request.valueMode
        &&identity.direction==request.direction&&identity.cursorIsStateChange==request.cursorIsStateChange
        &&identity.fromNs==request.fromNs
        &&identity.toNs==request.toNs&&identity.anchorNs==request.anchorNs
        &&identity.threshold==request.threshold&&identity.generation==request.generation;
}

RequestIdentity identityFor(const Search::Request& request)
{
    RequestIdentity identity;
    identity.resultFile=request.handle?request.handle->resultFile:QString{};
    identity.querySessionIdentity=request.handle?request.handle->resultFile:QString{};
    identity.seriesId=request.seriesId;identity.telemetryId=request.telemetryId;
    identity.timeBasis=request.timeBasis;identity.valueMode=request.valueMode;
    identity.direction=request.direction;identity.cursorIsStateChange=request.cursorIsStateChange;
    identity.fromNs=request.fromNs;identity.toNs=request.toNs;
    identity.anchorNs=request.anchorNs;identity.threshold=request.threshold;identity.generation=request.generation;
    return identity;
}

bool isValidObservation(const SearchObservation& observation)
{
    return observation.quality==DataQuality::Valid&&isScalarNumeric(observation.value);
}

void setResultCursor(Search::Result* result,const Search::Cursor& cursor)
{
    result->cursor=cursor;result->hasCursor=cursor.valid;
}

bool transitionFound(const SearchObservation& earlier,const SearchObservation& later,
    const Search::Request& request)
{
    if(request.threshold)return deltaAtLeast(earlier.value,later.value,*request.threshold);
    return !equalValues(earlier.value,later.value);
}

void setTransitionText(Search::Result* result,const SearchObservation& earlier,
    const SearchObservation& later)
{
    result->oldValueText=earlier.displayText;result->newValueText=later.displayText;
    result->plotValue=later.value.number();
}

} // namespace

struct HistoryStateChangeSearch::Continuation::Impl {
    RequestIdentity identity;
    std::shared_ptr<const HistoryQueryDataHandle> handle;
    Cursor cursor;
    qint64 fromNs=0,toNs=0;
    std::optional<SearchObservation> baseline;
    bool baselineValid=false;
    bool skipCurrentEdge=false;
    bool initialized=false;
    bool exhausted=false;
    bool memoryMode=false;
    quintptr memoryAddress=0;
    qsizetype memoryCount=0;
    qsizetype memoryIndex=-1;
    QVector<SearchObservation> pending;
    qsizetype pendingIndex=0;
    bool pendingHasMore=false;
};

HistoryStateChangeSearch::Continuation::Continuation():impl_(std::make_shared<Impl>()) {}
HistoryStateChangeSearch::Continuation::~Continuation()=default;

namespace {
void initializeState(Search::Continuation::Impl& state,const Search::Request& request,
    const SearchObservation& anchor,bool memoryMode=false)
{
    state.identity=identityFor(request);state.handle=request.handle;state.cursor=anchor.cursor;
    state.baseline=anchor;state.baselineValid=isValidObservation(anchor);
    state.skipCurrentEdge=request.direction==Search::Direction::Previous&&request.cursorIsStateChange;
    state.initialized=true;state.exhausted=false;state.memoryMode=memoryMode;
    state.pending.clear();state.pendingIndex=0;state.pendingHasMore=false;
}

Search::Result advanceHandle(const Search::Request& request,
    std::shared_ptr<Search::Continuation> continuation)
{
    Search::Result result;QElapsedTimer timer;timer.start();
    QString error;
    if(!validateRequest(request,&error)){result.status=Search::Status::Error;result.error=error;return result;}
    if(!request.handle){result.status=Search::Status::Error;result.error=QStringLiteral("历史查询数据句柄不可用。");return result;}
    if(shouldCancel(request)){result.status=cancelledStatus(request);return result;}
    if(request.handle->timeBasis!=request.timeBasis) {
        result.status=Search::Status::Error;result.error=QStringLiteral("请求时间基准与固定历史查询不一致。");return result;
    }
    auto state=continuation?continuation:std::make_shared<Search::Continuation>();
    auto& impl=*state->impl_;
    if(!impl.initialized||impl.memoryMode||!matches(impl.identity,request)) {
        const auto& manifest=request.handle->manifest;
        const qint64 from=qMax(request.fromNs,request.handle->fromNs);
        const qint64 to=qMin(request.toNs,request.handle->toNs);
        if(from>to){result.status=Search::Status::Exhausted;result.continuation=state;return result;}
        if(!validateHandle(request,from,to,&error)) {result.status=Search::Status::Error;result.error=error;return result;}
        SearchObservation anchor;
        if(request.cursor.valid) {
            auto exact=exactHandleAnchor(request,from,to,&error);
            if(!exact){result.status=Search::Status::Error;result.error=error;return result;}
            anchor=*exact;
            if(!cursorMatchesRequest(anchor.cursor,request.cursor)) {
                result.status=Search::Status::Error;result.error=QStringLiteral("当前图上游标与固定历史样本身份不匹配。");return result;
            }
        } else {
            const qint64 anchorTime=qBound(from,request.anchorNs.value_or(request.direction==Search::Direction::Next?from:to),to);
            const qint64 readFrom=request.direction==Search::Direction::Next?anchorTime:from;
            const qint64 readTo=request.direction==Search::Direction::Next?to:anchorTime;
            auto page=readHandlePage(request,nullptr,readFrom,readTo,1);
            result.diagnostics.observationRowsRead+=page.rowsRead;result.diagnostics.sourceReads+=page.sourceReads;
            result.diagnostics.stateEventBlocksRead+=page.stateEventBlocksRead;
            result.diagnostics.stateEventsRead+=page.stateEventsRead;
            result.diagnostics.stateFineRollupsRead+=page.stateFineRollupsRead;
            result.diagnostics.stateCoarseRollupsRead+=page.stateCoarseRollupsRead;
            result.diagnostics.stateExactObservationBlocksRead+=page.stateExactObservationBlocksRead;
            result.diagnostics.stateExactObservationBytesRead+=page.stateExactObservationBytesRead;
            result.diagnostics.stateIndexSqlReadNs+=page.stateIndexSqlReadNs;
            result.diagnostics.stateIndexReaderElapsedNs+=page.stateIndexReaderElapsedNs;
            result.diagnostics.intervalNs+=page.intervalNs;
            if(!page.error.isEmpty()){result.status=Search::Status::Error;result.error=page.error;return result;}
            if(page.rows.isEmpty()) {result.status=Search::Status::Exhausted;result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;}
            anchor=page.rows.first();
        }
        initializeState(impl,request,anchor);impl.fromNs=from;impl.toNs=to;
    }
    result.continuation=state;
    if(impl.exhausted) {
        result.status=Search::Status::Exhausted;setResultCursor(&result,impl.cursor);
        result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
    }
    const int budget=qBound(1,request.maxObservationsPerCall,100000);
    const int pageSize=qBound(1,qMin(request.pageSize,budget),4096);
    int processed=0;
    while(processed<budget) {
        if(shouldCancel(request)){result.status=cancelledStatus(request);setResultCursor(&result,impl.cursor);result.continuation=state;result.diagnostics.intervalNs=timer.nsecsElapsed();return result;}
        if(impl.pendingIndex>=impl.pending.size()) {
            impl.pending.clear();impl.pendingIndex=0;
            const int wanted=qMax(1,qMin(pageSize,budget-processed));
            auto page=readHandlePage(request,&impl.cursor,impl.fromNs,impl.toNs,wanted);
            result.diagnostics.observationRowsRead+=page.rowsRead;result.diagnostics.sourceReads+=page.sourceReads;
            result.diagnostics.stateEventBlocksRead+=page.stateEventBlocksRead;
            result.diagnostics.stateEventsRead+=page.stateEventsRead;
            result.diagnostics.stateFineRollupsRead+=page.stateFineRollupsRead;
            result.diagnostics.stateCoarseRollupsRead+=page.stateCoarseRollupsRead;
            result.diagnostics.stateExactObservationBlocksRead+=page.stateExactObservationBlocksRead;
            result.diagnostics.stateExactObservationBytesRead+=page.stateExactObservationBytesRead;
            result.diagnostics.stateIndexSqlReadNs+=page.stateIndexSqlReadNs;
            result.diagnostics.stateIndexReaderElapsedNs+=page.stateIndexReaderElapsedNs;
            result.diagnostics.pagesRead++;result.diagnostics.intervalNs+=page.intervalNs;
            if(!page.error.isEmpty()){result.status=Search::Status::Error;result.error=page.error;setResultCursor(&result,impl.cursor);result.continuation=state;return result;}
            if(page.rows.isEmpty()) {
                impl.exhausted=true;result.status=Search::Status::Exhausted;setResultCursor(&result,impl.cursor);
                result.continuation=state;result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;
            }
            impl.pending=std::move(page.rows);impl.pendingHasMore=page.hasMore;
        }
        const auto candidate=impl.pending.at(impl.pendingIndex++);++processed;
        if(sameObservationIdentity(candidate.cursor,impl.cursor))continue;
        if(candidate.breakBefore) {
            impl.cursor=candidate.cursor;impl.baseline=candidate;
            impl.baselineValid=isValidObservation(candidate);
            result.status=Search::Status::Boundary;setResultCursor(&result,impl.cursor);
            result.continuation=state;result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;
        }
        if(impl.baseline&&isValidObservation(*impl.baseline)&&isValidObservation(candidate)
            &&!cursorContinuityMatches(impl.baseline->cursor,candidate.cursor)) {
            impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;
            result.status=Search::Status::Boundary;setResultCursor(&result,impl.cursor);
            result.continuation=state;result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;
        }
        if(!isValidObservation(candidate)) {
            impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=false;
            result.status=Search::Status::Boundary;setResultCursor(&result,impl.cursor);
            result.continuation=state;result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;
        }
        if(!impl.baselineValid) {
            impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;continue;
        }
        const bool changed=request.direction==Search::Direction::Next
            ?transitionFound(*impl.baseline,candidate,request)
            :transitionFound(candidate,*impl.baseline,request);
        if(changed) {
            if(impl.skipCurrentEdge) {
                impl.skipCurrentEdge=false;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;continue;
            }
            if(request.direction==Search::Direction::Next)setTransitionText(&result,*impl.baseline,candidate);
            else setTransitionText(&result,candidate,*impl.baseline);
            if(request.direction==Search::Direction::Next) {
                impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;
            }
            // Reverse navigation points to the earlier transition's new state
            // observation, which is the later member of the differing pair.
            result.status=Search::Status::Found;setResultCursor(&result,
                request.direction==Search::Direction::Next?impl.cursor:impl.baseline->cursor);
            result.continuation=state;result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;
        }
        impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;
    }
    if(impl.pendingIndex>=impl.pending.size()&&!impl.pendingHasMore) {
        impl.exhausted=true;result.status=Search::Status::Exhausted;
    } else result.status=Search::Status::Continue;
    setResultCursor(&result,impl.cursor);result.continuation=state;
    result.diagnostics.intervalNs+=timer.nsecsElapsed();return result;
}

Search::Result advanceMemory(const Search::Request& request,const VtmPlot::PlotDataSet& data,
    std::shared_ptr<Search::Continuation> continuation)
{
    Search::Result result;QElapsedTimer timer;timer.start();QString error;
    if(!validateRequest(request,&error)){result.status=Search::Status::Error;result.error=error;return result;}
    if(data.windowed){result.status=Search::Status::Error;result.error=QStringLiteral("状态变化定位不能使用降采样或 windowed plot 数据。");return result;}
    const auto samplesIt=data.samples.constFind(request.telemetryId);
    if(samplesIt==data.samples.cend()){result.status=Search::Status::Error;result.error=QStringLiteral("完整内存历史中没有所选遥测序列。");return result;}
    const auto& samples=samplesIt.value();
    if(shouldCancel(request)){result.status=cancelledStatus(request);return result;}
    auto state=continuation?continuation:std::make_shared<Search::Continuation>();auto& impl=*state->impl_;
    const quintptr address=reinterpret_cast<quintptr>(&data);
    const bool identityMatches=impl.initialized&&impl.memoryMode&&impl.memoryAddress==address
        &&impl.memoryCount==samples.size()&&impl.identity.seriesId==request.seriesId
        &&impl.identity.telemetryId==request.telemetryId&&impl.identity.valueMode==request.valueMode
        &&impl.identity.timeBasis==request.timeBasis&&impl.identity.direction==request.direction
        &&impl.identity.cursorIsStateChange==request.cursorIsStateChange
        &&impl.identity.fromNs==request.fromNs&&impl.identity.toNs==request.toNs
        &&impl.identity.anchorNs==request.anchorNs&&impl.identity.threshold==request.threshold
        &&impl.identity.generation==request.generation;
    if(!identityMatches) {
        const qsizetype anchorIndex=findPlotAnchor(samples,request,request.fromNs,request.toNs,&error);
        if(anchorIndex<0) {
            result.status=error.isEmpty()?Search::Status::Exhausted:Search::Status::Error;
            result.error=error;result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
        }
        auto anchor=searchObservation(samples.at(anchorIndex),request.valueMode);
        initializeState(impl,request,anchor,true);impl.memoryAddress=address;impl.memoryCount=samples.size();impl.memoryIndex=anchorIndex;
    }
    result.continuation=state;
    if(impl.exhausted){result.status=Search::Status::Exhausted;setResultCursor(&result,impl.cursor);result.diagnostics.intervalNs=timer.nsecsElapsed();return result;}
    const int budget=qBound(1,request.maxObservationsPerCall,100000);int processed=0;
    while(processed<budget) {
        if(shouldCancel(request)){result.status=cancelledStatus(request);setResultCursor(&result,impl.cursor);result.continuation=state;result.diagnostics.intervalNs=timer.nsecsElapsed();return result;}
        const qsizetype next=impl.memoryIndex+(request.direction==Search::Direction::Next?1:-1);
        if(next<0||next>=samples.size()||samples.at(next).receiveTimestampNs<request.fromNs||samples.at(next).receiveTimestampNs>request.toNs) {
            impl.exhausted=true;result.status=Search::Status::Exhausted;setResultCursor(&result,impl.cursor);
            result.continuation=state;result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
        }
        const auto candidate=searchObservation(samples.at(next),request.valueMode);++processed;
        ++result.diagnostics.observationRowsRead;
        const bool crossesKnownGap=impl.baseline&&VtmPlot::crossesGap(data,
            impl.baseline->cursor.timeNs,candidate.cursor.timeNs,candidate.cursor.clockDomain,
            candidate.cursor.timeSegment,candidate.cursor.session,candidate.cursor.source,candidate.cursor.channel);
        if(candidate.breakBefore||(impl.baseline&&impl.baseline->breakBefore)||crossesKnownGap) {
            impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;
            impl.baselineValid=isValidObservation(candidate);
            result.status=Search::Status::Boundary;setResultCursor(&result,impl.cursor);result.continuation=state;
            result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
        }
        if(impl.baseline&&isValidObservation(*impl.baseline)&&isValidObservation(candidate)
            &&!cursorContinuityMatches(impl.baseline->cursor,candidate.cursor)) {
            impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;
            result.status=Search::Status::Boundary;setResultCursor(&result,impl.cursor);result.continuation=state;
            result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
        }
        if(!isValidObservation(candidate)) {
            impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=false;
            result.status=Search::Status::Boundary;setResultCursor(&result,impl.cursor);result.continuation=state;
            result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
        }
        if(!impl.baselineValid) {
            impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;continue;
        }
        const bool changed=request.direction==Search::Direction::Next
            ?transitionFound(*impl.baseline,candidate,request)
            :transitionFound(candidate,*impl.baseline,request);
        if(changed) {
            if(impl.skipCurrentEdge) {
                impl.skipCurrentEdge=false;impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;continue;
            }
            if(request.direction==Search::Direction::Next)setTransitionText(&result,*impl.baseline,candidate);
            else setTransitionText(&result,candidate,*impl.baseline);
            if(request.direction==Search::Direction::Next) {
                impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;
            }
            result.status=Search::Status::Found;setResultCursor(&result,
                request.direction==Search::Direction::Next?impl.cursor:impl.baseline->cursor);result.continuation=state;
            result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
        }
        impl.memoryIndex=next;impl.cursor=candidate.cursor;impl.baseline=candidate;impl.baselineValid=true;
    }
    result.status=Search::Status::Continue;setResultCursor(&result,impl.cursor);result.continuation=state;
    result.diagnostics.intervalNs=timer.nsecsElapsed();return result;
}
} // namespace

HistoryStateChangeSearch::Result HistoryStateChangeSearch::advance(const Request& request,
    std::shared_ptr<Continuation> continuation)
{
    try {return advanceHandle(request,std::move(continuation));}
    catch(const std::exception& exception) {
        Result result;const QString message=QString::fromUtf8(exception.what());
        if(message==QStringLiteral("CANCELLED")||message==QStringLiteral("STALE_GENERATION"))
            result.status=Status::Cancelled;
        else {result.status=Status::Error;result.error=message;}
        return result;
    }
}

HistoryStateChangeSearch::Result HistoryStateChangeSearch::advance(const Request& request,
    const VtmPlot::PlotDataSet& fullData,std::shared_ptr<Continuation> continuation)
{
    try {return advanceMemory(request,fullData,std::move(continuation));}
    catch(const std::exception& exception) {
        Result result;const QString message=QString::fromUtf8(exception.what());
        if(message==QStringLiteral("CANCELLED")||message==QStringLiteral("STALE_GENERATION"))
            result.status=Status::Cancelled;
        else {result.status=Status::Error;result.error=message;}
        return result;
    }
}

} // namespace VtmHistory
