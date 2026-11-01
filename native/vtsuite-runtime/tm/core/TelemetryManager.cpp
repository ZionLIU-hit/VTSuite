#include "TelemetryManager.h"

#include <QElapsedTimer>

TelemetryManager::TelemetryManager(TelemetryStore* store, QObject* parent)
    : QObject(parent), store_(store)
{
}

void TelemetryManager::applyBatch(const TelemetryBatch& batch)
{
    QElapsedTimer timer;
    timer.start();
    store_->applyBatch(batch);
    QSet<int> changed;
    for (const auto& update : batch.updates) changed.insert(update.telemetryIndex);
    const QVector<int> formulaUpdates = formulaEngine_.evaluateChanged(store_, changed);
    TelemetryBatch effectiveBatch = batch;
    effectiveBatch.updates.reserve(batch.updates.size() + formulaUpdates.size());
    for (int index : formulaUpdates) {
        const TelemetryRuntimeValue& runtime = store_->runtimeValue(index);
        TelemetryUpdate update;
        update.telemetryIndex = index;
        update.rawValue = runtime.rawValue;
        update.timestampNs = runtime.sourceTimestampNs;
        update.rawBytes = runtime.rawBytes;
        update.sourceRawBytes = runtime.sourceRawBytes;
        update.quality = runtime.quality;
        update.rawInteger = runtime.rawInteger;
        update.logicalRawHex = runtime.logicalRawHex;
        update.rawIntegerArray = runtime.rawIntegerArray;
        update.logicalRawHexArray = runtime.logicalRawHexArray;
        update.logicalRawBitWidth = runtime.logicalRawBitWidth;
        update.logicalRawSigned = runtime.logicalRawSigned;
        effectiveBatch.updates.append(std::move(update));
    }
    const qint64 elapsed = timer.nsecsElapsed();
    ++appliedBatchCount_;
    totalBatchTimeNs_ += static_cast<quint64>(elapsed);
    maximumBatchTimeNs_ = qMax(maximumBatchTimeNs_, static_cast<quint64>(elapsed));
    emit batchApplied(batch.batchSequence, effectiveBatch.updates.size(), elapsed);
    emit batchAppliedDetailed(effectiveBatch, elapsed);
}

bool TelemetryManager::configureFormulas(QStringList* errors)
{
    return formulaEngine_.configure(store_->definitions(), errors);
}

bool TelemetryManager::replaceDefinitions(QVector<TelemetryDefinition> definitions, QString* error)
{
    TelemetryStore candidateStore;
    if (!candidateStore.initialize(std::move(definitions), error)) return false;
    FormulaEngine candidateFormulas;
    QStringList errors;
    if (!candidateFormulas.configure(candidateStore.definitions(), &errors)) {
        if (error) *error = errors.join(QLatin1Char('\n'));
        return false;
    }
    *store_ = std::move(candidateStore);
    formulaEngine_ = std::move(candidateFormulas);
    if (error) error->clear();
    return true;
}

double TelemetryManager::averageBatchTimeMs() const
{
    return appliedBatchCount_ == 0
        ? 0.0
        : static_cast<double>(totalBatchTimeNs_) / appliedBatchCount_ / 1000000.0;
}

void TelemetryManager::resetStatistics()
{
    formulaEngine_.resetEvaluationCount();
    appliedBatchCount_ = 0;
    totalBatchTimeNs_ = 0;
    maximumBatchTimeNs_ = 0;
}
