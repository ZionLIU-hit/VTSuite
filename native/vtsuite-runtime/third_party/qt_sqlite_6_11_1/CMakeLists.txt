# The source and SQLite feature list are from qt/qtbase v6.11.1. Qt private SQL
# classes are version-specific; the packaged plugin must use this exact Qt ABI.
if(NOT Qt6_VERSION VERSION_EQUAL "6.11.1")
    message(FATAL_ERROR "VTM's cancellable SQLite driver requires Qt 6.11.1 (same private driver ABI).")
endif()
find_package(Qt6 6.11.1 EXACT REQUIRED COMPONENTS CorePrivate SqlPrivate)
enable_language(C)
qt_add_plugin(vtm_qsqlite SHARED CLASS_NAME QSQLiteDriverPlugin
    qsql_sqlite.cpp qsql_sqlite_p.h qsql_sqlite_vfs.cpp qsql_sqlite_vfs_p.h
    smain.cpp sqlite3.c vtm_sqlite_progress.cpp)
set_target_properties(vtm_qsqlite PROPERTIES OUTPUT_NAME qsqlite PREFIX ""
    LIBRARY_OUTPUT_DIRECTORY "${PROJECT_BINARY_DIR}/plugins/sqldrivers"
    RUNTIME_OUTPUT_DIRECTORY "${PROJECT_BINARY_DIR}/plugins/sqldrivers")
target_include_directories(vtm_qsqlite PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(vtm_qsqlite PRIVATE Qt6::Core Qt6::CorePrivate Qt6::SqlPrivate)
target_compile_definitions(vtm_qsqlite PRIVATE QT_PLUGIN QT_USE_QSTRINGBUILDER QT_NO_CAST_FROM_ASCII
    QT_NO_CAST_TO_ASCII QT_NO_CONTEXTLESS_CONNECT
    SQLITE_ENABLE_COLUMN_METADATA SQLITE_ENABLE_FTS3 SQLITE_ENABLE_FTS3_PARENTHESIS
    SQLITE_ENABLE_FTS4 SQLITE_ENABLE_FTS5 SQLITE_ENABLE_GEOPOLY SQLITE_ENABLE_JSON1
    SQLITE_ENABLE_MATH_FUNCTIONS SQLITE_ENABLE_RTREE SQLITE_OMIT_COMPLETE
    $<$<CONFIG:Release>:NDEBUG>)
get_target_property(vtm_sqlite_enabled_private Qt6::Core QT_ENABLED_PRIVATE_FEATURES)
get_target_property(vtm_sqlite_disabled_private Qt6::Core QT_DISABLED_PRIVATE_FEATURES)
get_target_property(vtm_sqlite_disabled_public Qt6::Core QT_DISABLED_PUBLIC_FEATURES)
foreach(vtm_sqlite_feature localtime_r localtime_s posix_fallocate)
    if(vtm_sqlite_feature IN_LIST vtm_sqlite_enabled_private)
        string(TOUPPER "${vtm_sqlite_feature}" vtm_sqlite_macro)
        target_compile_definitions(vtm_qsqlite PRIVATE "HAVE_${vtm_sqlite_macro}=1")
    endif()
endforeach()
if(NOT "largefile" IN_LIST vtm_sqlite_enabled_private)
    target_compile_definitions(vtm_qsqlite PRIVATE SQLITE_DISABLE_LFS)
endif()
if("dlopen" IN_LIST vtm_sqlite_disabled_private)
    target_compile_definitions(vtm_qsqlite PRIVATE SQLITE_OMIT_LOAD_EXTENSION)
elseif(CMAKE_DL_LIBS)
    target_link_libraries(vtm_qsqlite PRIVATE ${CMAKE_DL_LIBS})
endif()
if("thread" IN_LIST vtm_sqlite_disabled_public)
    target_compile_definitions(vtm_qsqlite PRIVATE SQLITE_THREADSAFE=0)
endif()
if(UNIX)
    target_compile_definitions(vtm_qsqlite PRIVATE HAVE_USLEEP=1)
endif()
install(TARGETS vtm_qsqlite LIBRARY DESTINATION plugins/sqldrivers
    RUNTIME DESTINATION plugins/sqldrivers)
