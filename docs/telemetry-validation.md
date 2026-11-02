# 遥测插件实现与验收记录

日期：2026-11-02（Asia/Shanghai）
工作目录：指定的 `<worktree>`
分支：`VTSuite_VTM`
基线：VTSuite `c0e20b118c79cb7732772cee4e7141311d3a4082`；固定参考 VTM `3eb8d7281d5fea5df7a33faaf64b8d26c4e56004`。

M0 时远端 `origin/main` 与指定 VTSuite 基线一致，Vibe-Testing 远端 `main` 与指定 VTM 固定提交一致；本任务只使用用户指定的 `<worktree>` / `VTSuite_VTM` 工作树。没有向 `main` 写入或推送。本节 Git SHA 与最终分支交付检查会在最终日志更新后复核。

本记录把源码存在、自动化结果、实际 DSH UI 操作、Agent 会话及断网验收分开汇报。通过一个层次不代表其他层次通过。

## 实现位置

| 子系统 | 当前实现 |
|---|---|
| Native TM Core / capability | `native/vtsuite-runtime/tm/` 包含协议模型/JSON/XML 导入、格式与条件解码、公式、UDP/组播/动力学接收、当前值 Store、SQLite 原始包与 typed observation 录制；`native/vtsuite-runtime/src/TmService.{h,cpp}` 暴露正式 Native RPC；`native/vtsuite-runtime/src/main.cpp` 在启动前注册 `tm` capability。 |
| Runtime 调度与资源范围 | `native/vtsuite-runtime/src/RpcServer.{h,cpp}` 提供 capability/任务调度；Host 使用当前 DSH Session/Workspace/Catalog 解析型号身份，不另建型号库。 |
| Host API 与 Agent Tools | `packages/vtsuite-telemetry/src/service.ts` 是 UI/Agent 共用 Service，调用前按真实会话约束型号及资源范围；协议修改使用 proposal、review、apply；`packages/vtsuite-telemetry/src/tools.ts` 注册遥测 Tools。 |
| Client UI | `packages/vtsuite-telemetry-ui/src/client.tsx` 接入共享侧栏；`controller.ts` 管当前型号和 API/实时值；`workspace-tabs.tsx` 管显示页、编辑页、实时图及自定义页面；`table.ts` 提供实时表格视图与可见列复制；`protocol-settings.tsx` 提供接收配置；`plot.tsx` / `plot-model.ts` 提供实时临时图与模板。 |
| Catalog 与页面偏好 | 遥测协议用途归现有 `tm_protocol` Catalog 资源；`TelemetryService` 型号状态文件保存 receiver、页面、偏好和绘图模板，Protocol Set 页面仍写入原生规范 `displayViews`。 |
| Bundle / Word 与 Excel | `scripts/Build-Native.ps1` 构建 Release Runtime；`scripts/package-document-runtime.mjs` 准备隔离 Python 与桥接依赖；`scripts/package.mjs` 装配 Bundle；`packages/vtsuite-all/` 声明 DSH 插件。 |

完整的 VTM 1.9.0 源码映射和 Protocol Set/编辑器/复制对照见 [遥测插件迁移记录](telemetry-migration.md)。

## 自动化与构建结果

| 检查 | 结果 | 能证明的内容 |
|---|---|---|
| Node 全量测试 | 最新全量快照 **199/199 PASS**，0 failed、0 skipped；`.local/evidence/final-desktop-all-fixes-node-tests.log`。 | 覆盖当前 TC/TM Host、Native、API、编辑联动、页面 discard/保存、导入分页/重映射/确认、6000 条 XML 草稿、loopback UDP、clipboard TSV、桥接往返和 UI contract。 |
| TypeScript 类型检查 | 最近已保存快照 **PASS**；`.local/evidence/final-typecheck.log`。 | 检查 Library、Host、Client UI 类型。最终交付复验的状态以补跑日志为准。 |
| Native Release CTest | 最新 **12/12 PASS**，耗时80.53秒；`.local/evidence/final-all-fixes-ctest.log`。 | 覆盖当前 TM Core/RPC scheduler 与遥控回归，包括正式 SQLite、6000 XML 草稿、并行双通道、独立 TM 调度、即时状态和取消。 |
| Native 大导入时实时性 | 导入中实时收发取消专项与完成专项均 **3 passed、0 failed、0 skipped**；`.local/evidence/final-desktop-import-cancel.txt`、`.local/evidence/final-desktop-import-complete.txt`。 | 取消场景总时长 7.367 秒，读取耗时 45/31 ms；完整场景 161.853 秒，导入/校验/确认期间读取分别约 33/47、31/32、30 ms，累计发送9384帧。日志证明导入过程未阻塞实时读取；不代替完整 Release 包验收。 |
| Host/Native 大导入专项 | 6000 条 XML/Word 草稿场景有已保存 **PASS**。 | Host/Agent 分页、来源-aware 校验、remap 和确认通过；active-recording 协议覆盖保护有自动化覆盖。实际 Desktop Agent 的 DOCX 导入另见下文。 |
| 联动复选框 / 页面身份 | Node 编辑器/页面自动化快照 **PASS**；实际 Desktop A–G 通过。 | 同一含8/4/12位字段和公式引用协议的 A、B、C、D、E-off、E-on、F 证据见 `.local/evidence/desktop-editor-{A,B,C,D,E-off,E-on,F}-final.txt`。G 已通过 closed-page 恢复、保存重开及 HEX `2A1234` 解码：TM001=42、TM002=1、TM003 raw=564/工程值=43、公式=43，全部 `VALID`；证据 `.local/evidence/desktop-dock-restore-final.txt`、`.local/evidence/desktop-editor-G-reopen-decode.txt`、`.local/evidence/desktop-editor-G-live-values.png`。 |
| Word/XLS 桥接与实际 DOCX 导入 | Node round-trip `.local/evidence/final-conversion-roundtrip.log` **1/1 PASS**，结果 `17 / 13 / 11 / 5`；Desktop Agent DOCX 流程 **PASS**。 | `.local/evidence/desktop-agent-word-fixed.txt` 记录新 DOCX 导出后导入分页、名称 remap、validate、confirm 至新 JSON、describe，并解码 `6307`：TM001 `99 V/raw 63/VALID`，TM002 `7/“正常运行”/raw 07/VALID`。导入定义保留位置、位序、枚举和 `scale=1,bias=0`。 |
| 双来源 Protocol Set 与页面 | 实际 Desktop Agent **PASS**；`.local/evidence/desktop-agent-set-channels-final.txt`。 | 重启后两来源 Set、channel 隔离解码（telemetry 2 条、dynamics 1 条）、稳定三元身份页面及 `displayViews` 均持久化；原始报文 `6307` 不解出 dynamics 定义，`05` 不解出 primary 定义。早期失败记录已被该最终复验替代。 |
| 固定 VTM 解码回归 | `.local/evidence/vtm-legacy-decoder-qtest.txt` **71 passed、0 failed、5 skipped**；`tests/tm-oracle-comparison.test.ts` 四个字段 fixture PASS。 | 原 VTM `test_legacy_decoder.cpp` 固定 SHA 测试及 `TelemetryTableModel` 被摘入本地小 target，链接当前 Native TM Core。五个 skip 都要求当前环境缺少的 `VTMONITOR_LEGACY_PROTOCOL`、combined/TW2 XML 或 `VTMONITOR_REAL_PROTOCOL` 文件/协议；未将缺少的真实协议样例算作通过。四项直接字段 oracle 另比较 UInt64 精确原始字符串、跨字节 signed12、UInt16 array 和公式。 |

自动化结果以表中最新日志为准；Native 大导入两种场景使用完整 `.txt` QTest 输出记录结果，空的同名 `.log` 不作为证据。更早的桥接/Set 尝试日志仅作历史快照，不覆盖表中更新后的通过结果。

## DSH Bundle 与实际 UI 操作

先前 Bundle 的 `.local/evidence/final-extracted-smoke.log` 为 **11/11 PASS**，隔离 Profile 安装记录在 `.local/evidence/final-dsh-install.log`；这些日志早于最新修复。最新 closed-page 菜单修复已构建并安装到 Desktop，G 场景通过；最终干净 Release 构建和 extracted smoke 仍待完成。日常 DSH Profile 的 `--offline` 安装记录 `.local/evidence/final-desktop-plugin-install.log` 显示下载数0、只更新 `@vtsuite/all`，登录会话保留；更新前备份 `desktop-before-vt-control` 已保留。手动变量组合顺序修复需在最终包上完成验收。`--offline` 安装不证明完全断网运行。

在早先的 DSH Web UI 验收中，新建了含两个中文遥测定义和状态枚举的协议，保存后使用 `HEX 2A07` 解码并更新实时状态，工作台显示工程值 `42`、状态值 `7`。实时工作台截图保存在 `.local/evidence/tm-live-workbench.png`。截图证明当时页面上的实时表格内容，不作为 VTM 实际 GUI 对照图。

该 Web UI 流程还创建并保存了临时页面并放入分栏工作区；后续 Desktop 验收另有分类、Agent 页面和 alias 场景证据，见下文。

实际 Desktop 验收还操作了协议分类、Catalog alias、页面和主题：alias 在接收运行时指向相同路径与版本的 Catalog 协议后，仍保持原当前值 `43` 与接收计数 `1`，没有因重复打开而报 `RECEIVER_RUNNING`（前后 AX 证据：`.local/evidence/desktop-open-alias-before.txt`、`.local/evidence/desktop-open-alias-after.txt`）；分类和 Agent 创建页面可见于 `.local/evidence/desktop-agent-page-visible.png`。关闭的 Agent 页面现可从 closed-page 菜单恢复；G 流程以恢复页面后保存并重开协议继续验收，证据见 `.local/evidence/desktop-dock-restore-final.txt` 与 `.local/evidence/desktop-editor-G-reopen-decode.txt`。`.local/evidence/desktop-telemetry-live-light.png` 与 `.local/evidence/desktop-ui-43-agent-99.png` 记录当前明色主题下的工作台和右侧 DSH Agent pane；遥测插件样式没有覆盖 Agent pane。

实际 Desktop/Agent 会话中验证了暂停显示与后台接收分离：UI 中电压保持 `43`，Agent 读到后续实时值 `99`（另一个状态字段为 `7`），接收计数保持继续推进。截图为 `.local/evidence/desktop-ui-43-agent-99.png`，暂停时 AX/录制状态为 `.local/evidence/desktop-pause-agent-recording.txt`。SQLite 检查 `.local/evidence/desktop-record-sqlite.json` 发现录入原始帧 `6307`，typed observation 有两行（TM001/TM002），raw `accepted=1, committed=1`；接收端总计两帧，第一帧早于开始录制，因此只录入后一帧。该项覆盖了实际 raw + typed 写入，不代表所有 History 查询、导出和事件回放路径都已桌面验收。`tests/tm-runtime-integration.test.ts` 也覆盖 loopback UDP。未连接真实航天器或其他物理设备。

实际 Desktop 中还验收了实时图：`.local/evidence/desktop-plot-template-step.png` 显示 TIME 阶梯曲线、手动 Y 轴 `0..120` 和已保存到型号的绘图模板；`.local/evidence/desktop-plot-xy-live.png` 显示两变量 XY 图，使用本机 UDP 输入序列 `10,20,30,40` 与常量 `7`；`.local/evidence/desktop-plot-xyz-live.png` 记录 XYZ 投影拖动旋转前后 UIA 角度从 `45/28` 到 `85/8`，轨迹随旋转变化，XYZ 实际桌面场景通过。手动组合顺序的源码修复尚待最终 Bundle 安装后复验。

Agent 已在运行中的实际 Desktop 完成 Word/DOCX 修复回归：新 DOCX 导入后读取定义与源表格分页，按真实映射修正名称，校验并确认到新 JSON；随后 describe 和 `6307` 解码都通过，结果为 `99 V/raw 63` 与状态 `7/raw 07`，均 `VALID`。完整记录 `.local/evidence/desktop-agent-word-fixed.txt`。

Protocol Set 的实际 Agent 回归在重启后验证双来源、channel 与页面持久化：telemetry channel 只得到 2 个主遥测定义，dynamics channel 只得到 1 个动力学定义；三元引用页面、双栏设置及 `displayViews` 保存在 Set 中，重启后仍在。证据 `.local/evidence/desktop-agent-set-channels-final.txt`。此前曾出现的 `protocol_set add` 无损 JSON 响应失败已被后续 Native 修复及本轮测试替代，不再列为当前阻断。

固定 VTM 1.9.0 的真实窗口现有同协议、同 `6307` 数据截图 `.local/evidence/vtm-original-desktop-same-protocol.png`：两栏显示 TM001 `99.000000/raw 63` 与 TM002 `正常运行 (7)/raw 07`。VTSuite 的对应字段和枚举由上述 Desktop Agent 导入/解码记录核对通过；该证据确认同协议字段解释一致，不代表所有 VTM 界面控件均已完成 1:1 视觉对照。

在实际 DSH Desktop/Agent 会话中完成了选定的 TC 回归：Agent 执行预览、生成 12 字节 BIN 并通过 `bin_decode` 做精确回读；预览和回读一致，记录明确为 `sent=false`，未调用发送接口。同期 TM 接收仍为 `2` 个数据报、`2` 帧解码、`0` 拒绝，活动协议版本未变。证据 `.local/evidence/desktop-tc-regression-agent.txt`。这证明选定 Desktop/Agent 流程可用，不等于所有遥测 Tools 都已在真实 LLM 会话中逐个验收。

VT 模式控件的实际 Desktop 证据见 `.local/evidence/desktop-vt-control-final.png` 和 `.local/evidence/desktop-vt-control-results.json`：5 项策略测试通过；取消确认后模式仍为 `ask`，明确确认后切换为 `infer`，警告图标及 DSH RiskConfirmation 可见。此项只证明列出的控件/策略场景。

在 Desktop 中过滤 `TM00`、启用双栏并多选 3 行后，实际复制可见数据并粘贴到记事本和 Excel。`.local/evidence/desktop-copy-filter-two-columns.png` 记录过滤与双栏选择；记事本截图 `.local/evidence/desktop-copy-final-notepad.png` 显示 3 行粘贴结果；Excel 截图 `.local/evidence/desktop-copy-final-excel.png` 和单元格读取 `.local/evidence/desktop-copy-final-excel-cells.txt` 确认 3 行、10 列，B1:B3 为 TM001/TM002/TM003，F3 为工程值 `43`，C3 保留中文名称“计算值_保存重开”。这验证了该筛选、多选、双栏组合及中文粘贴，不代表其他列组合均已检查。

## API 和 Agent Tools

遥测 Host 对外登记 `telemetryMethods`（`packages/vtsuite-telemetry/src/service.ts`），Native 实现集中于 `native/vtsuite-runtime/src/TmService.cpp`。各请求通过 DSH 真实 Session 解析当前型号，使用相同 TM Core，不另行实现 Agent 解码器。

Host/Native API 包含以下方法组：

```text
tm.protocol.list / describe / open / close / snapshot / create / import / importPage / importTablePage / importRemap / importValidate / importConfirm / export / validate / update / patch
tm.protocolSet.create / add / remove / rename / channel / replace / reimport / exportSource / pageSave / pageRemove
tm.telemetry.search / describe / values
tm.decode / formula.preview
tm.source.list / configure / remove / start / stop / status / raw / captureNext
tm.recording.start / stop / status
tm.page.list / create / update / save / discard / saveToProtocolSet / remove
tm.preferences.get / update / tm.library.category.* / tm.library.resource.*
tm.runtime.status / operation.status
```

当前 Agent Tool 注册使用 `vtsuite_tm_*` 命名，共 **25 个**：

| Tool | 作用 |
|---|---|
| `vtsuite_tm_protocol_list` | 分页列出当前型号的遥测协议和协议集。 |
| `vtsuite_tm_library` | 管理分类及单文件协议条目。 |
| `vtsuite_tm_protocol_describe` | 查询协议版本、来源、分包和定义；可明确激活协议。 |
| `vtsuite_tm_protocol_import` | 建立真实导入草稿，返回导入 ID 与初始摘要。 |
| `vtsuite_tm_import_page` | 分页读取草稿定义/问题或导入源表格。 |
| `vtsuite_tm_import_edit` | 在原草稿中 remap、validate 或 confirm，保留原始问题语义。 |
| `vtsuite_tm_protocol_create`、`vtsuite_tm_protocol_export` | 创建完整用户定义协议；将已登记协议导出到明确目标。 |
| `vtsuite_tm_protocol_set` | 新建或管理 Protocol Set 及内嵌来源。 |
| `vtsuite_tm_telemetry_search`、`vtsuite_tm_telemetry_describe` | 按条件分页搜索、查询明确三元身份定义。 |
| `vtsuite_tm_current_values` | 批量读取带质量、时间、来源和版本的实时值；空值不折算为 0，UInt64 原始值保留字符串。 |
| `vtsuite_tm_decode` | 使用同一 Native Core 解码 HEX 或已登记报文。 |
| `vtsuite_tm_source_status`、`vtsuite_tm_source_configurations`、`vtsuite_tm_source_control` | 查询、配置、启停型号独立的遥测接收器。 |
| `vtsuite_tm_page_list`、`vtsuite_tm_page_create`、`vtsuite_tm_page_update`、`vtsuite_tm_page_save`、`vtsuite_tm_page_save_to_protocol_set` | 管理 UI 共用页面及其稳定三元引用。 |
| `vtsuite_tm_protocol_edit_propose`、`vtsuite_tm_protocol_edit_review`、`vtsuite_tm_protocol_edit_apply` | 生成、审阅、应用固定版本的协议修改草稿。 |
| `vtsuite_tm_runtime_status` | 查询 TM Runtime 与实际业务状态。 |

25 个完整注册名为：`vtsuite_tm_protocol_list`、`vtsuite_tm_library`、`vtsuite_tm_protocol_describe`、`vtsuite_tm_protocol_import`、`vtsuite_tm_import_page`、`vtsuite_tm_import_edit`、`vtsuite_tm_protocol_create`、`vtsuite_tm_protocol_export`、`vtsuite_tm_protocol_set`、`vtsuite_tm_telemetry_search`、`vtsuite_tm_telemetry_describe`、`vtsuite_tm_current_values`、`vtsuite_tm_decode`、`vtsuite_tm_source_status`、`vtsuite_tm_source_configurations`、`vtsuite_tm_source_control`、`vtsuite_tm_page_list`、`vtsuite_tm_page_create`、`vtsuite_tm_page_update`、`vtsuite_tm_page_save`、`vtsuite_tm_page_save_to_protocol_set`、`vtsuite_tm_protocol_edit_propose`、`vtsuite_tm_protocol_edit_review`、`vtsuite_tm_protocol_edit_apply`、`vtsuite_tm_runtime_status`。

### Desktop/Agent 逐 Tool 调用覆盖

下表依据保存的实际 Desktop Agent 结果记录调用；新增 `.local/evidence/desktop-agent-six-tools-first-half.txt` 补齐了 library、导出、导入、导入分页和导入编辑的逐名回执。25 个 Tool 均至少有一次实际调用证据，但不代表每个多 operation Tool 的所有分支都已遍历。

| Tool | 实际调用证据 | 本次记录的范围 |
|---|---|---|
| `vtsuite_tm_protocol_list` | `desktop-agent-round1-complete.txt` | 读取型号协议列表。 |
| `vtsuite_tm_library` | `desktop-agent-six-tools-first-half.txt` | `category.list`，返回 `status=OK`。 |
| `vtsuite_tm_protocol_describe` | `desktop-agent-round1-complete.txt`、`desktop-agent-six-tools-final.txt` | describe，包含 activate。 |
| `vtsuite_tm_protocol_import` | `desktop-agent-six-tools-first-half.txt`、`desktop-agent-word-fixed.txt` | JSON/DOCX 导入为草稿；新 JSON 草稿 status OK，未在审计调用中 confirm。 |
| `vtsuite_tm_import_page` | `desktop-agent-six-tools-first-half.txt`、`desktop-agent-word-fixed.txt` | 读取 definitions 首条/分页及 Word 表格分页。 |
| `vtsuite_tm_import_edit` | `desktop-agent-six-tools-first-half.txt`、`desktop-agent-word-fixed.txt` | 对导入草稿执行 remap、validate；Word 正式导入链另有 confirm 结果。 |
| `vtsuite_tm_protocol_create` | `desktop-agent-round1-complete.txt` | 创建新协议。 |
| `vtsuite_tm_protocol_export` | `desktop-agent-six-tools-first-half.txt`、`desktop-agent-word-fixed.txt` | 导出新 JSON 与 Word DOCX。 |
| `vtsuite_tm_protocol_set` | `desktop-agent-set-fixed.txt`、`desktop-agent-set-channels-final.txt` | 两来源 add/review/apply、channel 解码和重启后持久化核对。 |
| `vtsuite_tm_telemetry_search` | `desktop-agent-round1-complete.txt` | 按变量名搜索。 |
| `vtsuite_tm_telemetry_describe` | `desktop-agent-round1-complete.txt` | 读取单项定义。 |
| `vtsuite_tm_current_values` | `desktop-agent-round1-complete.txt`、`desktop-agent-live-values.txt` | 无样本状态及实时值查询。 |
| `vtsuite_tm_decode` | `desktop-agent-round1-complete.txt`、`desktop-agent-word-fixed.txt`、`desktop-agent-set-channels-final.txt` | 不应用的 HEX 解码、Word 导入后解码、双 channel 隔离结果。 |
| `vtsuite_tm_source_status` | `desktop-agent-live-values.txt`、`desktop-agent-set-progress.txt` | 接收状态和计数查询。 |
| `vtsuite_tm_source_configurations` | `desktop-agent-live-values.txt`、`desktop-agent-word-fixed.txt` | 列出并配置型号接收来源。 |
| `vtsuite_tm_source_control` | `desktop-agent-live-values.txt`、`desktop-agent-word-fixed.txt` | 启动接收来源；未覆盖所有控制分支。 |
| `vtsuite_tm_page_list` | `desktop-agent-round1-complete.txt`、`desktop-agent-six-tools-final.txt` | 列出并读取页面 revision。 |
| `vtsuite_tm_page_create` | `desktop-agent-round1-complete.txt`、`desktop-agent-set-fixed.txt` | 创建普通页和集合三元引用页。 |
| `vtsuite_tm_page_update` | `desktop-agent-six-tools-final.txt` | 改页面名称，保留引用、布局和顺序。 |
| `vtsuite_tm_page_save` | `desktop-agent-round1-complete.txt`、`desktop-agent-six-tools-final.txt` | 保存普通页面。 |
| `vtsuite_tm_page_save_to_protocol_set` | `desktop-agent-set-fixed.txt`、`desktop-agent-set-channels-final.txt` | 写入集合显示页并核对 `displayViews` 持久化。 |
| `vtsuite_tm_protocol_edit_propose` | `desktop-agent-round1-complete.txt` | 单字段名称修改提案。 |
| `vtsuite_tm_protocol_edit_review` | `desktop-agent-round1-complete.txt` | 审阅提案差异。 |
| `vtsuite_tm_protocol_edit_apply` | `desktop-agent-round1-complete.txt` | 应用审阅后的提案。 |
| `vtsuite_tm_runtime_status` | `desktop-agent-round1-complete.txt`、`desktop-agent-six-tools-final.txt` | 查询 Runtime 状态。 |

25 个 Tool 名均有至少一条实际 Desktop Agent 调用记录；这只证明每个 Tool 至少被调用过一次，不代表每个 Tool 内所有 operation、可选参数或错误分支都已遍历。

Native/Host API 包含 `tm.protocol.*`（列表、读取、创建、校验、保存、导入分页及草稿确认）、`tm.protocolSet.*`（来源和页面）、`tm.telemetry.*`（搜索、定义、当前值）、`tm.decode`、`tm.formula.preview`、`tm.source.*`（配置、接收、原始帧/下一帧）、`tm.recording.*`、`tm.runtime.status`、`tm.operation.status`，以及 Host 型号资源分类、页面和偏好 API。完整入口与参数以 `telemetryMethods`、`TmService::call` 和 `createTelemetryTools()` 为准。

实际登录的 DSH Desktop/Agent 已完成遥测读取、暂停时新样本读取、协议编辑提案/审阅/应用、页面 list/create/update/save、来源配置/启停/状态、DOCX 导入和双来源 Protocol Set 等真实场景；另有 TC 预览与 BIN 回读回归。相关证据见 `desktop-agent-round1-complete.txt`、`desktop-agent-live-values.txt`、`desktop-agent-word-fixed.txt`、`desktop-agent-set-channels-final.txt`、`desktop-agent-six-tools-first-half.txt`、`desktop-agent-six-tools-final.txt` 及 TC 记录。逐 Tool 调用范围见上表：25 个已注册工具各至少有一次实际调用记录；Tool 内其它 operation、可选参数和错误分支不由此推定全覆盖。

## 未完成或尚未验证

- 最新 closed-page 菜单修复候选包已安装，G 桌面保存重开与恢复验收通过；all-fixes 的最终 clean Release 构建与 extracted smoke 尚未完成。此前的 11 项 extracted smoke 属于更早候选快照。
- 手动变量组合顺序修复需在最新候选包上验收。日常 DSH Profile 的离线安装不等于完全断网运行全路径。
- 完全断开公网后的 DSH 启动、协议导入、接收/解码、模板、Tool 调用全流程未执行。`--offline` 安装成功证明该次安装不下载包，不证明断网运行全路径。
- Protocol Set 与 DOCX 的选定真实 Agent 流程已通过；25 个 Tool 名均有实际调用回执，工具内部其它 operation 分支仍需分别验证。
- Editor G 保存重开已通过；A–G 的桌面结果已保存。手动变量组合顺序修复仍需在最终包上复验。
- 原始下一帧采集 `captureNext` 的实际 Desktop 操作尚未完成；已验证的收包、解码和暂停/恢复不替代这一路径验收。
- 固定 VTM 1.9.0 现有同协议同报文截图及 VTSuite 字段解码对照；仍未逐控件验证完整 VTM/VTSuite GUI 等效性。真实物理遥测设备未连接。
- Satellite/TW2/LZP/Excel/Word 的完整格式矩阵、公式/枚举/位域全组合桌面核验和 SQLite 历史查询/导出/事件读取全路径仍未全部手验。
- 完全断网验收需要用户允许短暂断开 WLAN；已向用户询问，尚未获答复，不记为 PASS。当前分支尚未推送，待最终验收和交付流程完成后更新。
