# 遥控 Agent 工具

保留原 11 个综合库工具，当前默认注册 25 个遥控工具，共 36 个。相对固定基线的 20 个遥控工具，本轮增加 6 个、移除普通 Agent 的 send_confirm 注册。全部通过正式 `ctx.tools.register(defineTool(...))` 注册，调用相同的 TelecommandService 和原生 Runtime API，没有另外的编码器、解析器或 MCP Server。逐项差异见 [API/Tool 核对表](tc-api-tool-audit.md)。

| 工具 | 对应业务 |
| --- | --- |
| vtsuite_tc_protocol_list | 当前型号 XML/JSON 候选资源元数据，不预解析全部协议 |
| vtsuite_tc_protocol_describe | 明确资源的解析、版本、分类与警告；reload 显式重开外部修改 |
| vtsuite_tc_command_search | 指令名称/ID/分类检索 |
| vtsuite_tc_command_describe | 指令定义及字段分页 |
| vtsuite_tc_command_preview | Native 校验、真实 HEX、SHA、字段范围及接口快照 |
| vtsuite_tc_command_generate | 生成受控 BIN 并登记到原综合库，不发送 |
| vtsuite_tc_bin_list | 轻量登记资源列表，区分已登记/已打开 |
| vtsuite_tc_bin_describe | 文件、发送目标和内容语义 |
| vtsuite_tc_bin_read | 当前字节范围读取，可绑定 expectedVersion |
| vtsuite_tc_bin_verify | 按需完整内容身份验证，不声称设备/协议执行通过 |
| vtsuite_tc_bin_metadata | 正式目标/内容语义 get/update，旧发令授权随变化失效 |
| vtsuite_tc_bin_decode | 基于明确协议反解真实 BIN |
| vtsuite_tc_symbol_search | 基于明确 ELF/OUT 的按需真实符号解析 |
| vtsuite_tc_memory_preview | 变量/地址修改或下卸的有序物理指令预览，不发送 |
| vtsuite_tc_event_query | 同一公共 Event Store，按型号、游标及筛选读取 |
| vtsuite_tc_runtime_status | 真实进程、能力、版本及不可用原因 |
| vtsuite_tc_interface | 接口 list/describe/check/update；仿真只允许 loopback，不能通过 Agent 参数启用真实发令 |
| vtsuite_tc_send_prepare | 创建不可变待审核请求，绝不物理发送 |
| vtsuite_tc_command_abort | 取消尚未发出的请求，不能撤回 UDP |
| vtsuite_tc_command_prepare_by_name | 完整名称检索、重名消歧、字段读取和原生预览，不发令 |
| vtsuite_tc_memory_generate | 明确固件版本及唯一符号，生成有序真实 BIN，不群发 |
| vtsuite_tc_protocol_edit_propose | JSON 整库指令/字段/分类编辑草稿、diff 和原生验证，不写原文件 |
| vtsuite_tc_protocol_edit_apply | DSH 操作者一次审批后按 expectedVersion 原子应用，冲突保留草稿 |
| vtsuite_tc_send_status | 请求持久状态只读查询，不推进发送 |
| vtsuite_tc_event_describe | 当前型号的单个历史事件、完整原始发令字节及详情 |

## 身份和资源

工具使用 Host 提供的 `exec.agent.id`，通过已有 ProjectService 的 Workspace/旧会话关联确定型号。未绑定会话返回 MODEL_CONTEXT_REQUIRED；其他型号 modelId/sourceId/resourceId 返回 MODEL_SCOPE_DENIED。调用参数中的 scope、actor、operatorProof 和超时内部字段会被丢弃，由 Host 重建。固件和协议必须显式提供 resourceId，不读取 UI 的当前选择。

生成成功后由现有 CatalogService 登记 Native 产物引用，返回 sourceId/resourceId，工作台刷新即可看到；没有第二套型号或 Session 数据库。原始资料不移动。BIN 复制导入先返回目标计划，受控 UI 确认后才复制到 Runtime 管理目录。

## 调用示例

以下示例需在已关联型号的原生 DSH Workspace 会话中执行，资源 ID 使用实际列表返回值。

```json
{"tool":"vtsuite_tc_command_preview","arguments":{"protocolResourceId":"<协议资源ID>","commandId":"<指令ID>","parameters":{"<字段名>":1}}}
```

```json
{"tool":"vtsuite_tc_command_generate","arguments":{"protocolResourceId":"<协议资源ID>","commandId":"<指令ID>","parameters":{"<字段名>":1},"targetType":"standard"}}
```

```json
{"tool":"vtsuite_tc_memory_preview","arguments":{"operation":"dump","protocolResourceId":"<协议资源ID>","commandId":"<内存下卸ID>","addresses":[{"address":"0x20000000","length":200000}]}}
```

```json
{"tool":"vtsuite_tc_send_prepare","arguments":{"requestId":"<本次发送唯一ID>","resourceId":"<BIN资源ID>","expectedVersion":"<verify返回的SHA256>"}}
```

prepare 返回 PENDING_AUTH。用户需在遥控工作台看到具体型号、最终报文、目标和接口后确认；普通 Agent 不再注册 confirm，也不能通过 Host 通用入口获取 Runtime 操作密钥。DSH 通用工具审批不能单独替代 Native 的文件/报文字节/目标/接口绑定，物理发送继续使用受控 UI 审核并在最终物理入口验证证明。协议编辑 apply 则使用正式 DSH approval.request，对固定草稿展示 diff，只有 allowed-once 后提交；没有审批服务则停止。

发送目标由型号接口配置决定。通用 DSH 终端/文件工具的 OS 权限是独立边界；本实现不宣称可隔离能改写宿主配置或进程内存的任意本机程序。

## 验证范围

工具专项测试使用合成会话执行上下文和真实 Catalog/Runtime，覆盖 25 个默认工具的实际链路；原综合库仍为 11 个。审批 seam 使用受控允许/拒绝测试；只向临时 loopback 接收端发包，没有真实设备发令。这不等于实际云端 LLM 回合或人工点击审批窗口验收；最新定向结果与边界见 [专项报告](tc-agent-api-validation.md)。六个新工具调用示例也在该报告中。
