# 原生 Agent 工具

工具通过 DSH `defineTool`/`ctx.tools.register` 暴露；未标“必填”的参数均可省略。所有业务结果是 JSON，含稳定 `status`。DSH 在业务执行前还会校验声明的参数类型和必填字段。

型号工作台的聊天上下文提供当前型号及登记来源的身份。已登记文件还带可直接传给资料工具的 resourceId。操作员要求按名称读取资料时，`vtsuite_resource_search` 的 `readUnique: true` 可在唯一且完整匹配时一并返回正文预览；多项匹配会返回候选，读取失败会同时返回定位结果与原因。独立的资料读取可在同一个模型步骤中发出。

需要知道接收状态以及数个已知变量的最新值时，使用 `vtsuite_tm_live_snapshot`，例如 `{"variableIds":["trend_00","trend_10"]}`。Host 从已加载的协议解析身份并读取实时存储。响应包含 `reception`、`protocolResourceId`、`values`；重名或找不到的变量列在 `unresolved`，结果为 `PARTIAL`。单纯查询接收状态可省略变量列表。确认历史回放退出后，可用此操作对照最新实时帧。

为避免不必要的工具步骤：当前型号和来源已在会话上下文中时，直接使用已知 ID；只有需要刷新登记或确认来源可访问状态时才调用列表工具。已知 `resourceId` 时直接读取或打开；按文件名查找时用 `resource_search`，唯一匹配且需要正文时传 `readUnique: true`，无需再单独读取预览。只查最新接收状态和已知变量值时直接调用一次 `vtsuite_tm_live_snapshot`，不要先后查询协议列表、运行状态和当前值。导出工具已返回路径、行数或大小时，直接使用该回执；仅在用户要求额外核验或工具报告错误时再搜索文件或检查路径。

| 工具 | 输入 | 主要返回 |
| --- | --- | --- |
| vtsuite_model_create | name 必填；code、description、rootPath、initializeGit | status、modelId、型号字段 |
| vtsuite_model_list | query | status、models（含 modelId、sourceCount） |
| vtsuite_model_update | modelId 必填；name、code、description 至少一项 | status、modelId、修改后字段 |
| vtsuite_source_register | modelId、path 必填；displayName、category、tags | status、sourceId、modelId、type、path、exists |
| vtsuite_source_list | modelId | status、sources（含路径、exists 和各自 status） |
| vtsuite_source_update | sourceId 必填；path、displayName、category、tags 至少一项 | status、sourceId、修改后字段 |
| vtsuite_source_unregister | sourceId 必填 | status、sourceId、originalFilesUnchanged |
| vtsuite_resource_search | query 必填，可为空；modelId、sourceId、limit、offset、readUnique、maxChars | status、results、nextOffset、visited、partial、truncated、reasons、warnings |
| vtsuite_resource_read | resourceId 必填；offset、maxChars | status、resourceId、filename、format、modifiedAt、text、offset、nextOffset、truncated、extractionTruncated、warning |
| vtsuite_resource_locate | resourceId 必填；revealInExplorer 默认 false | status、资源元数据、revealRequested、revealResult |
| vtsuite_resource_open | resourceId 必填 | status、resourceId、absolutePath、message |

查询结果资源元数据：`resourceId/modelId/sourceId/filename/absolutePath/relativePath/extension/modifiedAt/size/exists`。
不要自行拼接 resourceId 或从任意路径发起读取。先 search，再将其 resourceId 传给 read、locate、open。

业务错误返回 `{status, message}`；状态包括：

| 状态 | 含义 |
| --- | --- |
| OK | 操作成功 |
| PARTIAL_RESULT | 达到扫描数量、深度、时间、结果限制，或部分条目不可访问 |
| NOT_FOUND | 型号、来源或文件不存在 |
| SOURCE_MISSING | 登记根来源被删除、移动或类型已变化，登记仍保留 |
| INVALID_ARGUMENT | 空必填字段、数值范围、路径等不合法 |
| INVALID_RESOURCE_ID | ID 无法解析 |
| OUTSIDE_REGISTERED_SCOPE | 路径穿越、链接、Junction 或真实路径越界 |
| PERMISSION_DENIED | 文件或登记数据没有权限 |
| UNSUPPORTED_FORMAT | 不支持正文提取或不允许默认程序打开的类型 |
| UNSUPPORTED_HOST | 无可交互桌面 |
| FILE_TOO_LARGE | 超过 32 MiB |
| READ_FAILED | I/O、解析、解析超时或原生请求失败；详见 message |
| CATALOG_INVALID | JSON 或 schema 无效，原文件保留 |
| CANCELLED | 业务层观察到取消 |
| OPEN_REQUEST_ACCEPTED | 系统接收打开请求，应用加载情况需目视检查 |

DSH 的外层 Tool Registry 还可能返回参数错误、`ABORTED_BEFORE_DISPATCH`、`ABORTED` 等框架错误。这些结果处于 DSH 的错误 envelope，不是成功业务 value。

对话示例（把示例路径替换为本机真实资料目录）：

1. “请使用 VTSuite 综合库工具，新建一个名为‘天问二号’的型号。”
2. “把 `D:\资料\天问二号` 登记为天问二号的技术资料目录。”
3. “在天问二号资料里查找文件名包含‘姿态控制’的文档，列出完整路径和修改时间。”
4. “读取第一份文档正文，告诉我它主要写了什么。”
5. “在 Windows 文件资源管理器里定位这份文档。”
6. “用默认程序打开它。”
7. 使用 Word 修改保存后：“重新读取刚才的文档，看看修改是否生效。”

工具不要求打开综合库页面，不要求 Computer Use 或 shell。注册表集成测试使用官方 `ctx.tools.execute({callId, name, arguments, signal})`；模拟原生适配器测试只证明传参和错误路径，真实桌面证据另见 validation.md。

型号关联会话由 Host 按真实 Agent 身份收紧到本型号，跨型号请求返回 `MODEL_SCOPE_DENIED`。新增主目录及会话范围规则见 [工作区整合说明](model-workspace.md)。原有无 rootPath 的 model_create 调用保持兼容。
