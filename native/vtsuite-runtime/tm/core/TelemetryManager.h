#pragma once

#include "TelemetryStore.h"
#include "formula/FormulaEngine.h"

#include <QObject>

class TelemetryManager : public QObject
{
    Q_OBJECT
public:
    explicit TelemetryManager(TelemetryStore* store, QObject* parent = nullptr);

    quint64 appliedBatchCount() const { return appliedBatchCount_; }
    quint64 formulaEvaluationCount() const { return formulaEngine_.evaluationCount(); }
    double averageBatchTimeMs() const;
    double maximumBatchTimeMs() const { return maximumBatchTimeNs_ / 1000000.0; }
    void resetStatistics();
    bool configureFormulas(QStringList* errors = nullptr);
    bool replaceDefinitions(QVector<TelemetryDefinition> definitions, QString* error = nullptr);

public slots:
    void applyBatch(const TelemetryBatch& batch);

signals:
    void batchApplied(quint64 batchSequence, int updateCount, qint64 elapsedNs);
    void batchAppliedDetailed(const TelemetryBatch& batch, qint64 elapsedNs);

private:
    TelemetryStore* store_;
    FormulaEngine formulaEngine_;
    quint64 appliedBatchCount_ = 0;
    quint64 totalBatchTimeNs_ = 0;
    quint64 maximumBatchTimeNs_ = 0;
};
