#include "HistoryIndexPreparation.h"
#include "HistoryCacheCoordinator.h"
#include "HistoryQuery.h"

#include <QDir>
#include <QFileInfo>
#include <QMetaObject>
#include <limits>
#include <stdexcept>

HistoryIndexPreparation::HistoryIndexPreparation(QObject* parent) : QObject(parent) {}
HistoryIndexPreparation::~HistoryIndexPreparation() { shutdown(); }

void HistoryIndexPreparation::setSource(const QString& root,
                                       std::shared_ptr<HistoryCurrentProtocol> protocol)
{
    const QString absolute = QFileInfo(root).absoluteFilePath();
    const auto generation = protocol ? protocol->generation() : 0;
    if (absolute == root_ && protocol == protocol_ && generation == generation_) return;
    cancel();
    if (absolute != root_) observedRecordingSessions_.clear();
    root_ = absolute;
    protocol_ = std::move(protocol);
    generation_ = generation;
}

bool HistoryIndexPreparation::isRunning() const
{
    return active_;
}

void HistoryIndexPreparation::cancel() { cancel_ = true; }

void HistoryIndexPreparation::shutdown()
{
    cancel();
    if (worker_) {
        worker_->wait();
        worker_.reset();
    }
    active_ = false;
}

void HistoryIndexPreparation::observeRecordingStatus(const QJsonObject& status, bool allowStart)
{
    const QString state = status.value(QStringLiteral("state")).toString();
    const QString session = status.value(QStringLiteral("session_id")).toString();
    if (state == QStringLiteral("STARTING") || state == QStringLiteral("RECORDING")
        || state == QStringLiteral("DRAINING")) {
        if (!session.isEmpty()) observedRecordingSessions_.insert(session);
        cancel();
        return;
    }
    if (!allowStart || isRunning() || state != QStringLiteral("STOPPED")
        || session.isEmpty() || !observedRecordingSessions_.contains(session)
        || status.value(QStringLiteral("committed")).toVariant().toLongLong() <= 0) return;

    HistoryQueryRequest request;
    request.root = root_;
    request.recordFile = QDir(root_).filePath(session + QStringLiteral(".sqlite"));
    if (!QFileInfo::exists(request.recordFile)) return;
    // Closing a recording only registers its immutable raw bounds. Decoded
    // sample expansion belongs to an explicit query/replay window operation.
    constexpr qint64 minute = 60000000000LL;
    request.fromNs = std::numeric_limits<qint64>::min() + minute;
    request.toNs = std::numeric_limits<qint64>::max() - minute;
    const QString key = request.recordFile + QLatin1Char('|')
        + status.value(QStringLiteral("committed")).toVariant().toString();
    if (attemptedPreparations_.contains(key)) return;
    // One metadata registration for this committed upper bound. No telemetry
    // decoding, sample expansion or hidden full-window job is started here.
    attemptedPreparations_.insert(key);
    cancel_ = false;
    active_ = true;
    diagnostics_ = {{QStringLiteral("state"), QStringLiteral("PREPARING_RAW_LOCATION")},
                    {QStringLiteral("record_file"), request.recordFile},
                    {QStringLiteral("session_id"), session},
                    {QStringLiteral("committed_raw_packets"), status.value(QStringLiteral("committed"))}};
    emit diagnosticsChanged(diagnostics_);
    worker_.reset(QThread::create([this, request] {
        QJsonObject result;
        try {
            HistoryCacheCoordinator::registerRoot(request.root);
            QString reason;
            if(!HistoryCacheCoordinator::diskWriteAllowed(65536,request.recordFile,&reason))
                result={{QStringLiteral("state"),QStringLiteral("INDEX_DEFERRED_SPACE")},
                        {QStringLiteral("error"),reason}};
            else if(cancel_.load()) result={{QStringLiteral("state"),QStringLiteral("CANCELLED")}};
            else {
                const auto bounds=HistoryQuery::captureRecordingBounds(request);
                result={{QStringLiteral("state"),cancel_.load()?QStringLiteral("CANCELLED"):QStringLiteral("COMPLETED")},
                        {QStringLiteral("reason"),QStringLiteral("RAW_LOCATION_PREPARED")},
                        {QStringLiteral("bounds"),bounds},
                        {QStringLiteral("sample_rows_generated"),QStringLiteral("0")}};
            }
        } catch (const std::exception& error) {
            const QString text = QString::fromUtf8(error.what());
            result = {{QStringLiteral("state"), text == QStringLiteral("CANCELLED")
                ? QStringLiteral("CANCELLED") : QStringLiteral("ERROR")},
                {QStringLiteral("error"), text}};
        } catch (...) {
            result = {{QStringLiteral("state"), QStringLiteral("ERROR")},
                      {QStringLiteral("error"), QStringLiteral("未知索引准备后台异常")}};
        }
        QMetaObject::invokeMethod(this, [this, result] {
            for (auto it = result.begin(); it != result.end(); ++it)
                diagnostics_.insert(it.key(), it.value());
            emit diagnosticsChanged(diagnostics_);
        }, Qt::QueuedConnection);
    }));
    connect(worker_.get(), &QThread::finished, this, [this] {
        active_ = false;
        emit preparationFinished();
    });
    worker_->start(QThread::LowPriority);
}
