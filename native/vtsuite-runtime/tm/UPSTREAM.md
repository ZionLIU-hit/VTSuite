# TM Core 来源与产品边界

本目录的大部分遥测规范模型、JSON/Protocol Set codec、XML 导入、条件、取位、帧路由、解码、公式、当前值和 UDP 接收代码最初迁移自 `ZionLIU-hit/Vibe-Testing` 提交 `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004`。原位置为 `Software/VTMonitor_pure_1.1/src/`。历史存储和查询核心已更新为 VTM 1.10.0 固定提交 `2f6c3d552ce5e0bb237405a76a06482964e3dbb3`。

VTSuite 自己编译这些源码，不加载或启动 VTM、VTC、VTP 的程序、服务或配置。协议与资源归属使用 Catalog 的型号 scope，未迁移旧协议库清单、旧全局最近文件或旧 Agent Server。

产品适配位置：

- `../src/TmService.cpp`：型号 scope、协议文件/协议集与分页 API；独立的接收/解码线程；每个授权接收配置拥有一个原版 `UdpTelemetrySource`，主通道和动力学通道共享唯一当前值 Store。
- `../src/RpcServer.cpp`：TM 请求执行线程与现有 TC 请求线程独立，统一 Runtime 生命周期与取消令牌。
- `protocol/HistoryQueryDecoder.cpp`：编译 VTM 1.10.0 的工作线程条件执行辅助函数版本，实时 decoder 和历史 raw packet 解码共享它。
- `history/HistoryStore.cpp`：编译 VTM 1.10.0 原始报文 writer，保留有界队列、SQLite WAL/FULL、流边界与提交序号，并只把 build 标识改成 VTSuite 版本。原始报文仍在 `<session>.sqlite`。
- `history/simple/ObservationRecorder.cpp` 与 `CompactObservation*`：编译 VTM 1.10.0 typed observation writer，生产派生库位于 `.observations-v2/<session>.sqlite`。`ObservationShards` 通过同名 `.sqlite.parts` 管理热库与归档库，`ShardRead` 合并固定范围的冷、热数据，写入受 raw committed sequence fence 限制。
- `history/SimpleHistory` facades、`HistoryQuery`、`HistoryCurrentProtocol`、`HistoryRecordReader`、`HistoryCacheCoordinator`、`HistoryReplay` facades、`HistoryPlotDataReader` facade、`PlotDataSet`：在 `vtsuite_tm_core` 中编译 VTM 的本地历史查询、分页、绘图、回放与缓存生命周期实现。`src/HistoryService.cpp` 只负责 VTSuite scope、RPC handle、取消、导出和 Native API 适配。
- `third_party/qt_sqlite_6_11_1`：使用同一 Qt 6.11.1 private SQL ABI 编译 VTM QSQLite driver，使 Native history 使用其 SQLite WAL 长路径和 statement progress cancellation 实现。许可文件随 source 保留。
- `history/HistorySql.h`：沿用 VTM 的连接锁、路径、事务、取消和诊断实现。
- `tools/word_bridge`：保留原协议 DOCX/XLS 导入、DOCX/XLS 导出及所需 reader；入口精简为协议业务。Python 和依赖由 Bundle 一并离线交付，仅从 Runtime 自身目录启动。

协议集文档仍以内嵌 `sources[].protocol` 为运行单位，原文件名只作来源说明。协议集页面使用原 `displayViews` 结构及 `pageId/name/group/order/layout/telemetry` 字段，其中引用保留 `sourceId + packetId + telemetryId`。

当前值 API 的整数 raw 值使用精确十进制字符串；没有工程换算的整数 engineering 值也使用精确字符串。无样本返回 `hasData=false`、`quality=NO_DATA` 和 null 值。纳秒时间、更新序号同样以字符串传输。

正式记录在所选目录下创建 VTM 会话 UUID `<session>.sqlite` 原始库、同名 `.protocol.json` 协议快照和 `.observations-v2/<session>.sqlite` 观测目录库及同名 `.sqlite.parts` 分片目录。停止时先排空原始报文队列，再排空受原始提交上界约束的 typed 队列。历史查询会读取 VTM embedded/row/compact 兼容布局，raw-only 旧库需要时在 `.legacy-observations/<decode fingerprint>/<session>.sqlite` 补建派生观测；原始记录保持只读。

`test_tm_core` 覆盖精确 UInt64、无数据、协议集来源离线重开、局部修改/版本冲突、主/动力学同时接收及正式 SQLite 读取。`test_tm_rpc_scheduler` 使用实际 JSON-RPC 管道检查 TM 请求占用时生产 TC 查询仍可完成及取消后的提交边界。`test_history_sqlite_core` 覆盖旧 embedded SQLite 查询、VTM row sidecar、raw-only 补建、锁争用、取消、停止排空与数据库完整性。

## 状态监视迁移（2026-11-04）

`monitoring/MonitoringProfile*`、`MonitoringRuntime*`、`MonitoringSessionManager*`、`MonitoringTemplateStore*` 原样取自同一固定提交；`core/TelemetryRawComparison.h`、`testverdict` 的判读器及其编译依赖也来自该提交。没有新增第二套表达式或状态机算法。

`monitoring/MonitoringWorkspaceEventFeed.*` 来自原 `src/ui`；唯一解耦是将其 `MonitoringEventPresentation.h` 包含替换为已经定义所需事件分类函数的 `MonitoringProfile.h`。不依赖 QtGui / QtWidgets。

`../src/MonitoringService.*` 提供每型号的运行态和 API、协议绑定核对、公共事件发布。判读使用同一个 TelemetryStore，在完整数据批次和公式更新后同步评估，独立于网页是否打开。公式依赖通知使用批次副本，原始/typed 记录的批次保持原样。

`test_monitoring_modes_counter.cpp`、`test_monitoring_session_manager.cpp` 原样迁入；`test_monitoring_event_archive.cpp` 仅将 EventFeed 包含路径从 ui 改为 monitoring。`test_monitoring_service.cpp` 是 VTSuite 集成回归。

## VTM 1.10.0 遥测差异升级

参考为 [VT-Testing 3f6468d4](https://github.com/ZionLIU-hit/VT-Testing/tree/3f6468d4aa38482a438ca81934053e3c6b9cd49c/Software/VTMonitor_pure_1.1)。VTSuite 的开发起点为 [4da82314](https://github.com/ZionLIU-hit/VTSuite/tree/4da82314a9d12d4a5611706591e7d4081e007f1b)。上面的 VTM 1.9.0 提交仍是初次迁移的来源。

- `protocol/ProtocolJsonCodec.cpp` 同步来源身份隔离，改写冲突的模板、包、定义和内部引用。对外三元引用仍使用来源协议的原始 ID。保留无正式路由的旧协议兼容、正式 JSON 的 framing 规范化及 Word/XLS 草稿重映射行为。
- `protocol/LegacyFrameDecoder.cpp` 同步条件判别字段截断、实际字段布局长度及无条件候选冲突检查。测试中保留参考提交原始 `test_route_safety.cpp` 和 `CanonicalTelemetryFixture.h`。
- `protocol/DatagramRouting.h` 识别外层封装后沿用入口通道，记录失败偏移和逻辑帧数。长度字段已知但非法时，继续使用 VTSuite 的负值拒绝分支。
- `core/TelemetryProtocolAccess.h`、`datasource/UdpTelemetrySource.cpp/.h` 按接收配置筛选协议来源和报文模型，保留旧主遥测和动力学配置的兼容入口。
- `formula/FormulaEngine.cpp/.h` 使用拓扑位置和反向依赖索引，只处理本批受影响的公式。
- 协议文件、会话范围、独立 Native Runtime、接收中保存待应用、分页、原始与 typed 数据记录沿用 VTSuite 的现有架构。VTM 的独立协议库、应用内 Agent Server、状态监视升级、数据库重构及历史功能归属各自模块。

## 协议生命周期与导入修复（2026-12-01）

本轮 VTSuite 基线为 `8a09bf3fb70139d20dec399a26ed3df9584bab30`。VTM 增量对照使用 [2c2973b5](https://github.com/ZionLIU-hit/VT-Testing/tree/2c2973b5b27f2c61f03154db661113ff48b0de67/Software/VTMonitor_pure_1.1)，并检查相对固定参考 `3f6468d4` 的同一目录。重点核对 XML 导入、草稿、正式协议 codec、Float32 补零与实时数值表示。协议集绑定、Catalog、Host 和文件保存仍由 VTSuite 管理。

- `LegacyXmlProtocolImporter.cpp` 和 `ProtocolImportDraft.cpp` 保留 VTM 的已知换算映射。本轮在 VTSuite 草稿的预检查中把确实无法正式化的换算关联到原定义、源行和函数参数，由用户修正后重新验证。正式化继续检查定义数量完整性。
- `../src/TmService.cpp` 负责协议集来源校验、选择正确目标文件和保存版本。嵌入来源使用独立且持久的身份，实例接收配置另行绑定来源。保留接收中的运行快照和停止重启后应用新版本的约定。
- 精确 `positions`、Float32 高位补零及不同字节序采用已移植的现有核心逻辑回归。实时数据显示所用的精确整数通过十进制字符串跨 IPC 传输。
- 历史存储、查询、回放和绘图使用 `2f6c3d552ce5e0bb237405a76a06482964e3dbb3` 的 VTM 1.10.0实现，相关移植路径与行为在文档顶部单独说明。监视和数据模型仍由 VTSuite 自己的 scope/Host 管理。
