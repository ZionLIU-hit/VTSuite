#include "ShardRead.h"

#include "ObservationReducer.h"
#include "ObservationShards.h"
#include "history/HistorySqliteCancellation.h"

#include <algorithm>
#include <tuple>
#include <vector>

namespace VtmHistory::ShardRead {
namespace {

constexpr int batchSize=256;

qint64 orderTime(const Observation& row,bool production)
{
    return production ? row.productionNs.value_or(0) : row.timeNs;
}

auto orderKey(const Observation& row,bool production)
{
    return std::tuple{orderTime(row,production),row.sequence,row.logical,row.ordinal,row.variable};
}

// The catalog fence partitions sequences, not timestamps. A later shard can
// precede any cursor head, including on a reverse or production-time page.
class Merge final : public ObservationCursor {
    struct Stream {
        std::unique_ptr<HistorySqliteCancellation> guard;
        std::unique_ptr<ObservationCursor> input;
        QVector<Observation> rows;
        qsizetype index=0;
        const Observation& head() const { return rows.at(index); }
    };
    struct Compare {
        bool production,reverse;
        bool operator()(const Stream& a,const Stream& b) const {
            const auto left=orderKey(a.head(),production),right=orderKey(b.head(),production);
            return reverse ? left<right : left>right;
        }
    };
    // Destroy statements and progress hooks before releasing the file lease.
    std::shared_ptr<ShardSnapshot> snapshot_;
    const std::atomic_bool* cancel_;
    Compare compare_;
    std::vector<Stream> streams_;

    bool cancelled() const { return cancel_ && cancel_->load(std::memory_order_relaxed); }

public:
    Merge(const std::shared_ptr<ShardSnapshot>& snapshot,const ReadRequest& request,
          PageDirection direction,std::optional<ObservationPageKey> after,PageBoundary boundary,
          const std::atomic_bool* cancel,bool hotOnly=false)
        : snapshot_(snapshot),cancel_(cancel),compare_{request.productionTime,direction==PageDirection::Reverse}
    {
        for (size_t i=hotOnly ? 1 : 0;i<snapshot_->files.size() && !cancelled();++i) {
            auto& db=snapshot_->files[i]->db;
            Stream stream;
            if (cancel && !hotOnly) stream.guard=std::make_unique<HistorySqliteCancellation>(db,*cancel);
            stream.input=CompactObservationData::cursor(db,request,direction,after,boundary,cancel);
            stream.rows=stream.input->next(1);
            if (!stream.rows.isEmpty()) streams_.push_back(std::move(stream));
        }
        std::make_heap(streams_.begin(),streams_.end(),compare_);
    }

    QVector<Observation> next(int limit) override
    {
        QVector<Observation> output;
        output.reserve(std::clamp(limit,0,batchSize));
        while (output.size()<limit && !streams_.empty() && !cancelled()) {
            std::pop_heap(streams_.begin(),streams_.end(),compare_);
            auto& stream=streams_.back();
            do {
                output.append(std::move(stream.rows[stream.index++]));
                if (stream.index==stream.rows.size()) {
                    stream.rows=stream.input->next(std::min(limit,batchSize));
                    stream.index=0;
                    if (stream.rows.isEmpty()) break;
                }
            } while (output.size()<limit && (streams_.size()==1 || !compare_(stream,streams_.front())));
            if (stream.rows.isEmpty()) streams_.pop_back();
            else std::push_heap(streams_.begin(),streams_.end(),compare_);
        }
        return output;
    }
};

} // namespace

std::unique_ptr<ObservationCursor> cursor(const std::shared_ptr<ShardSnapshot>& snapshot,
    const ReadRequest& request,PageDirection direction,std::optional<ObservationPageKey> after,
    PageBoundary boundary,const std::atomic_bool* cancel)
{
    return std::make_unique<Merge>(snapshot,request,direction,after,boundary,cancel);
}

std::optional<Observation> readExact(const std::shared_ptr<ShardSnapshot>& snapshot,
    const ReadRequest& request,const ObservationPageKey& key)
{
    for (const auto& file:snapshot->files) {
        if (auto row=CompactObservationData::readExact(file->db,request,key)) return row;
    }
    return {};
}

bool hasSamples(const std::shared_ptr<ShardSnapshot>& snapshot,const ReadRequest& request,
    const std::atomic_bool& cancel)
{
    for (const auto& file:snapshot->files) {
        if (cancel.load(std::memory_order_relaxed)) return false;
        HistorySqliteCancellation guard(file->db,cancel);
        if (CompactObservationData::hasSamples(file->db,request,cancel)) return true;
    }
    return false;
}

qint64 count(const std::shared_ptr<ShardSnapshot>& snapshot,const ReadRequest& request,
    const std::atomic_bool& cancel)
{
    qint64 total=0;
    for (const auto& file:snapshot->files) {
        if (cancel.load(std::memory_order_relaxed)) return 0;
        HistorySqliteCancellation guard(file->db,cancel);
        total+=CompactObservationData::count(file->db,request,cancel);
    }
    return cancel.load(std::memory_order_relaxed) ? 0 : total;
}

std::pair<qint64,qint64> sampleAndFrameCounts(const std::shared_ptr<ShardSnapshot>& snapshot,
    const ReadRequest& request,const std::atomic_bool& cancel)
{
    qint64 samples=0,frames=0;
    if (request.bucketNs<=0) {
        // A logical frame belongs to just one sequence and one file.
        for (const auto& file:snapshot->files) {
            if (cancel.load(std::memory_order_relaxed)) return {};
            HistorySqliteCancellation guard(file->db,cancel);
            const auto counts=CompactObservationData::sampleAndFrameCounts(file->db,request,cancel);
            samples+=counts.first;
            frames+=counts.second;
        }
    } else {
        // A display bucket can cross a rotation. Ordered reads need only one
        // bucket per domain, even across days of high-rate observations.
        QHash<qint64,qint64> latest;
        auto source=cursor(snapshot,request,PageDirection::Forward,{},PageBoundary::Exclusive,&cancel);
        for (auto rows=source->next(batchSize);!rows.isEmpty();rows=source->next(batchSize)) {
            for (const auto& row:std::as_const(rows)) {
                const auto time=orderTime(row,request.productionTime);
                const auto bucket=time/request.bucketNs-(time%request.bucketNs<0);
                const auto previous=latest.constFind(row.domain);
                if (previous==latest.cend() || previous.value()!=bucket) {
                    latest.insert(row.domain,bucket);
                    ++frames;
                }
                ++samples;
            }
        }
    }
    if (cancel.load(std::memory_order_relaxed)) return {};
    return {samples,frames};
}

bool visitPlot(const std::shared_ptr<ShardSnapshot>& snapshot,const ReadRequest& request,
    const SimplePlot::Window& window,const std::atomic_bool& cancel,PlotObservationScan& stats,
    const std::function<bool(const Observation&,bool)>& visitor)
{
    if (snapshot->files.empty() || cancel.load(std::memory_order_relaxed)) return true;
    auto& archive=snapshot->files.front()->db;
    HistorySqliteCancellation archiveGuard(archive,cancel);
    if (snapshot->files.size()==1)
        return CompactObservationData::visitPlot(archive,request,window,cancel,stats,visitor);
    if (request.variables.size()!=1 || request.productionTime || !request.timeRanges.isEmpty() ||
        (window.preserveTransitions && !window.state) ||
        request.fromNs!=window.fromNs || request.toNs!=window.toNs) return false;

    // Only sealed archive blocks have useful summaries. Hot shards remain
    // an ordered, bounded stream even if compression falls behind.
    std::vector<QSqlDatabase*> hot;
    std::vector<std::unique_ptr<HistorySqliteCancellation>> guards;
    for (size_t i=1;i<snapshot->files.size();++i) {
        hot.push_back(&snapshot->files[i]->db);
        guards.push_back(std::make_unique<HistorySqliteCancellation>(*hot.back(),cancel));
    }
    Merge tail(snapshot,request,PageDirection::Forward,{},PageBoundary::Exclusive,&cancel,true);
    auto rows=tail.next(batchSize);
    qsizetype index=0;
    const auto drain=[&](const Observation* before) {
        while (!rows.isEmpty()) {
            if (cancel.load(std::memory_order_relaxed)) return false;
            const auto& row=rows.at(index);
            if (before && orderKey(row,false)>=orderKey(*before,false)) break;
            ++stats.observations;
            ++stats.typedRows;
            if (row.quality==DataQuality::Valid) ++stats.valid;
            else ++stats.invalid;
            if (!visitor(row,false)) return false;
            if (++index==rows.size()) {
                rows=tail.next(batchSize);
                index=0;
            }
        }
        return true;
    };
    bool active=true;
    const auto emitOrdered=[&](const Observation& row,bool projection) {
        active=drain(&row) && visitor(row,projection);
        return active;
    };
    if (!CompactObservationData::visitPlot(archive,request,window,cancel,stats,emitOrdered,hot)) return false;
    if (active) drain(nullptr);
    return true;
}

} // namespace VtmHistory::ShardRead
