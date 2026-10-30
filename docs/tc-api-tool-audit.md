# VTC API / Agent Tool 逐项核对

固定核对基线：`625fbeac7df7fe7cc7ca69290d8dfbef1a779ebb`。本轮实际开发起点：`ecdaabeffbb2698210f5e836ad7619748d3166d7`（远端最新可用修复分支 `codex/fix/vtsuite-vtc-exact-interactions`）；不覆盖其 81 个文件的后续修复。

固定基线为 **73 个 tc.* 转发 API / 20 个遥控 Tools / 11 个综合库 Tools**。实际起点已有 **76 个 tc.* API**，多出的三个是 `command.values.get/update/clear`。本轮为用户指定名称增加 `command.inputs.get/put/clear`，Native 转发到同一 CommandValueStore；因此当前 **79 个 tc.* API / 25 个默认遥控 Tools / 11 个综合库 Tools**。

六个新工具均为 Host 组合现有 API，不增加第二套编码、内存、型号或会话实现。`runtime_status` 是 Host 组合健康/版本调用；`event.query/describe` 属公共事件服务，不冒称为 tc.* 原生接口。20 个原工具中 `send_confirm` 不再注册给普通 Agent；Native 审核入口与现有 UI 操作者通道仍在。

下表“已有实现”表示按对应分发和处理器逐项核对源码，不表示逐一运行了 79 个 API。本轮执行证据与未验证事项见 [专项报告](tc-agent-api-validation.md)。

## tc.* API（逐项）

| # | API | 相对基线状态 | Native 实现及调用边界 | 默认 Agent Tool（省略 vtsuite_tc_ 前缀） |
| --- | --- | --- | --- | --- |
| 1 | `tc.protocol.patch.begin` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_edit_propose`、`protocol_edit_apply` |
| 2 | `tc.protocol.patch.append` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_edit_propose`、`protocol_edit_apply` |
| 3 | `tc.protocol.patch.cancel` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_edit_propose`、`protocol_edit_apply` |
| 4 | `tc.protocol.list` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_list` |
| 5 | `tc.protocol.describe` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_describe`、`protocol_edit_propose`、`protocol_edit_apply` |
| 6 | `tc.protocol.open` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_describe` |
| 7 | `tc.protocol.close` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 8 | `tc.protocol.validate` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_edit_propose` |
| 9 | `tc.protocol.import` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 10 | `tc.protocol.export` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 11 | `tc.protocol.create` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 12 | `tc.protocol.update` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | `protocol_edit_apply` |
| 13 | `tc.protocol.snapshot` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 14 | `tc.protocol.destination` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 15 | `tc.protocol.saveAs` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 16 | `tc.protocol.template` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 17 | `tc.protocol.command.create` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 18 | `tc.protocol.command.remove` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 19 | `tc.protocol.command.clone` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 20 | `tc.protocol.category.list` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 21 | `tc.protocol.category.rename` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 22 | `tc.protocol.category.remove` | 已有（固定基线） | TcService.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 23 | `tc.command.list` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 24 | `tc.command.search` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | `command_search`、`command_prepare_by_name` |
| 25 | `tc.command.describe` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | `command_describe`、`command_prepare_by_name`、`protocol_edit_propose` |
| 26 | `tc.command.preview` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | `command_preview`、`command_prepare_by_name` |
| 27 | `tc.command.previewBatch` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 28 | `tc.command.generate` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | `command_generate` |
| 29 | `tc.command.decode` | 已有（固定基线） | TcCommands.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 30 | `tc.command.send` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 31 | `tc.command.status` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `send_status` |
| 32 | `tc.command.abort` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `command_abort` |
| 33 | `tc.command.values.get` | 已有（后续修复） | TcCommands.cpp；已有实现；GUI 专用，不暴露 Agent | —（UI/Host API，无直接 Agent Tool） |
| 34 | `tc.command.values.update` | 已有（后续修复） | TcCommands.cpp；已有实现；GUI 专用，不暴露 Agent | —（UI/Host API，无直接 Agent Tool） |
| 35 | `tc.command.values.clear` | 已有（后续修复） | TcCommands.cpp；已有实现；GUI 专用，不暴露 Agent | —（UI/Host API，无直接 Agent Tool） |
| 36 | `tc.command.inputs.get` | 本轮增加（复用 values 存储） | TcService.cpp；已有实现；GUI 专用，不暴露 Agent | —（UI/Host API，无直接 Agent Tool） |
| 37 | `tc.command.inputs.put` | 本轮增加（复用 values 存储） | TcService.cpp；已有实现；GUI 专用，不暴露 Agent | —（UI/Host API，无直接 Agent Tool） |
| 38 | `tc.command.inputs.clear` | 本轮增加（复用 values 存储） | TcService.cpp；已有实现；GUI 专用，不暴露 Agent | —（UI/Host API，无直接 Agent Tool） |
| 39 | `tc.bin.list` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_list` |
| 40 | `tc.bin.workset.openFile` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 41 | `tc.bin.workset.openDirectory` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 42 | `tc.bin.workset.list` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 43 | `tc.bin.workset.refresh` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 44 | `tc.bin.workset.remove` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 45 | `tc.bin.workset.clear` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 46 | `tc.bin.import` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 47 | `tc.bin.describe` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_describe` |
| 48 | `tc.bin.metadata.get` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_metadata` |
| 49 | `tc.bin.metadata.update` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_metadata` |
| 50 | `tc.bin.read` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_read` |
| 51 | `tc.bin.verify` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_verify` |
| 52 | `tc.bin.decode` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | `bin_decode` |
| 53 | `tc.bin.export` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 54 | `tc.bin.send` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 55 | `tc.firmware.select` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 56 | `tc.firmware.describe` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 57 | `tc.firmware.status` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 58 | `tc.symbol.search` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | `symbol_search` |
| 59 | `tc.memory.write.preview` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | `memory_preview` |
| 60 | `tc.memory.write.generate` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | `memory_generate` |
| 61 | `tc.memory.dump.preview` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | `memory_preview` |
| 62 | `tc.memory.dump.generate` | 已有（固定基线） | TcMemory.cpp；已有实现（源码核对） | `memory_generate` |
| 63 | `tc.artifact.create` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 64 | `tc.artifact.list` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 65 | `tc.artifact.describe` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 66 | `tc.artifact.read` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 67 | `tc.artifact.verify` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 68 | `tc.artifact.decode` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 69 | `tc.artifact.readback` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 70 | `tc.artifact.export` | 已有（固定基线） | TcBins.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 71 | `tc.artifact.send` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 72 | `tc.interface.list` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `interface` |
| 73 | `tc.interface.describe` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `interface` |
| 74 | `tc.interface.update` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `interface` |
| 75 | `tc.interface.review` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 76 | `tc.interface.check` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `interface` |
| 77 | `tc.send.prepare` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | `send_prepare` |
| 78 | `tc.send.review` | 已有（固定基线） | TcSend.cpp；已有实现（源码核对） | —（UI/Host API，无直接 Agent Tool） |
| 79 | `tc.send.confirm` | 已有（固定基线） | TcSend.cpp；Native 已有；仅操作者通道 | —（UI/Host API，无直接 Agent Tool） |

`artifact` API 在 TcBins.cpp 的 artifact 分发中实现。生成后的 Catalog 登记及 `bin.workset.openFile` / `bin.metadata.update` 由 Host 公共生成后处理复用，没有再造一条 Agent 资料路径。

## 遥控 Agent Tools（原 20 项 + 本轮 6 项）

| # | 工具 | 实际 API / 调用链 | 状态 |
| --- | --- | --- | --- |
| 1 | `vtsuite_tc_protocol_list` | `tc.protocol.list` | 原有；保留 |
| 2 | `vtsuite_tc_protocol_describe` | `tc.protocol.describe`、`tc.protocol.open` | 原有；保留 |
| 3 | `vtsuite_tc_command_search` | `tc.command.search` | 原有；保留 |
| 4 | `vtsuite_tc_command_describe` | `tc.command.describe` | 原有；保留 |
| 5 | `vtsuite_tc_command_preview` | `tc.command.preview` | 原有；保留 |
| 6 | `vtsuite_tc_command_generate` | `tc.command.generate` | 原有；保留 |
| 7 | `vtsuite_tc_bin_list` | `tc.bin.list` | 原有；保留 |
| 8 | `vtsuite_tc_bin_describe` | `tc.bin.describe` | 原有；保留 |
| 9 | `vtsuite_tc_bin_read` | `tc.bin.read` | 原有；保留 |
| 10 | `vtsuite_tc_bin_verify` | `tc.bin.verify` | 原有；保留 |
| 11 | `vtsuite_tc_bin_metadata` | `tc.bin.metadata.get`、`tc.bin.metadata.update` | 原有；保留 |
| 12 | `vtsuite_tc_bin_decode` | `tc.bin.decode` | 原有；保留 |
| 13 | `vtsuite_tc_symbol_search` | `tc.symbol.search` | 原有；保留 |
| 14 | `vtsuite_tc_memory_preview` | `tc.memory.write.preview`、`tc.memory.dump.preview` | 原有；保留 |
| 15 | `vtsuite_tc_event_query` | `event.query` | 原有；保留 |
| 16 | `vtsuite_tc_runtime_status` | `Host status → runtime.health/version` | 原有；保留 |
| 17 | `vtsuite_tc_interface` | `tc.interface.list`、`tc.interface.describe`、`tc.interface.check`、`tc.interface.update` | 原有；保留 |
| 18 | `vtsuite_tc_send_prepare` | `tc.send.prepare` | 原有；保留 |
| 19 | `vtsuite_tc_send_confirm` | `tc.send.confirm` | 原有；本轮从普通 Agent 注册移除，Native/操作者通道保留 |
| 20 | `vtsuite_tc_command_abort` | `tc.command.abort` | 原有；保留 |
| 21 | `vtsuite_tc_command_prepare_by_name` | `tc.command.search`、`tc.command.describe`、`tc.command.preview` | 基线缺失；本轮新增 |
| 22 | `vtsuite_tc_memory_generate` | `tc.memory.write.generate`、`tc.memory.dump.generate` | 基线缺失；本轮新增 |
| 23 | `vtsuite_tc_protocol_edit_propose` | `tc.protocol.describe`、`tc.command.describe`、`tc.protocol.patch.begin`、`tc.protocol.patch.append`、`tc.protocol.patch.cancel`、`tc.protocol.validate` | 基线缺失；本轮新增 |
| 24 | `vtsuite_tc_protocol_edit_apply` | `DSH approval.request`、`tc.protocol.describe`、`tc.protocol.patch.begin`、`tc.protocol.patch.append`、`tc.protocol.patch.cancel`、`tc.protocol.update` | 基线缺失；本轮新增 |
| 25 | `vtsuite_tc_send_status` | `tc.command.status` | 基线缺失；本轮新增 |
| 26 | `vtsuite_tc_event_describe` | `event.describe` | 基线缺失；本轮新增 |

## 原综合库 Tools（逐项，均保留）

| # | 工具 | 既有业务服务 | 本轮状态 |
| --- | --- | --- | --- |
| 1 | `vtsuite_model_create` | Catalog.create / Project.initialize | 已有；实现未修改 |
| 2 | `vtsuite_model_list` | Catalog.load（型号过滤） | 已有；实现未修改 |
| 3 | `vtsuite_model_update` | Catalog.updateModel | 已有；实现未修改 |
| 4 | `vtsuite_source_register` | Catalog.register | 已有；实现未修改 |
| 5 | `vtsuite_source_list` | Catalog.load / sourceRoot | 已有；实现未修改 |
| 6 | `vtsuite_source_update` | Catalog.updateSource | 已有；实现未修改 |
| 7 | `vtsuite_source_unregister` | Catalog.unregister | 已有；实现未修改 |
| 8 | `vtsuite_resource_search` | ResourceSearchService.search | 已有；实现未修改 |
| 9 | `vtsuite_resource_read` | ResourceReaderService.read | 已有；实现未修改 |
| 10 | `vtsuite_resource_locate` | NativeFileService.locate | 已有；实现未修改 |
| 11 | `vtsuite_resource_open` | NativeFileService.open | 已有；实现未修改 |

## 尚无直接 Agent Tool 的接口

未逐个开放协议整库文件 CRUD、BIN 工作集/导入/导出、固件选择、artifact 全系列和接口人工审核工具。这些 Native/GUI 能力继续存在；本轮优先复用组合工作流。尤其 `command.inputs.*` 为 GUI 最近输入，`send.confirm` 和真实目标修改属于操作者权限，缺少普通 Agent 包装是明确的权限边界。BM3883/SPARC big-endian a.out 没有本轮真实样本验收，不宣称支持。
