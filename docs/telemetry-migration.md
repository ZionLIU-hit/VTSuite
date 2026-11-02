# 遥测插件迁移对照记录

## 基线和证据边界

- VTSuite 基线：`c0e20b118c79cb7732772cee4e7141311d3a4082`。
- 固定 VTM 参考：`ZionLIU-hit/Vibe-Testing`，提交 `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004`，源码根 `Software/VTMonitor_pure_1.1`，版本 1.9.0。
- 在固定基线之后，UDP 协议驱动拆帧的增量参考为 VTM commit `d091c5dbeeeb4d38c52c6b0c284d07afc966cb34`。其 framing 规则和测试单独列于 [UDP 拆帧与协议包长迁移说明](telemetry-framing.md)，不把这项增量倒写成 `3eb8d728` 已有行为。
- 本文的 VTM 结论来自固定提交的 Git 对象查询（`git show`、`git grep`、`git ls-tree`）。VibeTesting 本地 checkout 当时含无关未提交删除和未跟踪文件，故未把其工作目录内容当作参考，也未修改它。
- 本文保留固定 VTM 1.9.0 的对照源码位置，并补充当前 VTSuite 对应实现入口。此前 clean Release、测试、Bundle 安装与 UI/Agent 运行证据见 [遥测插件验证记录](telemetry-validation.md)；`d091c5d` framing 定向用例、Node203 和排除 `tm_import_live` 的 Native13 targets 已通过。包含两个 `tm_import_live` 槽位的最终14-target CTest、最终包与物理断网流程仍待完成。

UDP packet-length field、`datagramFraming` wrappers、拒绝/原始包边界和下一内部帧语义的新增要求及其定向测试结果见 [UDP 拆帧与协议包长迁移说明](telemetry-framing.md)。完整 Native/Node 回归与最终包验收状态见验证记录。

## VTM 遥测功能与源码位置

| 能力 | VTM 1.9.0 实现位置 | 迁移时应保留的行为 |
|---|---|---|
| 规范协议模型 | `src/core/TelemetryTypes.h`、`src/protocol/TelemetryProtocolModel.{h,cpp}` | 精确整数/数组、字节序和位序、字段位置、公式/条件、分包路由、来源身份等共享数据契约。协议集是 `vtm.protocol-set` JSON 文档，`sources[].protocol` 内嵌完整协议；原文件名仅是来源元数据。 |
| JSON 与协议集读写/校验 | `src/protocol/ProtocolJsonCodec.{h,cpp}`、`ProtocolLibraryService.{h,cpp}` | 在正式应用前校验；协议集加载不依赖来源原文件仍在原路径；支持空集、来源添加/删除/重命名/通道、重新导入、来源导出、成员子集导出；冲突报告不能被静默吞掉。Library manifest 只组织文件，不是协议集运行单位。 |
| 分包、导入草稿、格式转换 | `PacketFolderService.{h,cpp}`、`ProtocolImportDraft.{h,cpp}`、`ProtocolImportDialog.{h,cpp}` | 草稿问题有来源位置和错误定位；修订后重新校验；明确确认后才写规范协议；不能丢掉不可映射的关键路由/字段后仍报成功。 |
| XML/LZP | `LegacyXmlProtocolImporter.{h,cpp}`、`XmlProtocolCodec.{h,cpp}` | Native 导入器识别 TMDisplay CRecordDB XML/LZP 和 Satellite XML 等旧布局；支持协议元数据、包/模板/路由和导入诊断。LZP 在源码中作为导入文件格式列出；导出菜单列出的格式是 DOCX、JSON、XML、XLS，未见 LZP 导出入口。 |
| Word/Excel Bridge | `WordProtocolImportService.{h,cpp}`；`tools/word_bridge/{main.py,protocol_importer.py,legacy_xls_importer.py,legacy_xml_importer.py,protocol_exporter.py,legacy_xls_exporter.py}`；`tests/test_word_bridge_integration.cpp` | VTM 对话框接受 `.docx`、`.xls`、`.xml`、`.lzp`；Excel 是 Excel 97–2003 `.xls`，未发现 `.xlsx` 入口。DOCX/XLS 通过 Python Bridge 生成可校验草稿，不是纯 Native 解析。运行依赖列于下文。 |
| 解码及路由 | `src/protocol/LegacyFrameDecoder.{h,cpp}`、`BitFieldCodec.{h,cpp}`、`ProtocolCondition.{h,cpp}`、`DatagramRouting.h`、`src/formula/FormulaEngine.{h,cpp}` | 同时覆盖有符号/无符号/精确 UInt64/浮点/数组、跨字节位段、位序、枚举、工程换算、公式依赖、条件和报文模板；Protocol Set 按来源/包路由。保存再打开不能依赖 XML 导入路径等 provenance。 |
| 实时源、状态和记录 | `src/datasource/UdpTelemetrySource.{h,cpp}`、`FakeTelemetrySource.{h,cpp}`、`src/core/TelemetryStore.{h,cpp}`、`TelemetryManager.{h,cpp}`、`src/recording/TelemetryRecorder.{h,cpp}`、`src/history/HistoryStore.{h,cpp}`、`src/history/simple/{ObservationRecorder,Observation,ObservationBlockCodec,SQLiteObservationStore,ObservationReducer,StateTransitionCore,StateIndexCodec,StateTransitionIndex}` | 后端批处理持续更新当前值和公式；显示暂停是 UI 显示状态，不停止接收/解码/Store/已启用记录。正式原始包/typed observation 记录由 `HistoryStore` 和 `ObservationRecorder` 的独立线程、有界队列及 SQLite/WAL 持久化链承担；`TelemetryRecorder` 是额外的 JSONL 记录/导出功能，不能代替正式链。实际接收配置与当前型号关联。 |
| 实时表格、导航和复制 | `src/app/MainWindow.cpp` 中遥测工作区；`src/model/TelemetryTableModel.{h,cpp}`、`TelemetryFilterModel.{h,cpp}`；`src/ui/TelemetryVisibleClipboard.{h,cpp}`、`TelemetryClipboardFormatter.{h,cpp}` | 搜索 ID/名称/变量名，支持分包导航、当前页过滤、多选和右键。复制根据筛选/排序后的可见列及选区形成表格文本；双栏显示按逻辑行顺序去重且跳过中间 gutter；有复制选区、完整信息和表头对应入口。 |
| 编辑器 | `src/ui/ProtocolEditorDialog.{h,cpp}` | 表格编辑和详情编辑、分包和模板设置、校验、公式/位域字段。源代码已有“立即按分包及表格顺序重新编号现有遥测”复选框；`shiftFollowingTelemetry` 按分包和 route identity 限定位置顺延，ID 引用通过 `replaceTelemetryIdReferences` 维护。新插件要求按附件把该行为扩成一个默认关闭的“自动更新后续遥测 ID 和报文位置”操作偏好，并验证勾选/未勾选、改宽、公式引用和删除目标。 |
| 临时页和自定义页 | `src/ui/TelemetryViewStore.{h,cpp}`、`src/ui/TelemetrySelectionSession.{h,cpp}`、`src/app/MainWindow.cpp` | 临时跨包页可从所选字段创建、增删和保存；自定义页加载、另存及序列化到协议集。页面以 `sourceId + packetId + telemetryId` 引用字段而非复制协议定义；关闭标签涉及未保存状态。 |
| 实时临时图 | `src/ui/TelemetryPlotWindow.{h,cpp}`、`src/plot/*`、`MainWindow.cpp` 的表格上下文菜单 | 此图窗订阅实时 Store/批次，属于遥测工作区功能；需保留时序、状态阶梯、XY、XYZ、模板、轴范围/分轴、图例和辅助线交互。历史查询/回放/报告 UI 属于后续数据查询插件。 |

主窗口把协议、实时遥测、页面和图表相关操作直接组织在 `MainWindow.cpp`；固定提交中没有独立的“TelemetryDisplayWorkspace”实现文件。接入 DSH 时应以对应行为迁移到 Host + UI 插件，而不是据文件名推断缺少遥测界面。

## VTSuite 对应实现

| 功能 | Native Runtime / TM Core | Host、Catalog 与 Agent | Client UI / Bundle |
|---|---|---|---|
| Capability 生命周期 | `native/vtsuite-runtime/src/main.cpp` 注册正式 `tm` capability；`src/TmService.{h,cpp}` 把业务请求分发到同一个 Core；`src/RpcServer.cpp` 装载 provider；`src/TmService.cpp` 的 receiver/recorder 是运行时服务，而不是 UI 刷新任务。 | `packages/vtsuite-runtime-host/src/manager.ts` 对消费者 acquire/release `tm`；`packages/vtsuite-telemetry/src/service.ts` 维护型号受限的共享业务入口。 | `packages/vtsuite-telemetry-ui/src/client.tsx` 注册“遥测”主入口并使用共享 Sidebar；Bundle 声明在 `packages/vtsuite-all/cordis.patch.yml`。 |
| 协议、Protocol Set、校验和解码 | `native/vtsuite-runtime/tm/protocol/`：`TelemetryProtocolModel`、`ProtocolJsonCodec`、`ProtocolImportDraft`、`LegacyXmlProtocolImporter`、`XmlProtocolCodec`、`ProtocolCondition`、`LegacyFrameDecoder`、`HistoryQueryDecoder`；`tm/core/TelemetryTypes.h` 定义三元遥测身份与 typed 数据；`tm/formula/FormulaEngine` 处理公式。 | `packages/vtsuite-telemetry/src/service.ts` 调用 Native API；Agent 修改用持久草稿、差异、Native 校验和明确应用流程。`tm_protocol` 资源仍归现有 Catalog 管理。 | `packages/vtsuite-telemetry-ui/src/client.tsx` 的资源树、协议导入草稿、协议编辑工作区及 `protocol-settings.tsx`；自动编号/位置联动逻辑在 `packages/vtsuite-telemetry/src/editor-operations.ts`。 |
| 格式导入/导出 | TM Native XML 读取及规范 JSON 读写位于上表的 protocol 模块；DOCX/XLS 通过 `tm/tools/word_bridge/` 在本机 Python runtime 处理。 | Host 校验模型身份、Catalog 资源及目标路径；单独来源导出保持 Protocol Set 原始来源身份。 | 打包脚本 `scripts/package-document-runtime.mjs` 将 Python bridge 及 `python-docx/xlrd/xlwt` 运行依赖复制到 Bundle runtime；`scripts/package.mjs` 整合 Release Runtime 和插件。 |
| 接收、当前值和记录 | `tm/datasource/UdpTelemetrySource.{h,cpp}` 实际收 UDP/组播与动力学通道；`tm/core/TelemetryStore`、`TelemetryManager` 提供当前值/公式；`tm/history/HistoryStore` + `tm/history/simple/ObservationRecorder`、`SQLiteObservationStore` 写正式记录。VTM 的 JSONL `TelemetryRecorder` 是单独入口，不代表 SQLite 记录。 | `packages/vtsuite-telemetry/src/service.ts` 保存型号级 receiver 配置、调用收发/状态/记录 API；配置与 TC 发送端分离。 | `client.tsx`/`controller.ts` 的“接收与记录”“报文解码”面板读取共享业务状态；暂停只冻结显示值更新。VTM `d091c5d` 新增协议驱动 datagram framing，VTSuite port/test status 见 framing 迁移说明和验证记录。 |
| 实时表格、导航、复制与设置 | 解码后的 `TelemetryStore` 是 UI 与 API 使用的统一当前值来源。 | `tm.telemetry.values` 要求 `sourceId + packetId + telemetryId`，没有样本时用 `hasData:false`；整数原始值以字符串返回。 | `packages/vtsuite-telemetry-ui/src/client.tsx`、`table.ts` 支持跨包搜索/导航、多选、右键、双栏和系统剪贴板；`controller.ts` 在前端仅保存有效数值 `engineeringValue` 为曲线坐标。 |
| 页面和实时临时图 | 页面对象由 Host 型号服务保存，Runtime 解码保持共享。 | `tm.page.*` 共享给 UI 与 Agent；模板通过型号偏好 `tm.preferences.get/update` 保存。 | `workspace-tabs.tsx` 维护页面/绘图标签；`plot.tsx`、`plot-model.ts` 实现时间、阶梯、XY、XYZ 可旋转投影、轴范围、分轴、图例、辅助线和图表模板。TIME/阶梯、XY 顺序与 Y 项、XYZ 旋转、模板保存和 G 页面恢复/保存重开均有实际 Desktop 证据，详见验证记录。 |
| Agent Tools | 最终业务调用走同一个 `tm` Native capability。 | `packages/vtsuite-telemetry/src/tools.ts` 定义并注册当前遥测工具；`index.ts` 把 Service 与正式工具提供给 DSH。 | 实际 DSH Desktop 中已完成遥测读取/编辑/页面、Word 导入、双来源 Set 和 25 个注册 Tool 的至少一次实际调用。Tool 内其它 operation 分支未由此推定覆盖，具体调用回执见验证记录。 |

UI 入口虽在 `client.tsx` 中接入，工作区由 `TelemetryDock` 共用标签、分栏、移出窗口和恢复行为；没有第二个侧栏或独立 DSH 工作区副本。VTSuite 只在本轮注册“遥测”功能，不注册状态监视或数据查询空插件。

## Native API 与 Agent Tools

Host 导出 `telemetryMethods`（`packages/vtsuite-telemetry/src/service.ts`），Native 方法由 `TmService::call`（`native/vtsuite-runtime/src/TmService.cpp`）实现。Host/Agent 进入 `TelemetryService` 后解析真实 session 型号并验证资源；Agent 协议写入不能直接 patch，必须 proposal → review → apply。

当前 `telemetryMethods` 内 Native API 为：

```text
tm.protocol.list / describe / open / close / snapshot / create / import / importPage / importTablePage / importRemap / importValidate / importConfirm / export / validate / update / patch
tm.protocolSet.create / add / remove / rename / channel / replace / reimport / exportSource / pageSave / pageRemove
tm.telemetry.search / describe / values
tm.decode / formula.preview
tm.source.start / stop / status / raw / captureNext
tm.recording.start / stop / status
tm.runtime.status / operation.status
```

Host 型号域 API 为 `tm.source.list/configure/remove`、`tm.page.list/create/update/save/discard/saveToProtocolSet/remove`、`tm.preferences.get/update`、`tm.library.category.list/create/rename/remove`、`tm.library.resource.rename/move/remove/copy`。Host 公共白名单现已暴露 Native 导入分页、原始表格分页、字段重映射、校验与确认方法，并为可取消后台操作提供 `tm.operation.status`。

当前 Tool 名称统一为 `vtsuite_tm_*`，`createTelemetryTools()` 注册 25 个：

| Tool | 业务能力 |
|---|---|
| `vtsuite_tm_protocol_list`、`vtsuite_tm_library` | 分页列出协议/协议集；分类及单文件条目重命名、移动、移除用途或复制。 |
| `vtsuite_tm_protocol_describe`、`vtsuite_tm_protocol_import`、`vtsuite_tm_import_page`、`vtsuite_tm_import_edit` | 读取/激活协议；生成导入草稿，分页读取定义/问题/原始表格，并在同一草稿 remap、校验和确认。 |
| `vtsuite_tm_protocol_create`、`vtsuite_tm_protocol_export`、`vtsuite_tm_protocol_set` | 按明确完整定义创建/导出；管理真实内嵌 Protocol Set 来源。 |
| `vtsuite_tm_telemetry_search`、`vtsuite_tm_telemetry_describe`、`vtsuite_tm_current_values` | 分页搜索、按稳定三元身份读取定义或当前值。 |
| `vtsuite_tm_decode`、`vtsuite_tm_runtime_status` | 调用 Native Core 离线解码并查看运行状态。 |
| `vtsuite_tm_source_status`、`vtsuite_tm_source_configurations`、`vtsuite_tm_source_control` | 查询并管理独立遥测接收配置、接收启停和运行统计。 |
| `vtsuite_tm_page_list`、`vtsuite_tm_page_create`、`vtsuite_tm_page_update`、`vtsuite_tm_page_save`、`vtsuite_tm_page_save_to_protocol_set` | 读取/创建/修改/保存页面及写入协议集显示页面。 |
| `vtsuite_tm_protocol_edit_propose`、`vtsuite_tm_protocol_edit_review`、`vtsuite_tm_protocol_edit_apply` | 生成持久化协议修改草稿、分页审查并在显式审核后应用。 |

注册工具数量和 Native/Host 方法清单随源码更新；交付时由验证记录标明精确版本和实际调用范围。

## 协议编辑器联动选项的对照

参考 VTM 的主要实现位于 `ProtocolEditorDialog.cpp`：`shiftFollowingTelemetry` 对后续候选限定相同 packet 和相同 route identity，跳过派生字段；重新布局时同步更新原始定义的位置。对每一候选会按字节/位位置重算占用长度和 bit range；源位域保持字节对齐。新行占用完整字段宽度，编辑长度用宽度差，删除用负字段宽度。`replaceTelemetryIdReferences` 用 token 边界匹配维护 ID 变动引用，包含 SourceField、公式依赖列表、符号遥测 ID、公式表达式、原定义 decodeCondition 和分包条件。VTM 当前复选框位于“立即按分包及表格顺序重新编号现有遥测”，它运行即时整体 renumber，不能直接等同于本任务默认关闭、控制后续编辑的单个联动开关。VTSuite 有联动行为单元测试与 UI contract 自动化；同一真实 Desktop 协议上 8/4/12 位字段及公式引用的 A/B/C/D/E-off/E-on/F、G 保存重开和 closed-page 恢复均已通过；XY 手动顺序 TM002→TM001 及 Y 项 TM001 也已在最终 Bundle 验收，详见验证记录。

## Python Bridge 离线依赖

固定提交 `tools/word_bridge/requirements.txt` 声明：

- `python-docx>=1.1,<2`
- `xlrd>=2.0,<3`（读取 `.xls`）
- `xlwt>=1.3,<2`（导出 `.xls`）

`WordProtocolImportService` 通过 `TELEMETRY_WORD_PYTHON` / `TELEMETRY_WORD_BRIDGE` 覆盖路径，否则找应用目录下的 `python/python.exe` 并解析 Bridge 脚本。VTSuite 将独立 bridge 放在 `native/vtsuite-runtime/tm/tools/word_bridge/`，依赖通过 `scripts/package-document-runtime.mjs` 收入 Bundle runtime；Node round-trip 和实际 DSH Agent DOCX 导入均有已保存通过证据。后者完成导出、导入分页、名称 remap、validate、confirm、describe，并用 `6307` 解码核对位序、位置、枚举、单位与 identity conversion。依赖闭包、最新 Release 包和完全断网工作流状态见验证记录。

正式实时数据记录还要对照 `src/history/HistoryStore.{h,cpp}`、`HistorySql.h` 和 `src/history/simple/ObservationRecorder.{h,cpp}`、`Observation.{h,cpp}`、`ObservationBlockCodec.{h,cpp}`、`SQLiteObservationStore.cpp`、`ObservationReducer.{h,cpp}`、`StateTransitionCore.{h,cpp}`、`StateIndexCodec.{h,cpp}`、`StateTransitionIndex.{h,cpp}`。`HistoryStore` 使用独立线程、有界生产者队列、SQLite WAL 和 FULL 同步；`TelemetryApplicationService` 将 UDP 原始数据提交给它，再由 raw commit token 约束 typed observation 的写入。生产 observation backend 是合并至 session `.sqlite` 的 SQLite；DuckDB 仅是诊断比较路径。`TelemetryRecorder` 是另外的 JSONL 入口，两种能力不可混为一谈。VTSuite 对应源文件位于 `native/vtsuite-runtime/tm/history/`；本轮已验证 raw packet、typed observation、state event、停止后 SQLite/WAL 状态和 `captureNext`，历史查询/回放/报表 UI 属于后续数据查询插件范围。

## 固定提交中可复用的测试位置

| 回归目标 | 参考测试文件 |
|---|---|
| 规范 JSON、模型校验、Protocol Set / 库操作 | `tests/test_protocol_json.cpp`、`test_protocol_conditions.cpp`、`test_protocol_library.cpp`、`test_protocol_compact.cpp` |
| 公式和位域条件 | `tests/test_protocol_conditions.cpp`、`test_protocol_condition_ui.cpp` |
| TMDisplay、LZP、Satellite XML 导入 | `tests/test_satellite_xml_import.cpp`、`test_protocol_import.cpp`、`test_word_bridge_integration.cpp` |
| 字节解码、路由、公式结果 | `tests/test_legacy_decoder.cpp` |
| 原始包 SQLite、typed observation、状态事件与聚合 | `tests/test_history_store.cpp`、`test_simple_observation_recorder.cpp`、`test_simple_history_pipeline.cpp`、`test_history_observation_reducer.cpp` |
| 当前值 Store 和暂停显示 | `tests/test_telemetry_store.cpp`、`test_telemetry_display_pause.cpp` |
| 搜索、页面身份和选择会话 | `tests/test_telemetry_search_picker.cpp`、`test_telemetry_view_store.cpp`、`test_telemetry_selection_session.cpp` |
| 可见列、双栏逻辑和系统剪贴板格式 | `tests/test_telemetry_clipboard.cpp`、`test_telemetry_clipboard_ui.cpp`、`test_telemetry_visible_clipboard.cpp` |

上表为 VTM 1.9.0 测试位置，供专项对照定位。VTSuite 当前测试及手工证据范围见验证记录：固定 VTM decoder 对照仅覆盖四条确定性直接字段；最新 Node/CTest、实际 DOCX 导入、双来源 Set/channel、页面持久化、A–G 编辑器以及 filtered two-column clipboard 均已有结果。25 个已注册 Tool 均有至少一次真实 Desktop Agent 调用记录，但多 operation Tool 的其它分支、完整 VTM GUI 和全协议矩阵仍不能据此视为全部等效验收。

## 当前状态

VTSuite TM Core、Host、Agent Tools、Client UI 和 Bundle 源码映射见上表。实际 Node/CTest、此前 clean Release/extracted smoke、离线安装、日常 DSH Profile 操作、Desktop/Agent 25 Tool 调用、VTM 同协议截图、filtered clipboard、TIME/XY/XYZ 图表、A–G 编辑器、SQLite 记录及 `captureNext` 证据见 [遥测插件验证记录](telemetry-validation.md)。framing 定向用例、Node203 和 Native13 targets（排除 `tm_import_live`）均有通过证据；最终14-target CTest、framing 变更后的 clean Release/桌面混长演示及完全断网仍待验，当前分支未推送且 `main` 未修改。
