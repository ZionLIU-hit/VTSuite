#pragma once
#include "plot/PlotDataSet.h"
#include "HistorySql.h"
#include <QMutex>
#include <QMutexLocker>
#include <QHash>
#include <QSet>
#include <array>
// One process budget shared by completed datasets, query staging and codec
// buffers. Shared dataset owners retain one reservation, irrespective of pages.
namespace HistoryPlotMemory {
inline QMutex mutex;
inline qint64 usedBytes=0,peakBytes=0;
// The measured one-day / 11-variable PlotDataSet already exceeds 1 GiB.
// Keep that supported workload admissible while bounding all historical owners.
inline constexpr qint64 limitBytes=2LL*1024*1024*1024;
class QueryBatch;
class Reservation {
    qint64 bytes_=0;
    QSet<const void*> allocations_;
    friend class QueryBatch;
    // Query-only chunk reservation: retain strict global admission, but allow a
    // final partial chunk when less than the preferred block remains available.
    qint64 reserveQueryChunk(qint64 minimum, qint64 preferred) {
        QMutexLocker guard(&mutex);
        const qint64 available=limitBytes-usedBytes;
        if(minimum>available)HistorySql::fail(QStringLiteral("历史图像内存预算不足；请关闭不再使用的图页或减少查询变量。当前 %1 MiB，申请 %2 MiB，上限 %3 MiB；查询范围未缩小。")
            .arg(usedBytes/1048576).arg((minimum+1048575)/1048576).arg(limitBytes/1048576));
        const qint64 granted=qMin(available,qMax(minimum,preferred));
        bytes_+=granted;usedBytes+=granted;peakBytes=qMax(peakBytes,usedBytes);
        return granted;
    }
    void releaseQueryRemainder(qint64 bytes) {
        if(bytes<=0)return;
        QMutexLocker guard(&mutex);bytes_-=bytes;usedBytes-=bytes;
    }
public:
    Reservation()=default;
    Reservation(const Reservation&)=delete;
    Reservation& operator=(const Reservation&)=delete;
    ~Reservation(){QMutexLocker guard(&mutex);usedBytes-=bytes_;}
    void addLocked(qint64 bytes){
        if(bytes<=0)return;
        if(bytes>limitBytes-usedBytes)HistorySql::fail(QStringLiteral("历史图像内存预算不足；请关闭不再使用的图页或减少查询变量。当前 %1 MiB，申请 %2 MiB，上限 %3 MiB；查询范围未缩小。")
            .arg(usedBytes/1048576).arg((bytes+1048575)/1048576).arg(limitBytes/1048576));
        bytes_+=bytes;usedBytes+=bytes;peakBytes=qMax(peakBytes,usedBytes);}
public:
    void add(qint64 bytes){if(bytes<=0)return;QMutexLocker guard(&mutex);addLocked(bytes);}
    void sample(const TelemetryPlotSample& s) {
        // QString/QByteArray implicit sharing is real ownership. Count each
        // allocation once, including the reservation's allocation set, rather
        // than charging a long shared record path for every observation.
        // The lock also serializes concurrent parallel-plot workers.
        QMutexLocker guard(&mutex);
        qint64 bytes=sizeof(s)*2; // vector growth + per-point/render allowance
        const auto text=[&](const QString& value){if(value.isEmpty())return;const void* pointer=value.constData();if(!allocations_.contains(pointer)){allocations_.insert(pointer);bytes+=2*qMax(value.size(),value.capacity())+80;}};
        for(const QString* value:{&s.telemetryId,&s.logicalRaw,&s.clockDomain,&s.timeSegment,&s.frameKey,&s.recordingSessionId,&s.quality,&s.stateText,&s.rawExactText,&s.source,&s.channel,&s.recordFile,&s.exactEngineeringText,&s.logicalRawHex,&s.stateActivityMinimumExactText,&s.stateActivityMaximumExactText})text(*value);
        if(!s.sourceRawBytes.isEmpty()){const void* pointer=s.sourceRawBytes.constData();if(!allocations_.contains(pointer)){allocations_.insert(pointer);bytes+=qMax(s.sourceRawBytes.size(),s.sourceRawBytes.capacity())+80;}}
        addLocked(bytes);
    }
    void gap(const VtmPlot::TimeGap& value) {
        QMutexLocker guard(&mutex);
        qint64 bytes=sizeof(value)*2;
        for(const QString* text:{&value.clockDomain,&value.timeSegment,&value.recordingSessionId,&value.source,&value.channel}) {
            if(text->isEmpty())continue;const void* pointer=text->constData();
            if(!allocations_.contains(pointer)){allocations_.insert(pointer);bytes+=2*qMax(text->size(),text->capacity())+80;}
        }
        addLocked(bytes);
    }
    qint64 bytes() const{return bytes_;}
};
// Optional ordinary-query writer. Use one writer for its dataset. The reference
// overload requires its owner to outlive the writer; the shared overload retains
// its non-null owner until writer destruction. Existing Reservation::add/sample/gap callers,
// including replay cursor quotas, keep their original immediate semantics.
//
// Admission happens before QSet growth / vector append. bytes() and diagnostics
// include both consumed bytes and the unused admitted block until finish(). The
// original Reservation owner retains consumed bytes after the writer is gone.
class QueryBatch {
    std::shared_ptr<Reservation> ownerKeepAlive_;
    Reservation& owner_;
    qint64 blockBytes_,remaining_=0;
    // Fixed-size last-allocation caches share only the latest value per field.
    // A hit therefore refers to an allocation that is still alive and was
    // already charged. No global string cache or content interning is created.
    std::array<QString,16> recentText_;
    QByteArray recentRaw_;
    struct Pending {
        std::array<const void*,17> pointers{};
        qsizetype count=0;
        qint64 bytes=0;
        void add(const void* pointer,qint64 allocationBytes) {
            for(qsizetype i=0;i<count;++i)if(pointers[size_t(i)]==pointer)return;
            pointers[size_t(count++)]=pointer;bytes+=allocationBytes;
        }
    };
    void inspectText(Pending& pending,qsizetype slot,const QString& value) const {
        if(value.isEmpty())return;
        const void* pointer=value.constData();
        const auto& recent=recentText_[size_t(slot)];
        if(!recent.isEmpty()&&recent.constData()==pointer)return;
        if(!owner_.allocations_.contains(pointer))
            pending.add(pointer,2*qMax(value.size(),value.capacity())+80);
    }
    void commit(Pending& pending,qint64 fixedBytes) {
        add(fixedBytes+pending.bytes);
        for(qsizetype i=0;i<pending.count;++i)owner_.allocations_.insert(pending.pointers[size_t(i)]);
    }
    void remember(qsizetype slot,const QString& value) {
        auto& recent=recentText_[size_t(slot)];
        if(value.isEmpty())recent.clear();
        else if(recent.isEmpty()||recent.constData()!=value.constData())recent=value;
    }
public:
    explicit QueryBatch(Reservation& owner,qint64 blockBytes=1024*1024)
        :owner_(owner),blockBytes_(qBound<qint64>(qint64(1),blockBytes,qint64(4)*1024*1024)){}
    explicit QueryBatch(std::shared_ptr<Reservation> owner,qint64 blockBytes=1024*1024)
        :ownerKeepAlive_(std::move(owner)),owner_(*ownerKeepAlive_),blockBytes_(qBound<qint64>(qint64(1),blockBytes,qint64(4)*1024*1024)){}
    QueryBatch(const QueryBatch&)=delete;
    QueryBatch& operator=(const QueryBatch&)=delete;
    ~QueryBatch(){finish();}
    void add(qint64 bytes) {
        if(bytes<=0)return;
        if(bytes>remaining_)remaining_+=owner_.reserveQueryChunk(bytes-remaining_,blockBytes_);
        remaining_-=bytes;
    }
    void sample(const TelemetryPlotSample& sample) {
        const std::array<const QString*,16> fields{{&sample.telemetryId,&sample.logicalRaw,&sample.clockDomain,
            &sample.timeSegment,&sample.frameKey,&sample.recordingSessionId,&sample.quality,&sample.stateText,
            &sample.rawExactText,&sample.source,&sample.channel,&sample.recordFile,&sample.exactEngineeringText,&sample.logicalRawHex,
            &sample.stateActivityMinimumExactText,&sample.stateActivityMaximumExactText}};
        Pending pending;
        for(qsizetype i=0;i<qsizetype(fields.size());++i)inspectText(pending,i,*fields[size_t(i)]);
        const auto& raw=sample.sourceRawBytes;
        if(!raw.isEmpty()&&(recentRaw_.isEmpty()||recentRaw_.constData()!=raw.constData())
            &&!owner_.allocations_.contains(raw.constData()))
            pending.add(raw.constData(),qMax(raw.size(),raw.capacity())+80);
        commit(pending,sizeof(sample)*2);
        for(qsizetype i=0;i<qsizetype(fields.size());++i)remember(i,*fields[size_t(i)]);
        if(raw.isEmpty())recentRaw_.clear();
        else if(recentRaw_.isEmpty()||recentRaw_.constData()!=raw.constData())recentRaw_=raw;
    }
    void gap(const VtmPlot::TimeGap& gap) {
        const std::array<const QString*,5> fields{{&gap.clockDomain,&gap.timeSegment,&gap.recordingSessionId,&gap.source,&gap.channel}};
        constexpr std::array<qsizetype,5> fieldSlots{{2,3,5,9,10}};
        Pending pending;
        for(qsizetype i=0;i<qsizetype(fields.size());++i)inspectText(pending,fieldSlots[size_t(i)],*fields[size_t(i)]);
        commit(pending,sizeof(gap)*2);
        for(qsizetype i=0;i<qsizetype(fields.size());++i)remember(fieldSlots[size_t(i)],*fields[size_t(i)]);
    }
    void finish() {
        owner_.releaseQueryRemainder(remaining_);remaining_=0;
        for(auto& text:recentText_)text.clear();recentRaw_.clear();
    }
    qint64 unusedBytes() const{return remaining_;}
};
inline qint64 sampleBytes(const TelemetryPlotSample& s){
    qint64 bytes=sizeof(s)*2+s.sourceRawBytes.size();
    for(const QString* text:{&s.telemetryId,&s.logicalRaw,&s.clockDomain,&s.timeSegment,&s.frameKey,&s.recordingSessionId,&s.quality,&s.stateText,&s.rawExactText,&s.source,&s.channel,&s.recordFile,&s.exactEngineeringText,&s.logicalRawHex,&s.stateActivityMinimumExactText,&s.stateActivityMaximumExactText})bytes+=text->size()*2;
    return bytes;
}
// Accounting travels with the data itself, independent of cache leases and
// object addresses. Qt implicitly shared vectors retain this owner on copies.
inline std::shared_ptr<Reservation> attach(VtmPlot::PlotDataSet& data){
    if(data.memoryAccounting)return std::static_pointer_cast<Reservation>(data.memoryAccounting);
    auto result=std::make_shared<Reservation>();data.memoryAccounting=result;return result;
}
inline void account(VtmPlot::PlotDataSet& data,const TelemetryPlotSample& sample){attach(data)->sample(sample);}
inline void accountGap(VtmPlot::PlotDataSet& data,const VtmPlot::TimeGap& gap){attach(data)->gap(gap);}
inline QJsonObject diagnostics(){QMutexLocker guard(&mutex);return {{"used_bytes",QString::number(usedBytes)},{"peak_bytes",QString::number(peakBytes)},{"limit_bytes",QString::number(limitBytes)},{"scope","accounted byte estimates for shared PlotDataSet/vector growth and unique strings/bytes, selected staging/raw batches/decoder worksets/codec buffers, per-page cached points/hit indexes/rasters/scratch, export/report/clipboard image ownership, and conservative per-replay-cursor configured quotas; shared allocations once; ordinary-query blocks include unused admitted bytes until finish; not a process RSS hard cap"}};}
}
