# TM Core 来源与产品边界

本目录的遥测规范模型、JSON/Protocol Set codec、XML 导入、条件、取位、帧路由、解码、公式、当前值、UDP 接收与正式 SQLite 记录算法迁移自 `ZionLIU-hit/Vibe-Testing` 固定提交 `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004`，原位置为 `Software/VTMonitor_pure_1.1/src/` 下的同名模块。该提交产品版本为 VTM 1.9.0。

VTSuite 自己编译这些源码，不加载或启动 VTM、VTC、VTP 的程序、服务或配置。协议与资源归属使用 Catalog 的型号 scope，未迁移旧协议库清单、旧全局最近文件或旧 Agent Server。

产品适配位置：

- `../src/TmService.cpp`：型号 scope、协议文件/协议集与分页 API；独立的接收/解码线程；每个授权接收配置拥有一个原版 `UdpTelemetrySource`，主通道和动力学通道共享唯一当前值 Store。
- `../src/RpcServer.cpp`：TM 请求执行线程与现有 TC 请求线程独立，统一 Runtime 生命周期与取消令牌。
- `protocol/HistoryQueryDecoder.cpp`：从原 `history/HistoryQueryDecoder.cpp` 迁入。此文件定义 `LegacyFrameDecoder` 的工作线程条件执行辅助函数，实时 decoder 也依赖它；这里没有注册历史查询功能。
- `history/HistoryStore.cpp`：仅将记录构建标识改为 VTSuite 版本。其有界队列、原始报文 SQLite schema v3、WAL/FULL、流边界与提交序号行为沿用原实现。
- `history/simple/ObservationRecorder.cpp`：仅内移原 `SimpleHistory::variables()` 和生产 `observationFile()` 的小函数，固定使用正式 SQLite 后端。没有迁移历史查询 facade 或诊断 DuckDB 后端。
- `history/simple/SQLiteObservationStore.cpp`、`Observation*`、`State*`：原版 typed 观测、精确整数/数组、数值汇总与状态变化索引持久化；它们是记录后端，不是“状态监视”插件。
- `history/HistorySql.h`：为始终抛出异常的 `fail()` 补充 `[[noreturn]]`，不改变 SQL 行为。
- `tools/word_bridge`：保留原协议 DOCX/XLS 导入、DOCX/XLS 导出及所需 reader；入口精简为协议业务。Python 和依赖由 Bundle 一并离线交付，仅从 Runtime 自身目录启动。

协议集文档仍以内嵌 `sources[].protocol` 为运行单位，原文件名只作来源说明。协议集页面使用原 `displayViews` 结构及 `pageId/name/group/order/layout/telemetry` 字段，其中引用保留 `sourceId + packetId + telemetryId`。

当前值 API 的整数 raw 值使用精确十进制字符串；没有工程换算的整数 engineering 值也使用精确字符串。无样本返回 `hasData=false`、`quality=NO_DATA` 和 null 值。纳秒时间、更新序号同样以字符串传输。

正式记录在所选目录下创建 VTM 原有的会话 UUID `.sqlite` 文件，同一数据库包含原始报文与 typed 观测、汇总/状态索引；另存同名 `.protocol.json` 协议快照。停止时先排空原始报文队列，再排空受原始提交上界约束的 typed 队列。

新增的 `test_tm_core` 覆盖精确 UInt64、无数据、协议集来源离线重开、局部修改/版本冲突、主/动力学同时接收及正式 SQLite 读取。`test_tm_rpc_scheduler` 使用实际 JSON-RPC 管道检查 TM 请求占用时生产 TC 查询仍可完成及取消后的提交边界；测试用占用 callback 不进入产品。

## 状态监视迁移（2026-11-04）

`monitoring/MonitoringProfile*`、`MonitoringRuntime*`、`MonitoringSessionManager*`、`MonitoringTemplateStore*` 原样取自同一固定提交；`core/TelemetryRawComparison.h`、`testverdict` 的判读器及其编译依赖也来自该提交。没有新增第二套表达式或状态机算法。

`monitoring/MonitoringWorkspaceEventFeed.*` 来自原 `src/ui`；唯一解耦是将其 `MonitoringEventPresentation.h` 包含替换为已经定义所需事件分类函数的 `MonitoringProfile.h`。不依赖 QtGui / QtWidgets。

`../src/MonitoringService.*` 提供每型号的运行态和 API、协议绑定核对、公共事件发布。判读使用同一个 TelemetryStore，在完整数据批次和公式更新后同步评估，独立于网页是否打开。公式依赖通知使用批次副本，原始/typed 记录的批次保持原样。

`test_monitoring_modes_counter.cpp`、`test_monitoring_session_manager.cpp` 原样迁入；`test_monitoring_event_archive.cpp` 仅将 EventFeed 包含路径从 ui 改为 monitoring。`test_monitoring_service.cpp` 是 VTSuite 集成回归。
