# VTSuite 遥测业务服务

此包提供 `vtsuiteTelemetry`，UI Remote 与 DSH Agent Tools 共用该服务及独立调度的 Native `tm` capability。协议解析、正式校验、解码和接收由 VTSuite 自有 Runtime 执行，不调用旧 VTM 进程。

## 型号与资源

UI 使用 `forModel(method,args,signal)`；Agent 使用 `forAgent(method,args,realSessionId,signal)`。Agent 型号由已有 Project/Catalog 的真实 Session 关联确定，参数 `modelId` 只能核对关联，不能切换型号。资源用当前型号登记的 `resourceId`。Protocol Set 内部的 `protocolSourceId` 与 Catalog 的 `saveTo.sourceId` 分别表示协议来源身份和受管目录。

当前型号主目录的 `.vtsuite/telemetry.json` 保存接收配置、已保存页面和编辑/显示/绘图模板偏好。页面采用 `sourceId + packetId + telemetryId` 引用。更新页面产生草稿，`tm.page.save` 才持久化；保存其他配置不会夹带页面未保存修改。`tm.page.saveToProtocolSet` 使用正式 `displayViews` 模型保存到协议集，重新打开协议集会恢复嵌入页面，并保留已有本地脏页。

## 协议修改

Agent 修改既有协议使用 `protocol_edit_propose → protocol_edit_review → protocol_edit_apply`。提议对明确资源和实际版本生成持久草稿，调用 Native 的同一候选构造及校验，再独立审核应用。Protocol Set 成员变更和页面写入也先 dry run，再持久化为草稿。应用时同时核对协议版本，以及被导入来源文件在审核时的版本。UI 草稿通过服务同步版本识别 Agent 修改，不应被静默覆盖。

大规模编辑通过型号内短期 `.payload.json` 提交相同业务载荷，Native 仅读取协议、字段修改、元信息及协议来源四项白名单。该路径不增加 IPC 帧上限；Host 在返回或失败后清理载荷文件。Agent 草稿差异采用最多 100 项的分页返回。

## 工具

所有名称带 `vtsuite_tm_` 前缀：

| 工具后缀 | 业务 |
|---|---|
| `protocol_list` | 当前型号协议和协议集资源 |
| `library` | Catalog 中的空分类和条目重命名、移动分类、移除及复制 |
| `protocol_describe` | 元信息、版本及分页定义；`activate:true` 明确激活 |
| `protocol_import` | 来源导入草稿及问题 |
| `import_page` | 分页读取导入定义、问题及原始表格 |
| `import_edit` | 保留来源错误语义的重映射、重新校验与确认新建文件 |
| `protocol_create` | 正式校验后创建新 JSON |
| `protocol_export` | 导出协议 |
| `protocol_set` | 协议集创建、来源增删改、通道、重导入及来源导出 |
| `telemetry_search` | ID、名称、变量、来源及分包检索 |
| `telemetry_describe` | 精确定义 |
| `current_values` | 最新值、三元身份、时间、质量及版本 |
| `decode` | HEX 或 `packetResourceId` 离线解码 |
| `source_status` | 实际接收状态与诊断计数 |
| `source_configurations` | 型号独立接收配置 |
| `source_control` | 按保存配置开始/停止接收 |
| `page_list` | 临时页和保存页 |
| `page_create` | 建立引用页面 |
| `page_update` | 有版本约束的页面编辑 |
| `page_save` | 保存到当前型号 |
| `page_save_to_protocol_set` | 提议写入协议集的正式页面草稿 |
| `protocol_edit_propose` | 提议字段修改并校验 |
| `protocol_edit_review` | 分页读取草稿差异 |
| `protocol_edit_apply` | 审核后应用固定版本草稿 |
| `runtime_status` | TM Core 实际业务状态 |

`current_values` 需要指定的协议处于激活状态。`hasData:false` 与 `null` 表示尚无样本，不应解释为数值 0。原始精确整数、纳秒时间及更新序列使用十进制字符串。`decode` 默认不写 live 当前值；UI 暂停只影响显示。

Protocol Set 主通道路由名为 `onboard`，其他值为 `dynamics`、`unbound`；型号 UDP 接收配置主通道名为 `telemetry`，动力学为 `dynamics`。它们分别沿用协议模型和数据源接口语义。

## 验证边界

`tests/tm-host.test.ts` 验证真实 Catalog/Session 范围及本地共享业务持久化。`tests/tm-host-native.test.ts` 验证 Host/Tools 到发布目录 Native 的协议集、页面、报文资源、版本和大型修改。它们不替代真实 DSH Desktop 安装、Agent 会话界面、系统剪贴板或真实设备验证。
