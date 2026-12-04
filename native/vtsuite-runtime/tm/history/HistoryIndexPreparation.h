#pragma once

#include <QObject>
#include <QJsonObject>
#include <QSet>
#include <QString>
#include <QThread>
#include <atomic>
#include <memory>

class HistoryCurrentProtocol;

// Registers raw recording bounds for sessions observed in this application run.
// It never expands telemetry samples or writes the raw store, and never starts
// an invisible preparation job for an imported old database.
class HistoryIndexPreparation final : public QObject
{
    Q_OBJECT
public:
    explicit HistoryIndexPreparation(QObject* parent = nullptr);
    ~HistoryIndexPreparation() override;
    void setSource(const QString& root, std::shared_ptr<HistoryCurrentProtocol> protocol);
    void observeRecordingStatus(const QJsonObject& status, bool allowStart = true);
    void cancel();
    void shutdown();
    bool isRunning() const;
    QJsonObject diagnostics() const { return diagnostics_; }

signals:
    void preparationFinished();
    void diagnosticsChanged(const QJsonObject& diagnostics);

private:
    QString root_;
    std::shared_ptr<HistoryCurrentProtocol> protocol_;
    quint64 generation_ = 0;
    QSet<QString> observedRecordingSessions_;
    QSet<QString> attemptedPreparations_;
    std::unique_ptr<QThread> worker_;
    std::atomic_bool cancel_{false};
    bool active_ = false;
    QJsonObject diagnostics_;
};
