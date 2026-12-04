# VTM 的同线程 SQLite 取消入口

本目录保留 `qt/qtbase` 官方 `v6.11.1` 中的 SQLite driver 与 bundled SQLite 原始源码。Windows WAL 共享句柄锁的检查、系统锁操作和状态更新位于同一互斥区，修补 `sqlite3.c` 在并发连接释放共享读锁时可能阻塞检查点的问题；本地新增文件为 `CMakeLists.txt`、`vtm_sqlite_progress.cpp` 和本文。`upstream-CMakeLists.txt` 是原构建定义，供核对 SQLite feature 选项。

上游来源：

- <https://github.com/qt/qtbase/tree/v6.11.1/src/plugins/sqldrivers/sqlite>
- <https://github.com/qt/qtbase/tree/v6.11.1/src/3rdparty/sqlite>
- <https://github.com/qt/qtbase/tree/v6.11.1/LICENSES>

该 tag 自带 SQLite 3.53.0。`sqlite3.h` 的 `SQLITE_SOURCE_ID` 为 `2026-04-09 11:41:38 4525003a53a7fc63ca75c59b22c79608659ca12f0131f52c18637f829977f20b`，与本轮使用的原 Qt 6.11.1 Windows qsqlite.dll 中的 source-id 字面值一致。构建使用同版 Qt private headers，未切换数据库产品或原始记录格式。

新增的唯一 C 接口 `vtm_sqlite_set_progress_handler_v1` 在 driver 自己的模块中调用其 bundled `sqlite3_progress_handler`。VTM 从实际 `QSqlDriver` 的模块解析入口，在 worker 执行大 `CREATE INDEX` 的作用域内注册并卸载回调。回调只读取仍然存活的 atomic cancel token，不从 UI 线程释放对象、不强关 SQLite、不调用其它 sqlite DLL 的函数。

必须使用 Qt 6.11.1 的开发环境重建此目标，因为 `QSqlCachedResult` 等为 Qt private ABI。目标名 `vtm_qsqlite`，输出为构建目录下 `plugins/sqldrivers/qsqlite.dll`。部署时先执行现有 windeployqt，再用此产物覆盖 VTM 及其 MCP 目录中的同名 driver，避免被 stock driver 覆盖。发布包包含运行 DLL 与版权许可；开发源码和测试工具不作为运行内容复制。

`vtm_sqlite_cancel_probe <plugins目录> <新的独立输出目录>` 直接使用指定发布目录的 driver，创建合成缓存验证实际 SQLite interrupt、产品索引 API 的 `CANCELLED` 映射、未留下完整索引，以及卸载回调后同一连接仍可查询。它不访问设备，也不打开用户数据库。

Qt driver 按原文件标注的 LGPL-3.0/GPL/商业多许可发布；本目录分发使用 LGPL-3.0 选项，附 LGPL-3.0 和其引用的 GPL-3.0 文本。上游 CMake 文件为 BSD-3-Clause。SQLite 为源码中声明的 public-domain blessing，见 `qt_attribution.json` 和 `sqlite3.c`。本地新增的 progress 入口采用 LGPL-3.0-only。
