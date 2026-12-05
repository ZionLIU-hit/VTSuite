// Copyright (C) 2026 VibeTesting contributors
// SPDX-License-Identifier: LGPL-3.0-only
#include <QtCore/qglobal.h>
#include "sqlite3.h"
#include "vtm_sqlite_batch.h"

// This entry point lives in the same module as QSQLiteDriver and its bundled
// SQLite engine. Callers resolve it from their actual driver's module, never
// from an unrelated sqlite DLL, and register/unregister on the owning worker.
extern "C" Q_DECL_EXPORT void vtm_sqlite_set_progress_handler_v1(
    void* database,int operations,int (*callback)(void*),void* context)
{
    sqlite3_progress_handler(static_cast<sqlite3*>(database),operations,callback,context);
}

namespace {
int bindBatchValue(sqlite3_stmt* statement,int index,const VtmSqliteBatchValue& value)
{
    switch(value.kind) {
    case 0:
        return sqlite3_bind_null(statement,index);
    case 1:
        return sqlite3_bind_int64(statement,index,static_cast<sqlite3_int64>(value.integer));
    case 2:
        if(value.size<0||(value.size>0&&!value.bytes))return SQLITE_MISUSE;
        return value.size==0?sqlite3_bind_zeroblob(statement,index,0)
            :sqlite3_bind_blob(statement,index,value.bytes,value.size,SQLITE_TRANSIENT);
    default:
        return SQLITE_MISUSE;
    }
}

int readBatchColumn(sqlite3_stmt* statement,int index,VtmSqliteBatchValue* value)
{
    switch(sqlite3_column_type(statement,index)) {
    case SQLITE_NULL:
        *value={0,0,nullptr,0};
        return SQLITE_OK;
    case SQLITE_INTEGER:
        *value={1,static_cast<int64_t>(sqlite3_column_int64(statement,index)),nullptr,0};
        return SQLITE_OK;
    case SQLITE_BLOB: {
        const void* bytes=sqlite3_column_blob(statement,index);
        const int size=sqlite3_column_bytes(statement,index);
        if(size<0||(size>0&&!bytes))return SQLITE_NOMEM;
        *value={2,0,bytes,size};
        return SQLITE_OK;
    }
    default:
        return SQLITE_MISMATCH;
    }
}
}

extern "C" Q_DECL_EXPORT int vtm_sqlite_execute_bound_rows_v1(
    void* database,const char* sql,int rows,int columns,VtmSqliteFetchRow fetch_row,
    void* context,int64_t* inserted,const char** error)
{
    auto* db=static_cast<sqlite3*>(database);
    if(inserted)*inserted=0;
    if(error)*error=nullptr;
    if(!db||!sql||rows<0||columns!=16||!fetch_row||!inserted) {
        if(error)*error="invalid bound-row arguments";
        return SQLITE_MISUSE;
    }

    sqlite3_stmt* statement=nullptr;
    int status=sqlite3_prepare_v2(db,sql,-1,&statement,nullptr);
    if(status==SQLITE_OK&&!statement)status=SQLITE_MISUSE;
    if(status==SQLITE_OK&&sqlite3_bind_parameter_count(statement)!=columns)status=SQLITE_RANGE;
    VtmSqliteBatchValue values[16]{};
    if(status==SQLITE_OK) {
        for(int row=0;row<rows&&status==SQLITE_OK;++row) {
            for(int column=0;column<columns;++column)values[column]={};
            fetch_row(context,row,values);
            for(int column=0;column<columns&&status==SQLITE_OK;++column) {
                status=bindBatchValue(statement,column+1,values[column]);
            }
            if(status!=SQLITE_OK)break;

            status=sqlite3_step(statement);
            if(status!=SQLITE_DONE)break;
            *inserted+=static_cast<int64_t>(sqlite3_changes64(db));

            status=sqlite3_reset(statement);
        }
    }

    if(statement) {
        const int finalizeStatus=sqlite3_finalize(statement);
        if(status==SQLITE_OK&&finalizeStatus!=SQLITE_OK)status=finalizeStatus;
    }
    if(status!=SQLITE_OK&&error)*error=sqlite3_errmsg(db);
    return status;
}

extern "C" Q_DECL_EXPORT int vtm_sqlite_visit_bound_rows_v1(
    void* database,const char* sql,int binding_count,const VtmSqliteBatchValue* bindings,
    VtmSqliteVisitRow visit_row,void* context,int* stopped,const char** error)
{
    auto* db=static_cast<sqlite3*>(database);
    if(stopped)*stopped=0;
    if(error)*error=nullptr;
    if(!db||!sql||binding_count<0||(binding_count>0&&!bindings)||!visit_row) {
        if(error)*error="invalid bound-read arguments";
        return SQLITE_MISUSE;
    }

    sqlite3_stmt* statement=nullptr;
    const char* localError=nullptr;
    int status=sqlite3_prepare_v2(db,sql,-1,&statement,nullptr);
    if(status==SQLITE_OK&&!statement)status=SQLITE_MISUSE;
    if(status==SQLITE_OK&&sqlite3_bind_parameter_count(statement)!=binding_count) {
        status=SQLITE_RANGE;localError="SQLite bound-read parameter count mismatch";
    }
    if(status==SQLITE_OK&&sqlite3_column_count(statement)!=16) {
        status=SQLITE_MISMATCH;localError="SQLite observation query must return 16 columns";
    }
    for(int index=0;index<binding_count&&status==SQLITE_OK;++index)
        status=bindBatchValue(statement,index+1,bindings[index]);

    if(status==SQLITE_OK) {
        for(;;) {
            const int step=sqlite3_step(statement);
            if(step==SQLITE_DONE)break;
            if(step!=SQLITE_ROW) {status=step;break;}

            VtmSqliteBatchValue columns[16]{};
            for(int column=0;column<16&&status==SQLITE_OK;++column) {
                status=readBatchColumn(statement,column,&columns[column]);
                if(status==SQLITE_MISMATCH)localError="SQLite observation column has an unsupported storage class";
            }
            if(status!=SQLITE_OK)break;
            const int keepGoing=visit_row(context,columns);
            if(keepGoing==0) {if(stopped)*stopped=1;break;}
            if(keepGoing!=1) {status=SQLITE_MISUSE;localError="SQLite observation visitor returned an invalid state";break;}
        }
    }

    if(statement) {
        const int finalizeStatus=sqlite3_finalize(statement);
        if(status==SQLITE_OK&&finalizeStatus!=SQLITE_OK)status=finalizeStatus;
    }
    if(status!=SQLITE_OK&&error)*error=localError?localError:sqlite3_errmsg(db);
    return status;
}

extern "C" Q_DECL_EXPORT int vtm_sqlite_visit_plot_blocks_v1(
    void* database,const char* sql,int binding_count,const int64_t* bindings,
    VtmSqliteVisitBlock visitor,void* context,const char** error)
{
    auto* db=static_cast<sqlite3*>(database);
    sqlite3_stmt* statement=nullptr;
    int status=sqlite3_prepare_v2(db,sql,-1,&statement,nullptr);
    if(status==SQLITE_OK && (!statement || sqlite3_column_count(statement)!=4
            || sqlite3_bind_parameter_count(statement)!=binding_count)) status=SQLITE_MISMATCH;
    for(int i=0;i<binding_count && status==SQLITE_OK;++i)
        status=sqlite3_bind_int64(statement,i+1,bindings[i]);
    while(status==SQLITE_OK){
        const int step=sqlite3_step(statement);
        if(step==SQLITE_DONE) break;
        if(step!=SQLITE_ROW){status=step;break;}
        const auto* bytes=sqlite3_column_blob(statement,3);
        const int size=sqlite3_column_bytes(statement,3);
        if(!visitor(context,sqlite3_column_int64(statement,0),sqlite3_column_int64(statement,1),
                    sqlite3_column_int(statement,2),bytes,size)) break;
    }
    const int finalized=sqlite3_finalize(statement);
    if(status==SQLITE_OK) status=finalized;
    if(error) *error=status==SQLITE_OK?nullptr:sqlite3_errmsg(db);
    return status;
}
