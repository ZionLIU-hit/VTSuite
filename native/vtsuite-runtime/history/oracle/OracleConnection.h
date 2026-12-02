#pragma once
#include <QJsonObject>
#include <QSqlDatabase>
#include <QStringList>
#include <QString>

namespace VtmOracle {
// A request-scoped credential binding for Oracle readers that otherwise use
// the VTM default connection. The password is thread-local and never exposed
// by the database identity returned in a query manifest.
class ScopedCredentials {
public:
    struct Values {
        QString dataSource, login, secret;
        Values* previous = nullptr;
    };
    ScopedCredentials(QString dataSource, QString login, QString secret);
    ~ScopedCredentials();
    ScopedCredentials(const ScopedCredentials&) = delete;
    ScopedCredentials& operator=(const ScopedCredentials&) = delete;
private:
    Values* previous_ = nullptr;
    Values* current_ = nullptr;
};
// The connection and all statements referring to it belong to the creating thread.
class OracleConnection {
public:
    explicit OracleConnection(bool verifyHistorySchema = true);
    OracleConnection(const QString& dataSource, const QString& login, const QString& secret,
                     bool verifyHistorySchema = false);
    ~OracleConnection();
    OracleConnection(const OracleConnection&) = delete;
    OracleConnection& operator=(const OracleConnection&) = delete;

    QSqlDatabase& db() { return database_; }
    static QString dsn();
    static QString user();
    static QStringList availableDataSources();
    static bool isDataSourceName(const QString& candidate);
    static QJsonObject diagnose(const QString& dataSource, const QString& login, const QString& secret);

private:
    void close();
    QString connectionName_;
    QSqlDatabase database_;
#ifdef Q_OS_WIN
    void* vendorDriver_ = nullptr;
#endif
};
}
