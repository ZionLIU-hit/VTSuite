#include "CompactPairedInput.h"

#include "CompactObservationCodec.h"
#include "CompactObservationData.h"
#include "SimpleHistory.h"
#include "ObservationShards.h"
#include "history/HistorySql.h"
#include "history/HistorySqliteCancellation.h"

#include <QElapsedTimer>
#include <QJsonArray>
#include <QThread>
#include <algorithm>
#include <bit>
#include <cmath>
#include <future>
#include <cstring>
#include <type_traits>
#include <limits>
#include <tuple>
#include <vector>

namespace VtmHistory {
namespace {

struct BlockRef {
    qsizetype offset;
    int size;
    int context;
    int samples;
};

struct ColumnBlocks {
    QVector<BlockRef> blocks;
    qsizetype rows=0;
};

// Reserve against the existing process-wide plot limit as the one SQL cursor
// discovers the actual block sizes. Workers then write to disjoint columns.
class InputBudget {
public:
    bool charge(qint64 bytes) {
        if (remaining_ < bytes) {
            QMutexLocker lock(&HistoryPlotMemory::mutex);
            const qint64 available=HistoryPlotMemory::limitBytes-HistoryPlotMemory::usedBytes;
            const qint64 needed=bytes-remaining_;
            if (needed>available) return false;
            const qint64 allocation=qMin(available,qMax<qint64>(needed,1024*1024));
            reservation->addLocked(allocation);
            remaining_+=allocation;
        }
        remaining_-=bytes;
        return true;
    }
    std::shared_ptr<HistoryPlotMemory::Reservation> reservation=std::make_shared<HistoryPlotMemory::Reservation>();
private:
    qint64 remaining_=0;
};

struct DecodeRange {
    int column;
    qsizetype firstBlock,pastBlock,offset,capacity,count=0;
    CompactPairedObservation* output;
    bool ordered=true;
};

auto sampleOrder(const CompactPairedObservation& row) {
    return std::tie(row.timeNs,row.sequence,row.logicalFrame,row.observationOrdinal);
}

bool decodeRange(DecodeRange& range,qint64 variableKey,const ColumnBlocks& blocks,QByteArrayView arena,
                 const QVector<CompactPairedContext>& contexts,const ReadRequest& request,
                 const std::atomic_bool& cancel) {
    for (qsizetype i=range.firstBlock;i<range.pastBlock;++i) {
        const auto& block=blocks.blocks.at(i);
        if (cancel.load(std::memory_order_relaxed)) HistorySql::fail(QStringLiteral("CANCELLED"));
        CompactObservationCodec::NumericBlockIdentity identity;
        const auto accept=CompactObservationCodec::visitNumeric(arena.sliced(block.offset,block.size),cancel,
            [&](const CompactObservationCodec::NumericObservation& sample) {
                if (sample.timeNs<request.fromNs || sample.timeNs>request.toNs ||
                    sample.sequence<=request.lowerSequenceExclusive || sample.sequence>request.upperSequence) return true;
                if(range.count>=range.capacity) HistorySql::fail(QStringLiteral("紧凑观测块超过索引声明的样本数。"));
                auto& row=range.output[range.count];
                row={sample.timeNs,sample.sequence,sample.rawBits,sample.engineeringBits,
                     sample.logical,sample.ordinal,block.context,sample.quality,sample.rawKind,sample.engineeringKind};
                if(range.ordered && range.count && row.timeNs<=range.output[range.count-1].timeNs
                    && sampleOrder(row)<sampleOrder(range.output[range.count-1])) range.ordered=false;
                ++range.count;
                return true;
            },&identity);
        if (accept!=CompactObservationCodec::NumericVisitResult::Complete) return false;
        if (identity.variable!=variableKey || identity.domain!=contexts.at(block.context).domain.key ||
            identity.samples!=block.samples)
            HistorySql::fail(QStringLiteral("紧凑观测块与索引中的变量或时域不匹配。"));
    }
    return true;
}

} // namespace

double CompactPairedNumber::number() const {
    switch (kind) {
    case ValueKind::Signed: return double(std::bit_cast<qint64>(bits));
    case ValueKind::Unsigned: return double(bits);
    case ValueKind::Real: return std::bit_cast<double>(bits);
    default: return std::numeric_limits<double>::quiet_NaN();
    }
}

std::optional<CompactPairedInput> readCompactPairedInput(const QJsonObject& manifest,
    const QStringList& ids,qint64 from,qint64 to,const std::atomic_bool& cancel) {
    if (cancel.load(std::memory_order_relaxed)) HistorySql::fail(QStringLiteral("CANCELLED"));
    const auto sources=manifest.value("sources").toArray();
    if (sources.size()!=1 || ids.isEmpty() || from>to || manifest.value("time_basis")!="receive") return {};
    const auto source=sources.first().toObject();
    if (!source.value("compact_observations").toBool() || source.value("raw_candidate").toBool()) return {};
    const auto session=source.value("session").toString(),file=source.value("file").toString();
    const qint64 upper=source.value("upper_sequence").toVariant().toLongLong();
    if (file.isEmpty() || session.isEmpty() || upper<=0) return {};

    QElapsedTimer timer;
    timer.start();
    auto store=SimpleHistory::openObservationFile(file,false);
    store->initialize(session,manifest.value("decoder_fingerprint").toString(),{},{});
    if (!store->usesCompactBlocks()) return {};
    const auto variables=store->variables();
    QHash<QString,Variable> byId;
    for (const auto& v:variables) byId.insert(v.id,v);
    CompactPairedInput result;
    InputBudget budget;
    QHash<qint64,int> variableIndex;
    ReadRequest request;
    request.fromNs=from;request.toNs=to;request.upperSequence=upper;
    const auto definitions=manifest.value("definitions").toObject();
    for (const auto& id:ids) {
        const auto it=byId.constFind(id);
        if (it==byId.cend() || !definitions.contains(id)) return {};
        variableIndex.insert(it->key,result.columns.size());
        result.columns.append({id,it->key,it->state,{}});
        request.variables.append(it->key);
    }
    result.metadataNs=timer.nsecsElapsed();
    timer.restart();
    QHash<qint64,int> domainIndex;
    const auto domains=store->domains();  // also decodes the full uint64 segment from its SQLite blob
    // The dictionaries are copied and the request already has its sequence
    // fence. Release the metadata snapshot before pinning the payload files.
    store.reset();
    domainIndex.reserve(domains.size());
    result.contexts.reserve(domains.size());
    for (const auto& domain:domains) {
        if (!budget.charge(2*qint64(sizeof(CompactPairedContext))+128+
                2*(domain.source.size()+domain.channel.size()+domain.clock.size()))) return {};
        domainIndex.insert(domain.key,result.contexts.size());
        result.contexts.append({session,domain});
    }
    result.contextNs=timer.nsecsElapsed();
    timer.restart();

    std::vector<ColumnBlocks> plans(result.columns.size());
    QByteArray arena;
    InputBudget compressedMemory;
    // For a broad whole-file query the compressed payload is consumed in
    // physical order exactly once. Sparse/short requests retain indexed seeks.
    const bool broad=from<=source.value("min_receive_ns").toVariant().toLongLong() &&
                     to>=source.value("max_receive_ns").toVariant().toLongLong() && ids.size()*2>=variables.size();
    {
        HistorySql::Connection blocks(file,true,QStringLiteral("paired-compact-blocks"));
        // Use the same read-only mapped window as the compact observation store.
        HistorySql::sql(blocks.db,QStringLiteral("PRAGMA mmap_size=67108864"));
        HistorySqliteCancellation cancellation(blocks.db,cancel);
        const auto collect=[&](qint64 variable,qint64 domain,int samples,QByteArrayView payload) {
            const auto i=variableIndex.constFind(variable),context=domainIndex.constFind(domain);
            if (i==variableIndex.cend() || context==domainIndex.cend() || samples<=0 ||
                samples>CompactObservationCodec::maxSamples)
                HistorySql::fail(QStringLiteral("紧凑观测索引缺少有效的变量、时域或采样数。"));
            // Account for both the scalar sample array and potential capacity
            // growth of the compressed arena and its block directory.
            if (!budget.charge(qint64(samples)*sizeof(CompactPairedObservation)) ||
                !compressedMemory.charge(2*payload.size()+2*sizeof(BlockRef)))
                return false;
            auto& plan=plans[size_t(i.value())];
            plan.blocks.append({arena.size(),int(payload.size()),context.value(),samples});
            plan.rows+=samples;
            arena.append(payload.data(),payload.size());
            ++result.blocksRead;
            return true;
        };
        if (const auto shards=openShardSnapshot(blocks.db)) {
            for (const auto& shard:shards->files) {
                HistorySqliteCancellation guard(shard->db,cancel);
                if (!CompactObservationData::visitPairedBlocks(shard->db,guard,request,broad,cancel,collect)) return {};
            }
        } else if (!CompactObservationData::visitPairedBlocks(blocks.db,cancellation,request,broad,cancel,collect)) return {};
    }
    result.payloadBytesRead=arena.size();
    result.blockVisitNs=timer.nsecsElapsed();
    timer.restart();

    // Divide dense axes by whole encoded blocks. Each worker owns disjoint
    // output slots. A clipped frozen window is compacted in place afterwards.
    static_assert(std::is_trivially_copyable_v<CompactPairedObservation> &&
                  std::is_trivially_default_constructible_v<CompactPairedObservation>);
    auto* columns=result.columns.data();
    std::vector<DecodeRange> ranges;
    for(int column=0;column<result.columns.size();++column) {
        const auto& plan=plans[size_t(column)];
        auto& rows=columns[column].observations;
        rows.resizeForOverwrite(plan.rows);
        auto* output=rows.data();
        qsizetype first=0,offset=0,samples=0;
        for(qsizetype i=0;i<plan.blocks.size();++i) {
            samples+=plan.blocks.at(i).samples;
            if(samples<131072 && i+1<plan.blocks.size()) continue;
            ranges.push_back({column,first,i+1,offset,samples,0,output+offset});
            offset+=samples;first=i+1;samples=0;
        }
    }
    std::atomic<int> next{0};
    std::atomic_bool supported{true};
    const int count=int(ranges.size());
    const auto decode=[&]{
        for(int idx=next.fetch_add(1);idx<count && supported.load(std::memory_order_relaxed);idx=next.fetch_add(1)) {
            auto& range=ranges[size_t(idx)];
            if(!decodeRange(range,columns[range.column].variableKey,plans[size_t(range.column)],
                            arena,result.contexts,request,cancel)) supported.store(false,std::memory_order_relaxed);
        }
    };
    const int workers=arena.size()>=1024*1024 && count>1 ? std::clamp(QThread::idealThreadCount(),1,std::min(8,count)) : 1;
    std::vector<std::future<void>> jobs;
    for (int worker=1;worker<workers;++worker) jobs.emplace_back(std::async(std::launch::async,decode));
    decode();
    for (auto& job:jobs) job.get();
    if (cancel.load(std::memory_order_relaxed)) HistorySql::fail(QStringLiteral("CANCELLED"));
    if (!supported.load(std::memory_order_relaxed)) return {};
    size_t nextRange=0;
    for(int column=0;column<result.columns.size();++column) {
        auto& rows=columns[column].observations;
        qsizetype kept=0;
        bool ordered=true;
        while(nextRange<ranges.size() && ranges[nextRange].column==column) {
            const auto& range=ranges[nextRange++];
            if(!range.count) continue;
            if(kept && sampleOrder(range.output[0])<sampleOrder(rows.at(kept-1))) ordered=false;
            ordered=ordered && range.ordered;
            if(kept!=range.offset) std::memmove(rows.data()+kept,range.output,size_t(range.count)*sizeof(*range.output));
            kept+=range.count;
        }
        rows.resize(kept);
        if(!ordered) std::stable_sort(rows.begin(),rows.end(),[](const auto& a,const auto& b){return sampleOrder(a)<sampleOrder(b);});
        result.decodedRows+=kept;
    }
    result.decodeAndAppendNs=timer.nsecsElapsed();
    result.memoryReservation=std::move(budget.reservation);
    return result;
}

} // namespace VtmHistory
