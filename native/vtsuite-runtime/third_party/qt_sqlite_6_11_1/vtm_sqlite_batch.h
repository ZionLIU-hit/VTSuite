#ifndef VTM_SQLITE_BATCH_H
#define VTM_SQLITE_BATCH_H

#include <stdint.h>

typedef struct VtmSqliteBatchValue {
    int kind; /* 0 = NULL, 1 = int64, 2 = blob */
    int64_t integer;
    const void* bytes;
    int size;
} VtmSqliteBatchValue;

typedef void (*VtmSqliteFetchRow)(void* context,int row,VtmSqliteBatchValue* columns);
typedef int (*VtmSqliteVisitRow)(void* context,const VtmSqliteBatchValue* columns);

#ifdef __cplusplus
extern "C" {
#endif

/* Returns SQLITE_OK (0) on success, otherwise the SQLite result code.
   This entry point is for the current 16-column observation row shape.
   On failure, error is a borrowed sqlite3_errmsg() pointer for this connection. */
int vtm_sqlite_execute_bound_rows_v1(void* database,const char* sql,int rows,int columns,
    VtmSqliteFetchRow fetch_row,void* context,int64_t* inserted,const char** error);

/* Streams 16-column observation rows. Bind values use VtmSqliteBatchValue kinds;
   the row callback returns 1 to continue or 0 to stop. */
int vtm_sqlite_visit_bound_rows_v1(void* database,const char* sql,int binding_count,
    const VtmSqliteBatchValue* bindings,VtmSqliteVisitRow visit_row,void* context,
    int* stopped,const char** error);

/* Visits compact plot blocks without allocating a QVariant or copying the blob.
   The borrowed byte span is valid only for the duration of the visitor. */
typedef int (*VtmSqliteVisitBlock)(void*,int64_t,int64_t,int,const void*,int);
int vtm_sqlite_visit_plot_blocks_v1(void* database,const char* sql,int binding_count,
    const int64_t* bindings,VtmSqliteVisitBlock visitor,void* context,const char** error);

#ifdef __cplusplus
}
#endif

#endif
