# 遥控 Agent 工具

保留原 11 个综合库工具，新增 20 个遥控工具，共 31 个。所有新增工具通过正式 `ctx.tools.register(defineTool(...))` 注册，调用相同的 TelecommandService 和原生 Runtime API，没有另外的编码器、解析器或 MCP Server。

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
| vtsuite_tc_send_confirm | 普通 Agent 缺少操作密钥，不能用 approved=true 代替人工审核 |
| vtsuite_tc_command_abort | 取消尚未发出的请求，不能撤回 UDP |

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

prepare 返回 PENDING_AUTH。用户需在遥控工作台看到具体型号、最终报文、目标和接口后确认；普通 Agent 的 confirm 不具有 Runtime 操作密钥，不能物理发出该请求。DSH 通用工具审批仅围绕工具调用参数，不能单独替代 Native 的文件/报文字节/目标/接口绑定，因此本轮使用受控 UI 审核并在最终物理入口验证证明。

本轮默认真实发送关闭。通用 DSH 终端/文件工具的 OS 权限是独立边界；本实现不宣称可隔离能改写宿主配置或进程内存的任意本机程序。

## 验证范围

工具专项测试使用合成会话执行上下文和真实 Catalog 关联，20 个工具定义均实际调用原生服务；覆盖产物登记、读取/反解、符号、内存、元数据、接口、事件、伪造身份/授权、拒绝与取消，仿真接收端确认未授权时 0 个数据报。这不等于已经完成真实 DSH LLM 会话验收，后者在 M7 单独记录。
