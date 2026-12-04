#pragma once
#include <QJsonObject>
#include <QStringList>
#include <functional>
#include <memory>

// File-family lifetime, independent of SQLite transactions and tab lifetime.
// The returned owner must travel with any handle that can read the files later.
namespace HistoryCacheCoordinator {
using Lease = std::shared_ptr<void>;
using Clock = std::function<qint64()>; // UTC milliseconds; injectable for isolated tests.
QString canonicalFile(const QString& file);
// Keep an explicitly isolated application's cache ledger with its settings.
void configureLedgerDirectory(const QString& ledgerDirectory);
// A temporary override; clearing it restores the application's configured directory.
void configureForTests(const QString& ledgerDirectory, Clock clock = {});
void registerRoot(const QString& recordingRoot);
void registerTemporary(const QString& file);
Lease acquire(const QStringList& files);
Lease acquireResult(const QString& resultFile);
void registerResult(const QString& file, const QJsonObject& manifest, bool completedWrite = true);
void touch(const QStringList& files);
quint64 generation(const QString& file);
bool isCurrent(const QString& file, quint64 generation);
void setRetention(bool enabled, int days);
QJsonObject settings();
// Metadata scans/cleanup run on a worker. Scanning never renews lastUsed.
QJsonObject snapshot();
QJsonObject collectExpired();
QJsonObject collectIdle(); // Only after an explicit user confirmation.
// Existing count/size pruning also goes through the same family/lease gate.
bool retire(const QString& file, QString* error = nullptr);
bool hasOtherUsers(const QString& file, const Lease& ownLease = {});
bool withUnsharedFamily(const QString& file, const Lease& ownLease,
                        const std::function<void()>& mutation);
// Limits apply to new derived writes only. Existing cache reads stay available.
// A writer checks before each bounded batch; estimates are additional bytes.
bool diskWriteAllowed(qint64 estimatedWriteBytes = 0, const QString& destination = {}, QString* reason = nullptr);
using DiskLease = std::shared_ptr<void>;
DiskLease reserveDisk(qint64 estimatedWriteBytes, const QString& destination = {}, QString* reason = nullptr);
bool resizeDiskReservation(const DiskLease& reservation, qint64 estimatedWriteBytes, QString* reason = nullptr);
// Persisted budget configuration, also used by isolated resource tests.
void setDiskBudget(qint64 totalBytes, qint64 minimumAvailableBytes);
bool optionalPreparationAllowed(qint64 estimatedWriteBytes = 0);
}
