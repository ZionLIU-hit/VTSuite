#pragma once
#include <QSqlDatabase>
#include <QSqlQuery>
#include <QSqlError>
#include <QUuid>
#include <QElapsedTimer>
#include <QJsonObject>
#include <QDir>
#include <QFileInfo>
#include <QCoreApplication>
#include <QUrl>
#include <mutex>
#include <stdexcept>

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
inline void exec(QSqlQuery& q) {
    if(!metricsDepth){if(!q.exec())fail(q.lastError().text());return;}
    QElapsedTimer timer;timer.start();const bool ok=q.exec();
    ++threadMetrics.statements;threadMetrics.execNs+=timer.nsecsElapsed();
    if(!ok)fail(q.lastError().text());
}
inline QSqlQuery sql(QSqlDatabase& db, const QString& text) {
    QSqlQuery q(db);
    if(!metricsDepth){if(!q.exec(text))fail(q.lastError().text());return q;}
    QElapsedTimer timer;timer.start();const bool ok=q.exec(text);
    ++threadMetrics.statements;threadMetrics.execNs+=timer.nsecsElapsed();
    if(!ok)fail(q.lastError().text());return q;
}
struct Connection {
    QString name = QUuid::createUuid().toString();
    QSqlDatabase db;
    Connection(const QString& path, bool readOnly = false) {
        static std::once_flag bundledPluginPath;
        std::call_once(bundledPluginPath,[]{
            const auto plugins=QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("plugins"));
            if(qEnvironmentVariableIsEmpty("QT_PLUGIN_PATH")&&QDir(plugins).exists())QCoreApplication::addLibraryPath(plugins);
        });
        db = QSqlDatabase::addDatabase(QStringLiteral("QSQLITE"), name);
#ifdef Q_OS_WIN
        // The supported recording -> fingerprint -> session sidecar layout can
        // exceed MAX_PATH, including SQLite's -journal/-wal suffix. Use SQLite's
        // bundled Windows long-path VFS rather than shortening user locations.
        QString nativePath=QDir::toNativeSeparators(QFileInfo(path).absoluteFilePath());
        if(!nativePath.startsWith(QStringLiteral("\\\\?\\"))) {
            if(nativePath.startsWith(QStringLiteral("\\\\")))nativePath=QStringLiteral("\\\\?\\UNC\\")+nativePath.mid(2);
            else nativePath=QStringLiteral("\\\\?\\")+nativePath;
        }
        // Percent-encoding keeps the extended-path '?' separate from the URI
        // query. SQLite decodes it before the Windows VFS opens the filename.
        db.setDatabaseName(QStringLiteral("file:")+QString::fromLatin1(QUrl::toPercentEncoding(nativePath,":/"))
            +QStringLiteral("?vfs=win32-longpath"));
        const QString uriOption=QStringLiteral("QSQLITE_OPEN_URI;");
#else
        db.setDatabaseName(path);
        const QString uriOption;
#endif
        db.setConnectOptions(uriOption+(readOnly ? QStringLiteral("QSQLITE_OPEN_READONLY;QSQLITE_BUSY_TIMEOUT=1000")
                                    : QStringLiteral("QSQLITE_BUSY_TIMEOUT=1000")));
        if (!db.open()) { const auto error = db.lastError().text(); close(); fail(error); }
    }
    void close() { db.close(); db = {}; QSqlDatabase::removeDatabase(name); }
    ~Connection() { close(); }
    Connection(const Connection&) = delete;
};
}
