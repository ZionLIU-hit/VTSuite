#pragma once

#include "CompactObservationData.h"
#include "history/HistorySql.h"
#include <memory>
#include <vector>

namespace VtmHistory {

constexpr int shardedObservationSchema=3;

// The archive watermark and all selected segments live as long as the cursor.
// Metadata (including rejects and dictionaries) stays in the session catalog.
struct ShardSnapshot {
    std::shared_ptr<void> lease;
    std::vector<std::shared_ptr<HistorySql::Connection>> files;
};
std::shared_ptr<ShardSnapshot> openShardSnapshot(QSqlDatabase& catalog);

class ObservationShards {
public:
    static void create(QSqlDatabase& catalog);
    ObservationShards(QSqlDatabase& catalog,const QSet<qint64>& states,int rotationBatches);
    ~ObservationShards();
    qint64 upper() const;
    qint64 sealedThrough() const;
    QSqlDatabase& active();
    void appended(qint64 count,qint64 bytes,qint64 last);
    void finalized(qint64 last);
    void finish();
    QString error() const;
    qint64 backlog() const;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
} // namespace VtmHistory
