#pragma once
#include "HistorySql.h"
#include <QSqlDriver>
#include <QVariant>
#include <atomic>
#include <memory>
#ifdef Q_OS_WIN
#include <QtCore/qt_windows.h>
#else
#include <QLibrary>
#include <dlfcn.h>
#endif

// A statement-scoped, same-worker progress hook. The driver and connection
// outlive this guard; the caller's cancellation token outlives the statement.
// Cancellation never releases the connection or calls a foreign SQLite engine.
struct sqlite3;
class HistorySqliteCancellation final {
    using Install=void (*)(void*,int,int (*)(void*),void*);
    Install install_=nullptr;
    void* database_=nullptr;
    const std::atomic_bool& cancel_;
    struct Context {const std::atomic_bool* token=nullptr;quint64 visits=0;} context_;
    QString moduleFile_;
#ifndef Q_OS_WIN
    std::unique_ptr<QLibrary> library_;
#endif
    static int cancelled(void* value) {auto& context=*static_cast<Context*>(value);++context.visits;return context.token->load(std::memory_order_relaxed)?1:0;}
public:
    HistorySqliteCancellation(QSqlDatabase& connection,const std::atomic_bool& cancel):cancel_(cancel) {
        if(cancel_.load())HistorySql::fail("CANCELLED");
        auto* driver=connection.driver();auto native=driver?driver->handle():QVariant{};
        if(!native.isValid()||qstrcmp(native.typeName(),"sqlite3*")!=0)
            HistorySql::fail(QStringLiteral("当前 SQLite 驱动无法提供安全取消接口，请使用本轮完整 Portable。"));
        database_=*static_cast<sqlite3**>(native.data());
#ifdef Q_OS_WIN
        HMODULE module=nullptr;
        if(GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(driver->metaObject()),&module)) {
            install_=reinterpret_cast<Install>(GetProcAddress(module,"vtm_sqlite_set_progress_handler_v1"));
            wchar_t path[4096];const auto length=GetModuleFileNameW(module,path,4096);if(length)moduleFile_=QString::fromWCharArray(path,length);
        }
#else
        Dl_info module{};
        if(dladdr(driver->metaObject(),&module)&&module.dli_fname) {
            library_=std::make_unique<QLibrary>(QString::fromLocal8Bit(module.dli_fname));
            moduleFile_=QString::fromLocal8Bit(module.dli_fname);
            install_=reinterpret_cast<Install>(library_->resolve("vtm_sqlite_set_progress_handler_v1"));
        }
#endif
        if(!database_||!install_)
            HistorySql::fail(QStringLiteral("当前 SQLite 驱动缺少同线程取消接口，区间定位索引尚未开始；请使用本轮完整 Portable。"));
        context_.token=&cancel_;install_(database_,2048,&cancelled,&context_);
    }
    ~HistorySqliteCancellation(){if(install_)install_(database_,0,nullptr,nullptr);}
    HistorySqliteCancellation(const HistorySqliteCancellation&)=delete;
    HistorySqliteCancellation& operator=(const HistorySqliteCancellation&)=delete;
    quint64 checks()const{return context_.visits;}
    QString driverModuleFile()const{return moduleFile_;}
    void* nativeDatabase() const {return database_;}
};
