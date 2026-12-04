#pragma once
#include "HistoryCacheCoordinator.h"
#include <QSqlDatabase>
#include <QSqlQuery>
#include <QSqlError>
#include <QSqlDriver>
#include <QUuid>
#include <QElapsedTimer>
#include <QJsonObject>
#include <QDir>
#include <QFileInfo>
#include <QLockFile>
#include <QCoreApplication>
#include <QUrl>
#include <QThread>
#include <QHash>
#include <QMutex>
#include <QMutexLocker>
#include <functional>
#include <mutex>
#include <stdexcept>
#include <utility>

namespace HistorySql {
inline QString lockFilePath(const QString& file) {
#ifdef Q_OS_WIN
    // Qt 6.11 creates locks with an extended native path, but its Windows
    // unlock/getLockInfo use the supplied spelling directly. Deep recording
    // and sidecar directories must use the same long-path form throughout.
    auto native=QDir::toNativeSeparators(file);
    if(native.startsWith(QStringLiteral("\\\\?\\")))return native;
    native=QDir::toNativeSeparators(QFileInfo(file).absoluteFilePath());
    if(native.startsWith(QStringLiteral("\\\\")))return QStringLiteral("\\\\?\\UNC\\")+native.mid(2);
    return QStringLiteral("\\\\?\\")+native;
#else
    return file;
#endif
}
// SQLite and the application owner use the same physical file name, including
// across the deployment junction and when the database has not been created.
inline QString recordingFileLockPath(const QString& file) {
    return lockFilePath(HistoryCacheCoordinator::canonicalFile(file)+QStringLiteral(".writer.lock"));
}
struct SqlMetrics {
    quint64 statements=0;
    qint64 execNs=0;
    QJsonObject toJson() const {
        return {{"exec_count",QString::number(statements)},{"exec_ns",QString::number(execNs)},
                {"scope","HistorySql QSqlQuery exec calls; excludes driver-internal statements and row stepping"}};
    }
};
inline thread_local SqlMetrics threadMetrics;
inline thread_local int metricsDepth=0;
class ScopedSqlMetrics {
    SqlMetrics start_;
public:
    ScopedSqlMetrics() { if(metricsDepth++==0)threadMetrics={};start_=threadMetrics; }
    ~ScopedSqlMetrics(){--metricsDepth;}
    SqlMetrics snapshot() const {return {threadMetrics.statements-start_.statements,threadMetrics.execNs-start_.execNs};}
    ScopedSqlMetrics(const ScopedSqlMetrics&)=delete;
};
[[noreturn]] inline void fail(const QString& text) { throw std::runtime_error(text.toUtf8().constData()); }
inline bool isBusyOrLocked(const QSqlError& error);

struct SqlFailure
{
    QString databasePath;
    QString role;
    QString operation;
    QString phase;
    QString nativeCode;
    QString nativeCodeName;
    QString errorText;
    QString transactionState = QStringLiteral("unknown");
    mutable int retryCount = 0;

    QJsonObject diagnosticJson() const
    {
        return {{QStringLiteral("database_path"),databasePath},
                {QStringLiteral("connection_role"),role},
                {QStringLiteral("sql_operation"),operation},
                {QStringLiteral("sql_phase"),phase},
                {QStringLiteral("native_error_code"),nativeCode},
                {QStringLiteral("native_error_name"),nativeCodeName},
                {QStringLiteral("retry_count"),retryCount},
                {QStringLiteral("transaction_state"),transactionState},
                {QStringLiteral("error_text"),errorText}};
    }
};

class SqlFailureException : public std::runtime_error, public SqlFailure
{
public:
    explicit SqlFailureException(const SqlFailure& failure)
        : std::runtime_error(failure.errorText.toUtf8().constData()), SqlFailure(failure) {}
};

class TransientLockError final : public SqlFailureException
{
public:
    explicit TransientLockError(const QString& text)
        : SqlFailureException([&] {
              SqlFailure failure;
              failure.errorText = text;
              failure.nativeCodeName = QStringLiteral("SQLITE_BUSY_OR_LOCKED");
              return failure;
          }()) {}
    explicit TransientLockError(const SqlFailure& failure) : SqlFailureException(failure) {}
};

struct ConnectionContext
{
    QString databasePath;
    QString role;
};

inline QHash<QString,ConnectionContext>& connectionContexts()
{
    static QHash<QString,ConnectionContext> contexts;
    return contexts;
}

inline QMutex& connectionContextsMutex()
{
    static QMutex mutex;
    return mutex;
}

inline void setConnectionContext(const QString& name,const ConnectionContext& context)
{
    QMutexLocker lock(&connectionContextsMutex());
    connectionContexts().insert(name,context);
}

inline void removeConnectionContext(const QString& name)
{
    QMutexLocker lock(&connectionContextsMutex());
    connectionContexts().remove(name);
}

inline ConnectionContext connectionContext(const QString& name)
{
    QMutexLocker lock(&connectionContextsMutex());
    return connectionContexts().value(name);
}

struct LockObserverState
{
    std::function<void(const SqlFailure&)> callback;
    bool captured = false;
};

inline thread_local LockObserverState* activeLockObserver = nullptr;
inline thread_local bool activeTransactionState=false;

inline QString transactionStateName()
{
    return activeTransactionState?QStringLiteral("active"):QStringLiteral("inactive");
}

class ScopedLockObserver
{
public:
    explicit ScopedLockObserver(std::function<void(const SqlFailure&)> callback)
        : state_{std::move(callback),false},previous_(activeLockObserver)
    {
        activeLockObserver = &state_;
    }
    ~ScopedLockObserver() { activeLockObserver = previous_; }
    ScopedLockObserver(const ScopedLockObserver&)=delete;
    ScopedLockObserver& operator=(const ScopedLockObserver&)=delete;

private:
    LockObserverState state_;
    LockObserverState* previous_;
};

class ScopedTransactionState
{
public:
    explicit ScopedTransactionState(QString state)
        : previous_(activeTransactionState)
    { activeTransactionState=state==QStringLiteral("active"); }
    ~ScopedTransactionState() { activeTransactionState=previous_; }
    ScopedTransactionState(const ScopedTransactionState&)=delete;
    ScopedTransactionState& operator=(const ScopedTransactionState&)=delete;
private:
    bool previous_;
};

inline void observeFirstLockFailure(const SqlFailure& failure) noexcept
{
    auto* observer = activeLockObserver;
    if (!observer || observer->captured || !observer->callback) return;
    observer->captured = true;
    try { observer->callback(failure); } catch (...) {}
}

inline QString sqliteErrorName(const QString& nativeCode)
{
    bool ok=false;
    const int code=nativeCode.toInt(&ok,0);
    if (!ok) return {};
    switch (code) {
    case 5: return QStringLiteral("SQLITE_BUSY");
    case 6: return QStringLiteral("SQLITE_LOCKED");
    case 261: return QStringLiteral("SQLITE_BUSY_RECOVERY");
    case 517: return QStringLiteral("SQLITE_BUSY_SNAPSHOT");
    case 773: return QStringLiteral("SQLITE_BUSY_TIMEOUT");
    case 262: return QStringLiteral("SQLITE_LOCKED_SHAREDCACHE");
    case 13: return QStringLiteral("SQLITE_FULL");
    case 10: return QStringLiteral("SQLITE_IOERR");
    case 11: return QStringLiteral("SQLITE_CORRUPT");
    default: return (code & 0xff) == 5 ? QStringLiteral("SQLITE_BUSY_EXTENDED")
         : (code & 0xff) == 6 ? QStringLiteral("SQLITE_LOCKED_EXTENDED") : QString{};
    }
}

inline SqlFailure makeSqlFailure(const QSqlError& error,const QString& databasePath,
                                 const QString& role,const QString& operation,
                                 const QString& phase,const QString& transactionState,
                                 int retryCount=0)
{
    SqlFailure failure;
    failure.databasePath=databasePath;
    failure.role=role;
    failure.operation=operation;
    failure.phase=phase;
    failure.nativeCode=error.nativeErrorCode();
    failure.nativeCodeName=sqliteErrorName(failure.nativeCode);
    failure.errorText=error.text();
    failure.transactionState=transactionState;
    failure.retryCount=retryCount;
    if (isBusyOrLocked(error)) observeFirstLockFailure(failure);
    return failure;
}

inline bool isBusyOrLocked(const QSqlError& error)
{
    bool ok = false;
    const int code = error.nativeErrorCode().toInt(&ok);
    if (ok) return (code & 0xff) == 5 || (code & 0xff) == 6;
    const QString message = error.databaseText().toLower();
    return message.contains(QStringLiteral("database is locked"))
        || message.contains(QStringLiteral("database is busy"))
        || message.contains(QStringLiteral("database table is locked"));
}

[[noreturn]] inline void fail(const QSqlError& error)
{
    const auto failure=makeSqlFailure(error,{},QStringLiteral("unknown"),{},
        QStringLiteral("unknown"),transactionStateName());
    if (isBusyOrLocked(error)) throw TransientLockError(failure);
    fail(failure.errorText);
}

[[noreturn]] inline void fail(const QSqlError& error,const QString& databasePath,
                              const QString& role,const QString& operation,
                              const QString& phase,const QString& transactionState,
                              int retryCount=0)
{
    const auto failure=makeSqlFailure(error,databasePath,role,operation,phase,transactionState,retryCount);
    if (isBusyOrLocked(error)) throw TransientLockError(failure);
    fail(failure.errorText);
}

inline ConnectionContext queryConnectionContext(const QSqlQuery& query)
{
    if (!query.driver()) return {};
    return connectionContext(query.driver()->connectionName());
}

[[noreturn]] inline void fail(const QSqlError& error,const QSqlQuery& query,
                              const QString& phase,const QString& transactionState=transactionStateName(),
                              int retryCount=0)
{
    const auto context=queryConnectionContext(query);
    fail(error,context.databasePath,context.role,query.lastQuery(),phase,transactionState,retryCount);
}

inline ConnectionContext databaseConnectionContext(const QSqlDatabase& database)
{
    return connectionContext(database.connectionName());
}

[[noreturn]] inline void fail(const QSqlError& error,const QSqlDatabase& database,
                              const QString& operation,const QString& phase,
                              const QString& transactionState=transactionStateName(),
                              int retryCount=0)
{
    const auto context=databaseConnectionContext(database);
    fail(error,context.databasePath,context.role,operation,phase,transactionState,retryCount);
}

[[noreturn]] inline void failNative(const QString& errorText,int nativeCode,
                                   const QSqlDatabase& database,const QString& operation,
                                   const QString& phase,
                                   const QString& transactionState=transactionStateName(),
                                   int retryCount=0)
{
    SqlFailure failure;
    const auto context=databaseConnectionContext(database);
    failure.databasePath=context.databasePath;
    failure.role=context.role;
    failure.operation=operation;
    failure.phase=phase;
    failure.nativeCode=QString::number(nativeCode);
    failure.nativeCodeName=sqliteErrorName(failure.nativeCode);
    failure.errorText=errorText;
    failure.transactionState=transactionState;
    failure.retryCount=retryCount;
    if ((nativeCode & 0xff)==5 || (nativeCode & 0xff)==6) {
        observeFirstLockFailure(failure);
        throw TransientLockError(failure);
    }
    fail(errorText);
}

inline void rollbackOrFail(QSqlDatabase& database)
{
    if (database.rollback()) return;
    const auto error=database.lastError();
    const auto context=databaseConnectionContext(database);
    auto failure=makeSqlFailure(error,context.databasePath,context.role,
        QStringLiteral("ROLLBACK"),QStringLiteral("exec"),QStringLiteral("unknown"));
    const QString detail=error.isValid()?error.text()
        :QStringLiteral("SQLite driver did not report a rollback error");
    failure.errorText=QStringLiteral("SQLite transaction outcome is unknown and rollback failed: ")+detail;
    throw SqlFailureException(failure);
}

// QSQLITE's own busy timeout handles short waits. A bounded whole-transaction
// retry covers a lock that clears just after that timeout. The transaction
// caller must roll back before throwing TransientLockError.
template<class Operation, class RetryObserver>
auto retryTransientLocks(Operation&& operation, RetryObserver&& onRetry, int maxRetries = 2)
    -> decltype(operation())
{
    for (int retry = 0;; ++retry) {
        try {
            return operation();
        } catch (const TransientLockError& error) {
            error.retryCount=retry;
            if (retry >= maxRetries) throw;
            onRetry();
            QThread::msleep(static_cast<unsigned long>(25 * (1 << retry)));
        }
    }
}

template<class Operation>
auto retryTransientLocks(Operation&& operation, int maxRetries = 2)
    -> decltype(operation())
{
    return retryTransientLocks(std::forward<Operation>(operation), [] {}, maxRetries);
}

inline void exec(QSqlQuery& q) {
    if(!metricsDepth){if(!q.exec())fail(q.lastError(),q,QStringLiteral("exec"));return;}
    QElapsedTimer timer;timer.start();const bool ok=q.exec();
    ++threadMetrics.statements;threadMetrics.execNs+=timer.nsecsElapsed();
    if(!ok)fail(q.lastError(),q,QStringLiteral("exec"));
}
inline void prepare(QSqlQuery& q,const QString& statement)
{
    if(!q.prepare(statement))fail(q.lastError(),q,QStringLiteral("prepare"));
}
inline QSqlQuery sql(QSqlDatabase& db, const QString& text) {
    QSqlQuery q(db);
    if(!metricsDepth){if(!q.exec(text))fail(q.lastError(),db,text,QStringLiteral("exec"));return q;}
    QElapsedTimer timer;timer.start();const bool ok=q.exec(text);
    ++threadMetrics.statements;threadMetrics.execNs+=timer.nsecsElapsed();
    if(!ok)fail(q.lastError(),db,text,QStringLiteral("exec"));return q;
}
struct Connection {
    QString name = QUuid::createUuid().toString();
    QSqlDatabase db;
    Connection(const QString& path, bool readOnly = false,QString role = {}) {
        static std::once_flag bundledPluginPath;
        std::call_once(bundledPluginPath,[]{
            const auto plugins=QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("plugins"));
            if(qEnvironmentVariableIsEmpty("QT_PLUGIN_PATH")&&QDir(plugins).exists())QCoreApplication::addLibraryPath(plugins);
        });
        const QString resolvedPath=HistoryCacheCoordinator::canonicalFile(path);
        db = QSqlDatabase::addDatabase(QStringLiteral("QSQLITE"), name);
#ifdef Q_OS_WIN
        // The supported recording -> fingerprint -> session sidecar layout can
        // exceed MAX_PATH, including SQLite's -journal/-wal suffix. Use SQLite's
        // bundled Windows long-path VFS rather than shortening user locations.
        const QString nativePath=lockFilePath(resolvedPath);
        // Percent-encoding keeps the extended-path '?' separate from the URI
        // query. SQLite decodes it before the Windows VFS opens the filename.
        db.setDatabaseName(QStringLiteral("file:")+QString::fromLatin1(QUrl::toPercentEncoding(nativePath,":/"))
            +QStringLiteral("?vfs=win32-longpath"));
        const QString uriOption=QStringLiteral("QSQLITE_OPEN_URI;");
#else
        db.setDatabaseName(resolvedPath);
        const QString uriOption;
#endif
        db.setConnectOptions(uriOption+(readOnly ? QStringLiteral("QSQLITE_OPEN_READONLY;QSQLITE_BUSY_TIMEOUT=1000")
                                    : QStringLiteral("QSQLITE_BUSY_TIMEOUT=5000")));
        if(role.isEmpty())role=readOnly?QStringLiteral("history-read-only"):QStringLiteral("history-writer");
        if(!db.open()) {
            const auto error=db.lastError();
            close();
            fail(error,resolvedPath,role,QStringLiteral("open"),QStringLiteral("open"),QStringLiteral("inactive"));
        }
        setConnectionContext(name,{resolvedPath,role});
    }
    void close() { db.close(); db = {}; removeConnectionContext(name); QSqlDatabase::removeDatabase(name); }
    ~Connection() { close(); }
    Connection(const Connection&) = delete;
};
}
