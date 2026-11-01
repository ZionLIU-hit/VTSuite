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
| Node 全量测试 | **191/191 PASS**，0 failed、0 skipped；`.local/evidence/final-node-tests.log`。 | 覆盖更新后的 TC/TM Host、Native、API、编辑联动、页面 discard/保存、import 草稿分页/重映射/确认、6000 条 XML 草稿、loopback UDP、6000 条 JSON 定义、clipboard TSV、桥接往返和 UI contract。 |
| TypeScript 类型检查 | **PASS**；`.local/evidence/final-typecheck.log`。 | 检查当前 Library、Host、Client UI 类型。 |
| Native Release CTest | **12/12 PASS**，最新重跑耗时120.67秒；`.local/evidence/final-ctest.log`。 | 覆盖当前 TM Core/RPC scheduler 与原遥控回归，包含正式 SQLite、6000 XML 草稿、并行双通道、独立 TM 调度、即时状态和取消。当前激活协议的导入覆盖保护另由最终 Node 集成测试覆盖。 |
| Host/Native 大导入专项 | `tests/tm-host-native.test.ts` 大 XML 场景 **PASS**。 | 6000 条 XML 草稿通过 Host/Agent 分页、来源-aware 校验和确认；同文件的 Word 场景 覆盖 Word 表格分页及 remap 后在同一 Native 草稿确认；记录保护场景确认导入不能绕过 active-recording 协议覆盖门。 |
| 联动复选框 / 页面身份 | final Node 全量编辑器/页面测试 **PASS**。 | 覆盖 off/on 插入删除、位宽、跨包/来源条件、公式/条件引用和 6000 字段顺延；页面三元身份、明确保存、冲突/重启和 discard 有自动化覆盖。实际桌面 A–G 逐控件操作和关闭后重开截图尚未完成。 |
| Word/XLS 桥接转换 | `.local/evidence/final-conversion-roundtrip.log` **1/1 PASS**；最终 Node 桥接/换算往返场景 PASS。 | round-trip 保留规范换算与独立位域提取；四项结果为 `17 / 13 / 11 / 5`。 |
| 固定 VTM 解码回归 | `.local/evidence/vtm-legacy-decoder-qtest.txt` **71 passed、0 failed、5 skipped**；`tests/tm-oracle-comparison.test.ts` 四个字段 fixture PASS。 | 原 VTM `test_legacy_decoder.cpp` 固定 SHA 测试及 `TelemetryTableModel` 被摘入本地小 target，链接当前 Native TM Core。五个 skip 都要求当前环境缺少的 `VTMONITOR_LEGACY_PROTOCOL`、combined/TW2 XML 或 `VTMONITOR_REAL_PROTOCOL` 文件/协议；未将缺少的真实协议样例算作通过。四项直接字段 oracle 另比较 UInt64 精确原始字符串、跨字节 signed12、UInt16 array 和公式。 |

更早的桥接集成日志保留了中间状态；最终结论只引用上述 final round-trip 与 Node 汇总。

## DSH Bundle 与实际 UI 操作

候选 `@vtsuite/all` Bundle 曾用 `--offline` 安装至隔离 Profile `vtsuite-telemetry-acceptance`，安装日志 `.local/evidence/dsh-install.log` 显示 `downloaded 0`；安装包含 Native Runtime 与 Word/Excel Python runtime。最新 Bundle 构建在 `artifacts/vtsuite-all-0.6.0.tgz` 和 `artifacts/VTSuite-0.6.0-telemetry`，构建日志 `.local/evidence/final-bundle-build.log`；Native Runtime 解包专项已通过 11/11（`.local/evidence/final-extracted-smoke.log`），覆盖生命周期、UDP、6000 定义以及随包 Word/XLS；交付归档的再次离线安装与解压复验结果以本次最终说明为准。`dsh-desktop-install.log` 记载 DSH CLI 不允许直接管理内置 `desktop` Profile，隔离验收 Profile 安装成功，没有更新日常 Profile。

在已安装的 DSH UI 中，新建了含两个中文遥测定义和状态枚举的协议，保存后使用 `HEX 2A07` 解码并更新实时状态，工作台显示工程值 `42`、状态值 `7`。实时工作台截图保存在 `.local/evidence/tm-live-workbench.png`。截图证明当时页面上的实时表格内容，不作为 VTM 实际 GUI 对照图。

同一实际 UI 操作还创建并保存了临时页面，并将页面放入分栏工作区；本记录确认 UI 行为已实测，但没有为每一步单独保存截图。

还用实时接收配置做了本机 loopback UDP 操作：接收 2 个数据报、解码 2 帧。实际 UI 操作中暂停显示时，电压冻结于 `43`，后台接收计数从 `1` 增至 `2`；恢复后最新样本 `99` 显示正常。`tests/tm-runtime-integration.test.ts` 也实际收发 loopback UDP 并确认值更新。未连接真实航天器或其他物理设备。

通过原生 `GetClipboard` 读取并确认系统剪贴板文本后，已实际粘贴到记事本和 Excel。记事本截图 `.local/evidence/clipboard-notepad.png` 显示两行 tab 分隔文本；Excel 截图 `.local/evidence/clipboard-excel.png` 显示两行、十列的单元格区域。它验证了这次可见行/列及中文内容，不能代表所有协议类型与所有双栏/筛选组合都逐一检查过。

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

Native/Host API 包含 `tm.protocol.*`（列表、读取、创建、校验、保存、导入分页及草稿确认）、`tm.protocolSet.*`（来源和页面）、`tm.telemetry.*`（搜索、定义、当前值）、`tm.decode`、`tm.formula.preview`、`tm.source.*`（配置、接收、原始帧/下一帧）、`tm.recording.*`、`tm.runtime.status`、`tm.operation.status`，以及 Host 型号资源分类、页面和偏好 API。完整入口与参数以 `telemetryMethods`、`TmService::call` 和 `createTelemetryTools()` 为准。

本地 Node/Host 集成验证确认 Tool 服务与 Host/Native 共用同一 API/值 Store，但没有在真实 DSH 对话中用 LLM 完成端到端调用，也没有由 Agent 创建页面后在实际工作台验证同步。因此“Tools 已注册并通过自动化”不表述为“真实 DSH LLM Agent 验收通过”。

## 未完成或尚未验证

- Bundle 的离线安装与解压复验记录在 `.local/evidence/final-dsh-install.log` 和 `.local/evidence/final-extracted-smoke.log`；结果范围以本次最终说明为准，不扩展为物理断网或 Desktop LLM 证明。
- DSH 独立窗口/分离工作台首次登录体验仍由用户处理；不记为通过。
- 完全断开公网后的 DSH 启动、协议导入、接收/解码、模板、Tool 调用全流程未执行。`--offline` 安装成功证明该次安装不下载包，不证明断网运行全路径。
- 未用真实 LLM DSH 会话调用并核对所有 25 个 Tools；当前为注册与自动化调用范围。
- 固定 VTM 1.9.0 实际窗口已打开，但未完成与 VTSuite 同协议/同数值的配对截图和逐控件界面对照；迁移结论仍以固定 SHA 源码查询为主。
- Protocol Set 多来源真实协议路由、Satellite/TW2/LZP/Excel/Word 等完整导入矩阵、公式/枚举/位域逐项对照以及完整 SQLite 录制→原始包/typed observation/事件读取闭环，没有在真实型号数据上全部手验。
- 当前是等待 Desktop / Agent 最终验收的候选分支，尚未推送；本地提交和远端 main SHA 核查见本次交付说明。
