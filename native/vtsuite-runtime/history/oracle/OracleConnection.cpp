#include "OracleConnection.h"
#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QRegularExpression>
#include <QSettings>
#include <QSqlError>
#include <QSqlQuery>
#include <QUuid>
#include <stdexcept>
#include <utility>
#ifdef Q_OS_WIN
#include <windows.h>
#endif

namespace VtmOracle {
namespace {
thread_local ScopedCredentials::Values* requestCredentials = nullptr;

QString password()
{
    return requestCredentials ? requestCredentials->secret : QString();
}
// ODBC error messages can include the entire connection string. Publish only recognized codes.
QString diagnosticCode(const QSqlError& error)
{
    static const QRegularExpression codes(QStringLiteral(R"(\b(ORA-[0-9]{5}|IM00[23]|HYT0[01])\b)"),
                                           QRegularExpression::CaseInsensitiveOption);
    const auto match = codes.match(error.databaseText() + QLatin1Char(' ') + error.driverText());
    if (match.hasMatch()) return match.captured(1).toUpper();
    static const QRegularExpression numeric(QStringLiteral(R"(^-?[0-9]{1,8}$)"));
    return error.nativeErrorCode() != "0" && numeric.match(error.nativeErrorCode()).hasMatch()
        ? error.nativeErrorCode() : QString();
}

QString loginFailure(const QSqlError& error)
{
    const QString code = diagnosticCode(error);
    QString hint = QStringLiteral("请核对 DSN、账号、Oracle 服务名及网络。");
    if (code == "IM002" || code == "IM003")
        hint = QStringLiteral("请在 64 位 ODBC 数据源管理器中注册 DSN 并确认可加载 Oracle 驱动。");
    else if (code == "ORA-01017" || code == "ORA-28000" || code == "ORA-28001")
        hint = QStringLiteral("请核对账号、密码及账号状态。");
    else if (code == "ORA-12154" || code == "ORA-12514" || code == "ORA-12541" || code.startsWith("HYT"))
        hint = QStringLiteral("请核对数据源服务名、监听地址、端口与网络。");
    return QStringLiteral("Oracle ODBC 连接失败") + (code.isEmpty() ? QString() : " (" + code + ")")
        + QStringLiteral("。") + hint;
}

#ifdef Q_OS_WIN
QStringList oracleDrivers()
{
    QSettings entries(QStringLiteral("HKEY_LOCAL_MACHINE\\SOFTWARE\\ODBC\\ODBCINST.INI\\ODBC Drivers"),
                      QSettings::Registry64Format);
    QStringList drivers;
    for (const auto& key : entries.childKeys()) {
        if (key.contains("Oracle", Qt::CaseInsensitive) &&
            entries.value(key).toString().compare("Installed", Qt::CaseInsensitive) == 0)
            drivers.append(key);
    }
    return drivers;
}

HMODULE loadRegisteredOracleDriver(const QString& dataSource)
{
    const auto entryKey = QStringLiteral("\\SOFTWARE\\ODBC\\ODBC.INI\\");
    for (const auto& hive : {QStringLiteral("HKEY_CURRENT_USER"), QStringLiteral("HKEY_LOCAL_MACHINE")}) {
        QSettings sources(hive + entryKey + QStringLiteral("ODBC Data Sources"), QSettings::Registry64Format);
        const auto driver = sources.value(dataSource).toString();
        if (driver.isEmpty()) continue;
        if (!driver.contains("Oracle", Qt::CaseInsensitive)) return nullptr;
        QSettings entry(hive + entryKey + dataSource, QSettings::Registry64Format);
        QString file = entry.value(QStringLiteral("Driver")).toString();
        if (!QFileInfo(file).isAbsolute()) {
            QSettings registration(QStringLiteral("HKEY_LOCAL_MACHINE\\SOFTWARE\\ODBC\\ODBCINST.INI\\") + driver,
                                   QSettings::Registry64Format);
            file = registration.value(QStringLiteral("Driver")).toString();
        }
        if (!QFileInfo(file).isAbsolute() || !QFileInfo(file).isFile()) return nullptr;
        const auto nativePath = QDir::toNativeSeparators(file);
        return LoadLibraryExW(reinterpret_cast<const wchar_t*>(nativePath.utf16()), nullptr,
                              LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    }
    return nullptr;
}
#endif

bool queryOk(QSqlDatabase& db, const QString& sql)
{
    QSqlQuery q(db);
    return q.exec(sql);
}

QStringList unreadableObjects(QSqlDatabase& db, const QList<QPair<QString,QString>>& objects)
{
    QStringList missing;
    for (const auto& [name, columns] : objects) {
        if (!queryOk(db, "SELECT " + columns + " FROM " + name + " WHERE 1=0")) missing.append(name);
    }
    return missing;
}

}

ScopedCredentials::ScopedCredentials(QString dataSource, QString login, QString secret)
{
    previous_ = requestCredentials;
    current_ = new Values{std::move(dataSource), std::move(login), std::move(secret), previous_};
    requestCredentials = current_;
}

ScopedCredentials::~ScopedCredentials()
{
    if (requestCredentials == current_) requestCredentials = previous_;
    delete current_;
}

QString OracleConnection::dsn()
{
    return requestCredentials ? requestCredentials->dataSource : QString();
}
QString OracleConnection::user()
{
    return requestCredentials ? requestCredentials->login : QString();
}

QStringList OracleConnection::availableDataSources()
{
    QStringList names;
#ifdef Q_OS_WIN
    for (const auto& hive : {QStringLiteral("HKEY_LOCAL_MACHINE"), QStringLiteral("HKEY_CURRENT_USER")}) {
        QSettings entries(hive + QStringLiteral("\\SOFTWARE\\ODBC\\ODBC.INI\\ODBC Data Sources"),
                          QSettings::Registry64Format);
        for (const auto& name : entries.childKeys()) {
            if (entries.value(name).toString().contains("Oracle", Qt::CaseInsensitive)
                && !names.contains(name, Qt::CaseInsensitive)) names.append(name);
        }
    }
    names.sort(Qt::CaseInsensitive);
#endif
    return names;
}

bool OracleConnection::isDataSourceName(const QString& candidate)
{
    // VTM stores a named DSN; connection strings could include a password.
    return !candidate.trimmed().isEmpty() && !candidate.contains(';') && !candidate.contains('=')
        && !candidate.contains('\n') && !candidate.contains('\r') && !candidate.contains(QChar::Null);
}

OracleConnection::OracleConnection(bool verifyHistorySchema)
    : OracleConnection(dsn(), user(), password(), verifyHistorySchema) {}

OracleConnection::OracleConnection(const QString& dataSource, const QString& login, const QString& secret,
                                   bool verifyHistorySchema)
{
    if (dataSource.isEmpty())
        throw std::runtime_error("请先配置 Oracle ODBC 数据源名称。");
    if (!isDataSourceName(dataSource))
        throw std::runtime_error("请输入已注册的 ODBC 数据源名称。");
    if (!QSqlDatabase::isDriverAvailable(QStringLiteral("QODBC")))
        throw std::runtime_error("缺少 Qt QODBC 插件。");
    connectionName_ = QStringLiteral("vtm-oracle-") + QUuid::createUuid().toString(QUuid::WithoutBraces);
    database_ = QSqlDatabase::addDatabase(QStringLiteral("QODBC"), connectionName_);
    try {
#ifdef Q_OS_WIN
        // The bundle starts with a clean PATH. Use the registered driver's own
        // directory for its vendor DLLs without changing the process search path.
        vendorDriver_ = loadRegisteredOracleDriver(dataSource);
#endif
        database_.setDatabaseName(dataSource);
        database_.setConnectOptions(QStringLiteral("SQL_ATTR_LOGIN_TIMEOUT=15"));
        database_.setNumericalPrecisionPolicy(QSql::HighPrecision);
        if (!database_.open(login, secret)) throw std::runtime_error(loginFailure(database_.lastError()).toStdString());
        if (verifyHistorySchema) {
            QSqlQuery version(database_);
            if (!version.exec(QStringLiteral("SELECT schema_version FROM vtm_history_schema WHERE singleton=1"))
                || !version.next() || version.value(0).toInt() != 1)
                throw std::runtime_error("无法读取 VTM Oracle 历史架构版本 1。请检查 tools/oracle/install.sql 和授权。");
        }
    } catch (...) {
        close();
        throw;
    }
}

QJsonObject OracleConnection::diagnose(const QString& dataSource, const QString& login, const QString& secret)
{
    QJsonObject report;
    QJsonArray steps;
    const auto step = [&](const char* id, const QString& label, const QString& state, const QString& detail) {
        steps.append(QJsonObject{{"id", id}, {"label", label}, {"state", state}, {"detail", detail}});
    };
    bool qtDriver = false;
    const QString probeName = QStringLiteral("vtm-odbc-probe-") + QUuid::createUuid().toString(QUuid::WithoutBraces);
    {
        const auto driver = QSqlDatabase::addDatabase("QODBC", probeName);
        qtDriver = driver.isValid();
    }
    QSqlDatabase::removeDatabase(probeName);
    step("plugin", QStringLiteral("Qt ODBC 插件"), qtDriver ? "ok" : "error",
         qtDriver ? QStringLiteral("已加载") : QStringLiteral("请完整解压便携包，并检查 sqldrivers/qsqlodbc.dll。"));
#ifdef Q_OS_WIN
    const auto drivers = oracleDrivers();
    step("vendor", QStringLiteral("Windows 64 位 Oracle ODBC 驱动"), drivers.isEmpty() ? "info" : "ok",
         drivers.isEmpty() ? QStringLiteral("未发现名称含 Oracle 的已注册驱动。请在 64 位 ODBC 管理器的“驱动程序”页核对。")
                           : drivers.join(QStringLiteral("、")));
    const bool listed = availableDataSources().contains(dataSource, Qt::CaseInsensitive);
    step("dsn", QStringLiteral("64 位数据源注册"), listed ? "ok" : "info",
         listed ? QStringLiteral("此数据源已注册。")
                : QStringLiteral("Oracle 数据源列表中没有找到该名称。请在 64 位 ODBC 管理器核对；已填写的名称仍会试连。"));

#endif
    bool connected = false;
    bool native = false;
    bool tdm = false;
    try {
        if (!qtDriver) throw std::runtime_error("请先恢复 Qt ODBC 插件。");
        if (!isDataSourceName(dataSource)) throw std::runtime_error("请在 64 位 ODBC 管理器创建数据源，再填写其名称。");
        OracleConnection connection(dataSource, login, secret);
        auto& db = connection.db();
        QSqlQuery ping(db);
        if (!ping.exec("SELECT 1 FROM dual") || !ping.next() || ping.value(0).toInt() != 1)
            throw std::runtime_error("连接已打开，但 Oracle 查询未成功。请核对 DSN 指向的服务和账号权限。");
        connected = true;
        step("login", QStringLiteral("Oracle 登录"), "ok", QStringLiteral("连接成功，已读取 DUAL。"));
        QSqlQuery version(db);
        const bool hasVersion = version.exec("SELECT schema_version FROM vtm_history_schema WHERE singleton=1") && version.next();
        const bool validVersion = hasVersion && version.value(0).toInt() == 1;
        step("schema", QStringLiteral("VTM 历史架构"), validVersion ? "ok" : "error",
             validVersion ? QStringLiteral("版本 1")
                          : hasVersion ? QStringLiteral("版本 %1；此程序要求版本 1。").arg(version.value(0).toInt())
                                       : QStringLiteral("未读到架构版本。请核对初始化状态、账号和同义词。"));
        const auto missing = unreadableObjects(db, {
            {"VTM_SESSION","session_id,started_ns,state,raw_upper,obs_upper,protocol_hash,obs_error"},
            {"VTM_PACKET","session_id,seq,receive_ns,raw_length,raw_data,source_name,channel_name,epoch_id"},
            {"VTM_VARIABLE","session_id,var_key,telemetry_id,name,unit,type_id,bit_width,is_state,enums_json"},
            {"VTM_DOMAIN","session_id,domain_key,source_name,channel_name,clock_name,segment_id"},
            {"VTM_OBSERVATION","session_id,seq,logical_frame,ordinal,var_key,domain_key,time_ns,receive_ns,production_ns,raw_kind,raw_value,eng_kind,eng_value,quality,applicability"},
            {"VTM_REJECTION","session_id,seq,rejection_no,logical_frame,channel_name,byte_offset,slice_length,reason"}
        });
        native = validVersion && missing.isEmpty();
        step("native", QStringLiteral("VTM 历史表读取"), missing.isEmpty() ? "ok" : "error",
             missing.isEmpty() ? QStringLiteral("6 个历史数据表可读。")
                               : QStringLiteral("请核对字段、SELECT 权限及同义词：%1").arg(missing.join(", ")));
        auto missingTdm = unreadableObjects(db, {
            {"T_TASK","ts_id,ts_name,ts_exp_id,ts_time_flag_leng"},
            {"T_TASK_GROUP","tg_task_id,tg_group_id,tg_group_name,tg_group_count"},
            {"T_GROUP_CHANNEL","gc_task_id,gc_gro_id,gc_cha_id,gc_cha_type,gc_cha_name,gc_sour_st_index,gc_sour_length,gc_note,gc_start_bit,gc_end_bit,gc_m"},
            {"T_DATA_TYPE","dt_id,dt_name,dt_length"},
            {"T_DATA_SOURCE","ds_task_id,ds_group_id,ds_l3_p_s,ds_sour_con,ds_sour_sum_con,ds_sour_length,ds_sour_lob,ds_beg_date,ds_end_date"}
        });
        if (!missingTdm.contains("T_DATA_SOURCE") &&
            !queryOk(db, "SELECT ds_packet_lob FROM t_data_source WHERE 1=0") &&
            !queryOk(db, "SELECT b_packetlob FROM t_data_source WHERE 1=0"))
            missingTdm.append("T_DATA_SOURCE (DS_PACKET_LOB / B_PACKETLOB)");
        step("tdm_tables", QStringLiteral("旧 TDM 归档表读取"), missingTdm.isEmpty() ? "ok" : "info",
             missingTdm.isEmpty() ? QStringLiteral("试验、包组、通道、类型及整包字段可读。")
                                  : QStringLiteral("需要读取旧归档时，请核对对象、字段及授权：%1").arg(missingTdm.join(", ")));
        // Compile the same call shape as the reader, without executing the archived
        // procedure or touching any trial. Oracle checks names, types and privileges.
        const bool tdmCall = queryOk(db, "DECLARE t BLOB; v BLOB; flag NUMBER; n NUMBER; BEGIN "
                                        "IF FALSE THEN p_get_channel_l3_xcp(0,0,0,0,flag,t,v); "
                                        "n := DBMS_LOB.GETLENGTH(t); END IF; END;");
        tdm = tdmCall && missingTdm.isEmpty();
        step("tdm_proc", QStringLiteral("旧 TDM 工程值接口"), tdmCall ? "ok" : "info",
             tdmCall ? QStringLiteral("过程签名和 LOB 包引用可解析。")
                     : QStringLiteral("需要读取旧归档时，请核对 P_GET_CHANNEL_L3_XCP、DBMS_LOB 及 EXECUTE 权限。"));
    } catch (const std::exception& failure) {
        step("login", QStringLiteral("Oracle 登录"), "error", QString::fromUtf8(failure.what()));
        step("objects", QStringLiteral("VTM / 旧 TDM 对象"), "skipped", QStringLiteral("登录后可检查表和存储过程。"));
    }
    report.insert("connected", connected);
    report.insert("native_readable", native);
    report.insert("tdm_readable", tdm);
    report.insert("steps", steps);
    return report;
}

void OracleConnection::close()
{
    database_.close();
    database_ = QSqlDatabase();
    QSqlDatabase::removeDatabase(connectionName_);
#ifdef Q_OS_WIN
    if (vendorDriver_) FreeLibrary(static_cast<HMODULE>(vendorDriver_));
    vendorDriver_ = nullptr;
#endif
}

OracleConnection::~OracleConnection() { close(); }
}
